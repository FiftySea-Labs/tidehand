import { type Dispatch, type SetStateAction, useCallback, useEffect, useRef, useState } from 'react';
import { type DraftScopeSnapshot, getSharedMobileDraftStore, resolveDraftScopeTransition } from './draftStore';

/**
 * Host- and session-scoped persisted composer draft hook.
 * - Reads cached draft synchronously on frame 0 and on scope switches so stale
 *   text from another host/session never flashes or gets written into the new slot.
 * - Persists only on explicit `setDraft` mutations (no write `useEffect`).
 * - Smoothly migrates unsessioned drafts (`bot:<id>` / `group:<id>`) to their
 *   first resolved session key on the same host without dropping typed text.
 */
export function usePersistedDraft(
  hostId: string | undefined,
  draftKey: string,
): [string, Dispatch<SetStateAction<string>>] {
  const scope = `${hostId ?? ''}\u0000${draftKey}`;
  const [state, setState] = useState<{ scope: string; text: string }>(() => ({
    scope,
    text: draftKey ? (getSharedMobileDraftStore()?.getDraft(hostId, draftKey) ?? '') : '',
  }));

  const currentRef = useRef<{ hostId: string | undefined; draftKey: string; scope: string }>({
    hostId,
    draftKey,
    scope,
  });
  currentRef.current = { hostId, draftKey, scope };

  const prevSnapshotRef = useRef<DraftScopeSnapshot>({
    hostId,
    draftKey,
    text: state.text,
  });

  useEffect(() => {
    const prev = prevSnapshotRef.current;
    const prevScope = `${prev.hostId ?? ''}\u0000${prev.draftKey}`;
    if (prevScope === scope) return;
    const store = getSharedMobileDraftStore();
    const nextText = resolveDraftScopeTransition(store, prev, { hostId, draftKey });
    prevSnapshotRef.current = { hostId, draftKey, text: nextText };
    setState({ scope, text: nextText });
  }, [hostId, draftKey, scope]);

  const setDraft: Dispatch<SetStateAction<string>> = useCallback((action) => {
    const { hostId: curHostId, draftKey: curDraftKey, scope: curScope } = currentRef.current;
    const store = getSharedMobileDraftStore();
    const prevSnap = prevSnapshotRef.current;
    const prevScope = `${prevSnap.hostId ?? ''}\u0000${prevSnap.draftKey}`;
    const baseText =
      prevScope === curScope ? prevSnap.text : curDraftKey ? (store?.getDraft(curHostId, curDraftKey) ?? '') : '';
    const nextText = typeof action === 'function' ? action(baseText) : action;
    prevSnapshotRef.current = { hostId: curHostId, draftKey: curDraftKey, text: nextText };
    if (curDraftKey) {
      store?.setDraft(curHostId, curDraftKey, nextText);
    }
    setState({ scope: curScope, text: nextText });
  }, []);

  const draft =
    state.scope === scope
      ? state.text
      : draftKey
        ? (getSharedMobileDraftStore()?.getDraft(hostId, draftKey) ?? '')
        : '';

  return [draft, setDraft];
}
