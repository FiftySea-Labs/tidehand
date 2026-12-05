import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import {
  trimBareUrlPunctuation,
  type ConversationRuntimeSummary,
  type StructuredContextRef,
} from '@tidehand/composer-kit';
import {
  MOBILE_CONTEXT_CAPABILITY,
  type FlowStepExecutionState,
  type MobileClientContext,
  type RemoteRpcClient,
} from '@tidehand/remote-protocol';
import { resolveMobileSettingsTarget } from './controlAndInsightsStore';

export interface MobileBotSummary {
  id: string;
  name: string;
  role?: string;
  summary?: string;
  avatarColor?: string;
  avatar?: EntityAvatarConfig;
  hasWorkspace?: boolean;
  workspaceLabel?: string;
  starterPrompts?: string[];
  groupId?: string;
  version?: number;
  updatedAt?: number;
  permissionPolicy?: 'ask' | 'workspace_auto' | 'trusted';
  allowWebSearch?: boolean;
  allowShell?: boolean;
  autoCompactThreshold?: number;
  dedicatedPrincipalId?: string;
  archived?: boolean;
  selection?: Record<string, unknown>;
}

export interface MobileConversationItem {
  id: string;
  botId: string;
  title: string;
  purpose?: 'chat' | 'schedule' | 'call' | 'channel';
  purposeRef?: string;
  version?: number;
  updatedAt?: number;
  archived?: boolean;
  pinned?: boolean;
  planMode?: boolean;
  runtimeSummary?: ConversationRuntimeSummary;
}

export interface MobileChatAttachment {
  id: string;
  name: string;
  mimeType?: string;
  kind?: string;
  /** Local cached/picked file URI used for zero-flicker thumbnail previews. */
  localUri?: string;
}

export interface MobileDelegationResultMeta {
  taskId: string;
  childRunId: string;
  targetBotId: string;
  targetBotName: string;
  status: string;
  requestSummary: string;
  resultExcerpt?: string;
  durationMs?: number;
  error?: string;
}

export interface MobileAsyncBotTask {
  id: string;
  parentBotId: string;
  parentSessionId?: string;
  parentRunId: string;
  targetBotId: string;
  targetBotName: string;
  childRunId: string;
  requestSummary: string;
  status: string;
  createdAt: number;
  updatedAt: number;
  endedAt?: number;
  durationMs?: number;
  resultExcerpt?: string;
  error?: string;
}

export interface MobileChatMessage {
  id: string;
  seq?: number;
  role: 'user' | 'assistant' | 'system';
  text: string;
  createdAt: number;
  pending?: boolean;
  requestId?: string;
  runId?: string;
  attachmentIds?: string[];
  attachments?: MobileChatAttachment[];
  uiBlocks?: Array<Record<string, unknown>>;
  kind?: 'compaction' | 'delegation_result';
  delegation?: MobileDelegationResultMeta;
}

export interface MobileModelPluginCapabilities {
  tools?: boolean;
  permissionGate?: boolean;
  sameTurnSteer?: boolean;
  efforts?: boolean;
  models?: boolean;
  streamingMode?: 'token' | 'step-committed';
}

export interface MobileModelCatalog {
  connections: Array<{
    id: string;
    name: string;
    kind?: string;
    presetId?: string;
    providerKey?: string;
    pluginCapabilities?: MobileModelPluginCapabilities;
    enabled?: boolean;
    removed?: boolean;
    disconnected?: boolean;
    status?: string;
  }>;
  models: Array<{
    id: string;
    modelId?: string;
    connectionId?: string;
    label?: string;
    name?: string;
    modelKey?: string;
    streamingMode?: 'token' | 'step-committed';
    disabled?: boolean;
    hidden?: boolean;
    available?: boolean;
  }>;
  routes: Array<{
    id: string;
    name: string;
    kind?: string;
    enabled?: boolean;
    available?: boolean;
    connectionIds?: string[];
    candidates?: Array<{ connectionId: string; enabled?: boolean }>;
  }>;
  selection?: Record<string, unknown>;
  botSelection?: Record<string, unknown>;
  botInheritsFlow?: boolean;
}

export interface MobileQueuedItem {
  runId: string;
  text: string;
  createdAt: number;
  lockedUntil?: number;
}

export interface MobileRunErrorDetail {
  errRef?: string;
  protocolCode?: string | number;
  protocolMessage?: string;
  reason?: string;
  field?: string;
  stderrTail?: string[];
  [key: string]: unknown;
}

export interface MobileFailedRunSummary {
  runId: string;
  status: 'failed' | 'interrupted';
  error: string;
  errorDetail?: MobileRunErrorDetail;
  endedAt?: number;
  durationMs?: number;
  modelLabel?: string;
  reasoningText?: string;
  steps?: Array<{ id: string; title: string; status: string; summary?: string }>;
  userMessageId?: string;
  /** False for proactive/scheduled/webhook triggers that cannot be retried via conversations.retry. */
  retryable?: boolean;
  /** Distinguishes real-time failures from hydrated history to prevent spurious haptics on reopen. */
  source?: 'live' | 'hydrated';
}

export interface MobileActiveRunStream {
  runId: string;
  status: string;
  text: string;
  reasoningText: string;
  steps: Array<{ id: string; title: string; status: string; summary?: string }>;
  stepResults?: Record<string, FlowStepExecutionState>;
  uiBlocks?: Array<Record<string, unknown>>;
  error?: string;
  errorDetail?: MobileRunErrorDetail;
  endedAt?: number;
  lastSeq: number;
}

export interface MobileHydratedActiveRun extends MobileActiveRunStream {
  sessionId?: string;
}

const ACTIVE_BOT_RUN_STATUSES = new Set(['queued', 'running', 'preparing', 'waiting_approval', 'waiting_input']);

/**
 * Normalizes active runs returned by `conversations.openBot` into mobile live stream
 * snapshots so opening a BOT conversation immediately binds to in-flight runs started
 * via Flow handoff, Desktop, or schedules.
 */
