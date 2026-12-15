import React, { useCallback, useMemo, useState } from 'react';
import { Linking, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { router } from 'expo-router';
import {
  classifyInlineLink,
  COLLAPSED_CODE_LINES,
  type ClassifiedInlineLink,
  type InlineLinkKind,
  LONG_CODE_LINES,
} from '@tidehand/composer-kit';
import { parseA2uiText } from '@tidehand/remote-protocol';
import type { A2uiSurfaceActionInput } from '../features/attention/attentionStore';
import {
  resolveMobileInternalRouteHref,
  stripOuterInlineMarkdown,
  type InlineMarkdownSpan,
  type RichListItem,
} from '../features/bots/botChatStore';
import { tableToCsv } from '../features/bots/codeHighlight';
import {
  resolveBodyTextTypography,
  resolveInlineChipTextLayout,
  resolveInlineMarkdownTextLayout,
  resolveListItemTypography,
  resolveListMarkerTextLayout,
} from '../features/bots/inlineTextLayout';
import { parseKatexNative } from '../features/media/mobileKatexNative';
import { formatMobileExternalLinkLogTarget, openMobileExternalLink } from '../features/bots/mobileExternalLink';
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
import { InteractiveUiBlockCard } from './attention-card/InteractiveUiBlockCard';
import { Reicon, type ReiconName } from './Reicon';
import { HighlightedCodeText } from './rich-content/HighlightedCodeText';
import { MobileHtmlArtifactCard } from './rich-content/MobileHtmlArtifactCard';
import { MobileInlineChartBlock } from './rich-content/MobileInlineChartBlock';
import { MobileMarkdownImage, type MobileResolvedLocalImage } from './rich-content/MobileMarkdownImage';
import { MobileKatexMath } from './rich-content/MobileKatexMath';
import { MobileMathBlock } from './rich-content/MobileMathBlock';
import { MobileMermaidBlock } from './rich-content/MobileMermaidBlock';
import { MobileSvgArtifactCard } from './rich-content/MobileSvgArtifactCard';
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
  HighlightedCodeText,
  parseInlineSpansCached,
  parseRichBlocksCached,
  resetRichContentCacheStats,
  tokenizeCodeLineCached,
};

