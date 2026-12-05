import React, { useCallback, useMemo, useState } from 'react';
import { Linking, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { router } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import {
  classifyInlineLink,
  COLLAPSED_CODE_LINES,
  type ClassifiedInlineLink,
  type InlineLinkKind,
  LONG_CODE_LINES,
} from '@tidehand/composer-kit';
import { resolveMobileInternalRouteHref, stripOuterInlineMarkdown } from '../features/bots/botChatStore';
import { formatMathExpression, tableToCsv, type CodeTokenKind } from '../features/bots/codeHighlight';
import { computeMarkdownTableLayout } from '../features/bots/tableLayout';
import {
  getRichContentCacheStats,
  parseInlineSpansCached,
  parseRichBlocksCached,
  resetRichContentCacheStats,
  tokenizeCodeLineCached,
} from '../features/bots/richContentCache';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import type { MobileTheme } from '../theme/tokens';
import { Reicon, type ReiconName } from './Reicon';
import {
  fileVisualMobileColor,
  fileVisualToMobileIcon,
  githubSubkindToMobileIcon,
  WebBrandIcon,
  webBrandMobileColor,
} from './WebBrandIcon';

function mobileInlineLinkIcon(classified: ClassifiedInlineLink): ReiconName {
  if (classified.githubSubkind) {
    return githubSubkindToMobileIcon(classified.githubSubkind, classified.fileVisualKind);
  }
  if (classified.fileVisualKind) {
    return fileVisualToMobileIcon(classified.fileVisualKind);
  }
  switch (classified.kind) {
    case 'github_pr':
      return 'gitPullRequest';
    case 'github_issue':
      return 'circleDot';
    case 'code_file':
      return 'fileCode';
    case 'doc_file':
      return 'fileText';
    case 'pdf_file':
      return 'filePdf';
    case 'folder':
      return 'folder';
    case 'flow_entity':
      return 'flows';
    case 'mail':
      return 'mail';
    default:
      return 'globe';
  }
}

function mobileInlineLinkIconColor(classified: ClassifiedInlineLink, theme: MobileTheme): string {
  if (classified.kind === 'github_pr') return theme.colors.success;
  if (classified.kind === 'github_issue') return theme.colors.info;
  if (classified.kind === 'flow_entity') return theme.colors.accent;
  if (classified.fileVisualKind) return fileVisualMobileColor(classified.fileVisualKind, theme);
  if (classified.kind === 'pdf_file') return theme.colors.danger;
  if (classified.webBrand) return webBrandMobileColor(classified.webBrand, theme);
  return theme.colors.muted;
}

function isMonoLinkKind(kind: InlineLinkKind): boolean {
  return kind === 'code_file' || kind === 'doc_file' || kind === 'pdf_file' || kind === 'folder';
}

const COLLAPSED_CODE_LINE_THRESHOLD = LONG_CODE_LINES;
const COLLAPSED_CODE_PREVIEW_LINES = COLLAPSED_CODE_LINES;

export {
  getRichContentCacheStats,
  parseInlineSpansCached,
  parseRichBlocksCached,
  resetRichContentCacheStats,
  tokenizeCodeLineCached,
};

function resolveCodeTokenColor(kind: CodeTokenKind, scheme: 'light' | 'dark', fallback: string): string {
  if (kind === 'plain') return fallback;
  if (scheme === 'dark') {
    switch (kind) {
      case 'keyword':
        return '#FF8E7B';
      case 'string':
        return '#8CD4A5';
      case 'comment':
        return '#8B8986';
      case 'number':
        return '#E8BE74';
      case 'type':
        return '#8EB9F5';
    }
  }
  switch (kind) {
    case 'keyword':
      return '#B93E28';
    case 'string':
      return '#1F6B46';
    case 'comment':
      return '#7A7874';
    case 'number':
      return '#8F5512';
    case 'type':
      return '#2556A6';
  }
}

export const HighlightedCodeText = React.memo(function HighlightedCodeText(props: {
  code: string;
  language?: string;
  fontSize?: number;
}) {
  const { theme } = useMobileTheme();
  const size = props.fontSize ?? theme.typography.code - 0.5;
  const tokenizedLines = useMemo(
    () => props.code.split('\n').map((line) => tokenizeCodeLineCached(line, props.language)),
    [props.code, props.language],
  );

  return (
    <Text
      selectable
      style={{
        color: theme.colors.codeText,
        fontSize: size,
        lineHeight: size + 6,
        fontFamily: theme.typography.fontMono,
        paddingHorizontal: 14,
        paddingVertical: 12,
      }}
    >
      {tokenizedLines.map((tokens, lIdx) => (
        <React.Fragment key={lIdx}>
          {tokens.map((tok, tIdx) => (
            <Text
              key={tIdx}
              style={{
                color: resolveCodeTokenColor(tok.kind, theme.scheme, theme.colors.codeText),
                fontStyle: tok.kind === 'comment' ? 'italic' : 'normal',
              }}
            >
              {tok.text}
            </Text>
          ))}
          {lIdx < tokenizedLines.length - 1 ? '\n' : ''}
        </React.Fragment>
      ))}
    </Text>
  );
});

const InlineMarkdownText = React.memo(function InlineMarkdownText(props: {
  text: string;
  fontSize: number;
  lineHeight: number;
  color: string;
  fontWeight?: '400' | '500' | '600' | '700';
  blockKey?: string;
  copiedKey?: string | null;
  onCopyPath?: (key: string, path: string) => void;
  onOpenInternalRoute?: (internalRoute: string) => void;
}) {
  const { theme } = useMobileTheme();
  const spans = useMemo(() => parseInlineSpansCached(props.text), [props.text]);

  return (
    <Text
      style={{
        color: props.color,
        fontSize: props.fontSize,
        lineHeight: props.lineHeight,
        fontWeight: props.fontWeight,
      }}
    >
      {spans.map((span, idx) => {
        if (span.kind === 'bold') {
          return (
            <Text key={idx} style={{ fontWeight: '700' }}>
              {span.text}
            </Text>
          );
        }
        if (span.kind === 'italic') {
          return (
            <Text key={idx} style={{ fontStyle: 'italic' }}>
              {span.text}
            </Text>
          );
        }
        if (span.kind === 'strike') {
          return (
            <Text key={idx} style={{ textDecorationLine: 'line-through', color: theme.colors.muted }}>
              {span.text}
            </Text>
          );
        }
        if (span.kind === 'math') {
          return (
            <Text
              key={idx}
              style={{
                fontFamily: theme.typography.fontMono,
                fontSize: Math.max(12.5, props.fontSize - 0.5),
                color: theme.colors.text,
              }}
            >
              {formatMathExpression(span.text)}
            </Text>
          );
        }
        if (span.kind === 'code') {
          return (
            <Text
              key={idx}
              style={{
                fontFamily: theme.typography.fontMono,
                fontSize: Math.max(12, props.fontSize - 1.5),
                backgroundColor: theme.colors.quiet,
                color: theme.colors.codeText,
              }}
            >
              {` ${span.text} `}
            </Text>
          );
        }
        if (span.kind === 'link') {
          const cleanLabel = stripOuterInlineMarkdown(span.label);
          const classified = classifyInlineLink(span.url, cleanLabel);
          if (!classified) {
            return <React.Fragment key={idx}>{cleanLabel}</React.Fragment>;
          }

          const linkCopyKey = `${props.blockKey ?? 'inline'}-link-${idx}`;
          const isPathCopied = classified.action === 'copy_path' && props.copiedKey === linkCopyKey;
          const iconName: ReiconName = isPathCopied ? 'check' : mobileInlineLinkIcon(classified);
          const iconColor = isPathCopied ? theme.colors.successFg : mobileInlineLinkIconColor(classified, theme);
          const useBrandGlyph =
            !isPathCopied && Boolean(classified.webBrand) && !classified.githubSubkind && !classified.fileVisualKind;
          const handleLinkPress = () => {
            if (classified.action === 'external' && classified.href) {
              if (classified.href.startsWith('mailto:')) {
                void Linking.openURL(classified.href).catch(() => {});
              } else {
                void WebBrowser.openBrowserAsync(classified.href).catch(() => {});
              }
              return;
            }
            if (classified.action === 'internal_route' && classified.internalRoute) {
              if (props.onOpenInternalRoute) {
                props.onOpenInternalRoute(classified.internalRoute);
                return;
              }
              const targetHref = resolveMobileInternalRouteHref(classified.internalRoute);
              if (targetHref) {
                router.push(targetHref as never);
              }
              return;
            }
            if (classified.action === 'copy_path' && classified.copyPath) {
              if (props.onCopyPath) {
                props.onCopyPath(linkCopyKey, classified.copyPath);
              } else {
                void Clipboard.setStringAsync(classified.copyPath).catch(() => {});
                if (Platform.OS === 'ios') {
                  void Haptics.selectionAsync().catch(() => {});
                }
              }
            }
          };

          if (classified.style === 'prose') {
            return (
              <Text key={idx} onPress={handleLinkPress}>
                <View pointerEvents="none" style={styles.inlineLinkIconWrap}>
                  {useBrandGlyph && classified.webBrand ? (
                    <WebBrandIcon brand={classified.webBrand} color={iconColor} size={12} boxSize={13} />
                  ) : (
                    <Reicon name={iconName} color={iconColor} size={12} boxSize={13} />
                  )}
                </View>
                {'\u2060'}
                <Text
                  style={{
                    color: theme.colors.text,
                    textDecorationLine: 'underline',
                    textDecorationColor: theme.colors.fieldBorder,
                  }}
                >
                  {classified.displayText}
                </Text>
              </Text>
            );
          }

          const monoChip = isMonoLinkKind(classified.kind);
          return (
            <Text key={idx} onPress={handleLinkPress}>
              <View
                pointerEvents="none"
                style={[
                  styles.inlineChipPill,
                  {
                    backgroundColor: theme.colors.surfaceL2,
                    borderColor: isPathCopied ? theme.colors.success : theme.colors.border,
                  },
                ]}
              >
                {useBrandGlyph && classified.webBrand ? (
                  <WebBrandIcon brand={classified.webBrand} color={iconColor} size={11.5} boxSize={13} />
                ) : (
                  <Reicon name={iconName} color={iconColor} size={11.5} boxSize={13} />
                )}
                <Text
                  numberOfLines={1}
                  style={{
                    flexShrink: 1,
                    color: theme.colors.text,
                    fontSize: Math.max(12, props.fontSize - 1.5),
                    fontWeight: '500',
                    fontFamily: monoChip ? theme.typography.fontMono : undefined,
                    lineHeight: 16,
                  }}
                >
                  {classified.displayText}
                  {classified.suffix ? (
                    <Text
                      style={{
                        color: theme.colors.muted,
                        fontFamily: theme.typography.fontMono,
                        fontWeight: '400',
                        fontVariant: ['tabular-nums'],
                      }}
                    >
                      {classified.suffix.startsWith('#') ? ` ${classified.suffix}` : classified.suffix}
                    </Text>
                  ) : null}
                </Text>
              </View>
            </Text>
          );
        }
        return <React.Fragment key={idx}>{span.text}</React.Fragment>;
      })}
    </Text>
  );
});

const CollapsibleCodeBlock = React.memo(function CollapsibleCodeBlock(props: {
  blockKey: string;
  code: string;
  language: string;
  uiLanguage: MobileLanguage;
  isCopied: boolean;
  onCopy: (key: string, text: string) => void;
}) {
  const { theme } = useMobileTheme();
  const lines = useMemo(() => props.code.split('\n'), [props.code]);
  const isLong = lines.length > COLLAPSED_CODE_LINE_THRESHOLD;
  const [expanded, setExpanded] = useState(false);
  const visibleCode = useMemo(
    () => (isLong && !expanded ? lines.slice(0, COLLAPSED_CODE_PREVIEW_LINES).join('\n') : props.code),
    [expanded, isLong, lines, props.code],
  );
  const isMermaid = props.language.toLowerCase() === 'mermaid';
  const handleCopy = useCallback(() => {
    props.onCopy(props.blockKey, props.code);
  }, [props.blockKey, props.code, props.onCopy]);

  return (
    <View style={[styles.codeBlock, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
      <View style={[styles.codeHeader, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
          {isMermaid ? 'mermaid · diagram' : props.language || 'code'}
          {isLong ? ` · ${lines.length}L` : ''}
        </Text>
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
      <ScrollView
        horizontal
        nestedScrollEnabled
        directionalLockEnabled
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ flexGrow: 1, minWidth: '100%' }}
      >
        <View onStartShouldSetResponder={() => true} style={{ minWidth: '100%' }}>
          <HighlightedCodeText code={visibleCode} language={props.language} />
        </View>
      </ScrollView>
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
                  lines: lines.length - COLLAPSED_CODE_PREVIEW_LINES,
                })}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
});

const MarkdownTableBlock = React.memo(function MarkdownTableBlock(props: {
  blockKey: string;
  headers: readonly string[];
  rows: readonly (readonly string[])[];
  language: MobileLanguage;
  isCopied: boolean;
  onCopy: (key: string, text: string) => void;
}) {
  const { theme } = useMobileTheme();
  const [containerWidth, setContainerWidth] = useState(0);
  const layout = useMemo(
    () => computeMarkdownTableLayout(props.headers, props.rows, containerWidth),
    [props.headers, props.rows, containerWidth],
  );

  return (
    <View
      onLayout={(e) => {
        const w = Math.floor(e.nativeEvent.layout.width);
        if (w > 0 && w !== containerWidth) setContainerWidth(w);
      }}
      style={[styles.tableWrap, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}
    >
      <View style={[styles.codeHeader, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
          {tMobile(props.language, 'mobile.bots.tableRows', { count: props.rows.length })}
        </Text>
        <Pressable
          onPress={() =>
            props.onCopy(
              props.blockKey,
              tableToCsv(
                [...props.headers],
                props.rows.map((r) => [...r]),
              ),
            )
          }
          style={styles.copyBtn}
          hitSlop={8}
        >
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
              ? tMobile(props.language, 'mobile.bots.csvCopied')
              : tMobile(props.language, 'mobile.bots.copyCsv')}
          </Text>
        </Pressable>
      </View>
      <ScrollView
        horizontal
        nestedScrollEnabled
        directionalLockEnabled
        scrollEnabled={layout.overflows}
        bounces={layout.overflows}
        showsHorizontalScrollIndicator={layout.overflows}
        contentContainerStyle={styles.tableScrollContent}
      >
        <View
          onStartShouldSetResponder={() => layout.overflows}
          style={[styles.tableInner, layout.totalWidth > 0 ? { width: layout.totalWidth } : undefined]}
        >
          <View
            style={[styles.tableRow, { backgroundColor: theme.colors.quiet, borderBottomColor: theme.colors.border }]}
          >
            {props.headers.map((header, hIdx) => (
              <View
                key={hIdx}
                style={[
                  styles.tableCell,
                  layout.columnWidths[hIdx] ? { width: layout.columnWidths[hIdx] } : { flex: 1 },
                ]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>{header}</Text>
              </View>
            ))}
          </View>
          {props.rows.map((row, rIdx) => (
            <View
              key={rIdx}
              style={[
                styles.tableRow,
                {
                  borderBottomColor: theme.colors.border,
                  borderBottomWidth: rIdx === props.rows.length - 1 ? 0 : StyleSheet.hairlineWidth,
                },
              ]}
            >
              {props.headers.map((_, cIdx) => (
                <View
                  key={cIdx}
                  style={[
                    styles.tableCell,
                    layout.columnWidths[cIdx] ? { width: layout.columnWidths[cIdx] } : { flex: 1 },
                  ]}
                >
                  <InlineMarkdownText
                    text={row[cIdx] ?? ''}
                    fontSize={12.5}
                    lineHeight={18}
                    color={theme.colors.textSecondary}
                  />
                </View>
              ))}
            </View>
          ))}
        </View>
      </ScrollView>
    </View>
  );
});

/**
 * Editorial rich Markdown renderer for mobile assistant turns (M09 / P1-3):
 * renders headings, paragraphs with inline styles/math/strike/links, lists,
 * blockquotes, horizontal rules, block math, syntax-highlighted code blocks,
 * and horizontally scrollable tables with one-tap CSV copy.
 */
export const RichMessageContent = React.memo(function RichMessageContent(props: {
  text: string;
  language: MobileLanguage;
  onRootLayout?: (y: number) => void;
  onHeadingLayout?: (blockIndex: number, y: number) => void;
  onOpenInternalRoute?: (internalRoute: string) => void;
}) {
  const { theme } = useMobileTheme();
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const blocks = useMemo(() => parseRichBlocksCached(props.text), [props.text]);
  const { onRootLayout, onHeadingLayout } = props;

  const handleRootLayout = useCallback(
    (e: { nativeEvent: { layout: { y: number } } }) => {
      onRootLayout?.(e.nativeEvent.layout.y);
    },
    [onRootLayout],
  );

  const handleCopyText = useCallback(async (key: string, content: string) => {
    await Clipboard.setStringAsync(content).catch(() => {});
    if (Platform.OS === 'ios') {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    }
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1_500);
  }, []);

  return (
    <View style={styles.root} onLayout={onRootLayout ? handleRootLayout : undefined}>
      {blocks.map((block, bIdx) => {
        if (block.kind === 'hr') {
          return <View key={bIdx} style={[styles.hr, { backgroundColor: theme.colors.border }]} />;
        }

        if (block.kind === 'math') {
          return (
            <ScrollView
              key={bIdx}
              horizontal
              showsHorizontalScrollIndicator={false}
              style={[styles.mathBlock, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
              contentContainerStyle={{
                paddingHorizontal: 14,
                paddingVertical: 12,
                justifyContent: 'center',
                minWidth: '100%',
              }}
            >
              <Text
                selectable
                style={{
                  color: theme.colors.text,
                  fontFamily: theme.typography.fontMono,
                  fontSize: theme.typography.base + 0.5,
                  lineHeight: 22,
                  textAlign: 'center',
                }}
              >
                {formatMathExpression(block.expression)}
              </Text>
            </ScrollView>
          );
        }

        if (block.kind === 'heading') {
          const size =
            block.level === 1
              ? theme.typography.heading + 3
              : block.level === 2
                ? theme.typography.heading + 1
                : block.level === 3
                  ? theme.typography.base + 2
                  : theme.typography.base + 1;
          const weight = block.level === 4 ? '600' : '700';
          const headingNode = (
            <InlineMarkdownText
              text={block.text}
              fontSize={size}
              lineHeight={size + 8}
              color={theme.colors.text}
              fontWeight={weight}
              blockKey={`heading-${bIdx}`}
              copiedKey={copiedKey}
              onCopyPath={(k, p) => void handleCopyText(k, p)}
              onOpenInternalRoute={props.onOpenInternalRoute}
            />
          );
          if (onHeadingLayout) {
            return (
              <View key={bIdx} collapsable={false} onLayout={(e) => onHeadingLayout(bIdx, e.nativeEvent.layout.y)}>
                {headingNode}
              </View>
            );
          }
          return <React.Fragment key={bIdx}>{headingNode}</React.Fragment>;
        }

        if (block.kind === 'code') {
          const key = `code-${bIdx}`;
          const isCopied = copiedKey === key;
          return (
            <CollapsibleCodeBlock
              key={bIdx}
              blockKey={key}
              code={block.code}
              language={block.language}
              uiLanguage={props.language}
              isCopied={isCopied}
              onCopy={handleCopyText}
            />
          );
        }

        if (block.kind === 'table') {
          const key = `table-${bIdx}`;
          const isCopied = copiedKey === key;
          return (
            <MarkdownTableBlock
              key={bIdx}
              blockKey={key}
              headers={block.headers}
              rows={block.rows}
              language={props.language}
              isCopied={isCopied}
              onCopy={(copyKey, csvText) => void handleCopyText(copyKey, csvText)}
            />
          );
        }

        if (block.kind === 'blockquote') {
          return (
            <View
              key={bIdx}
              style={[styles.quote, { borderLeftColor: theme.colors.border, backgroundColor: theme.colors.quiet }]}
            >
              <InlineMarkdownText
                text={block.text}
                fontSize={theme.typography.base}
                lineHeight={22}
                color={theme.colors.textSecondary}
                blockKey={`quote-${bIdx}`}
                copiedKey={copiedKey}
                onCopyPath={(k, p) => void handleCopyText(k, p)}
                onOpenInternalRoute={props.onOpenInternalRoute}
              />
            </View>
          );
        }

        if (block.kind === 'list') {
          return (
            <View key={bIdx} style={styles.list}>
              {block.items.map((item, idx) => (
                <View key={idx} style={styles.listRow}>
                  <Text style={{ color: theme.colors.muted, fontSize: theme.typography.base, width: 20 }}>
                    {block.ordered ? `${idx + 1}.` : '•'}
                  </Text>
                  <View style={{ flex: 1 }}>
                    <InlineMarkdownText
                      text={item}
                      fontSize={theme.typography.base + 0.5}
                      lineHeight={23}
                      color={theme.colors.text}
                      blockKey={`list-${bIdx}-${idx}`}
                      copiedKey={copiedKey}
                      onCopyPath={(k, p) => void handleCopyText(k, p)}
                      onOpenInternalRoute={props.onOpenInternalRoute}
                    />
                  </View>
                </View>
              ))}
            </View>
          );
        }

        return (
          <InlineMarkdownText
            key={bIdx}
            text={block.text}
            fontSize={theme.typography.base + 1}
            lineHeight={24}
            color={theme.colors.text}
            blockKey={`para-${bIdx}`}
            copiedKey={copiedKey}
            onCopyPath={(k, p) => void handleCopyText(k, p)}
            onOpenInternalRoute={props.onOpenInternalRoute}
          />
        );
      })}
    </View>
  );
});

const styles = StyleSheet.create({
  root: { gap: 10 },
  hr: { height: StyleSheet.hairlineWidth, width: '100%', marginVertical: 4 },
  mathBlock: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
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
  tableWrap: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  tableScrollContent: { flexGrow: 1, minWidth: '100%' },
  tableInner: { minWidth: '100%' },
  tableRow: { flexDirection: 'row', width: '100%', borderBottomWidth: StyleSheet.hairlineWidth },
  tableCell: { paddingHorizontal: 12, paddingVertical: 9, flexShrink: 0 },
  quote: {
    borderLeftWidth: 3,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  list: { gap: 6 },
  listRow: { flexDirection: 'row', alignItems: 'flex-start' },
  inlineLinkIconWrap: {
    width: 16,
    height: 13,
    paddingRight: 3,
    alignItems: 'center',
    justifyContent: 'center',
    transform: [{ translateY: 1.5 }],
  },
  inlineChipPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    marginHorizontal: 2,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 320,
    overflow: 'hidden',
    transform: [{ translateY: 2.5 }],
  },
});
