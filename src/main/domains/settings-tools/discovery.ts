import {
  ACCENT_PRESET_IDS,
  APP_ICON_IDS,
  APPEARANCE_MODES,
  BUILTIN_THEME_PRESET_IDS,
  CHAT_WIDTH_PRESETS,
  CONTRAST_MODES,
  DEFAULT_APPEARANCE_PREFERENCE,
  DENSITY_PRESETS,
  FONT_SIZE_PRESETS,
  MOTION_MODES,
} from '../../../shared/appearance';
import type { Data, Item, Run, Store } from '../../../shared/host';
import {
  ALLOWED_SHORTCUT_IDS,
  DEFAULT_DESKTOP_BEHAVIOR,
  DEFAULT_DESKTOP_NOTIFICATIONS,
  resolveSettingsPlaceText,
  searchSettingsPlaces,
} from '../../../shared/settings-places';
import { buildMcpDiscovery, buildSkillsDiscovery, type CapabilityControlDeps } from '../capability-settings-tools';
import { stripAppearanceVersion } from './guards';
import type { DiscoverSection, SettingsBridge, StoredBotForSettings } from './specs';
import { STORE_TABLES } from '../../../shared/store-tables';
import { queryRecentFailedRunsSince, queryRunsSince } from '../../storage/domain-indexed-queries';
import { queryActiveRuns } from '../../storage/indexed-queries';

