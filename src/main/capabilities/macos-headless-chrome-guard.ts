import { HostError, type Data } from '../../shared/host';
import { buildDesktopInputShellBlockedDetails, detectDesktopInputShellBypass } from './desktop-input-guard';

export interface MacosHeadlessChromeMatch {
  matched: true;
  binary: string;
  flag: string;
  reason: string;
}

const CHROME_APP_BINARY_MARKERS = [
  'google chrome.app/contents/macos/',
  'google chrome canary.app/contents/macos/',
  'google chrome beta.app/contents/macos/',
  'google chrome dev.app/contents/macos/',
  'chromium.app/contents/macos/',
  'microsoft edge.app/contents/macos/',
  'brave browser.app/contents/macos/',
] as const;

const CHROME_APP_NAME_MARKERS = [
  'google chrome',
  'google chrome canary',
  'google chrome beta',
  'google chrome dev',
  'chromium',
  'microsoft edge',
  'brave browser',
] as const;

const CHROME_BUNDLE_ID_PREFIXES = [
  'com.google.chrome',
  'org.chromium.chromium',
  'com.microsoft.edgemac',
  'com.brave.browser',
] as const;

const SHELL_BINARIES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const TRANSPARENT_COMMAND_WRAPPERS = new Set(['env', 'command', 'exec', 'nohup', 'time', 'nice']);
const MAX_NESTED_SHELL_DEPTH = 4;

const HEADLESS_CAPTURE_FLAGS = ['--headless', '--screenshot', '--print-to-pdf'] as const;

/**
 * Linear-time shell tokenizer splitting a command string into command segments,
 * unquoted tokens, and nested double-quoted command substitutions (`$(...)`, `` `...` ``)
 * with zero regex backtracking.
 */
function tokenizeShellSegmentsLinear(command: string): { segments: string[][]; nestedPayloads: string[] } {
  const segments: string[][] = [];
  const nestedPayloads: string[] = [];
  let currentSegment: string[] = [];
  let token = '';
  let inToken = false;
  let quote: "'" | '"' | null = null;

  const pushToken = () => {
    if (inToken) {
      currentSegment.push(token);
      token = '';
      inToken = false;
    }
  };

  const pushSegment = () => {
    pushToken();
    if (currentSegment.length > 0) {
      segments.push(currentSegment);
      currentSegment = [];
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        token += ch;
        inToken = true;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) {
        token += command[i + 1]!;
        inToken = true;
        i += 1;
      } else if (ch === '$' && command[i + 1] === '(') {
        // Extract balanced `$(...)` command substitution inside double quotes.
        let depth = 1;
        let subQuote: "'" | '"' | null = null;
        let j = i + 2;
        for (; j < command.length && depth > 0; j += 1) {
          const sc = command[j]!;
          if (subQuote === "'") {
            if (sc === "'") subQuote = null;
          } else if (subQuote === '"') {
            if (sc === '\\') j += 1;
            else if (sc === '"') subQuote = null;
          } else {
            if (sc === '\\') j += 1;
            else if (sc === "'" || sc === '"') subQuote = sc;
            else if (sc === '(') depth += 1;
            else if (sc === ')') depth -= 1;
          }
        }
        const inner = command.slice(i + 2, depth === 0 ? j - 1 : j);
        if (inner.trim()) nestedPayloads.push(inner);
        token += command.slice(i, j);
        inToken = true;
        i = j - 1;
      } else if (ch === '`') {
        // Extract backtick command substitution inside double quotes.
        let j = i + 1;
        for (; j < command.length; j += 1) {
          if (command[j] === '\\') {
            j += 1;
            continue;
          }
          if (command[j] === '`') break;
        }
        const inner = command.slice(i + 1, j);
        if (inner.trim()) nestedPayloads.push(inner);
        token += command.slice(i, Math.min(j + 1, command.length));
        inToken = true;
        i = j;
      } else if (ch === '"') {
        quote = null;
      } else {
        token += ch;
        inToken = true;
      }
      continue;
    }

    if (ch === '\\' && i + 1 < command.length) {
      token += command[i + 1]!;
      inToken = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === '$' && command[i + 1] === '(') {
      pushSegment();
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '(' || ch === ')' || ch === '`') {
      pushSegment();
      continue;
    }
    if (ch === '&' || ch === '|') {
      pushSegment();
      if (command[i + 1] === ch) i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      pushToken();
      continue;
    }
    token += ch;
    inToken = true;
  }

  pushSegment();
  return { segments, nestedPayloads };
}

