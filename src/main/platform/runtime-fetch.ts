export type RuntimeFetchKind = 'custom' | 'electron-net';

let registeredRuntimeFetch: typeof fetch | null = null;
let registeredRuntimeFetchKind: RuntimeFetchKind | null = null;

/**
 * Registers the host-provided runtime `fetch` implementation (for example,
 * `electron.net.fetch` wired by the Electron main process) without importing
 * `electron` inside shared domain code bundled by the headless server.
 */
export function registerRuntimeFetch(
  fetchImpl: typeof fetch | null,
  options?: { kind?: RuntimeFetchKind },
): void {
  registeredRuntimeFetch = fetchImpl;
  registeredRuntimeFetchKind = fetchImpl ? (options?.kind ?? 'custom') : null;
}

/**
 * Synchronously returns the host-registered proxy-aware fetch implementation
 * (e.g., Electron `net.fetch`) when available, or `undefined` outside desktop.
 */
export function getRegisteredRuntimeFetch(): typeof fetch | undefined {
  return registeredRuntimeFetch ?? undefined;
}

/**
 * Returns the kind of registered runtime fetch (`'electron-net'` for Electron's
 * global `net.fetch`, `'custom'` for test or host overrides, or `undefined`).
 */
export function getRegisteredRuntimeFetchKind(): RuntimeFetchKind | undefined {
  return registeredRuntimeFetchKind ?? undefined;
}

/**
 * Resolves a runtime-appropriate `fetch` implementation.
 * Inside Electron main process, `src/main/index.ts` registers `electron.net.fetch`
 * so OS system proxies, VPN split-tunnels, and corporate PAC configurations work
 * seamlessly across HTTP transports. Outside Electron, falls back to global `fetch`.
 */
export async function resolveRuntimeFetch(override?: typeof fetch): Promise<typeof fetch> {
  if (override) return override;
  if (registeredRuntimeFetch) return registeredRuntimeFetch;
  return fetch;
}
