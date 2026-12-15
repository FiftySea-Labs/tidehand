import { type EntityAvatarConfig, resolveBotAvatar, resolveFlowAvatar } from '@tidehand/avatar-kit';
import {
  clipToVisualColumns,
  extractLatestThinkingSnippet,
  formatLiveActivityStepAction,
  formatSemanticStepLabel,
  looksLikeRawProtocolPayload,
  sanitizeLiveActivityCopy,
  type SupportedLocale,
  summarizeShellCommandIntent,
  tryExtractShellCommandFromRawJson,
} from '@tidehand/i18n';
import { translateForMain } from '@tidehand/i18n/main';
import { extractAttentionPresentation } from '@tidehand/remote-protocol';
import type { Data, Item, Run, RunStep } from '../../shared/host';
import type { OverlayEntityIdentity, OverlayProgressMode, OverlayRunPhase } from '../../shared/overlay';

const COMPLETED_STEP_STATUSES = new Set(['succeeded', 'completed', 'confirmed', 'skipped', 'cached']);
const SHELL_TOOL_NAMES = new Set(['run_shell', 'ssh_exec', 'bash', 'Bash', 'exec', 'shell']);
const FILE_TOOL_NAMES = new Set(['write_file', 'edit_file', 'delete_file', 'apply_patch']);

export type OverlayFormatAttentionRow = Item & {
  kind?: string;
  details?: Data;
};

export type OverlayFormatRun = Run & {
  steps?: Array<
    Partial<RunStep> & {
      title?: string;
      toolName?: string;
    }
  >;
};

export interface OverlayEntityMetadata {
  id: string;
  name: string;
  avatar?: EntityAvatarConfig;
  avatarColor?: string;
  stepCount?: number;
  stepTitles?: ReadonlyMap<string, string>;
  memberBotIds?: string[];
}

export interface OverlayRunPresentation {
  phase: OverlayRunPhase;
  phaseLabel: string;
  detail: string;
  progressMode: OverlayProgressMode;
  stepCompleted: number;
  stepTotal: number;
}

export function clipOverlayText(raw: unknown, maxCols: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return clipToVisualColumns(cleaned, maxCols);
}

/**
 * Resolves a compact, avatar-kit-backed entity identity for a BOT, Flow, or Group Chat.
 */
export function resolveOverlayEntityIdentity(
  kind: 'bot' | 'flow' | 'group',
  id: string,
  meta: {
    bots?: ReadonlyMap<string, OverlayEntityMetadata>;
    flows?: ReadonlyMap<string, OverlayEntityMetadata>;
    groups?: ReadonlyMap<string, OverlayEntityMetadata>;
  },
): OverlayEntityIdentity {
  if (kind === 'group') {
    const group = meta.groups?.get(id);
    const name = clipOverlayText(group?.name, 32) ?? id;
    const memberIds = group?.memberBotIds?.slice(0, 4) ?? [];
    const groupMemberAvatars = memberIds.map((memberId) => {
      const bot = meta.bots?.get(memberId);
      return {
        id: memberId,
        ...(bot?.name ? { name: bot.name } : {}),
        avatar: resolveBotAvatar({ id: memberId, avatar: bot?.avatar, avatarColor: bot?.avatarColor }),
      };
    });
    return {
      kind: 'group',
      id,
      name,
      ...(groupMemberAvatars.length > 0 ? { groupMemberAvatars } : {}),
    };
  }

  if (kind === 'flow') {
    const flow = meta.flows?.get(id);
    const name = clipOverlayText(flow?.name, 32) ?? id;
    return {
      kind: 'flow',
      id,
      name,
      avatar: resolveFlowAvatar({ id, avatar: flow?.avatar }),
    };
  }

  const bot = meta.bots?.get(id);
  const name = clipOverlayText(bot?.name, 32) ?? id;
  return {
    kind: 'bot',
    id,
    name,
    avatar: resolveBotAvatar({ id, avatar: bot?.avatar, avatarColor: bot?.avatarColor }),
  };
}

