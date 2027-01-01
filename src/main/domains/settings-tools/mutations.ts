import { HostError, type Data, type Item } from '../../../shared/host';
import { isRunInPrivacyIsolatedProject } from '../../policy/project-privacy';
import {
  ALLOWED_SHORTCUT_IDS,
  findSettingsPlace,
  hasContradictorySleepPreventionPatch,
  isSleepPreventionMode,
  resolveSettingsPlaceText,
  SLEEP_PREVENTION_MODES,
  type DesktopBehavior,
  type DesktopNotificationPreferences,
} from '../../../shared/settings-places';
import { shouldRequireToolApproval } from '../../tools/approval-middleware';
import { executeMcpSettingsUpdate, executeSkillSettingsUpdate } from '../capability-settings-tools';
import { containsSecretCredential } from '../memory-model';
import { parseToolArguments } from '../tool-registry';
import { normalizeOwnerProfileDisplayName, syncOwnerPrincipalDisplayName } from '../user-profile';
import { assertNoSecretFields, assertOwnerSettingsWrite, stripAppearanceVersion, summarizePatchKeys } from './guards';
import {
  APP_SETTINGS_RESET_SPEC,
  APP_SETTINGS_UPDATE_SPEC,
  resetSchema,
  SETTINGS_WRITE_BUDGET,
  TIER0_OWNER_UI_SECTIONS,
  TIER0_OWNER_UI_TARGETS,
  updateSchema,
  type ExecuteSettingsToolDeps,
  type SettingsEffectiveTiming,
  type WritableSettingsSection,
} from './specs';
import { STORE_TABLES } from '../../../shared/store-tables';

const WRITABLE_SETTINGS_SECTIONS: ReadonlySet<string> = new Set<WritableSettingsSection>([
  'appearance',
  'language',
  'notifications',
  'shortcuts',
  'desktop_behavior',
  'user_profile',
  'mcp',
  'skills',
]);

export async function executeAppSettingsReset(deps: ExecuteSettingsToolDeps): Promise<Data> {
  const {
    store,
    execution,
    name,
    input,
    intent,
    nonOwnerRun,
    directApplyAllowed,
    countConfirmedSettingsWrites,
    approve,
    bridge,
    recordControlAction,
  } = deps;
  const run = execution.run;
  const botId = run.request.executor.id;
  const sessionId = typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : undefined;

  const parsed = parseToolArguments(name, resetSchema, input, APP_SETTINGS_RESET_SPEC.inputSchema);
  assertOwnerSettingsWrite(store, run, nonOwnerRun, parsed.section);
  if (countConfirmedSettingsWrites() >= SETTINGS_WRITE_BUDGET) {
    throw new HostError('SETTINGS_WRITE_BUDGET_EXCEEDED', { limit: SETTINGS_WRITE_BUDGET });
  }
  if (parsed.section === 'appearance') {
    if (!bridge?.getAppearance || !bridge?.resetAppearance) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, section: parsed.section });
    }
    const before = bridge.getAppearance();
    if (!directApplyAllowed) {
      await approve(
        name,
        { section: 'appearance', action: 'reset_to_defaults' },
        {
          destinationOverride: 'Settings · Appearance',
          riskLevel: 'low',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    const after = bridge.resetAppearance();
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId,
      sessionId,
      kind: 'app_settings_reset',
      targetId: 'appearance',
      targetName: 'Appearance',
      summary: 'Reset appearance settings to defaults',
      settingsPath: 'settings/appearance',
      beforeSnapshot: stripAppearanceVersion(before.preference),
      afterSnapshot: stripAppearanceVersion(after.preference),
      afterVersion: after.preference.version,
    });
    return {
      ok: true,
      section: 'appearance',
      reset: true,
      effective: 'immediate' satisfies SettingsEffectiveTiming,
      settingsPath: 'settings/appearance',
      applied: after.preference,
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
    };
  }

  if (!bridge?.getDesktopSettings || !bridge?.resetDesktopSection) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, section: parsed.section });
  }
  const before = bridge.getDesktopSettings();
  const settingsPath = parsed.section === 'notifications' ? 'settings/notifications' : 'settings/shortcuts';
  const label = parsed.section === 'notifications' ? 'Notifications' : 'Shortcuts';
  if (!directApplyAllowed) {
    await approve(
      name,
      { section: parsed.section, action: 'reset_to_defaults' },
      {
        destinationOverride: `Settings · ${label}`,
        riskLevel: 'low',
        approvalType: 'settings_action',
      },
    );
  }
  intent();
  const after = bridge.resetDesktopSection(parsed.section, before.version);
  const beforeSnapshot =
    parsed.section === 'notifications'
      ? { notifications: { ...before.notifications } }
      : { shortcuts: { ...before.shortcuts } };
  const controlAction = recordControlAction?.({
    runId: run.id,
    botId,
    sessionId,
    kind: 'app_settings_reset',
    targetId: parsed.section,
    targetName: label,
    summary: `Reset ${parsed.section} to defaults`,
    settingsPath,
    beforeSnapshot,
    afterVersion: after.version,
  });
  return {
    ok: true,
    section: parsed.section,
    reset: true,
    effective: 'immediate' satisfies SettingsEffectiveTiming,
    settingsPath,
    applied: parsed.section === 'notifications' ? after.notifications : after.shortcuts,
    ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
  };
}

