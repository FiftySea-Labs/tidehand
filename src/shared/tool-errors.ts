import { HostError, type Data } from './host';

/**
 * Unforgeable in-process stamp for tool errors thrown strictly AFTER `receipt.markIntent()`
 * has committed execution intent. Checked by `isProvenPreExecutionToolError()` so post-intent
 * failures (e.g. post-redirect `WEB_URL_BLOCKED` or mid-script browser `INVALID_TOOL_ARGUMENTS`)
 * can never be misclassified as side-effect-free.
 */
const postIntentToolErrors = new WeakSet<object>();

export function markPostIntentToolError(error: unknown): void {
  if (error && typeof error === 'object') {
    postIntentToolErrors.add(error);
  }
}

export function isPostIntentToolError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && postIntentToolErrors.has(error));
}

export type ToolErrorIssue = {
  path: string;
  message: string;
};

export type SuggestedCapabilityLink =
  | { scope: 'settings'; page: string; target?: string }
  | { scope: 'executor_inspector'; section: string };

export type ToolErrorPayload = {
  error: string;
  message: string;
  field?: string;
  stepId?: string;
  toolName?: string;
  fieldId?: string;
  reason?: string;
  hint?: string;
  expected?: string;
  received?: string;
  receivedKeys?: string[];
  issues?: ToolErrorIssue[];
  allowedValues?: string[];
  maxBytes?: number;
  expectedRevision?: number;
  actualRevision?: number;
  selector?: string;
  hostname?: string;
  currentState?: Record<string, string | boolean | number>;
  requiredState?: string | Record<string, string | boolean | number>;
  next?: string;
  suggestedLink?: SuggestedCapabilityLink;
};

const MAX_SERIALIZED_ERROR_CHARS = 1200;
const MAX_STEP_DETAIL_CHARS = 240;

// Patterns that could carry secrets, credentials, or auth headers if ever embedded in error text.
const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /\b(?:sk|pk|rk|ak|ghp|gho|ghu|ghs|ghr|xoxb|xoxp|xoxa|xoxr|AIza)[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:api[_-]?key|token|secret|password|passwd|authorization|cookie|credential)\s*[:=]\s*[^\s,;}"']+/gi,
];

function sanitizeText(raw: unknown, maxLength: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let cleaned = raw.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim();
  if (!cleaned) return undefined;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    cleaned = cleaned.replace(pattern, '[REDACTED]');
  }
  if (cleaned.length > maxLength) {
    cleaned = `${cleaned.slice(0, Math.max(1, maxLength - 1))}…`;
  }
  return cleaned;
}

function sanitizeAllowedValues(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const values = raw
    .map((item) => sanitizeText(item, 48))
    .filter((item): item is string => Boolean(item))
    .slice(0, 16);
  return values.length > 0 ? values : undefined;
}

function sanitizeReceivedKeys(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const keys = raw
    .map((item) => sanitizeText(item, 48))
    .filter((item): item is string => Boolean(item))
    .slice(0, 16);
  return keys.length > 0 ? keys : undefined;
}

function sanitizeIssues(raw: unknown): ToolErrorIssue[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list: ToolErrorIssue[] = [];
  for (const item of raw.slice(0, 6)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const row = item as Data;
    const path = sanitizeText(row.path, 80) ?? 'arguments';
    const message = sanitizeText(row.message, 160);
    if (message) list.push({ path, message });
  }
  return list.length > 0 ? list : undefined;
}

const SAFE_STATE_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;
const SECRET_STATE_KEY_RE = /token|password|secret|key|auth|cookie|credential/i;

function sanitizeCurrentState(raw: unknown): Record<string, string | boolean | number> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string | boolean | number> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= 8) break;
    if (!SAFE_STATE_KEY_RE.test(k) || SECRET_STATE_KEY_RE.test(k)) continue;
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
      out[k] = v;
      count++;
    } else if (typeof v === 'string') {
      const cleaned = sanitizeText(v, 80);
      if (cleaned !== undefined) {
        out[k] = cleaned;
        count++;
      }
    }
  }
  return count > 0 ? out : undefined;
}

