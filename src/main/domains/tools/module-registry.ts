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
  const toolToModule = new Map<string, ToolModule<TContext>>();

  return {
    register(module) {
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
