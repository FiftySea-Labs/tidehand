import type { Run, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import type { TurnContextSection } from '../../context/turn-context';
import type { Message, Session } from './types';

export function collectCompanionImageAttachmentIds(companionMessages: readonly Message[], seen: Set<string>): string[] {
  const ids: string[] = [];
  for (const msg of companionMessages) {
    if (!msg.attachments?.length) continue;
    for (const att of msg.attachments) {
      if (att?.id && (att.kind === 'image' || att.mimeType?.startsWith('image/')) && !seen.has(att.id)) {
        seen.add(att.id);
        ids.push(att.id);
      }
    }
  }
  return ids;
}

export const REPETITION_LOOP_RECOVERY_HINT =
  'Previous turn notice: TideHand stopped your previous turn automatically because it repeated the same text in a loop. Take a different approach, avoid repeating identical output, and respond concisely.';

/**
 * Returns a one-shot `<turn-context>` section when the session carries an unconsumed
 * automated stop recovery hint from the immediately preceding turn.
 */
export function buildSessionRecoveryHintSection(session: Session): TurnContextSection | undefined {
  const reason = session.pendingRecoveryHint?.reason?.trim();
  if (!reason) return undefined;
  return {
    kind: 'recovery_hint',
    lines: [reason],
  };
}

/**
 * Updates `session.pendingRecoveryHint` on run settlement: persists a one-shot hint
 * after `MODEL_REPETITION_LOOP_DETECTED` and clears any prior hint once a subsequent
 * turn settles. Returns the updated `Session` reference so downstream writers stay in sync.
 */
export function reconcileSessionRecoveryHintOnSettle(store: Store, session: Session, run: Run): Session {
  const isRepetitionStop =
    (run.status === 'failed' || run.status === 'interrupted') &&
    (run.error === 'MODEL_REPETITION_LOOP_DETECTED' ||
      run.errorDetail?.reason === 'MODEL_REPETITION_LOOP_DETECTED' ||
      run.errorDetail?.code === 'MODEL_REPETITION_LOOP_DETECTED' ||
      run.errorDetail?.causeCode === 'MODEL_REPETITION_LOOP_DETECTED');
  if (isRepetitionStop) {
    const next: Session = {
      ...session,
      pendingRecoveryHint: {
        code: 'MODEL_REPETITION_LOOP_DETECTED',
        reason: REPETITION_LOOP_RECOVERY_HINT,
        createdAt: Date.now(),
        runId: run.id,
      },
      updatedAt: Date.now(),
    };
    store.put<Session>(STORE_TABLES.bot_sessions, next);
    return next;
  }
  if (session.pendingRecoveryHint && session.pendingRecoveryHint.runId !== run.id) {
    const { pendingRecoveryHint: _cleared, ...withoutHint } = session;
    const next: Session = {
      ...withoutHint,
      updatedAt: Date.now(),
    };
    store.put<Session>(STORE_TABLES.bot_sessions, next);
    return next;
  }
  return session;
}
