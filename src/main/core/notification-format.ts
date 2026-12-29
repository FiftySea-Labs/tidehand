import { resolveLocale, type SupportedLocale } from '@tidehand/i18n';
import { translateForMain } from '@tidehand/i18n/main';
import { stripMarkdownPreview } from '@tidehand/remote-protocol';

export interface FormattedNotification {
  title: string;
  subtitle?: string;
  body: string;
}

export interface FormatRunNotificationInput {
  locale?: string;
  entityKind: 'bot' | 'flow' | 'group';
  entityName?: string;
  senderBotName?: string;
  scheduleName?: string;
  proactiveLabel?: string;
  briefingTitle?: string;
  briefingCount?: number;
  status: 'succeeded' | 'failed' | 'partial';
  rawSummary?: string;
  rawError?: string;
  autoPaused?: {
    consecutiveBlocks: number;
    reason: string;
  };
  maxBodyChars?: number;
}

export interface FormatAttentionNotificationInput {
  locale?: string;
  kind: 'approval' | 'input';
  actorName?: string;
  requesterName?: string;
  intentText?: string;
  summaryText?: string;
  isLocationRequest?: boolean;
  maxBodyChars?: number;
}

const DEFAULT_BODY_MAX_CHARS = 180;
const DEFAULT_TITLE_MAX_CHARS = 80;
const DEFAULT_SUBTITLE_MAX_CHARS = 80;

export function truncateCodePoints(input: string, maxChars: number): string {
  const chars = Array.from(input);
  if (chars.length <= maxChars) return input;
  return `${chars
    .slice(0, Math.max(1, maxChars - 1))
    .join('')
    .trimEnd()}…`;
}

const PAUSE_REASON_KEY_MAP: Readonly<Record<string, string>> = {
  UNATTENDED_APPROVAL_REQUIRED: 'main.notifications.pauseReason.unattendedApproval',
  UNATTENDED_BLOCKED: 'main.notifications.pauseReason.unattendedBlocked',
  MCP_AUTH_REQUIRED: 'main.notifications.pauseReason.mcpAuth',
  BROWSER_AUTH_REQUIRED: 'main.notifications.pauseReason.browserAuth',
  MODEL_AUTH_REQUIRED: 'main.notifications.pauseReason.modelAuth',
  MODEL_AUTH_FAILED: 'main.notifications.pauseReason.modelAuth',
  AUTOMATION_CONSENT_REQUIRED: 'main.notifications.pauseReason.automationConsent',
};

const MAC_PERMISSION_KEY_MAP: Readonly<Record<string, string>> = {
  accessibility: 'main.notifications.macPerm.accessibility',
  screenrecording: 'main.notifications.macPerm.screenRecording',
  screen_recording: 'main.notifications.macPerm.screenRecording',
  fulldiskaccess: 'main.notifications.macPerm.fullDiskAccess',
  full_disk_access: 'main.notifications.macPerm.fullDiskAccess',
  calendar: 'main.notifications.macPerm.calendar',
  reminders: 'main.notifications.macPerm.reminders',
  contacts: 'main.notifications.macPerm.contacts',
  automation: 'main.notifications.macPerm.automation',
  automationnotes: 'main.notifications.macPerm.automationNotes',
  automationmail: 'main.notifications.macPerm.automationMail',
  automationmessages: 'main.notifications.macPerm.automationMessages',
  automationsafari: 'main.notifications.macPerm.automationSafari',
  folderdesktop: 'main.notifications.macPerm.folderDesktop',
  folderdocuments: 'main.notifications.macPerm.folderDocuments',
  folderdownloads: 'main.notifications.macPerm.folderDownloads',
  microphone: 'main.notifications.macPerm.microphone',
  camera: 'main.notifications.macPerm.camera',
  photos: 'main.notifications.macPerm.photos',
};

