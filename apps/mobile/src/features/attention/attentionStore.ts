import { createCardActionDisplayOptions } from '@tidehand/i18n';
import {
  ARTIFACT_EGRESS_GUARD_BODY,
  ARTIFACT_SANDBOX_CSP,
  buildA2uiSurface,
  buildFallbackAttentionPresentation,
  hasApprovalContext,
  buildSandboxedArtifactDocument,
  extractBindingPath,
  formatA2uiActionMessage,
  formatCardActionDisplayText,
  getPointer,
  isHighRiskAttentionDetails,
  isReadonlyDelegatedApproval,
  orderedSurfaceComponents,
  RemoteProtocolError,
  resolveA2uiSurfaceSubmission,
  resolveActionPayload,
  resolveBoundValue,
  resolveExplicitCardSubmission,
  setPointer,
  type A2uiRecord,
  type A2uiSurfaceState,
  type AttentionFullPayloadResponse,
  type MessageCardActionMeta,
  type RemoteRpcClient,
} from '@tidehand/remote-protocol';

export interface MobileAttentionItem {
  id: string;
  version: number;
  runId: string;
  kind: 'approval' | 'input';
  status: string;
  details: Record<string, unknown>;
  createdAt: number;
  expiresAt?: number;
  delegatedToOwner?: boolean;
  approvalViewMode?: 'actionable' | 'readonly_waiting';
  canCancelRequest?: boolean;
  cancelTargetRunId?: string;
  redactedCategory?: string;
  requestedByPrincipalId?: string;
  requestedByDisplayName?: string;
}

export interface A2uiSurfaceActionInput {
  blockId?: string;
  surfaceId?: string;
  sourceComponentId?: string;
  actionName?: string;
  actionLabel?: string;
  actionId?: string;
  runId?: string;
  messageId?: string;
  botId?: string;
  sessionId?: string;
  groupChatId?: string;
  groupSessionId?: string;
  values?: Record<string, unknown>;
  payload?: Record<string, unknown>;
  summary?: string;
  displayText?: string;
  cardAction?: MessageCardActionMeta;
  dismiss?: boolean;
  requestId?: string;
}

export interface MobileA2uiOption {
  value: string;
  label: string;
}

export interface MobileA2uiField {
  id: string;
  /** Original A2UI JSON Pointer path when bound to the surface data model (e.g. `/form/email`). */
  bindingPath?: string;
  kind: 'single_select' | 'multi_select' | 'text' | 'textarea' | 'number' | 'toggle' | 'date' | 'slider';
  label: string;
  placeholder?: string;
  required?: boolean;
  options?: MobileA2uiOption[];
  min?: number;
  max?: number;
  step?: number;
}

export interface MobileA2uiImage {
  id: string;
  url: string;
  alt?: string;
}

export interface MobileA2uiAction {
  name: string;
  label: string;
  sourceComponentId: string;
  style: 'primary' | 'secondary' | 'danger';
  validates: boolean;
  /** Original A2UI action spec (preserving `action.context` bindings when present). */
  rawActionSpec?: Record<string, unknown>;
}

export interface MobileA2uiCardSpec {
  surfaceId: string;
  title: string;
  description: string;
  images?: MobileA2uiImage[];
  fields: MobileA2uiField[];
  actions: MobileA2uiAction[];
  initialValues: Record<string, unknown>;
  /** Initial folded A2UI surface data model for pointer-aware action context evaluation. */
  dataModel?: Record<string, unknown>;
  /** Full folded A2UI surface state for shared label-aware submission formatting. */
  surfaceState?: A2uiSurfaceState;
  isStructured: boolean;
}

/**
 * Resolves the clean human-readable message text and structured `MessageCardActionMeta`
 * payload sent over `conversations.send` / `groupChats.send` for a mobile A2UI action.
 */
