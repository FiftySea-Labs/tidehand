import type React from 'react';
import { useCallback, useMemo } from 'react';
import { RemoteProtocolError, type RemoteRpcClient } from '@tidehand/remote-protocol';
import {
  normalizeUsageBreakdownRows,
  type MobileChannelSummary,
  type MobileExecutorSkillsPayload,
  type MobileGlobalSearchHit,
  type MobileMcpOptOut,
  type MobileMcpServerSummary,
  type MobileRunInspectDetail,
  type MobileSkillDetail,
  type MobileSkillSummary,
  type MobileUsageBreakdownRow,
  type MobileUsageQuotasRequest,
  type MobileUsageQuotasResult,
  type MobileUsageSummary,
  type MobileWorkspaceTreeEntry,
} from '../../features/bots/controlAndInsightsStore';
import {
  getRemoteLibraryItem,
  listRemoteLibrary,
  previewRemoteLibraryItem,
  stageRemoteLibraryToBot,
  type MobileLibraryItem,
  type MobileLibraryListParams,
  type MobileLibraryListResponse,
  type MobileLibraryPreviewPayload,
  type MobileLibraryStageToTargetResult,
} from '../../features/library/libraryClient';
import { normalizeMobileFlowTemplates } from '../../features/flows/flowStore';
import {
  fallbackMobileBotTemplates,
  fallbackMobileFlowTemplates,
  type MobileBotTemplate,
  type MobileDeviceOAuthStatus,
  type MobileModelReadinessSummary,
  type MobileOnboardingBlueprint,
  type MobileOnboardingCommitResult,
  type MobileOnboardingTemplateCatalog,
} from '../../features/onboarding/onboardingTypes';
import {
  useRunHistoryStore,
  type MobileRunChildRecord,
  type MobileRunDetail,
  type MobileRunEventRecord,
  type MobileRunListParams,
  type MobileRunSummary,
} from '../../features/runs/runHistoryStore';
import type { MobileLanguage } from '../../i18n';
import { useHostSessionStore } from '../../stores/remoteStores';

export interface CapabilitiesAndOnboardingDeps {
  getActiveRpc: () => RemoteRpcClient | null;
  refreshWorkspace: () => Promise<void>;
  languageRef: React.MutableRefObject<MobileLanguage>;
}

