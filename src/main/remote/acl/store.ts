import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  ApprovalAuthority,
  BotGrantMode,
  DelegatedEntityManagementGrants,
  FlowGrantMode,
  GroupGrantMode,
  MemoryAccessMode,
  ProjectConversationMode,
  ProjectGrantMode,
  ProjectGrantScope,
  ShellAccessMode,
  SkillAccessMode,
} from '@tidehand/remote-protocol';
import { HostError, type Item, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { assertPrivacyIsolatedSharingAllowed } from '../../policy/project-privacy';
import { normalizeProjectRelPath } from '../../policy/project-scope';
import { sanitizeUserDisplayName, syncProfileDisplayNameFromOwner } from '../../policy/user-profile-policy';
import {
  buildFailClosedPolicy,
  buildPresetPrincipalPolicy,
  isValidPrincipalPolicy,
  MAX_PROJECT_EXCLUDED_SUBDIRS,
  OWNER_PRINCIPAL_ID,
  type PrincipalAclPolicy,
  type PrincipalUsageSnapshot,
  REMOTE_PRINCIPALS_TABLE,
  type SavePrincipalInput,
  VALID_APPROVAL_AUTHORITIES,
  VALID_BOT_MODES,
  VALID_FLOW_MODES,
  VALID_GROUP_MODES,
  VALID_MEMORY_ACCESS,
  VALID_PRESETS,
  VALID_PROJECT_CONVERSATION_MODES,
  VALID_PROJECT_MODES,
  VALID_SHELL_ACCESS,
  VALID_SKILL_ACCESS,
} from './types';

function sanitizeProjectExcludedSubdirs(raw: unknown, strict: boolean): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    if (strict) throw new HostError('INVALID_INPUT', { field: 'projects.scopes.excludedSubdirs' });
    return [];
  }
  const caseFold = process.platform === 'darwin' || process.platform === 'win32';
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      if (strict) throw new HostError('INVALID_INPUT', { field: 'projects.scopes.excludedSubdirs' });
      continue;
    }
    const trimmed = entry.trim();
    if (
      !trimmed ||
      trimmed.includes('\0') ||
      trimmed.startsWith('/') ||
      trimmed.startsWith('\\') ||
      /^[a-zA-Z]:/.test(trimmed)
    ) {
      if (strict) throw new HostError('INVALID_INPUT', { field: 'projects.scopes.excludedSubdirs' });
      continue;
    }
    const normalized = normalizeProjectRelPath(trimmed);
    const segments = normalized.split('/');
    if (!normalized || segments.some((seg) => !seg || seg === '.' || seg === '..')) {
      if (strict) throw new HostError('INVALID_INPUT', { field: 'projects.scopes.excludedSubdirs' });
      continue;
    }
    const dedupKey = caseFold ? normalized.toLowerCase() : normalized;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    result.push(normalized);
    if (result.length >= MAX_PROJECT_EXCLUDED_SUBDIRS) break;
  }
  return result;
}

function sanitizeProjectScopes(
  rawScopes: Record<string, ProjectGrantScope> | undefined,
  activeGrants: Readonly<Record<string, ProjectGrantMode>>,
  strict: boolean,
): Record<string, ProjectGrantScope> {
  if (!rawScopes || typeof rawScopes !== 'object' || Array.isArray(rawScopes)) return {};
  const scopes: Record<string, ProjectGrantScope> = {};
  for (const [rawProjectId, rawScope] of Object.entries(rawScopes)) {
    const projectId = rawProjectId.trim();
    if (!projectId || !activeGrants[projectId] || activeGrants[projectId] === 'none') continue;
    if (!rawScope || typeof rawScope !== 'object' || Array.isArray(rawScope)) {
      if (strict) throw new HostError('INVALID_INPUT', { field: 'projects.scopes' });
      continue;
    }
    const excludedSubdirs = sanitizeProjectExcludedSubdirs(rawScope.excludedSubdirs, strict);
    let conversationMode: ProjectConversationMode | undefined;
    if (rawScope.conversationMode !== undefined) {
      if (!VALID_PROJECT_CONVERSATION_MODES.has(rawScope.conversationMode)) {
        if (strict) throw new HostError('INVALID_INPUT', { field: 'projects.scopes.conversationMode' });
      } else {
        conversationMode = rawScope.conversationMode;
      }
    }
    const entry: ProjectGrantScope = {};
    if (excludedSubdirs.length > 0) entry.excludedSubdirs = excludedSubdirs;
    if (conversationMode) entry.conversationMode = conversationMode;
    if (entry.excludedSubdirs || entry.conversationMode) {
      scopes[projectId] = entry;
    }
  }
  return scopes;
}