export function resolveMobileA2uiSendPayload(
  input: A2uiSurfaceActionInput,
  locale?: string,
): { text: string; cardAction: MessageCardActionMeta } {
  const actionName = input.actionName ?? input.actionId ?? 'submit';
  const context = input.values ?? input.payload ?? {};
  const cardAction: MessageCardActionMeta = input.cardAction ?? {
    version: 1,
    kind: 'a2ui',
    surfaceId: input.surfaceId ?? input.blockId ?? 'surface-1',
    sourceComponentId: input.sourceComponentId ?? actionName,
    actionName,
    actionLabel: input.actionLabel?.trim() || input.summary?.trim() || actionName,
    ...(Object.keys(context).length > 0 ? { context } : {}),
    submittedAt: new Date().toISOString(),
  };
  const text = input.displayText?.trim() || formatCardActionDisplayText(cardAction, { locale });
  return { text, cardAction };
}

/**
 * Formats a mobile A2UI submission into the structured `[A2UI Action]` message
 * matching Desktop so BOT and Group sessions process it identically.
 */
export function formatMobileA2uiActionMessage(input: A2uiSurfaceActionInput): string {
  const actionName = input.actionName ?? input.actionId ?? 'submit';
  const context = input.values ?? input.payload ?? {};
  const summary =
    input.summary?.trim() ||
    (() => {
      const entries = Object.entries(context)
        .filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0))
        .slice(0, 6)
        .map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(', ') : typeof v === 'string' ? v : JSON.stringify(v)}`);
      return entries.length ? `${actionName} (${entries.join(', ')})` : actionName;
    })();
  return formatA2uiActionMessage(summary, {
    name: actionName,
    surfaceId: input.surfaceId ?? input.blockId ?? 'surface-1',
    sourceComponentId: input.sourceComponentId ?? actionName,
    timestamp: new Date().toISOString(),
    context,
  });
}

function resolveA2uiString(raw: unknown, model: Record<string, unknown>): string {
  const resolved = resolveBoundValue(raw, model);
  if (typeof resolved === 'string') return resolved;
  if (typeof resolved === 'number' || typeof resolved === 'boolean') return String(resolved);
  return '';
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

/**
 * Extracts a renderable form specification from either an A2UI v0.9/v0.8 `messages`
 * surface block (produced by `render_interactive_card`) or a legacy flat `{ options, actions }` block.
 */
export function extractMobileA2uiCardSpec(
  block: Record<string, unknown>,
  fallbackSubmitLabel: string,
): MobileA2uiCardSpec {
  const defaultTitle = typeof block.title === 'string' && block.title.trim() ? block.title.trim() : 'Interactive card';
  const defaultSurfaceId =
    typeof block.surfaceId === 'string' && block.surfaceId.trim()
      ? block.surfaceId.trim()
      : typeof block.id === 'string' && block.id.trim()
        ? block.id.trim()
        : 'surface-1';

  const rawMessages = Array.isArray(block.messages)
    ? block.messages.filter((m): m is A2uiRecord => Boolean(m && typeof m === 'object' && !Array.isArray(m)))
    : [];
  if (rawMessages.length > 0) {
    const surface = buildA2uiSurface(rawMessages, defaultSurfaceId);
    const title = surface.title?.trim() || defaultTitle;
    const orderedNodes = orderedSurfaceComponents(surface);
    const buttonChildIds = new Set<string>();
    for (const node of orderedNodes) {
      if (node.type === 'Button') {
        for (const childId of node.childrenIds) {
          buttonChildIds.add(childId);
        }
      }
    }
    const descriptionParts: string[] = [];
    const images: MobileA2uiImage[] = [];
    const fields: MobileA2uiField[] = [];
    const actions: MobileA2uiAction[] = [];
    const initialValues: Record<string, unknown> = {};

    // Preserve legacy `/fields` flat keys so callers inspecting initialValues for `/fields/*` keep exact parity.
    const legacyFieldsBucket = surface.dataModel.fields;
    if (legacyFieldsBucket && typeof legacyFieldsBucket === 'object' && !Array.isArray(legacyFieldsBucket)) {
      Object.assign(initialValues, legacyFieldsBucket as Record<string, unknown>);
    }

    const recordInitialFieldValue = (fieldId: string, bindingPath: string | undefined, rawSpec: unknown) => {
      if (bindingPath) {
        const fromModel = getPointer(surface.dataModel, bindingPath);
        if (fromModel !== undefined) {
          initialValues[fieldId] = fromModel;
          return;
        }
      }
      const bound = resolveBoundValue(rawSpec, surface.dataModel);
      if (bound !== undefined) {
        initialValues[fieldId] = bound;
      }
    };

    for (const node of orderedNodes) {
      const p = node.props;
      if (node.type === 'Text') {
        if (buttonChildIds.has(node.id)) continue;
        const text = resolveA2uiString(p.text ?? p.value, surface.dataModel).trim();
        if (text) descriptionParts.push(text);
      } else if (node.type === 'ChoicePicker' || node.type === 'MultipleChoice') {
        const bindingSpec = p.selections ?? p.value;
        const bindingPath = extractBindingPath(bindingSpec);
        const fieldId = fieldIdFromBinding(bindingPath, node.id);
        const label = resolveA2uiString(p.label, surface.dataModel) || fieldId;
        const rawOpts = Array.isArray(p.options) ? p.options : [];
        const options: MobileA2uiOption[] = rawOpts
          .map((opt) => {
            if (typeof opt === 'string') return { value: opt, label: opt };
            if (opt && typeof opt === 'object' && !Array.isArray(opt)) {
              const o = opt as Record<string, unknown>;
              const value = typeof o.value === 'string' ? o.value : resolveA2uiString(o.label, surface.dataModel);
              const optLabel = resolveA2uiString(o.label, surface.dataModel) || value;
              if (value) return { value, label: optLabel };
            }
            return null;
          })
          .filter((item): item is MobileA2uiOption => Boolean(item));
        const isMulti =
          p.variant === 'multipleSelection' ||
          (typeof p.maxAllowedSelections === 'number' && p.maxAllowedSelections > 1);
        recordInitialFieldValue(fieldId, bindingPath, bindingSpec);
        fields.push({
          id: fieldId,
          ...(bindingPath ? { bindingPath } : {}),
          kind: isMulti ? 'multi_select' : 'single_select',
          label,
          required: p.required === true,
          options,
        });
      } else if (node.type === 'TextField') {
        const bindingSpec = p.text ?? p.value;
        const bindingPath = extractBindingPath(bindingSpec);
        const fieldId = fieldIdFromBinding(bindingPath, node.id);
        const label = resolveA2uiString(p.label, surface.dataModel) || fieldId;
        const placeholder = resolveA2uiString(p.placeholder, surface.dataModel) || undefined;
        const kind: MobileA2uiField['kind'] =
          p.textFieldType === 'longText' || p.multiline === true
            ? 'textarea'
            : p.textFieldType === 'number'
              ? 'number'
              : 'text';
        recordInitialFieldValue(fieldId, bindingPath, bindingSpec);
        fields.push({
          id: fieldId,
          ...(bindingPath ? { bindingPath } : {}),
          kind,
          label,
          placeholder,
          required: p.required === true,
        });
      } else if (node.type === 'CheckBox') {
        const bindingPath = extractBindingPath(p.value);
        const fieldId = fieldIdFromBinding(bindingPath, node.id);
        const label = resolveA2uiString(p.label, surface.dataModel) || fieldId;
        recordInitialFieldValue(fieldId, bindingPath, p.value);
        fields.push({ id: fieldId, ...(bindingPath ? { bindingPath } : {}), kind: 'toggle', label });
      } else if (node.type === 'Image') {
        const url = resolveA2uiString(p.url ?? p.src ?? p.source, surface.dataModel).trim();
        const alt = resolveA2uiString(p.alt ?? p.altText ?? p.label, surface.dataModel).trim() || undefined;
        if (url && (url.startsWith('https://') || url.startsWith('data:image/'))) {
          images.push({ id: node.id, url, ...(alt ? { alt } : {}) });
        }
      } else if (node.type === 'Slider') {
        const bindingPath = extractBindingPath(p.value);
        const fieldId = fieldIdFromBinding(bindingPath, node.id);
        const label = resolveA2uiString(p.label, surface.dataModel) || fieldId;
        const min = typeof p.min === 'number' && Number.isFinite(p.min) ? p.min : 0;
        const max = typeof p.max === 'number' && Number.isFinite(p.max) && p.max > min ? p.max : min + 100;
        const step = typeof p.step === 'number' && Number.isFinite(p.step) && p.step > 0 ? p.step : 1;
        recordInitialFieldValue(fieldId, bindingPath, p.value);
        if (initialValues[fieldId] === undefined) {
          initialValues[fieldId] = min;
        }
        fields.push({
          id: fieldId,
          ...(bindingPath ? { bindingPath } : {}),
          kind: 'slider',
          label,
          min,
          max,
          step,
          required: p.required === true,
        });
      } else if (node.type === 'DateTimeInput') {
        const bindingPath = extractBindingPath(p.value);
        const fieldId = fieldIdFromBinding(bindingPath, node.id);
        const label = resolveA2uiString(p.label, surface.dataModel) || fieldId;
        recordInitialFieldValue(fieldId, bindingPath, p.value);
        fields.push({
          id: fieldId,
          ...(bindingPath ? { bindingPath } : {}),
          kind: 'date',
          label,
          required: p.required === true,
        });
      } else if (node.type === 'Button') {
        const rawAction =
          p.action && typeof p.action === 'object' && !Array.isArray(p.action)
            ? (p.action as Record<string, unknown>)
            : undefined;
        const actionName =
          typeof rawAction?.name === 'string' && rawAction.name.trim()
            ? rawAction.name.trim()
            : typeof p.action === 'string' && p.action.trim()
              ? p.action.trim()
              : node.id;
        const childTextLabel = node.childrenIds
          .map((childId) => {
            const child = surface.components.get(childId);
            if (!child || child.type !== 'Text') return '';
            return resolveA2uiString(child.props.text ?? child.props.value, surface.dataModel).trim();
          })
          .filter(Boolean)
          .join(' ');
        const label = resolveA2uiString(p.label ?? p.text, surface.dataModel) || childTextLabel || actionName;
        const style: MobileA2uiAction['style'] =
          p.variant === 'danger' ? 'danger' : p.primary === true || p.variant === 'primary' ? 'primary' : 'secondary';
        actions.push({
          name: actionName,
          label,
          sourceComponentId: node.id,
          style,
          validates: p.validates === true,
          ...(rawAction ? { rawActionSpec: rawAction } : {}),
        });
      }
    }

    if (descriptionParts.length > 0 || images.length > 0 || fields.length > 0 || actions.length > 0) {
      const submittedValues = (block.submittedAction as { values?: unknown } | undefined)?.values;
      if (submittedValues && typeof submittedValues === 'object' && !Array.isArray(submittedValues)) {
        Object.assign(initialValues, submittedValues as Record<string, unknown>);
      }
      return {
        surfaceId: surface.surfaceId,
        title,
        description: descriptionParts.join('\n'),
        ...(images.length > 0 ? { images } : {}),
        fields,
        actions:
          actions.length > 0
            ? actions
            : [
                {
                  name: 'submit',
                  label: fallbackSubmitLabel,
                  sourceComponentId: 'submit',
                  style: 'primary',
                  validates: true,
                },
              ],
        initialValues,
        dataModel: surface.dataModel,
        surfaceState: surface,
        isStructured: true,
      };
    }
  }

  // Legacy flat block fallback (`{ description, options, actions, allowTextInput }`).
  const description =
    typeof block.description === 'string' ? block.description : typeof block.text === 'string' ? block.text : '';
  const options: MobileA2uiOption[] = Array.isArray(block.options)
    ? block.options
        .map((o) => {
          const val = typeof o === 'string' ? o : String((o as { label?: unknown })?.label ?? '');
          return val ? { value: val, label: val } : null;
        })
        .filter((item): item is MobileA2uiOption => Boolean(item))
    : [];
  const fields: MobileA2uiField[] = [];
  if (options.length > 0) {
    fields.push({ id: 'choice', kind: 'single_select', label: '', options });
  }
  if (block.allowTextInput !== false) {
    fields.push({ id: 'text', kind: 'text', label: '' });
  }
  const actions: MobileA2uiAction[] = Array.isArray(block.actions)
    ? block.actions.map((a, idx) => {
        const name =
          typeof a === 'string'
            ? a
            : String((a as { name?: unknown; id?: unknown })?.name ?? (a as { id?: unknown })?.id ?? 'submit');
        const label =
          typeof a === 'string'
            ? a
            : String((a as { label?: unknown })?.label ?? (a as { name?: unknown })?.name ?? fallbackSubmitLabel);
        return {
          name,
          label,
          sourceComponentId: name,
          style: idx === 0 ? 'primary' : 'secondary',
          validates: false,
        };
      })
    : [
        {
          name: 'submit',
          label: fallbackSubmitLabel,
          sourceComponentId: 'submit',
          style: 'primary',
          validates: false,
        },
      ];

  return {
    surfaceId: defaultSurfaceId,
    title: defaultTitle,
    description,
    fields,
    actions,
    initialValues: {},
    isStructured: false,
  };
}

/**
 * Resolves the final submission context and human-readable summary for a mobile
 * A2UI card action. Always writes user-cleared strings (`''`) and emptied
 * multi-select arrays (`[]`) into the bound `liveModel` so stale initial defaults
 * are never resurrected, and omits empty values from the receipt summary to match
 * Desktop `A2uiCard.tsx`.
 */
