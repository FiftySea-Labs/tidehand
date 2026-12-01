/**
 * Shared Flow dynamic input field normalization, validation, coercion, and
 * structured result parsing used identically by Desktop and Mobile (BUG-1 / M11).
 *
 * Bridges desktop `FlowField` (`name`, `textarea`, `select`, `number`, `boolean`,
 * `json`, `file`, `image`, `directory`, `multiple`, `defaultValue`, `placeholder`)
 * and legacy mobile `{ key, label, multiline }` shapes into one canonical contract.
 */

export type FlowInputFieldType =
  | 'text'
  | 'textarea'
  | 'select'
  | 'number'
  | 'boolean'
  | 'json'
  | 'file'
  | 'image'
  | 'directory';

const VALID_FIELD_TYPES = new Set<FlowInputFieldType>([
  'text',
  'textarea',
  'select',
  'number',
  'boolean',
  'json',
  'file',
  'image',
  'directory',
]);

export interface NormalizedFlowInputField {
  /** Canonical field identifier matching desktop `FlowField.name`. */
  name: string;
  /** Alias of `name` kept for backward compatibility with existing mobile tests/callers. */
  key: string;
  /** Human-readable display label (falls back to `name`). */
  label: string;
  type: FlowInputFieldType;
  required: boolean;
  defaultValue?: unknown;
  placeholder?: string;
  description?: string;
  options?: string[];
  multiple?: boolean;
}

export interface FlowInputPresetItem {
  id: string;
  name: string;
  values: Record<string, unknown>;
}

export type FlowInputValidationError =
  | 'REQUIRED'
  | 'INVALID_NUMBER'
  | 'INVALID_OPTION'
  | 'INVALID_JSON'
  | 'INVALID_ATTACHMENT';

export function normalizeFlowFieldType(raw: unknown): FlowInputFieldType {
  if (raw === 'multiline') return 'textarea';
  if (typeof raw === 'string' && VALID_FIELD_TYPES.has(raw as FlowInputFieldType)) {
    return raw as FlowInputFieldType;
  }
  return 'text';
}

export function normalizeFlowInputField(raw: unknown): NormalizedFlowInputField | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawName =
    typeof obj.name === 'string' && obj.name.trim()
      ? obj.name.trim()
      : typeof obj.key === 'string' && obj.key.trim()
        ? obj.key.trim()
        : typeof obj.label === 'string' && obj.label.trim()
          ? obj.label.trim()
          : '';
  if (!rawName) return null;

  const label =
    typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : rawName;
  const type = normalizeFlowFieldType(obj.type);
  const options =
    type === 'select' && Array.isArray(obj.options)
      ? obj.options
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map((item) => item.trim())
      : undefined;
  const multiple =
    obj.multiple === true && (type === 'select' || type === 'file' || type === 'image')
      ? true
      : undefined;
  const placeholder =
    typeof obj.placeholder === 'string' && obj.placeholder.trim()
      ? obj.placeholder.trim()
      : undefined;
  const description =
    typeof obj.description === 'string' && obj.description.trim()
      ? obj.description.trim()
      : undefined;

  return {
    name: rawName,
    key: rawName,
    label,
    type,
    required: obj.required === true,
    ...(obj.defaultValue !== undefined ? { defaultValue: obj.defaultValue } : {}),
    ...(placeholder ? { placeholder } : {}),
    ...(description ? { description } : {}),
    ...(options?.length ? { options } : {}),
    ...(multiple ? { multiple: true } : {}),
  };
}

export function normalizeFlowInputFields(raw: unknown): NormalizedFlowInputField[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: NormalizedFlowInputField[] = [];
  for (const entry of raw) {
    const field = normalizeFlowInputField(entry);
    if (!field || seen.has(field.name)) continue;
    seen.add(field.name);
    out.push(field);
  }
  return out;
}

export function normalizeFlowInputPresets(raw: unknown): FlowInputPresetItem[] {
  if (!Array.isArray(raw)) return [];
  const out: FlowInputPresetItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    if (obj.id !== undefined && (typeof obj.id !== 'string' || !obj.id.trim())) continue;
    const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `preset-${out.length}`;
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : '';
    if (!name) continue;
    if (!obj.values || typeof obj.values !== 'object' || Array.isArray(obj.values)) continue;
    out.push({ id, name, values: obj.values as Record<string, unknown> });
  }
  return out;
}

/**
 * Seeds default form values from normalized `inputFields` (for booleans, numbers,
 * selects, JSON objects, and text defaults).
 */
export function buildInitialFlowInputValues(
  fields: readonly NormalizedFlowInputField[],
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.defaultValue !== undefined) {
      if (field.type === 'json' && typeof field.defaultValue === 'object') {
        values[field.name] = JSON.stringify(field.defaultValue, null, 2);
      } else {
        values[field.name] = field.defaultValue;
      }
    } else if (field.type === 'boolean') {
      values[field.name] = false;
    } else if (field.type === 'select' && field.multiple) {
      values[field.name] = [];
    }
  }
  return values;
}

function isEmptyInputValue(val: unknown): boolean {
  if (val === undefined || val === null) return true;
  if (typeof val === 'string') return val.trim() === '';
  if (Array.isArray(val)) return val.length === 0;
  return false;
}

