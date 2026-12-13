import type { Data } from '../../../shared/host';
import { stripUntrustedCheckScriptGuard } from '../flow-guard';
import type { FlowField, FlowInputPreset } from './types';

const ABSOLUTE_PATH_RE = /^(?:\/|[a-zA-Z]:[\\/])/;

export function isUnsafePortableGuardPath(rawPath: string): boolean {
  return rawPath.length > 0 && (ABSOLUTE_PATH_RE.test(rawPath) || rawPath.split(/[\\/]/).includes('..'));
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

  return { inputFields, inputPresets, preRunGuard, warnings };
}
