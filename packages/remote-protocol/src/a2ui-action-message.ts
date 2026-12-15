/**
 * Platform-agnostic A2UI card action presentation, structured metadata normalization,
 * legacy `[A2UI Action]` message parsing, and LLM prompt formatting shared across
 * Host, Desktop, and Mobile.
 */

import {
  buildA2uiSurface,
  extractBindingPath,
  getPointer,
  orderedSurfaceComponents,
  parseA2uiText,
  resolveActionPayload,
  resolveBoundValue,
  type A2uiComponentNode,
  type A2uiRecord,
  type A2uiSurfaceState,
  type A2uiUserAction,
} from './a2ui';

export type MessageCardActionField = {
  /** Field identifier in the card schema (e.g. 'mode'). */
  id: string;
  /** Human-readable field label shown on the card (e.g. 'Renewal mode'). */
  label: string;
  /** Human-readable formatted value shown to the user (e.g. 'Auto-renew'). */
  valueText: string;
};

export type MessageCardActionMeta = {
  version: 1;
  kind: 'a2ui';
  surfaceId: string;
  sourceComponentId: string;
  /** Machine action identifier (e.g. 'skip', 'confirm'). */
  actionName: string;
  /** Human-readable button label captured at click time (e.g. 'Skip', 'Confirm renewal'). */
  actionLabel: string;
  /** Optional card title captured from the originating surface. */
  cardTitle?: string;
  /** Visible form fields submitted with this action, ordered in card layout order. */
  fields?: MessageCardActionField[];
  /**
   * Full resolved A2UI action context forwarded to the LLM prompt (includes raw
   * option values, unchecked booleans, and hidden component/MCP keys; capped at 16 KB).
   */
  context?: Record<string, unknown>;
  /** ISO-8601 click timestamp. */
  submittedAt?: string;
};

export type A2uiResolvedSubmission = {
  action: A2uiUserAction;
  cardAction: MessageCardActionMeta;
  /** Clean human-readable text persisted in `Message.text` / `GroupMessage.text`. */
  displayText: string;
  /** Concise single-line summary for receipts and `submittedAction.summary`. */
  summary: string;
};

export type CardActionDisplayOptions = {
  locale?: string;
  booleanLabels?: { trueLabel: string; falseLabel: string };
  resolveActionLabel?: (actionName: string) => string | undefined;
  genericTitles?: readonly string[];
};

export type A2uiSurfaceLookupBlock = {
  kind?: unknown;
  surfaceId?: unknown;
  messages?: unknown;
  title?: unknown;
};

export type ExplicitCardFieldDescriptor = {
  id: string;
  label?: string;
  kind?: 'single_select' | 'multi_select' | 'text' | 'textarea' | 'number' | 'toggle' | 'date' | 'slider';
  options?: ReadonlyArray<{ value: string; label: string }>;
  initialValue?: unknown;
};

export const MAX_CARD_ACTION_TITLE_CHARS = 120;
export const MAX_CARD_ACTION_LABEL_CHARS = 80;
export const MAX_CARD_ACTION_ID_CHARS = 120;
export const MAX_CARD_ACTION_FIELDS = 12;
export const MAX_CARD_ACTION_FIELD_VALUE_CHARS = 500;
export const MAX_CARD_ACTION_CONTEXT_BYTES = 16_000;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SECRET_KEY_RE =
  /(?:^|[_-])(password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer[_-]?token|private[_-]?key|cvv|pin)(?:$|[_-])/i;
const DEFAULT_GENERIC_CARD_TITLES = new Set(['interactive card', '\u4ea4\u4e92\u5361\u7247']);
const INLINE_A2UI_FENCE_RE = /```a2ui[ \t]*\r?\n([\s\S]*?)```/gi;

function isSecretCardActionKey(key: string): boolean {
  const snake = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  return SECRET_KEY_RE.test(snake);
}

const LEGACY_A2UI_PREFIX = '[A2UI Action] ';
const LEGACY_A2UI_MESSAGE_RE = /^\[A2UI Action\] ([^\r\n]*)\r?\n```json\r?\n([\s\S]*?)\r?\n```\s*$/;

const COMMON_ACTION_LABELS_EN: Record<string, string> = {
  skip: 'Skip',
  submit: 'Submit',
  confirm: 'Confirm',
  cancel: 'Cancel',
  approve: 'Approve',
  reject: 'Reject',
  continue: 'Continue',
  retry: 'Retry',
  dismiss: 'Dismiss',
  done: 'Done',
  yes: 'Yes',
  no: 'No',
  save: 'Save',
  apply: 'Apply',
  keep: 'Keep',
  delete: 'Delete',
  close: 'Close',
};

