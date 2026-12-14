import React from 'react';
import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { MobileChatAttachment } from '../../features/bots/botChatStore';
import type { MobileConversationShareController } from '../../features/bots/useMobileConversationShare';
import type { MobileLanguage } from '../../i18n';
import { useAdaptiveLayout } from '../ResponsiveLayout';
import { ConversationShareWebView } from './ConversationShareWebView';
import { MessageShareModeSheet } from './MessageShareModeSheet';
import { ShareSelectionBar } from './ShareSelectionBar';

export interface MobileConversationShareHostProps {
  controller: MobileConversationShareController;
  language: MobileLanguage;
  onResolveImageUri?: (att: MobileChatAttachment) => Promise<string | undefined>;
}

/**
 * Mounts the Mobile share mode sheet, floating multi-select dock bar, and offscreen
 * PNG WebView renderer in one cohesive host component.
 */
export const MobileConversationShareHost = React.memo(function MobileConversationShareHost(
  props: MobileConversationShareHostProps,
) {
  const { controller, language, onResolveImageUri } = props;
  const insets = useSafeAreaInsets();
  const adaptive = useAdaptiveLayout();

  return (
    <>
      <MessageShareModeSheet
        visible={controller.choiceVisible}
        language={language}
        onShareText={controller.handleShareText}
        onShareLongImage={controller.handleChooseLongImage}
        onClose={controller.closeChoice}
        onDismiss={controller.handleChoiceDismiss}
      />

      {controller.selectMode ? (
        <View
          pointerEvents="box-none"
          style={[
            styles.selectionDock,
            {
              bottom: Math.max(insets.bottom - 2, 12),
              paddingHorizontal: adaptive.isWide ? adaptive.horizontalPadding : 16,
            },
          ]}
        >
          <ShareSelectionBar
            selectedCount={controller.selectedCount}
            allSelected={controller.allSelected}
            busy={controller.busy}
            language={language}
            maxWidth={adaptive.isWide ? adaptive.readingMaxWidth : undefined}
            onCancel={controller.cancelSelection}
            onToggleSelectAll={controller.toggleSelectAll}
            onGenerate={() => controller.generateAndShareImage(onResolveImageUri)}
          />
        </View>
      ) : null}

      <ConversationShareWebView ref={controller.webViewRef} width={390} />
    </>
  );
});

const styles = StyleSheet.create({
  selectionDock: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    zIndex: 40,
  },
});
