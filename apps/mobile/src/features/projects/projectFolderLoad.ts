import type { MobileProjectDirResponse } from './projectClient';
import { isOfflineOrTransportProjectError } from './projectOfflineCache';

export type DirectoryState = 'loading' | 'ready' | 'failed' | 'unavailable' | 'cached';
interface Source {
  relDir: string;
  online: boolean;
  lastSeen?: MobileProjectDirResponse;
  current: () => boolean;
  network: () => Promise<MobileProjectDirResponse>;
  cache?: () => Promise<MobileProjectDirResponse | null>;
  publish: (result: MobileProjectDirResponse | null, state: DirectoryState) => void;
  remember?: (dir: MobileProjectDirResponse) => void;
}

/** An online list must never wait behind cache hydration or a previous write. */
export async function loadProjectFolder(source: Source) {
  const { online, relDir, current, publish } = source;
  if (!current()) return;
  // The caller verifies host, principal, grant version, project, filter and order.
  const previous = source.lastSeen?.relDir === relDir ? source.lastSeen : undefined;
  if (!previous) publish(null, 'loading');
  if (online) {
    try {
      const result = await source.network();
      if (!current()) return;
      if (result?.relDir !== relDir || !Array.isArray(result.entries)) {
        publish(null, 'failed');
        return;
      }
      publish(result, 'ready');
      source.remember?.(result);
      return;
    } catch (error) {
      if (!current()) return;
      if (!isOfflineOrTransportProjectError(error)) {
        publish(null, 'failed');
        return;
      }
    }
  }
  if (previous) {
    publish(previous, 'cached');
    return;
  }
  const cached = source.cache ? await readLocalPage(source.cache()) : null;
  if (!current()) return;
  if (cached && cached.relDir === relDir && Array.isArray(cached.entries)) publish(cached, 'cached');
  else publish(null, online ? 'failed' : 'unavailable');
}

export async function readLocalPage<T>(read: Promise<T | null>, timeoutMs = 2500): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