export function defaultReadUsageFromStore(
  store: Store,
  principalId: string,
  localDay: string,
  monthPrefix: string,
): PrincipalUsageSnapshot {
  const db = (store as Store & { db?: DatabaseSync }).db;
  if (!db) return { dailyTokens: 0, monthlyUsd: 0 };
  try {
    const dayRow = db
      .prepare(
        'SELECT COALESCE(SUM(total_tokens), 0) AS total FROM usage_ledger WHERE principal_id = ? AND local_day = ?',
      )
      .get(principalId, localDay) as { total?: number } | undefined;
    const monthRow = db
      .prepare(
        "SELECT COALESCE(SUM(cost_usd), 0) AS total FROM usage_ledger WHERE principal_id = ? AND local_day LIKE ? AND cost_kind = 'actual_estimate'",
      )
      .get(principalId, `${monthPrefix}%`) as { total?: number } | undefined;
    return {
      dailyTokens: Number(dayRow?.total ?? 0),
      monthlyUsd: Number(monthRow?.total ?? 0),
    };
  } catch {
    return { dailyTokens: 0, monthlyUsd: 0 };
  }
}

/**
 * Persistent Host ACL policy store (`remote_principals`) with optimistic locking
 * and strict Fail-Closed resolution for non-owner principals.
 */