export function buildMobileA2uiSubmission(
  spec: MobileA2uiCardSpec,
  action: MobileA2uiAction,
  fieldValues: Record<string, unknown>,
  locale?: string,
): { values: Record<string, unknown>; summary: string; displayText: string; cardAction: MessageCardActionMeta } {
  const values: Record<string, unknown> = {};
  let liveModel: Record<string, unknown> = { ...(spec.dataModel ?? {}) };
  for (const f of spec.fields) {
    const v = fieldValues[f.id];
    if (v === undefined || v === null) continue;
    const clean = typeof v === 'string' ? v.trim() : v;
    if (f.bindingPath) {
      liveModel = setPointer(liveModel, f.bindingPath, clean);
    }
    if (typeof clean === 'string' && !clean) continue;
    if (Array.isArray(clean) && clean.length === 0) continue;
    values[f.id] = clean;
  }

  if (spec.surfaceState) {
    const actionSpec =
      action.rawActionSpec && typeof action.rawActionSpec === 'object' ? action.rawActionSpec : { name: action.name };
    const buttonNode = spec.surfaceState.components.get(action.sourceComponentId);
    const resolved = resolveA2uiSurfaceSubmission({
      surface: spec.surfaceState,
      buttonNode,
      actionSpec,
      sourceComponentId: action.sourceComponentId,
      model: liveModel,
      fallbackActionLabel: action.label,
      options: createCardActionDisplayOptions(locale),
    });
    return {
      values: resolved.action.context,
      summary: resolved.summary,
      displayText: resolved.displayText,
      cardAction: resolved.cardAction,
    };
  }

  const resolvedContext =
    action.rawActionSpec && Object.hasOwn(action.rawActionSpec, 'context')
      ? resolveActionPayload(action.rawActionSpec, spec.surfaceId, action.sourceComponentId, liveModel).context
      : values;
  const resolved = resolveExplicitCardSubmission({
    surfaceId: spec.surfaceId,
    cardTitle: spec.title,
    sourceComponentId: action.sourceComponentId,
    actionName: action.name,
    actionLabel: action.label,
    fields: spec.fields.map((f) => ({
      id: f.id,
      label: f.label,
      kind: f.kind,
      options: f.options,
      initialValue: spec.initialValues[f.id],
    })),
    context: resolvedContext,
    options: createCardActionDisplayOptions(locale),
  });
  return {
    values: resolvedContext,
    summary: resolved.summary,
    displayText: resolved.displayText,
    cardAction: resolved.cardAction,
  };
}

