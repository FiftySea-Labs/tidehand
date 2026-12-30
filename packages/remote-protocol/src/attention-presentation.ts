/**
 * Shared semantic presentation contract for TideHand authorization & attention cards.
 *
 * Produced authoritatively by the host presenter and consumed uniformly by
 * Desktop (Inline + Inbox), Mobile (Chat + Inbox), and sealed Push notifications.
 * Zero Node-only dependencies so every runtime (Host, Web/Electron, React Native) imports it directly.
 */

export type AttentionCategory =
  | 'shell'
  | 'file'
  | 'mcp'
  | 'browser'
  | 'browser_handoff'
  | 'computer_use'
  | 'outbound_message'
  | 'remote_exec'
  | 'object_collab'
  | 'lifecycle'
  | 'settings'
  | 'model_handoff'
  | 'flow_checkpoint'
  | 'ask_user'
  | 'secret_handoff'
  | 'mcp_setup'
  | 'generic';

export type AttentionIconName =
  | 'terminal'
  | 'file'
  | 'plug'
  | 'globe'
  | 'monitor'
  | 'send'
  | 'server'
  | 'bot'
  | 'sliders'
  | 'swap'
  | 'key'
  | 'help'
  | 'shield';

export type AttentionRiskLevel = 'low' | 'medium' | 'high';

export type ApprovalViewMode = 'actionable' | 'readonly_waiting';

export type AttentionRedactedCategory =
  | 'shell'
  | 'file'
  | 'mcp'
  | 'browser'
  | 'computer_use'
  | 'outbound_message'
  | 'remote_exec'
  | 'model_handoff'
  | 'lifecycle'
  | 'restricted_action';

export type ReadonlyApprovalOutcome = 'approved' | 'denied' | 'cancelled' | 'expired';

/**
 * Returns true when an attention record is a delegated approval that the current
 * principal cannot approve or deny (must render as a read-only waiting bar and
 * stay excluded from inbox/notification badges).
 */
export function isReadonlyDelegatedApproval(
  item:
    | {
        kind?: string;
        delegatedToOwner?: boolean;
        approvalViewMode?: string;
      }
    | null
    | undefined,
): boolean {
  if (!item) return false;
  if (item.approvalViewMode === 'readonly_waiting') return true;
  return item.kind !== 'input' && item.delegatedToOwner === true;
}

/**
 * Maps a terminal attention status into a normalized read-only transition outcome.
 */
export function normalizeReadonlyApprovalOutcome(status: string | undefined): ReadonlyApprovalOutcome | null {
  switch (status) {
    case 'approved':
    case 'resolved':
      return 'approved';
    case 'denied':
      return 'denied';
    case 'cancelled':
    case 'revoked':
      return 'cancelled';
    case 'expired':
      return 'expired';
    default:
      return null;
  }
}

export interface LocalizedText {
  key: string;
  params?: Record<string, string | number>;
  fallback: string;
}

export interface FileDiffPreview {
  addedLines: number;
  removedLines: number;
  hunks: string;
}

export type BrowserSensitiveKind = 'password' | 'payment' | 'oauth' | 'upload' | 'vault_secret' | 'localhost';

export type AttentionPreview =
  | {
      kind: 'shell';
      command: string;
      directory?: string;
      sandboxed?: boolean;
      sandboxEngine?: string;
      allowNetwork: boolean;
    }
  | {
      kind: 'file';
      operation: 'create' | 'edit' | 'delete' | 'export';
      path: string;
      diffPreview?: FileDiffPreview;
      byteSize?: number;
    }
  | {
      kind: 'mcp';
      serverName: string;
      actionName: string;
      readOnly?: boolean;
      highlights: Array<{ label: string; value: string; mono?: boolean }>;
    }
  | {
      kind: 'browser';
      actionSummary?: LocalizedText;
      profileName?: string;
      url?: string;
      domain?: string;
      pathHint?: string;
      elementHint?: string;
      sensitiveField?: BrowserSensitiveKind;
      vaultName?: string;
      note?: string;
    }
  | {
      kind: 'outbound_message';
      platform: string;
      channelName?: string;
      recipient: string;
      chatType: 'dm' | 'group';
      file?: { name: string; path: string; bytes?: number };
      messagePreview: string;
      charCount?: number;
    }
  | {
      kind: 'remote_exec';
      protocol: 'ssh' | 'adb';
      hostLabel: string;
      targetDetail?: string;
      commandOrAction: string;
      extraFields?: Array<{ label: string; value: string }>;
    }
  | {
      kind: 'model_handoff';
      fromLabel?: string;
      toLabel: string;
      modelId?: string;
      dataCategories: LocalizedText[];
      messageCount?: number;
    }
  | {
      kind: 'key_value';
      rows: Array<{ label: LocalizedText; value: string; mono?: boolean }>;
      note?: string;
      messagePreview?: string;
    };

