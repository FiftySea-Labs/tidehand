import { formatSemanticStepLabel } from './execution-format';
import type { SupportedLocale } from './locale';
import { localizeShellIntentLabel, summarizeShellCommandIntent } from './shell-intent';

const SHELL_TOOL_NAMES = new Set(['run_shell', 'ssh_exec', 'bash', 'Bash', 'exec', 'shell']);

const GENERIC_EN_LABELS = new Set([
  'step',
  'tool',
  'run shell command',
  'run ssh command',
  'run deferred tool',
  'run step tool',
]);

const GENERIC_ZH_LABELS = new Set(['步骤', '工具', '执行终端命令', '执行远程 ssh 命令']);

function visualWidthForSegment(segment: string): number {
  const cp = segment.codePointAt(0) ?? 0;
  if (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      cp >= 0x1f300)
  ) {
    return 2;
  }
  return 1;
}

/**
 * Clips text by CJK-aware visual columns on grapheme cluster boundaries so emoji
 * and multi-byte Chinese characters are never split mid-glyph.
 */
export function clipToVisualColumns(raw: string, maxColumns: number): string {
  const text = raw.trim();
  if (!text || maxColumns <= 0) return '';
  const segments: string[] =
    typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
      ? Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (s) => s.segment)
      : Array.from(text);

  let width = 0;
  let out = '';
  for (const seg of segments) {
    const segWidth = visualWidthForSegment(seg);
    if (width + segWidth > maxColumns) {
      return `${out.trimEnd()}…`;
    }
    out += seg;
    width += segWidth;
  }
  return text;
}

/**
 * Attempts to unwrap a shell `command` string from legacy or raw JSON step
 * summaries such as `{"command":"date \"+%Y-%m-%d %H:%M %Z\""}` (including
 * truncated JSON strings).
 */
export function tryExtractShellCommandFromRawJson(raw: string | undefined | null): string | undefined {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || !trimmed.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      for (const key of ['command', 'cmd', 'script']) {
        if (typeof obj[key] === 'string' && obj[key].trim()) {
          return obj[key].trim();
        }
      }
    }
  } catch {
    // Handle truncated JSON summaries like `{"command":"git status ...…`
    const match = trimmed.match(/^\{\s*"(?:command|cmd|script)"\s*:\s*"((?:\\.|[^"\\])*)/u);
    if (match?.[1]) {
      return match[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
    }
  }
  return undefined;
}

/**
 * Returns true when a candidate string looks like raw serialized JSON, heavily
 * escaped protocol data, or raw markup that should never appear verbatim on the
 * Lock Screen or Dynamic Island.
 */