export function normalizeActiveBotRuns(rawActiveRuns: unknown): MobileHydratedActiveRun[] {
  if (!Array.isArray(rawActiveRuns)) return [];
  const out: MobileHydratedActiveRun[] = [];
  for (const item of rawActiveRuns) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const runId = typeof obj.id === 'string' ? obj.id.trim() : typeof obj.runId === 'string' ? obj.runId.trim() : '';
    const status = typeof obj.status === 'string' ? obj.status : '';
    if (!runId || !ACTIVE_BOT_RUN_STATUSES.has(status)) continue;
    const req =
      obj.request && typeof obj.request === 'object' && !Array.isArray(obj.request)
        ? (obj.request as Record<string, unknown>)
        : undefined;
    const target =
      req?.target && typeof req.target === 'object' && !Array.isArray(req.target)
        ? (req.target as Record<string, unknown>)
        : undefined;
    const sessionId =
      typeof target?.sessionId === 'string' && target.sessionId.trim()
        ? target.sessionId.trim()
        : typeof obj.sessionId === 'string' && obj.sessionId.trim()
          ? obj.sessionId.trim()
          : undefined;
    const rawSteps = Array.isArray(obj.steps) ? obj.steps : [];
    const steps: Array<{ id: string; title: string; status: string; summary?: string }> = [];
    for (let i = 0; i < rawSteps.length; i += 1) {
      const s = rawSteps[i];
      if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
      const row = s as Record<string, unknown>;
      const id = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : `step-${i}`;
      const title =
        typeof row.label === 'string' && row.label.trim()
          ? row.label.trim()
          : typeof row.title === 'string' && row.title.trim()
            ? row.title.trim()
            : typeof row.name === 'string' && row.name.trim()
              ? row.name.trim()
              : 'Step';
      const stepStatus = typeof row.status === 'string' && row.status.trim() ? row.status.trim() : 'running';
      const summary = typeof row.summary === 'string' && row.summary.trim() ? row.summary : undefined;
      steps.push({ id, title, status: stepStatus, ...(summary ? { summary } : {}) });
    }
    const uiBlocks = Array.isArray(obj.uiBlocks)
      ? obj.uiBlocks.filter((b): b is Record<string, unknown> =>
          Boolean(b && typeof b === 'object' && !Array.isArray(b)),
        )
      : undefined;
    const text = typeof obj.text === 'string' ? obj.text : '';
    const reasoningText =
      typeof obj.reasoning === 'string'
        ? obj.reasoning
        : typeof obj.reasoningText === 'string'
          ? obj.reasoningText
          : '';
    const lastSeq = typeof obj.lastSeq === 'number' && Number.isFinite(obj.lastSeq) ? obj.lastSeq : 0;
    const detail = asErrorDetail(obj.errorDetail);
    out.push({
      runId,
      ...(sessionId ? { sessionId } : {}),
      status,
      text,
      reasoningText,
      steps,
      ...(uiBlocks && uiBlocks.length > 0 ? { uiBlocks } : {}),
      ...(typeof obj.error === 'string' && obj.error.trim() ? { error: obj.error.trim() } : {}),
      ...(detail ? { errorDetail: detail } : {}),
      ...(typeof obj.endedAt === 'number' ? { endedAt: obj.endedAt } : {}),
      lastSeq,
    });
  }
  return out;
}

function asErrorDetail(raw: unknown): MobileRunErrorDetail | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  return raw as MobileRunErrorDetail;
}

export function normalizeMobileFailedRunSummary(raw: unknown): MobileFailedRunSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const runId = typeof obj.id === 'string' ? obj.id : typeof obj.runId === 'string' ? obj.runId : '';
  const status = obj.status === 'interrupted' ? 'interrupted' : obj.status === 'failed' ? 'failed' : null;
  const error = typeof obj.error === 'string' && obj.error.trim() ? obj.error.trim() : '';
  if (!runId || !status || !error) return null;
  const actualModel =
    obj.actualModel && typeof obj.actualModel === 'object' && !Array.isArray(obj.actualModel)
      ? (obj.actualModel as Record<string, unknown>)
      : undefined;
  const modelParts = [
    typeof actualModel?.connectionName === 'string' ? actualModel.connectionName : undefined,
    typeof actualModel?.modelId === 'string' ? actualModel.modelId : undefined,
  ].filter(Boolean);
  const modelLabel =
    typeof obj.modelLabel === 'string' ? obj.modelLabel : modelParts.length > 0 ? modelParts.join(' · ') : undefined;
  const timing =
    obj.timing && typeof obj.timing === 'object' && !Array.isArray(obj.timing)
      ? (obj.timing as Record<string, unknown>)
      : undefined;
  const durationMs =
    typeof obj.durationMs === 'number'
      ? obj.durationMs
      : typeof timing?.durationMs === 'number'
        ? timing.durationMs
        : undefined;
  const req =
    obj.request && typeof obj.request === 'object' && !Array.isArray(obj.request)
      ? (obj.request as Record<string, unknown>)
      : undefined;
  const reqInput =
    req?.input && typeof req.input === 'object' && !Array.isArray(req.input)
      ? (req.input as Record<string, unknown>)
      : undefined;
  const userMessageId =
    typeof obj.userMessageId === 'string'
      ? obj.userMessageId
      : typeof reqInput?.messageId === 'string'
        ? reqInput.messageId
        : undefined;
  const reasoningText =
    typeof obj.reasoningText === 'string'
      ? obj.reasoningText
      : typeof obj.reasoning === 'string'
        ? obj.reasoning
        : undefined;
  const steps = Array.isArray(obj.steps)
    ? obj.steps
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object' && !Array.isArray(s)))
        .map((s, idx) => ({
          id: typeof s.id === 'string' ? s.id : `step-${idx}`,
          title:
            typeof s.title === 'string'
              ? s.title
              : typeof s.label === 'string'
                ? s.label
                : typeof s.name === 'string'
                  ? s.name
                  : 'Step',
          status: typeof s.status === 'string' ? s.status : 'failed',
          summary: typeof s.summary === 'string' ? s.summary : undefined,
        }))
    : undefined;
  const trigger = typeof req?.trigger === 'string' ? req.trigger : undefined;
  const retryable = typeof obj.retryable === 'boolean' ? obj.retryable : trigger ? trigger === 'bot_message' : true;
  const source = obj.source === 'live' ? 'live' : 'hydrated';
  return {
    runId,
    status,
    error,
    ...(asErrorDetail(obj.errorDetail) ? { errorDetail: asErrorDetail(obj.errorDetail) } : {}),
    ...(typeof obj.endedAt === 'number' ? { endedAt: obj.endedAt } : {}),
    ...(typeof durationMs === 'number' ? { durationMs } : {}),
    ...(modelLabel ? { modelLabel } : {}),
    ...(reasoningText ? { reasoningText } : {}),
    ...(steps && steps.length > 0 ? { steps } : {}),
    ...(userMessageId ? { userMessageId } : {}),
    retryable,
    source,
  };
}