export function createRemoteAclStore(store: Store, now: () => number = Date.now) {
  function ensureOwnerPrincipal(): PrincipalAclPolicy {
    const existing = store.get<PrincipalAclPolicy>(REMOTE_PRINCIPALS_TABLE, OWNER_PRINCIPAL_ID);
    if (existing && isValidPrincipalPolicy(existing) && existing.preset === 'owner') {
      return existing;
    }
    const created = buildPresetPrincipalPolicy('owner', OWNER_PRINCIPAL_ID, 'Owner', now(), 1);
    return store.put<PrincipalAclPolicy>(REMOTE_PRINCIPALS_TABLE, created);
  }

  function resolvePolicy(principalId?: string): PrincipalAclPolicy {
    if (!principalId || principalId === OWNER_PRINCIPAL_ID) {
      const existing = store.get<PrincipalAclPolicy>(REMOTE_PRINCIPALS_TABLE, OWNER_PRINCIPAL_ID);
      if (existing && isValidPrincipalPolicy(existing) && existing.preset === 'owner') {
        return existing;
      }
      return buildPresetPrincipalPolicy('owner', OWNER_PRINCIPAL_ID, 'Owner', 0, 1);
    }
    const raw = store.get<Item>(REMOTE_PRINCIPALS_TABLE, principalId);
    if (!isValidPrincipalPolicy(raw)) {
      return buildFailClosedPolicy(principalId);
    }
    // Non-owner IDs may never elevate themselves to 'owner' preset even if DB row was edited.
    if (raw.preset === 'owner') {
      return buildFailClosedPolicy(principalId);
    }
    return raw;
  }

  function getPrincipal(principalId: string): PrincipalAclPolicy | undefined {
    const raw = store.get<Item>(REMOTE_PRINCIPALS_TABLE, principalId);
    if (!isValidPrincipalPolicy(raw)) return undefined;
    return raw;
  }

  function listPrincipals(): PrincipalAclPolicy[] {
    const owner = ensureOwnerPrincipal();
    const rows = store
      .list<Item>(REMOTE_PRINCIPALS_TABLE)
      .filter(isValidPrincipalPolicy)
      .filter((row) => row.id !== OWNER_PRINCIPAL_ID)
      .sort((a, b) => a.createdAt - b.createdAt);
    return [owner, ...rows];
  }

  function savePrincipal(input: SavePrincipalInput): PrincipalAclPolicy {
    const displayName = typeof input.displayName === 'string' ? input.displayName.trim().slice(0, 64) : '';
    if (!displayName) throw new HostError('INVALID_INPUT', { field: 'displayName' });
    if (!VALID_PRESETS.has(input.preset)) throw new HostError('INVALID_INPUT', { field: 'preset' });

    return store.transaction(() => {
      const requestedId = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : undefined;
      if (requestedId === OWNER_PRINCIPAL_ID || input.preset === 'owner') {
        if (requestedId && requestedId !== OWNER_PRINCIPAL_ID) {
          throw new HostError('INVALID_INPUT', { field: 'preset' });
        }
        const existing = ensureOwnerPrincipal();
        if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
          throw new HostError('VERSION_CONFLICT');
        }
        const ts = now();
        let safeOwnerName: string;
        try {
          safeOwnerName = sanitizeUserDisplayName(displayName, { field: 'displayName', allowEmpty: false });
        } catch (err) {
          if (err instanceof HostError && err.code === 'SETTINGS_SECRET_FIELD_FORBIDDEN') throw err;
          throw new HostError('INVALID_INPUT', { field: 'displayName' });
        }
        const next: PrincipalAclPolicy = {
          ...existing,
          displayName: safeOwnerName,
          version: existing.version + 1,
          updatedAt: ts,
        };
        const savedOwner = store.put<PrincipalAclPolicy>(REMOTE_PRINCIPALS_TABLE, next);
        syncProfileDisplayNameFromOwner(store, safeOwnerName, ts);
        return savedOwner;
      }

      const existing = requestedId ? store.get<PrincipalAclPolicy>(REMOTE_PRINCIPALS_TABLE, requestedId) : undefined;
      if (requestedId && existing && !isValidPrincipalPolicy(existing)) {
        throw new HostError('INVALID_INPUT');
      }
      if (existing && input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
        throw new HostError('VERSION_CONFLICT');
      }

      const ts = now();
      const targetId = existing?.id ?? requestedId ?? `member:${randomUUID()}`;
      const base = buildPresetPrincipalPolicy(input.preset, targetId, displayName, existing?.createdAt ?? ts);

      const botGrants: Record<string, BotGrantMode> = {};
      const rawBotGrants = input.bots?.grants ?? existing?.bots.grants ?? {};
      for (const [botId, mode] of Object.entries(rawBotGrants)) {
        if (typeof botId === 'string' && botId.trim() && VALID_BOT_MODES.has(mode) && mode !== 'none') {
          botGrants[botId.trim()] = mode;
        }
      }

      const flowGrants: Record<string, FlowGrantMode> = {};
      const rawFlowGrants = input.flows?.grants ?? existing?.flows.grants ?? {};
      for (const [flowId, mode] of Object.entries(rawFlowGrants)) {
        if (typeof flowId === 'string' && flowId.trim() && VALID_FLOW_MODES.has(mode) && mode !== 'none') {
          flowGrants[flowId.trim()] = mode;
        }
      }

      const groupGrants: Record<string, GroupGrantMode> = {};
      const rawGroupGrants = input.groups?.grants ?? existing?.groups?.grants ?? {};
      for (const [groupChatId, mode] of Object.entries(rawGroupGrants)) {
        if (typeof groupChatId === 'string' && groupChatId.trim() && VALID_GROUP_MODES.has(mode) && mode !== 'none') {
          groupGrants[groupChatId.trim()] = mode;
        }
      }

      const rawCaps = input.capabilities ?? {};
      const hasInputEntityManagement = Object.hasOwn(rawCaps, 'entityManagement');
      const rawEntityMgmt = hasInputEntityManagement
        ? rawCaps.entityManagement
        : existing?.capabilities.entityManagement;
      const entityManagement: DelegatedEntityManagementGrants | undefined =
        rawEntityMgmt && typeof rawEntityMgmt === 'object' && !Array.isArray(rawEntityMgmt)
          ? (() => {
              const cleaned: DelegatedEntityManagementGrants = {};
              if (rawEntityMgmt.flows === true) cleaned.flows = true;
              if (rawEntityMgmt.schedules === true) cleaned.schedules = true;
              if (rawEntityMgmt.projects === true) cleaned.projects = true;
              if (rawEntityMgmt.groups === true) cleaned.groups = true;
              return Object.keys(cleaned).length > 0 ? cleaned : undefined;
            })()
          : undefined;

      const allowProjectManageGrant = entityManagement?.projects === true;
      const projectGrants: Record<string, ProjectGrantMode> = {};
      const rawProjectGrants = input.projects?.grants ?? existing?.projects?.grants ?? {};
      for (const [projectId, mode] of Object.entries(rawProjectGrants)) {
        if (
          typeof projectId === 'string' &&
          projectId.trim() &&
          VALID_PROJECT_MODES.has(mode) &&
          mode !== 'none' &&
          (mode !== 'manage' || allowProjectManageGrant)
        ) {
          projectGrants[projectId.trim()] = mode;
        }
      }

      // Fence 7: block sharing any privacyIsolated Project unless explicitly confirmed by the Owner.
      assertPrivacyIsolatedSharingAllowed(store, {
        previousGrants: existing?.projects?.grants,
        previousDefaultMode: existing?.projects?.defaultMode,
        nextGrants: input.projects?.grants ?? projectGrants,
        nextDefaultMode: input.projects?.defaultMode ?? 'none',
        confirmSharePrivacyIsolated: input.confirmSharePrivacyIsolated === true,
      });

      const hasInputProjectScopes = input.projects !== undefined && Object.hasOwn(input.projects, 'scopes');
      const projectScopes = sanitizeProjectScopes(
        hasInputProjectScopes ? input.projects?.scopes : existing?.projects?.scopes,
        projectGrants,
        hasInputProjectScopes,
      );

      const approvalAuthority: ApprovalAuthority =
        rawCaps.approvalAuthority &&
        VALID_APPROVAL_AUTHORITIES.has(rawCaps.approvalAuthority) &&
        rawCaps.approvalAuthority !== 'owner_full'
          ? rawCaps.approvalAuthority
          : existing && input.preset === existing.preset && !Object.hasOwn(rawCaps, 'approvalAuthority')
            ? existing.capabilities.approvalAuthority
            : base.capabilities.approvalAuthority;

      const memoryAccess: MemoryAccessMode =
        rawCaps.memoryAccess && VALID_MEMORY_ACCESS.has(rawCaps.memoryAccess)
          ? rawCaps.memoryAccess
          : existing && input.preset === existing.preset && !Object.hasOwn(rawCaps, 'memoryAccess')
            ? existing.capabilities.memoryAccess
            : base.capabilities.memoryAccess;

      const skillAccess: SkillAccessMode =
        rawCaps.skillAccess && VALID_SKILL_ACCESS.has(rawCaps.skillAccess)
          ? rawCaps.skillAccess
          : existing && input.preset === existing.preset && !Object.hasOwn(rawCaps, 'skillAccess')
            ? (existing.capabilities.skillAccess ?? 'none')
            : (base.capabilities.skillAccess ?? 'none');

      const shellAccess: ShellAccessMode =
        rawCaps.shellAccess && VALID_SHELL_ACCESS.has(rawCaps.shellAccess)
          ? rawCaps.shellAccess
          : existing && input.preset === existing.preset && !Object.hasOwn(rawCaps, 'shellAccess')
            ? (existing.capabilities.shellAccess ?? 'none')
            : (base.capabilities.shellAccess ?? 'none');

      const resolveBoolCap = (
        key:
          | 'workspaceBrowseAndDiff'
          | 'workspaceApplyUndo'
          | 'artifactDownload'
          | 'attachmentUpload'
          | 'canSelectBotModel'
          | 'allowHostMcpAndCua'
          | 'allowTrustedMode'
          | 'allowOverlayDirect'
          | 'allowHostUpdates',
      ): boolean => {
        if (Object.hasOwn(rawCaps, key) && typeof rawCaps[key] === 'boolean') return rawCaps[key] as boolean;
        if (existing && input.preset === existing.preset) {
          return existing.capabilities[key] ?? base.capabilities[key] ?? false;
        }
        return base.capabilities[key] ?? false;
      };

      const capabilities: PrincipalAclPolicy['capabilities'] = {
        approvalAuthority,
        workspaceBrowseAndDiff: resolveBoolCap('workspaceBrowseAndDiff'),
        workspaceApplyUndo: resolveBoolCap('workspaceApplyUndo'),
        artifactDownload: resolveBoolCap('artifactDownload'),
        attachmentUpload: resolveBoolCap('attachmentUpload'),
        canSelectBotModel: resolveBoolCap('canSelectBotModel'),
        memoryAccess,
        allowHostMcpAndCua: resolveBoolCap('allowHostMcpAndCua'),
        skillAccess,
        shellAccess,
        allowTrustedMode: resolveBoolCap('allowTrustedMode'),
        allowOverlayDirect: resolveBoolCap('allowOverlayDirect'),
        allowHostUpdates: resolveBoolCap('allowHostUpdates'),
        ...(entityManagement ? { entityManagement } : {}),
      };

      const rawNotifs = input.notifications ?? {};
      const canReceiveApprovals =
        approvalAuthority === 'low_risk_self_only' || approvalAuthority === 'self_including_high_risk';
      const notifications: PrincipalAclPolicy['notifications'] = {
        receiveOwnRunResults:
          rawNotifs.receiveOwnRunResults ??
          existing?.notifications.receiveOwnRunResults ??
          base.notifications.receiveOwnRunResults,
        receiveAuthorizedFlowResults:
          rawNotifs.receiveAuthorizedFlowResults ??
          existing?.notifications.receiveAuthorizedFlowResults ??
          base.notifications.receiveAuthorizedFlowResults,
        receiveApprovals:
          (rawNotifs.receiveApprovals ??
            existing?.notifications.receiveApprovals ??
            base.notifications.receiveApprovals) &&
          canReceiveApprovals,
      };

      let quota: PrincipalAclPolicy['quota'] | undefined = existing?.quota;
      if (input.quota === null) {
        quota = undefined;
      } else if (input.quota !== undefined) {
        const cleaned: NonNullable<PrincipalAclPolicy['quota']> = {};
        if (
          typeof input.quota.dailyTokenLimit === 'number' &&
          Number.isFinite(input.quota.dailyTokenLimit) &&
          input.quota.dailyTokenLimit > 0
        ) {
          cleaned.dailyTokenLimit = Math.trunc(input.quota.dailyTokenLimit);
        }
        if (
          typeof input.quota.monthlyUsdSoftCap === 'number' &&
          Number.isFinite(input.quota.monthlyUsdSoftCap) &&
          input.quota.monthlyUsdSoftCap > 0
        ) {
          cleaned.monthlyUsdSoftCap = Math.round(input.quota.monthlyUsdSoftCap * 100) / 100;
        }
        if (
          typeof input.quota.monthlyUsdHardCap === 'number' &&
          Number.isFinite(input.quota.monthlyUsdHardCap) &&
          input.quota.monthlyUsdHardCap > 0
        ) {
          cleaned.monthlyUsdHardCap = Math.round(input.quota.monthlyUsdHardCap * 100) / 100;
          if (cleaned.monthlyUsdSoftCap === undefined) {
            cleaned.monthlyUsdSoftCap = Math.round(cleaned.monthlyUsdHardCap * 0.8 * 100) / 100;
          }
        }
        quota = Object.keys(cleaned).length > 0 ? cleaned : undefined;
      }

      const rawMaxDedicated =
        input.bots?.maxDedicatedBots ?? existing?.bots.maxDedicatedBots ?? base.bots.maxDedicatedBots;
      const maxDedicatedBots =
        typeof rawMaxDedicated === 'number' && Number.isFinite(rawMaxDedicated)
          ? Math.max(1, Math.min(20, Math.trunc(rawMaxDedicated)))
          : undefined;
      const rawMaxPersonalSchedules =
        input.flows?.maxPersonalSchedules ?? existing?.flows.maxPersonalSchedules ?? base.flows.maxPersonalSchedules;
      const maxPersonalSchedules =
        typeof rawMaxPersonalSchedules === 'number' && Number.isFinite(rawMaxPersonalSchedules)
          ? Math.max(1, Math.min(50, Math.trunc(rawMaxPersonalSchedules)))
          : undefined;

      const next: PrincipalAclPolicy = {
        id: targetId,
        version: (existing?.version ?? 0) + 1,
        displayName,
        preset: input.preset,
        bots: {
          // Non-owner principals ALWAYS stay strictly Default-Deny (`defaultMode = 'none'`).
          defaultMode: 'none',
          grants: botGrants,
          canCreateDedicatedBot:
            input.bots?.canCreateDedicatedBot ??
            existing?.bots.canCreateDedicatedBot ??
            base.bots.canCreateDedicatedBot,
          ...(maxDedicatedBots !== undefined ? { maxDedicatedBots } : {}),
        },
        groups: {
          defaultMode: 'none',
          grants: groupGrants,
        },
        flows: {
          defaultMode: 'none',
          grants: flowGrants,
          canToggleSchedules:
            input.flows?.canToggleSchedules ?? existing?.flows.canToggleSchedules ?? base.flows.canToggleSchedules,
          canManagePersonalSchedules:
            input.flows?.canManagePersonalSchedules ??
            existing?.flows.canManagePersonalSchedules ??
            base.flows.canManagePersonalSchedules ??
            false,
          ...(maxPersonalSchedules !== undefined ? { maxPersonalSchedules } : {}),
        },
        projects: {
          defaultMode: 'none',
          grants: projectGrants,
          ...(Object.keys(projectScopes).length > 0 ? { scopes: projectScopes } : {}),
        },
        capabilities,
        notifications,
        ...(quota ? { quota } : {}),
        createdAt: existing?.createdAt ?? ts,
        updatedAt: ts,
      };

      return store.put<PrincipalAclPolicy>(REMOTE_PRINCIPALS_TABLE, next);
    });
  }

  function deletePrincipal(principalId: string): { deleted: true; id: string } {
    if (principalId === OWNER_PRINCIPAL_ID) {
      throw new HostError('OWNER_CANNOT_DELETE');
    }
    return store.transaction(() => {
      const existing = store.get<PrincipalAclPolicy>(REMOTE_PRINCIPALS_TABLE, principalId);
      if (!existing) throw new HostError('PRINCIPAL_NOT_FOUND');
      const boundDevices = store
        .list<Item & { status?: string; principalId?: string }>(STORE_TABLES.remote_devices)
        .filter((d) => d.status !== 'revoked' && d.principalId === principalId);
      if (boundDevices.length > 0) {
        throw new HostError('PRINCIPAL_IN_USE', { deviceCount: boundDevices.length });
      }
      store.remove(REMOTE_PRINCIPALS_TABLE, principalId);
      return { deleted: true, id: principalId };
    });
  }

  return {
    ensureOwnerPrincipal,
    resolvePolicy,
    getPrincipal,
    listPrincipals,
    savePrincipal,
    deletePrincipal,
  };
}

