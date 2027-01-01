import { HostError, type Data, type Item, type Store } from '../../../shared/host';
import type { DesktopBehavior } from '../../../shared/settings-places';
import type { createBotGroups } from '../bot-groups';
import { restoreBotLifecycleControlAction } from '../bot-lifecycle-tools';
import type { Bots } from '../bots';
import { restoreMcpControlAction, restoreSkillControlAction } from '../capability-settings-tools';
import type { ControlActionHooks } from '../control-actions';
import { restoreFlowUpdateControlAction } from '../flow-lifecycle-tools';
import type { Flows } from '../flows';
import type { createMcp } from '../mcp';
import type { Memories } from '../memory';
import { restoreSessionControlAction } from '../session-tools';
import type { SettingsBridge } from '../settings-tools';
import { restoreSkillLifecycleControlAction } from '../skill-lifecycle-tools';
import type { createSkills } from '../skills';
import { STORE_TABLES } from '../../../shared/store-tables';

export interface ControlRestorerDeps {
  store: Store;
  dataRoot?: string;
  memory: Memories;
  bots: Bots;
  botGroups: ReturnType<typeof createBotGroups>;
  flows: Flows;
  skills: ReturnType<typeof createSkills>;
  mcp: ReturnType<typeof createMcp>;
  getSettingsBridge: () => SettingsBridge | undefined;
  bindMcpServer: (input: Data) => Data;
  unbindMcpServer: (input: Data) => Data;
  onScheduleChanged: (scheduleId: string, exemptRunId?: string) => void;
}

/**
 * Builds the declarative Undo restorer hooks for `createControlActions`, keeping
 * `domains/index.ts` free of per-domain restoration logic.
 */