export function useCapabilitiesAndOnboardingActions(deps: CapabilitiesAndOnboardingDeps) {
  const { getActiveRpc, refreshWorkspace, languageRef } = deps;

  const listRuns = useCallback(
    async (params?: MobileRunListParams): Promise<MobileRunSummary[]> => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      const payload: Record<string, unknown> = {
        limit: params?.limit ?? 120,
      };
      if (params?.botId) payload.botId = params.botId;
      if (params?.flowId) payload.flowId = params.flowId;
      if (params?.sessionId) payload.sessionId = params.sessionId;
      if (params?.groupChatId) payload.groupChatId = params.groupChatId;
      if (params?.groupSessionId) payload.groupSessionId = params.groupSessionId;
      if (params?.status) payload.status = params.status;
      const res = await rpc.invoke<unknown>('runs.list', payload);
      const list = Array.isArray(res) ? (res as MobileRunSummary[]) : [];
      const isGlobalFetch =
        !params?.botId && !params?.flowId && !params?.sessionId && !params?.groupChatId && !params?.status;
      if (isGlobalFetch) {
        const hostId = useHostSessionStore.getState().activeHost?.hostId;
        if (hostId) {
          useRunHistoryStore.getState().setHostRuns(hostId, list);
        }
      }
      return list;
    },
    [getActiveRpc],
  );

  const getRunDetail = useCallback(
    async (runId: string, options?: { throwOnError?: boolean }): Promise<MobileRunDetail | null> => {
      const rpc = getActiveRpc();
      if (!rpc) {
        if (options?.throwOnError) {
          throw new RemoteProtocolError('HOST_OFFLINE');
        }
        return null;
      }
      if (options?.throwOnError) {
        return rpc.invoke<MobileRunDetail>('runs.get', { runId });
      }
      return rpc.invoke<MobileRunDetail>('runs.get', { runId }).catch(() => null);
    },
    [getActiveRpc],
  );

  const listRunChildren = useCallback(
    async (runId: string): Promise<MobileRunChildRecord[]> => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      const res = await rpc.invoke<unknown>('runs.children', { runId }).catch(() => []);
      return Array.isArray(res) ? (res as MobileRunChildRecord[]) : [];
    },
    [getActiveRpc],
  );

  const listRunEvents = useCallback(
    async (runId: string, options?: { afterSeq?: number; limit?: number }): Promise<MobileRunEventRecord[]> => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      const payload: Record<string, unknown> = {
        runId,
        limit: options?.limit ?? 120,
      };
      if (typeof options?.afterSeq === 'number' && options.afterSeq >= 0) {
        payload.afterSeq = options.afterSeq;
      }
      const res = await rpc.invoke<unknown>('runs.events', payload).catch(() => []);
      return Array.isArray(res) ? (res as MobileRunEventRecord[]) : [];
    },
    [getActiveRpc],
  );

  const exportFlowRunMarkdown = useCallback(
    async (runId: string, includeSteps = true): Promise<{ fileName: string; markdown: string } | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      const res = await rpc
        .invoke<{ fileName?: string; markdown?: string }>('flows.exportMarkdown', { runId, includeSteps })
        .catch(() => null);
      if (!res || typeof res.markdown !== 'string') return null;
      return {
        fileName: typeof res.fileName === 'string' && res.fileName.trim() ? res.fileName : `run-${runId}.md`,
        markdown: res.markdown,
      };
    },
    [getActiveRpc],
  );

  const inspectRunDetail = useCallback(
    async (runId: string, options?: { throwOnError?: boolean }): Promise<MobileRunInspectDetail | null> => {
      const rpc = getActiveRpc();
      if (!rpc) {
        if (options?.throwOnError) {
          throw new Error('NOT_CONNECTED');
        }
        return null;
      }
      if (options?.throwOnError) {
        return rpc.invoke<MobileRunInspectDetail>('runs.get', { runId });
      }
      return rpc.invoke<MobileRunInspectDetail>('runs.get', { runId }).catch(() => null);
    },
    [getActiveRpc],
  );

  const listAllRunSteps = useCallback(
    async (runId: string, options?: { offset?: number; limit?: number }) => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      return rpc
        .invoke<{
          steps: NonNullable<MobileRunInspectDetail['steps']>;
          total: number;
          offset: number;
          hasMore: boolean;
        }>('runs.listAllSteps', {
          runId,
          offset: options?.offset ?? 0,
          limit: options?.limit ?? 500,
        })
        .catch(() => null);
    },
    [getActiveRpc],
  );

  const searchGlobal = useCallback(
    async (
      query: string,
      limit = 30,
      archiveFilter?: 'active' | 'archived' | 'all',
    ): Promise<MobileGlobalSearchHit[]> => {
      const rpc = getActiveRpc();
      const q = query.trim();
      if (!rpc || !q) return [];
      const res = await rpc.invoke<unknown>('search.global', {
        query: q,
        limit,
        ...(archiveFilter ? { archiveFilter } : {}),
      });
      if (Array.isArray(res)) return res as MobileGlobalSearchHit[];
      if (res && typeof res === 'object' && Array.isArray((res as { items?: unknown }).items)) {
        return (res as { items: MobileGlobalSearchHit[] }).items;
      }
      return [];
    },
    [getActiveRpc],
  );

  const listLibrary = useCallback(
    async (params: MobileLibraryListParams = {}): Promise<MobileLibraryListResponse> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return listRemoteLibrary(rpc, params);
    },
    [getActiveRpc],
  );

  const getLibraryItem = useCallback(
    async (itemId: string): Promise<MobileLibraryItem> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return getRemoteLibraryItem(rpc, itemId);
    },
    [getActiveRpc],
  );

  const previewLibraryItem = useCallback(
    async (itemId: string, sheet?: string): Promise<MobileLibraryPreviewPayload> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return previewRemoteLibraryItem(rpc, itemId, sheet);
    },
    [getActiveRpc],
  );

  const stageLibraryItemToBot = useCallback(
    async (itemId: string, botId: string): Promise<MobileLibraryStageToTargetResult> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return stageRemoteLibraryToBot(rpc, itemId, botId);
    },
    [getActiveRpc],
  );

  const getUsageSummary = useCallback(
    async (range: 'today' | '7d' | '30d' | 'all' = '7d'): Promise<MobileUsageSummary | null> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileUsageSummary>('usage.summary', { range });
    },
    [getActiveRpc],
  );

  const getUsageBreakdown = useCallback(
    async (
      range: 'today' | '7d' | '30d' | 'all' = '7d',
    ): Promise<{ model: MobileUsageBreakdownRow[]; executor: MobileUsageBreakdownRow[] }> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const raw = await rpc.invoke<Record<string, unknown>>('usage.breakdown', { range });
      return {
        model: normalizeUsageBreakdownRows(raw?.model),
        executor: normalizeUsageBreakdownRows(raw?.executor),
      };
    },
    [getActiveRpc],
  );

  const getUsageQuotas = useCallback(
    async (options: MobileUsageQuotasRequest = false): Promise<MobileUsageQuotasResult | null> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const payload =
        typeof options === 'boolean'
          ? { forceRefresh: options }
          : {
              forceRefresh: options.forceRefresh === true,
              ...(options.refreshIfStale ? { refreshIfStale: true } : {}),
            };
      return rpc.invoke<MobileUsageQuotasResult>('usage.quotas', payload);
    },
    [getActiveRpc],
  );

  const listMcpServers = useCallback(async (): Promise<MobileMcpServerSummary[]> => {
    const rpc = getActiveRpc();
    if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
    const res = await rpc.invoke<unknown>('tools.list', {});
    return Array.isArray(res) ? (res as MobileMcpServerSummary[]) : [];
  }, [getActiveRpc]);

  const listChannels = useCallback(async (): Promise<MobileChannelSummary[]> => {
    const rpc = getActiveRpc();
    if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
    const res = await rpc.invoke<unknown>('channels.list', {});
    return Array.isArray(res) ? (res as MobileChannelSummary[]) : [];
  }, [getActiveRpc]);

  const listMcpOptOuts = useCallback(
    async (executorOrBotId?: string | { kind: 'bot' | 'flow'; id: string }): Promise<MobileMcpOptOut[]> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const executor =
        typeof executorOrBotId === 'string' ? { kind: 'bot' as const, id: executorOrBotId } : executorOrBotId;
      const res = await rpc.invoke<unknown>('tools.listOptOuts', executor ? { executor } : {});
      return Array.isArray(res) ? (res as MobileMcpOptOut[]) : [];
    },
    [getActiveRpc],
  );

  const setMcpServerEnabled = useCallback(
    async (
      serverId: string,
      enabled: boolean,
      expectedVersion: number,
    ): Promise<MobileMcpServerSummary | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileMcpServerSummary>('tools.setEnabled', {
        id: serverId,
        enabled,
        expectedVersion,
        confirmedHighRisk: true,
      });
    },
    [getActiveRpc],
  );

  const bindMcpServerToBot = useCallback(
    async (executorOrBotId: string | { kind: 'bot' | 'flow'; id: string }, serverId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const executor =
        typeof executorOrBotId === 'string' ? { kind: 'bot' as const, id: executorOrBotId } : executorOrBotId;
      await rpc.invoke('tools.bindServer', {
        executor,
        serverId,
        confirmedHighRisk: true,
      });
    },
    [getActiveRpc],
  );

  const unbindMcpServerFromBot = useCallback(
    async (executorOrBotId: string | { kind: 'bot' | 'flow'; id: string }, serverId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const executor =
        typeof executorOrBotId === 'string' ? { kind: 'bot' as const, id: executorOrBotId } : executorOrBotId;
      await rpc.invoke('tools.unbindServer', {
        executor,
        serverId,
        confirmedHighRisk: true,
      });
    },
    [getActiveRpc],
  );

  const listSkills = useCallback(async (): Promise<MobileSkillSummary[]> => {
    const rpc = getActiveRpc();
    if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
    const res = await rpc.invoke<unknown>('skills.list', {});
    return Array.isArray(res) ? (res as MobileSkillSummary[]) : [];
  }, [getActiveRpc]);

  const listSystemSkills = useCallback(async (): Promise<MobileSkillSummary[]> => {
    const rpc = getActiveRpc();
    if (!rpc) return [];
    try {
      const res = await rpc.invoke<unknown>('skills.listSystem', {});
      return Array.isArray(res) ? (res as MobileSkillSummary[]) : [];
    } catch {
      // Older hosts without `skills.listSystem` degrade gracefully to an empty built-in list.
      return [];
    }
  }, [getActiveRpc]);

  const listSkillsForExecutor = useCallback(
    async (executorOrBotId: string | { kind: 'bot' | 'flow'; id: string }): Promise<MobileExecutorSkillsPayload> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const executor =
        typeof executorOrBotId === 'string' ? { kind: 'bot' as const, id: executorOrBotId } : executorOrBotId;
      try {
        const res = await rpc.invoke<unknown>('skills.listForExecutor', {
          executor,
        });
        if (res && typeof res === 'object' && 'globalSkills' in res) {
          const payload = res as Partial<MobileExecutorSkillsPayload>;
          const workspaceSkills = Array.isArray(payload.workspaceSkills) ? payload.workspaceSkills : [];
          return {
            globalSkills: Array.isArray(payload.globalSkills) ? payload.globalSkills : [],
            workspaceSkills,
            systemSkills: Array.isArray(payload.systemSkills) ? payload.systemSkills : [],
            ...(typeof payload.workspaceTrusted === 'boolean' ? { workspaceTrusted: payload.workspaceTrusted } : {}),
            workspaceSkillCount:
              typeof payload.workspaceSkillCount === 'number' ? payload.workspaceSkillCount : workspaceSkills.length,
          };
        }
      } catch {
        // Older host versions without `skills.listForExecutor` gracefully fall back to `skills.list`.
      }
      const globalSkills = await listSkills();
      return { globalSkills, workspaceSkills: [], systemSkills: [] };
    },
    [getActiveRpc, listSkills],
  );

  const inspectSkill = useCallback(
    async (skillId: string, executor?: { kind: 'bot' | 'flow'; id: string }): Promise<MobileSkillDetail | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      try {
        const res = await rpc.invoke<unknown>('skills.inspect', {
          id: skillId,
          ...(executor ? { executor } : {}),
        });
        if (res && typeof res === 'object' && typeof (res as { content?: unknown }).content === 'string') {
          return res as MobileSkillDetail;
        }
        return null;
      } catch {
        return null;
      }
    },
    [getActiveRpc],
  );

  const setSkillEnabled = useCallback(
    async (skillId: string, enabled: boolean, expectedVersion: number): Promise<MobileSkillSummary | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileSkillSummary>('skills.setEnabled', {
        id: skillId,
        enabled,
        expectedVersion,
        confirmedHighRisk: true,
      });
    },
    [getActiveRpc],
  );

  const bindSkillToBot = useCallback(
    async (executorOrBotId: string | { kind: 'bot' | 'flow'; id: string }, skillId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const executor =
        typeof executorOrBotId === 'string' ? { kind: 'bot' as const, id: executorOrBotId } : executorOrBotId;
      await rpc.invoke('skills.bind', {
        skillId,
        executor,
        confirmedHighRisk: true,
      });
    },
    [getActiveRpc],
  );

  const unbindSkillFromBot = useCallback(
    async (executorOrBotId: string | { kind: 'bot' | 'flow'; id: string }, skillId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const executor =
        typeof executorOrBotId === 'string' ? { kind: 'bot' as const, id: executorOrBotId } : executorOrBotId;
      await rpc.invoke('skills.unbind', {
        skillId,
        executor,
        confirmedHighRisk: true,
      });
    },
    [getActiveRpc],
  );

  const trustWorkspaceSkills = useCallback(
    async (
      executorOrBotId: string | { kind: 'bot' | 'flow'; id: string },
      trusted: boolean,
    ): Promise<{ trusted: boolean }> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const executor =
        typeof executorOrBotId === 'string' ? { kind: 'bot' as const, id: executorOrBotId } : executorOrBotId;
      const res = await rpc.invoke<{ trusted?: boolean }>('skills.trustWorkspace', {
        executor,
        trusted,
        confirmedHighRisk: true,
      });
      return { trusted: res?.trusted === true };
    },
    [getActiveRpc],
  );

  const getSkillLearningSettings = useCallback(async (): Promise<{ enabled: boolean; version: number } | null> => {
    const rpc = getActiveRpc();
    if (!rpc) return null;
    try {
      const res = await rpc.invoke<unknown>('skills.suggestions.settings', {});
      if (
        res &&
        typeof res === 'object' &&
        typeof (res as { enabled?: unknown }).enabled === 'boolean' &&
        typeof (res as { version?: unknown }).version === 'number'
      ) {
        return {
          enabled: (res as { enabled: boolean }).enabled,
          version: (res as { version: number }).version,
        };
      }
      return null;
    } catch {
      return null;
    }
  }, [getActiveRpc]);

  const getPendingSkillSuggestionsCount = useCallback(async (): Promise<number> => {
    const rpc = getActiveRpc();
    if (!rpc) return 0;
    try {
      const res = await rpc.invoke<unknown>('skills.suggestions.list', { status: 'pending', limit: 20 });
      return Array.isArray(res) ? res.length : 0;
    } catch {
      return 0;
    }
  }, [getActiveRpc]);

  const saveSkillLearningSettings = useCallback(
    async (enabled: boolean, expectedVersion?: number): Promise<{ enabled: boolean; version: number }> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<{ enabled: boolean; version: number }>('skills.suggestions.saveSettings', {
        enabled,
        ...(typeof expectedVersion === 'number' ? { expectedVersion } : {}),
      });
    },
    [getActiveRpc],
  );

  const listWorkspaceTree = useCallback(
    async (
      botId: string,
      query?: string,
    ): Promise<{ roots: string[]; items: MobileWorkspaceTreeEntry[]; truncated: boolean }> => {
      const rpc = getActiveRpc();
      if (!rpc) return { roots: [], items: [], truncated: false };
      const res = await rpc.invoke<{ roots?: string[]; items?: MobileWorkspaceTreeEntry[]; truncated?: boolean }>(
        'workspace.tree',
        { botId, ...(query?.trim() ? { query: query.trim() } : {}) },
      );
      return {
        roots: Array.isArray(res?.roots) ? res.roots : [],
        items: Array.isArray(res?.items) ? res.items : [],
        truncated: res?.truncated === true,
      };
    },
    [getActiveRpc],
  );

  const fetchModelReadiness = useCallback(async (): Promise<MobileModelReadinessSummary | null> => {
    const rpc = getActiveRpc();
    if (!rpc) return null;
    try {
      return await rpc.invoke<MobileModelReadinessSummary>('models.readinessSummary', {
        language: languageRef.current,
      });
    } catch {
      return null;
    }
  }, [getActiveRpc, languageRef]);

  const fetchOnboardingTemplateCatalog = useCallback(async (): Promise<MobileOnboardingTemplateCatalog> => {
    const rpc = getActiveRpc();
    const lang = languageRef.current;
    const fallback: MobileOnboardingTemplateCatalog = {
      bots: fallbackMobileBotTemplates(lang),
      flows: fallbackMobileFlowTemplates(lang),
    };
    if (!rpc) return fallback;
    try {
      const res = await rpc.invoke<{ bots?: MobileBotTemplate[]; flows?: unknown[] }>('onboarding.templates', {
        language: lang,
      });
      const bots = Array.isArray(res?.bots) && res.bots.length > 0 ? res.bots : fallback.bots;
      const normalizedFlows = normalizeMobileFlowTemplates(res?.flows, lang);
      const flows = normalizedFlows.length > 0 ? normalizedFlows : fallback.flows;
      return { bots, flows };
    } catch {
      return fallback;
    }
  }, [getActiveRpc, languageRef]);

  const fetchOnboardingTemplates = useCallback(async (): Promise<MobileBotTemplate[]> => {
    const catalog = await fetchOnboardingTemplateCatalog();
    return catalog.bots;
  }, [fetchOnboardingTemplateCatalog]);

  const connectHostFreeOpenCode = useCallback(async (): Promise<void> => {
    const rpc = getActiveRpc();
    if (!rpc) return;
    await rpc.invoke('models.connectFreeOpenCode', {});
    await refreshWorkspace();
  }, [getActiveRpc, refreshWorkspace]);

  const openDesktopSettings = useCallback(
    async (route = 'settings/models'): Promise<void> => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('remote.openDesktopSettings', { route });
    },
    [getActiveRpc],
  );

  const planOnboardingBlueprint = useCallback(
    async (input: {
      prompt: string;
      preferredKind?: 'auto' | 'bot' | 'flow';
    }): Promise<{ blueprint: MobileOnboardingBlueprint; fallbackReason?: string } | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      return rpc.invoke<{ blueprint: MobileOnboardingBlueprint; fallbackReason?: string }>('onboarding.planBlueprint', {
        prompt: input.prompt,
        preferredKind: input.preferredKind ?? 'auto',
        language: languageRef.current,
      });
    },
    [getActiveRpc, languageRef],
  );

  const commitOnboardingBlueprint = useCallback(
    async (input: {
      blueprint: MobileOnboardingBlueprint;
      runInitialTask?: boolean;
    }): Promise<MobileOnboardingCommitResult | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      const result = await rpc.invoke<MobileOnboardingCommitResult>('onboarding.commitBlueprint', {
        blueprint: input.blueprint,
        runInitialTask: input.runInitialTask === true,
      });
      await refreshWorkspace();
      return result;
    },
    [getActiveRpc, refreshWorkspace],
  );

  const startRemoteDeviceOAuth = useCallback(
    async (presetId: string): Promise<MobileDeviceOAuthStatus | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      return rpc.invoke<MobileDeviceOAuthStatus>('models.startRemoteDeviceOAuth', { presetId });
    },
    [getActiveRpc],
  );

  const getRemoteOAuthStatus = useCallback(
    async (sessionId: string): Promise<MobileDeviceOAuthStatus | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      return rpc.invoke<MobileDeviceOAuthStatus>('models.oauthStatus', { sessionId });
    },
    [getActiveRpc],
  );

  const cancelRemoteOAuth = useCallback(
    async (sessionId: string): Promise<void> => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('models.cancelOAuth', { sessionId }).catch(() => {});
    },
    [getActiveRpc],
  );

  const commitRemoteOAuth = useCallback(
    async (sessionId: string, poolMode: 'pooled' | 'standalone' = 'pooled'): Promise<void> => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('models.commitOAuthConnection', { sessionId, poolMode });
      await refreshWorkspace();
    },
    [getActiveRpc, refreshWorkspace],
  );

  return useMemo(
    () => ({
      listRuns,
      getRunDetail,
      listRunChildren,
      listRunEvents,
      exportFlowRunMarkdown,
      inspectRunDetail,
      listAllRunSteps,
      searchGlobal,
      listLibrary,
      getLibraryItem,
      previewLibraryItem,
      stageLibraryItemToBot,
      getUsageSummary,
      getUsageBreakdown,
      getUsageQuotas,
      listMcpServers,
      listChannels,
      listMcpOptOuts,
      setMcpServerEnabled,
      bindMcpServerToBot,
      unbindMcpServerFromBot,
      listSkills,
      listSystemSkills,
      listSkillsForExecutor,
      inspectSkill,
      setSkillEnabled,
      bindSkillToBot,
      unbindSkillFromBot,
      trustWorkspaceSkills,
      getSkillLearningSettings,
      getPendingSkillSuggestionsCount,
      saveSkillLearningSettings,
      listWorkspaceTree,
      fetchModelReadiness,
      fetchOnboardingTemplates,
      fetchOnboardingTemplateCatalog,
      connectHostFreeOpenCode,
      openDesktopSettings,
      planOnboardingBlueprint,
      commitOnboardingBlueprint,
      startRemoteDeviceOAuth,
      getRemoteOAuthStatus,
      cancelRemoteOAuth,
      commitRemoteOAuth,
    }),
    [
      listRuns,
      getRunDetail,
      listRunChildren,
      listRunEvents,
      exportFlowRunMarkdown,
      inspectRunDetail,
      listAllRunSteps,
      searchGlobal,
      listLibrary,
      getLibraryItem,
      previewLibraryItem,
      stageLibraryItemToBot,
      getUsageSummary,
      getUsageBreakdown,
      getUsageQuotas,
      listMcpServers,
      listChannels,
      listMcpOptOuts,
      setMcpServerEnabled,
      bindMcpServerToBot,
      unbindMcpServerFromBot,
      listSkills,
      listSystemSkills,
      listSkillsForExecutor,
      inspectSkill,
      setSkillEnabled,
      bindSkillToBot,
      unbindSkillFromBot,
      trustWorkspaceSkills,
      getSkillLearningSettings,
      getPendingSkillSuggestionsCount,
      saveSkillLearningSettings,
      listWorkspaceTree,
      fetchModelReadiness,
      fetchOnboardingTemplates,
      fetchOnboardingTemplateCatalog,
      connectHostFreeOpenCode,
      openDesktopSettings,
      planOnboardingBlueprint,
      commitOnboardingBlueprint,
      startRemoteDeviceOAuth,
      getRemoteOAuthStatus,
      cancelRemoteOAuth,
      commitRemoteOAuth,
    ],
  );
}
