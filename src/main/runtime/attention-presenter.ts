import type {
  AttentionCategory,
  AttentionIconName,
  AttentionPresentation,
  AttentionPreview,
  AttentionRiskLevel,
  BrowserSensitiveKind,
  FileDiffPreview,
  LocalizedText,
} from '@tidehand/remote-protocol';
import { shortenHomePath, unwrapShellCommand } from '@tidehand/remote-protocol';
import type { Data, ObjectRef } from '../../shared/host';

export const RAW_PAYLOAD_PREVIEW_LIMIT = 4096;
export const MAX_SHELL_PREVIEW_CHARS = 1200;
const MAX_HIGHLIGHT_VALUE_LEN = 120;
const MAX_MESSAGE_PREVIEW_LEN = 280;
const SECRET_KEY_RE = /token|password|secret|api.?key|authorization|credential|cookie|private.?key/i;

/**
 * Slices a UTF-8 string to at most `maxBytes` without splitting a multi-byte character
 * (prevents trailing `\uFFFD` replacement characters when truncating CJK or emoji).
 */
export function truncateUtf8Safe(value: string, maxBytes: number): string {
  const buf = Buffer.from(value, 'utf8');
  if (buf.length <= maxBytes) return value;
  let end = maxBytes;
  // Walk back while landing on a UTF-8 continuation byte (10xxxxxx).
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end--;
  }
  // Verify the lead byte at `end - 1` wasn't the start of an incomplete sequence.
  if (end > 0) {
    let lead = end - 1;
    while (lead > 0 && (buf[lead]! & 0xc0) === 0x80) {
      lead--;
    }
    const firstByte = buf[lead]!;
    const expectedLen =
      (firstByte & 0x80) === 0 ? 1 : (firstByte & 0xe0) === 0xc0 ? 2 : (firstByte & 0xf0) === 0xe0 ? 3 : 4;
    if (lead + expectedLen > end) {
      end = lead;
    }
  }
  return buf.subarray(0, end).toString('utf8');
}

export interface AttentionPresenterResult {
  presentation: AttentionPresentation;
  fullRawArguments?: string;
}

export interface AttentionPresenterContext {
  executor?: ObjectRef;
  executorName?: string;
  rawInput?: Data;
  redactText?: boolean;
  sessionScopeKey?: string;
}

function loc(key: string, fallback: string, params?: Record<string, string | number>): LocalizedText {
  return params ? { key, params, fallback } : { key, fallback };
}

function literalText(value: string): LocalizedText {
  return { key: '', fallback: value };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function tryParseJson(value: unknown): Record<string, unknown> | undefined {
  const rec = asRecord(value);
  if (rec) return rec;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    return asRecord(parsed);
  } catch {
    return undefined;
  }
}

function redactObject(value: unknown, redactText?: boolean): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((item) => redactObject(item, redactText));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (redactText && (key === 'text' || key === 'value')) {
        out[key] = '[REDACTED]';
      } else if (SECRET_KEY_RE.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactObject(val, redactText);
      }
    }
    return out;
  }
  return value;
}

function formatTechnicalPayload(
  toolName: string,
  details: Data,
  rawInput?: Data,
  redactText?: boolean,
): { technical: AttentionPresentation['technical']; fullRawArguments?: string } {
  const source =
    rawInput && Object.keys(rawInput).length > 0
      ? redactObject(rawInput, redactText)
      : tryParseJson(details.argumentSummary)
        ? redactObject(tryParseJson(details.argumentSummary), redactText)
        : undefined;

  let fullRaw: string | undefined;
  if (source !== undefined) {
    fullRaw = JSON.stringify(source, null, 2);
  } else if (typeof details.argumentSummary === 'string' && details.argumentSummary.trim().length > 0) {
    fullRaw = details.argumentSummary.trim();
  }

  if (!fullRaw) {
    return {
      technical: { toolName, truncated: false },
    };
  }

  const byteLen = Buffer.byteLength(fullRaw, 'utf8');
  if (byteLen > RAW_PAYLOAD_PREVIEW_LIMIT) {
    const sliced = truncateUtf8Safe(fullRaw, RAW_PAYLOAD_PREVIEW_LIMIT);
    return {
      technical: {
        toolName,
        rawArguments: `${sliced}\n…`,
        truncated: true,
        fullByteLength: byteLen,
      },
      fullRawArguments: fullRaw,
    };
  }

  return {
    technical: {
      toolName,
      rawArguments: fullRaw,
      truncated: false,
      fullByteLength: byteLen,
    },
    fullRawArguments: fullRaw,
  };
}