/** Strict zero-egress CSP shared with Desktop `artifact-sandbox.ts` via `@tidehand/remote-protocol`. */
export const MOBILE_ARTIFACT_CSP = ARTIFACT_SANDBOX_CSP;

const MOBILE_ARTIFACT_RESIZE_GUARD_SCRIPT = `(function(){
  'use strict';${ARTIFACT_EGRESS_GUARD_BODY}
  var lastHeight = 0;
  var measure = function() {
    var body = document.body;
    if (!body) return;
    var h = Math.ceil(Math.max(body.scrollHeight, body.offsetHeight));
    if (h > 0 && Math.abs(h - lastHeight) >= 2) {
      lastHeight = h;
      try {
        if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === 'function') {
          window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'artifact/resize', height: h }));
        }
      } catch (_) {}
    }
  };
  var scheduled = false;
  var scheduleMeasure = function() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(function() { scheduled = false; measure(); });
  };
  window.addEventListener('load', function() {
    scheduleMeasure();
    if (typeof ResizeObserver !== 'undefined' && document.body) {
      new ResizeObserver(scheduleMeasure).observe(document.body);
    }
  });
  document.addEventListener('DOMContentLoaded', scheduleMeasure);
})();`;

export interface MobileArtifactThemeInput {
  scheme: 'light' | 'dark';
  colors: {
    surface: string;
    raised: string;
    quiet: string;
    text: string;
    textSecondary: string;
    muted: string;
    border: string;
    fieldBorder: string;
    accent: string;
    ctaNeutral: string;
    onCtaNeutral: string;
    danger: string;
    warning: string;
    success: string;
    info: string;
  };
  typography: {
    fontMono: string;
  };
}

