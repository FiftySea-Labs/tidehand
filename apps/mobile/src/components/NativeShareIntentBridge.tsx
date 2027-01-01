import { memo, useCallback, useEffect, useRef, useState } from 'react';
import * as FileSystem from 'expo-file-system';
import { usePathname, useRouter } from 'expo-router';
import { useShareIntent } from 'expo-share-intent';
import {
  getIncomingShareBatch,
  isIncomingShareScreenActive,
  registerIncomingShareSupersededCleaner,
  setIncomingShareBatch,
  subscribeIncomingShare,
} from '../features/share/incomingShareStore';
import {
  computeNativeShareFingerprint,
  createNativeShareDeduplicator,
  prepareNativeShareBatch,
  resolveNativeShareNavigationAction,
} from '../features/share/nativeShareBridge';
import { cleanupIncomingShareBatchFiles } from '../features/share/shareFileCleanup';
import { useHostSessionStore } from '../stores/remoteStores';
import { useAppLockVeilVisible } from './AppLockGate';

/**
 * Leaf navigation gate mounted ONLY while a newly ingested share batch is
 * awaiting presentation, so idle app usage holds zero `usePathname()` subscriptions.
 */
const PendingShareNavigator = memo(function PendingShareNavigator(props: {
  batchId: string;
  onSettled: (settledBatchId: string) => void;
}) {
  const { batchId, onSettled } = props;
  const router = useRouter();
  const pathname = usePathname();
  const bootReady = useHostSessionStore((s) => s.bootReady);
  const appLockVeilVisible = useAppLockVeilVisible();
  const settledRef = useRef(false);

  useEffect(() => {
    settledRef.current = false;
  }, [batchId]);

  useEffect(() => {
    if (settledRef.current) return;
    const liveBatch = getIncomingShareBatch();
    if (!liveBatch || liveBatch.id !== batchId || liveBatch.destinationBotId) {
      settledRef.current = true;
      onSettled(batchId);
      return;
    }

    const action = resolveNativeShareNavigationAction({
      hasPendingBatch: true,
      bootReady,
      appLocked: appLockVeilVisible,
      pathname,
      isIncomingShareActive: isIncomingShareScreenActive(),
    });

    if (action === 'wait') return;

    settledRef.current = true;
    if (action === 'navigate') {
      router.navigate('/incoming-share');
    }
    onSettled(batchId);
  }, [appLockVeilVisible, batchId, bootReady, onSettled, pathname, router]);

  return null;
});

/**
 * Single authoritative bridge for native OS Share Extension / Android Share Intent
 * deliveries (`expo-share-intent`) and cold-start `tidehand://share?...` batches.
 * Deduplicates rapid foreground/URL re-emissions, copies shared files into
 * collision-free UUID cache slots without mid-copy aborts, updates `incomingShareStore`,
 * and navigates at most once to `/incoming-share`.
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

  // Pick up any batch staged during cold-start `redirectSystemPath` (e.g. `tidehand://share?...`).
  const [pendingNavBatchId, setPendingNavBatchId] = useState<string | null>(() => {
    const initial = getIncomingShareBatch();
    return initial && !initial.destinationBotId && initial.deferNavigation ? initial.id : null;
  });

  const handleNavigationSettled = useCallback((settledBatchId: string) => {
    setPendingNavBatchId((prev) => (prev === settledBatchId ? null : prev));
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const offCleaner = registerIncomingShareSupersededCleaner((superseded) => {
      void cleanupIncomingShareBatchFiles(superseded);
    });
    let hadBatch = Boolean(getIncomingShareBatch());
    let lastDeferredId: string | null = getIncomingShareBatch()?.deferNavigation
      ? (getIncomingShareBatch()?.id ?? null)
      : null;
    const offStore = subscribeIncomingShare(() => {
      const live = getIncomingShareBatch();
      const hasNow = Boolean(live);
      if (hadBatch && !hasNow) {
        // Allow intentional immediate re-share of the exact same text/URL once the user
        // cancels, swipes back, or finishes handling the previous batch.
        deduplicatorRef.current.clearCompleted();
        lastDeferredId = null;
      }
      if (live && !live.destinationBotId && live.deferNavigation && live.id !== lastDeferredId) {
        // Handles async Android `getInitialURL` cold-start `tidehand://share?...` deliveries.
        lastDeferredId = live.id;
        setPendingNavBatchId(live.id);
      }
      hadBatch = hasNow;
    });
    return () => {
      mountedRef.current = false;
      offCleaner();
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
            // If copying from the App Group container fails, fall back to the original URI
            // and clean up the unused target directory.
            const target = prepared.batch.files.find((file) => file.uri === item.targetPath);
            if (target) {
              target.uri = item.sourceUri;
              target.isolatedDir = undefined;
            }
            void FileSystem.deleteAsync(item.targetDir, { idempotent: true }).catch(() => {
              // Best-effort cleanup of empty directory after failed copy.
            });
          });
        }

        if (!mountedRef.current) {
          await cleanupIncomingShareBatchFiles(prepared.batch);
          deduplicatorRef.current.abort(fingerprint);
          return;
        }

        // `setIncomingShareBatch` invokes the registered superseded cleaner automatically.
        setIncomingShareBatch(prepared.batch);
        committed = true;
        resetShareIntentRef.current();
        deduplicatorRef.current.finish(fingerprint);
        setPendingNavBatchId(prepared.batch.id);
      } catch {
        if (!committed) {
          deduplicatorRef.current.abort(fingerprint);
        }
      }
    };

    queueRef.current = queueRef.current.then(run, run);
  }, [hasShareIntent, shareIntent]);

  if (!pendingNavBatchId) return null;
  return <PendingShareNavigator batchId={pendingNavBatchId} onSettled={handleNavigationSettled} />;
}
