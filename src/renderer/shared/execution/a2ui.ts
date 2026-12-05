import type { Data } from '../../../shared/host';

export type A2uiComponentNode = {
  id: string;
  type: string;
  props: Data;
  childrenIds: string[];
};

export type A2uiSurfaceState = {
  surfaceId: string;
  rootId?: string;
  title?: string;
  components: Map<string, A2uiComponentNode>;
  dataModel: Record<string, unknown>;
};

export type A2uiUserAction = {
  name: string;
  surfaceId: string;
  sourceComponentId: string;
  timestamp: string;
  context: Record<string, unknown>;
};

/**
 * Parses a fenced `a2ui` block (JSONL, JSON array, or single envelope object) into A2UI message envelopes.
 */
export function parseA2uiText(raw: string): Data[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is Data => !!item && typeof item === 'object' && !Array.isArray(item));
    }
    if (parsed && typeof parsed === 'object') return [parsed as Data];
  } catch {
    // Fall back to JSONL line-by-line parsing (official A2UI streaming format).
  }
  const messages: Data[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const entry = line.trim();
    if (!entry) continue;
    try {
      const parsed = JSON.parse(entry);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        messages.push(parsed as Data);
      }
    } catch {
      // Ignore incomplete lines while streaming.
    }
  }
  return messages;
}

function normalizeComponent(raw: Data): A2uiComponentNode | undefined {
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : undefined;
  if (!id) return undefined;

  // Support A2UI v0.9 flat shape `{ id, component: 'Text', text: '...', children: [...] }`
  // as well as A2UI v0.8 nested shape `{ id, component: { Text: { text: { literalString: '...' }, children: { explicitList: [...] } } } }`.
  let type = '';
  let props: Data = {};
  if (typeof raw.component === 'string') {
    type = raw.component;
    const { id: _id, component: _c, ...rest } = raw;
    props = rest;
  } else if (raw.component && typeof raw.component === 'object' && !Array.isArray(raw.component)) {
    const entries = Object.entries(raw.component as Data);
    if (entries.length === 0) return undefined;
    const [kind, inner] = entries[0]!;
    type = kind;
    props = inner && typeof inner === 'object' && !Array.isArray(inner) ? (inner as Data) : {};
  } else if (typeof raw.type === 'string') {
    type = raw.type;
    const { id: _id, type: _t, ...rest } = raw;
    props = rest;
  } else {
    return undefined;
  }

  const childrenIds: string[] = [];
  const rawChildren = props.children;
  if (Array.isArray(rawChildren)) {
    for (const c of rawChildren) if (typeof c === 'string') childrenIds.push(c);
  } else if (rawChildren && typeof rawChildren === 'object') {
    const explicit = (rawChildren as Data).explicitList;
    if (Array.isArray(explicit)) {
      for (const c of explicit) if (typeof c === 'string') childrenIds.push(c);
    }
  }
  if (typeof props.child === 'string') childrenIds.push(props.child);

  return { id, type, props, childrenIds };
}

function decodeV08Contents(contents: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!Array.isArray(contents)) return out;
  for (const item of contents) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Data;
    const key = typeof row.key === 'string' ? row.key : undefined;
    if (!key) continue;
    if (typeof row.valueString === 'string') out[key] = row.valueString;
    else if (typeof row.valueNumber === 'number') out[key] = row.valueNumber;
    else if (typeof row.valueBoolean === 'boolean') out[key] = row.valueBoolean;
    else if (Array.isArray(row.valueMap)) out[key] = decodeV08Contents(row.valueMap);
  }
  return out;
}

/**
 * Reads a value at a JSON Pointer path (`/a/b`) from a plain object data model.
 */
export function getPointer(model: Record<string, unknown>, pointer: string): unknown {
  const clean = pointer.startsWith('/') ? pointer.slice(1) : pointer;
  if (!clean) return model;
  const parts = clean.split('/').map((p) => p.replaceAll('~1', '/').replaceAll('~0', '~'));
  let cur: unknown = model;
  for (const part of parts) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * Immutably sets a value at a JSON Pointer path (`/a/b`) inside a surface data model.
 */
export function setPointer(model: Record<string, unknown>, pointer: string, value: unknown): Record<string, unknown> {
  const clean = pointer.startsWith('/') ? pointer.slice(1) : pointer;
  if (!clean) {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? { ...(value as Record<string, unknown>) }
      : model;
  }
  const parts = clean.split('/').map((p) => p.replaceAll('~1', '/').replaceAll('~0', '~'));
  const root: Record<string, unknown> = structuredClone(model);
  let cur: Record<string, unknown> = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i]!;
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return model;
    const next = cur[key];
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      cur[key] = {};
    }
    cur = cur[key] as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1]!;
  if (leaf === '__proto__' || leaf === 'constructor' || leaf === 'prototype') return model;
  cur[leaf] = value;
  return root;
}

/**
 * Resolves A2UI bound values (`{ path }`, `{ literalString }`, `{ literalNumber }`, `{ literalBoolean }`, or raw literals).
 */