export interface AttentionTechnicalDetails {
  toolName: string;
  rawArguments?: string;
  truncated: boolean;
  fullByteLength?: number;
}

export interface AttentionScopeDescriptor {
  scopeKey: string;
  label: LocalizedText;
  detail: LocalizedText;
}

export interface AttentionPermanentRuleDescriptor extends AttentionScopeDescriptor {
  executorKind: 'bot' | 'flow';
  executorName: string;
}

export interface AttentionCapabilities {
  allowOnceLabel?: LocalizedText;
  denyLabel?: LocalizedText;
  sessionScope?: AttentionScopeDescriptor;
  permanentRule?: AttentionPermanentRuleDescriptor;
  requireStrongConfirm: boolean;
}

export interface AttentionNotificationProjection {
  title: LocalizedText;
  body: LocalizedText;
  canQuickApprove: boolean;
}

export interface AttentionPresentation {
  schemaVersion: 1;
  category: AttentionCategory;
  icon: AttentionIconName;
  intentTitle: LocalizedText;
  targetLabel?: string;
  actorLabel?: string;
  risk: {
    level: AttentionRiskLevel;
    destructive?: boolean;
    reasons: LocalizedText[];
  };
  preview: AttentionPreview;
  technical: AttentionTechnicalDetails;
  capabilities: AttentionCapabilities;
  notification: AttentionNotificationProjection;
}

export interface AttentionFullPayloadResponse {
  attentionId: string;
  rawArguments: string;
  fullByteLength: number;
  truncated: boolean;
  /** True when the host cache hit exceeded the single-frame RPC cap (512 KiB), distinct from a cache miss. */
  capped?: boolean;
}

const SHELL_WRAPPER_RE = /^(?:\/(?:usr\/local\/|opt\/homebrew\/)?bin\/)?(?:ba|z|da|a)?sh\s+-(?:l?c|cl)\s+([\s\S]+)$/;
const HOME_PATH_RE = /^(?:\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)/;

/**
 * Strips common shell launcher wrappers (`zsh -lc '...'`, `bash -c "..."`) for readability
 * while strictly preserving the underlying command verbatim.
 */
export function unwrapShellCommand(command: string): string {
  const trimmed = command.trim();
  const match = SHELL_WRAPPER_RE.exec(trimmed);
  if (!match || !match[1]) return trimmed;
  let inner = match[1].trim();
  if ((inner.startsWith("'") && inner.endsWith("'")) || (inner.startsWith('"') && inner.endsWith('"'))) {
    inner = inner.slice(1, -1);
  }
  return inner.trim() || trimmed;
}

/**
 * Abbreviates local user home prefixes (`/Users/<name>`, `/home/<name>`) to `~`
 * so working directory labels stay compact and avoid exposing local usernames.
 */