function isZhLocale(locale?: string): boolean {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('zh');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cleanText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function cleanCardTitle(raw: unknown, genericTitles?: readonly string[]): string | undefined {
  const title = cleanText(raw, MAX_CARD_ACTION_TITLE_CHARS);
  if (!title) return undefined;
  const lower = title.toLowerCase();
  if (DEFAULT_GENERIC_CARD_TITLES.has(lower)) return undefined;
  if (genericTitles?.some((candidate) => candidate.trim().toLowerCase() === lower)) return undefined;
  return title;
}

function sanitizeJsonValue(value: unknown, depth = 0, budget: { nodes: number } = { nodes: 0 }): unknown {
  if (depth > 8 || ++budget.nodes > 512) return undefined;
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') return value.length > 4_000 ? value.slice(0, 4_000) : value;
  if (Array.isArray(value)) {
    const arr: unknown[] = [];
    for (const item of value.slice(0, 64)) {
      const clean = sanitizeJsonValue(item, depth + 1, budget);
      if (clean !== undefined) arr.push(clean);
    }
    return arr;
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (!k || k.length > 160 || FORBIDDEN_KEYS.has(k) || isSecretCardActionKey(k)) continue;
      const clean = sanitizeJsonValue(v, depth + 1, budget);
      if (clean !== undefined) out[k] = clean;
    }
    return out;
  }
  return undefined;
}

function sanitizeContextRecord(raw: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const sanitized = sanitizeJsonValue(raw);
  if (!isPlainRecord(sanitized)) return undefined;
  try {
    const encoded = JSON.stringify(sanitized);
    if (!encoded || utf8ByteLength(encoded) > MAX_CARD_ACTION_CONTEXT_BYTES) return undefined;
  } catch {
    return undefined;
  }
  return sanitized;
}

function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * Validates and normalizes an untrusted `MessageCardActionMeta` payload at Host/IPC/Mobile boundaries.
 */
export function normalizeMessageCardActionMeta(raw: unknown): MessageCardActionMeta | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.kind !== 'a2ui') return null;
  const surfaceId = cleanText(raw.surfaceId, MAX_CARD_ACTION_ID_CHARS);
  const sourceComponentId = cleanText(raw.sourceComponentId, MAX_CARD_ACTION_ID_CHARS);
  const actionName = cleanText(raw.actionName, MAX_CARD_ACTION_ID_CHARS);
  if (!surfaceId || !sourceComponentId || !actionName) return null;
  const actionLabel = cleanText(raw.actionLabel, MAX_CARD_ACTION_LABEL_CHARS) ?? actionName;
  const cardTitle = cleanCardTitle(raw.cardTitle);

  let fields: MessageCardActionField[] | undefined;
  if (Array.isArray(raw.fields)) {
    const cleanedFields: MessageCardActionField[] = [];
    const seenIds = new Set<string>();
    for (const entry of raw.fields.slice(0, MAX_CARD_ACTION_FIELDS)) {
      if (!isPlainRecord(entry)) continue;
      const id = cleanText(entry.id, MAX_CARD_ACTION_ID_CHARS);
      const label = cleanText(entry.label, MAX_CARD_ACTION_LABEL_CHARS);
      const valueText = cleanText(entry.valueText, MAX_CARD_ACTION_FIELD_VALUE_CHARS);
      if (!id || !label || !valueText) continue;
      if (FORBIDDEN_KEYS.has(id) || isSecretCardActionKey(id) || seenIds.has(id)) continue;
      seenIds.add(id);
      cleanedFields.push({ id, label, valueText });
    }
    if (cleanedFields.length > 0) fields = cleanedFields;
  }

  const context = sanitizeContextRecord(raw.context);
  const submittedAt = cleanText(raw.submittedAt, 64);

  return {
    version: 1,
    kind: 'a2ui',
    surfaceId,
    sourceComponentId,
    actionName,
    actionLabel,
    ...(cardTitle ? { cardTitle } : {}),
    ...(fields ? { fields } : {}),
    ...(context && Object.keys(context).length > 0 ? { context } : {}),
    ...(submittedAt ? { submittedAt } : {}),
  };
}

function fieldIdFromBinding(bindingPath: string | undefined, fallbackId: string): string {
  if (!bindingPath) return fallbackId;
  if (bindingPath.startsWith('/fields/')) {
    const key = bindingPath.slice('/fields/'.length).trim();
    if (key) return key;
  }
  const clean = bindingPath.startsWith('/') ? bindingPath.slice(1).trim() : bindingPath.trim();
  return clean || fallbackId;
}

function resolveStringBound(spec: unknown, model: Record<string, unknown>): string {
  const resolved = resolveBoundValue(spec, model);
  if (typeof resolved === 'string') return resolved.trim();
  if (typeof resolved === 'number' || typeof resolved === 'boolean') return String(resolved);
  return '';
}

type SurfaceFieldDescriptor = {
  id: string;
  bindingPath: string;
  label: string;
  kind: 'choice' | 'toggle' | 'text' | 'date' | 'slider';
  optionLabels?: Map<string, string>;
  initialValue?: unknown;
};