export type InlineMarkdownSpan =
  | { kind: 'text'; text: string }
  | { kind: 'bold'; text: string }
  | { kind: 'italic'; text: string }
  | { kind: 'strike'; text: string }
  | { kind: 'math'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'link'; label: string; url: string };

export type RichContentBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'blockquote'; text: string }
  | { kind: 'code'; language: string; code: string }
  | { kind: 'table'; headers: string[]; rows: string[][] }
  | { kind: 'math'; expression: string }
  | { kind: 'hr' };

/**
 * Pure-TS inline Markdown tokenizer supporting bold, italic, strikethrough,
 * inline math (`$...$`), inline code, and safe https/http links without
 * external native dependencies.
 */
export function stripOuterInlineMarkdown(label: string): string {
  let text = label.trim();
  for (let i = 0; i < 3; i += 1) {
    if (text.length >= 2 && text.startsWith('`') && text.endsWith('`') && !text.slice(1, -1).includes('`')) {
      text = text.slice(1, -1).trim();
    } else if (text.length >= 4 && text.startsWith('**') && text.endsWith('**')) {
      text = text.slice(2, -2).trim();
    } else if (text.length >= 4 && text.startsWith('~~') && text.endsWith('~~')) {
      text = text.slice(2, -2).trim();
    } else if (text.length >= 2 && text.startsWith('*') && text.endsWith('*') && !text.startsWith('**')) {
      text = text.slice(1, -1).trim();
    } else {
      break;
    }
  }
  return text;
}

/**
 * Maps a normalized TideHand internal route (`flows/id`, `flows/id/runs/runId`,
 * `bots/id`, `groups/id`, `runs/id`, `settings[/section]`) to an Expo Router href.
 */