function isSafeCssTokenValue(value: string): boolean {
  return value.length > 0 && value.length <= 256 && !/[<>{}@;\\]/.test(value);
}

/**
 * Generates Desktop-parity `--th-*` CSS custom properties for sandboxed Mobile HTML/SVG WebViews.
 */
export function buildMobileArtifactThemeCss(theme: MobileArtifactThemeInput): string {
  const vars: Array<[string, string]> = [
    ['--th-bg', theme.colors.surface],
    ['--th-surface', theme.colors.raised],
    ['--th-quiet', theme.colors.quiet],
    ['--th-fg', theme.colors.text],
    ['--th-fg-secondary', theme.colors.textSecondary],
    ['--th-muted', theme.colors.muted],
    ['--th-border', theme.colors.border],
    ['--th-border-strong', theme.colors.fieldBorder],
    ['--th-accent', theme.colors.accent],
    ['--th-action', theme.colors.ctaNeutral],
    ['--th-on-action', theme.colors.onCtaNeutral],
    ['--th-danger', theme.colors.danger],
    ['--th-warning', theme.colors.warning],
    ['--th-success', theme.colors.success],
    ['--th-info', theme.colors.info],
    ['--th-font-sans', "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"],
    ['--th-font-mono', theme.typography.fontMono],
    ['--th-radius', '12px'],
  ];
  const decls = [`color-scheme:${theme.scheme === 'dark' ? 'dark' : 'light'}`];
  for (const [key, val] of vars) {
    if (isSafeCssTokenValue(val)) decls.push(`${key}:${val}`);
  }
  return `:root{${decls.join(';')};}body{background:var(--th-bg);color:var(--th-fg);font-family:var(--th-font-sans);}`;
}

