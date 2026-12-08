import type {
  MobileExecutorSkillsPayload,
  MobileMcpOptOut,
  MobileMcpServerSummary,
  MobileSkillSummary,
} from './controlAndInsightsStore';

export type CapabilitiesCatalogScope = 'all' | 'mcp' | 'skills';

export interface CapabilitiesCatalogLoaders {
  botId?: string;
  onListMcpServers: () => Promise<MobileMcpServerSummary[]>;
  onListMcpOptOuts: (botId?: string) => Promise<MobileMcpOptOut[]>;
  onListSkills: () => Promise<MobileSkillSummary[]>;
  onListSystemSkills?: () => Promise<MobileSkillSummary[]>;
  onListExecutorSkills?: (botId: string) => Promise<MobileExecutorSkillsPayload>;
  onGetSkillLearningSettings?: () => Promise<{ enabled: boolean; version: number } | null>;
}

export interface CapabilitiesCatalogLoadOutcome {
  mcp?: {
    servers?: MobileMcpServerSummary[];
    optOuts?: MobileMcpOptOut[];
    error?: unknown;
  };
  skills?: {
    globalSkills?: MobileSkillSummary[];
    workspaceSkills?: MobileSkillSummary[];
    workspaceTrusted?: boolean;
    workspaceSkillCount?: number;
    systemSkills?: MobileSkillSummary[];
    skillLearningSettings?: { enabled: boolean; version: number } | null;
    error?: unknown;
  };
}

/**
 * Loads MCP and Skills capability catalogs independently via `Promise.allSettled`
 * so a failure in one catalog never blanks out or blocks hydration of the other.
 */
export async function loadCapabilitiesCatalogs(
  loaders: CapabilitiesCatalogLoaders,
  scope: CapabilitiesCatalogScope = 'all',
): Promise<CapabilitiesCatalogLoadOutcome> {
  const loadMcp = scope === 'all' || scope === 'mcp';
  const loadSkills = scope === 'all' || scope === 'skills';

  const [mcpOutcome, skillsOutcome] = await Promise.all([
    loadMcp
      ? Promise.allSettled([
          loaders.onListMcpServers(),
          loaders.botId ? loaders.onListMcpOptOuts(loaders.botId) : Promise.resolve<MobileMcpOptOut[]>([]),
        ])
      : Promise.resolve(null),
    loadSkills
      ? Promise.allSettled([
          loaders.onListSkills(),
          loaders.botId && loaders.onListExecutorSkills
            ? loaders.onListExecutorSkills(loaders.botId)
            : Promise.resolve<MobileExecutorSkillsPayload | null>(null),
          !loaders.botId && loaders.onListSystemSkills
            ? loaders.onListSystemSkills()
            : Promise.resolve<MobileSkillSummary[] | null>(null),
          !loaders.botId && loaders.onGetSkillLearningSettings
            ? loaders.onGetSkillLearningSettings()
            : Promise.resolve<{ enabled: boolean; version: number } | null>(null),
        ])
      : Promise.resolve(null),
  ]);

  const outcome: CapabilitiesCatalogLoadOutcome = {};

  if (mcpOutcome) {
    const [mcpServersRes, mcpOptOutsRes] = mcpOutcome;
    outcome.mcp = {
      ...(mcpServersRes.status === 'fulfilled' ? { servers: mcpServersRes.value } : {}),
      ...(mcpOptOutsRes.status === 'fulfilled' ? { optOuts: mcpOptOutsRes.value } : {}),
      ...(mcpServersRes.status === 'rejected'
        ? { error: mcpServersRes.reason }
        : mcpOptOutsRes.status === 'rejected'
          ? { error: mcpOptOutsRes.reason }
          : {}),
    };
  }

  if (skillsOutcome) {
    const [globalSkillsRes, executorSkillsRes, systemSkillsRes, skillLearningRes] = skillsOutcome;
    const executorPayload = executorSkillsRes.status === 'fulfilled' ? executorSkillsRes.value : null;
    const skillsResult: NonNullable<CapabilitiesCatalogLoadOutcome['skills']> = {};

    if (globalSkillsRes.status === 'fulfilled') {
      skillsResult.globalSkills = globalSkillsRes.value;
    }

    if (loaders.botId) {
      if (executorPayload) {
        skillsResult.workspaceSkills = executorPayload.workspaceSkills;
        skillsResult.workspaceTrusted =
          typeof executorPayload.workspaceTrusted === 'boolean' ? executorPayload.workspaceTrusted : undefined;
        skillsResult.workspaceSkillCount =
          typeof executorPayload.workspaceSkillCount === 'number'
            ? executorPayload.workspaceSkillCount
            : executorPayload.workspaceSkills.length;
        skillsResult.systemSkills = executorPayload.systemSkills;
      }
    } else {
      skillsResult.workspaceSkills = [];
      skillsResult.workspaceTrusted = undefined;
      skillsResult.workspaceSkillCount = 0;
      if (systemSkillsRes.status === 'fulfilled' && systemSkillsRes.value !== null) {
        skillsResult.systemSkills = systemSkillsRes.value;
      }
    }

    if (skillLearningRes.status === 'fulfilled') {
      skillsResult.skillLearningSettings = skillLearningRes.value;
    }

    if (globalSkillsRes.status === 'rejected') {
      skillsResult.error = globalSkillsRes.reason;
    } else if (loaders.botId && executorSkillsRes.status === 'rejected') {
      skillsResult.error = executorSkillsRes.reason;
    }

    outcome.skills = skillsResult;
  }

  return outcome;
}