export function resolveMobileInternalRouteHref(internalRoute: string): string | null {
  const cleaned = internalRoute
    .trim()
    .replace(/^#?\/+/, '')
    .replace(/\/+$/, '');
  if (!cleaned) return null;
  const segments = cleaned.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null;

  if (segments[0] === 'settings') {
    const settingsTarget = resolveMobileSettingsTarget(cleaned);
    if (!settingsTarget) return null;
    return settingsTarget.kind === 'mobile_settings' ? settingsTarget.route : '/(tabs)/settings';
  }
  if (segments[0] === 'bots' && segments.length === 2) {
    return `/bots/${encodeURIComponent(segments[1]!)}`;
  }
  if (segments[0] === 'groups' && segments.length === 2) {
    return `/groups/${encodeURIComponent(segments[1]!)}`;
  }
  if (segments[0] === 'flows' && segments.length === 2) {
    return `/flows/${encodeURIComponent(segments[1]!)}`;
  }
  if (segments[0] === 'flows' && segments.length === 4 && segments[2] === 'runs') {
    return `/flows/${encodeURIComponent(segments[1]!)}/runs/${encodeURIComponent(segments[3]!)}`;
  }
  if (segments[0] === 'runs' && segments.length === 2) {
    return '/(tabs)/flows';
  }
  return null;
}

export function parseInlineSpans(input: string): InlineMarkdownSpan[] {
  const spans: InlineMarkdownSpan[] = [];
  const tokenRe =
    /`([^`\n]+)`|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\$([^$\n]+)\$|\*([^*\n]+)\*|\[([^\]\n]+)\]\(((?:[^\s()]|\([^\s()]*\))+)\)|(https?:\/\/[^\s<>[\]\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(input)) !== null) {
    if (match.index > lastIndex) {
      spans.push({ kind: 'text', text: input.slice(lastIndex, match.index) });
    }
    if (match[1] !== undefined) {
      spans.push({ kind: 'code', text: match[1] });
    } else if (match[2] !== undefined) {
      spans.push({ kind: 'bold', text: match[2] });
    } else if (match[3] !== undefined) {
      spans.push({ kind: 'strike', text: match[3] });
    } else if (match[4] !== undefined) {
      spans.push({ kind: 'math', text: match[4] });
    } else if (match[5] !== undefined) {
      spans.push({ kind: 'italic', text: match[5] });
    } else if (match[6] !== undefined && match[7] !== undefined) {
      spans.push({ kind: 'link', label: match[6], url: match[7] });
    } else if (match[8] !== undefined) {
      const { url, trailing } = trimBareUrlPunctuation(match[8]);
      if (url) {
        spans.push({ kind: 'link', label: url, url });
      }
      if (trailing) {
        spans.push({ kind: 'text', text: trailing });
      }
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < input.length) {
    spans.push({ kind: 'text', text: input.slice(lastIndex) });
  }
  return spans.length > 0 ? spans : [{ kind: 'text', text: input }];
}

/**
 * Lightweight pure-TS rich block tokenizer for mobile Markdown streaming (M09 §3):
 * splits headings, fenced code blocks, Markdown tables, lists, blockquotes,
 * and paragraphs cleanly without blocking the JS thread.
 */
export function parseRichBlocks(markdown: string): RichContentBlock[] {
  const blocks: RichContentBlock[] = [];
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  const isTableStart = (idx: number) =>
    idx + 1 < lines.length &&
    lines[idx]!.includes('|') &&
    /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(lines[idx + 1]!);

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().length === 0) {
      i++;
      continue;
    }

    const fence = /^```([A-Za-z0-9_+-]*)\s*$/.exec(line);
    if (fence) {
      const language = fence[1] || 'text';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: 'code', language, code: codeLines.join('\n') });
      continue;
    }

    if (/^\s*\$\$\s*$/.test(line)) {
      const mathLines: string[] = [];
      i++;
      while (i < lines.length && !/^\s*\$\$\s*$/.test(lines[i]!)) {
        mathLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: 'math', expression: mathLines.join('\n').trim() });
      continue;
    }

    const singleLineMath = /^\s*\$\$(.+)\$\$\s*$/.exec(line);
    if (singleLineMath) {
      blocks.push({ kind: 'math', expression: singleLineMath[1]!.trim() });
      i++;
      continue;
    }

    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push({ kind: 'hr' });
      i++;
      continue;
    }

    if (isTableStart(i)) {
      const splitRow = (raw: string) =>
        raw
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((cell) => cell.trim());
      const headers = splitRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes('|') && lines[i]!.trim().length > 0) {
        rows.push(splitRow(lines[i]!));
        i++;
      }
      blocks.push({ kind: 'table', headers, rows });
      continue;
    }

    const heading = /^\s{0,3}(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      const cleaned = heading[2]!.trim().replace(/\s+#+\s*$/, '');
      if (cleaned.length > 0) {
        blocks.push({
          kind: 'heading',
          level: heading[1]!.length as 1 | 2 | 3 | 4,
          text: cleaned,
        });
      }
      i++;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push({ kind: 'blockquote', text: quoteLines.join('\n').trim() });
      continue;
    }

    const unordered = /^\s*[-*+]\s+(.+)$/.exec(line);
    if (unordered) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = /^\s*[-*+]\s+(.+)$/.exec(lines[i]!);
        if (!m) break;
        items.push(m[1]!.trim());
        i++;
      }
      blocks.push({ kind: 'list', ordered: false, items });
      continue;
    }

    const ordered = /^\s*\d+[.)]\s+(.+)$/.exec(line);
    if (ordered) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = /^\s*\d+[.)]\s+(.+)$/.exec(lines[i]!);
        if (!m) break;
        items.push(m[1]!.trim());
        i++;
      }
      blocks.push({ kind: 'list', ordered: true, items });
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim().length > 0 &&
      !/^```/.test(lines[i]!) &&
      !/^\s*\$\$/.test(lines[i]!) &&
      !/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i]!) &&
      !/^\s{0,3}#{1,4}\s+/.test(lines[i]!) &&
      !/^\s*>\s?/.test(lines[i]!) &&
      !/^\s*[-*+]\s+/.test(lines[i]!) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]!) &&
      !isTableStart(i)
    ) {
      paraLines.push(lines[i]!);
      i++;
    }
    if (paraLines.length) {
      blocks.push({ kind: 'paragraph', text: paraLines.join('\n') });
    } else {
      i++;
    }
  }

  return blocks;
}

export interface MobileConversationSearchHit {
  sessionId: string;
  messageId?: string;
  snippet: string;
  title?: string;
}

/**
 * Normalizes both nested host search results (`{ session, message }`) and
 * pre-flattened search hit records into a uniform mobile search hit array.
 */
export function normalizeConversationSearchHits(raw: unknown): MobileConversationSearchHit[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { items?: unknown } | null)?.items)
      ? (raw as { items: unknown[] }).items
      : Array.isArray((raw as { results?: unknown } | null)?.results)
        ? (raw as { results: unknown[] }).results
        : [];

  const hits: MobileConversationSearchHit[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const nestedSession =
      item.session && typeof item.session === 'object' ? (item.session as Record<string, unknown>) : undefined;
    const nestedMessage =
      item.message && typeof item.message === 'object' ? (item.message as Record<string, unknown>) : undefined;

    const sessionId =
      typeof item.sessionId === 'string' && item.sessionId
        ? item.sessionId
        : typeof nestedSession?.id === 'string' && nestedSession.id
          ? nestedSession.id
          : '';
    if (!sessionId) continue;

    const messageId =
      typeof item.messageId === 'string' && item.messageId
        ? item.messageId
        : typeof nestedMessage?.id === 'string' && nestedMessage.id
          ? nestedMessage.id
          : undefined;
    const title =
      typeof item.title === 'string' && item.title.trim()
        ? item.title.trim()
        : typeof nestedSession?.title === 'string' && nestedSession.title.trim()
          ? nestedSession.title.trim()
          : undefined;
    const snippetSource =
      typeof item.snippet === 'string' && item.snippet.trim()
        ? item.snippet.trim()
        : typeof nestedMessage?.text === 'string' && nestedMessage.text.trim()
          ? nestedMessage.text.trim()
          : (title ?? '');

    hits.push({
      sessionId,
      ...(messageId ? { messageId } : {}),
      ...(title ? { title } : {}),
      snippet: snippetSource,
    });
  }
  return hits;
}

/**
 * Deterministic idempotent BOT conversation controller for Mobile (M09).
 *
 * Guarantees:
 * - Reuses the exact same `requestId` across weak-network retries (`AC-M09-4`);
 * - Accumulates `run.delta` / `run.step` / `run.settled` in seq order;
 * - Supports live `steerCapability` probe, `steerActive`, `promoteQueuedToSteer`
 *   with explicit `steered` vs `queued` feedback, and 60s `lockQueuedEdit` lock;
 * - Sends `runs.cancel` over the high-priority `control` lane.
 */
export function createBotChatController(
  client: RemoteRpcClient,
  makeId: () => string = () => `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
) {
  const outbox = new Map<
    string,
    {
      botId: string;
      sessionId: string;
      text: string;
      attachmentIds?: string[];
      contextRefs?: StructuredContextRef[];
      requestId: string;
    }
  >();
  const activeRuns = new Map<string, MobileActiveRunStream>();
  const inFlightCatchUps = new Map<string, Promise<MobileActiveRunStream | undefined>>();
  const listeners = new Set<(caughtUpRunId?: string) => void>();

  const emit = (caughtUpRunId?: string) => {
    for (const fn of listeners) fn(caughtUpRunId);
  };

  function cloneStream(stream: MobileActiveRunStream): MobileActiveRunStream {
    return {
      ...stream,
      steps: [...stream.steps],
      ...(stream.uiBlocks ? { uiBlocks: [...stream.uiBlocks] } : {}),
    };
  }

  function applyRunEventToStream(
    current: MobileActiveRunStream,
    seq: number,
    type: string,
    payload: Record<string, unknown>,
  ): void {
    current.lastSeq = Math.max(current.lastSeq, seq);

    if (type === 'delta' || type === 'run.delta') {
      const chunk =
        typeof payload.text === 'string' ? payload.text : typeof payload.delta === 'string' ? payload.delta : '';
      if (chunk) current.text += chunk;
      const reasoning = typeof payload.reasoning === 'string' ? payload.reasoning : '';
      if (reasoning) current.reasoningText += reasoning;
    } else if (type === 'reasoning_delta' || type === 'run.reasoning') {
      const reasoning = typeof payload.text === 'string' ? payload.text : '';
      if (reasoning) current.reasoningText += reasoning;
    } else if (type === 'step' || type === 'run.step') {
      const stepId = typeof payload.id === 'string' ? payload.id : `step-${seq}`;
      const title = typeof payload.title === 'string' ? payload.title : 'Step';
      const status = typeof payload.status === 'string' ? payload.status : 'running';
      const summary = typeof payload.summary === 'string' ? payload.summary : undefined;
      const idx = current.steps.findIndex((s) => s.id === stepId);
      if (idx >= 0) current.steps[idx] = { id: stepId, title, status, summary };
      else current.steps.push({ id: stepId, title, status, summary });
    } else if (type === 'dag_steps' || type === 'run.dagSteps') {
      const nextStepResults = payload.stepResults;
      if (nextStepResults && typeof nextStepResults === 'object' && !Array.isArray(nextStepResults)) {
        current.stepResults = nextStepResults as Record<string, FlowStepExecutionState>;
      }
    } else if (type === 'ui_block' || type === 'run.uiBlock') {
      const candidate = payload.block ?? payload;
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        const block = candidate as Record<string, unknown>;
        const blockId = typeof block.id === 'string' && block.id.length > 0 ? block.id : undefined;
        if (blockId) {
          const existingBlocks = current.uiBlocks ?? [];
          const idx = existingBlocks.findIndex((item) => item && typeof item === 'object' && item.id === blockId);
          current.uiBlocks =
            idx >= 0 ? existingBlocks.map((item, i) => (i === idx ? block : item)) : [...existingBlocks, block];
        }
      }
    } else if (type === 'settled' || type === 'run.settled') {
      current.status = typeof payload.status === 'string' ? payload.status : 'succeeded';
      if (typeof payload.text === 'string' && payload.text.length > current.text.length) {
        current.text = payload.text;
      }
      if (typeof payload.error === 'string' && payload.error.trim()) {
        current.error = payload.error.trim();
      }
      const detail = asErrorDetail(payload.errorDetail);
      if (detail) {
        current.errorDetail = detail;
      }
      current.endedAt = Date.now();
    } else if (type === 'started') {
      current.status = 'running';
    }
  }

  function isTerminalStatus(status: string | undefined): boolean {
    return (
      status === 'succeeded' ||
      status === 'partial' ||
      status === 'failed' ||
      status === 'cancelled' ||
      status === 'interrupted'
    );
  }

  function applyAuthoritativeRunSnapshot(
    current: MobileActiveRunStream,
    raw: Record<string, unknown>,
  ): MobileActiveRunStream {
    const next = cloneStream(current);
    if (typeof raw.status === 'string' && raw.status.trim()) {
      next.status = raw.status.trim();
    }
    if (typeof raw.lastSeq === 'number' && raw.lastSeq > next.lastSeq) {
      next.lastSeq = raw.lastSeq;
    }
    if (typeof raw.text === 'string' && raw.text.length >= next.text.length) {
      next.text = raw.text;
    }
    if (typeof raw.reasoning === 'string' && raw.reasoning.length >= next.reasoningText.length) {
      next.reasoningText = raw.reasoning;
    }
    if (typeof raw.error === 'string' && raw.error.trim()) {
      next.error = raw.error.trim();
    }
    const detail = asErrorDetail(raw.errorDetail);
    if (detail) {
      next.errorDetail = detail;
    }
    if (raw.result && typeof raw.result === 'object' && !Array.isArray(raw.result)) {
      const stepResults = (raw.result as Record<string, unknown>).stepResults;
      if (stepResults && typeof stepResults === 'object' && !Array.isArray(stepResults)) {
        next.stepResults = stepResults as Record<string, FlowStepExecutionState>;
      }
    }
    if (Array.isArray(raw.steps) && raw.steps.length >= next.steps.length) {
      next.steps = raw.steps
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
        .map((s, idx) => ({
          id: typeof s.id === 'string' ? s.id : `step-${idx}`,
          title:
            typeof s.title === 'string' && s.title.trim()
              ? s.title
              : typeof s.label === 'string' && s.label.trim()
                ? s.label
                : typeof s.name === 'string' && s.name.trim()
                  ? s.name
                  : `Step ${idx + 1}`,
          status: typeof s.status === 'string' ? s.status : 'confirmed',
          summary: typeof s.summary === 'string' ? s.summary : undefined,
        }));
    }
    if (typeof raw.endedAt === 'number') {
      next.endedAt = raw.endedAt;
    } else if (isTerminalStatus(next.status) && next.endedAt === undefined) {
      next.endedAt = Date.now();
    }
    return next;
  }

  async function catchUpRunInternal(runId: string): Promise<MobileActiveRunStream | undefined> {
    const existingPromise = inFlightCatchUps.get(runId);
    if (existingPromise) return existingPromise;
    const task = (async () => {
      const initial = activeRuns.get(runId);
      let cursor = initial?.lastSeq ?? 0;
      await client.subscribe([`run:${runId}`]).catch(() => {});

      const latest = activeRuns.get(runId);
      let current: MobileActiveRunStream = latest
        ? cloneStream(latest)
        : {
            runId,
            status: 'running',
            text: '',
            reasoningText: '',
            steps: [],
            lastSeq: cursor,
          };

      const PAGE_LIMIT = 500;
      const MAX_PAGES = 4;

      for (let page = 0; page < MAX_PAGES; page++) {
        const events = await client.invoke<Array<{ seq?: number; type?: string; payload?: Record<string, unknown> }>>(
          'runs.events',
          { runId, afterSeq: cursor, limit: PAGE_LIMIT },
        );
        if (!Array.isArray(events) || events.length === 0) break;
        let maxSeqInPage = cursor;
        for (const item of events) {
          const seq = typeof item.seq === 'number' ? item.seq : 0;
          if (seq > maxSeqInPage) maxSeqInPage = seq;
          if (seq > 0 && seq <= current.lastSeq) continue;
          applyRunEventToStream(current, seq, item.type ?? '', item.payload ?? {});
        }
        if (isTerminalStatus(current.status)) break;
        if (events.length < PAGE_LIMIT || maxSeqInPage <= cursor) break;
        cursor = maxSeqInPage;
      }

      // Whenever the event catch-up finishes without seeing a terminal event (e.g., 1000+ events
      // exceeding MAX_PAGES, legacy hosts capping at 200 events, or host crash recovery marking
      // `interrupted` without emitting a `settled` event), reconcile against authoritative `runs.get`.
      if (!isTerminalStatus(current.status)) {
        const snapshot = await client.invoke<Record<string, unknown> | null>('runs.get', { runId }).catch(() => null);
        if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
          current = applyAuthoritativeRunSnapshot(current, snapshot);
        }
      }

      activeRuns.set(runId, current);
      emit(runId);
      return current;
    })();
    inFlightCatchUps.set(runId, task);
    try {
      return await task;
    } finally {
      if (inFlightCatchUps.get(runId) === task) {
        inFlightCatchUps.delete(runId);
      }
    }
  }

  const unsubscribeEvents = client.onTopicEvent((ev) => {
    if (!ev.topic.startsWith('run:')) return;
    const runId = ev.topic.slice(4);
    const existing = activeRuns.get(runId);
    if (existing && ev.seq > 0 && ev.seq <= existing.lastSeq) return;

    // If a coalesced delta frame overlaps with a hydrated snapshot cursor (`fromSeq <= lastSeq < seq`),
    // avoid blind string concatenation and replay exact un-coalesced events after `lastSeq`.
    const isCoalescedDelta =
      ev.type === 'delta' || ev.type === 'run.delta' || ev.type === 'reasoning_delta' || ev.type === 'run.reasoning';
    const fromSeq = typeof ev.payload.fromSeq === 'number' ? ev.payload.fromSeq : undefined;
    if (
      isCoalescedDelta &&
      existing &&
      existing.lastSeq > 0 &&
      fromSeq !== undefined &&
      fromSeq <= existing.lastSeq &&
      ev.seq > existing.lastSeq
    ) {
      void catchUpRunInternal(runId).catch(() => {});
      return;
    }

    const current: MobileActiveRunStream = existing
      ? cloneStream(existing)
      : {
          runId,
          status: 'running',
          text: '',
          reasoningText: '',
          steps: [],
          lastSeq: 0,
        };
    applyRunEventToStream(current, ev.seq, ev.type, ev.payload);
    activeRuns.set(runId, current);
    emit();
  });

  return {
    subscribe(listener: (caughtUpRunId?: string) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    getActiveRun(runId: string): MobileActiveRunStream | undefined {
      return activeRuns.get(runId);
    },

    /**
     * Seeds or merges a host-hydrated active run snapshot without rewinding a newer local
     * stream cursor (`lastSeq`), mutating prior snapshots, or resurrecting settled runs.
     */
    seedActiveRun(snapshot: MobileActiveRunStream): MobileActiveRunStream {
      const existing = activeRuns.get(snapshot.runId);
      if (existing && (existing.endedAt !== undefined || existing.lastSeq > snapshot.lastSeq)) {
        return existing;
      }
      const merged: MobileActiveRunStream = existing
        ? {
            ...cloneStream(existing),
            status: snapshot.status,
            text: snapshot.text.length > existing.text.length ? snapshot.text : existing.text,
            reasoningText:
              snapshot.reasoningText.length > existing.reasoningText.length
                ? snapshot.reasoningText
                : existing.reasoningText,
            steps: snapshot.steps.length >= existing.steps.length ? [...snapshot.steps] : [...existing.steps],
            ...(snapshot.uiBlocks && snapshot.uiBlocks.length >= (existing.uiBlocks?.length ?? 0)
              ? { uiBlocks: [...snapshot.uiBlocks] }
              : {}),
            lastSeq: Math.max(existing.lastSeq, snapshot.lastSeq),
          }
        : cloneStream(snapshot);
      activeRuns.set(snapshot.runId, merged);
      emit();
      return merged;
    },

    listActiveRunIds(): string[] {
      return [...activeRuns.values()].filter((run) => ACTIVE_BOT_RUN_STATUSES.has(run.status)).map((run) => run.runId);
    },

    /**
     * Replays missed run events after a reconnect or coalesced overlap using the
     * persisted `lastSeq` cursor (`AC-M15-1`), keeping order strict and avoiding duplicates.
     */
    async catchUpRun(runId: string): Promise<MobileActiveRunStream | undefined> {
      return catchUpRunInternal(runId);
    },

    /**
     * Reconciles a run's cached stream state with an authoritative host snapshot (e.g. from
     * `runs.get` or `flows.history`), ensuring already-terminal runs never linger in `running`.
     */
    reconcileRunSnapshot(runId: string, raw: Record<string, unknown>): MobileActiveRunStream {
      const existing = activeRuns.get(runId) ?? {
        runId,
        status: 'running',
        text: '',
        reasoningText: '',
        steps: [],
        lastSeq: 0,
      };
      const merged = applyAuthoritativeRunSnapshot(existing, raw);
      activeRuns.set(runId, merged);
      emit(runId);
      return merged;
    },

    async listBots(): Promise<MobileBotSummary[]> {
      return client.invoke<MobileBotSummary[]>('bots.list', { includeArchived: false });
    },

    async listConversations(botId: string): Promise<MobileConversationItem[]> {
      await client.subscribe([`bot:${botId}:sessions`]);
      return client.invoke<MobileConversationItem[]>('conversations.list', { botId });
    },

    async createConversation(botId: string, title?: string): Promise<MobileConversationItem> {
      return client.invoke<MobileConversationItem>('conversations.create', {
        botId,
        ...(title ? { title } : {}),
      });
    },

    async listModels(): Promise<MobileModelCatalog> {
      const raw = await client.invoke<Partial<MobileModelCatalog>>('models.list', {});
      return {
        connections: Array.isArray(raw?.connections) ? raw.connections : [],
        models: Array.isArray(raw?.models) ? raw.models : [],
        routes: Array.isArray(raw?.routes) ? raw.routes : [],
        selection: raw?.selection,
        botSelection: raw?.botSelection,
        botInheritsFlow: raw?.botInheritsFlow,
      };
    },

    async loadPage(
      botId: string,
      sessionId: string,
      beforeSeq?: number,
      limit = 30,
      ifNoneMatch?: string,
    ): Promise<{
      messages: MobileChatMessage[];
      nextBeforeSeq?: number;
      hasMore: boolean;
      etag?: string;
      unchanged?: boolean;
    }> {
      const raw = await client.invoke<{
        unchanged?: boolean;
        etag?: string;
        items?: MobileChatMessage[];
        messages?: MobileChatMessage[];
        nextBeforeSeq?: number;
        hasMore?: boolean;
      }>('conversations.page', {
        botId,
        sessionId,
        limit,
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        ...(beforeSeq === undefined && ifNoneMatch ? { ifNoneMatch } : {}),
      });
      if (raw?.unchanged === true) {
        return {
          messages: [],
          hasMore: false,
          etag: raw.etag ?? ifNoneMatch,
          unchanged: true,
        };
      }
      const messages = Array.isArray(raw?.items) ? raw.items : Array.isArray(raw?.messages) ? raw.messages : [];
      const nextBeforeSeq = typeof raw?.nextBeforeSeq === 'number' ? raw.nextBeforeSeq : undefined;
      return {
        messages,
        nextBeforeSeq,
        hasMore: Boolean(raw?.hasMore || nextBeforeSeq !== undefined),
        ...(typeof raw?.etag === 'string' ? { etag: raw.etag } : {}),
      };
    },

    /**
     * Opens a BOT in a single composite RPC (`conversations.openBot` under `delta-sync-v1`),
     * falling back to `conversations.list` + `conversations.page` on older hosts.
     */
    async openBot(
      botId: string,
      sessionId?: string,
      limit = 30,
    ): Promise<{
      sessions: MobileConversationItem[];
      activeSessionId?: string;
      activeRuns?: MobileHydratedActiveRun[];
      latestFailedRun?: MobileFailedRunSummary | null;
      page?: {
        messages: MobileChatMessage[];
        nextBeforeSeq?: number;
        hasMore: boolean;
        etag?: string;
      };
    }> {
      if (client.hasNegotiatedCapability('delta-sync-v1')) {
        try {
          const raw = await client.invoke<{
            sessions?: MobileConversationItem[];
            activeSessionId?: string | null;
            activeRuns?: unknown;
            etag?: string;
            latestFailedRun?: unknown;
            page?: {
              items?: MobileChatMessage[];
              messages?: MobileChatMessage[];
              nextBeforeSeq?: number;
              hasMore?: boolean;
            } | null;
          }>('conversations.openBot', {
            botId,
            ...(sessionId ? { sessionId } : {}),
            limit,
          });
          const sessions = Array.isArray(raw?.sessions) ? raw.sessions : [];
          const activeSessionId =
            typeof raw?.activeSessionId === 'string' && raw.activeSessionId ? raw.activeSessionId : undefined;
          const activeRuns = normalizeActiveBotRuns(raw?.activeRuns);
          const hasLatestFailedField = Boolean(raw && typeof raw === 'object' && 'latestFailedRun' in raw);
          const latestFailedRun = hasLatestFailedField
            ? normalizeMobileFailedRunSummary(raw?.latestFailedRun)
            : undefined;
          const rawPage = raw?.page;
          if (!activeSessionId || !rawPage) {
            return {
              sessions,
              activeSessionId,
              ...(activeRuns.length > 0 ? { activeRuns } : {}),
              ...(hasLatestFailedField ? { latestFailedRun } : {}),
            };
          }
          const messages = Array.isArray(rawPage.items)
            ? rawPage.items
            : Array.isArray(rawPage.messages)
              ? rawPage.messages
              : [];
          const nextBeforeSeq = typeof rawPage.nextBeforeSeq === 'number' ? rawPage.nextBeforeSeq : undefined;
          return {
            sessions,
            activeSessionId,
            ...(activeRuns.length > 0 ? { activeRuns } : {}),
            ...(hasLatestFailedField ? { latestFailedRun } : {}),
            page: {
              messages,
              nextBeforeSeq,
              hasMore: Boolean(rawPage.hasMore || nextBeforeSeq !== undefined),
              ...(typeof raw?.etag === 'string' ? { etag: raw.etag } : {}),
            },
          };
        } catch {
          // Graceful fallback to legacy 2-step load below.
        }
      }

      const sessions = await this.listConversations(botId);
      const target =
        (sessionId ? sessions.find((c) => c.id === sessionId) : undefined) ??
        (sessionId ? { id: sessionId, botId, title: 'Session' } : sessions[0]);
      if (!target) return { sessions };
      const page = await this.loadPage(botId, target.id, undefined, limit);
      return {
        sessions,
        activeSessionId: target.id,
        page,
      };
    },

    /**
     * Sends a message with deterministic `requestId`. Passing `draftKey` lets
     * retries after dropped RPC responses reuse the exact same `requestId`.
     */
    async sendMessage(params: {
      botId: string;
      sessionId: string;
      text: string;
      attachmentIds?: string[];
      clientContext?: MobileClientContext;
      contextRefs?: StructuredContextRef[];
      draftKey?: string;
    }): Promise<{ runId?: string; messageId?: string; requestId: string }> {
      const key = params.draftKey ?? `${params.botId}:${params.sessionId}:${params.text}`;
      let entry = outbox.get(key);
      if (!entry) {
        entry = {
          botId: params.botId,
          sessionId: params.sessionId,
          text: params.text,
          attachmentIds: params.attachmentIds,
          contextRefs: params.contextRefs,
          requestId: makeId(),
        };
        outbox.set(key, entry);
      }

      const includeClientContext = Boolean(
        params.clientContext && client.hasNegotiatedCapability(MOBILE_CONTEXT_CAPABILITY),
      );
      const result = await client.invoke<{ runId?: string; messageId?: string }>('conversations.send', {
        botId: entry.botId,
        sessionId: entry.sessionId,
        text: entry.text,
        requestId: entry.requestId,
        ...(entry.attachmentIds?.length ? { attachmentIds: entry.attachmentIds } : {}),
        ...(includeClientContext ? { clientContext: params.clientContext } : {}),
        ...(entry.contextRefs?.length ? { contextRefs: entry.contextRefs } : {}),
      });

      outbox.delete(key);
      if (result?.runId && !client.hasNegotiatedCapability('delta-sync-v1')) {
        void client.subscribe([`run:${result.runId}`]).catch(() => {});
      }
      return { ...result, requestId: entry.requestId };
    },

    async cancelRun(runId: string): Promise<unknown> {
      return client.invoke('runs.cancel', { runId });
    },

    async lockQueuedEdit(runId: string, lock: boolean): Promise<unknown> {
      return client.invoke('runs.lockQueuedEdit', { runId, lock });
    },

    async updateQueued(runId: string, text: string): Promise<unknown> {
      return client.invoke('runs.updateQueued', { runId, text });
    },

    async reorderQueued(runIds: string[]): Promise<unknown> {
      return client.invoke('runs.reorderQueued', { runIds });
    },

    async promoteQueuedToSteer(runId: string): Promise<unknown> {
      return client.invoke('runs.promoteQueuedToSteer', { runId });
    },

    async renameConversation(
      botId: string,
      sessionId: string,
      title: string,
      expectedVersion?: number,
    ): Promise<MobileConversationItem | undefined> {
      return client.invoke<MobileConversationItem | undefined>('conversations.rename', {
        botId,
        sessionId,
        title,
        ...(typeof expectedVersion === 'number' ? { expectedVersion } : {}),
      });
    },

    async archiveConversation(
      botId: string,
      sessionId: string,
      expectedVersion?: number,
    ): Promise<MobileConversationItem | undefined> {
      return client.invoke<MobileConversationItem | undefined>('conversations.archive', {
        botId,
        sessionId,
        ...(typeof expectedVersion === 'number' ? { expectedVersion } : {}),
      });
    },

    async setConversationPinned(
      botId: string,
      sessionId: string,
      pinned: boolean,
    ): Promise<MobileConversationItem | undefined> {
      return client.invoke<MobileConversationItem | undefined>('conversations.setPinned', {
        botId,
        sessionId,
        pinned,
      });
    },

    async markConversationRead(botId: string, sessionId: string): Promise<void> {
      await client.invoke('conversations.markRead', { botId, sessionId });
    },

    async setConversationPlanMode(
      botId: string,
      sessionId: string,
      enabled: boolean,
    ): Promise<MobileConversationItem | undefined> {
      return client.invoke<MobileConversationItem | undefined>('conversations.setPlanMode', {
        botId,
        sessionId,
        enabled,
      });
    },

    async exportConversationMarkdown(
      botId: string,
      sessionId: string,
    ): Promise<{ fileName: string; markdown: string }> {
      return client.invoke<{ fileName: string; markdown: string }>('conversations.exportMarkdown', {
        botId,
        sessionId,
        includeSteps: true,
      });
    },

    async deleteConversationPreview(
      botId: string,
      sessionId: string,
    ): Promise<{
      version?: number;
      messages?: number;
      messageCount?: number;
      runCount?: number;
      activeRunCount?: number;
    }> {
      return client.invoke('conversations.deletePreview', { botId, sessionId });
    },

    async deleteConversation(botId: string, sessionId: string, expectedVersion?: number): Promise<void> {
      let resolvedVersion = expectedVersion;
      if (resolvedVersion === undefined) {
        const preview = await client.invoke<{ version?: number }>('conversations.deletePreview', {
          botId,
          sessionId,
        });
        resolvedVersion = preview?.version;
      }
      await client.invoke('conversations.delete', {
        botId,
        sessionId,
        ...(resolvedVersion !== undefined ? { expectedVersion: resolvedVersion } : {}),
        confirmed: true,
        confirmedHighRisk: true,
      });
    },

    async searchConversations(
      botId: string,
      query: string,
    ): Promise<Array<{ sessionId: string; messageId?: string; snippet: string; title?: string }>> {
      const raw = await client.invoke<unknown>('conversations.search', { botId, query });
      return normalizeConversationSearchHits(raw);
    },

    async retryMessage(
      botId: string,
      sessionId: string,
      messageId?: string,
      runId?: string,
    ): Promise<{ runId?: string }> {
      const res = await client.invoke<{ runId?: string }>('conversations.retry', {
        botId,
        sessionId,
        ...(messageId ? { messageId } : {}),
        ...(runId ? { runId } : {}),
        requestId: makeId(),
      });
      if (res?.runId && !client.hasNegotiatedCapability('delta-sync-v1')) {
        void client.subscribe([`run:${res.runId}`]).catch(() => {});
      }
      return res ?? {};
    },

    async editAndResend(
      botId: string,
      sessionId: string,
      messageId: string,
      text: string,
    ): Promise<{ runId?: string }> {
      const res = await client.invoke<{ runId?: string }>('conversations.editAndResend', {
        botId,
        sessionId,
        messageId,
        text,
        requestId: makeId(),
      });
      if (res?.runId && !client.hasNegotiatedCapability('delta-sync-v1')) {
        void client.subscribe([`run:${res.runId}`]).catch(() => {});
      }
      return res ?? {};
    },

    async steerOrQueue(params: {
      botId: string;
      sessionId: string;
      runId?: string;
      text: string;
    }): Promise<{ delivery: 'steered' | 'queued'; runId?: string }> {
      const cap = await client
        .invoke<{ supported?: boolean }>('runs.steerCapability', {
          botId: params.botId,
          sessionId: params.sessionId,
        })
        .catch(() => ({ supported: false }));

      if (cap?.supported) {
        const res = await client.invoke<{ delivery?: 'steered' | 'queued'; runId?: string }>('runs.steerActive', {
          botId: params.botId,
          sessionId: params.sessionId,
          ...(params.runId ? { runId: params.runId } : {}),
          text: params.text,
          requestId: makeId(),
        });
        return { delivery: res?.delivery === 'steered' ? 'steered' : 'queued', runId: res?.runId };
      }

      const sent = await this.sendMessage({
        botId: params.botId,
        sessionId: params.sessionId,
        text: params.text,
      });
      return { delivery: 'queued', runId: sent.runId };
    },

    async selectModel(botId: string, selection: Record<string, unknown>, expectedVersion?: number) {
      return client.invoke('remote.botSelectModel', {
        botId,
        selection,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
    },

    dispose() {
      unsubscribeEvents();
      listeners.clear();
    },
  };
}