function extractFlowDagProgress(
  run: OverlayFormatRun,
  flowStepTotal: number,
  flowStepTitles?: ReadonlyMap<string, string>,
): { completed: number; activeStepTitle?: string } {
  const rawStepResults = run.result?.stepResults;
  const keyedEntries: Array<[string | undefined, unknown]> = Array.isArray(rawStepResults)
    ? rawStepResults.map((item) => {
        const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : undefined;
        const stepId = typeof rec?.id === 'string' ? rec.id : typeof rec?.stepId === 'string' ? rec.stepId : undefined;
        return [stepId, item];
      })
    : rawStepResults && typeof rawStepResults === 'object'
      ? Object.entries(rawStepResults as Record<string, unknown>)
      : [];

  let completed = 0;
  let activeStepTitle: string | undefined;

  for (const [stepId, item] of keyedEntries) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const status = typeof rec.status === 'string' ? rec.status : '';
    if (COMPLETED_STEP_STATUSES.has(status)) {
      completed += 1;
    } else if (status === 'running') {
      const candidate =
        (typeof rec.title === 'string' && rec.title) ||
        (typeof rec.label === 'string' && rec.label) ||
        (typeof rec.name === 'string' && rec.name) ||
        (stepId ? flowStepTitles?.get(stepId) : undefined) ||
        undefined;
      if (candidate) activeStepTitle = candidate;
    }
  }

  return {
    completed: Math.min(flowStepTotal, completed),
    ...(activeStepTitle ? { activeStepTitle } : {}),
  };
}

/**
 * Derives privacy-safe, human-readable phase, label, detail copy, and progress mode
 * for a running BOT, Group Chat, or Flow using the cross-platform `@tidehand/i18n`
 * activity formatter (zero raw JSON, zero unredacted paths or secrets).
 */
