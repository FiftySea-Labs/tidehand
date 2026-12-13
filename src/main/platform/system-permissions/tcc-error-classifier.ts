import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  OsPermissionErrorContext,
  SystemPermissionId,
  SystemPermissionSettingsArea,
} from '../../../shared/system-permissions';

export interface AppleAppTargetSpec {
  permissionId: SystemPermissionId;
  settingsArea: SystemPermissionSettingsArea;
  bundleId: string;
  appName: string;
  aliases: readonly string[];
  toolKeywords: readonly string[];
}

export const APPLE_APP_TARGETS: readonly AppleAppTargetSpec[] = [
  {
    permissionId: 'calendar',
    settingsArea: 'calendar',
    bundleId: 'com.apple.iCal',
    appName: 'Calendar',
    aliases: ['calendar', 'ical'],
    toolKeywords: ['calendar', 'event', 'ical'],
  },
  {
    permissionId: 'reminders',
    settingsArea: 'reminders',
    bundleId: 'com.apple.reminders',
    appName: 'Reminders',
    aliases: ['reminders', 'reminder'],
    toolKeywords: ['reminder', 'reminders'],
  },
  {
    permissionId: 'contacts',
    settingsArea: 'contacts',
    bundleId: 'com.apple.AddressBook',
    appName: 'Contacts',
    aliases: ['contacts', 'address book'],
    toolKeywords: ['contact', 'contacts'],
  },
  {
    permissionId: 'automationNotes',
    settingsArea: 'automation',
    bundleId: 'com.apple.Notes',
    appName: 'Notes',
    aliases: ['notes'],
    toolKeywords: ['note', 'notes'],
  },
  {
    permissionId: 'automationMail',
    settingsArea: 'automation',
    bundleId: 'com.apple.mail',
    appName: 'Mail',
    aliases: ['mail'],
    toolKeywords: ['mail', 'email', 'inbox'],
  },
  {
    permissionId: 'automationMessages',
    settingsArea: 'automation',
    bundleId: 'com.apple.MobileSMS',
    appName: 'Messages',
    aliases: ['messages', 'imessage'],
    toolKeywords: ['message', 'messages', 'imessage', 'sms'],
  },
  {
    permissionId: 'automationSafari',
    settingsArea: 'automation',
    bundleId: 'com.apple.Safari',
    appName: 'Safari',
    aliases: ['safari'],
    toolKeywords: ['safari'],
  },
];

export interface DetectedTccRequirement {
  /** Known discrete permission ID; omitted for unknown/generic Apple Events targets so pre-flight never mis-checks Calendar. */
  permissionId?: SystemPermissionId;
  settingsArea: SystemPermissionSettingsArea;
  targetBundleId?: string;
  targetApp?: string;
  /** True when the tool is known to trigger blocking TCC prompts if ungranted. */
  highStallRisk: boolean;
}