export function createControlActionRestorerHooks(deps: ControlRestorerDeps): ControlActionHooks {
  const {
    store,
    dataRoot,
    memory,
    bots,
    botGroups,
    flows,
    skills,
    mcp,
    getSettingsBridge,
    bindMcpServer,
    unbindMcpServer,
    onScheduleChanged,
  } = deps;

  return {
    onScheduleChanged,
    restoreMemory: (botId, memoryId, expectedVersion) => {
      memory.restoreEffective(botId, memoryId, expectedVersion);
    },
    undoDirectMemory: (botId, memoryId, expectedVersion, beforeSnapshot) => {
      memory.undoDirectSave(botId, memoryId, expectedVersion, beforeSnapshot);
    },
    restoreUserProfile: (beforeSnapshot, expectedVersion) => {
      memory.restoreUserProfile(beforeSnapshot, expectedVersion);
    },
    restoreSessionLifecycle: (kind, targetId, beforeSnapshot, expectedVersion) => {
      restoreSessionControlAction(store, kind, targetId, beforeSnapshot, expectedVersion);
    },
    restoreAppearance: (beforeSnapshot, expectedAfterSnapshot) => {
      const settingsBridge = getSettingsBridge();
      if (!settingsBridge?.getAppearance || !settingsBridge?.updateAppearance) {
        throw new HostError('CONTROL_ACTION_UNSUPPORTED');
      }
      if (expectedAfterSnapshot) {
        const currentPref = settingsBridge.getAppearance().preference;
        const { version: _ignored, ...currentWithoutVersion } = currentPref;
        if (JSON.stringify(currentWithoutVersion) !== JSON.stringify(expectedAfterSnapshot)) {
          throw new HostError('CONTROL_ACTION_STALE', {
            reason: 'Appearance settings were modified again and cannot be undone here.',
          });
        }
      }
      settingsBridge.updateAppearance(beforeSnapshot);
    },
    restoreDesktopSettings: (section, beforeSnapshot, expectedVersion) => {
      const settingsBridge = getSettingsBridge();
      if (!settingsBridge) throw new HostError('CONTROL_ACTION_UNSUPPORTED');
      if (section === 'language' && settingsBridge.setLanguage) {
        const prevLang = beforeSnapshot.language;
        if (prevLang !== 'en' && prevLang !== 'zh-CN') throw new HostError('CONTROL_ACTION_STALE');
        settingsBridge.setLanguage(prevLang, expectedVersion);
        return;
      }
      if (section === 'notifications' && settingsBridge.updateNotifications) {
        const prev = beforeSnapshot.notifications;
        if (!prev || typeof prev !== 'object') throw new HostError('CONTROL_ACTION_STALE');
        settingsBridge.updateNotifications(prev as Record<string, boolean>, expectedVersion);
        return;
      }
      if (section === 'shortcuts' && settingsBridge.updateShortcuts) {
        const prev = beforeSnapshot.shortcuts;
        if (!prev || typeof prev !== 'object' || Array.isArray(prev)) throw new HostError('CONTROL_ACTION_STALE');
        settingsBridge.updateShortcuts(prev as Record<string, unknown>, false, expectedVersion);
        return;
      }
      if (section === 'desktop_behavior' && settingsBridge.updateBehavior) {
        const prev = beforeSnapshot.behavior;
        if (!prev || typeof prev !== 'object') throw new HostError('CONTROL_ACTION_STALE');
        settingsBridge.updateBehavior(prev as Partial<DesktopBehavior>, expectedVersion);
        return;
      }
      throw new HostError('CONTROL_ACTION_UNSUPPORTED');
    },
    // Retained for backward-compatible undo of pre-convergence `bot_settings_update` records in persisted ledgers.
    restoreBotSettings: (botId, beforeSnapshot, expectedVersion) => {
      const current = bots.get(botId) as Data & { version: number; name: string; role: string };
      if (current.version !== expectedVersion) {
        throw new HostError('VERSION_CONFLICT');
      }
      const nextPayload: Data = {
        id: botId,
        expectedVersion,
        name: typeof beforeSnapshot.name === 'string' ? beforeSnapshot.name : current.name,
        role: current.role,
      };
      if (Object.hasOwn(beforeSnapshot, 'summary')) {
        nextPayload.summary = typeof beforeSnapshot.summary === 'string' ? beforeSnapshot.summary : '';
      }
      if (Object.hasOwn(beforeSnapshot, 'permissionPolicy')) {
        nextPayload.permissionPolicy = beforeSnapshot.permissionPolicy;
      }
      if (Object.hasOwn(beforeSnapshot, 'allowShell')) {
        nextPayload.allowShell = beforeSnapshot.allowShell === true;
      }
      if (Object.hasOwn(beforeSnapshot, 'autoCompactThreshold')) {
        nextPayload.autoCompactThreshold =
          typeof beforeSnapshot.autoCompactThreshold === 'number' ? beforeSnapshot.autoCompactThreshold : null;
      }
      if (Object.hasOwn(beforeSnapshot, 'selection')) {
        nextPayload.selection = beforeSnapshot.selection ?? undefined;
      }
      bots.handlers['bots.save'](nextPayload);
      if (
        Object.hasOwn(beforeSnapshot, 'memoryReviewEnabled') ||
        Object.hasOwn(beforeSnapshot, 'memoryReviewCadence')
      ) {
        const currentReview = store.get<Item & { version?: number; enabled?: boolean; cadence?: string }>(
          STORE_TABLES.memory_review_settings,
          botId,
        );
        if (currentReview) {
          store.put(STORE_TABLES.memory_review_settings, {
            ...currentReview,
            version: (currentReview.version ?? 0) + 1,
            ...(typeof beforeSnapshot.memoryReviewEnabled === 'boolean'
              ? { enabled: beforeSnapshot.memoryReviewEnabled }
              : {}),
            ...(typeof beforeSnapshot.memoryReviewCadence === 'string'
              ? { cadence: beforeSnapshot.memoryReviewCadence }
              : {}),
          });
        }
      }
    },
    restoreMcpSettings: (serverId, beforeSnapshot, expectedVersion) => {
      restoreMcpControlAction(
        { store, mcp, bindMcpServer, unbindMcpServer },
        serverId,
        beforeSnapshot,
        expectedVersion,
      );
    },
    restoreSkillSettings: (skillId, beforeSnapshot, expectedVersion) => {
      restoreSkillControlAction({ store, skills }, skillId, beforeSnapshot, expectedVersion);
    },
    restoreBotLifecycle: (kind, targetId, beforeSnapshot, expectedVersion) => {
      restoreBotLifecycleControlAction({
        store,
        bots,
        botGroups,
        kind,
        targetId,
        beforeSnapshot,
        afterVersion: expectedVersion,
        onScheduleChanged: (scheduleId) => onScheduleChanged(scheduleId),
      });
    },
    restoreSkillLifecycle: (kind, targetId, beforeSnapshot, expectedVersion) => {
      restoreSkillLifecycleControlAction({
        store,
        skills,
        kind,
        targetId,
        beforeSnapshot,
        afterVersion: expectedVersion,
        dataRoot,
      });
    },
    restoreFlowUpdate: (targetId, beforeSnapshot, expectedVersion) => {
      restoreFlowUpdateControlAction({
        store,
        flows,
        skills,
        targetId,
        beforeSnapshot,
        afterVersion: expectedVersion,
      });
    },
  };
}