export function deriveOverlayRunPresentation(
  run: OverlayFormatRun,
  options: { flowStepTotal?: number; flowStepTitles?: ReadonlyMap<string, string>; locale: SupportedLocale },
): OverlayRunPresentation {
  const { locale } = options;
  const t = translateForMain(locale);
  const isFlow = run.request?.executor?.kind === 'flow';
  const flowStepTotal =
    isFlow && typeof options.flowStepTotal === 'number' && options.flowStepTotal > 0 ? options.flowStepTotal : 0;
  const progressMode: OverlayProgressMode = flowStepTotal > 0 ? 'determinate' : 'indeterminate';

  let stepCompleted = 0;
  let activeFlowStepTitle: string | undefined;
  if (flowStepTotal > 0) {
    const dag = extractFlowDagProgress(run, flowStepTotal, options.flowStepTitles);
    stepCompleted = dag.completed;
    activeFlowStepTitle = dag.activeStepTitle;
  }

  // 1. Waiting / queued explicit run states
  if (run.status === 'waiting_approval') {
    return {
      phase: 'attention',
      phaseLabel: t('main.overlay.phaseApproval'),
      detail: t('main.overlay.detailWaitingApproval'),
      progressMode: flowStepTotal > 0 ? 'determinate' : 'none',
      stepCompleted,
      stepTotal: flowStepTotal,
    };
  }
  if (run.status === 'waiting_input') {
    return {
      phase: 'attention',
      phaseLabel: t('main.overlay.phaseQuestion'),
      detail: t('main.overlay.detailWaitingReply'),
      progressMode: flowStepTotal > 0 ? 'determinate' : 'none',
      stepCompleted,
      stepTotal: flowStepTotal,
    };
  }
  if (run.status === 'queued') {
    return {
      phase: 'preparing',
      phaseLabel: t('main.overlay.phaseQueued'),
      detail: t('main.overlay.detailQueued'),
      progressMode,
      stepCompleted,
      stepTotal: flowStepTotal,
    };
  }

  // 2. Active running step (Flow node title or sanitized tool action)
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const runningStep = [...steps].reverse().find((s) => s?.status === 'running');
  if (runningStep) {
    const flowTitleClean = activeFlowStepTitle ? sanitizeLiveActivityCopy(activeFlowStepTitle, 44) : '';
    const detail =
      flowTitleClean ||
      formatLiveActivityStepAction(
        {
          name: runningStep.name ?? runningStep.toolName,
          title: runningStep.label ?? runningStep.title,
          summary: runningStep.summary,
        },
        locale,
        44,
      );
    return {
      phase: 'tool',
      phaseLabel: t('main.overlay.phaseRunning'),
      detail,
      progressMode,
      stepCompleted,
      stepTotal: flowStepTotal,
    };
  }

  if (flowStepTotal > 0 && activeFlowStepTitle) {
    const cleanNode = sanitizeLiveActivityCopy(activeFlowStepTitle, 44);
    if (cleanNode) {
      return {
        phase: 'tool',
        phaseLabel: t('main.overlay.phaseRunning'),
        detail: cleanNode,
        progressMode,
        stepCompleted,
        stepTotal: flowStepTotal,
      };
    }
  }

  // 3. Thinking phase (reasoning present before final response text)
  const hasText = typeof run.text === 'string' && run.text.trim().length > 0;
  const reasoning = typeof run.reasoning === 'string' ? run.reasoning.trim() : '';
  if (reasoning && !hasText) {
    const snippet = extractLatestThinkingSnippet(reasoning);
    const cleanSnippet = sanitizeLiveActivityCopy(snippet, 44);
    return {
      phase: 'thinking',
      phaseLabel: t('main.overlay.phaseThinking'),
      detail: cleanSnippet || t('main.overlay.detailThinking'),
      progressMode,
      stepCompleted,
      stepTotal: flowStepTotal,
    };
  }

  // 4. Streaming response text (never expose truncated raw Markdown in the top pill)
  if (hasText) {
    return {
      phase: 'responding',
      phaseLabel: t('main.overlay.phaseReplying'),
      detail: t('main.overlay.detailResponding'),
      progressMode,
      stepCompleted,
      stepTotal: flowStepTotal,
    };
  }

  // 5. Between tool calls or initial startup
  if (steps.length > 0) {
    return {
      phase: 'thinking',
      phaseLabel: t('main.overlay.phaseThinking'),
      detail: t('main.overlay.detailReviewingTool'),
      progressMode,
      stepCompleted,
      stepTotal: flowStepTotal,
    };
  }

  return {
    phase: 'preparing',
    phaseLabel: t('main.overlay.phaseStarting'),
    detail: t('main.overlay.detailAnalyzing'),
    progressMode,
    stepCompleted,
    stepTotal: flowStepTotal,
  };
}

/**
 * Formats an actionable attention request (approval, question, browser handoff)
 * into clean, localized, privacy-safe copy without repeating entity names or leaking JSON.
 */
