import { entityInitial, resolveBotAvatar, resolveFlowAvatar, type EntityAvatarConfig } from '@tidehand/avatar-kit';
import { buildLiveActivityAvatarCacheKey } from './liveActivityAvatar';
import {
  clipToVisualColumns,
  extractLatestThinkingSnippet,
  formatLiveActivityStepAction,
  sanitizeLiveActivityCopy,
} from '@tidehand/i18n';
import {
  isReadonlyDelegatedApproval,
  type ConnectionState,
  type EffectiveAclView,
  type UnifiedInboxSnapshot,
} from '@tidehand/remote-protocol';
import type {
  LiveActivityAvatarKind,
  LiveActivityEntityKind,
  LiveActivityPayload,
  LiveActivityPhase,
  LiveActivityProgressMode,
} from '../../../modules/tidehand-live-activity';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileAttentionItem } from '../attention/attentionStore';
import type { MobileActiveRunStream, MobileBotSummary } from '../bots/botChatStore';
import type { MobileFlowSummary } from '../flows/flowStore';
import type { MobileGroupChat } from '../groups/groupChatStore';
import { isRunStatusActive, type RemoteCrossHostAttentionItem, type RemoteRunTarget } from '../../stores/remoteStores';

const MAX_ENTITY_NAME_COLUMNS = 32;
const MAX_DETAIL_COLUMNS = 64;

export interface LiveActivityBotInput extends Pick<MobileBotSummary, 'id' | 'name'> {
  avatarColor?: string;
  avatar?: EntityAvatarConfig;
}

export interface LiveActivityFlowInput extends Pick<MobileFlowSummary, 'id' | 'name'> {
  avatar?: EntityAvatarConfig;
  steps?: readonly { id: string; title?: string }[];
}

export interface LiveActivityInputSnapshot {
  activeRuns: Record<string, MobileActiveRunStream>;
  runTargets: Record<string, RemoteRunTarget>;
  failedRunBySession?: Record<string, { runId?: string; errorDismissed?: boolean }>;
  bots: readonly LiveActivityBotInput[];
  flows: readonly LiveActivityFlowInput[];
  groupChats: readonly Pick<MobileGroupChat, 'id' | 'name'>[];
  attentions: readonly MobileAttentionItem[];
  allPendingAttentions: readonly RemoteCrossHostAttentionItem[];
  unifiedInbox: UnifiedInboxSnapshot | null;
  activeHostId: string | null;
  effectiveAcl?: EffectiveAclView | null;
  connectionState?: ConnectionState;
  subscriptionMode?: 'full' | 'presence' | 'disconnected';
  language: MobileLanguage;
  nowMs?: number;
  fallbackStartedAtMs?: number;
  /** Resolve only the selected portrait. Null signals a pending local preset, undefined an immediate fallback. */
  resolveAvatarFile?: (
    config: EntityAvatarConfig,
    kind: LiveActivityEntityKind,
    name: string,
  ) => string | null | undefined;
  /** Optional map of custom avatar `assetId` -> App Group cached filename (`live-activity-avatars/<file>`). */
  avatarFilesByAssetId?: Readonly<Record<string, string>>;
  /** Optional map of avatar cache key (`preset:<id>:<tone>` or `image:<assetId>`) -> cached filename. */
  avatarFilesByKey?: Readonly<Record<string, string>>;
}

export type LiveActivitySnapshot = Omit<LiveActivityPayload, 'cycleId'> & {
  /** Controller-only hint. Never included in a native payload. */
  avatarPending?: true;
};

export function isDisconnectedForLiveActivity(
  connectionState?: ConnectionState,
  subscriptionMode?: 'full' | 'presence' | 'disconnected',
): boolean {
  if (connectionState?.kind === 'online' && subscriptionMode === 'disconnected') {
    return true;
  }
  if (!connectionState) return false;
  return (
    connectionState.kind === 'unpaired' ||
    connectionState.kind === 'host_offline' ||
    connectionState.kind === 'network_offline' ||
    connectionState.kind === 'revoked'
  );
}

