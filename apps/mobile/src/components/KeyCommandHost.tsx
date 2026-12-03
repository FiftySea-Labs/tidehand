import type React from 'react';
import { useCallback } from 'react';
import { Platform, StyleSheet, View, type ViewProps } from 'react-native';
import { requireNativeViewManager, requireOptionalNativeModule } from 'expo-modules-core';
import { dispatchKeyCommand, isTideHandKeyCommandId } from '../features/keyboard/keyCommands';
import type { MobileLanguage } from '../i18n';

interface NativeKeyCommandEvent {
  nativeEvent?: {
    command?: string;
  };
}

interface NativeKeyCommandHostProps extends ViewProps {
  language?: string;
  scope?: 'root' | 'modal';
  onKeyCommand?: (event: NativeKeyCommandEvent) => void;
}

let NativeKeyCommandHostView: React.ComponentType<NativeKeyCommandHostProps> | null = null;
if (Platform.OS === 'ios' || Platform.OS === 'android') {
  try {
    const mod = requireOptionalNativeModule('TideHandKeyCommands');
    if (mod) {
      NativeKeyCommandHostView = requireNativeViewManager<NativeKeyCommandHostProps>('TideHandKeyCommands');
    }
  } catch {
    NativeKeyCommandHostView = null;
  }
}

/**
 * Hardware keyboard command host wrapping either the app root (`scope="root"`) or
 * an active `<Modal>` presentation (`scope="modal"` so Escape stays inside the modal's
 * native responder chain / Dialog window).
 * Degrades cleanly to a plain `<View>` on older binaries or test runtimes.
 */
export function KeyCommandHost(props: {
  language: MobileLanguage;
  scope?: 'root' | 'modal';
  children: React.ReactNode;
}) {
  const handleKeyCommand = useCallback((event: NativeKeyCommandEvent) => {
    const cmd = event.nativeEvent?.command;
    if (isTideHandKeyCommandId(cmd)) {
      dispatchKeyCommand(cmd);
    }
  }, []);

  if (!NativeKeyCommandHostView) {
    return <View style={styles.root}>{props.children}</View>;
  }

  return (
    <NativeKeyCommandHostView
      language={props.language}
      scope={props.scope ?? 'root'}
      onKeyCommand={handleKeyCommand}
      style={styles.root}
    >
      {props.children}
    </NativeKeyCommandHostView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
});