const OSASCRIPT_TARGET_RE = /\b(?:tell\s+application|Application)\s*\(?\s*["']([^"']+)["']/gi;
const EPERM_RE = /operation not permitted|eperm/gi;
const AE_NOT_PERMITTED_RE =
  /(?:-1743|errAEEventNotPermitted|not authorized to send apple events(?:\s+to\s+([A-Za-z0-9 ._-]+))?)/i;
const EVENTKIT_DENIED_RE =
  /(?:EKErrorDomain|EKEventStore|EventKit|icalBuddy|kTCCServiceCalendar|kTCCServiceReminders)[\s\S]{0,120}(?:denied|not authorized|permission|error\s*1\b)|(?:TCC|macOS)[\s\S]{0,80}(?:calendar|reminders?)[\s\S]{0,80}(?:denied|not authorized)/i;
const PROTECTED_SHELL_PATH_RE =
  /(?:~|\/Users\/[^/\s"']+)\/(?:Desktop|Documents|Downloads|Library\/(?:Mail|Messages|Safari|Calendars|Cookies))\b/i;

export function findAppleTargetByAlias(rawName: string): AppleAppTargetSpec | undefined {
  const normalized = rawName
    .trim()
    .toLowerCase()
    .replace(/\.app$/, '');
  if (!normalized) return undefined;
  return APPLE_APP_TARGETS.find(
    (spec) => spec.bundleId.toLowerCase() === normalized || spec.aliases.includes(normalized),
  );
}

/**
 * Inspects a tool call before execution to determine whether it targets a known
 * macOS TCC-gated Apple app or protected path.
 */
export function inspectToolTccRequirement(params: {
  toolName: string;
  input?: Record<string, unknown>;
  mcpServerName?: string;
  mcpServerCommand?: string;
  mcpServerArgs?: readonly string[];
  mcpToolName?: string;
  platform?: NodeJS.Platform;
}): DetectedTccRequirement | null {
  if ((params.platform ?? process.platform) !== 'darwin') return null;

  // 1. Shell commands invoking `osascript`, `icalBuddy`, or protected user paths.
  if (params.toolName === 'run_shell' || params.toolName === 'terminal_start') {
    const command = typeof params.input?.command === 'string' ? params.input.command : '';
    if (!command) return null;
    if (/\bosascript\b/i.test(command)) {
      OSASCRIPT_TARGET_RE.lastIndex = 0;
      const match = OSASCRIPT_TARGET_RE.exec(command);
      const target = match?.[1] ? findAppleTargetByAlias(match[1]) : undefined;
      if (target) {
        return {
          permissionId: target.permissionId,
          settingsArea: target.settingsArea,
          targetBundleId: target.bundleId,
          targetApp: target.appName,
          highStallRisk: true,
        };
      }
      return {
        settingsArea: 'automation',
        targetApp: match?.[1]?.trim() || 'macOS app',
        highStallRisk: true,
      };
    }
    if (/\bicalBuddy\b/i.test(command)) {
      return {
        permissionId: 'calendar',
        settingsArea: 'calendar',
        targetBundleId: 'com.apple.iCal',
        targetApp: 'Calendar',
        highStallRisk: true,
      };
    }
    if (PROTECTED_SHELL_PATH_RE.test(command)) {
      const lower = command.toLowerCase();
      if (lower.includes('/library/mail') || lower.includes('/library/messages') || lower.includes('/library/safari')) {
        return {
          permissionId: 'fullDiskAccess',
          settingsArea: 'fullDiskAccess',
          highStallRisk: true,
        };
      }
      if (lower.includes('/desktop')) {
        return { permissionId: 'folderDesktop', settingsArea: 'filesAndFolders', highStallRisk: true };
      }
      if (lower.includes('/documents')) {
        return { permissionId: 'folderDocuments', settingsArea: 'filesAndFolders', highStallRisk: true };
      }
      if (lower.includes('/downloads')) {
        return { permissionId: 'folderDownloads', settingsArea: 'filesAndFolders', highStallRisk: true };
      }
    }
    return null;
  }

  // 2. Apple Apps MCP server (`mcp-icloud` or macOS automation MCP tools).
  const serverHaystack = [params.mcpServerName ?? '', params.mcpServerCommand ?? '', ...(params.mcpServerArgs ?? [])]
    .join(' ')
    .toLowerCase();
  const isAppleMcp =
    serverHaystack.includes('mcp-icloud') ||
    serverHaystack.includes('apple-apps') ||
    serverHaystack.includes('apple apps') ||
    serverHaystack.includes('apple-mcp');

  if (isAppleMcp) {
    const toolLower = `${params.mcpToolName ?? ''} ${params.toolName}`.toLowerCase();
    for (const spec of APPLE_APP_TARGETS) {
      if (spec.toolKeywords.some((kw) => toolLower.includes(kw))) {
        return {
          permissionId: spec.permissionId,
          settingsArea: spec.settingsArea,
          targetBundleId: spec.bundleId,
          targetApp: spec.appName,
          highStallRisk: true,
        };
      }
    }
    return {
      settingsArea: 'automation',
      targetApp: 'Apple Apps',
      highStallRisk: true,
    };
  }

  return null;
}

function hasNearbyMatch(text: string, needle: string, indices: number[], maxDistance = 220): boolean {
  let pos = text.indexOf(needle);
  while (pos !== -1) {
    for (const idx of indices) {
      if (Math.abs(idx - pos) <= maxDistance) return true;
    }
    pos = text.indexOf(needle, pos + needle.length);
  }
  return false;
}

/**
 * Classifies runtime error text (stderr / MCP error output) into a structured
 * macOS OS permission recovery hint when TCC denied access.
 */
export function classifyMacTccErrorText(
  rawText: string,
  options?: { platform?: NodeJS.Platform; homeDir?: string },
): OsPermissionErrorContext | null {
  if ((options?.platform ?? process.platform) !== 'darwin') return null;
  const text = rawText.trim();
  if (!text) return null;

  // 1. Apple Events / Automation `-1743` denial.
  const aeMatch = AE_NOT_PERMITTED_RE.exec(text);
  if (aeMatch) {
    const appToken = aeMatch[1]?.trim().replace(/\.$/, '') ?? '';
    const target = appToken ? findAppleTargetByAlias(appToken) : undefined;
    if (target) {
      return {
        permissionId: target.permissionId,
        settingsArea: 'automation',
        status: 'denied',
        targetApp: target.appName,
        targetBundleId: target.bundleId,
      };
    }
    return {
      permissionId: 'automation',
      settingsArea: 'automation',
      status: 'denied',
      ...(appToken ? { targetApp: appToken } : {}),
    };
  }

  // 2. EventKit Calendar / Reminders explicit denial.
  if (EVENTKIT_DENIED_RE.test(text)) {
    const isReminders = /\breminders?\b/i.test(text) && !/\bcalendar\b/i.test(text);
    return {
      permissionId: isReminders ? 'reminders' : 'calendar',
      settingsArea: isReminders ? 'reminders' : 'calendar',
      status: 'denied',
      targetApp: isReminders ? 'Reminders' : 'Calendar',
      targetBundleId: isReminders ? 'com.apple.reminders' : 'com.apple.iCal',
    };
  }

  // 3. EPERM / Operation not permitted near protected folders or FDA-gated paths.
  const epermIndices: number[] = [];
  EPERM_RE.lastIndex = 0;
  for (const match of text.matchAll(EPERM_RE)) {
    if (match.index !== undefined) epermIndices.push(match.index);
  }
  if (epermIndices.length > 0) {
    const home = options?.homeDir ?? homedir();
    const lower = text.toLowerCase();
    const fdaMarkers = [
      join(home, 'Library', 'Mail').toLowerCase(),
      join(home, 'Library', 'Messages').toLowerCase(),
      join(home, 'Library', 'Safari').toLowerCase(),
      join(home, 'Library', 'Application Support', 'com.apple.TCC').toLowerCase(),
      '/library/application support/com.apple.tcc',
      '~/library/mail',
      '~/library/messages',
      '~/library/safari',
    ];
    if (fdaMarkers.some((marker) => hasNearbyMatch(lower, marker, epermIndices))) {
      return {
        permissionId: 'fullDiskAccess',
        settingsArea: 'fullDiskAccess',
        status: 'denied',
      };
    }

    const folderSpecs: Array<{
      id: SystemPermissionId;
      markers: string[];
    }> = [
      { id: 'folderDesktop', markers: [join(home, 'Desktop').toLowerCase(), '~/desktop'] },
      { id: 'folderDocuments', markers: [join(home, 'Documents').toLowerCase(), '~/documents'] },
      { id: 'folderDownloads', markers: [join(home, 'Downloads').toLowerCase(), '~/downloads'] },
    ];
    for (const folder of folderSpecs) {
      if (folder.markers.some((marker) => hasNearbyMatch(lower, marker, epermIndices))) {
        return {
          permissionId: folder.id,
          settingsArea: 'filesAndFolders',
          status: 'denied',
        };
      }
    }
  }

  return null;
}
