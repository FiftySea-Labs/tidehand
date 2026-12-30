import {
  sessionScope,
  type CachedOverview,
  type SessionPreview,
  type UnifiedSessionItemDto,
} from '@tidehand/remote-protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useAppLockLocked } from '../../components/AppLockGate';
import { mobileToast } from '../../components/toast/toastStore';
import { mobileSessionDirectory } from '../../context/workspaceStorage';
import { useHostSessionStore, useMobileLanguage } from '../../stores/remoteStores';
import { tMobile } from '../../i18n';

export type MobilePreview = SessionPreview & { title: string; sessionId: string };
export function useCachedSessions(active: boolean, auto: boolean, online: boolean, onChange: () => void) {
  const host = useHostSessionStore((s) => s.activeHost);
  const acl = useHostSessionStore((s) => s.effectiveAcl);
  const locked = useAppLockLocked();
  const language = useMobileLanguage();
  const id = host?.hostId;
  const [version, bump] = useState(0);
  const directory = id ? mobileSessionDirectory.current(id) : undefined;
  const permitted = active && !locked && host && directory && directory.scope === sessionScope(host, acl);
  const [cached, setCached] = useState<{ key: string; value: CachedOverview }>();
  const [preview, setPreview] = useState<MobilePreview>();
  const seq = useRef(0);
  const key = JSON.stringify([directory?.scope, auto, version]);
  const latest = useRef(onChange);
  latest.current = onChange;
  useEffect(
    () =>
      mobileSessionDirectory.subscribe((changed) => {
        if (changed !== id) return;
        bump((v) => v + 1);
        latest.current();
      }),
    [id],
  );
  useEffect(() => {
    let live = true;
    const listener = AppState.addEventListener('change', (next) => {
      if (next !== 'active') {
        setPreview(undefined);
        void directory?.flush().catch(() => {});
      } else if (live) bump((v) => v + 1);
    });
    return () => {
      live = false;
      listener.remove();
    };
  }, [directory]);
  useEffect(() => {
    seq.current++;
    setPreview(undefined);
    if (!permitted || !directory) {
      setCached(undefined);
      return;
    }
    let live = true;
    void directory
      .overview(auto)
      .then((value) => {
        if (live) setCached(value ? { key, value } : undefined);
      })
      .catch(() => {
        if (live) setCached(undefined);
      });
    return () => {
      live = false;
      seq.current++;
    };
  }, [key, auto, directory, permitted, online]);
  const snapshot = permitted && cached?.key === key && cached.value.expiresAt > Date.now() ? cached.value : undefined;
  useEffect(() => {
    if (!snapshot) return;
    const timer = setTimeout(
      () => {
        setCached(undefined);
        setPreview(undefined);
      },
      Math.max(0, snapshot.expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [snapshot]);
  useEffect(() => {
    if (!preview) return;
    const timer = setTimeout(() => setPreview(undefined), Math.max(0, preview.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [preview]);
  const open = useCallback(
    async (item: UnifiedSessionItemDto) => {
      const ticket = ++seq.current;
      const data = await directory?.preview(item, auto).catch(() => null);
      if (ticket !== seq.current || locked) return;
      if (data) setPreview({ ...data, title: item.title, sessionId: item.sessionId });
      else mobileToast.info(tMobile(language, 'mobile.sessions.cacheMiss'));
    },
    [directory, auto, language, locked],
  );
  const close = useCallback(() => {
    seq.current++;
    setPreview(undefined);
  }, []);
  return {
    locked,
    snapshot,
    open,
    preview: snapshot && preview && preview.expiresAt > Date.now() ? preview : undefined,
    close,
  };
}