function extractSurfaceFieldDescriptors(
  surface: A2uiSurfaceState,
  model: Record<string, unknown>,
): SurfaceFieldDescriptor[] {
  const descriptors: SurfaceFieldDescriptor[] = [];
  const seen = new Set<string>();
  for (const node of orderedSurfaceComponents(surface)) {
    const p = node.props;
    if (node.type === 'ChoicePicker' || node.type === 'MultipleChoice') {
      const bindingPath = extractBindingPath(p.selections ?? p.value) ?? `/fields/${node.id}`;
      const id = fieldIdFromBinding(bindingPath, node.id);
      if (seen.has(id)) continue;
      seen.add(id);
      const label = resolveStringBound(p.label ?? p.description, model) || id;
      const optionLabels = new Map<string, string>();
      if (Array.isArray(p.options)) {
        for (const opt of p.options) {
          if (!opt || typeof opt !== 'object') continue;
          const row = opt as A2uiRecord;
          const val = typeof row.value === 'string' ? row.value : String(row.value ?? '');
          if (!val) continue;
          const optLabel = resolveStringBound(row.label, model) || val;
          optionLabels.set(val, optLabel);
        }
      }
      descriptors.push({
        id,
        bindingPath,
        label,
        kind: 'choice',
        optionLabels,
        initialValue: resolveBoundValue(p.selections ?? p.value, surface.dataModel),
      });
    } else if (node.type === 'CheckBox') {
      const bindingPath = extractBindingPath(p.value) ?? `/fields/${node.id}`;
      const id = fieldIdFromBinding(bindingPath, node.id);
      if (seen.has(id)) continue;
      seen.add(id);
      const label = resolveStringBound(p.label, model) || id;
      descriptors.push({
        id,
        bindingPath,
        label,
        kind: 'toggle',
        initialValue: resolveBoundValue(p.value, surface.dataModel),
      });
    } else if (node.type === 'TextField') {
      const bindingPath = extractBindingPath(p.text ?? p.value) ?? `/fields/${node.id}`;
      const id = fieldIdFromBinding(bindingPath, node.id);
      if (seen.has(id)) continue;
      seen.add(id);
      const label = resolveStringBound(p.label, model) || id;
      descriptors.push({
        id,
        bindingPath,
        label,
        kind: 'text',
        initialValue: resolveBoundValue(p.text ?? p.value, surface.dataModel),
      });
    } else if (node.type === 'DateTimeInput') {
      const bindingPath = extractBindingPath(p.value) ?? `/fields/${node.id}`;
      const id = fieldIdFromBinding(bindingPath, node.id);
      if (seen.has(id)) continue;
      seen.add(id);
      const label = resolveStringBound(p.label, model) || id;
      descriptors.push({
        id,
        bindingPath,
        label,
        kind: 'date',
        initialValue: resolveBoundValue(p.value, surface.dataModel),
      });
    } else if (node.type === 'Slider') {
      const bindingPath = extractBindingPath(p.value) ?? `/fields/${node.id}`;
      const id = fieldIdFromBinding(bindingPath, node.id);
      if (seen.has(id)) continue;
      seen.add(id);
      const label = resolveStringBound(p.label, model) || id;
      descriptors.push({
        id,
        bindingPath,
        label,
        kind: 'slider',
        initialValue: resolveBoundValue(p.value, surface.dataModel),
      });
    }
  }
  return descriptors;
}

/**
 * Resolves the human-readable label of an A2UI Button node (props.label / props.text / child Text nodes).
 */
export function resolveA2uiButtonLabel(
  surface: A2uiSurfaceState,
  buttonNode: A2uiComponentNode | undefined,
  model: Record<string, unknown>,
  fallback?: string,
): string {
  if (buttonNode) {
    const direct = resolveStringBound(buttonNode.props.label ?? buttonNode.props.text, model);
    if (direct) return direct;
    const childParts: string[] = [];
    for (const childId of buttonNode.childrenIds) {
      const child = surface.components.get(childId);
      if (!child || child.type !== 'Text') continue;
      const text = resolveStringBound(child.props.text ?? child.props.value, model);
      if (text) childParts.push(text);
    }
    if (childParts.length > 0) return childParts.join(' ');
  }
  return fallback?.trim() || 'Submit';
}

function resolveBooleanDisplay(value: boolean, options?: CardActionDisplayOptions): string {
  if (options?.booleanLabels) {
    return value ? options.booleanLabels.trueLabel : options.booleanLabels.falseLabel;
  }
  return value ? 'Yes' : 'No';
}

