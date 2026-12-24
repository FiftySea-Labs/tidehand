import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Linking, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { router } from 'expo-router';
import { classifyInlineLink, repairStreamingMarkdown } from '@tidehand/composer-kit';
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
import { reconcileRichBlocks, type RichContentBlock } from '../features/bots/richMarkdownBlocks';
import { resolveMobileInlineWordFadeEnabled } from '../features/bots/useStreamingReveal';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { InteractiveUiBlockCard } from './attention-card/InteractiveUiBlockCard';
import { parseProjectWikiLinkUrl } from '../features/projects/projectMarkdownHelpers';
import { richMessageContentStyles as styles } from './rich-content/richMessageContentStyles';
import { Reicon, type ReiconName } from './Reicon';
import { InlineLinkFavicon } from './InlineLinkFavicon';
import { HighlightedCodeText } from './rich-content/HighlightedCodeText';
import { CollapsibleCodeBlock } from './rich-content/MobileCollapsibleCodeBlock';
import { MobileHtmlArtifactCard } from './rich-content/MobileHtmlArtifactCard';
import { renderTextWithPdfCitations } from './rich-content/InlinePdfCitationChips';
import { MobileInlineChartBlock } from './rich-content/MobileInlineChartBlock';
import { MobileMarkdownImage, type MobileResolvedLocalImage } from './rich-content/MobileMarkdownImage';
import { MobileKatexMath } from './rich-content/MobileKatexMath';
import { MobileMathBlock } from './rich-content/MobileMathBlock';
import { MobileMermaidBlock } from './rich-content/MobileMermaidBlock';
import { MobileSvgArtifactCard } from './rich-content/MobileSvgArtifactCard';
import { isNativeInlineSelectableTextAvailable } from 'tidehand-selectable-text';
import { groupInlineSelectableMarkdownBlocks } from '../features/selection/selectableDocumentProjection';
import { AndroidSelectionMenuText, InlineNativeSelectableRun } from './selection/InlineSelectableTextBlock';
import {
  StreamingBlockFade,
  StreamingTailDot,
  StreamingTailText,
  StreamRevealProvider,
} from './rich-content/StreamingRevealPrimitives';
import { WebBrandIcon } from './WebBrandIcon';
import { isMonoLinkKind, mobileInlineLinkIcon, mobileInlineLinkIconColor } from './rich-content/mobileInlineLinkMeta';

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
  tailWordFade?: boolean;
  initialTailSettled?: boolean;
  showTailDot?: boolean;
  /** Defers remote favicon fetches while a streaming tail block is still actively mutating. */
  deferFavicons?: boolean;
  /** Disables global LRU writes for actively mutating streaming tail text so settled spans stay cached. */
  cacheInlineSpans?: boolean;
  blockKey?: string;
  copiedKey?: string | null;
  onCopyPath?: (key: string, path: string) => void;
  onOpenInternalRoute?: (internalRoute: string) => void;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenWikiLink?: (target: string) => void;
  onToggleTaskCheckbox?: (taskIndex: number) => void;
}) {
  const { theme } = useMobileTheme();
  const cacheInlineSpans = props.cacheInlineSpans !== false;
  const spans = useMemo(
    () => props.spans ?? parseInlineSpansCached(props.text, { cache: cacheInlineSpans }),
    [cacheInlineSpans, props.spans, props.text],
  );
  const textLayout = resolveInlineMarkdownTextLayout({
    platform: Platform.OS,
    fontSize: props.fontSize,
    lineHeight: props.lineHeight,
    fontWeight: props.fontWeight,
    tabularNums: props.tabularNums,
  });
  const lastTextSpanIdx = useMemo(() => {
    if (!props.tailWordFade) return -1;
    for (let i = spans.length - 1; i >= 0; i -= 1) {
      if (spans[i]?.kind === 'text') return i;
    }
    return -1;
  }, [props.tailWordFade, spans]);

  return (
    <AndroidSelectionMenuText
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
          const wikiTarget = parseProjectWikiLinkUrl(span.url);
          if (wikiTarget) {
            return (
              <Text
                key={idx}
                onPress={props.onOpenWikiLink ? () => props.onOpenWikiLink?.(wikiTarget) : undefined}
                style={{
                  ...textLayout.style,
                  color: theme.colors.accent,
                  textDecorationLine: props.onOpenWikiLink ? 'underline' : 'none',
                  textDecorationColor: theme.colors.accent,
                  fontWeight: '500',
                }}
              >
                {cleanLabel}
              </Text>
            );
          }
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
            const fallbackIcon =
              useBrandGlyph && classified.webBrand ? (
                <WebBrandIcon brand={classified.webBrand} color={iconColor} size={12} boxSize={13} />
              ) : (
                <Reicon name={iconName} color={iconColor} size={12} boxSize={13} />
              );
            return (
              <Text key={idx} onPress={handleLinkPress}>
                <View pointerEvents="none" style={styles.inlineLinkIconWrap}>
                  <InlineLinkFavicon
                    classified={classified}
                    disabled={isPathCopied || Boolean(props.deferFavicons)}
                    size={12}
                    boxSize={13}
                    darkBackingColor={theme.scheme === 'dark' ? theme.colors.faviconDarkBacking : undefined}
                    fallback={fallbackIcon}
                  />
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
          const chipFallbackIcon =
            useBrandGlyph && classified.webBrand ? (
              <WebBrandIcon brand={classified.webBrand} color={iconColor} size={11.5} boxSize={13} />
            ) : (
              <Reicon name={iconName} color={iconColor} size={11.5} boxSize={13} />
            );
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
                <InlineLinkFavicon
                  classified={classified}
                  disabled={isPathCopied || Boolean(props.deferFavicons)}
                  size={11.5}
                  boxSize={13}
                  darkBackingColor={theme.scheme === 'dark' ? theme.colors.faviconDarkBacking : undefined}
                  fallback={chipFallbackIcon}
                />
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
        if (props.tailWordFade && idx === lastTextSpanIdx) {
          return (
            <StreamingTailText
              key={idx}
              text={span.text}
              enabled
              initialSettled={props.initialTailSettled}
              color={props.color}
              style={{ color: props.color, ...textLayout.style }}
            />
          );
        }
        if (props.onOpenPdfCitation && span.text.includes('[')) {
          const cited = renderTextWithPdfCitations({
            text: span.text,
            keyPrefix: String(idx),
            inlineCodeFontSize: textLayout.inlineCodeFontSize,
            theme,
            chipStyle: styles.inlineChipPill,
            onOpenPdfCitation: props.onOpenPdfCitation,
          });
          if (cited) return <React.Fragment key={idx}>{cited}</React.Fragment>;
        }
        return <React.Fragment key={idx}>{span.text}</React.Fragment>;
      })}
      {props.showTailDot !== undefined ? <StreamingTailDot active={props.showTailDot} inline /> : null}
    </AndroidSelectionMenuText>
  );
});