export function looksLikeRawProtocolPayload(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^[[{]/u.test(trimmed) && (/"[^"]+"\s*:/u.test(trimmed) || /[\]}…]\s*$/u.test(trimmed))) {
    return true;
  }
  if (/\{\s*"[a-zA-Z0-9_-]+"\s*:/u.test(trimmed)) {
    return true;
  }
  const escapedQuotes = (trimmed.match(/\\["'nrt]/gu) ?? []).length;
  if (escapedQuotes >= 2) {
    return true;
  }
  if (/^\s*<\/?[a-zA-Z][\w-]*[\s>]/u.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * Strips common Markdown constructs (code fences, inline code, headings, links,
 * emphasis) so lock-screen and Dynamic Island text renders as clean plain prose.
 */
export function stripMarkdownForLiveActivity(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/`([^`]*)`/gu, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/(^|\s)#{1,6}\s+/gu, '$1')
    .replace(/\*\*|__|~~/gu, '')
    .replace(/[\u0000-\u001f\u007f]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Redacts secret tokens, credential query parameters, Basic Auth URLs, JWTs,
 * and absolute local home directory paths (never leaking usernames) before
 * rendering copy on the Lock Screen.
 */
export function redactLiveActivitySecretsAndPaths(text: string): string {
  return text
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/gu,
      '•••',
    )
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu, '•••')
    .replace(/\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/-]{10,}=*/giu, '$1•••')
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/giu, '$1•••@')
    .replace(/([?&](?:token|api_?key|key|secret|password|auth|access_token|signature|sig)=)[^&\s]+/giu, '$1•••')
    .replace(/(?:\/Users\/|\/home\/)[^/\s"'`]+(?:\/[^\s"'`]*)?/gu, (match) => {
      const parts = match.split('/').filter(Boolean);
      // `parts` is ['Users', '<username>', ...subpaths]; only reveal leaf file when >= 3 segments exist.
      if (parts.length >= 3) {
        return parts[parts.length - 1]!;
      }
      return '~';
    })
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+(?:\\[^\s"'`]*)?/gu, (match) => {
      const parts = match.split('\\').filter(Boolean);
      // `parts` is ['C:', 'Users', '<username>', ...subpaths]; only reveal leaf file when >= 4 segments exist.
      if (parts.length >= 4) {
        return parts[parts.length - 1]!;
      }
      return '~';
    });
}

/**
 * Final sanitization barrier for any Live Activity / Dynamic Island text slot.
 * Rejects raw JSON/protocol payloads, strips Markdown/control chars, redacts
 * secrets/local paths, and truncates safely by visual column width.
 */
export function sanitizeLiveActivityCopy(raw: string | undefined | null, maxColumns: number): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (looksLikeRawProtocolPayload(trimmed)) {
    return '';
  }
  const stripped = stripMarkdownForLiveActivity(trimmed);
  if (!stripped || looksLikeRawProtocolPayload(stripped)) {
    return '';
  }
  const redacted = redactLiveActivitySecretsAndPaths(stripped).replace(/\s+/gu, ' ').trim();
  return clipToVisualColumns(redacted, maxColumns);
}

function addActivePrefixIfNeeded(phrase: string, locale: SupportedLocale): string {
  const clean = phrase.trim();
  if (!clean) return '';
  if (locale === 'zh-CN') {
    if (/^(正在|等待|请求|需要|已完成|已|准备)/u.test(clean)) return clean;
    if (/^[A-Za-z0-9]/u.test(clean)) return `正在调用 ${clean}`;
    return `正在${clean}`;
  }
  return clean;
}

/**
 * Formats an active tool or Flow step into natural, privacy-safe copy for iOS
 * Live Activities, Dynamic Island, and Android Live Updates.
 *
 * Guarantees that raw tool parameter JSON (such as `{"command":"date ..."}`)
 * is never leaked verbatim: shell commands are translated into human intents,
 * built-in/MCP tools use localized semantic labels, and protocol payloads are
 * intercepted and replaced with safe fallbacks.
 */
export function formatLiveActivityStepAction(
  step: { name?: string; title?: string; summary?: string },
  locale: SupportedLocale,
  maxColumns = 64,
): string {
  const rawName = step.name?.trim() ?? '';
  const rawTitle = step.title?.trim() ?? '';
  const rawSummary = step.summary?.trim() ?? '';

  // 1. Defensive unwrap for shell tools (supports both new host raw command summary and legacy `{"command":...}` JSON).
  const extractedCmd = tryExtractShellCommandFromRawJson(rawSummary) ?? tryExtractShellCommandFromRawJson(rawTitle);
  const isShellTool = SHELL_TOOL_NAMES.has(rawName) || Boolean(extractedCmd);
  if (isShellTool) {
    // Pass raw shell command directly (even if it contains `\n` or `\"`) unless it's a JSON wrapper.
    const nonJsonSummary = rawSummary && !/^[[{]/u.test(rawSummary) ? rawSummary : '';
    const cmdCandidate = extractedCmd || nonJsonSummary;
    if (cmdCandidate) {
      const intent = summarizeShellCommandIntent(cmdCandidate, locale);
      if (intent) {
        return clipToVisualColumns(addActivePrefixIfNeeded(intent, locale), maxColumns);
      }
    }
    // Never parse English semantic step titles (e.g. "Run script", "Check date & time") as shell binaries;
    // instead map known English intent labels directly to the active locale.
    const localizedTitle = localizeShellIntentLabel(rawTitle, locale);
    if (localizedTitle) {
      return clipToVisualColumns(addActivePrefixIfNeeded(localizedTitle, locale), maxColumns);
    }
    if (rawName === 'ssh_exec') {
      return locale === 'zh-CN' ? '正在执行远程 SSH 命令' : 'Running SSH command';
    }
    return locale === 'zh-CN' ? '正在执行终端命令' : 'Running shell command';
  }

  // 2. Semantic localized step label takes priority over raw `step.summary`.
  const safeTitle = rawTitle && !looksLikeRawProtocolPayload(rawTitle) ? rawTitle : '';
  const semantic = formatSemanticStepLabel({ name: rawName || undefined, title: safeTitle || undefined }, locale);
  const cleanSemantic = sanitizeLiveActivityCopy(semantic, maxColumns);
  const lowerSemantic = cleanSemantic.toLowerCase();
  const isGenericSemantic =
    !cleanSemantic || GENERIC_EN_LABELS.has(lowerSemantic) || GENERIC_ZH_LABELS.has(lowerSemantic);

  // 3. Only fall back to `step.summary` when it is genuinely human-readable (never raw JSON)
  //    and the step has no richer semantic label (e.g. Flow custom step summary).
  const cleanSummary = sanitizeLiveActivityCopy(rawSummary, maxColumns);
  if (!isGenericSemantic) {
    return clipToVisualColumns(addActivePrefixIfNeeded(cleanSemantic, locale), maxColumns);
  }
  if (cleanSummary) {
    return clipToVisualColumns(cleanSummary, maxColumns);
  }
  if (cleanSemantic) {
    return clipToVisualColumns(addActivePrefixIfNeeded(cleanSemantic, locale), maxColumns);
  }
  return locale === 'zh-CN' ? '正在执行步骤…' : 'Running step…';
}
