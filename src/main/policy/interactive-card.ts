import { randomUUID as id } from 'node:crypto';
import { HostError, type A2uiSurfaceBlock, type Data, type ToolDefinition } from '../../shared/host';

function valueType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function text(value: unknown, field: string, max = 16_000): string {
  if (typeof value !== 'string') {
    const received = valueType(value);
    throw new HostError('INVALID_FIELD', {
      field,
      expected: 'string',
      received,
      reason: value === undefined ? 'Required non-empty string' : `Expected a non-empty string (received ${received})`,
    });
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new HostError('INVALID_FIELD', { field, reason: 'Required non-empty string' });
  }
  if (value.length > max) {
    throw new HostError('INVALID_FIELD', { field, reason: `Must be at most ${max} characters` });
  }
  return trimmed;
}

function optionalText(value: unknown, field: string, max = 16_000): string | undefined {
  return value === undefined || value === null || value === '' ? undefined : text(value, field, max);
}

export const MAX_CARD_FIELDS = 12;
export const MAX_CARD_OPTIONS = 20;
export const MAX_CARD_ACTIONS = 4;
export const MAX_CARD_INPUT_BYTES = 32_000;

const IDENTIFIER_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SECRET_FIELD_PATTERN =
  /(?:^|[_-])(password|passwd|secret|api[_-]?key|access[_-]?token|private[_-]?key|cvv|pin)(?:$|[_-])/i;

const FIELD_TYPES = new Set<InteractiveCardFieldType>([
  'single_select',
  'multi_select',
  'text',
  'textarea',
  'number',
  'toggle',
  'date',
]);

const ACTION_STYLES = new Set<InteractiveCardActionStyle>(['primary', 'secondary', 'danger']);

export type InteractiveCardFieldType =
  | 'single_select'
  | 'multi_select'
  | 'text'
  | 'textarea'
  | 'number'
  | 'toggle'
  | 'date';

export type InteractiveCardActionStyle = 'primary' | 'secondary' | 'danger';

export type InteractiveCardOption = {
  value: string;
  label: string;
};

export type InteractiveCardField = {
  id: string;
  type: InteractiveCardFieldType;
  label: string;
  placeholder?: string;
  defaultValue?: string | number | boolean | string[];
  options?: InteractiveCardOption[];
  required: boolean;
};

export type InteractiveCardAction = {
  id: string;
  label: string;
  style: InteractiveCardActionStyle;
};

export type CompiledInteractiveCard = {
  block: A2uiSurfaceBlock;
  title: string;
  fieldCount: number;
  actionCount: number;
};

/**
 * Built-in read-only presentation tool that compiles a concise structured specification
 * into a native TideHand Google A2UI v0.9 interactive card.
 */
export const RENDER_INTERACTIVE_CARD_TOOL: ToolDefinition = {
  name: 'render_interactive_card',
  description: 'Render interactive choice/form/confirm card (no secrets).',
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string' },
      description: { type: 'string' },
      fields: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            type: {
              type: 'string',
              enum: ['single_select', 'multi_select', 'text', 'textarea', 'number', 'toggle', 'date'],
            },
            label: { type: 'string' },
            placeholder: { type: 'string' },
            defaultValue: {},
            required: { type: 'boolean' },
            options: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  value: { type: 'string' },
                  label: { type: 'string' },
                },
                required: ['value'],
                additionalProperties: false,
              },
            },
          },
          required: ['id', 'type', 'label'],
          additionalProperties: false,
        },
      },
      actions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            label: { type: 'string' },
            style: { type: 'string', enum: ['primary', 'secondary', 'danger'] },
          },
          required: ['id', 'label'],
          additionalProperties: false,
        },
      },
    },
    required: ['title'],
    additionalProperties: false,
  },
};

function parseIdentifier(raw: unknown, field: string): string {
  const value = text(raw, field, 64);
  if (!IDENTIFIER_PATTERN.test(value) || FORBIDDEN_KEYS.has(value)) {
    throw new HostError('INVALID_FIELD', { field });
  }
  return value;
}

function parseOptions(raw: unknown, fieldId: string): InteractiveCardOption[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_CARD_OPTIONS) {
    throw new HostError('INVALID_FIELD', { field: `fields.${fieldId}.options` });
  }
  const seen = new Set<string>();
  const options: InteractiveCardOption[] = [];
  for (const entry of raw) {
    let value: string;
    let label: string;
    if (typeof entry === 'string') {
      value = text(entry, `fields.${fieldId}.options`, 120);
      label = value;
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const row = entry as Data;
      value = text(row.value, `fields.${fieldId}.options.value`, 120);
      label = optionalText(row.label, `fields.${fieldId}.options.label`, 120) ?? value;
    } else {
      throw new HostError('INVALID_FIELD', { field: `fields.${fieldId}.options` });
    }
    if (seen.has(value)) throw new HostError('INVALID_FIELD', { field: `fields.${fieldId}.options` });
    seen.add(value);
    options.push({ value, label });
  }
  return options;
}

