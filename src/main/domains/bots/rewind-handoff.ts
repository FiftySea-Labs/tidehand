import { renderMentionDisplayText } from '@tidehand/composer-kit';
import type { CrossEngineRewindInfo, Item, ModelSelection, Runs, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { computeHarnessSessionKey } from '../../context/session-keys';
import { modelRoutes } from '../../models/provider-pools';
import { defaultSelection } from '../../models/settings';
import type { Kind } from '../../models/types';
import { redactInlineSecrets } from '../../policy/redact';
import type { SessionCompaction } from '../context';
import type { Bot, Message, Session } from './types';

export const MAX_REWIND_HANDOFF_CHARS = 12_000;

export type PendingRewindHandoff = {
  historyEpoch: number;
  summary: string;
  previousHarness?: string;
  activeHarness?: string;
  priorTurnCount: number;
  createdAt: number;
};

export function resolveActiveRewindHandoff(session: Session, historyScope: unknown): PendingRewindHandoff | undefined {
  if (historyScope === 'none') return undefined;
  const h = session.pendingRewindHandoff;
  return h && h.historyEpoch === (session.historyEpoch ?? 0) && h.summary.trim() ? h : undefined;
}

function resolveHarnessKindByConnectionId(store: Store, connectionId: string | undefined): string | undefined {
  if (!connectionId) return undefined;
  const conn = store.get<Item & { kind?: Kind; executionHarness?: 'pi' | 'claude' | 'codex' }>(
    STORE_TABLES.model_connections,
    connectionId,
  );
  if (!conn?.kind) return undefined;
  if (conn.kind === 'pi' && (conn.executionHarness === 'claude' || conn.executionHarness === 'codex')) {
    return conn.executionHarness;
  }
  return conn.kind;
}

/**
 * Resolves the active execution harness/engine identifier (`claude`, `codex`, `pi`, `acp`, etc.)
 * for a BOT/session's effective model selection.
 */
export function resolveActiveHarnessForSelection(
  store: Store,
  selection: ModelSelection | undefined,
): string | undefined {
  const effective = selection ?? defaultSelection(store, 'bot');
  if (!effective) return undefined;
  if (effective.kind === 'direct') {
    return resolveHarnessKindByConnectionId(store, effective.connectionId);
  }
  if (effective.kind === 'modelRoute' || effective.kind === 'providerRoute') {
    const route = modelRoutes(store).find((r) => r.id === effective.routeId);
    const first = route?.candidates?.find((c) => c.enabled !== false);
    return resolveHarnessKindByConnectionId(store, first?.connectionId);
  }
  return undefined;
}

function resolveHarnessForMessageRun(store: Store, runs: Runs, runId: string | undefined): string | undefined {
  if (!runId) return undefined;
  const run = runs.get(runId);
  if (!run) return undefined;
  const actual = run.actualModel;
  if (actual && typeof actual.harness === 'string' && actual.harness.trim()) {
    return actual.harness.trim();
  }
  if (actual && typeof actual.connectionId === 'string' && actual.connectionId.trim()) {
    return resolveHarnessKindByConnectionId(store, actual.connectionId.trim());
  }
  if (run.request.modelOverride) {
    return resolveActiveHarnessForSelection(store, run.request.modelOverride);
  }
  return undefined;
}

/**
 * Inspects whether rewinding or editing-and-resending at `targetSeq` crosses a model/engine
 * switch boundary (e.g. Claude <-> Codex <-> Pi) relative to the active effective model
 * or existing native CLI session handle.
 */
export function inspectCrossEngineRewindBoundary(params: {
  store: Store;
  runs: Runs;
  bot: Bot;
  session: Session;
  messages: readonly Message[];
  targetSeq: number;
}): CrossEngineRewindInfo {
  const { store, runs, bot, session, messages, targetSeq } = params;
  const activeHarness = resolveActiveHarnessForSelection(store, session.modelOverride ?? bot.selection);
  const canonicalKey = computeHarnessSessionKey(bot.id, session.id);
  const owned =
    store.get<Item & { connectionId?: string }>(STORE_TABLES.harness_sessions, canonicalKey) ??
    store.get<Item & { connectionId?: string }>(STORE_TABLES.harness_sessions, session.id);
  const ownedHarness = resolveHarnessKindByConnectionId(store, owned?.connectionId);

  const priorMessages = messages.filter((m) => m.seq < targetSeq && (m.role === 'user' || m.role === 'assistant'));
  const priorTurnCount = priorMessages.filter((m) => m.role === 'user').length;
  const atOrAfterMessages = messages.filter((m) => m.seq >= targetSeq && (m.role === 'user' || m.role === 'assistant'));

  const seenHarnesses = new Set<string>();
  const priorHarnesses = new Set<string>();
  const afterHarnesses = new Set<string>();

  if (ownedHarness) seenHarnesses.add(ownedHarness);
  for (const msg of priorMessages) {
    const h = resolveHarnessForMessageRun(store, runs, msg.runId);
    if (h) {
      priorHarnesses.add(h);
      seenHarnesses.add(h);
    }
  }
  for (const msg of atOrAfterMessages) {
    const h = resolveHarnessForMessageRun(store, runs, msg.runId);
    if (h) {
      afterHarnesses.add(h);
      seenHarnesses.add(h);
    }
  }

  let previousHarness: string | undefined;
  if (activeHarness) {
    for (const candidate of [ownedHarness, ...afterHarnesses, ...priorHarnesses]) {
      if (candidate && candidate !== activeHarness) {
        previousHarness = candidate;
        break;
      }
    }
  } else if (seenHarnesses.size > 1) {
    const list = [...seenHarnesses];
    previousHarness = list[0];
  }

  const crossed = Boolean(
    previousHarness || (ownedHarness && activeHarness && ownedHarness !== activeHarness) || seenHarnesses.size > 1,
  );

  return {
    crossed,
    ...(previousHarness ? { previousHarness } : {}),
    ...(activeHarness ? { activeHarness } : {}),
    priorTurnCount,
  };
}

/**
 * Builds a clean, bounded, secret-redacted handoff summary of surviving turns prior to a
 * cross-engine rewind point so the newly active engine starts a fresh native session cleanly
 * without failing on incompatible native resume handles or leaking post-rewind messages.
 */
export function buildCrossEngineRewindHandoffSummary(params: {
  remainingMessages: readonly Message[];
  priorCompaction?: SessionCompaction;
  previousHarness?: string;
  activeHarness?: string;
  maxChars?: number;
  maskText?: (text: string) => string;
}): string | undefined {
  const {
    remainingMessages,
    priorCompaction,
    previousHarness,
    activeHarness,
    maxChars = MAX_REWIND_HANDOFF_CHARS,
    maskText,
  } = params;
  const redact = (raw: string): string => {
    const inlineRedacted = redactInlineSecrets(raw, '[REDACTED]');
    return maskText ? maskText(inlineRedacted) : inlineRedacted;
  };
  const survivingTurns = remainingMessages.filter(
    (m) => (m.role === 'user' || m.role === 'assistant') && m.kind !== 'compaction',
  );
  const validCompaction =
    priorCompaction && !priorCompaction.invalidated && priorCompaction.summary.trim() ? priorCompaction : undefined;
  if (survivingTurns.length === 0 && !validCompaction) return undefined;

  const headerParts = [
    '<rewind_handoff>',
    `Conversation was rewound across a model/engine boundary${previousHarness && activeHarness ? ` (${previousHarness} -> ${activeHarness})` : ''}.`,
    'Continue cleanly from the preserved turns prior to the rewind point; ignore any abandoned post-rewind branches.',
  ];
  const footer = '</rewind_handoff>';
  let budget = Math.max(512, maxChars - headerParts.join('\n').length - footer.length - 64);

  const sections: string[] = [];
  if (validCompaction) {
    const summaryText = redact(validCompaction.summary.trim());
    const clippedSummary =
      summaryText.length > Math.floor(budget * 0.45)
        ? `${summaryText.slice(0, Math.floor(budget * 0.45))}…`
        : summaryText;
    sections.push(`Earlier compacted context:\n${clippedSummary}`);
    budget -= clippedSummary.length + 32;
  }

  const uncoveredTurns = validCompaction
    ? survivingTurns.filter((m) => m.seq > validCompaction.coveredUntilSeq)
    : survivingTurns;

  const keptLines: string[] = [];
  for (let i = uncoveredTurns.length - 1; i >= 0; i -= 1) {
    const msg = uncoveredTurns[i]!;
    const roleLabel = msg.role === 'user' ? 'User' : 'Assistant';
    const clean = redact(renderMentionDisplayText(msg.text).trim());
    if (!clean) continue;
    const line = `[${roleLabel}] ${clean}`;
    if (line.length > budget && keptLines.length > 0) break;
    const clipped = line.length > budget ? `${line.slice(0, Math.max(64, budget - 1))}…` : line;
    keptLines.unshift(clipped);
    budget -= clipped.length + 1;
    if (budget <= 128) break;
  }

  if (keptLines.length > 0) {
    sections.push(`Preserved turns before rewind:\n${keptLines.join('\n')}`);
  }

  if (sections.length === 0) return undefined;
  const full = [...headerParts, ...sections, footer].join('\n\n');
  return maskText ? maskText(full) : full;
}