function commandBasename(rawToken: string): string {
  const normalized = rawToken.trim().toLowerCase().replaceAll('\\', '/');
  const slash = normalized.lastIndexOf('/');
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

function isMacosDesktopChromeAppToken(rawToken: string): boolean {
  const normalized = rawToken.trim().toLowerCase().replaceAll('\\', '/');
  if (!normalized || normalized.includes('chrome for testing.app') || normalized.includes('headless-shell')) {
    return false;
  }
  return CHROME_APP_BINARY_MARKERS.some((marker) => normalized.includes(marker));
}

function isMacosOpenChromeAppTarget(rawToken: string): boolean {
  const normalized = rawToken.trim().toLowerCase().replaceAll('\\', '/').replace(/\/+$/, '');
  if (!normalized || normalized.includes('chrome for testing') || normalized.includes('headless-shell')) {
    return false;
  }
  const base = commandBasename(normalized);
  const withoutApp = base.endsWith('.app') ? base.slice(0, -4) : base;
  return CHROME_APP_NAME_MARKERS.some((marker) => withoutApp === marker);
}

function isMacosChromeBundleId(rawToken: string): boolean {
  const normalized = rawToken.trim().toLowerCase();
  if (!normalized || normalized.includes('testing')) return false;
  return CHROME_BUNDLE_ID_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}.`));
}

function matchHeadlessCaptureFlag(rawToken: string): string | undefined {
  const lower = rawToken.trim().toLowerCase();
  for (const flag of HEADLESS_CAPTURE_FLAGS) {
    if (lower === flag || lower.startsWith(`${flag}=`)) {
      return flag;
    }
  }
  return undefined;
}

function skipLeadingWrappers(tokens: readonly string[]): number {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1;
      continue;
    }
    const base = commandBasename(tok);
    if (!TRANSPARENT_COMMAND_WRAPPERS.has(base)) break;
    idx += 1;
    // Skip wrapper flags (e.g. `env -i`, `nice -n 5`, `command -p`)
    while (idx < tokens.length && tokens[idx]!.startsWith('-')) {
      const flag = tokens[idx]!;
      idx += 1;
      if ((base === 'env' && (flag === '-u' || flag === '-C')) || (base === 'nice' && flag === '-n')) {
        idx += 1;
      }
    }
  }
  return idx;
}

function detectOpenChromeHeadless(tokens: readonly string[], startIdx: number): MacosHeadlessChromeMatch | undefined {
  if (commandBasename(tokens[startIdx] ?? '') !== 'open') return undefined;
  let matchedApp: string | undefined;
  let matchedFlag: string | undefined;
  let inArgs = false;

  for (let i = startIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === '--args') {
      inArgs = true;
      continue;
    }
    if (!inArgs) {
      if (tok === '-a' && i + 1 < tokens.length) {
        const appArg = tokens[i + 1]!;
        if (isMacosOpenChromeAppTarget(appArg)) matchedApp = appArg;
        i += 1;
        continue;
      }
      if (tok === '-b' && i + 1 < tokens.length) {
        const bundleArg = tokens[i + 1]!;
        if (isMacosChromeBundleId(bundleArg)) matchedApp = bundleArg;
        i += 1;
        continue;
      }
      if (!tok.startsWith('-') && isMacosOpenChromeAppTarget(tok)) {
        matchedApp = tok;
      }
    } else if (!matchedFlag) {
      matchedFlag = matchHeadlessCaptureFlag(tok);
    }
  }

  if (matchedApp && matchedFlag) {
    return {
      matched: true,
      binary: `open (${matchedApp})`,
      flag: matchedFlag,
      reason: `Shell command launches macOS desktop browser (${matchedApp}) via \`open --args\` with ${matchedFlag}, which disrupts macOS focus and collides with user browser profiles.`,
    };
  }
  return undefined;
}