export type RemoteAclStore = ReturnType<typeof createRemoteAclStore>;

/**
 * Lists active local BOTs, Group Chats, Flows, and Projects available as targets
 * in Host ACL configuration UIs (`PrincipalAclDrawer` & `ProjectSettingsDrawer`).
 */
export function listLocalAclTargets(store: Store) {
  type RawBot = { id: string; name: string; role?: string; archived?: boolean; permissionPolicy?: string };
  type RawGroup = { id: string; name: string; archived?: boolean; memberBotIds?: string[] };
  type RawFlow = { id: string; name: string; goal?: string; archived?: boolean };
  type RawProject = {
    id: string;
    name: string;
    leadBotId?: string;
    memberBotIds?: string[];
    groupChatIds?: string[];
    archived?: boolean;
  };
  const bots = store
    .list<RawBot>(STORE_TABLES.bots)
    .filter((item) => !item.archived)
    .map((item) => ({
      id: item.id,
      name: item.name,
      role: item.role ?? '',
      permissionPolicy: item.permissionPolicy,
    }));
  const groupChats = store
    .list<RawGroup>(STORE_TABLES.group_chats)
    .filter((item) => !item.archived)
    .map((item) => ({
      id: item.id,
      name: item.name,
      memberBotIds: Array.isArray(item.memberBotIds) ? item.memberBotIds : [],
    }));
  const flows = store
    .list<RawFlow>(STORE_TABLES.flows)
    .filter((item) => !item.archived)
    .map((item) => ({
      id: item.id,
      name: item.name,
      goal: item.goal ?? '',
    }));
  const projects = store
    .list<RawProject>(STORE_TABLES.projects)
    .filter((item) => !item.archived)
    .map((item) => ({
      id: item.id,
      name: item.name,
      leadBotId: item.leadBotId ?? '',
      memberBotIds: Array.isArray(item.memberBotIds) ? item.memberBotIds : [],
      groupChatIds: Array.isArray(item.groupChatIds) ? item.groupChatIds : [],
    }));
  return { bots, groupChats, flows, projects };
}
