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

const HEADLESS_CAPTURE_FLAGS = ['--headless', '--screenshot', '--print-to-pdf'] as const;

/**
 * Linear-time shell tokenizer splitting a command string into command segments and
 * unquoted tokens (respecting `'...'`, `"..."`, and `\` escapes) with zero regex backtracking.
 */
function tokenizeShellSegmentsLinear(command: string): string[][] {
  const segments: string[][] = [];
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
    if (ch === ';' || ch === '\n' || ch === '\r') {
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
  return segments;
}

function isMacosDesktopChromeAppToken(rawToken: string): boolean {
  const normalized = rawToken.trim().toLowerCase().replaceAll('\\', '/');
  if (!normalized || normalized.includes('chrome for testing.app') || normalized.includes('headless-shell')) {
    return false;
  }
  return CHROME_APP_BINARY_MARKERS.some((marker) => normalized.includes(marker));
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

/**
 * Detects macOS shell invocations of desktop `.app` Chromium browsers with headless
 * rendering flags (`--headless`, `--screenshot`, `--print-to-pdf`), which cause Dock
 * focus disruption and profile lock contention on macOS.
 */
export function detectMacosHeadlessChromeShell(
  command: string,
  platform: NodeJS.Platform = process.platform,
): MacosHeadlessChromeMatch | undefined {
  if (platform !== 'darwin') return undefined;
  const trimmed = command.trim();
  if (!trimmed) return undefined;

  const segments = tokenizeShellSegmentsLinear(trimmed);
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
  }
  return undefined;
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
