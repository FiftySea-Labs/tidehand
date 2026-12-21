import React, { useCallback, useMemo, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { isNativeInlineSelectableTextAvailable } from 'tidehand-selectable-text';
import { COLLAPSED_CODE_LINES, LONG_CODE_LINES } from '@tidehand/composer-kit';
import { MAX_INLINE_NATIVE_RUN_CHARS } from '../../features/selection/selectableDocumentProjection';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';
import { InlineNativeSelectableRun } from '../selection/InlineSelectableTextBlock';
import { HighlightedCodeText } from './HighlightedCodeText';
import { StreamingTailDot } from './StreamingRevealPrimitives';

export const CollapsibleCodeBlock = React.memo(function CollapsibleCodeBlock(props: {
  blockKey: string;
  code: string;
  language: string;
  uiLanguage: MobileLanguage;
  selectable: boolean;
  isCopied: boolean;
  isStreamingTail?: boolean;
  onCopy: (key: string, text: string) => void;
}) {
  const { theme } = useMobileTheme();
  const lines = useMemo(() => props.code.split('\n'), [props.code]);
  const isLong = lines.length > LONG_CODE_LINES;
  const [expanded, setExpanded] = useState(false);
  const visibleCode = useMemo(
    () => (isLong && !expanded ? lines.slice(0, COLLAPSED_CODE_LINES).join('\n') : props.code),
    [expanded, isLong, lines, props.code],
  );
  const isMermaid = props.language.toLowerCase() === 'mermaid';
  const useIosNativeCode =
    Platform.OS === 'ios' &&
    props.selectable &&
    !props.isStreamingTail &&
    isNativeInlineSelectableTextAvailable() &&
    visibleCode.length > 0 &&
    visibleCode.length <= MAX_INLINE_NATIVE_RUN_CHARS;
  const nativeCodeSegments = useMemo(
    () => (useIosNativeCode ? [{ text: visibleCode, style: 'code_block' as const }] : []),
    [useIosNativeCode, visibleCode],
  );
  const handleCopy = useCallback(() => {
    props.onCopy(props.blockKey, props.code);
  }, [props.blockKey, props.code, props.onCopy]);

  return (
    <View style={[styles.codeBlock, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
      <View style={[styles.codeHeader, { borderBottomColor: theme.colors.border }]}>
        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
          <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
            {isMermaid ? 'mermaid · diagram' : props.language || 'code'}
            {isLong ? ` · ${lines.length}L` : ''}
          </Text>
          {props.isStreamingTail !== undefined ? <StreamingTailDot active={props.isStreamingTail} /> : null}
        </View>
        <Pressable onPress={handleCopy} style={styles.copyBtn} hitSlop={8}>
          <Reicon
            name={props.isCopied ? 'check' : 'copy'}
            color={props.isCopied ? theme.colors.successFg : theme.colors.muted}
            size={13}
            boxSize={16}
          />
          <Text
            style={{
              color: props.isCopied ? theme.colors.successFg : theme.colors.muted,
              fontSize: 11.5,
              fontWeight: '500',
            }}
          >
            {props.isCopied
              ? tMobile(props.uiLanguage, 'common.action.copied')
              : tMobile(props.uiLanguage, 'common.action.copy')}
          </Text>
        </Pressable>
      </View>
      {useIosNativeCode ? (
        <View style={{ paddingHorizontal: 14, paddingVertical: 12 }}>
          <InlineNativeSelectableRun
            segments={nativeCodeSegments}
            baseFontSize={theme.typography.code + 1.5}
            lineHeight={theme.typography.code + 5.5}
            selectable={props.selectable}
          />
        </View>
      ) : (
        <ScrollView
          horizontal
          nestedScrollEnabled
          directionalLockEnabled
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ flexGrow: 1, minWidth: '100%' }}
        >
          <View style={{ minWidth: '100%' }}>
            <HighlightedCodeText code={visibleCode} language={props.language} selectable={props.selectable} />
          </View>
        </ScrollView>
      )}
      {isLong ? (
        <Pressable
          onPress={() => setExpanded((v) => !v)}
          style={[
            styles.codeHeader,
            {
              borderBottomWidth: 0,
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: theme.colors.border,
              justifyContent: 'center',
            },
          ]}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
            {expanded
              ? tMobile(props.uiLanguage, 'common.longMsg.collapseCode')
              : tMobile(props.uiLanguage, 'common.longMsg.showMoreCode', {
                  lines: lines.length - COLLAPSED_CODE_LINES,
                })}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  codeBlock: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  codeHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  copyBtn: { flexDirection: 'row', alignItems: 'center', gap: 4 },
});