/**
 * Wraps an untrusted HTML/SVG Artifact in a zero-egress offline WebView document
 * enforcing the unified CSP + network/RTC/device-surface lockdown (`AC-M10-4`),
 * optional host theme CSS variables, and optional dynamic ResizeObserver height bridge.
 */
export function buildSandboxedArtifactHtml(
  rawHtml: string,
  options?: {
    themeCss?: string;
    enableResizeBridge?: boolean;
    allowExternalAssets?: boolean;
    allowBlobAssets?: boolean;
    includeDeferredHydrationBridge?: boolean;
  },
): string {
  return buildSandboxedArtifactDocument(rawHtml, {
    themeCss: options?.themeCss,
    ...(options?.enableResizeBridge ? { guardScript: MOBILE_ARTIFACT_RESIZE_GUARD_SCRIPT } : {}),
    allowExternalAssets: options?.allowExternalAssets === true,
    allowBlobAssets: options?.allowBlobAssets === true,
    includeDeferredHydrationBridge: options?.includeDeferredHydrationBridge === true,
  });
}

/** WebView `onShouldStartLoadWithRequest` guard: blocks every external navigation. */
export function isArtifactNavigationAllowed(url: string): boolean {
  const trimmed = url.trim().toLowerCase();
  return trimmed === 'about:blank' || trimmed.startsWith('about:srcdoc');
}