function formatFieldValueForDisplay(
  value: unknown,
  descriptor: Pick<SurfaceFieldDescriptor, 'kind' | 'optionLabels' | 'initialValue'> | undefined,
  allFieldsAreToggles: boolean,
  options?: CardActionDisplayOptions,
): string | undefined {
  if (value === undefined || value === null) return undefined;
  const listSep = isZhLocale(options?.locale) ? '\u3001' : ', ';

  if (typeof value === 'boolean') {
    if (!value) {
      const wasInitiallyTrue = descriptor?.initialValue === true;
      if (!wasInitiallyTrue && !allFieldsAreToggles) return undefined;
    }
    return resolveBooleanDisplay(value, options);
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const mapped = descriptor?.optionLabels?.get(trimmed) ?? trimmed;
    return mapped.slice(0, MAX_CARD_ACTION_FIELD_VALUE_CHARS);
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : undefined;
  }

  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (item === undefined || item === null) continue;
      const str = typeof item === 'string' ? item.trim() : String(item);
      if (!str) continue;
      parts.push(descriptor?.optionLabels?.get(str) ?? str);
    }
    if (parts.length === 0) return undefined;
    return parts.join(listSep).slice(0, MAX_CARD_ACTION_FIELD_VALUE_CHARS);
  }

  return undefined;
}

function formatVisibleFieldsFromContext(
  context: Record<string, unknown>,
  descriptors: readonly SurfaceFieldDescriptor[],
  actionContextSpec: unknown,
  options?: CardActionDisplayOptions,
  hasKnownSurface = false,
): MessageCardActionField[] {
  const byPath = new Map<string, SurfaceFieldDescriptor>();
  const byId = new Map<string, SurfaceFieldDescriptor>();
  const orderById = new Map<string, number>();
  descriptors.forEach((desc, idx) => {
    byPath.set(desc.bindingPath, desc);
    byId.set(desc.id, desc);
    orderById.set(desc.id, idx);
  });

  const hasVisibleDescriptors = descriptors.length > 0;
  const allFieldsAreToggles = hasVisibleDescriptors && descriptors.every((d) => d.kind === 'toggle');

  // When the originating card surface is known and declares zero visible input components
  // (e.g. a pure-button confirmation card with hidden technical `action.context` keys),
  // keep technical metadata in `cardAction.context` without exposing it in the user bubble.
  if (hasKnownSurface && !hasVisibleDescriptors) {
    return [];
  }

  // When the surface is known and the button omitted `action.context` (copying the whole
  // data model into `context`, e.g. `{ fields: { note: '...' } }`), extract each visible
  // descriptor directly by its JSON Pointer binding path (falling back to top-level key).
  if (hasKnownSurface && actionContextSpec === undefined) {
    const extracted: MessageCardActionField[] = [];
    for (const desc of descriptors) {
      if (!desc.id || FORBIDDEN_KEYS.has(desc.id) || isSecretCardActionKey(desc.id)) continue;
      const rawVal =
        (desc.bindingPath ? getPointer(context, desc.bindingPath) : undefined) ??
        (Object.hasOwn(context, desc.id) ? context[desc.id] : undefined);
      const valueText = formatFieldValueForDisplay(rawVal, desc, allFieldsAreToggles, options);
      if (!valueText) continue;
      const label = cleanText(desc.label, MAX_CARD_ACTION_LABEL_CHARS) ?? desc.id;
      const id = cleanText(desc.id, MAX_CARD_ACTION_ID_CHARS) ?? desc.id;
      extracted.push({ id, label, valueText });
      if (extracted.length >= MAX_CARD_ACTION_FIELDS) break;
    }
    return extracted;
  }

  // Map context key -> binding path declared on the button's action.context spec (if any).
  const specPathByKey = new Map<string, string>();
  if (Array.isArray(actionContextSpec)) {
    for (const entry of actionContextSpec) {
      if (!entry || typeof entry !== 'object') continue;
      const row = entry as A2uiRecord;
      const key = typeof row.key === 'string' ? row.key : undefined;
      const path = extractBindingPath(row.value);
      if (key && path) specPathByKey.set(key, path);
    }
  } else if (actionContextSpec && typeof actionContextSpec === 'object') {
    for (const [key, spec] of Object.entries(actionContextSpec as A2uiRecord)) {
      const path = extractBindingPath(spec);
      if (path) specPathByKey.set(key, path);
    }
  }

  const collected: Array<{ order: number; field: MessageCardActionField }> = [];
  let fallbackOrder = descriptors.length;

  for (const [key, rawVal] of Object.entries(context)) {
    if (!key || FORBIDDEN_KEYS.has(key) || isSecretCardActionKey(key)) continue;
    const specPath = specPathByKey.get(key);
    const descriptor = (specPath ? byPath.get(specPath) : undefined) ?? byId.get(key);

    // When the originating surface is known, hide any technical context key that does not
    // correspond to a visible form control while keeping it in `cardAction.context`.
    if (hasKnownSurface && !descriptor) continue;

    const valueText = formatFieldValueForDisplay(rawVal, descriptor, allFieldsAreToggles, options);
    if (!valueText) continue;

    const label = cleanText(descriptor?.label ?? key, MAX_CARD_ACTION_LABEL_CHARS) ?? key;
    const id = cleanText(descriptor?.id ?? key, MAX_CARD_ACTION_ID_CHARS) ?? key;
    const order = descriptor ? (orderById.get(descriptor.id) ?? fallbackOrder++) : fallbackOrder++;
    collected.push({ order, field: { id, label, valueText } });
  }

  collected.sort((a, b) => a.order - b.order);
  return collected.slice(0, MAX_CARD_ACTION_FIELDS).map((entry) => entry.field);
}

