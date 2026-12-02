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
  actionName?: string;
  actionId?: string;
  runId?: string;
  messageId?: string;
  values?: Record<string, unknown>;
  payload?: Record<string, unknown>;
  summary?: string;
  requestId?: string;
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
      return client.invoke('mcpApps.recordA2uiAction', {
        blockId,
        actionName,
        ...(input.surfaceId ? { surfaceId: input.surfaceId } : {}),
        ...(input.actionId ? { actionId: input.actionId } : {}),
        ...(input.runId ? { runId: input.runId } : {}),
        ...(input.messageId ? { messageId: input.messageId } : {}),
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