export async function executeAppSettingsUpdate(deps: ExecuteSettingsToolDeps): Promise<Data> {
  const {
    store,
    execution,
    name,
    input,
    intent,
    nonOwnerRun,
    directApplyAllowed,
    trustedAutoApprove,
    saveUserProfile,
    countConfirmedSettingsWrites,
    approve,
    bridge,
    capabilities,
    recordControlAction,
  } = deps;
  const run = execution.run;
  const botId = run.request.executor.id;
  const sessionId = typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : undefined;

  const parsed = parseToolArguments(name, updateSchema, input, APP_SETTINGS_UPDATE_SPEC.inputSchema);
  assertNoSecretFields(parsed.patch);

  const normalizedSection = parsed.section.trim();
  const tier0Page = Object.hasOwn(TIER0_OWNER_UI_SECTIONS, normalizedSection)
    ? TIER0_OWNER_UI_SECTIONS[normalizedSection]
    : undefined;
  if (tier0Page) {
    const place = findSettingsPlace(tier0Page);
    const tier0Target = Object.hasOwn(TIER0_OWNER_UI_TARGETS, normalizedSection)
      ? TIER0_OWNER_UI_TARGETS[normalizedSection]
      : undefined;
    throw new HostError('SETTINGS_OWNER_UI_ONLY', {
      section: normalizedSection,
      page: place.id,
      ...(tier0Target ? { target: tier0Target } : {}),
      settingsPath: tier0Target ? `${place.path}?target=${tier0Target}` : place.path,
      reason: `Section "${normalizedSection}" can only be changed directly by the user in Settings (${resolveSettingsPlaceText(place, 'en').title}).`,
      next: tier0Target
        ? `Call open_settings_link({ scope: "settings", page: "${place.id}", target: "${tier0Target}" }) to guide the user directly.`
        : `Call open_settings_link({ scope: "settings", page: "${place.id}" }) to guide the user directly.`,
      suggestedLink: {
        scope: 'settings',
        page: place.id,
        ...(tier0Target ? { target: tier0Target } : {}),
        reason: `Open ${resolveSettingsPlaceText(place, 'en').title} to configure ${normalizedSection}.`,
      },
    });
  }

  if (normalizedSection === 'bot' || normalizedSection === 'bot_model') {
    throw new HostError('INVALID_FIELD', {
      field: 'section',
      value: normalizedSection,
      reason:
        'BOT profile, permissions, compaction, memory review, and model selection have been converged into update_bot. Call update_bot (omitting botId for the current BOT) instead.',
      next: 'Call update_bot with the fields you want to change (omit botId to target the current BOT).',
    });
  }

  if (!WRITABLE_SETTINGS_SECTIONS.has(normalizedSection)) {
    throw new HostError('INVALID_FIELD', {
      field: 'section',
      value: normalizedSection,
      reason:
        'Expected one of: appearance, language, notifications, shortcuts, desktop_behavior, user_profile, mcp, skills (use update_bot for BOT configuration).',
    });
  }

  const section = normalizedSection as WritableSettingsSection;
  assertOwnerSettingsWrite(store, run, nonOwnerRun, section);
  const isReadOnlyMcpProbe = section === 'mcp' && parsed.patch.action === 'test_connection';
  if (!isReadOnlyMcpProbe && countConfirmedSettingsWrites() >= SETTINGS_WRITE_BUDGET) {
    throw new HostError('SETTINGS_WRITE_BUDGET_EXCEEDED', { limit: SETTINGS_WRITE_BUDGET });
  }

  const patch = parsed.patch;
  if (Object.keys(patch).length === 0) {
    throw new HostError('INVALID_FIELD', {
      field: 'patch',
      reason: 'Patch must include at least one field to change.',
    });
  }

  if (section === 'user_profile') {
    const preparedProjectId =
      typeof execution.prepared?.metadata?.projectId === 'string' && execution.prepared.metadata.projectId.trim()
        ? execution.prepared.metadata.projectId.trim()
        : undefined;
    if (isRunInPrivacyIsolatedProject(store, run, preparedProjectId)) {
      throw new HostError('PRIVACY_ISOLATED_PROJECT', {
        section: 'user_profile',
        reason: 'Global user profile cannot be modified inside a privacy-isolated project.',
      });
    }
    const allowedKeys = new Set(['displayName', 'text']);
    for (const key of Object.keys(patch)) {
      if (!allowedKeys.has(key)) throw new HostError('INVALID_FIELD', { field: `patch.${key}` });
    }
    const hasDisplayName = Object.hasOwn(patch, 'displayName') && patch.displayName !== undefined;
    const hasText = Object.hasOwn(patch, 'text') && patch.text !== undefined;
    if (!hasDisplayName && !hasText) {
      throw new HostError('INVALID_FIELD', { field: 'patch', reason: 'Expected displayName or text.' });
    }

    const existing = store.get<Item & { version?: number; displayName?: string; text?: string }>(
      STORE_TABLES.global_user_profile,
      'owner',
    );
    const prevVersion = existing?.version ?? 0;
    const prevDisplayName = typeof existing?.displayName === 'string' ? existing.displayName : '';
    const prevText = typeof existing?.text === 'string' ? existing.text : '';

    const nextDisplayName = hasDisplayName
      ? normalizeOwnerProfileDisplayName(patch.displayName, 'patch.displayName')
      : prevDisplayName;

    let nextText = prevText;
    if (hasText) {
      if (typeof patch.text !== 'string') {
        throw new HostError('INVALID_FIELD', { field: 'patch.text', reason: 'Expected string.' });
      }
      nextText = patch.text.trim();
      const bytes = Buffer.byteLength(nextText, 'utf8');
      if (bytes > 2048) {
        throw new HostError('USER_PROFILE_BUDGET_EXCEEDED', { bytes, maxBytes: 2048 });
      }
      if (containsSecretCredential(nextText)) {
        throw new HostError('SETTINGS_SECRET_FIELD_FORBIDDEN', {
          field: 'patch.text',
          reason: 'Global user profile must not contain API keys, tokens, or credentials.',
        });
      }
    }

    const bytes = Buffer.byteLength(nextText, 'utf8');
    if (!directApplyAllowed) {
      await approve(
        name,
        {
          section,
          ...(hasDisplayName ? { displayName: nextDisplayName } : {}),
          ...(hasText ? { textPreview: nextText.slice(0, 240) } : {}),
        },
        {
          destinationOverride: 'Global User Profile',
          riskLevel: 'low',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    const savePayload: { displayName?: string; text?: string; expectedVersion?: number } = {
      expectedVersion: prevVersion,
      ...(hasDisplayName ? { displayName: nextDisplayName } : {}),
      ...(hasText ? { text: nextText } : {}),
    };
    const saved = saveUserProfile
      ? saveUserProfile(savePayload)
      : store.transaction(() => {
          const ts = Date.now();
          const put = store.put<
            Item & { id: 'owner'; version: number; displayName: string; text: string; updatedAt: number }
          >(STORE_TABLES.global_user_profile, {
            id: 'owner',
            version: prevVersion + 1,
            displayName: nextDisplayName,
            text: nextText,
            updatedAt: ts,
          });
          if (hasDisplayName) {
            syncOwnerPrincipalDisplayName(store, nextDisplayName, ts);
          }
          return put;
        });
    const nameSummary = nextDisplayName ? `Updated display name to "${nextDisplayName}"` : 'Cleared display name';
    const textSummary = nextText ? `Updated global user profile (${bytes} B)` : 'Cleared global user profile';
    const summary =
      hasDisplayName && hasText
        ? `${nameSummary} and ${textSummary.charAt(0).toLowerCase()}${textSummary.slice(1)}`
        : hasDisplayName
          ? nameSummary
          : textSummary;
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId,
      sessionId,
      kind: 'user_profile_update',
      targetId: 'owner',
      targetName: 'Global User Profile',
      summary,
      beforeSnapshot: { displayName: prevDisplayName, text: prevText },
      afterSnapshot: { displayName: nextDisplayName, text: nextText },
      afterVersion: saved.version,
    });
    return {
      ok: true,
      section,
      effective: 'next_turn' satisfies SettingsEffectiveTiming,
      applied: { displayName: nextDisplayName, text: nextText, bytes },
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
    };
  }

  if (section === 'mcp') {
    return executeMcpSettingsUpdate({
      store,
      mcp: capabilities?.mcp,
      skills: capabilities?.skills,
      bindMcpServer: capabilities?.bindMcpServer,
      unbindMcpServer: capabilities?.unbindMcpServer,
      runId: run.id,
      botId,
      sessionId,
      section: 'mcp',
      patch,
      directApplyAllowed,
      trustedAutoApprove,
      intent,
      approve,
      recordControlAction,
    });
  }

  if (section === 'skills') {
    return executeSkillSettingsUpdate({
      store,
      mcp: capabilities?.mcp,
      skills: capabilities?.skills,
      bindMcpServer: capabilities?.bindMcpServer,
      unbindMcpServer: capabilities?.unbindMcpServer,
      runId: run.id,
      botId,
      sessionId,
      section: 'skills',
      patch,
      directApplyAllowed,
      trustedAutoApprove,
      intent,
      approve,
      recordControlAction,
    });
  }

  if (section === 'appearance') {
    if (!bridge?.getAppearance || !bridge?.updateAppearance) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, section });
    }
    const before = bridge.getAppearance();
    if (!directApplyAllowed) {
      await approve(
        name,
        { section, patch },
        {
          destinationOverride: 'Settings · Appearance',
          riskLevel: 'low',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    const after = bridge.updateAppearance(patch);
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId,
      sessionId,
      kind: 'app_settings_update',
      targetId: 'appearance',
      targetName: 'Appearance',
      summary: `Updated ${summarizePatchKeys('appearance', patch)}`,
      settingsPath: 'settings/appearance',
      beforeSnapshot: stripAppearanceVersion(before.preference),
      afterSnapshot: stripAppearanceVersion(after.preference),
      afterVersion: after.preference.version,
    });
    return {
      ok: true,
      section,
      effective: 'immediate' satisfies SettingsEffectiveTiming,
      settingsPath: 'settings/appearance',
      applied: patch,
      current: after.preference,
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
    };
  }

  if (section === 'language') {
    if (!bridge?.getDesktopSettings || !bridge?.setLanguage) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, section });
    }
    const allowedKeys = new Set(['language']);
    for (const key of Object.keys(patch)) {
      if (!allowedKeys.has(key)) throw new HostError('INVALID_FIELD', { field: `patch.${key}` });
    }
    const nextLang = patch.language;
    if (nextLang !== 'en' && nextLang !== 'zh-CN') {
      throw new HostError('INVALID_FIELD', { field: 'patch.language', reason: 'Expected "en" or "zh-CN".' });
    }
    const before = bridge.getDesktopSettings();
    if (!directApplyAllowed) {
      await approve(
        name,
        { section, patch: { language: nextLang } },
        {
          destinationOverride: 'Settings · General',
          riskLevel: 'low',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    const after = bridge.setLanguage(nextLang, before.version);
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId,
      sessionId,
      kind: 'app_settings_update',
      targetId: 'language',
      targetName: 'Language',
      summary:
        nextLang === 'zh-CN'
          ? 'Switched interface language to Simplified Chinese'
          : 'Switched interface language to English',
      settingsPath: 'settings/general',
      beforeSnapshot: { language: before.effectiveLanguage },
      afterVersion: after.version,
    });
    return {
      ok: true,
      section,
      effective: 'immediate' satisfies SettingsEffectiveTiming,
      settingsPath: 'settings/general',
      applied: { language: nextLang },
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
    };
  }

  if (section === 'notifications') {
    if (!bridge?.getDesktopSettings || !bridge?.updateNotifications) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, section });
    }
    const allowedKeys = new Set(['approval', 'completion', 'failure', 'sound', 'summarize']);
    const cleanPatch: Partial<DesktopNotificationPreferences> = {};
    for (const [key, val] of Object.entries(patch)) {
      if (!allowedKeys.has(key)) throw new HostError('INVALID_FIELD', { field: `patch.${key}` });
      if (typeof val !== 'boolean') {
        throw new HostError('INVALID_FIELD', { field: `patch.${key}`, reason: 'Expected boolean.' });
      }
      cleanPatch[key as keyof DesktopNotificationPreferences] = val;
    }
    const before = bridge.getDesktopSettings();
    if (!directApplyAllowed) {
      await approve(
        name,
        { section, patch: cleanPatch },
        {
          destinationOverride: 'Settings · Notifications',
          riskLevel: 'low',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    const after = bridge.updateNotifications(cleanPatch, before.version);
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId,
      sessionId,
      kind: 'app_settings_update',
      targetId: 'notifications',
      targetName: 'Notifications',
      summary: `Updated ${summarizePatchKeys('notifications', cleanPatch as Data)}`,
      settingsPath: 'settings/notifications',
      beforeSnapshot: { notifications: { ...before.notifications } },
      afterVersion: after.version,
    });
    return {
      ok: true,
      section,
      effective: 'immediate' satisfies SettingsEffectiveTiming,
      settingsPath: 'settings/notifications',
      applied: cleanPatch,
      current: after.notifications,
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
    };
  }

  if (section === 'shortcuts') {
    if (!bridge?.getDesktopSettings || !bridge?.updateShortcuts) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, section });
    }
    const cleanPatch: Record<string, string | null> = {};
    for (const [key, val] of Object.entries(patch)) {
      if (!ALLOWED_SHORTCUT_IDS.has(key)) {
        throw new HostError('INVALID_FIELD', {
          field: `patch.${key}`,
          reason: `Allowed shortcut keys: ${[...ALLOWED_SHORTCUT_IDS].join(', ')}`,
        });
      }
      if (val === null) {
        cleanPatch[key] = null;
      } else if (typeof val === 'string' && val.trim().length > 0 && val.trim().length <= 40) {
        cleanPatch[key] = val.trim();
      } else {
        throw new HostError('INVALID_FIELD', {
          field: `patch.${key}`,
          reason: 'Expected non-empty shortcut string (<=40 chars) or null.',
        });
      }
    }
    const before = bridge.getDesktopSettings();
    if (!directApplyAllowed) {
      await approve(
        name,
        { section, patch: cleanPatch },
        {
          destinationOverride: 'Settings · Shortcuts',
          riskLevel: 'low',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    const after = bridge.updateShortcuts(cleanPatch, true, before.version);
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId,
      sessionId,
      kind: 'app_settings_update',
      targetId: 'shortcuts',
      targetName: 'Shortcuts',
      summary: `Updated ${summarizePatchKeys('shortcuts', cleanPatch)}`,
      settingsPath: 'settings/shortcuts',
      beforeSnapshot: { shortcuts: { ...before.shortcuts } },
      afterVersion: after.version,
    });
    return {
      ok: true,
      section,
      effective: 'immediate' satisfies SettingsEffectiveTiming,
      settingsPath: 'settings/shortcuts',
      applied: cleanPatch,
      current: after.shortcuts,
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
    };
  }

  if (section === 'desktop_behavior') {
    if (!bridge?.getDesktopSettings || !bridge?.updateBehavior) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, section });
    }
    const allowedKeys = new Set([
      'keepRunningInBackground',
      'sleepPreventionMode',
      'preventSleepDuringRuns',
      'backgroundPreCompaction',
      'idleSessionAutoArchive',
    ]);
    const cleanPatch: Partial<DesktopBehavior> = {};
    for (const [key, val] of Object.entries(patch)) {
      if (!allowedKeys.has(key)) throw new HostError('INVALID_FIELD', { field: `patch.${key}` });
      if (key === 'sleepPreventionMode') {
        if (!isSleepPreventionMode(val)) {
          throw new HostError('INVALID_FIELD', {
            field: 'patch.sleepPreventionMode',
            reason: `Expected one of: ${SLEEP_PREVENTION_MODES.join(', ')}.`,
          });
        }
        cleanPatch.sleepPreventionMode = val;
        continue;
      }
      if (typeof val !== 'boolean') {
        throw new HostError('INVALID_FIELD', { field: `patch.${key}`, reason: 'Expected boolean.' });
      }
      if (key === 'keepRunningInBackground') cleanPatch.keepRunningInBackground = val;
      else if (key === 'preventSleepDuringRuns') cleanPatch.preventSleepDuringRuns = val;
      else if (key === 'backgroundPreCompaction') cleanPatch.backgroundPreCompaction = val;
      else if (key === 'idleSessionAutoArchive') cleanPatch.idleSessionAutoArchive = val;
    }
    if (hasContradictorySleepPreventionPatch(cleanPatch)) {
      throw new HostError('INVALID_FIELD', {
        field: 'patch.sleepPreventionMode',
        reason: 'sleepPreventionMode conflicts with preventSleepDuringRuns.',
      });
    }
    const before = bridge.getDesktopSettings();
    if (shouldRequireToolApproval({ approvalTier: 'L2_confirm', trustedAutoApprove })) {
      await approve(
        name,
        { section, patch: cleanPatch },
        {
          destinationOverride: 'Settings · Desktop Behavior',
          riskLevel: 'medium',
          approvalType: 'settings_action',
        },
      );
    }
    intent();
    const after = bridge.updateBehavior(cleanPatch, before.version);
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId,
      sessionId,
      kind: 'app_settings_update',
      targetId: 'desktop_behavior',
      targetName: 'Desktop Behavior',
      summary: `Updated ${summarizePatchKeys('desktop_behavior', cleanPatch as Data)}`,
      settingsPath: 'settings/general',
      beforeSnapshot: { behavior: { ...before.behavior } },
      afterVersion: after.version,
    });
    return {
      ok: true,
      section,
      effective: 'immediate' satisfies SettingsEffectiveTiming,
      settingsPath: 'settings/general',
      applied: cleanPatch,
      current: after.behavior,
      ...(controlAction ? { controlActionId: controlAction.id } : {}),
    };
  }

  throw new HostError('INVALID_FIELD', {
    field: 'section',
    value: section,
    reason: 'Unsupported settings section.',
  });
}