function extractNestedShellScripts(tokens: readonly string[], startIdx: number): string[] {
  const scripts: string[] = [];
  const exe = commandBasename(tokens[startIdx] ?? '');
  if (exe === 'eval') {
    const body = tokens
      .slice(startIdx + 1)
      .join(' ')
      .trim();
    if (body) scripts.push(body);
    return scripts;
  }
  if (!SHELL_BINARIES.has(exe)) return scripts;
  for (let i = startIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === '--') break;
    if (tok === '-c' || (tok.startsWith('-') && !tok.startsWith('--') && tok.slice(1).includes('c'))) {
      const next = tokens[i + 1];
      if (next && next.trim()) scripts.push(next);
      break;
    }
    if (!tok.startsWith('-')) break;
  }
  return scripts;
}

function detectMacosHeadlessChromeRecursive(command: string, depth: number): MacosHeadlessChromeMatch | undefined {
  const { segments, nestedPayloads } = tokenizeShellSegmentsLinear(command);
  for (const tokens of segments) {
    let matchedBinary: string | undefined;
    let matchedFlag: string | undefined;
    for (const tok of tokens) {
      if (!matchedBinary && isMacosDesktopChromeAppToken(tok)) {
        matchedBinary = tok;
      }
      if (!matchedFlag) {
        matchedFlag = matchHeadlessCaptureFlag(tok);
      }
      if (matchedBinary && matchedFlag) {
        return {
          matched: true,
          binary: matchedBinary,
          flag: matchedFlag,
          reason: `Shell command invokes macOS desktop browser bundle (${matchedBinary}) with ${matchedFlag}, which disrupts macOS focus and collides with user browser profiles.`,
        };
      }
    }

    const startIdx = skipLeadingWrappers(tokens);
    if (startIdx < tokens.length) {
      const openMatch = detectOpenChromeHeadless(tokens, startIdx);
      if (openMatch) return openMatch;

      if (depth < MAX_NESTED_SHELL_DEPTH) {
        for (const nested of extractNestedShellScripts(tokens, startIdx)) {
          const hit = detectMacosHeadlessChromeRecursive(nested, depth + 1);
          if (hit) return hit;
        }
      }
    }
  }

  if (depth < MAX_NESTED_SHELL_DEPTH) {
    for (const payload of nestedPayloads) {
      const hit = detectMacosHeadlessChromeRecursive(payload, depth + 1);
      if (hit) return hit;
    }
  }
  return undefined;
}

/**
 * Detects macOS shell invocations of desktop `.app` Chromium browsers with headless
 * rendering flags (`--headless`, `--screenshot`, `--print-to-pdf`), including subshells,
 * command substitutions, nested `sh`/`bash`/`zsh -c` wrappers, and `open -a ... --args`.
 */
export function detectMacosHeadlessChromeShell(
  command: string,
  platform: NodeJS.Platform = process.platform,
): MacosHeadlessChromeMatch | undefined {
  if (platform !== 'darwin') return undefined;
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  return detectMacosHeadlessChromeRecursive(trimmed, 0);
}

/**
 * Builds structured fail-guided HostError details redirecting agents to TideHand's
 * built-in rendering and screenshot tools instead of spawning macOS `.app` Chrome.
 */
export function buildMacosHeadlessChromeBlockedDetails(match: MacosHeadlessChromeMatch): Data {
  return {
    reason: match.reason,
    binary: match.binary,
    flag: match.flag,
    recommendedTools: ['html_preview', 'docs_render_pdf', 'browser_screenshot'],
    next: 'Do not invoke macOS desktop Chrome.app with --headless / --screenshot / --print-to-pdf via shell. Use TideHand built-in tools instead: html_preview (for local HTML rendering), docs_render_pdf (for PDF export), or browser_screenshot (for webpage capture).',
  };
}

/**
 * Enforces both desktop-input bypass protection (when computer use is disabled) and the
 * macOS `.app` headless Chrome guard against terminal stdin payloads.
 */
export function assertTerminalPayloadShellGuards(payloads: readonly string[], computerUseEnabled: boolean): void {
  if (!computerUseEnabled) {
    for (const payload of payloads) {
      const bypassMatch = detectDesktopInputShellBypass(payload);
      if (bypassMatch) {
        throw new HostError('DESKTOP_INPUT_SHELL_BLOCKED', buildDesktopInputShellBlockedDetails(bypassMatch));
      }
    }
  }
  for (const payload of payloads) {
    const headlessChromeMatch = detectMacosHeadlessChromeShell(payload);
    if (headlessChromeMatch) {
      throw new HostError('MACOS_HEADLESS_CHROME_BLOCKED', buildMacosHeadlessChromeBlockedDetails(headlessChromeMatch));
    }
  }
}
