import type {
  ScenarioPackCategory,
  ScenarioPackManifestV1,
  ScenarioPackSummary,
} from '../../../../shared/scenario-packs';

export interface ScenarioPackRegistry {
  /**
   * Registers or replaces a Scenario Pack manifest (builtin or dynamically installed).
   * Returns a disposer function that restores the prior entry (if any).
   */
  register(pack: ScenarioPackManifestV1): () => void;
  unregister(id: string): boolean;
  get(id: string): ScenarioPackManifestV1 | undefined;
  list(options?: { category?: ScenarioPackCategory }): ScenarioPackSummary[];
  resolveDefaultIdentity(templateId?: string): { icon: string; color: string } | undefined;
}

export function toScenarioPackSummary(pack: ScenarioPackManifestV1): ScenarioPackSummary {
  const automationsCount = (pack.automations?.schedules?.length ?? 0) + (pack.automations?.watchers?.length ?? 0);
  return {
    id: pack.id,
    version: pack.version,
    category: pack.category,
    name: pack.name,
    ...(pack.nameKey ? { nameKey: pack.nameKey } : {}),
    description: pack.description,
    ...(pack.descriptionKey ? { descriptionKey: pack.descriptionKey } : {}),
    icon: pack.icon,
    color: pack.color,
    directories: [...pack.scaffold.directories],
    defaultImmutableDirs: [...pack.scaffold.immutableDirs],
    ...(pack.scaffold.inboxDir ? { defaultInboxDir: pack.scaffold.inboxDir } : {}),
    actions: pack.scaffold.actions.map((a) => ({ ...a })),
    ...(pack.focusModes && pack.focusModes.length > 0
      ? {
          focusModes: pack.focusModes.map((m) => {
            const baseDirs = new Set(pack.scaffold.directories);
            const baseImm = new Set(pack.scaffold.immutableDirs);
            const baseActions = new Set(pack.scaffold.actions.map((a) => a.id));
            const extraDirectoriesCount = (m.overlayScaffold.directories ?? []).filter((d) => !baseDirs.has(d)).length;
            const extraImmutableDirsCount = (m.overlayScaffold.immutableDirs ?? []).filter(
              (d) => !baseImm.has(d),
            ).length;
            const extraActionsCount = (m.overlayScaffold.actions ?? []).filter((a) => !baseActions.has(a.id)).length;
            const extraAutomationsCount =
              (m.overlayAutomations?.schedules?.length ?? 0) + (m.overlayAutomations?.watchers?.length ?? 0);
            const extraFlowsCount = m.overlayFlows?.length ?? 0;
            return {
              id: m.id,
              label: m.label,
              ...(m.labelKey ? { labelKey: m.labelKey } : {}),
              description: m.description,
              ...(m.descriptionKey ? { descriptionKey: m.descriptionKey } : {}),
              ...(m.isDefault ? { isDefault: true } : {}),
              ...(m.privacyIsolated ? { privacyIsolated: true } : {}),
              ...(m.botRoleAddendum ? { botRoleAddendum: m.botRoleAddendum } : {}),
              ...(extraDirectoriesCount > 0 ? { extraDirectoriesCount } : {}),
              ...(extraImmutableDirsCount > 0 ? { extraImmutableDirsCount } : {}),
              ...(extraActionsCount > 0 ? { extraActionsCount } : {}),
              ...(extraAutomationsCount > 0 ? { extraAutomationsCount } : {}),
              ...(extraFlowsCount > 0 ? { extraFlowsCount } : {}),
            };
          }),
        }
      : {}),
    automationsCount,
    ...(pack.flows && pack.flows.length > 0 ? { flowsCount: pack.flows.length } : {}),
    ...(pack.recommendedBot ? { recommendedBot: { ...pack.recommendedBot } } : {}),
    recommendedPlugins: (pack.recommendedPlugins ?? []).map((p) => ({ ...p })),
    ...(pack.requiresLanGuidance ? { requiresLanGuidance: true } : {}),
    source: pack.source ?? 'builtin',
  };
}

export function createScenarioPackRegistry(seed: readonly ScenarioPackManifestV1[] = []): ScenarioPackRegistry {
  const stacks = new Map<string, ScenarioPackManifestV1[]>();
  for (const pack of seed) {
    stacks.set(pack.id, [pack]);
  }

  const topOf = (id: string): ScenarioPackManifestV1 | undefined => {
    const list = stacks.get(id);
    return list && list.length > 0 ? list[list.length - 1] : undefined;
  };

  return {
    register(pack: ScenarioPackManifestV1): () => void {
      const id = pack.id.trim();
      if (!id) {
        throw new Error('ScenarioPack id must be non-empty.');
      }
      const normalized: ScenarioPackManifestV1 = {
        ...pack,
        id,
        source: pack.source ?? 'installed',
      };
      const stack = stacks.get(id) ?? [];
      stack.push(normalized);
      stacks.set(id, stack);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        const current = stacks.get(id);
        if (!current) return;
        const idx = current.lastIndexOf(normalized);
        if (idx >= 0) current.splice(idx, 1);
        if (current.length === 0) stacks.delete(id);
      };
    },
    unregister(id: string): boolean {
      const cleanId = id.trim();
      const current = stacks.get(cleanId);
      if (!current || current.length === 0) return false;
      const top = current[current.length - 1]!;
      if (top.source === 'builtin') return false;
      current.pop();
      if (current.length === 0) stacks.delete(cleanId);
      return true;
    },
    get(id: string): ScenarioPackManifestV1 | undefined {
      return topOf(id.trim());
    },
    list(options?: { category?: ScenarioPackCategory }): ScenarioPackSummary[] {
      const out: ScenarioPackSummary[] = [];
      for (const stack of stacks.values()) {
        if (stack.length === 0) continue;
        const pack = stack[stack.length - 1]!;
        if (options?.category && pack.category !== options.category) continue;
        out.push(toScenarioPackSummary(pack));
      }
      return out;
    },
    resolveDefaultIdentity(templateId?: string): { icon: string; color: string } | undefined {
      if (!templateId) return undefined;
      const pack = topOf(templateId.trim());
      if (!pack) return undefined;
      return { icon: pack.icon, color: pack.color };
    },
  };
}