const InlineMarkdownText = React.memo(function InlineMarkdownText(props: {
  text: string;
  spans?: readonly InlineMarkdownSpan[];
  fontSize: number;
  lineHeight: number;
  color: string;
  fontWeight?: '400' | '500' | '600' | '700';
  tabularNums?: boolean;
  selectable?: boolean;
  blockKey?: string;
  copiedKey?: string | null;
  onCopyPath?: (key: string, path: string) => void;
  onOpenInternalRoute?: (internalRoute: string) => void;
}) {
  const { theme } = useMobileTheme();
  const spans = useMemo(() => props.spans ?? parseInlineSpansCached(props.text), [props.spans, props.text]);
  const textLayout = resolveInlineMarkdownTextLayout({
    platform: Platform.OS,
    fontSize: props.fontSize,
    lineHeight: props.lineHeight,
    fontWeight: props.fontWeight,
    tabularNums: props.tabularNums,
  });

  return (
    <Text
      selectable={props.selectable}
      textBreakStrategy={textLayout.textBreakStrategy}
      style={{
        color: props.color,
        ...textLayout.style,
      }}
    >
      {spans.map((span, idx) => {
        if (span.kind === 'bold_italic') {
          return (
            <Text key={idx} style={{ fontWeight: '700', fontStyle: 'italic' }}>
              {span.text}
            </Text>
          );
        }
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
        if (span.kind === 'image') {
          return <React.Fragment key={idx}>{span.alt || span.url}</React.Fragment>;
        }
        if (span.kind === 'strike') {
          return (
            <Text key={idx} style={{ textDecorationLine: 'line-through', color: theme.colors.muted }}>
              {span.text}
            </Text>
          );
        }
        if (span.kind === 'math') {
          const parsed = parseKatexNative(span.text, false);
          if (parsed.supported) {
            return (
              <MobileKatexMath
                key={idx}
                tree={parsed.tree}
                tex={span.text}
                displayMode={false}
                fontSize={props.fontSize}
                color={props.color}
              />
            );
          }
          // Invalid LaTeX or rare unsupported inline construct degrades cleanly to raw text.
          return <React.Fragment key={idx}>{span.text}</React.Fragment>;
        }
        if (span.kind === 'code') {
          return (
            <Text
              key={idx}
              style={{
                fontFamily: theme.typography.fontMono,
                fontSize: textLayout.inlineCodeFontSize,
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
              void openMobileExternalLink(
                classified.href,
                (url) => Linking.openURL(url),
                (err, safeUrl) => {
                  console.warn(
                    '[mobile-links] failed to open external link:',
                    formatMobileExternalLinkLogTarget(safeUrl),
                    err instanceof Error ? err.name : 'Error',
                  );
                },
              );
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
          const chipTextLayout = resolveInlineChipTextLayout(Platform.OS, textLayout.inlineCodeFontSize);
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
                    fontWeight: '500',
                    fontFamily: monoChip ? theme.typography.fontMono : undefined,
                    ...chipTextLayout,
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
  selectable: boolean;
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
        <View style={{ minWidth: '100%' }}>
          <HighlightedCodeText code={visibleCode} language={props.language} selectable={props.selectable} />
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
  selectable: boolean;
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
        <View style={[styles.tableInner, layout.totalWidth > 0 ? { width: layout.totalWidth } : undefined]}>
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
                <InlineMarkdownText
                  text={header}
                  fontSize={13}
                  lineHeight={18}
                  color={theme.colors.text}
                  fontWeight="600"
                  selectable={props.selectable}
                />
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
                    fontSize={13}
                    lineHeight={18}
                    color={theme.colors.textSecondary}
                    tabularNums
                    selectable={props.selectable}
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
  selectable?: boolean;
  remoteImagesEnabled?: boolean;
  onResolveLocalImage?: (path: string) => Promise<MobileResolvedLocalImage | null>;
  onSubmitA2ui?: (input: A2uiSurfaceActionInput) => Promise<void>;
  onRootLayout?: (y: number) => void;
  onHeadingLayout?: (blockIndex: number, y: number) => void;
  onOpenInternalRoute?: (internalRoute: string) => void;
}) {
  const { theme } = useMobileTheme();
  const selectable = props.selectable ?? true;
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
          return <MobileMathBlock key={bIdx} expression={block.expression} selectable={selectable} />;
        }

        if (block.kind === 'image') {
          return (
            <MobileMarkdownImage
              key={bIdx}
              alt={block.alt}
              url={block.url}
              linkHref={block.linkHref}
              language={props.language}
              remoteImagesEnabled={props.remoteImagesEnabled}
              onResolveLocalImage={props.onResolveLocalImage}
            />
          );
        }

        if (block.kind === 'mermaid') {
          const key = `mermaid-${bIdx}`;
          return (
            <MobileMermaidBlock
              key={bIdx}
              blockKey={key}
              code={block.code}
              language={props.language}
              isCopied={copiedKey === key}
              onCopy={handleCopyText}
              renderCodeFallback={(code) => (
                <CollapsibleCodeBlock
                  blockKey={key}
                  code={code}
                  language="mermaid"
                  uiLanguage={props.language}
                  selectable={selectable}
                  isCopied={copiedKey === key}
                  onCopy={handleCopyText}
                />
              )}
            />
          );
        }

        if (block.kind === 'chart') {
          const key = `chart-${bIdx}`;
          return (
            <MobileInlineChartBlock
              key={bIdx}
              blockKey={key}
              raw={block.code}
              language={props.language}
              isCopied={copiedKey === key}
              onCopy={handleCopyText}
              renderCodeFallback={(code) => (
                <CollapsibleCodeBlock
                  blockKey={key}
                  code={code}
                  language="json"
                  uiLanguage={props.language}
                  selectable={selectable}
                  isCopied={copiedKey === key}
                  onCopy={handleCopyText}
                />
              )}
            />
          );
        }

        if (block.kind === 'svg') {
          const key = `svg-${bIdx}`;
          return (
            <MobileSvgArtifactCard
              key={bIdx}
              blockKey={key}
              code={block.code}
              defaultView={block.defaultView}
              language={props.language}
              isCopied={copiedKey === key}
              onCopy={handleCopyText}
              renderCodeFallback={(code) => (
                <CollapsibleCodeBlock
                  blockKey={key}
                  code={code}
                  language="xml"
                  uiLanguage={props.language}
                  selectable={selectable}
                  isCopied={copiedKey === key}
                  onCopy={handleCopyText}
                />
              )}
            />
          );
        }

        if (block.kind === 'html') {
          const key = `html-${bIdx}`;
          return (
            <MobileHtmlArtifactCard
              key={bIdx}
              blockKey={key}
              code={block.code}
              defaultView={block.defaultView}
              language={props.language}
              isCopied={copiedKey === key}
              onCopy={handleCopyText}
              renderCodeFallback={(code) => (
                <CollapsibleCodeBlock
                  blockKey={key}
                  code={code}
                  language="html"
                  uiLanguage={props.language}
                  selectable={selectable}
                  isCopied={copiedKey === key}
                  onCopy={handleCopyText}
                />
              )}
            />
          );
        }

        if (block.kind === 'a2ui') {
          const key = `a2ui-${bIdx}`;
          const parsedMessages = parseA2uiText(block.code);
          if (parsedMessages.length > 0 && props.onSubmitA2ui) {
            return (
              <InteractiveUiBlockCard
                key={bIdx}
                block={{
                  id: `md-a2ui-${block.index}`,
                  kind: 'a2ui',
                  surfaceId: `md-surface-${block.index}`,
                  messages: parsedMessages,
                }}
                language={props.language}
                onSubmitA2ui={props.onSubmitA2ui}
              />
            );
          }
          return (
            <CollapsibleCodeBlock
              key={bIdx}
              blockKey={key}
              code={block.code}
              language="json"
              uiLanguage={props.language}
              selectable={selectable}
              isCopied={copiedKey === key}
              onCopy={handleCopyText}
            />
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
                  : block.level === 4
                    ? theme.typography.base + 1
                    : block.level === 5
                      ? theme.typography.base
                      : Math.max(12, theme.typography.base - 1);
          const weight = block.level >= 4 ? '600' : '700';
          const headingColor = block.level >= 5 ? theme.colors.textSecondary : theme.colors.text;
          const headingNode = (
            <InlineMarkdownText
              text={block.text}
              fontSize={size}
              lineHeight={size + 8}
              color={headingColor}
              fontWeight={weight}
              selectable={selectable}
              blockKey={`heading-${bIdx}`}
              copiedKey={copiedKey}
              onCopyPath={(k, p) => void handleCopyText(k, p)}
              onOpenInternalRoute={props.onOpenInternalRoute}
            />
          );
          return (
            <View
              key={bIdx}
              collapsable={!onHeadingLayout}
              onLayout={onHeadingLayout ? (e) => onHeadingLayout(bIdx, e.nativeEvent.layout.y) : undefined}
            >
              {headingNode}
            </View>
          );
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
              selectable={selectable}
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
              selectable={selectable}
              isCopied={isCopied}
              onCopy={(copyKey, csvText) => void handleCopyText(copyKey, csvText)}
            />
          );
        }

        if (block.kind === 'blockquote') {
          const quoteDepth = block.depth ?? 1;
          return (
            <View
              key={bIdx}
              style={[
                styles.quote,
                {
                  borderLeftColor: quoteDepth > 1 ? theme.colors.fieldBorder : theme.colors.border,
                  backgroundColor: theme.colors.quiet,
                  marginLeft: quoteDepth > 1 ? (quoteDepth - 1) * 10 : 0,
                },
              ]}
            >
              <InlineMarkdownText
                text={block.text}
                fontSize={theme.typography.base}
                lineHeight={22}
                color={theme.colors.textSecondary}
                selectable={selectable}
                blockKey={`quote-${bIdx}`}
                copiedKey={copiedKey}
                onCopyPath={(k, p) => void handleCopyText(k, p)}
                onOpenInternalRoute={props.onOpenInternalRoute}
              />
            </View>
          );
        }

        if (block.kind === 'list') {
          const listTypography = resolveListItemTypography(theme.typography.base);
          const markerLayout = resolveListMarkerTextLayout(Platform.OS, listTypography.lineHeight);
          const listItems: RichListItem[] =
            block.richItems && block.richItems.length > 0
              ? block.richItems
              : block.items.map((text, idx) => ({
                  text,
                  depth: 0,
                  ordered: block.ordered,
                  index: block.ordered ? idx + 1 : undefined,
                }));
          return (
            <View key={bIdx} style={styles.list}>
              {listItems.map((item, idx) => (
                <View key={idx} style={[styles.listRow, item.depth > 0 ? { paddingLeft: item.depth * 16 } : undefined]}>
                  {item.checked !== undefined ? (
                    <View
                      style={[
                        styles.taskBox,
                        {
                          borderColor: item.checked ? theme.colors.accent : theme.colors.fieldBorder,
                          backgroundColor: item.checked ? theme.colors.accent : 'transparent',
                        },
                      ]}
                    >
                      {item.checked ? (
                        <Reicon name="check" color={theme.colors.onAction} size={10} boxSize={12} />
                      ) : null}
                    </View>
                  ) : (
                    <Text
                      style={{
                        color: theme.colors.muted,
                        fontSize: theme.typography.base,
                        width: item.ordered ? 24 : 18,
                        fontVariant: ['tabular-nums'],
                        ...markerLayout,
                      }}
                    >
                      {item.ordered ? `${item.index ?? idx + 1}.` : item.depth % 2 === 1 ? '◦' : '•'}
                    </Text>
                  )}
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <InlineMarkdownText
                      text={item.text}
                      fontSize={listTypography.fontSize}
                      lineHeight={listTypography.lineHeight}
                      color={item.checked ? theme.colors.muted : theme.colors.text}
                      selectable={selectable}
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

        // Paragraph: split out inline image spans so images render as full visual frames.
        const bodyTypography = resolveBodyTextTypography(theme.typography.base);
        const paraSpans = parseInlineSpansCached(block.text);
        const hasInlineImage = paraSpans.some((s) => s.kind === 'image');
        if (hasInlineImage) {
          const chunks: Array<
            | { kind: 'text'; spans: InlineMarkdownSpan[] }
            | { kind: 'image'; alt: string; url: string; linkHref?: string }
          > = [];
          let buf: InlineMarkdownSpan[] = [];
          const flushBuf = () => {
            if (buf.length > 0 && buf.some((s) => s.kind !== 'text' || s.text.trim().length > 0)) {
              chunks.push({ kind: 'text', spans: buf });
            }
            buf = [];
          };
          for (const sp of paraSpans) {
            if (sp.kind === 'image') {
              flushBuf();
              chunks.push({ kind: 'image', alt: sp.alt, url: sp.url, linkHref: sp.linkHref });
            } else {
              buf.push(sp);
            }
          }
          flushBuf();
          return (
            <View key={bIdx} style={{ gap: 8 }}>
              {chunks.map((chunk, cIdx) =>
                chunk.kind === 'image' ? (
                  <MobileMarkdownImage
                    key={cIdx}
                    alt={chunk.alt}
                    url={chunk.url}
                    linkHref={chunk.linkHref}
                    language={props.language}
                    remoteImagesEnabled={props.remoteImagesEnabled}
                    onResolveLocalImage={props.onResolveLocalImage}
                  />
                ) : (
                  <InlineMarkdownText
                    key={cIdx}
                    text=""
                    spans={chunk.spans}
                    fontSize={bodyTypography.fontSize}
                    lineHeight={bodyTypography.lineHeight}
                    color={theme.colors.text}
                    selectable={selectable}
                    blockKey={`para-${bIdx}-${cIdx}`}
                    copiedKey={copiedKey}
                    onCopyPath={(k, p) => void handleCopyText(k, p)}
                    onOpenInternalRoute={props.onOpenInternalRoute}
                  />
                ),
              )}
            </View>
          );
        }

        return (
          <InlineMarkdownText
            key={bIdx}
            text={block.text}
            spans={paraSpans}
            fontSize={bodyTypography.fontSize}
            lineHeight={bodyTypography.lineHeight}
            color={theme.colors.text}
            selectable={selectable}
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
  taskBox: {
    width: 15,
    height: 15,
    borderRadius: 4,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 4,
    marginRight: 8,
  },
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
