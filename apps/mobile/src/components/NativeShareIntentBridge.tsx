import { memo, useEffect, useRef, useState } from 'react';
import * as FileSystem from 'expo-file-system';
import { usePathname, useRouter } from 'expo-router';
import { useShareIntent } from 'expo-share-intent';
import {
  getIncomingShareBatch,
  isIncomingShareScreenActive,
  setIncomingShareBatch,
  subscribeIncomingShare,
  type IncomingShareBatch,
} from '../features/share/incomingShareStore';
import {
  computeNativeShareFingerprint,
  createNativeShareDeduplicator,
  prepareNativeShareBatch,
  resolveNativeShareNavigationAction,
} from '../features/share/nativeShareBridge';
import { useHostSessionStore } from '../stores/remoteStores';
import { useAppLockLocked } from './AppLockGate';

async function cleanupSupersededBatchFiles(batch: IncomingShareBatch | null): Promise<void> {
  if (!batch?.files.length) return;
  const dirs = new Set(batch.files.map((file) => file.isolatedDir).filter((dir): dir is string => Boolean(dir)));
  await Promise.all(
    Array.from(dirs).map((dir) =>
      FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => {
        // Best-effort cleanup of superseded share cache slots.
      }),
    ),
  );
}

/**
 * Leaf navigation gate mounted ONLY while a newly ingested native share batch is
 * awaiting presentation, so idle app usage holds zero `usePathname()` subscriptions.
 */
const PendingShareNavigator = memo(function PendingShareNavigator(props: { batchId: string; onSettled: () => void }) {
  const { batchId, onSettled } = props;
  const router = useRouter();
  const pathname = usePathname();
  const bootReady = useHostSessionStore((s) => s.bootReady);
  const appLocked = useAppLockLocked();
  const settledRef = useRef(false);

  useEffect(() => {
    settledRef.current = false;
  }, [batchId]);

  useEffect(() => {
    if (settledRef.current) return;
    const liveBatch = getIncomingShareBatch();
    if (!liveBatch || liveBatch.id !== batchId) {
      settledRef.current = true;
      onSettled();
      return;
    }

    const action = resolveNativeShareNavigationAction({
      hasPendingBatch: true,
      bootReady,
      appLocked,
      pathname,
      isIncomingShareActive: isIncomingShareScreenActive(),
    });

    if (action === 'wait') return;

    settledRef.current = true;
    if (action === 'navigate') {
      router.navigate('/incoming-share');
    }
    onSettled();
  }, [appLocked, batchId, bootReady, onSettled, pathname, router]);

  return null;
});

/**
 * Single authoritative bridge for native OS Share Extension / Android Share Intent
 * deliveries (`expo-share-intent`). Deduplicates rapid foreground/URL re-emissions,
 * copies shared files into collision-free UUID cache slots without mid-copy aborts,
 * updates `incomingShareStore`, and navigates at most once to `/incoming-share`.
 */
export function NativeShareIntentBridge() {
  const { hasShareIntent, shareIntent, resetShareIntent } = useShareIntent({
    resetOnBackground: false,
    scheme: 'tidehand',
  });
  const mountedRef = useRef(true);
  const deduplicatorRef = useRef(createNativeShareDeduplicator({ ttlMs: 3000 }));
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const resetShareIntentRef = useRef(resetShareIntent);
  resetShareIntentRef.current = resetShareIntent;

  const [pendingNavBatchId, setPendingNavBatchId] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    let hadBatch = Boolean(getIncomingShareBatch());
    const offStore = subscribeIncomingShare(() => {
      const hasNow = Boolean(getIncomingShareBatch());
      if (hadBatch && !hasNow) {
        // Allow intentional immediate re-share of the exact same text/URL once the user
        // cancels or finishes handling the previous batch.
        deduplicatorRef.current.clearCompleted();
      }
      hadBatch = hasNow;
    });
    return () => {
      mountedRef.current = false;
      offStore();
    };
  }, []);

  useEffect(() => {
    if (!hasShareIntent || !shareIntent) return;
    const fingerprint = computeNativeShareFingerprint(shareIntent);
    if (!fingerprint) {
      resetShareIntentRef.current();
      return;
    }
    if (!deduplicatorRef.current.tryBegin(fingerprint)) {
      // Only clear native storage when no in-flight copy owns this exact payload.
      if (!deduplicatorRef.current.isInFlight(fingerprint)) {
        resetShareIntentRef.current();
      }
      return;
    }

    const payloadSnapshot = shareIntent;
    const run = async () => {
      let committed = false;
      try {
        const prepared = prepareNativeShareBatch({
          payload: payloadSnapshot,
          cacheRoot: FileSystem.cacheDirectory,
        });
        if (!prepared) {
          resetShareIntentRef.current();
          deduplicatorRef.current.finish(fingerprint);
          return;
        }

        for (const item of prepared.copies) {
          await FileSystem.makeDirectoryAsync(item.targetDir, { intermediates: true }).catch(() => {
            // Directory may already exist; copyAsync below handles final fallback.
          });
          await FileSystem.copyAsync({ from: item.sourceUri, to: item.targetPath }).catch(() => {
            // If copying from the App Group container fails, fall back to the original URI.
            const target = prepared.batch.files.find((file) => file.uri === item.targetPath);
            if (target) {
              target.uri = item.sourceUri;
              target.isolatedDir = undefined;
            }
          });
        }

        if (!mountedRef.current) {
          await cleanupSupersededBatchFiles(prepared.batch);
          deduplicatorRef.current.abort(fingerprint);
          return;
        }

        const superseded = setIncomingShareBatch(prepared.batch);
        committed = true;
        resetShareIntentRef.current();
        deduplicatorRef.current.finish(fingerprint);
        setPendingNavBatchId(prepared.batch.id);
        if (superseded) {
          void cleanupSupersededBatchFiles(superseded);
        }
      } catch {
        if (!committed) {
          deduplicatorRef.current.abort(fingerprint);
        }
      }
    };

    queueRef.current = queueRef.current.then(run, run);
  }, [hasShareIntent, shareIntent]);

  if (!pendingNavBatchId) return null;
  return (
    <PendingShareNavigator
      batchId={pendingNavBatchId}
      onSettled={() => {
        setPendingNavBatchId((prev) => (prev === pendingNavBatchId ? null : prev));
      }}
    />
  );
}
