import { isWithinWorkspace, resolveRealOrParent } from './sensitive-paths';

export interface FlowDirectoryBindingsLike {
  readonly workspacePath?: unknown;
  readonly inputFields?: unknown;
  readonly inputPresets?: unknown;
}

/**
 * Collects all non-empty directory paths declared in a Flow's `inputFields` (`type === 'directory'`),
 * `inputPresets[].values[fieldName]`, and optional runtime `validatedInput[fieldName]`.
 */
export function collectFlowInputDirectoryBindings(
  def: FlowDirectoryBindingsLike | undefined,
  runtimeInput?: Record<string, unknown>,
): string[] {
  if (!def) return [];
  const dirFieldNames = new Set<string>();
  const collected: string[] = [];

  if (Array.isArray(def.inputFields)) {
    for (const rawField of def.inputFields) {
      if (!rawField || typeof rawField !== 'object') continue;
      const field = rawField as { name?: unknown; type?: unknown; defaultValue?: unknown; default?: unknown };
      if (field.type !== 'directory') continue;
      const fieldName = typeof field.name === 'string' ? field.name.trim() : '';
      if (fieldName) dirFieldNames.add(fieldName);
      const rawDefault =
        typeof field.defaultValue === 'string'
          ? field.defaultValue.trim()
          : typeof field.default === 'string'
            ? field.default.trim()
            : '';
      if (rawDefault) collected.push(rawDefault);
    }
  }

  if (dirFieldNames.size > 0 && Array.isArray(def.inputPresets)) {
    for (const rawPreset of def.inputPresets) {
      if (!rawPreset || typeof rawPreset !== 'object') continue;
      const values = (rawPreset as { values?: unknown }).values;
      if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
      const rec = values as Record<string, unknown>;
      for (const fieldName of dirFieldNames) {
        const val = typeof rec[fieldName] === 'string' ? rec[fieldName].trim() : '';
        if (val) collected.push(val);
      }
    }
  }

  if (dirFieldNames.size > 0 && runtimeInput && typeof runtimeInput === 'object') {
    for (const fieldName of dirFieldNames) {
      const val = typeof runtimeInput[fieldName] === 'string' ? runtimeInput[fieldName].trim() : '';
      if (val) collected.push(val);
    }
  }

  return collected;
}

/**
 * Returns true when a Flow's `workspacePath`, `inputFields` directory defaults, `inputPresets`,
 * or runtime schedule directory inputs bind any path outside (or differing from) `callerWorkspace`.
 * When `callerWorkspace` is unset, any bound directory counts as external.
 */
export function hasFlowExternalDirectoryBinding(
  def: FlowDirectoryBindingsLike | undefined,
  callerWorkspace: string | undefined,
  runtimeInput?: Record<string, unknown>,
): boolean {
  if (!def) return false;
  const trimmedCaller = callerWorkspace?.trim() || undefined;
  const flowWs = typeof def.workspacePath === 'string' ? def.workspacePath.trim() : '';
  if (flowWs) {
    if (
      !trimmedCaller ||
      !isWithinWorkspace(flowWs, trimmedCaller) ||
      resolveRealOrParent(flowWs) !== resolveRealOrParent(trimmedCaller)
    ) {
      return true;
    }
  }

  for (const dirPath of collectFlowInputDirectoryBindings(def, runtimeInput)) {
    if (!trimmedCaller || !isWithinWorkspace(dirPath, trimmedCaller)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true when `next` adds or changes any normalized directory binding in `inputFields`
 * or `inputPresets` compared to `existing`.
 */
export function hasFlowDirectoryBindingWidened(
  existing: FlowDirectoryBindingsLike,
  next: FlowDirectoryBindingsLike,
): boolean {
  const existingDirs = new Set(collectFlowInputDirectoryBindings(existing).map(resolveRealOrParent));
  for (const dirPath of collectFlowInputDirectoryBindings(next)) {
    if (!existingDirs.has(resolveRealOrParent(dirPath))) {
      return true;
    }
  }
  return false;
}