function sanitizeSuggestedLink(raw: unknown): SuggestedCapabilityLink | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.scope === 'settings') {
    const page = sanitizeText(obj.page, 48);
    if (!page) return undefined;
    const target = sanitizeText(obj.target, 96);
    return { scope: 'settings', page, ...(target ? { target } : {}) };
  }
  if (obj.scope === 'executor_inspector') {
    const section = sanitizeText(obj.section, 48);
    if (!section) return undefined;
    return { scope: 'executor_inspector', section };
  }
  return undefined;
}

function buildErrorMessage(payload: Omit<ToolErrorPayload, 'message'>): string {
  const {
    error: code,
    field,
    stepId,
    toolName,
    fieldId,
    reason,
    hint,
    expected,
    received,
    allowedValues,
    maxBytes,
    selector,
    hostname,
  } = payload;
  const suffix = hint ? ` ${hint}` : '';
  const allowedNote = allowedValues?.length ? ` Allowed values: ${allowedValues.join(', ')}.` : '';
  const typeNote = expected && received ? ` (expected ${expected}, received ${received})` : '';

  switch (code) {
    case 'INVALID_FIELD': {
      const target = field ? ` "${field}"` : '';
      const detail = reason ? `: ${reason}` : typeNote ? `${typeNote}.` : '.';
      return `Invalid field${target}${detail}${allowedNote}${suffix}`.trim();
    }
    case 'FLOW_INPUT_REQUIRED':
      return `Missing required Flow input field${field ? ` "${field}"` : ''}.${suffix}`.trim();
    case 'INVALID_FLOW_INPUT': {
      const target = field ? ` for field "${field}"` : '';
      const detail = reason ? `: ${reason}` : '.';
      return `Invalid Flow input${target}${detail}${allowedNote}${suffix}`.trim();
    }
    case 'DUPLICATE_FLOW_INPUT':
      return `Duplicate Flow input field name${field ? ` "${field}"` : ''}.${suffix}`.trim();
    case 'DUPLICATE_FLOW_STEP':
      return `Duplicate Flow step id${stepId ? ` "${stepId}"` : ''}.${suffix}`.trim();
    case 'INVALID_FLOW_STEP':
      return `Invalid Flow step${stepId ? ` "${stepId}"` : ''}${reason ? `: ${reason}` : '.'}${suffix}`.trim();
    case 'INVALID_DIRECTORY':
      return `Directory${field ? ` for "${field}"` : ''} does not exist or is not an accessible local directory.${suffix}`.trim();
    case 'INVALID_MODEL_SELECTION':
      return `Invalid model selection${reason ? `: ${reason}` : '.'}${allowedNote}${suffix}`.trim();
    case 'INVALID_TOOL_ARGUMENTS': {
      const target = field ? ` at "${field}"` : '';
      const detail = reason ? `: ${reason}` : '.';
      return `Invalid tool arguments${toolName ? ` for "${toolName}"` : ''}${target}${detail}${allowedNote}${suffix}`.trim();
    }
    case 'MCP_INVALID_TOOL_INPUT': {
      const target = field ? ` at "${field}"` : '';
      const detail = reason ? `: ${reason}` : '.';
      return `Tool arguments did not match schema${target}${detail}${suffix}`.trim();
    }
    case 'INVALID_FREQUENCY':
      return 'Invalid schedule frequency. Expected one of: once, hourly, daily, weekdays, weekly, monthly, interval, cron.';
    case 'INVALID_TIME':
      return 'Invalid schedule time. Expected 24-hour HH:mm format (or integer minute 0-59 for hourly).';
    case 'INVALID_DATE':
      return 'Invalid schedule date. Expected a valid local YYYY-MM-DD calendar date.';
    case 'INVALID_WEEKDAY':
      return 'Invalid schedule weekday. Expected integer 0 (Sunday) through 6 (Saturday).';
    case 'INVALID_DAY_OF_MONTH':
      return 'Invalid schedule dayOfMonth. Expected integer 1 through 31.';
    case 'INVALID_INTERVAL':
      return 'Invalid schedule intervalMinutes. Expected integer between 5 and 43200 minutes.';
    case 'INVALID_CRON':
      return 'Invalid schedule cronExpr. Expected standard 5-field cron expression (minute hour day-of-month month day-of-week).';
    case 'INVALID_TIME_ZONE':
      return 'Invalid schedule timeZone. Expected a valid IANA timezone identifier such as "Asia/Shanghai" or "UTC".';
    case 'SCHEDULE_DATE_PASSED':
      return 'One-time schedule date and time has already passed; choose a future local date and time.';
    case 'SCHEDULE_NOT_FOUND':
      return 'The specified schedule rule was not found.';
    case 'SCHEDULE_TARGET_UNAVAILABLE':
      return 'The target BOT or Flow for this schedule is unavailable or archived.';
    case 'SCHEDULE_SESSION_UNAVAILABLE':
      return 'The target conversation session for this schedule is unavailable or archived.';
    case 'INVALID_SCHEDULE_TARGET':
      return 'Invalid schedule target: BOT schedules must target the owning BOT, and Flow schedules must target an active Flow.';
    case 'MISSING_SCHEDULE_INSTRUCTION':
      return 'BOT-mode schedules require a non-empty self-contained instruction.';
    case 'INVALID_TOOL_INPUT':
      return `Tool input is invalid or exceeds the allowed payload size${maxBytes ? ` (${maxBytes} bytes)` : ''}.${suffix}`.trim();
    case 'TOOL_APPROVAL_DENIED':
      return 'The user declined approval for this tool call.';
    case 'TOOL_PERMISSION_REQUIRED':
      return reason
        ? `This tool or resource is not authorized for the current executor: ${reason}${suffix}`.trim()
        : `This tool or resource is not authorized for the current executor.${suffix}`.trim();
    case 'SHELL_DISABLED':
      return reason
        ? `Shell command execution is disabled for this executor: ${reason}${suffix}`.trim()
        : `Shell command execution is disabled for this executor.${suffix}`.trim();
    case 'TOOL_NOT_AVAILABLE':
      return `This tool${toolName ? ` "${toolName}"` : ''} is not available in the current run context.${suffix}`.trim();
    case 'TOOL_GRANT_CHANGED':
      return 'Authorization for this tool changed during execution. Do not retry this tool in the current turn; continue with other still-permitted tools or report the gap to the user.';
    case 'MCP_TOOL_ERROR':
      return `MCP tool${toolName ? ` "${toolName}"` : ''} returned an error${reason ? `: ${reason}` : '.'}${suffix}`.trim();
    case 'MCP_RATE_LIMITED':
      return `MCP server rate-limited this request${toolName ? ` ("${toolName}")` : ''}${reason ? `: ${reason}` : '; retry after a brief pause.'}`;
    case 'MCP_DIRECTORY_CHANGED':
      return `MCP tool${toolName ? ` "${toolName}"` : ''} schema changed${reason ? ` (${reason})` : ''} and requires re-testing in Settings before use.`;
    case 'TOOL_TARGET_CHANGED':
      return 'Target object or parameters changed during approval.';
    case 'TOOL_REQUEST_CONFLICT':
      return 'A different argument payload was submitted for the same tool call ID.';
    case 'WORKSPACE_NOT_BOUND':
      return `No workspace directory is bound to this executor.${suffix}`.trim();
    case 'RESOURCE_OUT_OF_SCOPE':
      return 'Requested path is outside the authorized workspace or folder scope.';
    case 'RESOURCE_UNREADABLE':
      return 'Requested file does not exist or cannot be read.';
    case 'FS_PERMISSION_TIMEOUT':
      return `Access to this system-protected folder timed out waiting for OS permission${reason ? ` (${reason})` : ''}.${suffix || ' Do not keep probing this folder; work inside the workspace or ask the user.'}`.trim();
    case 'SKILL_ARCHIVE_INVALID':
      return `Invalid skill package${reason ? `: ${reason}` : '.'}${suffix}`.trim();
    case 'SYSTEM_SKILL_READ_ONLY':
      return 'Built-in TideHand System Skills are read-only and cannot be modified or removed.';
    case 'SENSITIVE_PATH_BLOCKED':
      return 'Access to protected or sensitive workspace paths (such as .git or credential files) is blocked.';
    case 'EDIT_TARGET_NOT_FOUND':
      return 'The exact oldText snippet was not found in the target file.';
    case 'FILE_TOO_LARGE':
      return `File content exceeds the maximum allowed size${maxBytes ? ` (${maxBytes} bytes)` : ''}.`;
    case 'ARTIFACT_TOO_LARGE':
      return `HTML preview exceeds the maximum allowed size${maxBytes ? ` (${maxBytes} bytes)` : ''}.`;
    case 'CARD_SECRET_FIELD_FORBIDDEN':
      return `Interactive cards must not collect passwords, tokens, or secrets${fieldId ? ` (field "${fieldId}")` : ''}.`;
    case 'FLOW_STEP_NOT_ALLOWED':
      return `Flow step${stepId ? ` "${stepId}"` : ''} is not declared or does not match the requested target.`;
    case 'FLOW_STEP_ALREADY_STARTED':
      return `Flow step${stepId ? ` "${stepId}"` : ''} has already been executed in this run.`;
    case 'FLOW_REQUIRED_TOOL_UNAVAILABLE':
      return reason
        ? `Flow step${stepId ? ` "${stepId}"` : ''} cannot run: ${reason}`
        : `Required tool${toolName ? ` "${toolName}"` : ''} for step${stepId ? ` "${stepId}"` : ''} is currently unavailable.`;
    case 'OBJECT_CALL_CYCLE':
      return 'Cross-object call rejected because it would create an execution cycle.';
    case 'OBJECT_CALL_DEPTH':
      return 'Cross-object call rejected because it exceeds the maximum call depth.';
    case 'FLOW_NOT_FOUND':
      return 'The specified Flow was not found.';
    case 'FLOW_ARCHIVED':
      return 'The specified Flow is archived and cannot be invoked.';
    case 'BOT_NOT_FOUND':
      return 'The specified BOT was not found.';
    case 'BOT_ARCHIVED':
      return 'The specified BOT is archived and cannot be invoked.';
    case 'BROWSER_DISABLED':
      return `Controlled Browser is disabled in Settings.${suffix}`.trim();
    case 'BROWSER_DOMAIN_BLOCKED':
      return `Navigation blocked: domain${hostname ? ` "${hostname}"` : ''} is not in the browser allowlist.`;
    case 'BROWSER_ELEMENT_NOT_FOUND':
      return `No matching element was found${selector ? ` for selector "${selector}"` : ''}.`;
    case 'BROWSER_URL_INVALID':
    case 'BROWSER_URL_BLOCKED':
      return 'Browser navigation requires a valid http:// or https:// URL.';
    case 'COMPUTER_DISABLED':
      return `Computer Use is disabled in Settings.${suffix}`.trim();
    case 'CUA_OS_PERMISSION_MISSING':
      return reason
        ? `Computer Use requires macOS permissions: ${reason}${suffix}`.trim()
        : `Computer Use requires macOS Accessibility and Screen Recording permissions.${suffix}`.trim();
    case 'DESKTOP_INPUT_SHELL_BLOCKED':
      return reason
        ? `Desktop GUI input via shell is blocked while Computer Use is disabled: ${reason}${suffix}`.trim()
        : `Desktop GUI input via shell is blocked while Computer Use is disabled.${suffix}`.trim();
    case 'SKILL_VERSION_CONFLICT': {
      const revNote =
        typeof payload.expectedRevision === 'number' && typeof payload.actualRevision === 'number'
          ? ` (expected revision ${payload.expectedRevision}, current revision ${payload.actualRevision})`
          : typeof payload.actualRevision === 'number'
            ? ` (current revision ${payload.actualRevision})`
            : '';
      return `Skill version conflict${revNote}.${suffix}`.trim();
    }
    default: {
      const detail = reason ? `: ${reason}` : '.';
      return `Tool call failed (${code})${detail}${suffix}`.trim();
    }
  }
}