function mapReasonCode(code: string | undefined, chatType?: string): LocalizedText | undefined {
  switch (code) {
    case 'SHELL_DANGEROUS_COMMAND_REVIEW':
      return loc(
        'attention.reason.shellDangerous',
        'Command matches high-risk patterns. Review carefully before allowing.',
      );
    case 'SHELL_NETWORK_ACCESS_REVIEW':
      return loc('attention.reason.shellNetwork', 'Requests external network access during command execution.');
    case 'SHELL_VAULT_ENV_REVIEW':
      return loc(
        'attention.reason.shellVaultEnv',
        'Injects encrypted Vault credentials into the command environment (in-memory only).',
      );
    case 'VAULT_HTTP_INJECTION_REVIEW':
      return loc(
        'attention.reason.vaultHttpInjection',
        'Injects encrypted Vault credentials into HTTPS request headers for this target host.',
      );
    case 'HTTP_MUTATING_REQUEST_REVIEW':
      return loc('attention.reason.httpMutatingRequest', 'Sends a write/mutating HTTP request to an external API.');
    case 'SHELL_UNSANDBOXED_REVIEW':
      return loc('attention.reason.shellUnsandboxed', 'Runs outside workspace sandbox isolation.');
    case 'GROUP_CHAT_MUTATION_APPROVAL':
      return loc(
        'attention.reason.groupChatMutation',
        'Triggered from a group chat. Host owner confirmation is required.',
      );
    case 'OAUTH_AUTHORIZE_PAGE':
      return loc('attention.reason.oauthPage', 'Target page is an OAuth sign-in or authorization page.');
    case 'LOCALHOST_ACCESS_REVIEW':
      return loc('attention.reason.localhostAccess', 'Requests access to a local service on this machine (localhost).');
    case 'PRIVATE_NETWORK_REVIEW':
      return loc('attention.reason.privateNetwork', 'Requests access to an internal or private network address.');
    case 'PASSWORD_FIELD':
      return loc(
        'attention.reason.passwordField',
        'Target field is a password input. Verify the domain before proceeding.',
      );
    case 'BROWSER_EVAL_PASSWORD_ACCESS':
      return loc(
        'attention.reason.browserEvalPasswordAccess',
        'Script references password inputs, cookies, or credential data. Review the domain and script carefully.',
      );
    case 'BROWSER_EVAL_PAYMENT_ACCESS':
      return loc(
        'attention.reason.browserEvalPaymentAccess',
        'Script references payment or card fields. Review the domain and script carefully.',
      );
    case 'BROWSER_EVAL_PAYMENT_PAGE':
      return loc(
        'attention.reason.browserEvalPaymentPage',
        'Current page is a payment or checkout page. Running custom scripts requires explicit confirmation.',
      );
    case 'PAYMENT_FIELD':
      return loc('attention.reason.paymentField', 'Target field involves payment or billing details.');
    case 'SENSITIVE_LINK':
      return loc('attention.reason.sensitiveLink', 'Target link triggers a sensitive account or security action.');
    case 'PAYMENT_ACTION':
      return loc('attention.reason.paymentAction', 'Action may initiate a payment or financial transaction.');
    case 'DELETE_ACTION':
      return loc('attention.reason.deleteAction', 'Action may permanently delete data on the target site.');
    case 'BROWSER_FILE_UPLOAD':
      return loc('attention.reason.browserUpload', 'Uploads a local file from your computer to a website.');
    case 'VAULT_SECRET_FILL':
      return loc('attention.reason.vaultSecretFill', 'Fills an encrypted credential from your vault into this page.');
    case 'BROWSER_SCRIPT_REVIEW':
      return loc('attention.reason.browserScript', 'Executes custom JavaScript inside the browser page.');
    case 'SENSITIVE_DESKTOP_APP':
      return loc(
        'attention.reason.sensitiveDesktopApp',
        'Target desktop app is sensitive (credentials, terminal, or system settings).',
      );
    case 'FLOW_DELETE_CONFIRMATION':
      return loc('attention.reason.flowDelete', 'Permanently deletes this Flow definition and its configuration.');
    case 'FLOW_UPDATE_CONFIRMATION':
      return loc('attention.reason.flowUpdate', 'Modifies the steps or configuration of an existing Flow.');
    case 'BOT_CREATE_HIGH_PRIVILEGE':
      return loc('attention.reason.botHighPrivilege', 'Creates a BOT with elevated execution permissions.');
    case 'BOT_PERMISSION_WIDEN_CONFIRMATION':
      return loc('attention.reason.botPermissionWiden', 'Widens this BOT permission policy or execution capabilities.');
    case 'BOT_ARCHIVE_CONFIRMATION':
      return loc('attention.reason.botArchive', 'Archives this BOT and stops its active routines.');
    case 'SCHEDULE_DELETE_CONFIRMATION':
      return loc('attention.reason.scheduleDelete', 'Permanently deletes this scheduled task.');
    case 'EXTERNAL_CHANNEL_SEND_CONFIRMATION':
      return chatType === 'group'
        ? loc('attention.reason.externalChannelGroup', 'Sends a message to an external group visible to all members.')
        : loc('attention.reason.externalChannelDm', 'Sends an outbound message to an external chat recipient.');
    case 'SSH_REMOTE_EXECUTION_CONFIRMATION':
      return loc('attention.reason.sshExec', 'Executes a command on a remote SSH server.');
    case 'ANDROID_DEVICE_ACTION_CONFIRMATION':
      return loc('attention.reason.androidAct', 'Performs a direct control action on a connected Android device.');
    case 'SKILL_EXTERNAL_LOCAL_INSTALL':
      return loc(
        'attention.reason.skillExternalLocalInstall',
        'Installs a local Skill from outside the bound workspace into TideHand managed storage.',
      );
    default:
      return undefined;
  }
}

function buildScopeDescriptor(
  scopeKey: string | undefined,
  fallbackLabel: string | undefined,
  details: Data,
  serverName?: string,
  actionName?: string,
): LocalizedText | undefined {
  if (!scopeKey && !fallbackLabel) return undefined;
  const key = scopeKey ?? '';
  if (key === 'workspace:edit' || fallbackLabel === 'Edit workspace files') {
    return loc('attention.scope.editWorkspaceFiles', 'Edit workspace files');
  }
  if (key.startsWith('run_shell:')) {
    const prefix = key.slice('run_shell:'.length).trim() || fallbackLabel || 'shell';
    return loc('attention.scope.runShellPrefix', 'Run `{prefix}` commands', { prefix });
  }
  if (key.startsWith('mcp:')) {
    const srv = serverName || asString(details.destination) || 'MCP';
    const tool = actionName || asString(details.toolLabel) || key.slice('mcp:'.length);
    return loc('attention.scope.mcpTool', '{server} · {tool}', { server: srv, tool });
  }
  if (key === 'browser:interact') return loc('attention.scope.browserInteract', 'Browser interactions');
  if (key === 'browser:evaluate') return loc('attention.scope.browserEvaluate', 'Browser page queries');
  if (key === 'browser:run_script') return loc('attention.scope.browserRunScript', 'Browser scripts');
  if (key === 'browser:export_pdf') return loc('attention.scope.browserExportPdf', 'Browser PDF exports');
  if (key.startsWith('cua:')) {
    const target = key.slice('cua:'.length) || 'macOS';
    return loc('attention.scope.computerUseApp', 'Desktop control ({target})', { target });
  }
  if (key.startsWith('object_call:bot:')) {
    const targetName =
      asString(details.destination)?.replace(/^(?:Background Delegation|Call BOT)\s*·\s*/i, '') ||
      fallbackLabel?.replace(/^(?:Call BOT|Delegate to BOT)\s*·\s*/i, '') ||
      'BOT';
    const isDelegate =
      asString(details.toolName) === 'start_bot_task' || asString(details.toolName) === 'delegate_to_bot';
    return isDelegate
      ? loc('attention.scope.delegateBot', 'Delegate to BOT · {name}', { name: targetName })
      : loc('attention.scope.callBot', 'Call BOT · {name}', { name: targetName });
  }
  if (key.startsWith('object_call:flow:')) {
    const targetName = asString(details.destination) || fallbackLabel?.replace(/^Run Flow\s*·\s*/i, '') || 'Flow';
    return loc('attention.scope.runFlow', 'Run Flow · {name}', { name: targetName });
  }
  if (details.type === 'model_handoff') {
    const dest = asRecord(details.destination);
    const name = asString(dest?.name) || fallbackLabel || 'model';
    return loc('attention.scope.modelHandoff', 'Switch to {name}', { name });
  }
  return fallbackLabel ? literalText(fallbackLabel) : undefined;
}

