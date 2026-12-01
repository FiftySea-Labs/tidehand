import type { RuntimeFetch } from './download';

/**
 * Standard Node.js `fetch` runtime downloader used by headless server deployments
 * where Electron's `net` module is unavailable.
 */
export const fetchRuntimeAssetNode: RuntimeFetch = (url, init) =>
  fetch(url, {
    ...init,
    redirect: 'manual',
    credentials: 'omit',
  });