export function resolveBoundValue(spec: unknown, model: Record<string, unknown>): unknown {
  if (spec === null || spec === undefined) return undefined;
  if (typeof spec !== 'object' || Array.isArray(spec)) return spec;
  const obj = spec as Data;
  if (typeof obj.path === 'string') {
    const fromModel = getPointer(model, obj.path);
    if (fromModel !== undefined) return fromModel;
  }
  if (typeof obj.literalString === 'string') return obj.literalString;
  if (typeof obj.literalNumber === 'number') return obj.literalNumber;
  if (typeof obj.literalBoolean === 'boolean') return obj.literalBoolean;
  if (Array.isArray(obj.literalArray)) return obj.literalArray;
  return undefined;
}

export function extractBindingPath(spec: unknown): string | undefined {
  if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
    const path = (spec as Data).path;
    if (typeof path === 'string' && path.trim()) return path.trim();
  }
  return undefined;
}

/**
 * Folds an ordered stream of A2UI v0.8 / v0.9 envelopes into a renderable surface snapshot.
 */
export function buildA2uiSurface(messages: Data[], fallbackSurfaceId = 'surface-1'): A2uiSurfaceState {
  let surfaceId = fallbackSurfaceId;
  let rootId: string | undefined;
  let title: string | undefined;
  const components = new Map<string, A2uiComponentNode>();
  let dataModel: Record<string, unknown> = {};

  for (const msg of messages) {
    if (msg.createSurface && typeof msg.createSurface === 'object') {
      const env = msg.createSurface as Data;
      if (typeof env.surfaceId === 'string') surfaceId = env.surfaceId;
      if (typeof env.title === 'string') title = env.title;
      if (typeof env.root === 'string') rootId = env.root;
    }
    const compEnvelope = (msg.updateComponents ?? msg.surfaceUpdate) as Data | undefined;
    if (compEnvelope && typeof compEnvelope === 'object') {
      if (typeof compEnvelope.surfaceId === 'string') surfaceId = compEnvelope.surfaceId;
      if (typeof compEnvelope.root === 'string') rootId = compEnvelope.root;
      if (Array.isArray(compEnvelope.components)) {
        for (const item of compEnvelope.components) {
          if (!item || typeof item !== 'object') continue;
          const node = normalizeComponent(item as Data);
          if (node) components.set(node.id, node);
        }
      }
    }
    if (msg.beginRendering && typeof msg.beginRendering === 'object') {
      const env = msg.beginRendering as Data;
      if (typeof env.surfaceId === 'string') surfaceId = env.surfaceId;
      if (typeof env.root === 'string') rootId = env.root;
    }
    const dataEnvelope = (msg.updateDataModel ?? msg.dataModelUpdate) as Data | undefined;
    if (dataEnvelope && typeof dataEnvelope === 'object') {
      if (typeof dataEnvelope.surfaceId === 'string') surfaceId = dataEnvelope.surfaceId;
      const path = typeof dataEnvelope.path === 'string' ? dataEnvelope.path : '/';
      if (Object.hasOwn(dataEnvelope, 'value')) {
        dataModel = setPointer(dataModel, path, dataEnvelope.value);
      } else if (Array.isArray(dataEnvelope.contents)) {
        const decoded = decodeV08Contents(dataEnvelope.contents);
        if (path === '/' || !path) {
          dataModel = { ...dataModel, ...decoded };
        } else {
          dataModel = setPointer(dataModel, path, decoded);
        }
      }
    }
  }

  if (!rootId) {
    rootId = components.has('root') ? 'root' : components.keys().next().value;
  }

  return { surfaceId, rootId, title, components, dataModel };
}

/**
 * Resolves an A2UI button action's context declarations against the current reactive data model.
 */
export function resolveActionPayload(
  actionSpec: Data,
  surfaceId: string,
  sourceComponentId: string,
  model: Record<string, unknown>,
): A2uiUserAction {
  const name =
    typeof actionSpec.name === 'string' && actionSpec.name.trim() ? actionSpec.name.trim() : sourceComponentId;
  const context: Record<string, unknown> = {};
  if (Array.isArray(actionSpec.context)) {
    for (const entry of actionSpec.context) {
      if (!entry || typeof entry !== 'object') continue;
      const row = entry as Data;
      if (typeof row.key === 'string') {
        context[row.key] = resolveBoundValue(row.value, model);
      }
    }
  } else if (actionSpec.context && typeof actionSpec.context === 'object') {
    for (const [key, spec] of Object.entries(actionSpec.context as Data)) {
      context[key] = resolveBoundValue(spec, model);
    }
  } else {
    Object.assign(context, model);
  }
  return {
    name,
    surfaceId,
    sourceComponentId,
    timestamp: new Date().toISOString(),
    context,
  };
}

/**
 * Formats an A2UI card action into the structured user message delivered to a BOT or Group session.
 */
export function formatA2uiActionMessage(summary: string, action: A2uiUserAction): string {
  return `[A2UI Action] ${summary}\n\`\`\`json\n${JSON.stringify(action, null, 2)}\n\`\`\``;
}
