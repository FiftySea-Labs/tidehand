import type { Data } from '../../shared/host';

export interface DesktopInputBypassMatch {
  matched: true;
  vector: string;
  reason: string;
}

const OSASCRIPT_GUI_RE =
  /\bosascript\b[\s\S]*?(?:\bSystem\s+Events\b|\bkeystroke\b|\bkey\s+code\b|\bclick\s+(?:at|menu|button|checkbox|radio|UI\s+element)\b|\bUI\s+elements?\b|\bperform\s+action\b|\bCGEvent\b|\bAXUIElement\b)/i;

const DIRECT_GUI_CLI_RE =
  /(?:^|[\s;|&`("'/\\])(?:cliclick|xdotool|ydotool|wtype|cua-driver)(?=$|[\s;|&`)"'])/i;

const INLINE_GUI_API_RE =
  /\b(?:CGEventCreateKeyboardEvent|CGEventCreateMouseEvent|CGEventPost|Quartz\.CoreGraphics|pyautogui|pynput\.(?:mouse|keyboard))\b/i;

/**
 * Detects shell commands that attempt to synthesize desktop mouse or keyboard input
 * outside the controlled Computer Use integration.
 *
 * Benign commands (e.g. `osascript -e 'display notification ...'`, `open`, git, builds)
 * are intentionally allowed.
 */
export function detectDesktopInputShellBypass(command: string): DesktopInputBypassMatch | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  if (DIRECT_GUI_CLI_RE.test(trimmed)) {
    return {
      matched: true,
      vector: 'gui_cli',
      reason: 'Command invokes a desktop GUI input CLI (cliclick / xdotool / ydotool / wtype / cua-driver).',
    };
  }
  if (OSASCRIPT_GUI_RE.test(trimmed)) {
    return {
      matched: true,
      vector: 'osascript_gui',
      reason: 'Command uses osascript System Events GUI scripting (keystroke/click/UI elements).',
    };
  }
  if (INLINE_GUI_API_RE.test(trimmed)) {
    return {
      matched: true,
      vector: 'gui_script_api',
      reason: 'Command invokes desktop synthetic input APIs (CGEvent / Quartz / pyautogui / pynput).',
    };
  }
  return undefined;
}

/**
 * Builds structured Fail-Guided HostError details when shell desktop GUI input is blocked
 * while Computer Use is disabled.
 */
export function buildDesktopInputShellBlockedDetails(match: DesktopInputBypassMatch): Data {
  return {
    reason: match.reason,
    currentState: { computerUseEnabled: false },
    requiredState: 'computer_use_enabled',
    suggestedLink: { scope: 'settings', page: 'browser', target: 'local.computerUse' },
    next: 'Explain that desktop GUI control via shell is blocked while Computer Use is off, and call open_settings_link({ scope: "settings", page: "browser", target: "local.computerUse" }) so the user can enable Computer Use.',
  };
}