function parseDefaultValue(
  type: InteractiveCardFieldType,
  raw: unknown,
  options: InteractiveCardOption[] | undefined,
  fieldId: string,
): string | number | boolean | string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const fieldPath = `fields.${fieldId}.defaultValue`;
  if (type === 'single_select') {
    const allowed = new Set((options ?? []).map((o) => o.value));
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return undefined;
      if (!allowed.has(trimmed)) throw new HostError('INVALID_FIELD', { field: fieldPath });
      return trimmed;
    }
    if (Array.isArray(raw) && raw.length <= 1 && (raw.length === 0 || typeof raw[0] === 'string')) {
      const trimmed = typeof raw[0] === 'string' ? raw[0].trim() : '';
      if (!trimmed) return undefined;
      if (!allowed.has(trimmed)) throw new HostError('INVALID_FIELD', { field: fieldPath });
      return trimmed;
    }
    throw new HostError('INVALID_FIELD', { field: fieldPath });
  }
  if (type === 'multi_select') {
    if (!Array.isArray(raw)) throw new HostError('INVALID_FIELD', { field: fieldPath });
    const allowed = new Set((options ?? []).map((o) => o.value));
    const unique: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string' || !allowed.has(item.trim())) {
        throw new HostError('INVALID_FIELD', { field: fieldPath });
      }
      const trimmed = item.trim();
      if (!unique.includes(trimmed)) unique.push(trimmed);
    }
    return unique;
  }
  if (type === 'toggle') {
    if (typeof raw !== 'boolean') throw new HostError('INVALID_FIELD', { field: fieldPath });
    return raw;
  }
  if (type === 'number') {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw.trim() && Number.isFinite(Number(raw.trim()))) return Number(raw.trim());
    throw new HostError('INVALID_FIELD', { field: fieldPath });
  }
  if (typeof raw !== 'string' || raw.length > 4_000) {
    throw new HostError('INVALID_FIELD', { field: fieldPath });
  }
  return raw;
}

function parseFields(raw: unknown): InteractiveCardField[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_CARD_FIELDS) {
    throw new HostError('INVALID_FIELD', { field: 'fields' });
  }
  const seen = new Set<string>();
  const fields: InteractiveCardField[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new HostError('INVALID_FIELD', { field: 'fields' });
    }
    const row = entry as Data;
    const fieldId = parseIdentifier(row.id, 'fields.id');
    if (seen.has(fieldId)) throw new HostError('INVALID_FIELD', { field: 'fields.id' });
    if (SECRET_FIELD_PATTERN.test(fieldId)) {
      throw new HostError('CARD_SECRET_FIELD_FORBIDDEN', { fieldId });
    }
    seen.add(fieldId);
    const kind = row.type;
    if (typeof kind !== 'string' || !FIELD_TYPES.has(kind as InteractiveCardFieldType)) {
      throw new HostError('INVALID_FIELD', { field: `fields.${fieldId}.type` });
    }
    const type = kind as InteractiveCardFieldType;
    const label = text(row.label, `fields.${fieldId}.label`, 120);
    const placeholder = optionalText(row.placeholder, `fields.${fieldId}.placeholder`, 160);
    const options =
      type === 'single_select' || type === 'multi_select' ? parseOptions(row.options, fieldId) : undefined;
    const defaultValue = parseDefaultValue(type, row.defaultValue, options, fieldId);
    fields.push({
      id: fieldId,
      type,
      label,
      ...(placeholder ? { placeholder } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      ...(options ? { options } : {}),
      required: row.required === true,
    });
  }
  return fields;
}

function parseActions(raw: unknown, hasFields: boolean): InteractiveCardAction[] {
  if (raw === undefined) {
    return hasFields ? [{ id: 'submit', label: 'Submit', style: 'primary' }] : [];
  }
  if (!Array.isArray(raw) || raw.length > MAX_CARD_ACTIONS) {
    throw new HostError('INVALID_FIELD', { field: 'actions' });
  }
  const seen = new Set<string>();
  const parsed: Array<{ id: string; label: string; style?: InteractiveCardActionStyle }> = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new HostError('INVALID_FIELD', { field: 'actions' });
    }
    const row = entry as Data;
    const actionId = parseIdentifier(row.id, 'actions.id');
    if (seen.has(actionId)) throw new HostError('INVALID_FIELD', { field: 'actions.id' });
    seen.add(actionId);
    const label = text(row.label, `actions.${actionId}.label`, 60);
    let style: InteractiveCardActionStyle | undefined;
    if (row.style !== undefined) {
      if (typeof row.style !== 'string' || !ACTION_STYLES.has(row.style as InteractiveCardActionStyle)) {
        throw new HostError('INVALID_FIELD', { field: `actions.${actionId}.style` });
      }
      style = row.style as InteractiveCardActionStyle;
    }
    parsed.push({ id: actionId, label, style });
  }
  const hasExplicitStyle = parsed.some((item) => item.style !== undefined);
  return parsed.map((item, index) => ({
    id: item.id,
    label: item.label,
    style: item.style ?? (!hasExplicitStyle && index === 0 ? 'primary' : 'secondary'),
  }));
}