function extractHighlights(
  input: Record<string, unknown> | undefined,
  maxItems = 4,
): Array<{ label: string; value: string; mono?: boolean }> {
  if (!input) return [];
  const rows: Array<{ label: string; value: string; mono?: boolean }> = [];
  for (const [key, rawVal] of Object.entries(input)) {
    if (rows.length >= maxItems) break;
    if (rawVal === undefined || rawVal === null || rawVal === '') continue;
    if (SECRET_KEY_RE.test(key)) {
      rows.push({ label: key, value: '[REDACTED]', mono: true });
      continue;
    }
    if (typeof rawVal === 'string') {
      const compact = rawVal.replace(/\s+/g, ' ').trim();
      if (!compact) continue;
      const truncated =
        compact.length > MAX_HIGHLIGHT_VALUE_LEN ? `${compact.slice(0, MAX_HIGHLIGHT_VALUE_LEN)}…` : compact;
      rows.push({ label: key, value: truncated, mono: /^(?:id|.*Id|path|url|uri|slug|cwd)$/i.test(key) });
    } else if (typeof rawVal === 'number' || typeof rawVal === 'boolean') {
      rows.push({ label: key, value: String(rawVal), mono: typeof rawVal === 'number' });
    } else if (
      Array.isArray(rawVal) &&
      rawVal.length > 0 &&
      rawVal.every((v) => typeof v === 'string' || typeof v === 'number')
    ) {
      const joined = rawVal.slice(0, 5).join(', ');
      rows.push({ label: key, value: rawVal.length > 5 ? `${joined} (+${rawVal.length - 5})` : joined });
    }
  }
  return rows;
}

function parseUrlParts(rawUrl: string | undefined): { domain?: string; pathHint?: string } {
  if (!rawUrl) return {};
  try {
    const parsed = new URL(rawUrl);
    const domain = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    const pathHint = `${parsed.pathname}${parsed.search}`.slice(0, 80);
    return { domain, pathHint: pathHint === '/' ? undefined : pathHint };
  } catch {
    return { domain: rawUrl.slice(0, 80) };
  }
}

function mapBrowserSensitive(reason: string | undefined, toolName: string): BrowserSensitiveKind | undefined {
  if (toolName === 'browser_upload' || reason === 'BROWSER_FILE_UPLOAD') return 'upload';
  if (toolName === 'browser_fill_secret' || reason === 'VAULT_SECRET_FILL') return 'vault_secret';
  if (reason === 'PASSWORD_FIELD' || reason === 'BROWSER_EVAL_PASSWORD_ACCESS') return 'password';
  if (
    reason === 'PAYMENT_FIELD' ||
    reason === 'PAYMENT_ACTION' ||
    reason === 'BROWSER_EVAL_PAYMENT_ACCESS' ||
    reason === 'BROWSER_EVAL_PAYMENT_PAGE'
  ) {
    return 'payment';
  }
  if (reason === 'OAUTH_AUTHORIZE_PAGE') return 'oauth';
  if (reason === 'LOCALHOST_ACCESS_REVIEW' || reason === 'PRIVATE_NETWORK_REVIEW') return 'localhost';
  return undefined;
}

function mapHandoffCategory(category: string): LocalizedText {
  switch (category) {
    case 'bot_identity':
      return loc('attention.handoff.botIdentity', 'BOT identity');
    case 'flow_definition':
      return loc('attention.handoff.flowDefinition', 'Flow definition');
    case 'current_input':
      return loc('attention.handoff.currentInput', 'Current input');
    case 'recent_conversation':
      return loc('attention.handoff.recentConversation', 'Recent conversation');
    case 'tool_descriptions':
      return loc('attention.handoff.toolDescriptions', 'Tool descriptions');
    default:
      return literalText(category);
  }
}

function formatPlatformLabel(platform: string | undefined): string {
  switch ((platform ?? '').toLowerCase()) {
    case 'feishu':
    case 'lark':
      return 'Feishu';
    case 'telegram':
      return 'Telegram';
    case 'slack':
      return 'Slack';
    case 'discord':
      return 'Discord';
    case 'wecom':
      return 'WeCom';
    default:
      return platform || 'IM';
  }
}

function parseDiffPreview(raw: unknown): FileDiffPreview | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  if (typeof rec.addedLines !== 'number' || typeof rec.removedLines !== 'number' || typeof rec.hunks !== 'string') {
    return undefined;
  }
  return {
    addedLines: rec.addedLines,
    removedLines: rec.removedLines,
    hunks: rec.hunks,
  };
}

/**
 * Authoritative host presenter that translates any AttentionRecord details payload
 * into a unified, localized, 4-layer `AttentionPresentation` view-model.
 */