export function isHighRiskAttention(item: MobileAttentionItem): boolean {
  if (item.kind !== 'approval') return false;
  return isHighRiskAttentionDetails(item.details);
}

/**
 * Global Attention Inbox + inline approval/input/A2UI/SwitchOffer controller (M10 + M16).
 */
export function createAttentionController(
  client: RemoteRpcClient,
  now: () => number = Date.now,
  makeId: () => string = () => `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
) {
  const items = new Map<string, MobileAttentionItem>();
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const fn of listeners) fn();
  };

  const offEvent = client.onTopicEvent((ev) => {
    if (ev.topic !== 'attention:inbox') return;
    const record = ev.payload as unknown as MobileAttentionItem;
    if (record && typeof record.id === 'string') {
      items.set(record.id, record);
      emit();
    }
  });

  return {
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    listPending(): MobileAttentionItem[] {
      const ts = now();
      return [...items.values()]
        .filter((i) => i.status === 'pending' && (i.expiresAt === undefined || ts < i.expiresAt))
        .sort((a, b) => b.createdAt - a.createdAt);
    },

    pendingCount(): number {
      return this.listPending().filter((item) => !isReadonlyDelegatedApproval(item)).length;
    },

    listAll(): MobileAttentionItem[] {
      return [...items.values()].sort((a, b) => b.createdAt - a.createdAt);
    },

    hydrate(list: MobileAttentionItem[]): MobileAttentionItem[] {
      items.clear();
      for (const item of list) items.set(item.id, item);
      emit();
      return list;
    },

    async sync(): Promise<MobileAttentionItem[]> {
      await client.subscribe(['attention:inbox']);
      const list = await client.invoke<MobileAttentionItem[]>('attention.list', {});
      items.clear();
      for (const item of list) items.set(item.id, item);
      emit();
      return list;
    },

    /**
     * Submits a single-use approval or input response with race-safe conflict
     * settlement (`AC-M10-1`, `AC-M10-2`, `AC-M16-2`).
     */
    async respond(params: {
      attentionId: string;
      decision: 'allow' | 'deny';
      answer?: string;
      confirmedHighRisk?: boolean;
      rememberForRun?: boolean;
      rememberForSession?: boolean;
      requestId?: string;
    }): Promise<{ settled: boolean; status: 'submitted' | 'already_settled'; errorCode?: string }> {
      const record = items.get(params.attentionId);
      if (!record) throw new RemoteProtocolError('NOT_FOUND');
      if (record.expiresAt !== undefined && now() >= record.expiresAt) {
        throw new RemoteProtocolError('ATTENTION_EXPIRED');
      }
      if (isReadonlyDelegatedApproval(record)) throw new RemoteProtocolError('ACL_FORBIDDEN');
      const presentation =
        record.kind === 'approval'
          ? buildFallbackAttentionPresentation({ kind: 'approval', details: record.details ?? {} })
          : undefined;
      const highRisk = isHighRiskAttention(record) || presentation?.capabilities?.requireStrongConfirm === true;
      if (params.decision === 'allow' && highRisk && params.confirmedHighRisk !== true) {
        throw new RemoteProtocolError('HIGH_RISK_CONFIRMATION_REQUIRED');
      }
      if (params.decision === 'allow' && presentation && !hasApprovalContext(presentation)) {
        throw new RemoteProtocolError('APPROVAL_DETAILS_REQUIRED');
      }
      const allowRememberRun =
        params.decision === 'allow' &&
        params.rememberForRun === true &&
        !highRisk &&
        record.details?.runApprovalEligible === true &&
        record.details?.destructive !== true;
      const allowRemember =
        params.decision === 'allow' &&
        params.rememberForSession === true &&
        !highRisk &&
        record.details?.sessionApprovalEligible === true;

      try {
        await client.invoke('attention.respond', {
          attentionId: record.id,
          expectedVersion: record.version,
          requestId: params.requestId ?? makeId(),
          decision: params.decision,
          ...(params.answer !== undefined ? { answer: params.answer } : {}),
          ...(params.confirmedHighRisk ? { confirmedHighRisk: true } : {}),
          ...(allowRememberRun ? { rememberForRun: true } : {}),
          ...(allowRemember ? { rememberForSession: true } : {}),
        });
        items.set(record.id, {
          ...record,
          status: params.decision === 'allow' ? 'approved' : 'denied',
          version: record.version + 1,
        });
        emit();
        return { settled: true, status: 'submitted' };
      } catch (error) {
        if (
          error instanceof RemoteProtocolError &&
          (error.code === 'ATTENTION_INACTIVE' || error.code === 'VERSION_CONFLICT')
        ) {
          // Another device (Mac / Feishu / Telegram) won the race: refresh silently.
          await this.sync().catch(() => {});
          return { settled: false, status: 'already_settled', errorCode: error.code };
        }
        throw error;
      }
    },

    async submitA2uiAction(input: A2uiSurfaceActionInput) {
      const blockId = input.blockId ?? input.surfaceId ?? '';
      const isDismiss = typeof input.dismiss === 'boolean';
      const actionName = isDismiss ? undefined : (input.actionName ?? input.actionId ?? 'submit');
      const actionLabel = isDismiss ? undefined : (input.actionLabel ?? input.cardAction?.actionLabel);
      const values = input.values ?? input.payload;
      return client.invoke<{
        runId?: string;
        messageId?: string;
        botId?: string;
        sessionId?: string;
        groupChatId?: string;
        groupSessionId?: string;
        blockId?: string;
        actionName?: string;
      }>('mcpApps.recordA2uiAction', {
        blockId,
        ...(actionName ? { actionName } : {}),
        ...(actionLabel ? { actionLabel } : {}),
        ...(input.surfaceId ? { surfaceId: input.surfaceId } : {}),
        ...(input.actionId ? { actionId: input.actionId } : {}),
        ...(input.runId ? { runId: input.runId } : {}),
        ...(input.messageId ? { messageId: input.messageId } : {}),
        ...(input.botId ? { botId: input.botId } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.groupChatId ? { groupChatId: input.groupChatId } : {}),
        ...(input.groupSessionId ? { groupSessionId: input.groupSessionId } : {}),
        ...(values ? { values, payload: values } : {}),
        ...(input.summary ? { summary: input.summary } : {}),
        ...(isDismiss ? { dismiss: input.dismiss } : {}),
        requestId: input.requestId ?? makeId(),
      });
    },

    async respondSwitchOffer(params: { runId: string; accept: boolean; candidateIndex?: number }) {
      return client.invoke('remote.switchOfferRespond', {
        ...params,
        requestId: makeId(),
      });
    },

    async getFullPayload(attentionId: string): Promise<AttentionFullPayloadResponse> {
      return client.invoke<AttentionFullPayloadResponse>('attention.getFullPayload', { attentionId });
    },

    async cancelRequest(
      attentionId: string,
      requestId?: string,
    ): Promise<{ cancelled: boolean; status: 'cancelled' | 'already_settled'; errorCode?: string }> {
      const record = items.get(attentionId);
      if (!record) throw new RemoteProtocolError('NOT_FOUND');
      try {
        await client.invoke('attention.cancelRequest', {
          attentionId: record.id,
          expectedVersion: record.version,
          requestId: requestId ?? makeId(),
        });
        items.set(record.id, {
          ...record,
          status: 'cancelled',
          version: record.version + 1,
        });
        emit();
        return { cancelled: true, status: 'cancelled' };
      } catch (error) {
        if (
          error instanceof RemoteProtocolError &&
          (error.code === 'ATTENTION_INACTIVE' || error.code === 'VERSION_CONFLICT')
        ) {
          await this.sync().catch(() => {});
          return { cancelled: false, status: 'already_settled', errorCode: error.code };
        }
        throw error;
      }
    },

    dispose() {
      offEvent();
      listeners.clear();
    },
  };
}
