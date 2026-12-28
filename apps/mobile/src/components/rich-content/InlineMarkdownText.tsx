import React, { useContext, useMemo } from 'react';
import { Linking, Platform, Pressable, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { router } from 'expo-router';
import { classifyInlineLink, splitMentionSegments } from '@tidehand/composer-kit';
import { isNativeAndroidSelectionMenuAvailable } from 'tidehand-selectable-text';
import {
  resolveMobileInternalRouteHref,
  stripOuterInlineMarkdown,
  type InlineMarkdownSpan,
} from '../../features/bots/botChatStore';
import {
  insertSoftBreakHintsForLongCode,
  resolveInlineChipMetrics,
  resolveInlineChipSurface,
  resolveInlineCodeBackground,
  resolveInlineLinkIconMetrics,
  resolveInlineMarkdownTextLayout,
} from '../../features/bots/inlineTextLayout';
import { formatMobileExternalLinkLogTarget, openMobileExternalLink } from '../../features/bots/mobileExternalLink';
import { parseInlineSpansCached } from '../../features/bots/richContentCache';
import { parseKatexNative } from '../../features/media/mobileKatexNative';
import { parseProjectWikiLinkUrl } from '../../features/projects/projectMarkdownHelpers';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { InlineLinkFavicon } from '../InlineLinkFavicon';
import { InlineMentionPill } from '../MobileMentionText';
import { Reicon, type ReiconName } from '../Reicon';
import { MobileInlineSelectionContext } from '../../features/selection/selectionContext';
import { AndroidSelectionMenuText } from '../selection/InlineSelectableTextBlock';
import { WebBrandIcon } from '../WebBrandIcon';
import { renderTextWithPdfCitations } from './InlinePdfCitationChips';
import { MobileKatexMath } from './MobileKatexMath';
import { isMonoLinkKind, mobileInlineLinkIcon, mobileInlineLinkIconColor } from './mobileInlineLinkMeta';
import { richMessageContentStyles as styles } from './richMessageContentStyles';
import { StreamingTailDot, StreamingTailText } from './StreamingRevealPrimitives';

export interface InlineMarkdownTextProps {
  text: string;
  spans?: readonly InlineMarkdownSpan[];
  fontSize: number;
  lineHeight: number;
  color: string;
  /** Optional higher-contrast ink for nested `**bold**` spans inside softened body prose. */
  strongColor?: string;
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
  /** Optional max width clamp for inline chips inside narrow containers such as table cells. */
  chipMaxWidth?: number;
  blockKey?: string;
  copiedKey?: string | null;
  onCopyPath?: (key: string, path: string) => void;
  onOpenLocalPath?: (path: string) => Promise<boolean> | boolean;
  onOpenInternalRoute?: (internalRoute: string) => void;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenWikiLink?: (target: string) => void;
  onToggleTaskCheckbox?: (taskIndex: number) => void;
}

/**
 * Renders rich inline Markdown spans (nested emphasis, inline code, links/favicons,
 * file/GitHub/flow chips, structured `@` mention pills, inline KaTeX math, PDF citations,
 * and streaming word fade + trailing indicator) with platform-calibrated vertical alignment.
 */
export const InlineMarkdownText = React.memo(function InlineMarkdownText(props: InlineMarkdownTextProps) {
  const { theme } = useMobileTheme();
  const inlineSelectionCtx = useContext(MobileInlineSelectionContext);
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

  // Detect whether this `<Text>` contains any sibling non-chip text run. When a `<Text>`
  // holds only inline chip attachment(s) (e.g. a table cell containing only `[file.ts](file.ts)`),
  // iOS Fabric has no font run to shift via `RCTApplyBaselineOffset`, so `translateY` stays 0.
  const isStandaloneChipsOnly = useMemo(() => {
    if (spans.length === 0) return false;
    return spans.every((span) => {
      if (span.kind === 'mention') return true;
      if (span.kind === 'link') {
        const cleanLabel = stripOuterInlineMarkdown(span.label);
        if (parseProjectWikiLinkUrl(span.url)) return false;
        const classified = classifyInlineLink(span.url, cleanLabel);
        return Boolean(classified && classified.style === 'chip');
      }
      if (span.kind === 'text') return span.text.trim().length === 0;
      return false;
    });
  }, [spans]);

  const chipMetrics = resolveInlineChipMetrics({
    platform: Platform.OS,
    fontSize: props.fontSize,
    lineHeight: props.lineHeight,
    inlineCodeFontSize: textLayout.inlineCodeFontSize,
    standalone: isStandaloneChipsOnly,
  });
  const linkIconMetrics = resolveInlineLinkIconMetrics({
    platform: Platform.OS,
    fontSize: props.fontSize,
    lineHeight: props.lineHeight,
  });
  const chipSurface = resolveInlineChipSurface(theme);
  const inlineCodeBg = resolveInlineCodeBackground(theme);
  const effectiveChipMaxWidth = props.chipMaxWidth ?? 320;

  const renderPlainTextSegment = (text: string, keyPrefix: string, isTailSpan: boolean): React.ReactNode => {
    if (props.tailWordFade && isTailSpan) {
      return (
        <StreamingTailText
          key={keyPrefix}
          text={text}
          enabled
          initialSettled={props.initialTailSettled}
          color={props.color}
          style={{ color: props.color, ...textLayout.style }}
        />
      );
    }
    if (text.includes('@[')) {
      const mentionSegments = splitMentionSegments(text);
      if (mentionSegments.some((seg) => seg.kind === 'mention')) {
        return (
          <React.Fragment key={keyPrefix}>
            {mentionSegments.map((seg, mIdx) => {
              if (seg.kind === 'mention') {
                return (
                  <InlineMentionPill
                    key={`${keyPrefix}-m-${mIdx}`}
                    mentionKind={seg.mentionKind}
                    id={seg.id}
                    label={seg.label}
                    text={seg.text}
                    outerFontSize={props.fontSize}
                    outerLineHeight={props.lineHeight}
                    maxWidth={effectiveChipMaxWidth}
                  />
                );
              }
              return renderPlainTextSegment(seg.text, `${keyPrefix}-mt-${mIdx}`, false);
            })}
          </React.Fragment>
        );
      }
    }
    if (props.onOpenPdfCitation && text.includes('[')) {
      const cited = renderTextWithPdfCitations({
        text,
        keyPrefix,
        outerFontSize: props.fontSize,
        outerLineHeight: props.lineHeight,
        inlineCodeFontSize: textLayout.inlineCodeFontSize,
        theme,
        chipWrapStyle: styles.inlineChipWrap,
        chipStyle: styles.inlineChipPill,
        chipMaxWidth: props.chipMaxWidth,
        onOpenPdfCitation: props.onOpenPdfCitation,
      });
      if (cited) return <React.Fragment key={keyPrefix}>{cited}</React.Fragment>;
    }
    return <React.Fragment key={keyPrefix}>{text}</React.Fragment>;
  };

  const strongInk = props.strongColor ?? theme.colors.text;

  const renderSpanNodes = (
    list: readonly InlineMarkdownSpan[],
    keyPrefix: string,
    isRoot: boolean,
    inStrong = false,
  ): React.ReactNode =>
    list.map((span, idx) => {
      const spanKey = `${keyPrefix}${idx}`;
      if (span.kind === 'bold_italic') {
        return (
          <Text key={spanKey} style={{ fontWeight: '700', fontStyle: 'italic', color: strongInk }}>
            {span.children ? renderSpanNodes(span.children, `${spanKey}-`, false, true) : span.text}
          </Text>
        );
      }
      if (span.kind === 'bold') {
        return (
          <Text key={spanKey} style={{ fontWeight: '700', color: strongInk }}>
            {span.children ? renderSpanNodes(span.children, `${spanKey}-`, false, true) : span.text}
          </Text>
        );
      }
      if (span.kind === 'italic') {
        return (
          <Text key={spanKey} style={{ fontStyle: 'italic' }}>
            {span.children ? renderSpanNodes(span.children, `${spanKey}-`, false, inStrong) : span.text}
          </Text>
        );
      }
      if (span.kind === 'image') {
        return <React.Fragment key={spanKey}>{span.alt || span.url}</React.Fragment>;
      }
      if (span.kind === 'strike') {
        return (
          <Text key={spanKey} style={{ textDecorationLine: 'line-through', color: theme.colors.muted }}>
            {span.children ? renderSpanNodes(span.children, `${spanKey}-`, false, inStrong) : span.text}
          </Text>
        );
      }
      if (span.kind === 'math') {
        const parsed = parseKatexNative(span.text, false);
        if (parsed.supported) {
          return (
            <MobileKatexMath
              key={spanKey}
              tree={parsed.tree}
              tex={span.text}
              displayMode={false}
              fontSize={props.fontSize}
              lineHeight={props.lineHeight}
              color={props.color}
            />
          );
        }
        // Invalid LaTeX or rare unsupported inline construct degrades cleanly to raw text.
        return <React.Fragment key={spanKey}>{span.text}</React.Fragment>;
      }
      if (span.kind === 'mention') {
        return (
          <InlineMentionPill
            key={spanKey}
            mentionKind={span.mentionKind}
            id={span.id}
            label={span.label}
            text={span.text}
            outerFontSize={props.fontSize}
            outerLineHeight={props.lineHeight}
            standalone={isStandaloneChipsOnly}
            maxWidth={effectiveChipMaxWidth}
          />
        );
      }
      if (span.kind === 'code') {
        // Only insert display-only ZWSP break hints when OS Copy cannot leak them:
        // non-selectable renders, or Android views mounted inside an active
        // MobileInlineSelectionContext where native ActionMode copy sanitization runs.
        // iOS TextKit already breaks naturally at '/' and '-' without ZWSP injection.
        const allowSoftBreakHints =
          !props.selectable ||
          (Platform.OS === 'android' &&
            isNativeAndroidSelectionMenuAvailable() &&
            Boolean(inlineSelectionCtx && inlineSelectionCtx.menuActions.length > 0));
        const displayCode = allowSoftBreakHints ? insertSoftBreakHintsForLongCode(span.text) : span.text;
        const codeColor = inStrong ? strongInk : theme.colors.codeText;
        const codeBaseStyle = {
          fontFamily: theme.typography.fontMono,
          fontSize: textLayout.inlineCodeFontSize,
          fontWeight: '400' as const,
          color: codeColor,
        };
        // On iOS/Android Fabric, a `<Text style={{ backgroundColor }}>` that wraps at an internal
        // ASCII space paints trailing whitespace all the way to the right margin. Rendering space
        // delimiters without `backgroundColor` eliminates blank gray stripes while keeping copy clean.
        if (displayCode.includes(' ')) {
          const parts = displayCode.split(/( +)/);
          const lastNonEmptyIdx = parts.reduce((acc, p, i) => (p.length > 0 ? i : acc), -1);
          const firstNonEmptyIdx = parts.findIndex((p) => p.length > 0);
          return (
            <Text key={spanKey} style={codeBaseStyle}>
              {parts.map((part, pIdx) => {
                if (!part) return null;
                if (/^ +$/.test(part)) {
                  return <React.Fragment key={`${spanKey}-sp-${pIdx}`}>{part}</React.Fragment>;
                }
                const prefix = pIdx === firstNonEmptyIdx ? '\u202F\u2060' : '';
                const suffix = pIdx === lastNonEmptyIdx ? '\u2060\u202F' : '';
                return (
                  <Text key={`${spanKey}-tok-${pIdx}`} style={{ ...codeBaseStyle, backgroundColor: inlineCodeBg }}>
                    {`${prefix}${part}${suffix}`}
                  </Text>
                );
              })}
            </Text>
          );
        }
        return (
          <Text
            key={spanKey}
            style={{
              ...codeBaseStyle,
              backgroundColor: inlineCodeBg,
            }}
          >
            {`\u202F\u2060${displayCode}\u2060\u202F`}
          </Text>
        );
      }
      if (span.kind === 'link') {
        const cleanLabel = stripOuterInlineMarkdown(span.label);
        const wikiTarget = parseProjectWikiLinkUrl(span.url);
        if (wikiTarget) {
          return (
            <Text
              key={spanKey}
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
          return <React.Fragment key={spanKey}>{cleanLabel}</React.Fragment>;
        }

        const linkCopyKey = `${props.blockKey ?? 'inline'}-link-${spanKey}`;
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
            const targetPath = classified.copyPath;
            const fallbackCopy = () => {
              if (props.onCopyPath) {
                props.onCopyPath(linkCopyKey, targetPath);
              } else {
                void Clipboard.setStringAsync(targetPath).catch(() => {});
                if (Platform.OS === 'ios') {
                  void Haptics.selectionAsync().catch(() => {});
                }
              }
            };
            if (props.onOpenLocalPath) {
              void Promise.resolve(props.onOpenLocalPath(targetPath))
                .then((opened) => {
                  if (!opened) fallbackCopy();
                })
                .catch(() => {
                  fallbackCopy();
                });
              return;
            }
            fallbackCopy();
          }
        };

        if (classified.style === 'prose') {
          const fallbackIcon =
            useBrandGlyph && classified.webBrand ? (
              <WebBrandIcon
                brand={classified.webBrand}
                color={iconColor}
                size={linkIconMetrics.iconSize}
                boxSize={linkIconMetrics.boxSize}
              />
            ) : (
              <Reicon
                name={iconName}
                color={iconColor}
                size={linkIconMetrics.iconSize}
                boxSize={linkIconMetrics.boxSize}
              />
            );
          return (
            <Text key={spanKey} onPress={handleLinkPress}>
              <View
                collapsable={false}
                pointerEvents="none"
                style={[
                  styles.inlineLinkIconWrap,
                  {
                    width: linkIconMetrics.width,
                    height: linkIconMetrics.boxSize,
                    transform: [{ translateY: linkIconMetrics.translateY }],
                  },
                ]}
              >
                <InlineLinkFavicon
                  classified={classified}
                  disabled={isPathCopied || Boolean(props.deferFavicons)}
                  size={linkIconMetrics.iconSize}
                  boxSize={linkIconMetrics.boxSize}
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
        const chipFallbackIcon =
          useBrandGlyph && classified.webBrand ? (
            <WebBrandIcon brand={classified.webBrand} color={iconColor} size={11.5} boxSize={13} />
          ) : (
            <Reicon name={iconName} color={iconColor} size={11.5} boxSize={13} />
          );
        return (
          <Text key={spanKey}>
            <Pressable
              collapsable={false}
              accessibilityRole="link"
              onPress={handleLinkPress}
              style={[
                styles.inlineChipWrap,
                {
                  transform: [{ translateY: chipMetrics.translateY }],
                },
              ]}
            >
              <View
                style={[
                  styles.inlineChipPill,
                  {
                    backgroundColor: chipSurface.backgroundColor,
                    borderColor: isPathCopied ? theme.colors.success : chipSurface.borderColor,
                    maxWidth: effectiveChipMaxWidth,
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
                    fontWeight: monoChip ? '400' : '500',
                    fontFamily: monoChip ? theme.typography.fontMono : undefined,
                    ...chipMetrics.textLayout,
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
            </Pressable>
          </Text>
        );
      }
      return renderPlainTextSegment(span.text, spanKey, isRoot && idx === lastTextSpanIdx);
    });

  return (
    <AndroidSelectionMenuText
      selectable={props.selectable}
      textBreakStrategy={textLayout.textBreakStrategy}
      style={{
        color: props.color,
        ...textLayout.style,
      }}
    >
      {renderSpanNodes(spans, '', true)}
      {props.showTailDot !== undefined ? (
        <StreamingTailDot active={props.showTailDot} inline fontSize={props.fontSize} lineHeight={props.lineHeight} />
      ) : null}
    </AndroidSelectionMenuText>
  );
});