/**
 * Formats a `MessageCardActionMeta` into clean, multi-line human-readable text
 * suitable for `Message.text`, clipboard copy, edit prefill, share text, and Markdown export.
 */
export function formatCardActionDisplayText(
  meta: Pick<MessageCardActionMeta, 'actionLabel' | 'actionName' | 'fields'>,
  options?: CardActionDisplayOptions,
): string {
  const headline = (meta.actionLabel || meta.actionName || '').trim();
  const fields = meta.fields?.filter((f) => f.label && f.valueText) ?? [];
  if (fields.length === 0) return headline;
  const colon = isZhLocale(options?.locale) ? '\uFF1A' : ': ';
  const fieldLines = fields.map((f) => `${f.label}${colon}${f.valueText}`);
  return headline ? `${headline}\n${fieldLines.join('\n')}` : fieldLines.join('\n');
}

/**
 * Formats a `MessageCardActionMeta` into a concise single-line summary for sidebar previews,
 * quote reply previews, and submission receipts.
 */
export function formatCardActionSingleLineSummary(
  meta: Pick<MessageCardActionMeta, 'cardTitle' | 'actionLabel' | 'actionName' | 'fields'>,
  options?: CardActionDisplayOptions & { includeCardTitle?: boolean },
): string {
  const includeCardTitle = options?.includeCardTitle !== false;
  const action = (meta.actionLabel || meta.actionName || '').trim();
  const title = includeCardTitle ? cleanCardTitle(meta.cardTitle, options?.genericTitles) : undefined;
  const head = title && action ? `${title} · ${action}` : action || title || '';
  const fields = meta.fields?.filter((f) => f.label && f.valueText) ?? [];
  if (fields.length === 0) return head;
  const colon = isZhLocale(options?.locale) ? '\uFF1A' : ': ';
  const sep = isZhLocale(options?.locale) ? '\uFF0C' : ', ';
  const detail = fields
    .slice(0, 3)
    .map((f) => `${f.label}${colon}${f.valueText}`)
    .join(sep);
  if (!head) return detail;
  return isZhLocale(options?.locale) ? `${head}\uFF08${detail}\uFF09` : `${head} (${detail})`;
}