function localizeAutoPauseReason(
  t: (key: string, params?: Record<string, string | number>) => string,
  rawReason: string,
): string {
  const trimmed = rawReason.trim();
  const match = /^([A-Z0-9_]+)(?:\s*\(([^)]+)\))?$/.exec(trimmed);
  if (match) {
    const key = PAUSE_REASON_KEY_MAP[match[1]!];
    if (key) {
      const label = t(key);
      const detail = match[2]?.trim();
      return detail ? `${label}: ${detail}` : label;
    }
  }
  return stripMarkdownForNotification(trimmed, 100) || trimmed;
}

function localizeMacPermissionTarget(
  t: (key: string, params?: Record<string, string | number>) => string,
  rawTarget: string,
): string {
  const trimmed = rawTarget.trim();
  const key = MAC_PERMISSION_KEY_MAP[trimmed.toLowerCase()];
  if (key) return t(key);
  return normalizeOptionalLabel(trimmed, DEFAULT_SUBTITLE_MAX_CHARS) || 'macOS';
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Converts Markdown-formatted assistant output into clean, natural single-paragraph
 * plain text suitable for OS notification banners (iOS, Android, macOS/Desktop).
 */
export function stripMarkdownForNotification(raw: string | null | undefined, maxLen = DEFAULT_BODY_MAX_CHARS): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  if (raw.startsWith('[A2UI Action] ')) {
    return stripMarkdownPreview(raw, maxLen);
  }
  const preCleaned = raw
    // Drop HTML comments and valid HTML tags while preserving comparisons like `price<max && count>0`.
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(
      /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[a-zA-Z_:][\w:.-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/g,
      ' ',
    )
    // Remove GFM table separator rows (e.g., `| --- | :---: |`).
    .replace(/(^|\n)\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*(?=\n|$)/g, ' ')
    // Normalize pipe-delimited table cells into readable spacing.
    .replace(/(^|\n)\s*\|(.+?)\|\s*(?=\n|$)/g, (_m, lead: string, inner: string) => {
      return `${lead}${inner.replace(/\s*\|\s*/g, ' · ')}`;
    })
    // Strip task-list checkbox prefixes (`- [ ] `, `- [x] `).
    .replace(/(^|\n)\s*[-*+]\s+\[[ xX]\]\s+/g, '$1')
    // Strip block math fences (`$$`).
    .replace(/\$\$/g, ' ');

  const stripped = stripMarkdownPreview(preCleaned, Math.max(maxLen, 600));
  if (!stripped) return '';
  return truncateCodePoints(stripped, maxLen);
}

/**
 * Strips redundant leading occurrences of the notification's Title or Subtitle
 * (such as `BotName · ScheduleName:` echoed at the start of a scheduled report)
 * so the first line of the banner immediately displays the actual conclusion.
 * Always falls back to the original cleaned body if stripping leaves nothing.
 */
export function dedupeLeadingNotificationPrefix(
  cleanedBody: string,
  prefixes: ReadonlyArray<string | undefined>,
): string {
  const original = cleanedBody.trim();
  if (!original) return '';

  const uniqueTokens = [
    ...new Set(
      prefixes.map((value) => (typeof value === 'string' ? value.trim() : '')).filter((value) => value.length >= 2),
    ),
  ].sort((a, b) => b.length - a.length);

  if (uniqueTokens.length === 0) return original;

  let current = original;
  // At most 3 passes handle patterns like `BotName · TaskName: body` or `[BotName] TaskName - body`.
  for (let pass = 0; pass < 3; pass += 1) {
    let matched = false;
    for (const token of uniqueTokens) {
      const escaped = escapeRegExp(token);
      const pattern = new RegExp(
        `^(?:[\\[【(（]\\s*${escaped}\\s*[\\]】)）]\\s*(?:[·•:：\\-—–/|]+\\s*)*|${escaped}\\s*(?:[·•:：\\-—–/|]+\\s*)+)`,
        'i',
      );
      const next = current.replace(pattern, '').trim();
      if (next !== current) {
        current = next;
        matched = true;
        break;
      }
    }
    if (!matched) break;
  }

  return current || original;
}

function normalizeOptionalLabel(value: string | undefined, maxChars = DEFAULT_SUBTITLE_MAX_CHARS): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return truncateCodePoints(cleaned, maxChars);
}

