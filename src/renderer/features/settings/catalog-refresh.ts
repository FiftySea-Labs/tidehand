import { invoke, refreshHostViews } from '../../app/host';

/**
 * Triggers a best-effort, timeout-bounded `models.refreshCatalog` call after
 * saving or connecting a provider. Even if the upstream server responds after
 * the local wait window expires, completion still invokes `refreshHostViews()`
 * so the UI updates immediately without unhandled promise rejections.
 */
export async function refreshCatalogBounded(connectionId: string, timeoutMs = 6_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const request = invoke('models.refreshCatalog', { connectionId }).then(
      () => {
        refreshHostViews();
      },
      () => {
        // Best-effort post-save catalog refresh; suppress late rejections after timeout.
      },
    );
    await Promise.race([
      request,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
