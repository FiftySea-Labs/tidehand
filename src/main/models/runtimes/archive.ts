import { extract, list } from 'tar';
import { HostError } from '../../../shared/host';
import type { RuntimeAsset } from './assets';

export async function unpackRuntime(file: string, destination: string, asset: RuntimeAsset, signal: AbortSignal) {
  const seen = new Set<string>();
  let total = 0;
  let invalid = false;
  await list({
    file,
    strict: true,
    onReadEntry(entry) {
      const path = entry.path.replace(/\/$/u, '');
      const segments = path.split('/');
      total += entry.size;
      if (
        signal.aborted ||
        path.length > 480 ||
        /[\u0000-\u001f\u007f\\]/u.test(path) ||
        !asset.roots.includes(segments[0]) ||
        segments.some((part) => !part || part === '.' || part === '..') ||
        (entry.type !== 'File' && entry.type !== 'Directory') ||
        seen.has(path.toLowerCase()) ||
        seen.size >= 2_000 ||
        total > asset.expandedLimit
      ) {
        invalid = true;
      } else {
        seen.add(path.toLowerCase());
      }
    },
  });
  signal.throwIfAborted();
  if (invalid || !seen.has(asset.entry.toLowerCase())) throw new HostError('MODEL_RUNTIME_VERIFICATION_FAILED');
  await extract({ file, cwd: destination, strict: true, noChmod: true, preservePaths: false });
  signal.throwIfAborted();
}