/**
 * Coerces raw UI form state into host-ready `flows.start` input payload while
 * returning deterministic field validation errors without throwing.
 */
export function prepareFlowInputPayload(
  rawFields: readonly (NormalizedFlowInputField | Record<string, unknown>)[],
  rawValues: Record<string, unknown>,
): {
  payload: Record<string, unknown>;
  errors: Record<string, FlowInputValidationError>;
} {
  const fields = rawFields
    .map((f) => normalizeFlowInputField(f))
    .filter((f): f is NormalizedFlowInputField => Boolean(f));

  const payload: Record<string, unknown> = {};
  const errors: Record<string, FlowInputValidationError> = {};

  for (const field of fields) {
    const raw =
      rawValues[field.name] !== undefined
        ? rawValues[field.name]
        : field.defaultValue;

    if (field.type === 'boolean') {
      if (typeof raw === 'boolean') {
        payload[field.name] = raw;
      } else if (raw === 'true' || raw === 'false') {
        payload[field.name] = raw === 'true';
      } else if (field.required) {
        payload[field.name] = false;
      }
      continue;
    }

    if (isEmptyInputValue(raw)) {
      if (field.required) {
        errors[field.name] = 'REQUIRED';
      }
      continue;
    }

    if (field.type === 'number') {
      const numeric = typeof raw === 'number' ? raw : Number(String(raw).trim());
      if (!Number.isFinite(numeric)) {
        errors[field.name] = 'INVALID_NUMBER';
      } else {
        payload[field.name] = numeric;
      }
      continue;
    }

    if (field.type === 'select') {
      const allowed = field.options?.length ? new Set(field.options) : null;
      if (field.multiple) {
        const list = Array.isArray(raw)
          ? raw.map((v) => String(v).trim()).filter(Boolean)
          : [String(raw).trim()].filter(Boolean);
        if (list.length === 0) {
          if (field.required) errors[field.name] = 'REQUIRED';
        } else if (allowed && list.some((v) => !allowed.has(v))) {
          errors[field.name] = 'INVALID_OPTION';
        } else {
          payload[field.name] = list;
        }
      } else {
        const str = String(raw);
        if (allowed && !allowed.has(str)) {
          errors[field.name] = 'INVALID_OPTION';
        } else {
          payload[field.name] = str;
        }
      }
      continue;
    }

    if (field.type === 'json') {
      if (typeof raw === 'object' && raw !== null) {
        payload[field.name] = raw;
      } else {
        try {
          const parsed = JSON.parse(String(raw)) as unknown;
          if (parsed && typeof parsed === 'object') {
            payload[field.name] = parsed;
          } else {
            errors[field.name] = 'INVALID_JSON';
          }
        } catch {
          errors[field.name] = 'INVALID_JSON';
        }
      }
      continue;
    }

    if (field.type === 'file' || field.type === 'image') {
      const ids = Array.isArray(raw)
        ? raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim())
        : typeof raw === 'string' && raw.trim().length > 0
          ? [raw.trim()]
          : [];
      if (ids.length === 0) {
        if (field.required) errors[field.name] = 'REQUIRED';
        else errors[field.name] = 'INVALID_ATTACHMENT';
      } else {
        payload[field.name] = field.multiple ? ids : ids[0]!;
      }
      continue;
    }

    // text, textarea, directory
    payload[field.name] = String(raw);
  }

  return { payload, errors };
}

export type ParsedStructuredResult =
  | { kind: 'table'; columns: string[]; rows: Record<string, unknown>[] }
  | { kind: 'json'; value: unknown };

/**
 * Extracts structured JSON or tabular rows from a Flow run output when
 * `outputMode` is `'table'` or `'json'` (supports fenced ```json blocks or raw JSON).
 */
export function parseStructuredFlowOutput(
  text: string | undefined,
  outputMode?: 'markdown' | 'json' | 'table',
): ParsedStructuredResult | null {
  if (!text || !outputMode || outputMode === 'markdown') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  const candidates: string[] = [];
  const fenceMatch = /```(?:json)?\s*\n([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch?.[1]) candidates.push(fenceMatch[1].trim());
  candidates.push(trimmed);

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed === null || typeof parsed !== 'object') continue;

      if (outputMode === 'table') {
        const list = Array.isArray(parsed)
          ? parsed
          : Array.isArray((parsed as { items?: unknown }).items)
            ? ((parsed as { items: unknown[] }).items)
            : Array.isArray((parsed as { rows?: unknown }).rows)
              ? ((parsed as { rows: unknown[] }).rows)
              : null;
        if (list && list.length > 0 && list.every((row) => row && typeof row === 'object' && !Array.isArray(row))) {
          const rows = list as Record<string, unknown>[];
          const colSet = new Set<string>();
          for (const row of rows) {
            for (const key of Object.keys(row)) colSet.add(key);
          }
          const columns = [...colSet];
          if (columns.length > 0) {
            return { kind: 'table', columns, rows };
          }
        }
      }
      return { kind: 'json', value: parsed };
    } catch {
      // Try next candidate.
    }
  }
  return null;
}
