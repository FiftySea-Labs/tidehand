import {
  RemoteProtocolError,
  type AttentionFullPayloadResponse,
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
  requestedByPrincipalId?: string;
  requestedByDisplayName?: string;
}

export interface A2uiSurfaceActionInput {
  blockId?: string;
  surfaceId?: string;
  sourceComponentId?: string;
  actionName?: string;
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
  requestId?: string;
}

export interface MobileA2uiOption {
  value: string;
  label: string;
}

export interface MobileA2uiField {
  id: string;
  kind: 'single_select' | 'multi_select' | 'text' | 'textarea' | 'number' | 'toggle' | 'date';
  label: string;
  placeholder?: string;
  required?: boolean;
  options?: MobileA2uiOption[];
}

export interface MobileA2uiAction {
  name: string;
  label: string;
  sourceComponentId: string;
  style: 'primary' | 'secondary' | 'danger';
  validates: boolean;
}

export interface MobileA2uiCardSpec {
  surfaceId: string;
  title: string;
  description: string;
  fields: MobileA2uiField[];
  actions: MobileA2uiAction[];
  initialValues: Record<string, unknown>;
  isStructured: boolean;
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
  const actionObj = {
    name: actionName,
    surfaceId: input.surfaceId ?? input.blockId ?? 'surface-1',
    sourceComponentId: input.sourceComponentId ?? actionName,
    timestamp: new Date().toISOString(),
    context,
  };
  return `[A2UI Action] ${summary}\n\`\`\`json\n${JSON.stringify(actionObj, null, 2)}\n\`\`\``;
}

function resolveA2uiString(raw: unknown, dataFields: Record<string, unknown>): string {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.literalString === 'string') return obj.literalString;
    if (typeof obj.path === 'string' && obj.path.startsWith('/fields/')) {
      const key = obj.path.slice('/fields/'.length);
      const val = dataFields[key];
      if (typeof val === 'string') return val;
    }
  }
  return '';
}

