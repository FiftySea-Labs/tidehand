import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Linking, Platform, Pressable, Share, StyleSheet, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import type { SelectableCommand, SelectableMenuActionEvent, SelectableSelectionEvent } from 'tidehand-selectable-text';
import { openMobileExternalLink } from '../../features/bots/mobileExternalLink';
import { normalizeSelectedExcerpt, sanitizeSelectedText } from '../../features/selection/sanitizeSelectedText';
import {
  buildMobileSelectionActionPlan,
  type MobileSelectionActionId,
  type MobileSelectionSurface,
} from '../../features/selection/selectionActionPlan';
import {
  projectTextToSelectableSegments,
  selectableSegmentsToPlainText,
  type SelectableProjectionMode,
} from '../../features/selection/selectableDocumentProjection';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { AdaptiveSheetModal } from '../AdaptiveSheetFrame';
import { Reicon } from '../Reicon';
import { useRetainedModalValue } from '../SafeModal';
import { mobileToast } from '../toast';
import { NativeSelectableDocumentView } from './NativeSelectableDocumentView';
import { SelectionActionDock } from './SelectionActionDock';

export interface MobileTextSelectionRequest {
  /** Raw Markdown, code, or plain text snapshot to display for free selection. */
  text: string;
  /** Optional header subtitle (e.g. file name or sender name). */
  title?: string;
  /** Projection format; defaults to `'markdown'`. */
  mode?: SelectableProjectionMode;
  surface: MobileSelectionSurface;
  canChat?: boolean;
  writable?: boolean;
  allowManageV1?: boolean;
  hasBotAndSession?: boolean;
  canAskAi?: boolean;
  canFactCheck?: boolean;
  canExtractNote?: boolean;
  canAppendDaily?: boolean;
  /** Optional opaque payload echoed back to callbacks (e.g. source message). */
  sourceId?: string;
}

export interface MobileTextSelectionSheetProps {
  request: MobileTextSelectionRequest | null;
  language: MobileLanguage;
  onClose: () => void;
  onDismiss?: () => void;
  onQuoteSelection?: (selectedText: string, request: MobileTextSelectionRequest) => void;
  onSideQuestionSelection?: (selectedText: string, request: MobileTextSelectionRequest) => void;
  onAskAiSelection?: (selectedText: string, request: MobileTextSelectionRequest) => void;
  onFactCheckSelection?: (selectedText: string, request: MobileTextSelectionRequest) => void;
  onExtractNoteSelection?: (selectedText: string, request: MobileTextSelectionRequest) => void;
  onAppendDailySelection?: (selectedText: string, request: MobileTextSelectionRequest) => void;
  onNotice?: (text: string) => void;
}

/**
 * Full-message / full-document native text selection modal (`AdaptiveSheetModal`)
 * allowing seamless cross-paragraph, cross-list, and cross-code-block drag selection
 * paired with both native OS edit menu actions and a bottom Editorial `SelectionActionDock`.
 */
