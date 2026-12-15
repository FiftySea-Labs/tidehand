import { getActiveVideoTranscoder } from '../platform/video-transcoder';
import { registerElectronImageEncoder } from './electron-image-encoder';
import { registerElectronVideoTranscoder } from './electron-video-transcoder';

/**
 * Registers Electron-backed image encoding (`nativeImage`) and sandboxed
 * WebCodecs/mediabunny video transcoding & poster extraction adapters.
 */
export function registerElectronMediaCodecs(): void {
  registerElectronImageEncoder();
  registerElectronVideoTranscoder();
}

/**
 * Releases any live hidden Electron media worker windows during app quit so
 * `window-all-closed` and shutdown never stall waiting for idle timers.
 */
export function disposeElectronMediaCodecs(): void {
  try {
    getActiveVideoTranscoder()?.dispose?.();
  } catch {
    // Best-effort teardown on quit.
  }
}
