import type { Data, PromptMessage } from '../../../shared/host';
import { createLogger } from '../../diagnostics/logger';
import { wrapPromptEnvelope } from '../acp-bridge';
import type { ProtocolClient } from '../process';
import type { AcpAgentCapabilities } from './protocol';

const log = createLogger('models:acp');
const PROMPT_STEER_ACK_WINDOW_MS = 500;

export interface PendingAcpSteerEntry {
  promise: Promise<Data>;
  done: Promise<void>;
  ackPromise: Promise<boolean>;
  cancelled: boolean;
}

export interface AcpTurnSteerController {
  /** Updates the completion signal for the currently active `session/prompt` RPC. */
  trackActivePrompt(promptPromise: Promise<Data>, doneSignal?: Promise<void>): void;
  /**
   * Waits for the head steer entry's ack window (if any) and dequeues the next
   * genuinely accepted steer prompt, skipping entries rejected/cancelled during
   * the settle grace window so Prompt #1 can settle cleanly without false failure.
   */
  awaitNextSteer(): Promise<PendingAcpSteerEntry | undefined>;
  /** Marks the turn as finalizing so late steers return `false` and fall back to queue. */
  markFinishing(): void;
  /** Builds the `onSteerReady` handler when the ACP server supports explicit or concurrent-prompt steering. */
  createSteerHandler(): ((steered: PromptMessage) => Promise<boolean>) | undefined;
}

/**
 * Coordinates mid-turn ACP steering (`_session/steering` and concurrent `session/prompt`),
 * chaining consecutive steers onto their direct predecessor prompt completion signal,
 * synchronously cancelling pre-ack rejections, and draining accepted steers in FIFO order.
 */
export function createAcpTurnSteerController(params: {
  client: ProtocolClient;
  sessionId: string;
  capabilities: Pick<AcpAgentCapabilities, 'explicitSteer' | 'promptSteer'>;
  signal: AbortSignal;
  promptExtraParams?: Data;
  hasPendingPermissionRequests: () => boolean;
  onSteerDispatched?: () => void;
}): AcpTurnSteerController {
  const {
    client,
    sessionId,
    capabilities,
    signal,
    promptExtraParams,
    hasPendingPermissionRequests,
    onSteerDispatched,
  } = params;
  const pendingSteerEntries: PendingAcpSteerEntry[] = [];
  let currentPromptDone: Promise<void> = Promise.resolve();
  let finishing = false;

  const makeDoneSignal = (promise: Promise<Data>): Promise<void> =>
    promise.then(
      () => undefined,
      () => undefined,
    );

  const getTailPromptDone = (): Promise<void> => {
    for (let i = pendingSteerEntries.length - 1; i >= 0; i -= 1) {
      const item = pendingSteerEntries[i]!;
      if (!item.cancelled) return item.done;
    }
    return currentPromptDone;
  };

  return {
    trackActivePrompt(promptPromise, doneSignal) {
      currentPromptDone = doneSignal ?? makeDoneSignal(promptPromise);
    },

    async awaitNextSteer() {
      while (pendingSteerEntries.length > 0) {
        const next = pendingSteerEntries[0]!;
        if (next.cancelled) {
          pendingSteerEntries.shift();
          continue;
        }
        const accepted = await next.ackPromise;
        const idx = pendingSteerEntries.indexOf(next);
        if (idx >= 0) pendingSteerEntries.splice(idx, 1);
        if (accepted && !next.cancelled) return next;
      }
      return undefined;
    },

    markFinishing() {
      finishing = true;
    },

    createSteerHandler() {
      if (!capabilities.explicitSteer && !capabilities.promptSteer) return undefined;
      return async (steered: PromptMessage): Promise<boolean> => {
        if (signal.aborted || finishing || !sessionId || !client.isAlive() || hasPendingPermissionRequests()) {
          return false;
        }
        const payload = [{ type: 'text', text: wrapPromptEnvelope([steered]) }];
        if (capabilities.explicitSteer) {
          try {
            await client.call('_session/steering', { sessionId, prompt: payload }, 15_000);
            if (!finishing && !signal.aborted) {
              onSteerDispatched?.();
              return true;
            }
            return false;
          } catch (error) {
            log.warn('ACP explicit steering RPC rejected; falling back to queue', {
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
            return false;
          }
        }
        if (capabilities.promptSteer) {
          const priorPromptDone = getTailPromptDone();
          const steerCall = client.call(
            'session/prompt',
            {
              sessionId,
              prompt: payload,
              ...(promptExtraParams ?? {}),
            },
            Number.POSITIVE_INFINITY,
          );
          let resolveAck!: (accepted: boolean) => void;
          const ackPromise = new Promise<boolean>((resolve) => {
            resolveAck = resolve;
          });
          const entry: PendingAcpSteerEntry = {
            promise: steerCall,
            done: makeDoneSignal(steerCall),
            ackPromise,
            cancelled: false,
          };
          pendingSteerEntries.push(entry);
          const cancelPending = () => {
            entry.cancelled = true;
            const idx = pendingSteerEntries.indexOf(entry);
            if (idx >= 0) pendingSteerEntries.splice(idx, 1);
          };
          let ackTimer: ReturnType<typeof setTimeout> | undefined;
          let priorDoneTimer: ReturnType<typeof setTimeout> | undefined;
          let onAbort: (() => void) | undefined;
          let ackSettled = false;
          try {
            const accepted = await Promise.race<boolean>([
              priorPromptDone.then(
                () =>
                  new Promise<boolean>((resolve) => {
                    // Brief settle grace so an immediate `steerCall` rejection after prompt-1
                    // ends naturally wins the race and falls back cleanly to queueing instead
                    // of promoting a rejected steer into the active turn.
                    priorDoneTimer = setTimeout(() => {
                      priorDoneTimer = undefined;
                      if (entry.cancelled || signal.aborted || finishing || !client.isAlive()) {
                        resolve(false);
                        return;
                      }
                      ackSettled = true;
                      resolve(true);
                    }, 25);
                  }),
              ),
              steerCall.then(
                () => {
                  if (entry.cancelled) return false;
                  ackSettled = true;
                  return true;
                },
                (error) => {
                  if (!ackSettled) cancelPending();
                  log.warn(
                    ackSettled
                      ? 'ACP promptSteer RPC settled with error after ack window'
                      : 'ACP promptSteer RPC rejected; falling back to queue',
                    {
                      sessionId,
                      error: error instanceof Error ? error.message : String(error),
                    },
                  );
                  return false;
                },
              ),
              new Promise<boolean>((resolve) => {
                onAbort = () => {
                  if (!ackSettled) cancelPending();
                  resolve(false);
                };
                if (signal.aborted || finishing) {
                  cancelPending();
                  resolve(false);
                  return;
                }
                signal.addEventListener('abort', onAbort, { once: true });
                ackTimer = setTimeout(() => {
                  const ok = !entry.cancelled && client.isAlive() && !signal.aborted && !finishing;
                  if (ok) ackSettled = true;
                  resolve(ok);
                }, PROMPT_STEER_ACK_WINDOW_MS);
              }),
            ]);
            if (accepted && !entry.cancelled) {
              resolveAck(true);
              return true;
            }
            cancelPending();
            resolveAck(false);
            return false;
          } finally {
            if (ackTimer !== undefined) clearTimeout(ackTimer);
            if (priorDoneTimer !== undefined) clearTimeout(priorDoneTimer);
            if (onAbort) signal.removeEventListener('abort', onAbort);
          }
        }
        return false;
      };
    },
  };
}
