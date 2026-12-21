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
    automationsCount,
    ...(pack.recommendedBot ? { recommendedBot: { ...pack.recommendedBot } } : {}),
    recommendedPlugins: (pack.recommendedPlugins ?? []).map((p) => ({ ...p })),
    ...(pack.requiresLanGuidance ? { requiresLanGuidance: true } : {}),
    source: pack.source ?? 'builtin',
  };
}

export function createScenarioPackRegistry(seed: readonly ScenarioPackManifestV1[] = []): ScenarioPackRegistry {
  const packs = new Map<string, ScenarioPackManifestV1>();
  for (const pack of seed) {
    packs.set(pack.id, pack);
  }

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
      const previous = packs.get(id);
      packs.set(id, normalized);
      return () => {
        if (packs.get(id) !== normalized) return;
        if (previous) packs.set(id, previous);
        else packs.delete(id);
      };
    },
    unregister(id: string): boolean {
      const target = packs.get(id.trim());
      if (!target || target.source === 'builtin') return false;
      return packs.delete(id.trim());
    },
    get(id: string): ScenarioPackManifestV1 | undefined {
      return packs.get(id.trim());
    },
    list(options?: { category?: ScenarioPackCategory }): ScenarioPackSummary[] {
      const out: ScenarioPackSummary[] = [];
      for (const pack of packs.values()) {
        if (options?.category && pack.category !== options.category) continue;
        out.push(toScenarioPackSummary(pack));
      }
      return out;
    },
    resolveDefaultIdentity(templateId?: string): { icon: string; color: string } | undefined {
      if (!templateId) return undefined;
      const pack = packs.get(templateId.trim());
      if (!pack) return undefined;
      return { icon: pack.icon, color: pack.color };
    },
  };
}