function cleanScheduleContext(raw: string | undefined): string | undefined {
  const trimmed = normalizeOptionalLabel(raw);
  if (!trimmed) return undefined;
  // Strip legacy synthetic `Schedule · ` prefix if passed via a session title.
  const stripped = trimmed.replace(/^Schedule\s*·\s*/i, '').trim();
  return stripped || trimmed;
}

/**
 * Formats terminal run notifications (1:1 BOT replies, scheduled runs, briefings,
 * multi-BOT group chats, Flows, failures, and schedule auto-pauses) using TideHand's
 * minimalist three-tier structure: Title (entity), Subtitle (context/status), Body (clean conclusion).
 */
export function formatRunNotification(input: FormatRunNotificationInput): FormattedNotification {
  const locale: SupportedLocale = resolveLocale(input.locale);
  const t = translateForMain(locale);
  const maxBody = input.maxBodyChars ?? DEFAULT_BODY_MAX_CHARS;

  const entityName = normalizeOptionalLabel(input.entityName, DEFAULT_TITLE_MAX_CHARS);
  const title = entityName || t('common.appName');

  const briefingSubtitle = input.briefingTitle?.trim()
    ? normalizeOptionalLabel(input.briefingTitle)
    : typeof input.briefingCount === 'number' && input.briefingCount > 1
      ? t('main.notifications.briefingTitle', { count: input.briefingCount })
      : undefined;
  const scheduleContext = cleanScheduleContext(input.scheduleName);
  const proactiveContext = normalizeOptionalLabel(input.proactiveLabel);
  const senderBotContext = input.entityKind === 'group' ? normalizeOptionalLabel(input.senderBotName) : undefined;

  const baseContext =
    briefingSubtitle ||
    (input.entityKind === 'group'
      ? senderBotContext || scheduleContext || proactiveContext
      : scheduleContext || proactiveContext);

  const rawCleanedSummary = stripMarkdownForNotification(input.rawSummary, Math.max(maxBody, 360));
  const dedupedSummary = rawCleanedSummary
    ? truncateCodePoints(
        dedupeLeadingNotificationPrefix(rawCleanedSummary, [title, baseContext, senderBotContext, scheduleContext]),
        maxBody,
      )
    : '';

  if (input.autoPaused) {
    const subtitle = baseContext
      ? truncateCodePoints(`${baseContext} · ${t('main.notifications.scheduleAutoPaused')}`, DEFAULT_SUBTITLE_MAX_CHARS)
      : t('main.notifications.scheduleAutoPaused');
    const translateAny = (key: string, params?: Record<string, string | number>) =>
      (t as (k: string, p?: Record<string, string | number>) => string)(key, params);
    const reason = localizeAutoPauseReason(translateAny, input.autoPaused.reason);
    const body = truncateCodePoints(
      t('main.notifications.scheduleAutoPausedBody', {
        count: input.autoPaused.consecutiveBlocks,
        reason,
      }),
      maxBody,
    );
    return { title, subtitle, body };
  }

  if (input.status === 'failed') {
    const failedTag = t('main.notifications.runFailed');
    const subtitle = baseContext
      ? truncateCodePoints(`${baseContext} · ${failedTag}`, DEFAULT_SUBTITLE_MAX_CHARS)
      : failedTag;
    const cleanError = stripMarkdownForNotification(input.rawError, 140);
    const body = cleanError
      ? truncateCodePoints(t('main.notifications.errorReason', { error: cleanError }), maxBody)
      : dedupedSummary || t('main.notifications.inspectErrorDetails');
    return { title, subtitle, body };
  }

  if (input.entityKind === 'flow') {
    const subtitle = baseContext || t('main.notifications.flowCompleted');
    const body = dedupedSummary || t('main.notifications.viewResult');
    return { title, subtitle, body };
  }

  // 1:1 BOT or Group Chat completion: minimalist message style without `finished`.
  const fallbackBody =
    typeof input.briefingCount === 'number' && input.briefingCount > 1
      ? t('main.notifications.briefingSummary', { count: input.briefingCount })
      : t('main.notifications.replyReady');
  return {
    title,
    ...(baseContext && baseContext.toLowerCase() !== title.toLowerCase() ? { subtitle: baseContext } : {}),
    body: dedupedSummary || fallbackBody,
  };
}