function escapePromptAttr(raw: string, maxLen = 120): string {
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/["<>]/g, '')
    .trim()
    .slice(0, maxLen);
}

/**
 * Formats a user message carrying structured `MessageCardActionMeta` for LLM prompt assembly.
 * Used identically for both the current turn and subsequent history replay to keep prefix caches stable.
 */
export function formatCardActionPromptContent(displayText: string, meta: MessageCardActionMeta): string {
  const cleanDisplay = displayText.trim() || formatCardActionDisplayText(meta);
  const attrs: string[] = [
    `surface="${escapePromptAttr(meta.surfaceId, MAX_CARD_ACTION_ID_CHARS)}"`,
    `component="${escapePromptAttr(meta.sourceComponentId, MAX_CARD_ACTION_ID_CHARS)}"`,
    `name="${escapePromptAttr(meta.actionName, MAX_CARD_ACTION_ID_CHARS)}"`,
  ];
  const cardTitle = cleanCardTitle(meta.cardTitle);
  if (cardTitle) {
    attrs.push(`card="${escapePromptAttr(cardTitle, MAX_CARD_ACTION_TITLE_CHARS)}"`);
  }
  const hasContext = Boolean(meta.context && Object.keys(meta.context).length > 0);
  if (!hasContext) {
    return `${cleanDisplay}\n\n<card_action ${attrs.join(' ')} />`;
  }
  let serialized = '{}';
  try {
    serialized = JSON.stringify(meta.context).replace(/<\//g, '<\\/');
  } catch {
    serialized = '{}';
  }
  return `${cleanDisplay}\n\n<card_action ${attrs.join(' ')}>\n${serialized}\n</card_action>`;
}

/**
 * Resolves a button click on a structured A2UI v0.8 / v0.9 surface into both the
 * machine `A2uiUserAction` payload and the clean human-readable `MessageCardActionMeta`.
 */
export function resolveA2uiSurfaceSubmission(params: {
  surface: A2uiSurfaceState;
  buttonNode?: A2uiComponentNode;
  actionSpec: A2uiRecord;
  sourceComponentId: string;
  model: Record<string, unknown>;
  fallbackActionLabel?: string;
  options?: CardActionDisplayOptions;
}): A2uiResolvedSubmission {
  const { surface, buttonNode, actionSpec, sourceComponentId, model, fallbackActionLabel, options } = params;
  const action = resolveActionPayload(actionSpec, surface.surfaceId, sourceComponentId, model);
  const actionLabel = resolveA2uiButtonLabel(surface, buttonNode, model, fallbackActionLabel || action.name);
  const cardTitle = cleanCardTitle(surface.title);
  const descriptors = extractSurfaceFieldDescriptors(surface, model);
  const fields = formatVisibleFieldsFromContext(action.context, descriptors, actionSpec.context, options, true);
  const sanitizedContext = sanitizeContextRecord(action.context);

  const cardAction: MessageCardActionMeta = {
    version: 1,
    kind: 'a2ui',
    surfaceId: action.surfaceId,
    sourceComponentId: action.sourceComponentId,
    actionName: action.name,
    actionLabel: cleanText(actionLabel, MAX_CARD_ACTION_LABEL_CHARS) ?? action.name,
    ...(cardTitle ? { cardTitle } : {}),
    ...(fields.length > 0 ? { fields } : {}),
    ...(sanitizedContext && Object.keys(sanitizedContext).length > 0 ? { context: sanitizedContext } : {}),
    submittedAt: action.timestamp,
  };

  const displayText = formatCardActionDisplayText(cardAction, options);
  const summary = formatCardActionSingleLineSummary(cardAction, { ...options, includeCardTitle: false });

  return { action, cardAction, displayText, summary };
}

/**
 * Resolves a submission from explicit card metadata (used by Mobile legacy flat blocks
 * where no full A2UI v0.9 component graph is present).
 */
export function resolveExplicitCardSubmission(params: {
  surfaceId: string;
  cardTitle?: string;
  sourceComponentId: string;
  actionName: string;
  actionLabel?: string;
  fields?: readonly ExplicitCardFieldDescriptor[];
  context: Record<string, unknown>;
  options?: CardActionDisplayOptions;
}): A2uiResolvedSubmission {
  const { surfaceId, cardTitle, sourceComponentId, actionName, actionLabel, fields = [], context, options } = params;
  const timestamp = new Date().toISOString();
  const action: A2uiUserAction = {
    name: actionName,
    surfaceId,
    sourceComponentId,
    timestamp,
    context,
  };

  const descriptors: SurfaceFieldDescriptor[] = fields.map((f) => ({
    id: f.id,
    bindingPath: `/fields/${f.id}`,
    label: f.label?.trim() || f.id,
    kind:
      f.kind === 'single_select' || f.kind === 'multi_select'
        ? 'choice'
        : f.kind === 'toggle'
          ? 'toggle'
          : f.kind === 'date'
            ? 'date'
            : f.kind === 'slider'
              ? 'slider'
              : 'text',
    ...(f.options?.length ? { optionLabels: new Map(f.options.map((o) => [o.value, o.label || o.value])) } : {}),
    initialValue: f.initialValue,
  }));

  const visibleFields = formatVisibleFieldsFromContext(context, descriptors, undefined, options, true);
  const sanitizedContext = sanitizeContextRecord(context);
  const cleanTitle = cleanCardTitle(cardTitle);

  const cardAction: MessageCardActionMeta = {
    version: 1,
    kind: 'a2ui',
    surfaceId,
    sourceComponentId,
    actionName,
    actionLabel: cleanText(actionLabel, MAX_CARD_ACTION_LABEL_CHARS) ?? actionName,
    ...(cleanTitle ? { cardTitle: cleanTitle } : {}),
    ...(visibleFields.length > 0 ? { fields: visibleFields } : {}),
    ...(sanitizedContext && Object.keys(sanitizedContext).length > 0 ? { context: sanitizedContext } : {}),
    submittedAt: timestamp,
  };

  const displayText = formatCardActionDisplayText(cardAction, options);
  const summary = formatCardActionSingleLineSummary(cardAction, { ...options, includeCardTitle: false });

  return { action, cardAction, displayText, summary };
}

function humanizeFallbackActionName(actionName: string, options?: CardActionDisplayOptions): string {
  const custom = options?.resolveActionLabel?.(actionName);
  if (custom?.trim()) return custom.trim();
  const lower = actionName.trim().toLowerCase();
  if (COMMON_ACTION_LABELS_EN[lower]) return COMMON_ACTION_LABELS_EN[lower]!;
  return actionName.trim();
}

const surfaceMapCache = new WeakMap<readonly A2uiSurfaceLookupBlock[], Map<string, A2uiSurfaceState>>();

/**
 * Indexes A2UI surface blocks into a `Map<surfaceId, A2uiSurfaceState>` keeping the
 * latest definition for duplicate surface IDs (e.g. multiple default `surface-1` cards).
 */
export function buildA2uiSurfaceMap(surfaceBlocks?: readonly A2uiSurfaceLookupBlock[]): Map<string, A2uiSurfaceState> {
  const map = new Map<string, A2uiSurfaceState>();
  if (!surfaceBlocks?.length) return map;
  for (const block of surfaceBlocks) {
    if (!block || block.kind !== 'a2ui') continue;
    const rawMessages = Array.isArray(block.messages)
      ? (block.messages.filter((m): m is A2uiRecord =>
          Boolean(m && typeof m === 'object' && !Array.isArray(m)),
        ) as A2uiRecord[])
      : typeof block.messages === 'string'
        ? parseA2uiText(block.messages)
        : [];
    if (rawMessages.length === 0) continue;
    const fallbackId =
      typeof block.surfaceId === 'string' && block.surfaceId.trim() ? block.surfaceId.trim() : 'surface-1';
    const surface = buildA2uiSurface(rawMessages, fallbackId);
    if (!surface.title && typeof block.title === 'string' && block.title.trim()) {
      surface.title = block.title.trim();
    }
    map.set(surface.surfaceId, surface);
    if (fallbackId !== surface.surfaceId) {
      map.set(fallbackId, surface);
    }
  }
  return map;
}

function findMatchingSurfaceState(
  surfaceId: string,
  surfaceBlocks?: readonly A2uiSurfaceLookupBlock[],
): A2uiSurfaceState | null {
  if (!surfaceBlocks?.length) return null;
  let cached = surfaceMapCache.get(surfaceBlocks);
  if (!cached) {
    cached = buildA2uiSurfaceMap(surfaceBlocks);
    surfaceMapCache.set(surfaceBlocks, cached);
  }
  return cached.get(surfaceId) ?? null;
}

function findMatchingButtonNode(
  surface: A2uiSurfaceState,
  sourceComponentId: string,
  actionName: string,
): A2uiComponentNode | undefined {
  const direct = surface.components.get(sourceComponentId);
  if (direct && direct.type === 'Button') return direct;
  for (const node of surface.components.values()) {
    if (node.type !== 'Button') continue;
    const rawAct = node.props.action;
    const nodeActionName =
      rawAct && typeof rawAct === 'object' && !Array.isArray(rawAct) && typeof (rawAct as A2uiRecord).name === 'string'
        ? ((rawAct as A2uiRecord).name as string).trim()
        : typeof rawAct === 'string'
          ? rawAct.trim()
          : node.id;
    if (nodeActionName === actionName) return node;
  }
  return undefined;
}

/**
 * Parses a legacy persisted `[A2UI Action] ...\n```json\n{...}\n```` user message into
 * clean `MessageCardActionMeta`. When `surfaceBlocks` from the same conversation are provided,
 * hydrates the original card title, button label, field labels, and option labels via `surfaceId`.
 */
export function parseLegacyA2uiActionMessage(
  rawText: string | null | undefined,
  options?: CardActionDisplayOptions & { surfaceBlocks?: readonly A2uiSurfaceLookupBlock[] },
): MessageCardActionMeta | null {
  if (typeof rawText !== 'string' || !rawText.startsWith(LEGACY_A2UI_PREFIX)) return null;
  const match = LEGACY_A2UI_MESSAGE_RE.exec(rawText);
  if (!match) return null;

  const summaryLine = (match[1] ?? '').trim();
  const jsonBody = match[2] ?? '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonBody);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) return null;

  const actionName = cleanText(parsed.name, MAX_CARD_ACTION_ID_CHARS);
  const surfaceId = cleanText(parsed.surfaceId, MAX_CARD_ACTION_ID_CHARS);
  if (!actionName || !surfaceId) return null;
  const sourceComponentId = cleanText(parsed.sourceComponentId, MAX_CARD_ACTION_ID_CHARS) ?? actionName;
  const context = sanitizeContextRecord(parsed.context) ?? {};
  const submittedAt = cleanText(parsed.timestamp, 64);

  const matchedSurface = findMatchingSurfaceState(surfaceId, options?.surfaceBlocks);
  if (matchedSurface) {
    const buttonNode = findMatchingButtonNode(matchedSurface, sourceComponentId, actionName);
    const rawActionSpec =
      buttonNode?.props.action && typeof buttonNode.props.action === 'object' && !Array.isArray(buttonNode.props.action)
        ? (buttonNode.props.action as A2uiRecord)
        : undefined;
    const actionLabel = resolveA2uiButtonLabel(
      matchedSurface,
      buttonNode,
      matchedSurface.dataModel,
      humanizeFallbackActionName(actionName, options),
    );
    const cardTitle = cleanCardTitle(matchedSurface.title, options?.genericTitles);
    const descriptors = extractSurfaceFieldDescriptors(matchedSurface, matchedSurface.dataModel);
    const fields = formatVisibleFieldsFromContext(context, descriptors, rawActionSpec?.context, options, true);

    return {
      version: 1,
      kind: 'a2ui',
      surfaceId,
      sourceComponentId,
      actionName,
      actionLabel: cleanText(actionLabel, MAX_CARD_ACTION_LABEL_CHARS) ?? actionName,
      ...(cardTitle ? { cardTitle } : {}),
      ...(fields.length > 0 ? { fields } : {}),
      ...(Object.keys(context).length > 0 ? { context } : {}),
      ...(submittedAt ? { submittedAt } : {}),
    };
  }

  // Fallback when source card is no longer present in the loaded transcript window:
  // prefer human-readable summary headline if it differs from raw `actionName` (e.g. Mobile legacy pure-button summary),
  // otherwise humanize well-known built-in action IDs (`skip` -> localized 'Skip').
  const hasContextEntries = Object.keys(context).length > 0;
  const derivedLabel =
    !hasContextEntries && summaryLine && summaryLine !== actionName && !summaryLine.includes('(')
      ? summaryLine
      : humanizeFallbackActionName(actionName, options);
  const fields = formatVisibleFieldsFromContext(context, [], undefined, options, false);

  return {
    version: 1,
    kind: 'a2ui',
    surfaceId,
    sourceComponentId,
    actionName,
    actionLabel: cleanText(derivedLabel, MAX_CARD_ACTION_LABEL_CHARS) ?? actionName,
    ...(fields.length > 0 ? { fields } : {}),
    ...(Object.keys(context).length > 0 ? { context } : {}),
    ...(submittedAt ? { submittedAt } : {}),
  };
}

/**
 * Single entry point for Desktop and Mobile UIs to resolve whether a user message
 * represents a structured A2UI card action (either persisted `cardAction` metadata
 * or a legacy `[A2UI Action]` JSON message).
 */
export function resolveUserMessageCardActionView(
  message: { text?: string | null; cardAction?: unknown } | null | undefined,
  options?: CardActionDisplayOptions & { surfaceBlocks?: readonly A2uiSurfaceLookupBlock[] },
): MessageCardActionMeta | null {
  if (!message) return null;
  if (message.cardAction !== undefined && message.cardAction !== null) {
    const normalized = normalizeMessageCardActionMeta(message.cardAction);
    if (normalized) return normalized;
  }
  if (typeof message.text === 'string' && message.text.startsWith(LEGACY_A2UI_PREFIX)) {
    return parseLegacyA2uiActionMessage(message.text, options);
  }
  return null;
}

/**
 * Resolves clean, human-readable text for a user message (copy, edit prefill, share text,
 * long-image export, search, Markdown export) without exposing legacy `[A2UI Action]` JSON.
 */
export function resolveUserMessagePlainDisplayText(
  message: { text?: string | null; cardAction?: unknown } | null | undefined,
  options?: CardActionDisplayOptions & { surfaceBlocks?: readonly A2uiSurfaceLookupBlock[] },
): string {
  if (!message) return '';
  const rawText = typeof message.text === 'string' ? message.text : '';
  const cardAction = resolveUserMessageCardActionView(message, options);
  if (!cardAction) return rawText;
  if (message.cardAction && rawText.trim() && !rawText.startsWith(LEGACY_A2UI_PREFIX)) {
    return rawText;
  }
  return formatCardActionDisplayText(cardAction, options);
}

/**
 * Collects all A2UI surface blocks from a conversation's message list (both structured
 * `uiBlocks` and inline fenced ```` ```a2ui ```` blocks in message text) so legacy
 * `[A2UI Action]` replies can hydrate their original card titles, button labels,
 * field labels, and option labels via `surfaceId`.
 */
export function collectA2uiBlocksFromMessages(
  messages: ReadonlyArray<{ text?: string | null; uiBlocks?: ReadonlyArray<unknown> | null }>,
): A2uiSurfaceLookupBlock[] {
  const blocks: A2uiSurfaceLookupBlock[] = [];
  for (const msg of messages) {
    if (Array.isArray(msg.uiBlocks)) {
      for (const block of msg.uiBlocks) {
        if (block && typeof block === 'object' && (block as A2uiSurfaceLookupBlock).kind === 'a2ui') {
          blocks.push(block as A2uiSurfaceLookupBlock);
        }
      }
    }
    if (typeof msg.text === 'string' && msg.text.includes('```a2ui')) {
      INLINE_A2UI_FENCE_RE.lastIndex = 0;
      let match: RegExpExecArray | null = INLINE_A2UI_FENCE_RE.exec(msg.text);
      while (match !== null) {
        const body = (match[1] ?? '').trim();
        if (body) {
          const parsed = parseA2uiText(body);
          if (parsed.length > 0) {
            blocks.push({ kind: 'a2ui', messages: parsed });
          }
        }
        match = INLINE_A2UI_FENCE_RE.exec(msg.text);
      }
    }
  }
  return blocks;
}

/**
 * Ensures a normalized `MessageCardActionMeta` exists for an A2UI user action,
 * falling back to constructing one from the raw `A2uiUserAction` and summary text.
 */
export function ensureCardActionMeta(
  act: A2uiUserAction,
  summary: string,
  cardAction?: MessageCardActionMeta,
): MessageCardActionMeta {
  if (cardAction) return cardAction;
  const sanitizedContext = sanitizeContextRecord(act.context);
  return {
    version: 1,
    kind: 'a2ui',
    surfaceId: act.surfaceId,
    sourceComponentId: act.sourceComponentId,
    actionName: act.name,
    actionLabel: cleanText(summary, MAX_CARD_ACTION_LABEL_CHARS) ?? act.name,
    ...(sanitizedContext && Object.keys(sanitizedContext).length > 0 ? { context: sanitizedContext } : {}),
    submittedAt: act.timestamp,
  };
}
