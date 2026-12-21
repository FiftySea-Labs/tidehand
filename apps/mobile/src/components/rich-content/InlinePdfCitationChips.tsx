import React from 'react';
import { Platform, Pressable, Text, type ViewStyle } from 'react-native';
import { parsePdfPageCitations } from '@tidehand/composer-kit';
import { resolveInlineChipTextLayout } from '../../features/bots/inlineTextLayout';
import type { MobileTheme } from '../../theme/tokens';
import { Reicon } from '../Reicon';

/**
 * Renders inline text containing `[p.N]` or `[file.pdf p.N]` PDF citations as
 * clickable calm L1 micro-chips while preserving surrounding prose untouched.
 */
export function renderTextWithPdfCitations(params: {
  text: string;
  keyPrefix: string;
  inlineCodeFontSize: number;
  theme: MobileTheme;
  chipStyle: ViewStyle;
  onOpenPdfCitation: (cite: { fileName?: string; page: number; endPage?: number }) => void;
}): React.ReactNode | null {
  const { text, keyPrefix, inlineCodeFontSize, theme, chipStyle, onOpenPdfCitation } = params;
  if (!text.includes('[')) return null;
  const cites = parsePdfPageCitations(text);
  if (cites.length === 0) return null;

  const chipTextLayout = resolveInlineChipTextLayout(Platform.OS, inlineCodeFontSize);
  const pieces: React.ReactNode[] = [];
  let cursor = 0;

  cites.forEach((cite, cIdx) => {
    if (cite.start > cursor) {
      pieces.push(<React.Fragment key={`${keyPrefix}-t-${cIdx}`}>{text.slice(cursor, cite.start)}</React.Fragment>);
    }
    let lastFiredAt = 0;
    const handlePress = () => {
      const now = Date.now();
      if (now - lastFiredAt < 250) return;
      lastFiredAt = now;
      onOpenPdfCitation({
        ...(cite.fileName ? { fileName: cite.fileName } : {}),
        page: cite.page,
        ...(cite.endPage !== undefined ? { endPage: cite.endPage } : {}),
      });
    };
    pieces.push(
      <Text key={`${keyPrefix}-c-${cIdx}`} onPress={handlePress}>
        <Pressable
          onPress={handlePress}
          accessibilityRole="button"
          accessibilityLabel={cite.label}
          style={[
            chipStyle,
            {
              backgroundColor: theme.colors.surfaceL2,
              borderColor: theme.colors.border,
              transform: [{ translateY: Platform.OS === 'ios' ? 4 : 2.5 }],
            },
          ]}
        >
          <Reicon name="fileText" color={theme.colors.muted} size={11.5} boxSize={13} />
          <Text
            numberOfLines={1}
            style={{
              flexShrink: 1,
              color: theme.colors.text,
              fontWeight: '500',
              fontVariant: ['tabular-nums'],
              ...chipTextLayout,
            }}
          >
            {cite.label}
          </Text>
        </Pressable>
      </Text>,
    );
    cursor = cite.end;
  });

  if (cursor < text.length) {
    pieces.push(<React.Fragment key={`${keyPrefix}-tail`}>{text.slice(cursor)}</React.Fragment>);
  }
  return pieces;
}