export const MobileTextSelectionSheet = React.memo(function MobileTextSelectionSheet(
  props: MobileTextSelectionSheetProps,
) {
  const { theme } = useMobileTheme();
  const [retainedRequest, clearRetainedRequest] = useRetainedModalValue(props.request);
  const [selectedText, setSelectedText] = useState('');
  const [command, setCommand] = useState<SelectableCommand | null>(null);
  const commandSeqRef = useRef(0);
  const sharingRef = useRef(false);

  const visible = Boolean(props.request);

  useEffect(() => {
    if (visible) {
      setSelectedText('');
      setCommand(null);
    }
  }, [props.request?.text, props.request?.sourceId, visible]);

  const segments = useMemo(
    () =>
      retainedRequest
        ? projectTextToSelectableSegments(retainedRequest.text, {
            mode: retainedRequest.mode,
            density: theme.density,
          })
        : [],
    [retainedRequest, theme.density],
  );

  const plainFullText = useMemo(() => selectableSegmentsToPlainText(segments), [segments]);

  const actionPlan = useMemo(
    () =>
      retainedRequest
        ? buildMobileSelectionActionPlan(
            {
              surface: retainedRequest.surface,
              canChat: retainedRequest.canChat,
              writable: retainedRequest.writable,
              allowManageV1: retainedRequest.allowManageV1,
              hasBotAndSession: retainedRequest.hasBotAndSession,
              canAskAi: retainedRequest.canAskAi,
              canFactCheck: retainedRequest.canFactCheck,
              canExtractNote: retainedRequest.canExtractNote,
              canAppendDaily: retainedRequest.canAppendDaily,
            },
            props.language,
          )
        : { dockActions: ['copy', 'share'] as MobileSelectionActionId[], nativeMenuActions: [] },
    [props.language, retainedRequest],
  );

  const notify = useCallback(
    (msg: string) => {
      if (props.onNotice) {
        props.onNotice(msg);
      } else {
        mobileToast.success(msg);
      }
    },
    [props.onNotice],
  );

  const issueCommand = useCallback((kind: 'clear' | 'select_all') => {
    commandSeqRef.current += 1;
    setCommand({ seq: commandSeqRef.current, kind });
    if (kind === 'clear') {
      setSelectedText('');
    }
  }, []);

  const handleSelectionChange = useCallback((event: SelectableSelectionEvent) => {
    setSelectedText(event.hasSelection ? sanitizeSelectedText(event.selectedText) : '');
  }, []);

  const executeSelectionAction = useCallback(
    async (action: MobileSelectionActionId, rawExcerpt: string) => {
      const excerpt = normalizeSelectedExcerpt(rawExcerpt);
      if (!excerpt || !retainedRequest) return;

      if (action === 'copy') {
        try {
          await Clipboard.setStringAsync(excerpt);
          if (Platform.OS === 'ios') {
            void Haptics.selectionAsync().catch(() => {});
          }
          notify(tMobile(props.language, 'mobile.bots.selectionCopied'));
          props.onClose();
        } catch {
          // Best-effort clipboard write.
        }
        return;
      }

      if (action === 'quote') {
        props.onClose();
        props.onQuoteSelection?.(excerpt, retainedRequest);
        return;
      }

      if (action === 'side_question') {
        props.onClose();
        props.onSideQuestionSelection?.(excerpt, retainedRequest);
        return;
      }

      if (action === 'ask_ai') {
        props.onClose();
        props.onAskAiSelection?.(excerpt, retainedRequest);
        return;
      }

      if (action === 'fact_check') {
        props.onClose();
        props.onFactCheckSelection?.(excerpt, retainedRequest);
        return;
      }

      if (action === 'extract_note') {
        props.onClose();
        props.onExtractNoteSelection?.(excerpt, retainedRequest);
        return;
      }

      if (action === 'append_daily') {
        props.onClose();
        props.onAppendDailySelection?.(excerpt, retainedRequest);
        return;
      }

      if (action === 'copy_markdown') {
        try {
          await Clipboard.setStringAsync(excerpt);
          notify(tMobile(props.language, 'mobile.projects.copiedMarkdownToast'));
          props.onClose();
        } catch {
          // Best-effort clipboard write.
        }
        return;
      }

      if (action === 'share') {
        if (sharingRef.current) return;
        sharingRef.current = true;
        try {
          await Share.share(
            retainedRequest.title ? { message: excerpt, title: retainedRequest.title } : { message: excerpt },
          );
        } catch {
          notify(tMobile(props.language, 'mobile.workspace.couldNotOpenShareSheet'));
        } finally {
          sharingRef.current = false;
        }
      }
    },
    [notify, props, retainedRequest],
  );

  const handleDockAction = useCallback(
    (action: MobileSelectionActionId) => {
      void executeSelectionAction(action, selectedText);
    },
    [executeSelectionAction, selectedText],
  );

  const handleNativeMenuAction = useCallback(
    (event: SelectableMenuActionEvent) => {
      const actionId = event.actionId as MobileSelectionActionId;
      void executeSelectionAction(actionId, event.selectedText);
    },
    [executeSelectionAction],
  );

  const handleCopyAll = useCallback(async () => {
    const clean = normalizeSelectedExcerpt(plainFullText);
    if (!clean) return;
    try {
      await Clipboard.setStringAsync(clean);
      if (Platform.OS === 'ios') {
        void Haptics.selectionAsync().catch(() => {});
      }
      notify(tMobile(props.language, 'mobile.bots.messageCopied'));
      props.onClose();
    } catch {
      // Best-effort clipboard write.
    }
  }, [notify, plainFullText, props]);

  const handleLinkPress = useCallback((url: string) => {
    void openMobileExternalLink(url, (target) => Linking.openURL(target));
  }, []);

  const trimmedSelected = selectedText.trim();
  const hasSelection = trimmedSelected.length > 0;
  const isAllSelected =
    hasSelection && plainFullText.trim().length > 0 && trimmedSelected.length >= plainFullText.trim().length;

  return (
    <AdaptiveSheetModal
      visible={visible}
      onClose={props.onClose}
      onDismiss={() => {
        clearRetainedRequest();
        props.onDismiss?.();
      }}
      showIosGrabber
      maxWidth={720}
    >
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <Pressable
          onPress={props.onClose}
          hitSlop={12}
          accessibilityRole="button"
          accessibilityLabel={tMobile(props.language, 'common.action.close')}
          testID="selectionSheet.close"
          style={styles.iconBtn}
        >
          <Reicon name="x" color={theme.colors.text} size={18} />
        </Pressable>
        <View style={styles.titleCol}>
          <Text maxFontSizeMultiplier={1.35} style={[styles.title, { color: theme.colors.text }]} numberOfLines={1}>
            {tMobile(props.language, 'mobile.bots.selectText')}
          </Text>
          {retainedRequest?.title ? (
            <Text
              maxFontSizeMultiplier={1.35}
              style={[styles.subtitle, { color: theme.colors.muted }]}
              numberOfLines={1}
            >
              {retainedRequest.title}
            </Text>
          ) : null}
        </View>
        <Pressable
          onPress={() => issueCommand(isAllSelected ? 'clear' : 'select_all')}
          hitSlop={8}
          accessibilityRole="button"
          testID="selectionSheet.toggleSelectAll"
          style={styles.headerActionBtn}
        >
          <Text maxFontSizeMultiplier={1.35} style={[styles.headerActionLabel, { color: theme.colors.accent }]}>
            {isAllSelected
              ? tMobile(props.language, 'mobile.bots.clearSelection')
              : tMobile(props.language, 'mobile.bots.selectAll')}
          </Text>
        </Pressable>
      </View>

      <View style={[styles.body, { backgroundColor: theme.colors.surface }]}>
        <NativeSelectableDocumentView
          segments={segments}
          menuActions={actionPlan.nativeMenuActions}
          command={command}
          bottomInset={32}
          onSelectionChange={handleSelectionChange}
          onMenuAction={handleNativeMenuAction}
          onLinkPress={handleLinkPress}
        />
      </View>

      <SelectionActionDock
        language={props.language}
        hasSelection={hasSelection}
        selectedCharCount={trimmedSelected.length}
        dockActions={actionPlan.dockActions}
        onAction={handleDockAction}
        onCopyAll={() => void handleCopyAll()}
        onClearSelection={() => issueCommand('clear')}
      />
    </AdaptiveSheetModal>
  );
});

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  iconBtn: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  titleCol: {
    flex: 1,
    minWidth: 0,
    alignItems: 'center',
  },
  title: {
    fontSize: 15.5,
    fontWeight: '600',
  },
  subtitle: {
    fontSize: 11.5,
    marginTop: 1,
  },
  headerActionBtn: {
    minWidth: 48,
    height: 34,
    alignItems: 'flex-end',
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  headerActionLabel: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  body: {
    flex: 1,
    minHeight: 160,
  },
});