export function resolveOverlayAttentionPresentation(
  att: OverlayFormatAttentionRow,
  locale: SupportedLocale,
): { phaseLabel: string; title: string; subtitle?: string } {
  const t = translateForMain(locale);
  const details = att.details && typeof att.details === 'object' ? att.details : {};
  const pres = extractAttentionPresentation(details);

  if (details.type === 'browser_handoff') {
    const target = sanitizeLiveActivityCopy(
      typeof pres?.targetLabel === 'string'
        ? pres.targetLabel
        : typeof details.target === 'string'
          ? details.target
          : '',
      56,
    );
    return {
      phaseLabel: t('main.overlay.phaseTakeover'),
      title: t('main.overlay.attentionTakeover'),
      ...(target ? { subtitle: target } : {}),
    };
  }

  if (att.kind === 'input') {
    const rawQuestion =
      typeof details.question === 'string' ? details.question : typeof details.title === 'string' ? details.title : '';
    const cleanQuestion = sanitizeLiveActivityCopy(rawQuestion, 56);
    return {
      phaseLabel: t('main.overlay.phaseQuestion'),
      title: t('main.overlay.attentionQuestion'),
      ...(cleanQuestion ? { subtitle: cleanQuestion } : {}),
    };
  }

  const toolName =
    (typeof details.toolName === 'string' && details.toolName.trim()) ||
    (typeof pres?.technical?.toolName === 'string' && pres.technical.toolName.trim()) ||
    '';
  const previewShellCommand =
    pres?.preview?.kind === 'shell' && typeof pres.preview.command === 'string'
      ? pres.preview.command.trim()
      : pres?.preview?.kind === 'remote_exec' &&
          pres.preview.protocol === 'ssh' &&
          typeof pres.preview.commandOrAction === 'string'
        ? pres.preview.commandOrAction.trim()
        : '';
  const rawCommand =
    (typeof details.command === 'string' && details.command.trim()) ||
    previewShellCommand ||
    tryExtractShellCommandFromRawJson(typeof details.summary === 'string' ? details.summary : undefined) ||
    '';
  const isShell = SHELL_TOOL_NAMES.has(toolName) || pres?.preview?.kind === 'shell' || Boolean(rawCommand);
  const isFile = FILE_TOOL_NAMES.has(toolName) || pres?.preview?.kind === 'file';

  if (isShell) {
    const intent = summarizeShellCommandIntent(rawCommand, locale);
    const subtitle = intent ? clipToVisualColumns(intent, 56) : undefined;
    return {
      phaseLabel: t('main.overlay.phaseApproval'),
      title: t('main.overlay.attentionShell'),
      ...(subtitle ? { subtitle } : {}),
    };
  }

  if (isFile) {
    const previewFilePath =
      pres?.preview?.kind === 'file' && typeof pres.preview.path === 'string' ? pres.preview.path : '';
    const rawTarget =
      (typeof pres?.targetLabel === 'string' && pres.targetLabel) ||
      previewFilePath ||
      (typeof details.path === 'string' && details.path) ||
      (typeof details.target === 'string' && details.target) ||
      '';
    const cleanTarget = sanitizeLiveActivityCopy(rawTarget, 56);
    return {
      phaseLabel: t('main.overlay.phaseApproval'),
      title: t('main.overlay.attentionFile'),
      ...(cleanTarget ? { subtitle: cleanTarget } : {}),
    };
  }

  // Generic approval: prefer localized semantic tool name or sanitized intent title
  const rawTitleCandidate =
    (typeof pres?.intentTitle?.fallback === 'string' && pres.intentTitle.fallback) ||
    (typeof details.title === 'string' && details.title) ||
    (typeof details.toolLabel === 'string' && details.toolLabel) ||
    (toolName ? formatSemanticStepLabel({ name: toolName }, locale) : '');
  const cleanTitle =
    rawTitleCandidate && !looksLikeRawProtocolPayload(rawTitleCandidate)
      ? sanitizeLiveActivityCopy(rawTitleCandidate, 48)
      : '';

  const rawSubCandidate =
    (typeof pres?.targetLabel === 'string' && pres.targetLabel) ||
    (typeof details.summary === 'string' && details.summary) ||
    (typeof details.target === 'string' && details.target) ||
    '';
  const cleanSubtitle =
    rawSubCandidate && !looksLikeRawProtocolPayload(rawSubCandidate)
      ? sanitizeLiveActivityCopy(rawSubCandidate, 56)
      : '';

  const title = cleanTitle || t('main.overlay.attentionGeneric');
  return {
    phaseLabel: t('main.overlay.phaseApproval'),
    title,
    ...(cleanSubtitle && cleanSubtitle !== title ? { subtitle: cleanSubtitle } : {}),
  };
}

/**
 * Formats a concise terminal receipt detail shown for 3.5s after the last active run settles.
 */
export function formatOverlayCompletionDetail(
  status: 'completed' | 'failed',
  locale: SupportedLocale,
  options: { isFlow?: boolean; stepTotal?: number } = {},
): string {
  const t = translateForMain(locale);
  if (status === 'failed') {
    return t('main.overlay.completionInterrupted');
  }
  if (options.isFlow) {
    if (options.stepTotal && options.stepTotal > 0) {
      return t('main.overlay.completionFlowSteps', { count: options.stepTotal });
    }
    return t('main.overlay.completionFlow');
  }
  return t('main.overlay.completionReady');
}
