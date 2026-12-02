import { useEffect, useRef } from 'react';
import * as FileSystem from 'expo-file-system';
import { useRouter } from 'expo-router';
import { useShareIntent } from 'expo-share-intent';
import { setIncomingShareBatch } from '../features/share/incomingShareStore';
import { prepareNativeShareBatch } from '../features/share/nativeShareBridge';

/**
 * Listens to native OS Share Extension / Android Share Intent deliveries via
 * `expo-share-intent`, copies shared files into collision-free UUID cache slots,
 * populates `incomingShareStore`, and navigates to `/incoming-share`.
 */
export function NativeShareIntentBridge() {
  const router = useRouter();
  const { hasShareIntent, shareIntent, resetShareIntent } = useShareIntent({
    resetOnBackground: false,
    scheme: 'tidehand',
  });
  const processingRef = useRef(false);

  useEffect(() => {
    if (!hasShareIntent || !shareIntent || processingRef.current) return;
    processingRef.current = true;
    let active = true;

    void (async () => {
      try {
        const prepared = prepareNativeShareBatch({
          payload: shareIntent,
          cacheRoot: FileSystem.cacheDirectory,
        });
        if (!prepared || !active) return;

        for (const item of prepared.copies) {
          await FileSystem.makeDirectoryAsync(item.targetDir, { intermediates: true }).catch(() => {});
          await FileSystem.copyAsync({ from: item.sourceUri, to: item.targetPath }).catch(() => {
            // If copying from the App Group container fails, fall back to the original URI.
            const target = prepared.batch.files.find((f) => f.uri === item.targetPath);
            if (target) {
              target.uri = item.sourceUri;
              target.isolatedDir = undefined;
            }
          });
        }

        if (!active) return;
        setIncomingShareBatch(prepared.batch);
        resetShareIntent();
        router.push('/incoming-share');
      } finally {
        processingRef.current = false;
      }
    })();

    return () => {
      active = false;
    };
  }, [hasShareIntent, shareIntent, resetShareIntent, router]);

  return null;
}