/**
 * Sanitizes free-form text for Live Activity titles/details by stripping raw
 * protocol payloads, Markdown, secrets, local paths, and clipping safely by
 * visual columns.
 */
export function sanitizeLiveActivityText(raw: string | undefined | null, maxChars: number): string {
  if (!raw) return '';
  const sanitized = sanitizeLiveActivityCopy(raw, maxChars);
  if (sanitized) return sanitized;
  // For entity names that might contain punctuation, fall back to control-char stripping
  // only when the string does not look like raw JSON/protocol data.
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || /^[[{]/u.test(cleaned)) return '';
  return clipToVisualColumns(cleaned, maxChars);
}

function buildHostDeepLink(hostId: string | null, subPath: string): string {
  const cleanSub = subPath.replace(/^\/+/, '');
  const trimmedHost = hostId?.trim();
  if (trimmedHost) {
    return `tidehand://host/${encodeURIComponent(trimmedHost)}/${cleanSub}`;
  }
  return `tidehand://${cleanSub}`;
}

interface ResolvedEntityVisual {
  entityKind: LiveActivityEntityKind;
  entityName: string;
  avatarKind: LiveActivityAvatarKind;
  avatarTone: string;
  avatarGlyph: string;
  avatarFileName?: string;
  avatarPending?: true;
}

function avatarFromConfig(
  config: EntityAvatarConfig,
  entityKind: LiveActivityEntityKind,
  entityName: string,
  sources: Pick<LiveActivityInputSnapshot, 'resolveAvatarFile' | 'avatarFilesByAssetId' | 'avatarFilesByKey'>,
): Omit<ResolvedEntityVisual, 'entityKind' | 'entityName'> {
  const tone = config.tone || 'coral';
  const fallbackGlyph = entityInitial(entityName, entityKind === 'flow' ? 'F' : entityKind === 'group' ? 'G' : 'B');
  const cacheKey = buildLiveActivityAvatarCacheKey(config);
  if (cacheKey) {
    const cachedFile =
      sources.avatarFilesByKey?.[cacheKey] ??
      (config.kind === 'image' ? sources.avatarFilesByAssetId?.[config.assetId.toLowerCase()] : undefined) ??
      sources.resolveAvatarFile?.(config, entityKind, entityName);
    if (cachedFile === null && config.kind === 'preset') {
      return { avatarKind: 'initials', avatarTone: tone, avatarGlyph: fallbackGlyph, avatarPending: true };
    }
    if (cachedFile) {
      return {
        avatarKind: 'image',
        avatarTone: tone,
        avatarGlyph: fallbackGlyph,
        avatarFileName: cachedFile,
      };
    }
  }
  if (config.kind === 'emoji' && config.emoji) {
    return {
      avatarKind: 'emoji',
      avatarTone: tone,
      avatarGlyph: config.emoji,
    };
  }
  return {
    avatarKind: 'initials',
    avatarTone: tone,
    avatarGlyph: fallbackGlyph,
  };
}

function resolveEntityVisual(
  target: RemoteRunTarget | undefined,
  bots: readonly LiveActivityBotInput[],
  flows: readonly LiveActivityFlowInput[],
  groupChats: readonly Pick<MobileGroupChat, 'id' | 'name'>[],
  fallbackName: string | undefined,
  sources: Pick<LiveActivityInputSnapshot, 'resolveAvatarFile' | 'avatarFilesByAssetId' | 'avatarFilesByKey'>,
): ResolvedEntityVisual {
  if (target?.kind === 'bot') {
    const bot = bots.find((b) => b.id === target.botId);
    const name = sanitizeLiveActivityText(bot?.name || fallbackName || 'BOT', MAX_ENTITY_NAME_COLUMNS) || 'BOT';
    const config = bot ? resolveBotAvatar(bot) : undefined;
    if (config) {
      return {
        entityKind: 'bot',
        entityName: name,
        ...avatarFromConfig(config, 'bot', name, sources),
      };
    }
    return {
      entityKind: 'bot',
      entityName: name,
      avatarKind: 'initials',
      avatarTone: 'coral',
      avatarGlyph: entityInitial(name, 'B'),
    };
  }
  if (target?.kind === 'flow') {
    const flow = flows.find((f) => f.id === target.flowId);
    const name = sanitizeLiveActivityText(flow?.name || fallbackName || 'Flow', MAX_ENTITY_NAME_COLUMNS) || 'Flow';
    const config = flow ? resolveFlowAvatar(flow) : undefined;
    if (config) {
      return {
        entityKind: 'flow',
        entityName: name,
        ...avatarFromConfig(config, 'flow', name, sources),
      };
    }
    return {
      entityKind: 'flow',
      entityName: name,
      avatarKind: 'initials',
      avatarTone: 'cobalt',
      avatarGlyph: entityInitial(name, 'F'),
    };
  }
  if (target?.kind === 'group') {
    const group = groupChats.find((g) => g.id === target.groupChatId);
    const name =
      sanitizeLiveActivityText(group?.name || fallbackName || 'Group Chat', MAX_ENTITY_NAME_COLUMNS) || 'Group Chat';
    return {
      entityKind: 'group',
      entityName: name,
      avatarKind: 'initials',
      avatarTone: 'violet',
      avatarGlyph: entityInitial(name, 'G'),
    };
  }

  // Fallback when attention metadata provides an entity name without an active run target.
  const matchedBot = fallbackName ? bots.find((b) => b.name === fallbackName) : undefined;
  if (matchedBot) {
    const name = sanitizeLiveActivityText(matchedBot.name, MAX_ENTITY_NAME_COLUMNS) || 'BOT';
    const config = resolveBotAvatar(matchedBot);
    return {
      entityKind: 'bot',
      entityName: name,
      ...avatarFromConfig(config, 'bot', name, sources),
    };
  }
  const matchedFlow = fallbackName ? flows.find((f) => f.name === fallbackName) : undefined;
  if (matchedFlow) {
    const name = sanitizeLiveActivityText(matchedFlow.name, MAX_ENTITY_NAME_COLUMNS) || 'Flow';
    const config = resolveFlowAvatar(matchedFlow);
    return {
      entityKind: 'flow',
      entityName: name,
      ...avatarFromConfig(config, 'flow', name, sources),
    };
  }
  const safeName = sanitizeLiveActivityText(fallbackName || 'TideHand', MAX_ENTITY_NAME_COLUMNS) || 'TideHand';
  return {
    entityKind: 'bot',
    entityName: safeName,
    avatarKind: safeName === 'TideHand' ? 'brand' : 'initials',
    avatarTone: 'coral',
    avatarGlyph: entityInitial(safeName, 'T'),
  };
}

function resolveRunDeepLink(runId: string, target: RemoteRunTarget | undefined, hostId: string | null): string {
  if (!target) return 'tidehand://inbox';
  if (target.kind === 'bot') {
    if (target.sessionId) {
      return buildHostDeepLink(
        hostId,
        `bots/${encodeURIComponent(target.botId)}/sessions/${encodeURIComponent(target.sessionId)}`,
      );
    }
    return buildHostDeepLink(hostId, `bots/${encodeURIComponent(target.botId)}`);
  }
  if (target.kind === 'flow') {
    return buildHostDeepLink(hostId, `flows/${encodeURIComponent(target.flowId)}/runs/${encodeURIComponent(runId)}`);
  }
  if (target.groupSessionId) {
    return buildHostDeepLink(
      hostId,
      `groups/${encodeURIComponent(target.groupChatId)}/${encodeURIComponent(target.groupSessionId)}`,
    );
  }
  return buildHostDeepLink(hostId, `groups/${encodeURIComponent(target.groupChatId)}`);
}

function isStepCompletedStatus(status: string | undefined): boolean {
  return (
    status === 'confirmed' ||
    status === 'succeeded' ||
    status === 'completed' ||
    status === 'skipped' ||
    status === 'cached'
  );
}

function isStepActiveStatus(status: string | undefined): boolean {
  return status === 'running' || status === 'waiting' || status === 'in_progress';
}

interface RunningPresentation {
  phase: LiveActivityPhase;
  phaseLabel: string;
  detail: string;
  progressMode: LiveActivityProgressMode;
  stepCompleted: number;
  stepTotal: number;
}

function resolveFlowDeterminateProgress(
  stream: MobileActiveRunStream,
  flow: LiveActivityFlowInput | undefined,
  lang: MobileLanguage,
): RunningPresentation {
  const flowSteps = Array.isArray(flow?.steps) ? flow.steps : [];
  const stepResults = stream.stepResults ?? {};
  const resultEntries = Object.entries(stepResults);
  const runSteps = Array.isArray(stream.steps) ? stream.steps : [];

  // Prefer authoritative DAG execution (`stream.stepResults`), even before `flow.steps` finishes hydrating.
  if (resultEntries.length > 0) {
    const total = flowSteps.length > 0 ? flowSteps.length : resultEntries.length;
    let completed = 0;
    let activeStepTitle = '';
    if (flowSteps.length > 0) {
      for (const defStep of flowSteps) {
        const exec = stepResults[defStep.id];
        if (!exec) continue;
        if (isStepCompletedStatus(exec.status)) {
          completed += 1;
        } else if (isStepActiveStatus(exec.status) && !activeStepTitle) {
          activeStepTitle = sanitizeLiveActivityCopy(defStep.title, MAX_DETAIL_COLUMNS);
        }
      }
    } else {
      for (const [, exec] of resultEntries) {
        if (isStepCompletedStatus(exec.status)) {
          completed += 1;
        }
      }
    }
    const activeTool = [...runSteps].reverse().find((s) => isStepActiveStatus(s.status));
    const detail =
      activeStepTitle ||
      (activeTool ? formatLiveActivityStepAction(activeTool, lang, MAX_DETAIL_COLUMNS) : '') ||
      tMobile(lang, 'mobile.settings.liveActivityRunningStep', {
        current: Math.min(completed + 1, total),
        total,
      });
    return {
      phase: 'tool',
      phaseLabel: tMobile(lang, 'mobile.settings.liveActivityPhaseTool'),
      detail,
      progressMode: 'determinate',
      stepCompleted: Math.min(completed, total),
      stepTotal: total,
    };
  }

  // When `flow.steps` is known before `stepResults` arrives, never let inner tool calls inflate the Flow step denominator.
  if (flowSteps.length > 0) {
    const activeTool = [...runSteps].reverse().find((s) => isStepActiveStatus(s.status));
    const detail =
      (activeTool ? formatLiveActivityStepAction(activeTool, lang, MAX_DETAIL_COLUMNS) : '') ||
      tMobile(lang, 'mobile.settings.liveActivityRunningStep', {
        current: 1,
        total: flowSteps.length,
      });
    return {
      phase: activeTool ? 'tool' : 'starting',
      phaseLabel: tMobile(
        lang,
        activeTool ? 'mobile.settings.liveActivityPhaseTool' : 'mobile.settings.liveActivityPhaseStarting',
      ),
      detail,
      progressMode: 'determinate',
      stepCompleted: 0,
      stepTotal: flowSteps.length,
    };
  }

  // Fallback for Flows without `flow.steps` metadata (e.g. legacy snapshots with explicit step list).
  if (runSteps.length > 0) {
    let completed = 0;
    let activeStep: MobileActiveRunStream['steps'][number] | undefined;
    for (const step of runSteps) {
      if (isStepCompletedStatus(step.status)) {
        completed += 1;
      } else if (isStepActiveStatus(step.status)) {
        activeStep = step;
      }
    }
    const total = runSteps.length;
    const detail =
      (activeStep ? formatLiveActivityStepAction(activeStep, lang, MAX_DETAIL_COLUMNS) : '') ||
      tMobile(lang, 'mobile.settings.liveActivityRunningStep', {
        current: Math.min(completed + 1, total),
        total,
      });
    return {
      phase: 'tool',
      phaseLabel: tMobile(lang, 'mobile.settings.liveActivityPhaseTool'),
      detail,
      progressMode: 'determinate',
      stepCompleted: Math.min(completed, total),
      stepTotal: total,
    };
  }

  return {
    phase: 'starting',
    phaseLabel: tMobile(lang, 'mobile.settings.liveActivityPhaseStarting'),
    detail: tMobile(lang, 'mobile.settings.liveActivityStarting'),
    progressMode: 'indeterminate',
    stepCompleted: 0,
    stepTotal: 0,
  };
}

function resolveBotRunningPresentation(stream: MobileActiveRunStream, lang: MobileLanguage): RunningPresentation {
  const steps = Array.isArray(stream.steps) ? stream.steps : [];
  const activeStep = [...steps].reverse().find((step) => isStepActiveStatus(step.status));

  // Priority 1: Active running tool step -> natural human-readable action (never raw JSON).
  if (activeStep) {
    return {
      phase: 'tool',
      phaseLabel: tMobile(lang, 'mobile.settings.liveActivityPhaseTool'),
      detail: formatLiveActivityStepAction(activeStep, lang, MAX_DETAIL_COLUMNS),
      progressMode: 'indeterminate',
      stepCompleted: 0,
      stepTotal: 0,
    };
  }

  // Priority 2: Active thinking/reasoning before final response starts.
  const trimmedReasoning = stream.reasoningText?.trim() ?? '';
  const trimmedText = stream.text?.trim() ?? '';
  if (trimmedReasoning && !trimmedText) {
    const snippet = sanitizeLiveActivityCopy(extractLatestThinkingSnippet(trimmedReasoning), MAX_DETAIL_COLUMNS);
    return {
      phase: 'thinking',
      phaseLabel: tMobile(lang, 'mobile.settings.liveActivityPhaseThinking'),
      detail: snippet || tMobile(lang, 'mobile.settings.liveActivityThinkingFallback'),
      progressMode: 'indeterminate',
      stepCompleted: 0,
      stepTotal: 0,
    };
  }

  // Priority 3: Streaming assistant prose response (keep Lock Screen calm & privacy-safe).
  if (trimmedText) {
    return {
      phase: 'responding',
      phaseLabel: tMobile(lang, 'mobile.settings.liveActivityPhaseReplying'),
      detail: tMobile(lang, 'mobile.settings.liveActivityReplying'),
      progressMode: 'indeterminate',
      stepCompleted: 0,
      stepTotal: 0,
    };
  }

  // Priority 4: Between tool steps (already completed at least one step, waiting for next model turn).
  if (steps.length > 0) {
    return {
      phase: 'thinking',
      phaseLabel: tMobile(lang, 'mobile.settings.liveActivityPhaseThinking'),
      detail: tMobile(lang, 'mobile.settings.liveActivityContinuing'),
      progressMode: 'indeterminate',
      stepCompleted: 0,
      stepTotal: 0,
    };
  }

  // Priority 5: Fresh turn starting / queued.
  return {
    phase: 'starting',
    phaseLabel: tMobile(lang, 'mobile.settings.liveActivityPhaseStarting'),
    detail: tMobile(lang, 'mobile.settings.liveActivityStarting'),
    progressMode: 'indeterminate',
    stepCompleted: 0,
    stepTotal: 0,
  };
}

function classifyAttentionCopy(
  primaryAtt: MobileAttentionItem | RemoteCrossHostAttentionItem | undefined,
  waitingRun: { stream: MobileActiveRunStream } | undefined,
  attentionCount: number,
  lang: MobileLanguage,
): { phaseLabel: string; detail: string } {
  if (attentionCount > 1) {
    return {
      phaseLabel: tMobile(lang, 'mobile.settings.liveActivityPhaseAttentionMulti', { count: attentionCount }),
      detail: tMobile(lang, 'mobile.settings.liveActivityAttentionMulti', { count: attentionCount }),
    };
  }
  const details = primaryAtt?.details ?? {};
  const toolName = typeof details.toolName === 'string' ? details.toolName.trim() : '';
  const actionType =
    typeof details.action === 'string'
      ? details.action.trim()
      : typeof details.type === 'string'
        ? details.type.trim()
        : '';
  const scopeKey = typeof details.scopeKey === 'string' ? details.scopeKey.trim() : '';

  if (actionType === 'browser_handoff' || toolName === 'browser_handoff') {
    return {
      phaseLabel: tMobile(lang, 'mobile.settings.liveActivityPhaseTakeover'),
      detail: tMobile(lang, 'mobile.settings.liveActivityTakeoverWaiting'),
    };
  }
  if (primaryAtt?.kind === 'input' || waitingRun?.stream.status === 'waiting_input') {
    return {
      phaseLabel: tMobile(lang, 'mobile.settings.liveActivityPhaseQuestion'),
      detail: tMobile(lang, 'mobile.settings.liveActivityQuestionWaiting'),
    };
  }
  if (
    toolName === 'run_shell' ||
    toolName === 'Bash' ||
    toolName === 'ssh_exec' ||
    scopeKey.startsWith('run_shell:') ||
    scopeKey.startsWith('native:shell:')
  ) {
    return {
      phaseLabel: tMobile(lang, 'mobile.settings.liveActivityPhaseApproval'),
      detail: tMobile(lang, 'mobile.settings.liveActivityApprovalCommand'),
    };
  }
  if (toolName === 'write_file' || toolName === 'edit_file' || toolName === 'delete_file') {
    return {
      phaseLabel: tMobile(lang, 'mobile.settings.liveActivityPhaseApproval'),
      detail: tMobile(lang, 'mobile.settings.liveActivityApprovalFile'),
    };
  }
  return {
    phaseLabel: tMobile(lang, 'mobile.settings.liveActivityPhaseApproval'),
    detail: tMobile(lang, 'mobile.settings.liveActivityAttentionSingle'),
  };
}

/**
 * Computes a deterministic, human-readable, privacy-safe `LiveActivitySnapshot`
 * from active run streams and pending attention items.
 *
 * Security & UX invariants:
 * - Never exposes lock-screen L1 approval action buttons; tapping always opens TideHand.
 * - Never leaks raw JSON tool inputs (such as `{"command":"..."}`) or secrets.
 * - Uses determinate progress strictly for Flow DAG runs; open-ended BOT/Group turns
 *   never display misleading `0/12` denominators.
 */
export function computeLiveActivitySnapshot(input: LiveActivityInputSnapshot): LiveActivitySnapshot | null {
  const nowMs = input.nowMs ?? Date.now();
  const lang = input.language;

  const activeRunEntries: Array<{
    runId: string;
    stream: MobileActiveRunStream;
    target: RemoteRunTarget | undefined;
  }> = [];

  for (const [runId, stream] of Object.entries(input.activeRuns)) {
    if (!isRunStatusActive(stream.status)) continue;
    activeRunEntries.push({
      runId,
      stream,
      target: input.runTargets[runId],
    });
  }

  activeRunEntries.sort((a, b) => {
    const aStart = a.stream.startedAt ?? Number.MAX_SAFE_INTEGER;
    const bStart = b.stream.startedAt ?? Number.MAX_SAFE_INTEGER;
    if (aStart !== bStart) return aStart - bStart;
    return a.runId.localeCompare(b.runId);
  });

  const pendingFromAll = input.allPendingAttentions.filter((a) => a.status === 'pending');
  const pendingFromActive = input.attentions.filter((a) => a.status === 'pending');
  const rawPendingList = pendingFromAll.length > 0 ? pendingFromAll : pendingFromActive;
  const pendingList = rawPendingList.filter((a) => !isReadonlyDelegatedApproval(a));
  const delegatedWaitingRunIds = new Set<string>();
  const bystanderDelegatedRunIds = new Set<string>();
  for (const att of rawPendingList) {
    if (!isReadonlyDelegatedApproval(att)) continue;
    const isBystander = att.canCancelRequest !== true;
    if (att.runId) {
      delegatedWaitingRunIds.add(att.runId);
      if (isBystander) bystanderDelegatedRunIds.add(att.runId);
    }
    const rootRunId = typeof att.details?.rootRunId === 'string' ? att.details.rootRunId.trim() : '';
    if (rootRunId) {
      delegatedWaitingRunIds.add(rootRunId);
      if (isBystander) bystanderDelegatedRunIds.add(rootRunId);
    }
  }
  const actionablePendingRunIds = new Set<string>();
  for (const att of pendingList) {
    if (att.runId) actionablePendingRunIds.add(att.runId);
    const rootRunId = typeof att.details?.rootRunId === 'string' ? att.details.rootRunId.trim() : '';
    if (rootRunId) actionablePendingRunIds.add(rootRunId);
  }
  const visibleActiveRunEntries = activeRunEntries.filter((entry) => !bystanderDelegatedRunIds.has(entry.runId));
  const canApproveTools = input.effectiveAcl?.capabilities?.canApproveTools;
  const isNonOwnerRestrictedApprover = input.effectiveAcl?.isOwner === false && canApproveTools !== 'full';
  const isActionableWaitingRun = (entry: { runId: string; stream: MobileActiveRunStream }): boolean => {
    if (entry.stream.status === 'waiting_input') return true;
    if (entry.stream.status !== 'waiting_approval') return false;
    if (delegatedWaitingRunIds.has(entry.runId)) return false;
    if (isNonOwnerRestrictedApprover && !actionablePendingRunIds.has(entry.runId)) return false;
    return true;
  };
  const inboxActionable = input.unifiedInbox?.counts?.actionable ?? 0;
  const waitingRunCount = visibleActiveRunEntries.filter(isActionableWaitingRun).length;
  const attentionCount = Math.max(pendingList.length, inboxActionable, waitingRunCount);
  const runningCount = visibleActiveRunEntries.length;

  if (runningCount === 0 && attentionCount === 0) {
    return null;
  }

  const publicTitle = 'TideHand';

  // Attention items take visual priority so pending user decisions surface immediately.
  if (attentionCount > 0) {
    const primaryAtt = pendingList[0];
    const attHostId =
      primaryAtt && 'hostId' in primaryAtt && typeof primaryAtt.hostId === 'string'
        ? primaryAtt.hostId
        : input.activeHostId;
    // The roster and run IDs belong to the active host only.
    const isLocalAttention = attHostId === input.activeHostId;
    const waitingRun = isLocalAttention
      ? visibleActiveRunEntries.find(
          (entry) => (!primaryAtt?.runId || entry.runId === primaryAtt.runId) && isActionableWaitingRun(entry),
        )
      : undefined;
    const primaryTarget = primaryAtt?.runId ? input.runTargets[primaryAtt.runId] : waitingRun?.target;
    const details = primaryAtt?.details;
    const fallbackName =
      (typeof details?.entityName === 'string' && details.entityName) ||
      (typeof details?.botName === 'string' && details.botName) ||
      (typeof details?.flowName === 'string' && details.flowName) ||
      undefined;

    const visual = isLocalAttention
      ? resolveEntityVisual(primaryTarget, input.bots, input.flows, input.groupChats, fallbackName, input)
      : resolveEntityVisual(undefined, [], [], [], fallbackName, {});
    const { phaseLabel, detail } = classifyAttentionCopy(primaryAtt, waitingRun, attentionCount, lang);
    const deepLink = primaryAtt?.id
      ? buildHostDeepLink(attHostId, `attention/${encodeURIComponent(primaryAtt.id)}`)
      : waitingRun
        ? resolveRunDeepLink(waitingRun.runId, waitingRun.target, input.activeHostId)
        : 'tidehand://inbox';
    const rawStartedMs = waitingRun?.stream.startedAt ?? primaryAtt?.createdAt ?? input.fallbackStartedAtMs ?? nowMs;
    const startedMs = Math.min(rawStartedMs, nowMs);

    return {
      status: 'attention',
      phase: 'attention',
      phaseLabel,
      entityKind: visual.entityKind,
      entityName: visual.entityName,
      avatarKind: visual.avatarKind,
      avatarTone: visual.avatarTone,
      avatarGlyph: visual.avatarGlyph,
      ...(visual.avatarFileName ? { avatarFileName: visual.avatarFileName } : {}),
      detail: clipToVisualColumns(detail, MAX_DETAIL_COLUMNS),
      progressMode: 'none',
      runningCount,
      attentionCount,
      stepCompleted: 0,
      stepTotal: 0,
      deepLink,
      startedAtEpochSec: Math.floor(startedMs / 1000),
      isStale: false,
      publicTitle,
      publicBody: tMobile(lang, 'mobile.settings.liveActivityPublicAttentionBody'),
      shortCriticalText:
        attentionCount > 1
          ? tMobile(lang, 'mobile.settings.liveActivityChipAttentionMulti', { count: attentionCount })
          : tMobile(lang, 'mobile.settings.liveActivityChipAttentionSingle'),
    };
  }

  // Active running state.
  const primary = visibleActiveRunEntries[0]!;
  const primaryWaitingAdmin =
    delegatedWaitingRunIds.has(primary.runId) ||
    (primary.stream.status === 'waiting_approval' && isNonOwnerRestrictedApprover);
  const visual = resolveEntityVisual(primary.target, input.bots, input.flows, input.groupChats, undefined, input);
  const flowTarget = primary.target?.kind === 'flow' ? primary.target : undefined;
  const flow = flowTarget ? input.flows.find((f) => f.id === flowTarget.flowId) : undefined;
  const presentation: RunningPresentation = primaryWaitingAdmin
    ? {
        phase: 'starting',
        phaseLabel: tMobile(lang, 'mobile.settings.liveActivityPhaseWaitingAdmin'),
        detail: tMobile(lang, 'mobile.settings.liveActivityWaitingAdmin'),
        progressMode: 'indeterminate',
        stepCompleted: 0,
        stepTotal: 0,
      }
    : flowTarget
      ? resolveFlowDeterminateProgress(primary.stream, flow, lang)
      : resolveBotRunningPresentation(primary.stream, lang);
  const rawStartedMs = primary.stream.startedAt ?? input.fallbackStartedAtMs ?? nowMs;
  const startedMs = Math.min(rawStartedMs, nowMs);

  return {
    status: 'running',
    phase: presentation.phase,
    phaseLabel: presentation.phaseLabel,
    entityKind: visual.entityKind,
    entityName: visual.entityName,
    avatarKind: visual.avatarKind,
    avatarTone: visual.avatarTone,
    avatarGlyph: visual.avatarGlyph,
    ...(visual.avatarPending ? { avatarPending: true } : {}),
    ...(visual.avatarFileName ? { avatarFileName: visual.avatarFileName } : {}),
    detail: presentation.detail,
    progressMode: presentation.progressMode,
    runningCount,
    attentionCount: 0,
    stepCompleted: presentation.stepCompleted,
    stepTotal: presentation.stepTotal,
    deepLink: resolveRunDeepLink(primary.runId, primary.target, input.activeHostId),
    startedAtEpochSec: Math.floor(startedMs / 1000),
    isStale: false,
    publicTitle,
    publicBody: tMobile(lang, 'mobile.settings.liveActivityPublicRunningBody'),
    shortCriticalText:
      presentation.progressMode === 'determinate' && presentation.stepTotal > 0
        ? `${Math.min(presentation.stepCompleted, presentation.stepTotal)}/${presentation.stepTotal}`
        : tMobile(lang, 'mobile.settings.liveActivityChipRunning'),
  };
}