/**
 * Formats approval and user-input notifications (both Desktop and Mobile Push)
 * with consistent localized copy and clean 3-tier hierarchy.
 */
export function formatAttentionNotification(input: FormatAttentionNotificationInput): FormattedNotification {
  const locale: SupportedLocale = resolveLocale(input.locale);
  const t = translateForMain(locale);
  const maxBody = input.maxBodyChars ?? DEFAULT_BODY_MAX_CHARS;

  const actor = normalizeOptionalLabel(input.actorName, DEFAULT_TITLE_MAX_CHARS);
  const requester = normalizeOptionalLabel(input.requesterName, 36);
  const intent = normalizeOptionalLabel(input.intentText, 56);

  const title =
    input.kind === 'approval' && requester
      ? truncateCodePoints(
          t('main.notifications.delegatedApprovalTitle', {
            requester,
            actor: actor || t('common.appName'),
          }),
          DEFAULT_TITLE_MAX_CHARS,
        )
      : actor || t('common.appName');

  const subtitle =
    input.kind === 'input'
      ? input.isLocationRequest
        ? t('main.notifications.locationRequested')
        : t('main.notifications.inputNeeded')
      : intent
        ? truncateCodePoints(`${t('main.notifications.approvalNeeded')} · ${intent}`, DEFAULT_SUBTITLE_MAX_CHARS)
        : t('main.notifications.approvalNeeded');

  const cleanedSummary = stripMarkdownForNotification(input.summaryText, Math.max(maxBody, 300));
  const dedupedSummary = cleanedSummary
    ? truncateCodePoints(dedupeLeadingNotificationPrefix(cleanedSummary, [actor, intent]), maxBody)
    : '';

  const fallbackBody = actor
    ? input.kind === 'input'
      ? t('main.notifications.waitingReply', { entity: actor })
      : t('main.notifications.waitingApproval', { entity: actor })
    : t('main.notifications.defaultApproval');

  return {
    title,
    subtitle,
    body: dedupedSummary || fallbackBody,
  };
}

export function formatMcpAuthNotification(locale: string | undefined, serverName: string): FormattedNotification {
  const t = translateForMain(resolveLocale(locale));
  const translateAny = (key: string, args?: Record<string, string | number>) =>
    (t as (k: string, p?: Record<string, string | number>) => string)(key, args);
  const safeServer = normalizeOptionalLabel(serverName, DEFAULT_TITLE_MAX_CHARS) || 'MCP';
  return {
    title: safeServer,
    subtitle: t('main.notifications.reauthNeeded'),
    body: translateAny('attention.push.mcpAuthBody', { server: safeServer }),
  };
}

export function formatTccWaitNotification(locale: string | undefined, targetLabel: string): FormattedNotification {
  const t = translateForMain(resolveLocale(locale));
  const translateAny = (key: string, params?: Record<string, string | number>) =>
    (t as (k: string, p?: Record<string, string | number>) => string)(key, params);
  const safeTarget = localizeMacPermissionTarget(translateAny, targetLabel);
  return {
    title: t('main.notifications.macPermissionNeeded'),
    subtitle: safeTarget,
    body: t('main.notifications.macPermissionBody', { target: safeTarget }),
  };
}

export function formatTestPushNotification(locale: string | undefined, hostName: string): FormattedNotification {
  const t = translateForMain(resolveLocale(locale));
  const safeHost = normalizeOptionalLabel(hostName, 48);
  const testLabel = t('main.notifications.testPushLabel');
  return {
    title: t('common.appName'),
    subtitle: safeHost ? `${safeHost} · ${testLabel}` : testLabel,
    body: t('main.notifications.testPushBody'),
  };
}