export function shortenHomePath(pathValue: string): string {
  const trimmed = pathValue.trim();
  if (!trimmed) return '';
  return trimmed.replace(HOME_PATH_RE, '~');
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Interpolates a LocalizedText descriptor using any client translator function,
 * falling back gracefully when an older client lacks a newly added key.
 */
export function resolveLocalizedText(
  text: LocalizedText | undefined,
  translate: (key: string, params?: Record<string, string | number>) => string | undefined,
): string {
  if (!text) return '';
  if (text.key) {
    try {
      const resolved = translate(text.key, text.params);
      if (typeof resolved === 'string' && resolved.length > 0 && resolved !== text.key) {
        return resolved;
      }
    } catch {
      // Fall through to safe fallback text.
    }
  }
  if (!text.params) return text.fallback;
  return text.fallback.replace(/\{(\w+)\}/g, (_, k: string) =>
    text.params && k in text.params ? String(text.params[k]) : `{${k}}`,
  );
}

/**
 * Runtime type guard for host-attached `details.presentation`.
 */
export function extractAttentionPresentation(
  details: Record<string, unknown> | undefined,
): AttentionPresentation | null {
  if (!details || typeof details !== 'object') return null;
  const candidate = details.presentation;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  const rec = candidate as Record<string, unknown>;
  if (rec.schemaVersion !== 1) return null;
  if (typeof rec.category !== 'string' || !rec.intentTitle || !rec.preview || !rec.technical || !rec.risk) {
    return null;
  }
  return candidate as AttentionPresentation;
}

function tryParseJsonRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * Backward-compatible fallback presenter for historical attention records created
 * before host-side `details.presentation` existed. Guarantees neither Desktop nor
 * Mobile ever falls back to displaying a raw UUID as the card body.
 */
export function buildFallbackAttentionPresentation(item: {
  kind: 'approval' | 'input';
  details?: Record<string, unknown>;
}): AttentionPresentation {
  const details = item.details ?? {};
  const existing = extractAttentionPresentation(details);
  if (existing) return existing;

  const rawType = typeof details.type === 'string' ? details.type : '';
  const toolName =
    typeof details.toolName === 'string'
      ? details.toolName
      : typeof details.tool === 'string'
        ? details.tool
        : rawType || (item.kind === 'input' ? 'input' : 'action');
  const actorLabel =
    typeof details.botName === 'string' && details.botName.trim()
      ? details.botName.trim()
      : typeof details.entityName === 'string' && details.entityName.trim()
        ? details.entityName.trim()
        : undefined;
  const isDestructive = details.destructive === true;
  const riskLevel: AttentionRiskLevel =
    isDestructive ||
    details.riskLevel === 'high' ||
    details.shellRisk === 'dangerous_blocked' ||
    details.highRisk === true
      ? 'high'
      : details.riskLevel === 'low'
        ? 'low'
        : 'medium';

  const parsedArgs =
    tryParseJsonRecord(details.argumentSummary) ??
    tryParseJsonRecord(details.args) ??
    tryParseJsonRecord(details.input) ??
    tryParseJsonRecord(details.parameters);

  const rawArguments = parsedArgs
    ? JSON.stringify(parsedArgs, null, 2)
    : typeof details.argumentSummary === 'string' && details.argumentSummary.trim()
      ? details.argumentSummary.trim()
      : undefined;

  if (
    rawType === 'controlled_shell' ||
    toolName === 'run_shell' ||
    /^(bash|shell|exec_command|run_command)$/i.test(toolName)
  ) {
    const rawCmd =
      typeof parsedArgs?.command === 'string'
        ? parsedArgs.command
        : typeof details.command === 'string'
          ? details.command
          : typeof details.argumentSummary === 'string'
            ? details.argumentSummary
            : toolName;
    const cwd = typeof parsedArgs?.cwd === 'string' ? shortenHomePath(parsedArgs.cwd) : undefined;
    const sandboxed = typeof details.sandboxed === 'boolean' ? details.sandboxed : undefined;
    const allowNetwork = parsedArgs?.allowNetwork === true;
    const intentTitle: LocalizedText = { key: 'attention.intent.runShell', fallback: 'Run terminal command' };
    return {
      schemaVersion: 1,
      category: 'shell',
      icon: 'terminal',
      intentTitle,
      targetLabel: cwd,
      actorLabel,
      risk: { level: riskLevel, destructive: isDestructive, reasons: [] },
      preview: {
        kind: 'shell',
        command: unwrapShellCommand(rawCmd).slice(0, 1200),
        directory: cwd,
        ...(sandboxed !== undefined ? { sandboxed } : {}),
        allowNetwork,
      },
      technical: { toolName, rawArguments, truncated: false },
      capabilities: {
        requireStrongConfirm: riskLevel === 'high' || isDestructive,
        ...(details.sessionApprovalEligible === true && typeof details.sessionScopeLabel === 'string'
          ? {
              sessionScope: {
                scopeKey: toolName,
                label: {
                  key: '',
                  fallback: details.sessionScopeLabel,
                },
                detail: {
                  key: 'attention.scope.sessionDetail',
                  fallback: 'Applies to this conversation only and resets on restart.',
                },
              },
            }
          : {}),
      },
      notification: {
        title: {
          key: 'attention.push.approvalTitleNoActor',
          params: { intent: intentTitle.fallback },
          fallback: intentTitle.fallback,
        },
        body: { key: '', fallback: unwrapShellCommand(rawCmd).slice(0, 120) },
        canQuickApprove: riskLevel !== 'high' && !isDestructive,
      },
    };
  }

  const destinationStr =
    typeof details.destination === 'string'
      ? details.destination
      : details.destination && typeof details.destination === 'object'
        ? [
            (details.destination as Record<string, unknown>).name,
            (details.destination as Record<string, unknown>).modelId,
          ]
            .filter((v): v is string => typeof v === 'string' && v.length > 0)
            .join(' · ')
        : typeof details.path === 'string'
          ? details.path
          : typeof parsedArgs?.path === 'string'
            ? parsedArgs.path
            : undefined;

  const note =
    ['handoffNote', 'question', 'prompt', 'message', 'summary']
      .map((k) => details[k])
      .find((v): v is string => typeof v === 'string' && v.trim().length > 0) ?? undefined;

  const intentTitle: LocalizedText =
    item.kind === 'input'
      ? { key: 'attention.intent.genericInput', fallback: 'Input needed' }
      : { key: 'attention.intent.genericApproval', fallback: 'Approve action' };

  const rows: Array<{ label: LocalizedText; value: string; mono?: boolean }> = [];
  if (destinationStr) {
    rows.push({ label: { key: 'attention.ui.kvTarget', fallback: 'Target' }, value: destinationStr });
  }

  return {
    schemaVersion: 1,
    category:
      rawType === 'secret_handoff'
        ? 'secret_handoff'
        : rawType === 'mcp_setup'
          ? 'mcp_setup'
          : rawType === 'ask_user'
            ? 'ask_user'
            : rawType === 'browser_handoff'
              ? 'browser_handoff'
              : rawType === 'model_handoff'
                ? 'model_handoff'
                : rawType === 'flow_approval'
                  ? 'flow_checkpoint'
                  : 'generic',
    icon: item.kind === 'input' ? 'help' : 'shield',
    intentTitle,
    targetLabel: destinationStr,
    actorLabel,
    risk: { level: riskLevel, destructive: isDestructive, reasons: [] },
    preview: {
      kind: 'key_value',
      rows,
      note,
    },
    technical: {
      toolName,
      rawArguments,
      truncated: false,
    },
    capabilities: {
      requireStrongConfirm: item.kind === 'approval' && (riskLevel === 'high' || isDestructive),
      ...(item.kind === 'approval' &&
      details.sessionApprovalEligible === true &&
      typeof details.sessionScopeLabel === 'string'
        ? {
            sessionScope: {
              scopeKey: toolName,
              label: {
                key: '',
                fallback: details.sessionScopeLabel,
              },
              detail: {
                key: 'attention.scope.sessionDetail',
                fallback: 'Applies to this conversation only and resets on restart.',
              },
            },
          }
        : {}),
    },
    notification: {
      title: {
        key: item.kind === 'input' ? 'attention.push.inputTitleNoActor' : 'attention.push.approvalTitleNoActor',
        params: item.kind === 'input' ? undefined : { intent: intentTitle.fallback },
        fallback: intentTitle.fallback,
      },
      body: { key: '', fallback: note ?? destinationStr ?? toolName },
      canQuickApprove: item.kind === 'approval' && riskLevel !== 'high' && !isDestructive,
    },
  };
}

/** Fallback tool/keyword matcher for legacy attention payloads without explicit host `riskLevel`. */
export const HIGH_RISK_ATTENTION_TOOL_RE =
  /(?:delete|remove|rm|exec|shell|bash|terminal|write|overwrite|patch|deploy|publish|transfer|pay|sudo|outside_workspace)/i;

/**
 * Authoritative cross-platform classifier deciding whether an approval's `details`
 * require L1 strong/two-step confirmation.
 */
export function isHighRiskAttentionDetails(details: Record<string, unknown> | undefined): boolean {
  if (!details) return false;
  if (
    details.destructive === true ||
    details.riskLevel === 'high' ||
    details.shellRisk === 'dangerous_blocked' ||
    details.risk === 'high' ||
    details.highRisk === true ||
    details.outsideWorkspace === true ||
    details.externalFile === true ||
    details.external === true
  ) {
    return true;
  }
  // Trust authoritative low/medium classification emitted by host tool gates so benign
  // workspace writes and safe read-only commands are not misclassified as L1 high-risk.
  if (details.riskLevel === 'low' || details.riskLevel === 'medium') {
    return false;
  }
  const toolName =
    typeof details.toolName === 'string' ? details.toolName : typeof details.tool === 'string' ? details.tool : '';
  const summary =
    typeof details.summary === 'string' ? details.summary : typeof details.scope === 'string' ? details.scope : '';
  return HIGH_RISK_ATTENTION_TOOL_RE.test(toolName) || HIGH_RISK_ATTENTION_TOOL_RE.test(summary);
}

export interface AskUserOption {
  value: string;
  label: string;
  description?: string;
}

export interface AskUserQuestion {
  id: string;
  header?: string;
  question: string;
  type: 'single_select' | 'multi_select' | 'text';
  options?: AskUserOption[];
  required: boolean;
  allowOther?: boolean;
  isSecret?: boolean;
}

/**
 * Normalizes untrusted `ask_user` question definitions shared by Desktop and Mobile
 * structured-input cards.
 */
export function parseAskUserQuestions(raw: unknown): AskUserQuestion[] {
  if (!Array.isArray(raw)) return [];
  const out: AskUserQuestion[] = [];
  for (let i = 0; i < raw.length; i++) {
    const q = raw[i];
    if (!q || typeof q !== 'object' || Array.isArray(q)) continue;
    const rec = q as Record<string, unknown>;
    const question = typeof rec.question === 'string' ? rec.question.trim() : '';
    if (!question) continue;
    const rawOptions = Array.isArray(rec.options)
      ? rec.options
          .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object' && !Array.isArray(o)))
          .map((o) => ({
            value: typeof o.value === 'string' ? o.value : '',
            label: typeof o.label === 'string' ? o.label : '',
            ...(typeof o.description === 'string' && o.description ? { description: o.description } : {}),
          }))
          .filter((o) => o.value && o.label)
      : undefined;
    const type: AskUserQuestion['type'] =
      rec.type === 'multi_select'
        ? 'multi_select'
        : rec.type === 'single_select'
          ? 'single_select'
          : rec.type === 'text'
            ? 'text'
            : rawOptions && rawOptions.length > 0
              ? 'single_select'
              : 'text';
    out.push({
      id: typeof rec.id === 'string' && rec.id ? rec.id : `q${i + 1}`,
      ...(typeof rec.header === 'string' && rec.header ? { header: rec.header } : {}),
      question,
      type,
      ...(rawOptions && rawOptions.length > 0 ? { options: rawOptions } : {}),
      required: rec.required !== false,
      allowOther: rec.allowOther === true,
      isSecret: rec.isSecret === true,
    });
  }
  return out;
}

/** Maps a `BrowserSensitiveKind` to its canonical i18n badge key across Desktop and Mobile. */
export function sensitiveBadgeKey(kind: BrowserSensitiveKind): string {
  switch (kind) {
    case 'password':
      return 'attention.ui.sensitivePassword';
    case 'payment':
      return 'attention.ui.sensitivePayment';
    case 'oauth':
      return 'attention.ui.sensitiveOAuth';
    case 'upload':
      return 'attention.ui.sensitiveUpload';
    case 'vault_secret':
      return 'attention.ui.sensitiveVault';
    case 'localhost':
      return 'attention.ui.sensitiveLocalhost';
  }
}
