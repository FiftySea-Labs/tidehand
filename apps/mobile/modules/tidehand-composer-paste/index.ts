import type React from 'react';
import { createElement } from 'react';
import { Platform, View, type StyleProp, type ViewProps, type ViewStyle } from 'react-native';
import { requireNativeViewManager, requireOptionalNativeModule } from 'expo-modules-core';

export const DEFAULT_COMPOSER_PASTE_MAX_BYTES = 20 * 1024 * 1024;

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

let NativeComposerPasteView: React.ComponentType<NativeComposerPasteViewProps> | null = null;
if (Platform.OS === 'ios' || Platform.OS === 'android') {
  try {
    const mod = requireOptionalNativeModule('TideHandComposerPaste');
    if (mod) {
      NativeComposerPasteView = requireNativeViewManager<NativeComposerPasteViewProps>('TideHandComposerPaste');
    }
  } catch {
    NativeComposerPasteView = null;
  }
}

export function isNativeComposerPasteAvailable(): boolean {
  return NativeComposerPasteView !== null;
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