/**
 * Formats a tool validation or execution failure into a sanitized, structured
 * payload safe to return to any model runtime without leaking secrets, raw
 * non-HostError messages, or unauthorized host filesystem paths.
 */
export function formatToolErrorPayload(error: unknown, fallbackCode = 'MODEL_TOOL_DENIED'): ToolErrorPayload {
  const hostError = error instanceof HostError ? error : undefined;
  const code = sanitizeText(hostError?.code, 80) ?? fallbackCode;
  const details: Data | undefined = hostError?.details;

  const field = sanitizeText(details?.field, 120);
  const stepId = sanitizeText(details?.stepId, 120);
  const toolName = sanitizeText(details?.toolName, 120);
  const fieldId = sanitizeText(details?.fieldId, 120);
  const reason = sanitizeText(details?.reason ?? details?.message, 280);
  const hint = sanitizeText(details?.hint, 320);
  const expected = sanitizeText(details?.expected, 64);
  const received = sanitizeText(details?.received, 64);
  const allowedValues = sanitizeAllowedValues(details?.allowedValues);
  const receivedKeys = sanitizeReceivedKeys(details?.receivedKeys);
  const issues = sanitizeIssues(details?.issues);
  const maxBytes =
    typeof details?.maxBytes === 'number' && Number.isFinite(details.maxBytes) && details.maxBytes > 0
      ? Math.round(details.maxBytes)
      : undefined;
  const expectedRevision =
    typeof details?.expectedRevision === 'number' &&
    Number.isFinite(details.expectedRevision) &&
    details.expectedRevision >= 0
      ? Math.trunc(details.expectedRevision)
      : undefined;
  const actualRevision =
    typeof details?.actualRevision === 'number' &&
    Number.isFinite(details.actualRevision) &&
    details.actualRevision >= 0
      ? Math.trunc(details.actualRevision)
      : undefined;
  const selector = code === 'BROWSER_ELEMENT_NOT_FOUND' ? sanitizeText(details?.selector, 120) : undefined;
  const hostname = code === 'BROWSER_DOMAIN_BLOCKED' ? sanitizeText(details?.hostname, 200) : undefined;
  const currentState = sanitizeCurrentState(details?.currentState);
  const requiredState =
    typeof details?.requiredState === 'string'
      ? sanitizeText(details.requiredState, 160)
      : sanitizeCurrentState(details?.requiredState);
  const next = sanitizeText(details?.next, 320);
  const suggestedLink = sanitizeSuggestedLink(details?.suggestedLink);

  const base: Omit<ToolErrorPayload, 'message'> = {
    error: code,
    ...(field ? { field } : {}),
    ...(stepId ? { stepId } : {}),
    ...(toolName ? { toolName } : {}),
    ...(fieldId ? { fieldId } : {}),
    ...(reason ? { reason } : {}),
    ...(hint ? { hint } : {}),
    ...(expected ? { expected } : {}),
    ...(received ? { received } : {}),
    ...(receivedKeys ? { receivedKeys } : {}),
    ...(issues ? { issues } : {}),
    ...(allowedValues ? { allowedValues } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    ...(actualRevision !== undefined ? { actualRevision } : {}),
    ...(selector ? { selector } : {}),
    ...(hostname ? { hostname } : {}),
    ...(currentState ? { currentState } : {}),
    ...(requiredState ? { requiredState } : {}),
    ...(next ? { next } : {}),
    ...(suggestedLink ? { suggestedLink } : {}),
  };

  const message = sanitizeText(buildErrorMessage(base), 460) ?? code;
  return { ...base, message };
}

/**
 * Serializes a sanitized tool error payload into a bounded JSON string
 * (<= 1200 characters, always valid JSON) suitable for Codex/MCP text responses.
 */
export function formatToolErrorText(error: unknown, fallbackCode = 'MODEL_TOOL_DENIED'): string {
  const payload = formatToolErrorPayload(error, fallbackCode);
  const full = JSON.stringify(payload);
  if (full.length <= MAX_SERIALIZED_ERROR_CHARS) return full;

  // Build compact message without duplicating `hint` when `hint` is carried separately.
  const conciseMessage =
    payload.hint && payload.message.endsWith(payload.hint)
      ? payload.message.slice(0, Math.max(0, payload.message.length - payload.hint.length)).trim()
      : payload.message;

  const compactBase: ToolErrorPayload = {
    error: payload.error,
    ...(payload.field ? { field: payload.field } : {}),
    ...(payload.stepId ? { stepId: payload.stepId } : {}),
    ...(payload.reason ? { reason: payload.reason.slice(0, 160) } : {}),
    ...(payload.hint ? { hint: payload.hint.slice(0, 260) } : {}),
    ...(payload.expectedRevision !== undefined ? { expectedRevision: payload.expectedRevision } : {}),
    ...(payload.actualRevision !== undefined ? { actualRevision: payload.actualRevision } : {}),
    ...(payload.currentState ? { currentState: payload.currentState } : {}),
    ...(payload.requiredState ? { requiredState: payload.requiredState } : {}),
    ...(payload.next ? { next: payload.next } : {}),
    ...(payload.suggestedLink ? { suggestedLink: payload.suggestedLink } : {}),
    message: (conciseMessage || payload.error).slice(0, 200),
  };

  let bestJson = JSON.stringify(compactBase);
  if (bestJson.length <= MAX_SERIALIZED_ERROR_CHARS) {
    if (payload.issues?.length) {
      const fitted: ToolErrorIssue[] = [];
      for (const issue of payload.issues.slice(0, 6)) {
        const nextIssues = [...fitted, { path: issue.path.slice(0, 64), message: issue.message.slice(0, 80) }];
        const candidateJson = JSON.stringify({ ...compactBase, issues: nextIssues });
        if (candidateJson.length > MAX_SERIALIZED_ERROR_CHARS) break;
        fitted.push(nextIssues[nextIssues.length - 1]!);
        bestJson = candidateJson;
      }
    }
    return bestJson;
  }

  // Secondary minimal fallback preserving core field/reason/hint diagnostics before dropping to bare code.
  const minimal: ToolErrorPayload = {
    error: payload.error,
    ...(payload.field ? { field: payload.field.slice(0, 80) } : {}),
    ...(payload.reason ? { reason: payload.reason.slice(0, 140) } : {}),
    ...(payload.hint ? { hint: payload.hint.slice(0, 240) } : {}),
    message: (conciseMessage || payload.error).slice(0, 160),
  };
  const minimalJson = JSON.stringify(minimal);
  if (minimalJson.length <= MAX_SERIALIZED_ERROR_CHARS) return minimalJson;
  return JSON.stringify({ error: payload.error, message: payload.error });
}

/**
 * Builds a concise, sanitized single-line diagnostic string for RunStep UI
 * display when safe structured detail exists beyond the bare error code.
 */
export function formatToolStepErrorDetail(error: HostError): string | undefined {
  const payload = formatToolErrorPayload(error, error.code);
  const parts: string[] = [];
  if (payload.field) parts.push(payload.field);
  else if (payload.stepId) parts.push(`step=${payload.stepId}`);
  else if (payload.fieldId) parts.push(payload.fieldId);
  else if (payload.hostname) parts.push(payload.hostname);
  else if (payload.selector) parts.push(payload.selector);

  if (payload.reason) {
    parts.push(payload.reason);
  } else if (payload.expected && payload.received) {
    parts.push(`expected ${payload.expected}, received ${payload.received}`);
  } else if (payload.allowedValues?.length) {
    parts.push(`allowed: ${payload.allowedValues.join(', ')}`);
  } else if (payload.maxBytes !== undefined) {
    parts.push(`max ${payload.maxBytes} bytes`);
  }

  if (parts.length === 0) return undefined;
  const joined = parts.length >= 2 ? `${parts[0]}: ${parts.slice(1).join(' · ')}` : parts[0]!;
  return sanitizeText(joined, MAX_STEP_DETAIL_CHARS);
}
