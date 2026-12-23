import { isSafeFlowMapRelPath } from '../../../shared/flow-graph';
import type { Data } from '../../../shared/host';
import { stripUntrustedCheckScriptGuard } from '../flow-guard';
import type { FlowField, FlowInputPreset } from './types';

const ABSOLUTE_PATH_RE = /^(?:\/|[a-zA-Z]:[\\/])/;

export function isUnsafePortableGuardPath(rawPath: string): boolean {
  return rawPath.length > 0 && (ABSOLUTE_PATH_RE.test(rawPath) || rawPath.split(/[\\/]/).includes('..'));
}

export function isUnsafePortableMapSource(rawSource: unknown): boolean {
  if (!rawSource || typeof rawSource !== 'object' || Array.isArray(rawSource)) return false;
  const src = rawSource as Record<string, unknown>;
  if (src.kind !== 'project_glob') return false;
  if (typeof src.glob !== 'string' || !isSafeFlowMapRelPath(src.glob)) return true;
  if (
    src.baseDir !== undefined &&
    src.baseDir !== null &&
    src.baseDir !== '' &&
    (typeof src.baseDir !== 'string' || !isSafeFlowMapRelPath(src.baseDir))
  ) {
    return true;
  }
  return false;
}

/**
 * Strips machine-local `directory` field defaults and preset bindings before
 * exporting a portable Flow definition (shared by `flows.exportFile` and
 * `portability.exportEntity`).
 */
export function sanitizeFlowDirectoryBindingsForExport(
  inputFields: readonly FlowField[],
  inputPresets?: readonly FlowInputPreset[],
): {
  inputFields: FlowField[];
  inputPresets?: FlowInputPreset[];
  strippedFields: string[];
} {
  const stripped = new Set<string>();
  const dirFieldNames = new Set(inputFields.filter((field) => field.type === 'directory').map((field) => field.name));
  const sanitizedFields = inputFields.map((field) => {
    if (field.type !== 'directory' || field.defaultValue === undefined) return field;
    stripped.add('inputFields.directory.defaultValue');
    const { defaultValue: _strippedDir, ...rest } = field;
    return rest;
  });
  const sanitizedPresets = inputPresets?.map((preset) => {
    if (!dirFieldNames.size) return preset;
    const nextValues: Data = {};
    let presetStripped = false;
    for (const [key, value] of Object.entries(preset.values)) {
      if (dirFieldNames.has(key)) {
        presetStripped = true;
      } else {
        nextValues[key] = value;
      }
    }
    if (presetStripped) stripped.add('inputPresets.directory');
    return { ...preset, values: nextValues };
  });
  return {
    inputFields: sanitizedFields,
    ...(sanitizedPresets ? { inputPresets: sanitizedPresets } : {}),
    strippedFields: [...stripped],
  };
}

/**
 * Strips host-bound `directory` defaults/presets and unsafe `preRunGuard` paths
 * from untrusted imported Flow definitions (shared by `flows.importFile` and
 * `portability.importEntity`).
 */
export function sanitizeFlowDirectoryBindingsForImport(rawFlow: Data): {
  inputFields: unknown;
  inputPresets: unknown;
  preRunGuard: unknown;
  steps?: unknown;
  warnings: string[];
} {
  const warnings: string[] = [];
  const directoryFieldNames = new Set<string>();

  const inputFields = Array.isArray(rawFlow.inputFields)
    ? rawFlow.inputFields.map((rawField) => {
        if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) return rawField;
        const field = { ...(rawField as Data) };
        if (field.type === 'directory') {
          if (typeof field.name === 'string') directoryFieldNames.add(field.name);
          if (field.defaultValue !== undefined) {
            delete field.defaultValue;
            warnings.push(`Stripped host directory defaultValue from input field "${String(field.name ?? '')}".`);
          }
        }
        return field;
      })
    : rawFlow.inputFields;

  const inputPresets =
    directoryFieldNames.size > 0 && Array.isArray(rawFlow.inputPresets)
      ? rawFlow.inputPresets.map((rawPreset) => {
          if (!rawPreset || typeof rawPreset !== 'object' || Array.isArray(rawPreset)) return rawPreset;
          const preset = { ...(rawPreset as Data) };
          if (preset.values && typeof preset.values === 'object' && !Array.isArray(preset.values)) {
            const values = { ...(preset.values as Data) };
            let stripped = false;
            for (const dirField of directoryFieldNames) {
              if (Object.hasOwn(values, dirField)) {
                delete values[dirField];
                stripped = true;
              }
            }
            if (stripped) {
              warnings.push(`Stripped host directory values from input preset "${String(preset.name ?? '')}".`);
            }
            preset.values = values;
          }
          return preset;
        })
      : rawFlow.inputPresets;

  const safeGuard = stripUntrustedCheckScriptGuard(rawFlow.preRunGuard);
  let preRunGuard = safeGuard.preRunGuard;
  if (safeGuard.warning) {
    warnings.push(safeGuard.warning);
  }
  if (preRunGuard && typeof preRunGuard === 'object' && !Array.isArray(preRunGuard)) {
    const guard = preRunGuard as Data;
    const rawGuardPath = typeof guard.path === 'string' ? guard.path.trim() : '';
    if (isUnsafePortableGuardPath(rawGuardPath)) {
      preRunGuard = undefined;
      warnings.push('Stripped unsafe path from imported preRunGuard.');
    }
  }

  let steps: unknown = undefined;
  if (Array.isArray(rawFlow.steps)) {
    let stepsChanged = false;
    const sanitizedSteps = rawFlow.steps.map((rawStep) => {
      if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) return rawStep;
      const step = rawStep as Data;
      if (step.kind === 'map' && isUnsafePortableMapSource(step.mapSource)) {
        stepsChanged = true;
        const stepLabel = typeof step.id === 'string' && step.id.trim() ? step.id.trim() : 'map';
        warnings.push(`Stripped unsafe project_glob mapSource from imported step "${stepLabel}".`);
        return { ...step, mapSource: { kind: 'upstream_array' } };
      }
      return rawStep;
    });
    if (stepsChanged) steps = sanitizedSteps;
  }

  return { inputFields, inputPresets, preRunGuard, ...(steps !== undefined ? { steps } : {}), warnings };
}
