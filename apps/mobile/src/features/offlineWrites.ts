import { currentMobileLanguage, tMobile } from '../i18n';

export function offlineQueueFull(): Error {
  return Object.assign(new Error(tMobile(currentMobileLanguage(), 'mobile.projects.outboxFull')), {
    code: 'OUTBOX_FULL',
  });
}

/** Keep the capacity check and durable acceptance of a row in the same per-host transaction. */
export function createHostWrites() {
  const chains = new Map<string, Promise<void>>();
  function run<T>(hostId: string, operation: () => Promise<T>): Promise<T> {
    const result = (chains.get(hostId) ?? Promise.resolve()).then(operation);
    const release = () => {
      if (chains.get(hostId) === settled) chains.delete(hostId);
    };
    const settled = result.then(release, release);
    chains.set(hostId, settled);
    return result;
  }
  return { run, settled: (hostId: string) => chains.get(hostId) ?? Promise.resolve() };
}