export function buildAttentionPresentation(
  details: Data,
  kind: 'approval' | 'input',
  context?: AttentionPresenterContext,
): AttentionPresenterResult {
  const rawType = asString(details.type) ?? '';
  const toolName =
    asString(details.toolName) ?? asString(details.tool) ?? (rawType || (kind === 'input' ? 'input' : 'action'));
  const rawArgsCandidate =
    context?.rawInput ?? tryParseJson(details.argumentSummary) ?? asRecord(details.args) ?? asRecord(details.input);
  // Always redact sensitive fields BEFORE any scenario preview or highlight extraction
  // so `redactText: true` (e.g., sensitive desktop apps / password fields) never leaks into preview rows.
  const args = rawArgsCandidate
    ? (redactObject(rawArgsCandidate, context?.redactText) as Record<string, unknown>)
    : undefined;
  const executor = (asRecord(details.executor) as ObjectRef | undefined) ?? context?.executor;
  const actorLabel =
    asString(details.botName) ??
    context?.executorName ??
    asString(details.entityName) ??
    (executor?.kind === 'flow' ? asString(details.flowName) : undefined);

  const isDestructive = details.destructive === true;
  const riskLevel: AttentionRiskLevel =
    isDestructive || details.riskLevel === 'high' || details.shellRisk === 'dangerous_blocked'
      ? 'high'
      : details.riskLevel === 'low'
        ? 'low'
        : kind === 'input'
          ? 'low'
          : 'medium';

  const reasonCode = asString(details.reason);
  const reasons: LocalizedText[] = [];
  const pushReason = (item: LocalizedText | undefined) => {
    if (!item) return;
    if (!reasons.some((r) => r.key === item.key && r.fallback === item.fallback)) {
      reasons.push(item);
    }
  };

  if (details.approvalRoute === 'owner_dm_only') {
    pushReason(mapReasonCode('GROUP_CHAT_MUTATION_APPROVAL'));
  }
  const chatTypeRaw = asString(args?.chatType) ?? asString(details.chatType);
  pushReason(mapReasonCode(reasonCode, chatTypeRaw));

  // Include explicit non-code prose reasons (e.g., native CLI tool decision rationale)
  if (
    reasonCode &&
    !mapReasonCode(reasonCode, chatTypeRaw) &&
    reasonCode !== 'TOOL_APPROVAL_REQUIRED' &&
    reasonCode !== 'BROWSER_HANDOFF_REQUEST' &&
    !/^[A-Z0-9_]+$/.test(reasonCode)
  ) {
    pushReason(literalText(reasonCode));
  }

  const { technical, fullRawArguments } = formatTechnicalPayload(
    toolName,
    details,
    context?.rawInput,
    context?.redactText,
  );

  let category: AttentionCategory = 'generic';
  let icon: AttentionIconName = kind === 'input' ? 'help' : 'shield';
  let intentTitle: LocalizedText =
    kind === 'input'
      ? loc('attention.intent.genericInput', 'Input needed')
      : loc('attention.intent.genericApproval', 'Approve action');
  let targetLabel: string | undefined = typeof details.destination === 'string' ? details.destination : undefined;
  let preview: AttentionPreview = { kind: 'key_value', rows: [] };
  let allowOnceLabel: LocalizedText | undefined;
  let denyLabel: LocalizedText | undefined;
  let notificationBodyFallback = '';

  // ---------------------------------------------------------------------------
  // Scenario classification & structured preview construction
  // ---------------------------------------------------------------------------
  if (
    rawType === 'controlled_shell' ||
    toolName === 'run_shell' ||
    (rawType === 'tool_approval' && (toolName === 'Bash' || toolName === 'run_shell'))
  ) {
    category = 'shell';
    icon = 'terminal';
    intentTitle = loc('attention.intent.runShell', 'Run terminal command');
    const rawCmd =
      asString(args?.command) ??
      asString(details.command) ??
      (rawType === 'tool_approval' ? asString(details.argumentSummary) : undefined) ??
      toolName;
    const displayCmdFull = unwrapShellCommand(rawCmd);
    const commandTruncated = displayCmdFull.length > MAX_SHELL_PREVIEW_CHARS;
    const displayCmd = commandTruncated ? `${displayCmdFull.slice(0, MAX_SHELL_PREVIEW_CHARS)}…` : displayCmdFull;
    if (commandTruncated) {
      technical.truncated = true;
      technical.fullByteLength = Math.max(technical.fullByteLength ?? 0, Buffer.byteLength(displayCmdFull, 'utf8'));
    }
    const cwd = asString(args?.cwd) ? shortenHomePath(asString(args?.cwd)!) : undefined;
    // Only assert sandbox isolation when the runtime explicitly reported a boolean.
    const sandboxed = typeof details.sandboxed === 'boolean' ? details.sandboxed : undefined;
    const sandboxEngine = asString(details.sandboxEngine);
    const allowNetwork = args?.allowNetwork === true;
    targetLabel = cwd;

    if (sandboxed === false && reasonCode !== 'SHELL_UNSANDBOXED_REVIEW') {
      pushReason(mapReasonCode('SHELL_UNSANDBOXED_REVIEW'));
    }
    if (allowNetwork && reasonCode !== 'SHELL_NETWORK_ACCESS_REVIEW') {
      pushReason(mapReasonCode('SHELL_NETWORK_ACCESS_REVIEW'));
    }
    const vaultEnvNames = Array.isArray(details.vaultEnv)
      ? details.vaultEnv.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
      : [];
    if (vaultEnvNames.length > 0) {
      if (reasonCode !== 'SHELL_VAULT_ENV_REVIEW') {
        pushReason(mapReasonCode('SHELL_VAULT_ENV_REVIEW'));
      }
      pushReason(
        loc('attention.reason.vaultCredentialsList', 'Vault credentials: {names}', {
          names: vaultEnvNames.join(', '),
        }),
      );
    }
    if (Array.isArray(details.shellReasons)) {
      for (const r of details.shellReasons.slice(0, 2)) {
        if (typeof r === 'string' && r.trim()) {
          pushReason(literalText(r.trim()));
        }
      }
    }

    preview = {
      kind: 'shell',
      command: displayCmd,
      directory: cwd,
      ...(sandboxed !== undefined ? { sandboxed } : {}),
      sandboxEngine,
      allowNetwork,
    };
    notificationBodyFallback = cwd ? `${displayCmd.slice(0, 90)} · ${cwd}` : displayCmd.slice(0, 110);
  } else if (rawType === 'controlled_http' || toolName === 'http_request') {
    category = 'generic';
    icon = 'globe';
    const method = (asString(details.method) ?? asString(args?.method) ?? 'GET').toUpperCase();
    const url = asString(details.url) ?? asString(args?.url);
    const host = asString(details.host) ?? parseUrlParts(url).domain;
    const vaultNames = Array.isArray(details.vaultNames)
      ? details.vaultNames.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
      : [];
    const vaultHeaders = Array.isArray(details.vaultHeaders)
      ? details.vaultHeaders.filter(
          (item): item is { header: string; vaultName: string } =>
            Boolean(item) &&
            typeof item === 'object' &&
            typeof (item as Record<string, unknown>).header === 'string' &&
            typeof (item as Record<string, unknown>).vaultName === 'string',
        )
      : [];
    const bodyPreview = asString(details.bodyPreview) ?? asString(args?.bodyPreview);
    intentTitle =
      vaultNames.length > 0
        ? loc('attention.intent.httpRequestVault', 'Send authenticated HTTPS request')
        : loc('attention.intent.httpRequest', 'Send HTTP request');
    targetLabel = host ? `${method} ${host}` : method;
    const rows: Array<{ label: LocalizedText; value: string; mono?: boolean }> = [];
    if (url) {
      rows.push({ label: loc('attention.ui.kvTarget', 'Target'), value: `${method} ${url}`, mono: true });
    }
    if (vaultHeaders.length > 0) {
      rows.push({
        label: loc('attention.ui.vaultCredentials', 'Vault credentials'),
        value: vaultHeaders.map((item) => `${item.header} ← ${item.vaultName}`).join(', '),
        mono: true,
      });
    } else if (vaultNames.length > 0) {
      rows.push({
        label: loc('attention.ui.vaultCredentials', 'Vault credentials'),
        value: vaultNames.join(', '),
        mono: true,
      });
    }
    if (bodyPreview) {
      rows.push({
        label: loc('attention.ui.requestBody', 'Request body'),
        value: bodyPreview.length > 240 ? `${bodyPreview.slice(0, 240)}…` : bodyPreview,
        mono: true,
      });
    }
    preview = { kind: 'key_value', rows };
    notificationBodyFallback = host
      ? vaultNames.length > 0
        ? `${method} ${host} · ${vaultNames.join(', ')}`
        : `${method} ${host}`
      : intentTitle.fallback;
  } else if (
    toolName === 'write_file' ||
    toolName === 'edit_file' ||
    toolName.startsWith('docs_make_') ||
    (rawType === 'tool_approval' && (toolName === 'Edit' || toolName === 'Write' || toolName === 'edit_file'))
  ) {
    category = 'file';
    icon = 'file';
    const filePath =
      asString(args?.path) ??
      asString(details.path) ??
      (rawType === 'tool_approval' ? asString(details.argumentSummary) : undefined) ??
      asString(details.destination)?.replace(/^Workspace \((.*)\)$/, '$1') ??
      'workspace';
    const isExport = toolName.startsWith('docs_make_');
    const opRaw = asString(details.fileOperation);
    const operation: 'create' | 'edit' | 'delete' | 'export' = isExport
      ? 'export'
      : opRaw === 'create'
        ? 'create'
        : opRaw === 'delete'
          ? 'delete'
          : toolName === 'write_file' && !details.fileExists
            ? 'create'
            : 'edit';
    intentTitle = isExport
      ? loc('attention.intent.exportDocument', 'Export workspace document')
      : operation === 'create'
        ? loc('attention.intent.createFile', 'Create workspace file')
        : loc('attention.intent.editFile', 'Modify workspace file');
    targetLabel = shortenHomePath(filePath);
    const diffPreview = parseDiffPreview(details.diffPreview);
    preview = {
      kind: 'file',
      operation,
      path: targetLabel,
      diffPreview,
      byteSize: typeof details.fileBytes === 'number' ? details.fileBytes : undefined,
    };
    notificationBodyFallback = diffPreview
      ? `${targetLabel} (+${diffPreview.addedLines} / -${diffPreview.removedLines})`
      : targetLabel;
  } else if (rawType === 'local_mcp_tool') {
    category = 'mcp';
    icon = 'plug';
    const serverName = asString(details.destination) ?? 'MCP';
    const actionName = asString(details.toolLabel) ?? toolName;
    intentTitle = loc('attention.intent.callMcp', 'Call {server} tool', { server: serverName });
    targetLabel = `${serverName} · ${actionName}`;
    if (isDestructive) {
      pushReason(loc('attention.reason.destructiveMcp', 'External MCP tool is marked as destructive or mutating.'));
    }
    const highlights = extractHighlights(args, 4);
    preview = {
      kind: 'mcp',
      serverName,
      actionName,
      readOnly: riskLevel === 'low',
      highlights,
    };
    notificationBodyFallback = highlights[0] ? `${actionName} · ${highlights[0].value}` : targetLabel;
  } else if (rawType === 'browser_handoff') {
    category = 'browser_handoff';
    icon = 'globe';
    intentTitle = loc('attention.intent.browserHandoff', 'Complete action in built-in browser');
    const url = asString(details.url);
    const { domain, pathHint } = parseUrlParts(url);
    const note = asString(details.handoffNote);
    targetLabel = domain ?? asString(details.profileName);
    preview = {
      kind: 'browser',
      profileName: asString(details.profileName),
      url,
      domain,
      pathHint,
      note,
    };
    allowOnceLabel = loc('attention.ui.continue', 'Continue');
    denyLabel = loc('attention.ui.cancel', 'Cancel');
    notificationBodyFallback = note ?? domain ?? 'Built-in browser';
  } else if (rawType === 'controlled_browser') {
    category = 'browser';
    icon = 'globe';
    intentTitle =
      toolName === 'browser_upload'
        ? loc('attention.intent.browserUpload', 'Upload local file in browser')
        : toolName === 'browser_fill_secret'
          ? loc('attention.intent.browserFillSecret', 'Fill vault credential in browser')
          : toolName === 'browser_run_script' || toolName === 'browser_evaluate'
            ? reasonCode === 'BROWSER_EVAL_PASSWORD_ACCESS'
              ? loc('attention.intent.browserScriptCredentials', 'Read browser cookies or credentials via script')
              : reasonCode === 'BROWSER_EVAL_PAYMENT_ACCESS'
                ? loc('attention.intent.browserScriptPayment', 'Access payment fields via browser script')
                : reasonCode === 'BROWSER_EVAL_PAYMENT_PAGE'
                  ? loc('attention.intent.browserScriptPaymentPage', 'Run browser script on payment page')
                  : loc('attention.intent.browserScript', 'Run browser script')
            : toolName === 'browser_export_pdf'
              ? loc('attention.intent.browserExportPdf', 'Export browser page to PDF')
              : loc('attention.intent.browserAction', 'Perform browser action');
    const url = asString(args?.url) ?? asString(details.url);
    const { domain, pathHint } = parseUrlParts(url);
    const sensitiveField = mapBrowserSensitive(reasonCode, toolName);
    const vaultName = asString(args?.vaultName) ?? asString(args?.secretName);
    const rawExpression = toolName === 'browser_evaluate' ? asString(args?.expression) : undefined;
    const normalizedExpression = rawExpression ? rawExpression.replace(/\s+/g, ' ').trim() : undefined;
    const expressionPreview = normalizedExpression
      ? normalizedExpression.slice(0, 96) + (normalizedExpression.length > 96 ? '…' : '')
      : undefined;
    const elementHint =
      asString(args?.action) ??
      asString(args?.selector) ??
      asString(args?.ref) ??
      asString(args?.filePath) ??
      expressionPreview;
    targetLabel = domain ?? asString(details.destination);
    preview = {
      kind: 'browser',
      profileName: asString(details.profileName) ?? asString(args?.profileKey),
      url,
      domain,
      pathHint,
      elementHint,
      sensitiveField,
      vaultName,
    };
    notificationBodyFallback = [domain, elementHint].filter(Boolean).join(' · ') || intentTitle.fallback;
  } else if (rawType === 'computer_use') {
    category = 'computer_use';
    icon = 'monitor';
    intentTitle = loc('attention.intent.computerUse', 'Control desktop application');
    const dest = asString(details.destination) ?? 'macOS Desktop';
    const appLabel = dest.replace(/^cua-driver \((.*)\)$/, '$1');
    targetLabel = appLabel;
    const rows: Array<{ label: LocalizedText; value: string; mono?: boolean }> = [
      { label: loc('attention.ui.kvTarget', 'Target'), value: appLabel },
      { label: loc('attention.ui.action', 'Action'), value: toolName.replace(/^cua_/, ''), mono: true },
    ];
    for (const h of extractHighlights(args, 2)) {
      rows.push({ label: literalText(h.label), value: h.value, mono: h.mono });
    }
    preview = { kind: 'key_value', rows };
    notificationBodyFallback = `${appLabel} · ${toolName}`;
  } else if (rawType === 'external_channel' || toolName === 'channel_send_message') {
    category = 'outbound_message';
    icon = 'send';
    const platform = formatPlatformLabel(asString(args?.platform));
    const chatType: 'dm' | 'group' = chatTypeRaw === 'group' ? 'group' : 'dm';
    const recipient =
      asString(args?.destination) ?? asString(args?.channelName) ?? asString(details.destination) ?? platform;
    const msgPreview = asString(args?.messagePreview) ?? asString(args?.text) ?? '';
    intentTitle =
      chatType === 'group'
        ? loc('attention.intent.sendExternalGroupMessage', 'Send group message via {platform}', { platform })
        : loc('attention.intent.sendExternalMessage', 'Send message via {platform}', { platform });
    targetLabel = `${platform} · ${recipient}`;
    preview = {
      kind: 'outbound_message',
      platform,
      channelName: asString(args?.channelName),
      recipient,
      chatType,
      messagePreview:
        msgPreview.length > MAX_MESSAGE_PREVIEW_LEN ? `${msgPreview.slice(0, MAX_MESSAGE_PREVIEW_LEN)}…` : msgPreview,
      charCount: msgPreview.length || undefined,
    };
    notificationBodyFallback = msgPreview ? `${recipient}: ${msgPreview.slice(0, 90)}` : targetLabel;
  } else if (rawType === 'engineering_ssh' || toolName === 'ssh_exec' || toolName === 'ssh_manage_host') {
    category = 'remote_exec';
    icon = 'server';
    const isExec = toolName === 'ssh_exec';
    intentTitle = isExec
      ? loc('attention.intent.sshExec', 'Run command on remote SSH host')
      : loc('attention.intent.sshManageHost', 'Update SSH host configuration');
    const alias = asString(args?.alias) ?? asString(details.destination) ?? 'SSH Host';
    const targetDetail = asString(args?.target) ?? asString(args?.host);
    const commandOrAction = isExec
      ? unwrapShellCommand(asString(args?.command) ?? '')
      : `${asString(args?.action) ?? 'update'} ${targetDetail ?? alias}`.trim();
    targetLabel = targetDetail ? `${alias} (${targetDetail})` : alias;
    preview = {
      kind: 'remote_exec',
      protocol: 'ssh',
      hostLabel: alias,
      targetDetail,
      commandOrAction,
    };
    notificationBodyFallback = `${alias}: ${commandOrAction.slice(0, 90)}`;
  } else if (rawType === 'engineering_android' || toolName === 'android_act') {
    category = 'remote_exec';
    icon = 'server';
    intentTitle = loc('attention.intent.androidAct', 'Control Android device via ADB');
    const serial = asString(args?.serial) ?? asString(details.destination) ?? 'Android';
    const act = asString(args?.action) ?? 'action';
    const extraFields: Array<{ label: string; value: string }> = [];
    if (asString(args?.packageName)) extraFields.push({ label: 'package', value: asString(args?.packageName)! });
    if (asString(args?.keyEvent)) extraFields.push({ label: 'keyEvent', value: asString(args?.keyEvent)! });
    if (typeof args?.x === 'number' && typeof args?.y === 'number') {
      extraFields.push({ label: 'point', value: `(${args.x}, ${args.y})` });
    }
    if (asString(args?.text)) extraFields.push({ label: 'text', value: asString(args?.text)!.slice(0, 60) });
    targetLabel = serial;
    preview = {
      kind: 'remote_exec',
      protocol: 'adb',
      hostLabel: serial,
      commandOrAction: act,
      extraFields: extraFields.length > 0 ? extraFields : undefined,
    };
    notificationBodyFallback = `${serial} · ${act}`;
  } else if (rawType === 'model_handoff') {
    category = 'model_handoff';
    icon = 'swap';
    const isProviderChange = asString(details.handoffReason) === 'provider_change';
    intentTitle = isProviderChange
      ? loc('attention.intent.modelProviderSwitch', 'Switch model provider')
      : loc('attention.intent.modelHandoff', 'Switch to fallback model');
    const dest = asRecord(details.destination);
    const toLabel = asString(dest?.name) ?? asString(dest?.connectionId) ?? 'Fallback model';
    const modelId = asString(dest?.modelId);
    const fromLabel = asString(details.fromName) ?? asString(details.from);
    const dataObj = asRecord(details.data);
    const rawCats = Array.isArray(dataObj?.categories) ? dataObj.categories : [];
    const dataCategories = rawCats.filter((c): c is string => typeof c === 'string').map(mapHandoffCategory);
    const messageCount = typeof dataObj?.messages === 'number' ? dataObj.messages : undefined;
    targetLabel = modelId ? `${toLabel} · ${modelId}` : toLabel;
    pushReason(
      isProviderChange
        ? loc(
            'attention.reason.modelProviderSwitch',
            'Target model uses a different provider; proposed handoff sends selected context to the new provider.',
          )
        : loc(
            'attention.reason.modelHandoff',
            'Current model is unavailable; proposed handoff sends selected context to a fallback provider.',
          ),
    );
    preview = {
      kind: 'model_handoff',
      fromLabel,
      toLabel,
      modelId,
      dataCategories,
      messageCount,
    };
    notificationBodyFallback = targetLabel;
  } else if (rawType === 'flow_approval') {
    category = 'flow_checkpoint';
    icon = 'shield';
    intentTitle = loc('attention.intent.flowCheckpoint', 'Flow approval checkpoint');
    const prompt = asString(details.prompt) ?? asString(details.question);
    const upstreamMsg = asString(details.message);
    preview = {
      kind: 'key_value',
      rows: [],
      note: prompt,
      messagePreview: upstreamMsg,
    };
    notificationBodyFallback = prompt ?? upstreamMsg ?? intentTitle.fallback;
  } else if (rawType === 'ask_user') {
    category = 'ask_user';
    icon = 'help';
    const customTitle = asString(details.title);
    intentTitle = customTitle ? literalText(customTitle) : loc('attention.intent.askUser', 'Clarification needed');
    const q = asString(details.question);
    preview = { kind: 'key_value', rows: [], note: q };
    allowOnceLabel = loc('attention.ui.sendAnswer', 'Send answer');
    notificationBodyFallback = q ?? intentTitle.fallback;
  } else if (rawType === 'secret_handoff') {
    category = 'secret_handoff';
    icon = 'key';
    intentTitle = loc('attention.intent.secretHandoff', 'Save credential to vault');
    const vaultName = asString(details.vaultName) ?? 'VAULT_SECRET';
    const scope = asString(details.scope);
    const note = asString(details.question);
    const allowedHosts = Array.isArray(details.allowedHosts)
      ? details.allowedHosts.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
      : [];
    const botScope = asString(details.botScope);
    targetLabel = vaultName;
    const rows: Array<{ label: LocalizedText; value: string; mono?: boolean }> = [];
    if (scope) {
      rows.push({ label: loc('attention.ui.kvTarget', 'Target'), value: `${vaultName} · ${scope}` });
    }
    if (allowedHosts.length > 0) {
      rows.push({
        label: loc('attention.ui.allowedHosts', 'Allowed hosts'),
        value: allowedHosts.join(', '),
        mono: true,
      });
    }
    if (botScope === 'current') {
      rows.push({
        label: loc('attention.ui.accessScope', 'Access'),
        value: loc('attention.ui.currentBotOnly', 'Current BOT only').fallback,
      });
    }
    preview = {
      kind: 'key_value',
      rows,
      note,
    };
    allowOnceLabel = loc('attention.ui.saveToVault', 'Save to vault');
    notificationBodyFallback = note ? `${vaultName}: ${note}` : vaultName;
  } else if (rawType === 'mcp_setup') {
    category = 'mcp_setup';
    icon = 'plug';
    intentTitle = loc('attention.intent.mcpSetup', 'Connect MCP server');
    const mcpName = asString(details.mcpName) ?? 'MCP Server';
    const url = asString(details.url);
    const note = asString(details.question);
    targetLabel = mcpName;
    preview = {
      kind: 'key_value',
      rows: url ? [{ label: loc('attention.ui.kvTarget', 'Target'), value: url, mono: true }] : [],
      note,
    };
    allowOnceLabel = loc('attention.ui.connectMcp', 'Connect MCP');
    notificationBodyFallback = url ? `${mcpName} (${url})` : mcpName;
  } else if (rawType === 'settings_action' || toolName.startsWith('app_settings_')) {
    category = 'settings';
    icon = 'sliders';
    intentTitle =
      toolName === 'app_settings_reset'
        ? loc('attention.intent.resetSettings', 'Reset app settings to defaults')
        : toolName === 'create_skill'
          ? loc('attention.intent.createSkill', 'Create local skill')
          : toolName === 'update_skill'
            ? loc('attention.intent.updateSkill', 'Update local skill')
            : toolName === 'bind_skill'
              ? loc('attention.intent.bindSkill', 'Update skill binding')
              : loc('attention.intent.updateSettings', 'Change app settings');
    const rows: Array<{ label: LocalizedText; value: string; mono?: boolean }> = [];
    if (targetLabel) rows.push({ label: loc('attention.ui.kvSection', 'Section'), value: targetLabel });
    for (const h of extractHighlights(args, 3)) {
      rows.push({ label: literalText(h.label), value: h.value, mono: h.mono });
    }
    preview = { kind: 'key_value', rows };
    notificationBodyFallback = targetLabel ?? intentTitle.fallback;
  } else if (rawType === 'skill_lifecycle' || toolName === 'install_skill') {
    category = 'settings';
    icon = 'sliders';
    intentTitle = loc('attention.intent.installSkill', 'Install remote skill');
    const a = args ?? {};
    const skillName = asString(a.name) ?? asString(a.slug) ?? targetLabel;
    const version = asString(a.sourceVersion);
    const sourceKind = asString(a.sourceKind);
    const source = asString(a.source);
    const fileCount = typeof a.fileCount === 'number' && Number.isFinite(a.fileCount) ? a.fileCount : undefined;
    const totalBytes = typeof a.totalBytes === 'number' && Number.isFinite(a.totalBytes) ? a.totalBytes : undefined;
    const scriptFiles = Array.isArray(a.scriptFiles)
      ? a.scriptFiles.filter((f): f is string => typeof f === 'string')
      : [];
    const scriptCount =
      typeof a.scriptCount === 'number' && Number.isFinite(a.scriptCount)
        ? Math.max(a.scriptCount, scriptFiles.length)
        : scriptFiles.length;
    const depHints = Array.isArray(a.dependencyHints)
      ? a.dependencyHints.filter((d): d is string => typeof d === 'string')
      : [];
    const rows: Array<{ label: LocalizedText; value: string; mono?: boolean }> = [];
    if (skillName) {
      rows.push({
        label: loc('attention.ui.kvTarget', 'Target'),
        value: version ? `${skillName} · v${version}` : skillName,
      });
    }
    if (source || sourceKind) {
      rows.push({
        label: loc('attention.ui.kvSkillSource', 'Source'),
        value: [sourceKind, source].filter(Boolean).join(' · '),
        mono: true,
      });
    }
    if (fileCount !== undefined) {
      const sizeStr =
        totalBytes !== undefined
          ? totalBytes >= 1024 * 1024
            ? `${(totalBytes / (1024 * 1024)).toFixed(1)} MB`
            : `${(totalBytes / 1024).toFixed(1)} KB`
          : undefined;
      rows.push({
        label: loc('attention.ui.kvSkillPackage', 'Package'),
        value: sizeStr ? `${fileCount} files · ${sizeStr}` : `${fileCount} files`,
      });
    }
    if (scriptCount > 0) {
      const shown = scriptFiles.slice(0, 2);
      const overflow = scriptCount > shown.length ? ` (+${scriptCount - shown.length})` : '';
      rows.push({
        label: loc('attention.ui.kvSkillScripts', 'Scripts'),
        value: shown.length > 0 ? `${shown.join(', ')}${overflow}` : `${scriptCount}`,
        mono: true,
      });
    }
    if (depHints.length > 0) {
      rows.push({
        label: loc('attention.ui.kvSkillDependencies', 'Requires'),
        value: depHints.join(', '),
      });
    }
    preview = { kind: 'key_value', rows };
    notificationBodyFallback = skillName ?? targetLabel ?? intentTitle.fallback;
  } else if (
    rawType === 'bot_collab' ||
    toolName === 'invoke_bot' ||
    toolName === 'delegate_to_bot' ||
    toolName === 'invoke_flow' ||
    toolName === 'start_bot_task' ||
    toolName === 'cancel_bot_task' ||
    toolName === 'manage_group_chat'
  ) {
    category = 'object_collab';
    icon = 'bot';
    intentTitle =
      toolName === 'invoke_flow'
        ? loc('attention.intent.runFlow', 'Run another Flow')
        : toolName === 'start_bot_task' || toolName === 'delegate_to_bot'
          ? loc('attention.intent.delegateBot', 'Delegate task to BOT')
          : toolName === 'cancel_bot_task'
            ? loc('attention.intent.cancelBotTask', 'Cancel background BOT task')
            : toolName === 'manage_group_chat'
              ? loc('attention.intent.manageGroupChat', 'Update BOT group chat')
              : loc('attention.intent.callBot', 'Call another BOT');
    const rows: Array<{ label: LocalizedText; value: string; mono?: boolean }> = [];
    if (targetLabel) rows.push({ label: loc('attention.ui.kvTarget', 'Target'), value: targetLabel });
    for (const h of extractHighlights(args, 3)) {
      rows.push({ label: literalText(h.label), value: h.value, mono: h.mono });
    }
    preview = { kind: 'key_value', rows };
    notificationBodyFallback = targetLabel ?? intentTitle.fallback;
  } else if (
    rawType === 'bot_lifecycle' ||
    rawType === 'flow_lifecycle' ||
    toolName.startsWith('schedule_') ||
    toolName === 'create_flow' ||
    toolName === 'delete_flow' ||
    toolName === 'forget_memory'
  ) {
    category = 'lifecycle';
    icon = 'sliders';
    const intentMap: Record<string, LocalizedText> = {
      create_bot: loc('attention.intent.createBot', 'Create a new BOT'),
      update_bot: loc('attention.intent.updateBot', 'Update BOT configuration'),
      archive_bot: loc('attention.intent.archiveBot', 'Archive BOT'),
      manage_bot_group: loc('attention.intent.manageBotGroup', 'Manage BOT groups'),
      create_flow: loc('attention.intent.createFlow', 'Create a new Flow'),
      update_flow: loc('attention.intent.updateFlow', 'Update Flow definition'),
      delete_flow: loc('attention.intent.deleteFlow', 'Delete Flow permanently'),
      schedule_create: loc('attention.intent.createSchedule', 'Create scheduled task'),
      schedule_update: loc('attention.intent.updateSchedule', 'Update scheduled task'),
      schedule_set_enabled: loc('attention.intent.toggleSchedule', 'Change schedule state'),
      schedule_delete: loc('attention.intent.deleteSchedule', 'Delete scheduled task'),
      schedule_run_now: loc('attention.intent.runScheduleNow', 'Trigger scheduled task now'),
      forget_memory: loc('attention.intent.forgetMemory', 'Remove saved BOT memory'),
    };
    intentTitle = intentMap[toolName] ?? intentTitle;
    const rows: Array<{ label: LocalizedText; value: string; mono?: boolean }> = [];
    if (targetLabel) rows.push({ label: loc('attention.ui.kvTarget', 'Target'), value: targetLabel });
    for (const h of extractHighlights(args, 3)) {
      rows.push({ label: literalText(h.label), value: h.value, mono: h.mono });
    }
    preview = { kind: 'key_value', rows };
    notificationBodyFallback = targetLabel ?? intentTitle.fallback;
  } else {
    // Generic approval or native runtime input fallback
    const note =
      asString(details.question) ?? asString(details.prompt) ?? asString(details.message) ?? asString(details.summary);
    const rows: Array<{ label: LocalizedText; value: string; mono?: boolean }> = [];
    if (targetLabel) rows.push({ label: loc('attention.ui.kvTarget', 'Target'), value: targetLabel });
    for (const h of extractHighlights(args, 3)) {
      rows.push({ label: literalText(h.label), value: h.value, mono: h.mono });
    }
    preview = { kind: 'key_value', rows, note };
    notificationBodyFallback = note ?? targetLabel ?? toolName;
  }

  // ---------------------------------------------------------------------------
  // Honest session & permanent scope descriptors (never offered on high risk)
  // ---------------------------------------------------------------------------
  const isHighRisk = kind === 'approval' && (riskLevel === 'high' || isDestructive);
  const scopeKey = context?.sessionScopeKey ?? asString(details.sessionScopeKey);
  const scopeLabelRaw = asString(details.sessionScopeLabel);
  const localizedScope = buildScopeDescriptor(
    scopeKey,
    scopeLabelRaw,
    details,
    category === 'mcp' && preview.kind === 'mcp' ? preview.serverName : undefined,
    category === 'mcp' && preview.kind === 'mcp' ? preview.actionName : undefined,
  );

  const sessionScope =
    kind === 'approval' &&
    rawType !== 'browser_handoff' &&
    !isHighRisk &&
    details.sessionApprovalEligible === true &&
    localizedScope
      ? {
          scopeKey: scopeKey ?? toolName,
          label: localizedScope,
          detail: loc('attention.scope.sessionDetail', 'Applies to this conversation only and resets on restart.'),
        }
      : undefined;

  const executorKind: 'bot' | 'flow' = executor?.kind === 'flow' ? 'flow' : 'bot';
  const executorDisplayName = actorLabel ?? (executorKind === 'flow' ? 'Flow' : 'BOT');
  const permanentRule =
    kind === 'approval' &&
    rawType !== 'browser_handoff' &&
    rawType !== 'model_handoff' &&
    !isHighRisk &&
    details.ruleApprovalEligible === true &&
    localizedScope
      ? {
          scopeKey: scopeKey ?? toolName,
          executorKind,
          executorName: executorDisplayName,
          label: localizedScope,
          detail: loc(
            'attention.scope.permanentDetail',
            'Saved for {executor}. Revoke anytime in Settings → Permissions.',
            { executor: executorDisplayName },
          ),
        }
      : undefined;

  const notificationTitle =
    kind === 'input'
      ? actorLabel
        ? loc('attention.push.inputTitle', '{actor} needs your input', { actor: actorLabel })
        : loc('attention.push.inputTitleNoActor', 'Input needed')
      : actorLabel
        ? loc('attention.push.approvalTitle', '{actor} requests approval: {intent}', {
            actor: actorLabel,
            intent: intentTitle.fallback,
          })
        : loc('attention.push.approvalTitleNoActor', 'Approval needed: {intent}', {
            intent: intentTitle.fallback,
          });

  const presentation: AttentionPresentation = {
    schemaVersion: 1,
    category,
    icon,
    intentTitle,
    ...(targetLabel ? { targetLabel } : {}),
    ...(actorLabel ? { actorLabel } : {}),
    risk: {
      level: riskLevel,
      ...(isDestructive ? { destructive: true } : {}),
      reasons,
    },
    preview,
    technical,
    capabilities: {
      ...(allowOnceLabel ? { allowOnceLabel } : {}),
      ...(denyLabel ? { denyLabel } : {}),
      ...(sessionScope ? { sessionScope } : {}),
      ...(permanentRule ? { permanentRule } : {}),
      requireStrongConfirm: isHighRisk,
    },
    notification: {
      title: notificationTitle,
      body: literalText(notificationBodyFallback || intentTitle.fallback),
      canQuickApprove: kind === 'approval' && !isHighRisk && !technical.truncated,
    },
  };

  return { presentation, fullRawArguments };
}
