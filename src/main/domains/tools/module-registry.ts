import type { CapabilitySnapshot } from '../../capabilities/registry';
import type { BuiltinToolSpec } from '../tool-registry';

/**
 * Declarative self-contained built-in ToolModule contract.
 * Groups tool specifications, capability-snapshot gating, and name matching
 * into one cohesive module unit to avoid scattered registration/dispatch tables.
 */
export interface ToolModule<TContext = unknown, TResult = unknown> {
  readonly id: string;
  readonly specs: readonly BuiltinToolSpec[];
  readonly isEnabled: (snapshot: CapabilitySnapshot, context: TContext) => boolean;
  readonly handles?: (toolName: string) => boolean;
  readonly execute?: (toolName: string, context: TContext) => Promise<TResult> | TResult;
}

export interface ToolModuleRegistry<TContext = unknown> {
  register(module: ToolModule<TContext>): void;
  listModules(): readonly ToolModule<TContext>[];
  collectEnabledSpecs(snapshot: CapabilitySnapshot, context: TContext): BuiltinToolSpec[];
  findModuleForTool(toolName: string): ToolModule<TContext> | undefined;
}

/**
 * Creates a deterministic, duplicate-checked registry of declarative `ToolModule` units.
 */
export function createToolModuleRegistry<TContext = unknown>(): ToolModuleRegistry<TContext> {
  const modules: ToolModule<TContext>[] = [];
  const moduleIds = new Set<string>();
  const toolToModule = new Map<string, ToolModule<TContext>>();

  return {
    register(module) {
      if (moduleIds.has(module.id)) {
        throw new Error(`Duplicate ToolModule id: ${module.id}`);
      }
      for (const spec of module.specs) {
        const existing = toolToModule.get(spec.name);
        if (existing) {
          throw new Error(
            `Duplicate tool "${spec.name}" registered by module "${module.id}" (already owned by "${existing.id}")`,
          );
        }
      }
      moduleIds.add(module.id);
      modules.push(module);
      for (const spec of module.specs) {
        toolToModule.set(spec.name, module);
      }
    },
    listModules() {
      return modules;
    },
    collectEnabledSpecs(snapshot, context) {
      const enabled: BuiltinToolSpec[] = [];
      for (const mod of modules) {
        if (mod.isEnabled(snapshot, context)) {
          for (const spec of mod.specs) enabled.push(spec);
        }
      }
      return enabled;
    },
    findModuleForTool(toolName) {
      const direct = toolToModule.get(toolName);
      if (direct) return direct;
      return modules.find((m) => m.handles?.(toolName));
    },
  };
}
