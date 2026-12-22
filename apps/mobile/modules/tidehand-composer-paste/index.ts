import type React from 'react';
import { createElement } from 'react';
import { Platform, View, type StyleProp, type ViewProps, type ViewStyle } from 'react-native';
import { requireNativeViewManager, requireOptionalNativeModule } from 'expo-modules-core';

export const MIN_COMPOSER_PASTE_MAX_BYTES = 1024;
export const DEFAULT_COMPOSER_PASTE_MAX_BYTES = 20 * 1024 * 1024;
export const HARD_CEILING_COMPOSER_PASTE_MAX_BYTES = 100 * 1024 * 1024;

export interface PastedNativeFile {
  uri: string;
  name: string;
  mimeType: string;
  bytes: number;
}

export interface PastedNativeError {
  code: 'FILE_TOO_LARGE' | 'READ_FAILED' | 'UNSUPPORTED';
  message?: string;
  fileName?: string;
  bytes?: number;
  maxBytes?: number;
}

export type NativeClipboardImageResult =
  | { status: 'ok'; file: PastedNativeFile }
  | { status: 'empty' }
  | { status: 'error'; error: PastedNativeError };

interface NativeComposerPasteModule {
  readClipboardImageToFileAsync?: (maxBytes: number) => Promise<NativeClipboardImageResult | null | undefined>;
}

interface NativePasteFilesEvent {
  nativeEvent?: {
    files?: PastedNativeFile[];
  };
}

interface NativePasteErrorEvent {
  nativeEvent?: PastedNativeError;
}

interface NativeComposerPasteViewProps extends ViewProps {
  enabled?: boolean;
  maxBytes?: number;
  onPasteFiles?: (event: NativePasteFilesEvent) => void;
  onPasteError?: (event: NativePasteErrorEvent) => void;
}

let nativePasteModule: NativeComposerPasteModule | null = null;
let NativeComposerPasteView: React.ComponentType<NativeComposerPasteViewProps> | null = null;
if (Platform.OS === 'ios' || Platform.OS === 'android') {
  try {
    const mod = requireOptionalNativeModule<NativeComposerPasteModule>('TideHandComposerPaste');
    if (mod) {
      nativePasteModule = mod;
      NativeComposerPasteView = requireNativeViewManager<NativeComposerPasteViewProps>('TideHandComposerPaste');
    }
  } catch {
    nativePasteModule = null;
    NativeComposerPasteView = null;
  }
}

export function isNativeComposerPasteAvailable(): boolean {
  return NativeComposerPasteView !== null;
}

/**
 * Reads the first image on the OS clipboard directly into an isolated temporary file
 * via native streaming I/O (zero full-bitmap PNG re-encoding or Base64 bridge transfer).
 *
 * Returns `null` when the running native binary predates `readClipboardImageToFileAsync`
 * so callers can fall back gracefully over OTA.
 */
export async function readNativeClipboardImage(options?: {
  maxBytes?: number;
}): Promise<NativeClipboardImageResult | null> {
  const fn = nativePasteModule?.readClipboardImageToFileAsync;
  if (typeof fn !== 'function') {
    return null;
  }
  const rawMax =
    typeof options?.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? options.maxBytes
      : DEFAULT_COMPOSER_PASTE_MAX_BYTES;
  const maxBytes = Math.min(
    HARD_CEILING_COMPOSER_PASTE_MAX_BYTES,
    Math.max(MIN_COMPOSER_PASTE_MAX_BYTES, Math.floor(rawMax)),
  );
  const raw = await fn(maxBytes);
  if (!raw || typeof raw !== 'object' || typeof raw.status !== 'string') {
    return { status: 'empty' };
  }
  if (raw.status === 'ok' && raw.file && typeof raw.file.uri === 'string') {
    return { status: 'ok', file: raw.file };
  }
  if (raw.status === 'error' && raw.error && typeof raw.error.code === 'string') {
    return { status: 'error', error: raw.error };
  }
  return { status: 'empty' };
}

export interface ComposerPasteViewProps {
  enabled?: boolean;
  maxBytes?: number;
  style?: StyleProp<ViewStyle>;
  onPasteFiles?: (files: PastedNativeFile[]) => void;
  onPasteError?: (error: PastedNativeError) => void;
  children?: React.ReactNode;
}

/**
 * Zero-replacement native paste wrapper around an existing React Native `<TextInput>`.
 * Falls back cleanly to a plain `<View style={{ flex: 1 }}>` in Node tests and older binaries.
 */
export function ComposerPasteView(props: ComposerPasteViewProps): React.ReactElement {
  const {
    enabled = true,
    maxBytes = DEFAULT_COMPOSER_PASTE_MAX_BYTES,
    style,
    onPasteFiles,
    onPasteError,
    children,
  } = props;

  if (!NativeComposerPasteView) {
    return createElement(View, { style: [{ flex: 1 }, style] }, children);
  }

  return createElement(
    NativeComposerPasteView,
    {
      enabled,
      maxBytes,
      style: [{ flex: 1 }, style],
      onPasteFiles: onPasteFiles
        ? (event: NativePasteFilesEvent) => {
            const files = event?.nativeEvent?.files;
            if (Array.isArray(files) && files.length > 0) {
              onPasteFiles(files);
            }
          }
        : undefined,
      onPasteError: onPasteError
        ? (event: NativePasteErrorEvent) => {
            const err = event?.nativeEvent;
            if (err && typeof err.code === 'string') {
              onPasteError(err);
            }
          }
        : undefined,
    },
    children,
  );
}