function extractFieldId(spec: unknown, fallbackId: string): string {
  if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
    const path = (spec as Record<string, unknown>).path;
    if (typeof path === 'string' && path.startsWith('/fields/')) {
      const key = path.slice('/fields/'.length).trim();
      if (key) return key;
    }
  }
  return fallbackId;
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

  const rawMessages = Array.isArray(block.messages) ? block.messages : [];
  if (rawMessages.length > 0) {
    let surfaceId = defaultSurfaceId;
    let title = defaultTitle;
    const componentsById = new Map<string, { id: string; type: string; props: Record<string, unknown> }>();
    const dataFields: Record<string, unknown> = {};

    for (const rawMsg of rawMessages) {
      if (!rawMsg || typeof rawMsg !== 'object' || Array.isArray(rawMsg)) continue;
      const msg = rawMsg as Record<string, unknown>;
      if (msg.createSurface && typeof msg.createSurface === 'object') {
        const cs = msg.createSurface as Record<string, unknown>;
        if (typeof cs.surfaceId === 'string' && cs.surfaceId.trim()) surfaceId = cs.surfaceId.trim();
        if (typeof cs.title === 'string' && cs.title.trim()) title = cs.title.trim();
      }
      const compEnv = (msg.updateComponents ?? msg.surfaceUpdate) as Record<string, unknown> | undefined;
      if (compEnv && typeof compEnv === 'object' && Array.isArray(compEnv.components)) {
        if (typeof compEnv.surfaceId === 'string' && compEnv.surfaceId.trim()) surfaceId = compEnv.surfaceId.trim();
        for (const rawComp of compEnv.components) {
          if (!rawComp || typeof rawComp !== 'object' || Array.isArray(rawComp)) continue;
          const c = rawComp as Record<string, unknown>;
          const id = typeof c.id === 'string' ? c.id : '';
          if (!id) continue;
          if (typeof c.component === 'string') {
            const { id: _id, component: _comp, ...rest } = c;
            componentsById.set(id, { id, type: c.component, props: rest });
          } else if (c.component && typeof c.component === 'object' && !Array.isArray(c.component)) {
            const entries = Object.entries(c.component as Record<string, unknown>);
            if (entries.length > 0) {
              const [type, inner] = entries[0]!;
              componentsById.set(id, {
                id,
                type,
                props:
                  inner && typeof inner === 'object' && !Array.isArray(inner) ? (inner as Record<string, unknown>) : {},
              });
            }
          }
        }
      }
      const dataEnv = (msg.updateDataModel ?? msg.dataModelUpdate) as Record<string, unknown> | undefined;
      if (dataEnv && typeof dataEnv === 'object') {
        const path = typeof dataEnv.path === 'string' ? dataEnv.path : '/';
        if (path === '/fields' && dataEnv.value && typeof dataEnv.value === 'object' && !Array.isArray(dataEnv.value)) {
          Object.assign(dataFields, dataEnv.value as Record<string, unknown>);
        } else if (path.startsWith('/fields/')) {
          const key = path.slice('/fields/'.length);
          if (key) dataFields[key] = dataEnv.value;
        } else if (dataEnv.value && typeof dataEnv.value === 'object' && !Array.isArray(dataEnv.value)) {
          const valObj = dataEnv.value as Record<string, unknown>;
          if (valObj.fields && typeof valObj.fields === 'object' && !Array.isArray(valObj.fields)) {
            Object.assign(dataFields, valObj.fields as Record<string, unknown>);
          }
        }
      }
    }

    const descriptionParts: string[] = [];
    const fields: MobileA2uiField[] = [];
    const actions: MobileA2uiAction[] = [];

    for (const node of componentsById.values()) {
      const p = node.props;
      if (node.type === 'Text') {
        const text = resolveA2uiString(p.text ?? p.value, dataFields).trim();
        if (text) descriptionParts.push(text);
      } else if (node.type === 'ChoicePicker' || node.type === 'MultipleChoice') {
        const fieldId = extractFieldId(p.selections ?? p.value, node.id);
        const label = resolveA2uiString(p.label, dataFields) || fieldId;
        const rawOpts = Array.isArray(p.options) ? p.options : [];
        const options: MobileA2uiOption[] = rawOpts
          .map((opt) => {
            if (typeof opt === 'string') return { value: opt, label: opt };
            if (opt && typeof opt === 'object' && !Array.isArray(opt)) {
              const o = opt as Record<string, unknown>;
              const value = typeof o.value === 'string' ? o.value : resolveA2uiString(o.label, dataFields);
              const optLabel = resolveA2uiString(o.label, dataFields) || value;
              if (value) return { value, label: optLabel };
            }
            return null;
          })
          .filter((item): item is MobileA2uiOption => Boolean(item));
        const isMulti =
          p.variant === 'multipleSelection' ||
          (typeof p.maxAllowedSelections === 'number' && p.maxAllowedSelections > 1);
        fields.push({
          id: fieldId,
          kind: isMulti ? 'multi_select' : 'single_select',
          label,
          required: p.required === true,
          options,
        });
      } else if (node.type === 'TextField') {
        const fieldId = extractFieldId(p.text ?? p.value, node.id);
        const label = resolveA2uiString(p.label, dataFields) || fieldId;
        const placeholder = resolveA2uiString(p.placeholder, dataFields) || undefined;
        const kind: MobileA2uiField['kind'] =
          p.textFieldType === 'longText' || p.multiline === true
            ? 'textarea'
            : p.textFieldType === 'number'
              ? 'number'
              : 'text';
        fields.push({ id: fieldId, kind, label, placeholder, required: p.required === true });
      } else if (node.type === 'CheckBox') {
        const fieldId = extractFieldId(p.value, node.id);
        const label = resolveA2uiString(p.label, dataFields) || fieldId;
        fields.push({ id: fieldId, kind: 'toggle', label });
      } else if (node.type === 'DateTimeInput') {
        const fieldId = extractFieldId(p.value, node.id);
        const label = resolveA2uiString(p.label, dataFields) || fieldId;
        fields.push({ id: fieldId, kind: 'date', label, required: p.required === true });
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
        const label = resolveA2uiString(p.label ?? p.text, dataFields) || actionName;
        const style: MobileA2uiAction['style'] =
          p.variant === 'danger' ? 'danger' : p.primary === true || p.variant === 'primary' ? 'primary' : 'secondary';
        actions.push({
          name: actionName,
          label,
          sourceComponentId: node.id,
          style,
          validates: p.validates === true,
        });
      }
    }

    if (descriptionParts.length > 0 || fields.length > 0 || actions.length > 0) {
      const initialValues: Record<string, unknown> = { ...dataFields };
      const submittedValues = (block.submittedAction as { values?: unknown } | undefined)?.values;
      if (submittedValues && typeof submittedValues === 'object' && !Array.isArray(submittedValues)) {
        Object.assign(initialValues, submittedValues as Record<string, unknown>);
      }
      return {
        surfaceId,
        title,
        description: descriptionParts.join('\n'),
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

const HIGH_RISK_RE =
  /(?:delete|remove|rm|exec|shell|bash|terminal|write|overwrite|patch|deploy|publish|transfer|pay|sudo|outside_workspace)/i;

/** Strict zero-egress CSP matching Mac desktop `artifact-sandbox.ts` (M10 §3). */
export const MOBILE_ARTIFACT_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

const DEVICE_SURFACE_GUARD_SCRIPT = `<script>
(function(){
  var block = function(){ return Promise.reject(new Error('SANDBOX_EGRESS_BLOCKED')); };
  try { Object.defineProperty(window, 'fetch', { value: block, configurable: false }); } catch(e) {}
  try { Object.defineProperty(window, 'XMLHttpRequest', { value: function(){ throw new Error('SANDBOX_EGRESS_BLOCKED'); }, configurable: false }); } catch(e) {}
  try { Object.defineProperty(window, 'WebSocket', { value: function(){ throw new Error('SANDBOX_EGRESS_BLOCKED'); }, configurable: false }); } catch(e) {}
  try { Object.defineProperty(window, 'EventSource', { value: function(){ throw new Error('SANDBOX_EGRESS_BLOCKED'); }, configurable: false }); } catch(e) {}
  try { Object.defineProperty(window, 'RTCPeerConnection', { value: undefined, configurable: false }); } catch(e) {}
  try { Object.defineProperty(window, 'open', { value: function(){ return null; }, configurable: false }); } catch(e) {}
})();
</script>`;

/**
 * Wraps an untrusted HTML Artifact in a zero-egress offline WebView document
 * enforcing CSP + network/RTC/window.open lockdown (`AC-M10-4`).
 */
export function buildSandboxedArtifactHtml(rawHtml: string): string {
  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${MOBILE_ARTIFACT_CSP}">`;
  const headInjection = `${metaTag}\n${DEVICE_SURFACE_GUARD_SCRIPT}`;
  if (/<head[^>]*>/i.test(rawHtml)) {
    return rawHtml.replace(/<head[^>]*>/i, (m) => `${m}\n${headInjection}`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${headInjection}</head><body>${rawHtml}</body></html>`;
}

/** WebView `onShouldStartLoadWithRequest` guard: blocks every external navigation. */
export function isArtifactNavigationAllowed(url: string): boolean {
  const trimmed = url.trim().toLowerCase();
  return trimmed === 'about:blank' || trimmed.startsWith('about:srcdoc');
}

export function isHighRiskAttention(item: MobileAttentionItem): boolean {
  if (item.kind !== 'approval') return false;
  const d = item.details ?? {};
  if (
    d.destructive === true ||
    d.riskLevel === 'high' ||
    d.shellRisk === 'dangerous_blocked' ||
    d.risk === 'high' ||
    d.highRisk === true ||
    d.outsideWorkspace === true
  ) {
    return true;
  }
  if (d.riskLevel === 'low' || d.riskLevel === 'medium') {
    return false;
  }
  const tool = typeof d.toolName === 'string' ? d.toolName : typeof d.tool === 'string' ? d.tool : '';
  const summary = typeof d.summary === 'string' ? d.summary : typeof d.scope === 'string' ? d.scope : '';
  return HIGH_RISK_RE.test(tool) || HIGH_RISK_RE.test(summary);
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
      return this.listPending().length;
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
      rememberForSession?: boolean;
      requestId?: string;
    }): Promise<{ settled: boolean; status: 'submitted' | 'already_settled'; errorCode?: string }> {
      const record = items.get(params.attentionId);
      if (!record) throw new RemoteProtocolError('NOT_FOUND');
      if (record.expiresAt !== undefined && now() >= record.expiresAt) {
        throw new RemoteProtocolError('ATTENTION_EXPIRED');
      }
      const highRisk = isHighRiskAttention(record);
      if (params.decision === 'allow' && highRisk && params.confirmedHighRisk !== true) {
        throw new RemoteProtocolError('HIGH_RISK_CONFIRMATION_REQUIRED');
      }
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
      const actionName = input.actionName ?? input.actionId ?? 'submit';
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
        actionName,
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

    dispose() {
      offEvent();
      listeners.clear();
    },
  };
}
