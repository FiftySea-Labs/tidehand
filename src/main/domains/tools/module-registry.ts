import type { CapabilitySnapshot } from '../../capabilities/registry';
import type { BuiltinToolSpec } from '../tool-registry';

/**
 * Declarative self-contained built-in ToolModule contract.
 * Groups tool specifications, capability-snapshot gating, and name matching
 * into one cohesive module unit to avoid scattered registration/dispatch tables.
 */
export interface ToolModule<TEnableContext = unknown, TDispatchContext = TEnableContext, TResult = unknown> {
  readonly id: string;
  readonly specs: readonly BuiltinToolSpec[];
  readonly isEnabled: (snapshot: CapabilitySnapshot, context: TEnableContext) => boolean;
  readonly handles?: (toolName: string) => boolean;
  readonly execute?: (toolName: string, context: TDispatchContext) => Promise<TResult> | TResult;
}

export interface ToolModuleRegistry<TEnableContext = unknown, TDispatchContext = TEnableContext> {
  register(module: ToolModule<TEnableContext, TDispatchContext>): void;
  listModules(): readonly ToolModule<TEnableContext, TDispatchContext>[];
  collectEnabledSpecs(snapshot: CapabilitySnapshot, context: TEnableContext): BuiltinToolSpec[];
  findModuleForTool(toolName: string): ToolModule<TEnableContext, TDispatchContext> | undefined;
}

/**
 * Creates a deterministic, duplicate-checked registry of declarative `ToolModule` units.
 */
export function createToolModuleRegistry<
  TEnableContext = unknown,
  TDispatchContext = TEnableContext,
>(): ToolModuleRegistry<TEnableContext, TDispatchContext> {
  const modules: ToolModule<TEnableContext, TDispatchContext>[] = [];
  const moduleIds = new Set<string>();
  const toolToModule = new Map<string, ToolModule<TEnableContext, TDispatchContext>>();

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
        const claimingMatcher = modules.find((m) => m.handles?.(spec.name));
        if (claimingMatcher) {
          throw new Error(
            `Tool "${spec.name}" registered by module "${module.id}" conflicts with handles() matcher on module "${claimingMatcher.id}"`,
          );
        }
      }
      if (module.handles) {
        for (const [existingName, existingMod] of toolToModule.entries()) {
          if (module.handles(existingName)) {
            throw new Error(
              `Module "${module.id}" handles() overlaps with tool "${existingName}" already owned by "${existingMod.id}"`,
            );
          }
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