const MarkdownTableBlock = React.memo(function MarkdownTableBlock(props: {
  blockKey: string;
  headers: readonly string[];
  rows: readonly (readonly string[])[];
  language: MobileLanguage;
  selectable: boolean;
  isCopied: boolean;
  isStreamingTail?: boolean;
  cacheInlineSpans?: boolean;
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
        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
          <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
            {tMobile(props.language, 'mobile.bots.tableRows', { count: props.rows.length })}
          </Text>
          {props.isStreamingTail !== undefined ? <StreamingTailDot active={props.isStreamingTail} /> : null}
        </View>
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
                  deferFavicons={props.isStreamingTail}
                  cacheInlineSpans={props.cacheInlineSpans}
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
                    deferFavicons={props.isStreamingTail}
                    cacheInlineSpans={props.cacheInlineSpans}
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

interface RichBlockItemProps {
  block: RichContentBlock;
  bIdx: number;
  language: MobileLanguage;
  selectable: boolean;
  isCopied: boolean;
  copiedLinkKey: string | null;
  remoteImagesEnabled?: boolean;
  streaming: boolean;
  isTailBlock: boolean;
  tailWordFade: boolean;
  initialTailSettled: boolean;
  animateEnter: boolean;
  onCopyText: (key: string, content: string) => void;
  onResolveLocalImage?: (path: string) => Promise<MobileResolvedLocalImage | null>;
  onSubmitA2ui?: (input: A2uiSurfaceActionInput) => Promise<void>;
  onHeadingLayout?: (blockIndex: number, y: number) => void;
  onOpenInternalRoute?: (internalRoute: string) => void;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenWikiLink?: (target: string) => void;
  taskBaseIndex?: number;
  onToggleTaskCheckbox?: (taskIndex: number) => void;
}

const RichBlockItem = React.memo(function RichBlockItem(props: RichBlockItemProps) {
  const { theme } = useMobileTheme();
  const {
    block,
    bIdx,
    selectable,
    isCopied,
    copiedLinkKey,
    onCopyText,
    onHeadingLayout,
    streaming,
    isTailBlock,
    tailWordFade,
    initialTailSettled,
    animateEnter,
  } = props;
  const showDot = isTailBlock ? streaming : undefined;
  const cacheInlineSpans = !(streaming && isTailBlock);

  const renderInner = (): React.ReactNode => {
    if (block.kind === 'hr') {
      return <View style={[styles.hr, { backgroundColor: theme.colors.border }]} />;
    }

    if (block.kind === 'math') {
      return <MobileMathBlock expression={block.expression} selectable={selectable} />;
    }

    if (block.kind === 'image') {
      return (
        <MobileMarkdownImage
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
          blockKey={key}
          code={block.code}
          language={props.language}
          isCopied={isCopied}
          onCopy={onCopyText}
          renderCodeFallback={(code) => (
            <CollapsibleCodeBlock
              blockKey={key}
              code={code}
              language="mermaid"
              uiLanguage={props.language}
              selectable={selectable}
              isCopied={isCopied}
              isStreamingTail={showDot}
              onCopy={onCopyText}
            />
          )}
        />
      );
    }

    if (block.kind === 'chart') {
      const key = `chart-${bIdx}`;
      return (
        <MobileInlineChartBlock
          blockKey={key}
          raw={block.code}
          language={props.language}
          isCopied={isCopied}
          onCopy={onCopyText}
          renderCodeFallback={(code) => (
            <CollapsibleCodeBlock
              blockKey={key}
              code={code}
              language="json"
              uiLanguage={props.language}
              selectable={selectable}
              isCopied={isCopied}
              isStreamingTail={showDot}
              onCopy={onCopyText}
            />
          )}
        />
      );
    }

    if (block.kind === 'svg') {
      const key = `svg-${bIdx}`;
      return (
        <MobileSvgArtifactCard
          blockKey={key}
          code={block.code}
          defaultView={block.defaultView}
          language={props.language}
          isCopied={isCopied}
          onCopy={onCopyText}
          renderCodeFallback={(code) => (
            <CollapsibleCodeBlock
              blockKey={key}
              code={code}
              language="xml"
              uiLanguage={props.language}
              selectable={selectable}
              isCopied={isCopied}
              isStreamingTail={showDot}
              onCopy={onCopyText}
            />
          )}
        />
      );
    }

    if (block.kind === 'html') {
      const key = `html-${bIdx}`;
      return (
        <MobileHtmlArtifactCard
          blockKey={key}
          code={block.code}
          defaultView={block.defaultView}
          language={props.language}
          isCopied={isCopied}
          onCopy={onCopyText}
          renderCodeFallback={(code) => (
            <CollapsibleCodeBlock
              blockKey={key}
              code={code}
              language="html"
              uiLanguage={props.language}
              selectable={selectable}
              isCopied={isCopied}
              isStreamingTail={showDot}
              onCopy={onCopyText}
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
          blockKey={key}
          code={block.code}
          language="json"
          uiLanguage={props.language}
          selectable={selectable}
          isCopied={isCopied}
          isStreamingTail={showDot}
          onCopy={onCopyText}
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
      return (
        <View
          collapsable={!onHeadingLayout}
          style={bIdx > 0 ? styles.headingBlockWithTopSpace : undefined}
          onLayout={onHeadingLayout ? (e) => onHeadingLayout(bIdx, e.nativeEvent.layout.y) : undefined}
        >
          <InlineMarkdownText
            text={block.text}
            fontSize={size}
            lineHeight={size + 8}
            color={headingColor}
            fontWeight={weight}
            selectable={selectable}
            tailWordFade={tailWordFade}
            initialTailSettled={initialTailSettled}
            showTailDot={showDot}
            deferFavicons={showDot}
            cacheInlineSpans={cacheInlineSpans}
            blockKey={`heading-${bIdx}`}
            copiedKey={copiedLinkKey}
            onCopyPath={onCopyText}
            onOpenInternalRoute={props.onOpenInternalRoute}
            onOpenPdfCitation={props.onOpenPdfCitation}
            onOpenWikiLink={props.onOpenWikiLink}
          />
        </View>
      );
    }

    if (block.kind === 'code') {
      const key = `code-${bIdx}`;
      return (
        <CollapsibleCodeBlock
          blockKey={key}
          code={block.code}
          language={block.language}
          uiLanguage={props.language}
          selectable={selectable}
          isCopied={isCopied}
          isStreamingTail={showDot}
          onCopy={onCopyText}
        />
      );
    }

    if (block.kind === 'table') {
      const key = `table-${bIdx}`;
      return (
        <MarkdownTableBlock
          blockKey={key}
          headers={block.headers}
          rows={block.rows}
          language={props.language}
          selectable={selectable}
          isCopied={isCopied}
          isStreamingTail={showDot}
          cacheInlineSpans={cacheInlineSpans}
          onCopy={onCopyText}
        />
      );
    }

    if (block.kind === 'blockquote') {
      const quoteDepth = block.depth ?? 1;
      return (
        <View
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
            tailWordFade={tailWordFade}
            initialTailSettled={initialTailSettled}
            showTailDot={showDot}
            deferFavicons={showDot}
            cacheInlineSpans={cacheInlineSpans}
            blockKey={`quote-${bIdx}`}
            copiedKey={copiedLinkKey}
            onCopyPath={onCopyText}
            onOpenInternalRoute={props.onOpenInternalRoute}
            onOpenPdfCitation={props.onOpenPdfCitation}
            onOpenWikiLink={props.onOpenWikiLink}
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
      let localTaskOffset = 0;
      return (
        <View style={styles.list}>
          {listItems.map((item, idx) => {
            const isLastItem = idx === listItems.length - 1;
            const currentTaskIndex = item.checked !== undefined ? (props.taskBaseIndex ?? 0) + localTaskOffset++ : -1;
            const taskBoxStyle = [
              styles.taskBox,
              {
                borderColor: item.checked ? theme.colors.accent : theme.colors.fieldBorder,
                backgroundColor: item.checked ? theme.colors.accent : 'transparent',
              },
            ];
            const checkIcon = item.checked ? (
              <Reicon name="check" color={theme.colors.onAction} size={10} boxSize={12} />
            ) : null;
            return (
              <View key={idx} style={[styles.listRow, item.depth > 0 ? { paddingLeft: item.depth * 16 } : undefined]}>
                {item.checked !== undefined ? (
                  props.onToggleTaskCheckbox ? (
                    <Pressable
                      hitSlop={8}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: item.checked }}
                      onPress={() => props.onToggleTaskCheckbox?.(currentTaskIndex)}
                      style={taskBoxStyle}
                    >
                      {checkIcon}
                    </Pressable>
                  ) : (
                    <View style={taskBoxStyle}>{checkIcon}</View>
                  )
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
                    tailWordFade={Boolean(tailWordFade && isLastItem)}
                    initialTailSettled={initialTailSettled}
                    showTailDot={isLastItem ? showDot : undefined}
                    deferFavicons={isLastItem ? showDot : undefined}
                    cacheInlineSpans={cacheInlineSpans || !isLastItem}
                    blockKey={`list-${bIdx}-${idx}`}
                    copiedKey={copiedLinkKey}
                    onCopyPath={onCopyText}
                    onOpenInternalRoute={props.onOpenInternalRoute}
                    onOpenPdfCitation={props.onOpenPdfCitation}
                    onOpenWikiLink={props.onOpenWikiLink}
                  />
                </View>
              </View>
            );
          })}
        </View>
      );
    }

    const bodyTypography = resolveBodyTextTypography(theme.typography.base);
    const paraSpans = parseInlineSpansCached(block.text, { cache: cacheInlineSpans });
    const hasInlineImage = paraSpans.some((s) => s.kind === 'image');
    if (hasInlineImage) {
      const chunks: Array<
        { kind: 'text'; spans: InlineMarkdownSpan[] } | { kind: 'image'; alt: string; url: string; linkHref?: string }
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
        <View style={{ gap: 8 }}>
          {chunks.map((chunk, cIdx) => {
            const isLastChunk = cIdx === chunks.length - 1;
            return chunk.kind === 'image' ? (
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
                tailWordFade={Boolean(tailWordFade && isLastChunk)}
                initialTailSettled={initialTailSettled}
                showTailDot={isLastChunk ? showDot : undefined}
                deferFavicons={isLastChunk ? showDot : undefined}
                cacheInlineSpans={cacheInlineSpans}
                blockKey={`para-${bIdx}-${cIdx}`}
                copiedKey={copiedLinkKey}
                onCopyPath={onCopyText}
                onOpenInternalRoute={props.onOpenInternalRoute}
                onOpenPdfCitation={props.onOpenPdfCitation}
                onOpenWikiLink={props.onOpenWikiLink}
              />
            );
          })}
        </View>
      );
    }

    return (
      <InlineMarkdownText
        text={block.text}
        spans={paraSpans}
        fontSize={bodyTypography.fontSize}
        lineHeight={bodyTypography.lineHeight}
        color={theme.colors.text}
        selectable={selectable}
        tailWordFade={tailWordFade}
        initialTailSettled={initialTailSettled}
        showTailDot={showDot}
        deferFavicons={showDot}
        cacheInlineSpans={cacheInlineSpans}
        blockKey={`para-${bIdx}`}
        copiedKey={copiedLinkKey}
        onCopyPath={onCopyText}
        onOpenInternalRoute={props.onOpenInternalRoute}
        onOpenPdfCitation={props.onOpenPdfCitation}
        onOpenWikiLink={props.onOpenWikiLink}
      />
    );
  };

  const isCardBlock =
    block.kind === 'code' ||
    block.kind === 'table' ||
    block.kind === 'mermaid' ||
    block.kind === 'chart' ||
    block.kind === 'svg' ||
    block.kind === 'html' ||
    block.kind === 'a2ui';

  return (
    <StreamingBlockFade animate={animateEnter} translateY={isCardBlock ? 3 : 0}>
      {renderInner()}
    </StreamingBlockFade>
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
  streaming?: boolean;
  concurrentStreams?: number;
  selectable?: boolean;
  remoteImagesEnabled?: boolean;
  onResolveLocalImage?: (path: string) => Promise<MobileResolvedLocalImage | null>;
  onSubmitA2ui?: (input: A2uiSurfaceActionInput) => Promise<void>;
  onRootLayout?: (y: number) => void;
  onHeadingLayout?: (blockIndex: number, y: number) => void;
  onOpenInternalRoute?: (internalRoute: string) => void;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenWikiLink?: (target: string) => void;
  onToggleTaskCheckbox?: (taskIndex: number) => void;
}) {
  const { theme } = useMobileTheme();
  const selectable = props.selectable ?? true;
  const isStreaming = Boolean(props.streaming);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const prevBlocksRef = useRef<RichContentBlock[] | undefined>(undefined);
  const effectiveMarkdown = useMemo(
    () => (isStreaming ? repairStreamingMarkdown(props.text) : props.text),
    [isStreaming, props.text],
  );
  const blocks = useMemo(() => {
    const parsed = parseRichBlocksCached(effectiveMarkdown, { cache: !isStreaming });
    const reconciled = reconcileRichBlocks(prevBlocksRef.current, parsed);
    prevBlocksRef.current = reconciled;
    return reconciled;
  }, [effectiveMarkdown, isStreaming]);

  // Historical messages mount with all initial blocks already settled (zero enter animation).
  const initialBlockCountRef = useRef<number | null>(null);
  if (initialBlockCountRef.current === null) {
    initialBlockCountRef.current = isStreaming && props.text.length <= 240 ? 0 : blocks.length;
  }

  const inlineWordFade =
    isStreaming &&
    resolveMobileInlineWordFadeEnabled({
      platformOS: Platform.OS,
      reduceMotion: theme.reduceMotion,
      concurrentStreams: props.concurrentStreams,
      textLength: props.text.length,
    });

  const { onRootLayout, onHeadingLayout } = props;

  const handleRootLayout = useCallback(
    (e: { nativeEvent: { layout: { y: number } } }) => {
      onRootLayout?.(e.nativeEvent.layout.y);
    },
    [onRootLayout],
  );

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    },
    [],
  );

  const handleCopyText = useCallback((key: string, content: string) => {
    void Clipboard.setStringAsync(content).catch(() => {});
    if (Platform.OS === 'ios') {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    }
    setCopiedKey(key);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedKey((cur) => (cur === key ? null : cur));
    }, 1_500);
  }, []);

  const taskBaseByBlock = useMemo(() => {
    const offsets: number[] = [];
    let running = 0;
    for (const b of blocks) {
      offsets.push(running);
      if (b.kind === 'list' && b.richItems) {
        for (const item of b.richItems) {
          if (item.checked !== undefined) running += 1;
        }
      }
    }
    return offsets;
  }, [blocks]);

  const bodyTypography = resolveBodyTextTypography(theme.typography.base);
  const useIosNativeInlineRuns =
    Platform.OS === 'ios' && !isStreaming && selectable && isNativeInlineSelectableTextAvailable();
  const groupedBlocks = useMemo(
    () =>
      groupInlineSelectableMarkdownBlocks(blocks, {
        enabled: useIosNativeInlineRuns,
        hasPdfCitations: Boolean(props.onOpenPdfCitation),
        trackHeadings: Boolean(onHeadingLayout),
      }),
    [blocks, onHeadingLayout, props.onOpenPdfCitation, useIosNativeInlineRuns],
  );

  return (
    <StreamRevealProvider>
      <View style={styles.root} onLayout={onRootLayout ? handleRootLayout : undefined}>
        {groupedBlocks.map((group) => {
          if (group.kind === 'inline_native_run') {
            return (
              <InlineNativeSelectableRun
                key={`native-run-${group.startBlockIndex}`}
                segments={group.segments}
                baseFontSize={bodyTypography.fontSize}
                lineHeight={bodyTypography.lineHeight}
                selectable={selectable}
                style={
                  group.startBlockIndex > 0 && group.blocks[0]?.kind === 'heading'
                    ? styles.headingBlockWithTopSpace
                    : undefined
                }
              />
            );
          }
          const { block, blockIndex: bIdx } = group;
          const isTailBlock = bIdx === blocks.length - 1;
          const initialCount = initialBlockCountRef.current ?? 0;
          const animateEnter = isStreaming && bIdx >= initialCount;
          const blockKey = `${block.kind}-${bIdx}`;
          const linkPrefix =
            block.kind === 'heading'
              ? `heading-${bIdx}-`
              : block.kind === 'blockquote'
                ? `quote-${bIdx}-`
                : block.kind === 'list'
                  ? `list-${bIdx}-`
                  : block.kind === 'paragraph'
                    ? `para-${bIdx}-`
                    : '';
          const blockCopiedLinkKey = copiedKey && linkPrefix && copiedKey.startsWith(linkPrefix) ? copiedKey : null;
          return (
            <RichBlockItem
              key={bIdx}
              block={block}
              bIdx={bIdx}
              language={props.language}
              selectable={selectable}
              isCopied={copiedKey === blockKey}
              copiedLinkKey={blockCopiedLinkKey}
              remoteImagesEnabled={props.remoteImagesEnabled}
              streaming={isStreaming}
              isTailBlock={isTailBlock}
              tailWordFade={Boolean(inlineWordFade && isTailBlock)}
              initialTailSettled={bIdx < initialCount}
              animateEnter={animateEnter}
              onCopyText={handleCopyText}
              onResolveLocalImage={props.onResolveLocalImage}
              onSubmitA2ui={props.onSubmitA2ui}
              onHeadingLayout={onHeadingLayout}
              onOpenInternalRoute={props.onOpenInternalRoute}
              onOpenPdfCitation={props.onOpenPdfCitation}
              onOpenWikiLink={props.onOpenWikiLink}
              taskBaseIndex={taskBaseByBlock[bIdx] ?? 0}
              onToggleTaskCheckbox={props.onToggleTaskCheckbox}
            />
          );
        })}
      </View>
    </StreamRevealProvider>
  );
});