export function buildSectionDiscovery(
  store: Store,
  run: Run,
  section: DiscoverSection,
  bridge: SettingsBridge | undefined,
  capabilities?: CapabilityControlDeps,
): Data {
  if (section === 'appearance') {
    const snap = bridge?.getAppearance?.();
    return {
      section: 'appearance',
      tier: 'direct_undo',
      effective: 'immediate',
      settingsPath: 'settings/appearance',
      available: Boolean(snap),
      current: snap?.preference ?? null,
      defaults: stripAppearanceVersion(DEFAULT_APPEARANCE_PREFERENCE),
      allowed: {
        mode: APPEARANCE_MODES,
        themeId: snap ? snap.themes.map((t) => t.id) : BUILTIN_THEME_PRESET_IDS,
        accent: ACCENT_PRESET_IDS,
        appIcon: APP_ICON_IDS,
        fontSize: FONT_SIZE_PRESETS,
        density: DENSITY_PRESETS,
        contrast: CONTRAST_MODES,
        motion: MOTION_MODES,
        interfaceFont: 'string | null (safe font family name, or null for Geist default)',
        codeFont: 'string | null (safe monospace font family name, or null for default)',
        chatWidth: CHAT_WIDTH_PRESETS,
        sidebarVibrancy: 'boolean (macOS only)',
      },
    };
  }
  if (section === 'language') {
    const desk = bridge?.getDesktopSettings?.();
    return {
      section: 'language',
      tier: 'direct_undo',
      effective: 'immediate',
      settingsPath: 'settings/general',
      available: Boolean(desk),
      current: desk ? { language: desk.effectiveLanguage } : null,
      defaults: { language: 'en' },
      allowed: { language: ['en', 'zh-CN'] },
    };
  }
  if (section === 'notifications') {
    const desk = bridge?.getDesktopSettings?.();
    return {
      section: 'notifications',
      tier: 'direct_undo',
      effective: 'immediate',
      settingsPath: 'settings/notifications',
      available: Boolean(desk),
      current: desk?.notifications ?? null,
      defaults: DEFAULT_DESKTOP_NOTIFICATIONS,
      allowed: {
        approval: 'boolean',
        completion: 'boolean',
        failure: 'boolean',
        sound: 'boolean',
        summarize: 'boolean',
      },
    };
  }
  if (section === 'shortcuts') {
    const desk = bridge?.getDesktopSettings?.();
    return {
      section: 'shortcuts',
      tier: 'direct_undo',
      effective: 'immediate',
      settingsPath: 'settings/shortcuts',
      available: Boolean(desk),
      current: desk?.shortcuts ?? null,
      defaults: {},
      allowed: {
        keys: [...ALLOWED_SHORTCUT_IDS],
        value: 'non-empty shortcut string (max 40 chars) or null to reset individual key',
      },
    };
  }
  if (section === 'desktop_behavior') {
    const desk = bridge?.getDesktopSettings?.();
    return {
      section: 'desktop_behavior',
      tier: 'confirm',
      effective: 'immediate',
      settingsPath: 'settings/general',
      available: Boolean(desk),
      current: desk?.behavior ?? null,
      defaults: DEFAULT_DESKTOP_BEHAVIOR,
      allowed: {
        keepRunningInBackground: 'boolean',
        sleepPreventionMode: 'off | during_runs | always',
        preventSleepDuringRuns: 'boolean (legacy alias for sleepPreventionMode)',
        backgroundPreCompaction: 'boolean',
        idleSessionAutoArchive: 'boolean',
      },
    };
  }
  if (section === 'bot') {
    const bot =
      run.request.executor.kind === 'bot'
        ? store.get<StoredBotForSettings>(STORE_TABLES.bots, run.request.executor.id)
        : undefined;
    const reviewSettings = bot
      ? store.get<Item & { enabled?: boolean; cadence?: string }>(STORE_TABLES.memory_review_settings, bot.id)
      : undefined;
    return {
      section: 'bot',
      tier: 'direct_undo',
      effective: 'next_turn',
      available: Boolean(bot),
      current: bot
        ? {
            id: bot.id,
            name: bot.name,
            summary: bot.summary ?? null,
            permissionPolicy: bot.permissionPolicy ?? 'workspace_auto',
            allowShell: bot.allowShell !== false,
            autoCompactThreshold: bot.autoCompactThreshold ?? 0.8,
            memoryReviewEnabled: reviewSettings?.enabled ?? false,
            memoryReviewCadence: reviewSettings?.cadence ?? 'daily',
            selection: bot.selection ?? null,
          }
        : null,
      allowed: {
        name: 'string (1..120 chars)',
        summary: 'string (max 240 chars) | null',
        permissionPolicy: 'one-way tightening ONLY (trusted -> workspace_auto -> ask); widening is forbidden',
        allowShell: 'false ONLY (one-way tightening; enabling shell is forbidden)',
        autoCompactThreshold: 'number (0.60..0.90) | null',
        memoryReviewEnabled: 'boolean',
        memoryReviewCadence: 'daily | weekly | biweekly | monthly | off',
      },
      updateTool:
        'update_bot (omit botId to update the current BOT; supports profile, tightening, compaction, memory review, and model selection)',
    };
  }
  if (section === 'user_profile') {
    const profile = store.get<Item & { version?: number; displayName?: string; text?: string; updatedAt?: number }>(
      STORE_TABLES.global_user_profile,
      'owner',
    );
    const displayName = typeof profile?.displayName === 'string' ? profile.displayName : '';
    const text = typeof profile?.text === 'string' ? profile.text : '';
    return {
      section: 'user_profile',
      tier: 'direct_undo',
      effective: 'next_turn',
      available: true,
      current: {
        version: profile?.version ?? 0,
        displayName,
        text,
        bytes: Buffer.byteLength(text, 'utf8'),
        maxBytes: 2048,
        updatedAt: profile?.updatedAt ?? 0,
      },
      allowed: {
        displayName: 'string (<= 64 single-line chars, empty clears; synced to owner group chat display name)',
        text: 'string (UTF-8 <= 2048 bytes, owner-only cross-BOT preferences, never include secrets)',
      },
    };
  }
  if (section === 'diagnostics') {
    const now = Date.now();
    const dayAgo = now - 86_400_000;
    const activeRuns = queryActiveRuns(store).filter(
      (r) =>
        r.status === 'queued' ||
        r.status === 'preparing' ||
        r.status === 'dispatching' ||
        r.status === 'running' ||
        r.status === 'waiting_input' ||
        r.status === 'waiting_approval',
    );
    const recentFailures = queryRecentFailedRunsSince(store, dayAgo);
    const errorCounts: Record<string, number> = {};
    for (const r of recentFailures) {
      const code = typeof r.error === 'string' && r.error ? r.error : 'UNKNOWN';
      errorCounts[code] = (errorCounts[code] ?? 0) + 1;
    }
    const activeAsyncTasks = store
      .list<Item & { status?: string }>(STORE_TABLES.async_bot_tasks)
      .filter(
        (t) =>
          t.status !== 'succeeded' &&
          t.status !== 'partial' &&
          t.status !== 'failed' &&
          t.status !== 'cancelled' &&
          t.status !== 'interrupted',
      ).length;
    return {
      section: 'diagnostics',
      tier: 'read_only',
      settingsPath: 'settings/diagnostics',
      available: true,
      current: {
        platform: process.platform,
        activeRunCount: activeRuns.length,
        activeAsyncTaskCount: activeAsyncTasks,
        recentFailureCount24h: recentFailures.length,
        topErrorCodes24h: Object.entries(errorCounts)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([code, count]) => ({ code, count })),
      },
    };
  }
  if (section === 'usage') {
    const now = Date.now();
    const sevenDaysAgo = now - 7 * 86_400_000;
    const recentRuns = queryRunsSince(store, sevenDaysAgo).filter((r) => Boolean(r.usage));
    let inputTokens = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    for (const r of recentRuns) {
      inputTokens += r.usage?.inputTokens ?? 0;
      outputTokens += r.usage?.outputTokens ?? 0;
      reasoningTokens += r.usage?.reasoningTokens ?? 0;
    }
    return {
      section: 'usage',
      tier: 'read_only',
      settingsPath: 'settings/usage',
      available: true,
      current: {
        windowDays: 7,
        runCount: recentRuns.length,
        inputTokens,
        outputTokens,
        reasoningTokens,
        totalTokens: inputTokens + outputTokens + reasoningTokens,
      },
    };
  }
  if (section === 'quota') {
    const connections = new Map(
      store
        .list<Item & { name?: string; kind?: string; enabled?: boolean }>(STORE_TABLES.model_connections)
        .map((c) => [c.id, c]),
    );
    const entries = store
      .list<
        Item & {
          connectionId?: string;
          observedAt?: number;
          blocked?: boolean;
          windows?: Array<{ remaining?: number; resetsAt?: number; minutes?: number }>;
        }
      >(STORE_TABLES.model_connection_quota)
      .map((row) => {
        const conn = connections.get(row.connectionId ?? row.id);
        return {
          connectionId: row.connectionId ?? row.id,
          connectionName: conn?.name ?? row.id,
          kind: conn?.kind,
          blocked: row.blocked === true,
          observedAt: row.observedAt,
          windows: Array.isArray(row.windows)
            ? row.windows.map((w) => ({
                remainingPercent: w.remaining,
                resetsAt: w.resetsAt,
                minutes: w.minutes,
              }))
            : [],
        };
      });
    return {
      section: 'quota',
      tier: 'read_only',
      settingsPath: 'settings/usage',
      available: true,
      current: { connections: entries },
    };
  }
  if (section === 'models') {
    const redacted = bridge?.listModelsRedacted?.();
    return {
      section: 'models',
      tier: 'owner_ui_only',
      settingsPath: 'settings/models',
      available: Boolean(redacted),
      note: 'Read-only redacted catalog (no credentials). To switch this BOT to an existing model/route, call update_bot with selection. To add providers or API keys, call open_settings_link(page="models").',
      ...(redacted ?? { connections: [], routes: [] }),
    };
  }
  if (section === 'mcp') {
    return buildMcpDiscovery(store, run.request.executor.id);
  }
  if (section === 'skills') {
    return buildSkillsDiscovery(store, run.request.executor.id, capabilities?.skills);
  }
  if (section === 'browser') {
    const view = bridge?.getBrowserSettings?.();
    const bot =
      run.request.executor.kind === 'bot'
        ? store.get<StoredBotForSettings & { browserProfile?: unknown }>(STORE_TABLES.bots, run.request.executor.id)
        : undefined;
    return {
      section: 'browser',
      tier: 'owner_ui_only',
      settingsPath: 'settings/mcp/local',
      available: Boolean(view),
      note: 'Built-in browser settings and Profile management are owner-UI controlled. Call open_settings_link(page="browser") to direct the user to Settings -> Local Capabilities -> Built-in Browser.',
      current: view
        ? {
            enabled: view.enabled,
            engine: view.engine,
            allowLocalhost: view.allowLocalhost,
            allowedDomains: view.allowedDomains,
            running: view.running,
            humanTakeover: view.humanTakeover,
            profiles: view.profiles.map((p) => ({
              id: p.id,
              name: p.name,
              color: p.color,
              isDefault: p.isDefault,
              boundExecutorCount: p.boundExecutorCount,
              running: p.running,
            })),
            currentBotProfile: bot?.browserProfile ?? { mode: 'default' },
          }
        : null,
    };
  }
  if (section === 'computer_use') {
    const view = bridge?.getComputerUseSettings?.();
    return {
      section: 'computer_use',
      tier: 'owner_ui_only',
      settingsPath: 'settings/mcp/local?target=local.computerUse',
      available: Boolean(view),
      note: 'Computer Use (macOS desktop GUI automation) is owner-UI controlled. Call open_settings_link({ scope: "settings", page: "browser", target: "local.computerUse" }) to guide the user.',
      current: view ?? null,
    };
  }
  return {
    section: 'places',
    places: searchSettingsPlaces(undefined, 20).map((place) => {
      const en = resolveSettingsPlaceText(place, 'en');
      return {
        id: place.id,
        path: place.path,
        title: en.title,
        policy: place.policy,
        summary: en.summary,
        ...(place.aiSections ? { aiSections: place.aiSections } : {}),
      };
    }),
  };
}
