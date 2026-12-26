import type { Store } from '../../shared/host';
import {
  AUTO_REVIEW_SYSTEM_PROMPT,
  buildAutoReviewPrompt,
  parseAutoReviewDecision,
  type AutoReviewDecision,
  type PermissionAutoReviewer,
} from '../policy/auto-review-contract';
import { runWithExecutionHarnessBridge } from './bridges/harness-router';
import type { ChatGptSiwcService } from './chatgpt-siwc';
import type { OAuthService } from './oauth';
import { parseSelection, resolve, TABLE } from './routes';
import { credentialsFor } from './settings';
import type { Connection, Kind, Model, Runtime, Secrets } from './types';

const AUTO_REVIEW_TIMEOUT_MS = 10_000;
const AUTO_REVIEW_MAX_OUTPUT_TOKENS = 180;
const AUTO_REVIEW_RETRY_BACKOFF_MS = 350;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export interface AuxiliaryPermissionReviewerDeps {
  readonly store: Store;
  readonly secrets: Secrets;
  readonly runtimes: Record<Kind, Runtime>;
  readonly oauth?: OAuthService;
  readonly chatGptSiwc?: ChatGptSiwcService;
  readonly dataRoot?: string;
}

const LOCAL_LOOPBACK_PRESETS = new Set(['ollama', 'lmstudio', 'magpie', 'llamacpp', 'vllm']);

function isLoopbackConnection(connection: Connection): boolean {
  const rawUrl = typeof connection.baseUrl === 'string' ? connection.baseUrl.trim() : '';
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
    } catch {
      return false;
    }
  }
  return typeof connection.presetId === 'string' && LOCAL_LOOPBACK_PRESETS.has(connection.presetId);
}

function isQuotaOrBillingError(err: unknown): boolean {
  const code =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code.toUpperCase()
      : '';
  if (code === 'QUOTA_EXCEEDED' || code === 'RATE_LIMITED' || code === 'INSUFFICIENT_QUOTA') return true;
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err ?? '').toLowerCase();
  return /quota|insufficient_quota|rate.?limit|too many requests|\b429\b|billing|credit balance/i.test(msg);
}

function isNonRetriableError(err: unknown): boolean {
  if (isQuotaOrBillingError(err)) return true;
  const code =
    err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code.toUpperCase()
      : '';
  if (code === 'AUTH_REQUIRED' || code === 'API_KEY_MISSING' || code === 'PERMISSION_DENIED' || code === 'NO_MODEL') {
    return true;
  }
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err ?? '').toLowerCase();
  return /unauthoriz|forbidden|\b401\b|\b403\b|invalid.?api.?key|not_authenticated/i.test(msg);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolveSleep) => {
    if (signal.aborted) {
      resolveSleep();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolveSleep();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function resolveAuxiliaryCandidate(
  store: Store,
  requireLoopback: boolean,
):
  | { kind: 'candidate'; connection: Connection; model: Model }
  | { kind: 'unavailable'; reason: 'no_available_model' | 'quota_exhausted' } {
  const roleDefaults = store.get(TABLE.settings, 'role-defaults');
  const rawSlots = Array.isArray(roleDefaults?.auxiliary) ? roleDefaults.auxiliary : [];
  let sawQuotaExhausted = false;
  for (const rawSlot of rawSlots) {
    if (!rawSlot) continue;
    try {
      const selection = parseSelection(rawSlot);
      const resolved = resolve(store, selection, { allowFreshRoute: false, tools: false });
      for (const candidate of resolved.candidates) {
        if (candidate.status === 'eligible' && candidate.connection && candidate.model) {
          if (requireLoopback && !isLoopbackConnection(candidate.connection)) continue;
          return { kind: 'candidate', connection: candidate.connection, model: candidate.model };
        }
        if (candidate.reason === 'MODEL_QUOTA_EXHAUSTED') {
          sawQuotaExhausted = true;
        }
      }
    } catch {
      // Try next configured auxiliary slot.
    }
  }
  return { kind: 'unavailable', reason: sawQuotaExhausted ? 'quota_exhausted' : 'no_available_model' };
}

/**
 * Creates a lightweight one-shot permission auto-reviewer backed strictly by the
 * user's configured `role-defaults.auxiliary` slots (`effort: 'none'`, 0 tools,
 * `new_ephemeral`, 10s timeout). Never falls back onto primary reasoning models,
 * respects `privacyIsolated` loopback constraints, and always fails closed to `'ask'`.
 */
export function createAuxiliaryPermissionReviewer(deps: AuxiliaryPermissionReviewerDeps): PermissionAutoReviewer {
  return async (request, { signal }): Promise<AutoReviewDecision> => {
    if (signal.aborted) {
      return { verdict: 'ask', unavailable: true, unavailableReason: 'request_failed' };
    }
    const resolved = resolveAuxiliaryCandidate(deps.store, request.privacyIsolated === true);
    if (resolved.kind === 'unavailable') {
      return { verdict: 'ask', unavailable: true, unavailableReason: resolved.reason };
    }
    const picked = resolved;

    const prompt = buildAutoReviewPrompt(request);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (signal.aborted) {
        return { verdict: 'ask', unavailable: true, unavailableReason: 'request_failed' };
      }
      const timeoutSignal = AbortSignal.timeout(AUTO_REVIEW_TIMEOUT_MS);
      const reviewSignal = AbortSignal.any([signal, timeoutSignal]);
      try {
        const credentials = await credentialsFor(deps.secrets, picked.connection, deps.oauth, {
          chatGptSiwc: deps.chatGptSiwc,
        });
        const response = await runWithExecutionHarnessBridge(deps.runtimes, {
          connection: picked.connection,
          modelId: picked.model.modelId,
          effort: 'none',
          maxOutput: AUTO_REVIEW_MAX_OUTPUT_TOKENS,
          ...(deps.dataRoot ? { dataRoot: deps.dataRoot } : {}),
          contextWindow: picked.model.contextWindow,
          endpoint: picked.model.endpoint,
          protocol: picked.model.protocol,
          credentials,
          messages: [
            { role: 'system', content: AUTO_REVIEW_SYSTEM_PROMPT },
            { role: 'user', content: prompt },
          ],
          tools: [],
          probe: true,
          strictPermissionGate: true,
          sessionMode: 'new_ephemeral',
          signal: reviewSignal,
          sent() {},
          accepted() {},
          delta() {},
          async callTool() {
            throw new Error('Tools are disabled during permission auto-review');
          },
          async ask() {
            return { decision: 'deny' };
          },
          async askApproval() {
            return { decision: 'deny' };
          },
        });
        const parsed = parseAutoReviewDecision(response.text ?? '');
        if (parsed.unavailableReason === 'malformed' && attempt === 0 && !signal.aborted) {
          await sleepAbortable(AUTO_REVIEW_RETRY_BACKOFF_MS, signal);
          continue;
        }
        return parsed;
      } catch (err) {
        if (signal.aborted) {
          return { verdict: 'ask', unavailable: true, unavailableReason: 'request_failed' };
        }
        if (isQuotaOrBillingError(err)) {
          return { verdict: 'ask', unavailable: true, unavailableReason: 'quota_exhausted' };
        }
        const timedOut = timeoutSignal.aborted;
        if (isNonRetriableError(err) || attempt > 0) {
          return {
            verdict: 'ask',
            unavailable: true,
            unavailableReason: timedOut ? 'timeout' : 'request_failed',
          };
        }
        await sleepAbortable(AUTO_REVIEW_RETRY_BACKOFF_MS, signal);
      }
    }
    return { verdict: 'ask', unavailable: true, unavailableReason: 'request_failed' };
  };
}
