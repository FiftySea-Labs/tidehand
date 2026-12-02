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
 * Root hardware keyboard command host wrapping the app tree.
 * On native binaries containing `tidehand-key-commands`, captures iPadOS `UIKeyCommand`
 * shortcuts (with system Command HUD discovery) and Android `Ctrl/Meta` hardware shortcuts.
 * Degrades cleanly to a plain `<View>` on older binaries or test runtimes.
 */
export function KeyCommandHost(props: { language: MobileLanguage; children: React.ReactNode }) {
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
    <NativeKeyCommandHostView language={props.language} onKeyCommand={handleKeyCommand} style={styles.root}>
      {props.children}
    </NativeKeyCommandHostView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
});