/**
 * Validates structured card parameters and compiles them deterministically into a
 * Google A2UI v0.9 `A2uiSurfaceBlock` compatible with TideHand's native `A2uiCard`.
 */
export function compileInteractiveCard(input: Data): CompiledInteractiveCard {
  const serializedBytes = Buffer.byteLength(JSON.stringify(input ?? {}), 'utf8');
  if (serializedBytes > MAX_CARD_INPUT_BYTES) {
    throw new HostError('INVALID_TOOL_INPUT', { maxBytes: MAX_CARD_INPUT_BYTES });
  }

  const title = text(input.title, 'title', 120);
  const description = optionalText(input.description, 'description', 1_000);
  const fields = parseFields(input.fields);
  const actions = parseActions(input.actions, fields.length > 0);
  if (fields.length === 0 && actions.length === 0) {
    throw new HostError('INVALID_FIELD', { field: 'actions' });
  }
  if (actions.length === 0) {
    actions.push({ id: 'submit', label: 'Submit', style: 'primary' });
  }

  const blockUid = id();
  const surfaceId = `card-${blockUid.slice(0, 8)}`;
  const rootChildren: string[] = [];
  const components: Data[] = [];
  const initialFieldValues: Record<string, unknown> = {};
  const actionContext: Record<string, Data> = {};

  if (description) {
    rootChildren.push('card-description');
    components.push({
      id: 'card-description',
      component: 'Text',
      text: description,
      usageHint: 'body',
    });
  }

  for (const field of fields) {
    const componentId = `field-${field.id}`;
    const bindingPath = `/fields/${field.id}`;
    rootChildren.push(componentId);
    actionContext[field.id] = { path: bindingPath };

    if (field.type === 'single_select') {
      initialFieldValues[field.id] = typeof field.defaultValue === 'string' ? [field.defaultValue] : [];
      components.push({
        id: componentId,
        component: 'ChoicePicker',
        label: field.label,
        variant: 'singleSelection',
        maxAllowedSelections: 1,
        ...(field.required ? { required: true } : {}),
        selections: { path: bindingPath },
        options: (field.options ?? []).map((opt) => ({ value: opt.value, label: opt.label })),
      });
    } else if (field.type === 'multi_select') {
      initialFieldValues[field.id] = Array.isArray(field.defaultValue) ? field.defaultValue : [];
      components.push({
        id: componentId,
        component: 'ChoicePicker',
        label: field.label,
        variant: 'multipleSelection',
        maxAllowedSelections: Math.max(2, field.options?.length ?? 2),
        ...(field.required ? { required: true } : {}),
        selections: { path: bindingPath },
        options: (field.options ?? []).map((opt) => ({ value: opt.value, label: opt.label })),
      });
    } else if (field.type === 'toggle') {
      initialFieldValues[field.id] = field.defaultValue === true;
      components.push({
        id: componentId,
        component: 'CheckBox',
        label: field.label,
        value: { path: bindingPath },
      });
    } else if (field.type === 'date') {
      initialFieldValues[field.id] = typeof field.defaultValue === 'string' ? field.defaultValue : '';
      components.push({
        id: componentId,
        component: 'DateTimeInput',
        label: field.label,
        enableDate: true,
        ...(field.required ? { required: true } : {}),
        value: { path: bindingPath },
      });
    } else {
      initialFieldValues[field.id] = field.defaultValue !== undefined ? String(field.defaultValue) : '';
      components.push({
        id: componentId,
        component: 'TextField',
        label: field.label,
        ...(field.placeholder ? { placeholder: field.placeholder } : {}),
        ...(field.type === 'textarea' ? { textFieldType: 'longText', multiline: true } : {}),
        ...(field.type === 'number' ? { textFieldType: 'number' } : {}),
        ...(field.required ? { required: true } : {}),
        text: { path: bindingPath },
      });
    }
  }

  const actionIds: string[] = [];
  for (const action of actions) {
    const btnId = `action-${action.id}`;
    actionIds.push(btnId);
    components.push({
      id: btnId,
      component: 'Button',
      label: action.label,
      primary: action.style === 'primary',
      variant: action.style,
      validates: action.style === 'primary' || action.id === 'submit',
      action: {
        name: action.id,
        ...(Object.keys(actionContext).length > 0 ? { context: actionContext } : {}),
      },
    });
  }

  rootChildren.push('card-actions');
  components.push({ id: 'card-actions', component: 'Row', children: actionIds });

  const messages: Data[] = [
    { createSurface: { surfaceId, title, root: 'root' } },
    {
      updateComponents: {
        surfaceId,
        root: 'root',
        components: [{ id: 'root', component: 'Column', children: rootChildren }, ...components],
      },
    },
  ];

  if (fields.length > 0) {
    messages.push({
      updateDataModel: {
        surfaceId,
        path: '/fields',
        value: initialFieldValues,
      },
    });
  }

  const block: A2uiSurfaceBlock = {
    id: `a2ui:${blockUid}`,
    kind: 'a2ui',
    surfaceId,
    messages,
  };

  return {
    block,
    title,
    fieldCount: fields.length,
    actionCount: actions.length,
  };
}
