import React, { useCallback, useRef } from 'react';
import { Platform, Pressable, Text, type TextStyle, type ViewStyle } from 'react-native';
import { parsePdfPageCitations } from '@tidehand/composer-kit';
import { resolveInlineChipTextLayout } from '../../features/bots/inlineTextLayout';
import type { MobileTheme } from '../../theme/tokens';
import { Reicon } from '../Reicon';

interface InlinePdfCitationChipProps {
  label: string;
  fileName?: string;
  page: number;
  endPage?: number;
  theme: MobileTheme;
  chipStyle: ViewStyle;
  chipTextLayout: TextStyle;
  onOpenPdfCitation: (cite: { fileName?: string; page: number; endPage?: number }) => void;
}

const InlinePdfCitationChip = React.memo(function InlinePdfCitationChip(props: InlinePdfCitationChipProps) {
  const { label, fileName, page, endPage, theme, chipStyle, chipTextLayout, onOpenPdfCitation } = props;
  const lastFiredAtRef = useRef(0);

  const handlePress = useCallback(() => {
    const now = Date.now();
    if (now - lastFiredAtRef.current < 250) return;
    lastFiredAtRef.current = now;
    onOpenPdfCitation({
      ...(fileName ? { fileName } : {}),
      page,
      ...(endPage !== undefined ? { endPage } : {}),
    });
  }, [endPage, fileName, onOpenPdfCitation, page]);

  return (
    <Text onPress={handlePress} accessibilityRole="link" accessibilityLabel={label}>
      <Pressable
        onPress={handlePress}
        accessible={false}
        style={[
          chipStyle,
          {
            backgroundColor: theme.colors.surfaceL2,
            borderColor: theme.colors.border,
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
          {label}
        </Text>
      </Pressable>
    </Text>
  );
});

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
    pieces.push(
      <InlinePdfCitationChip
        key={`${keyPrefix}-c-${cIdx}`}
        label={cite.label}
        fileName={cite.fileName}
        page={cite.page}
        endPage={cite.endPage}
        theme={theme}
        chipStyle={chipStyle}
        chipTextLayout={chipTextLayout}
        onOpenPdfCitation={onOpenPdfCitation}
      />,
    );
    cursor = cite.end;
  });

  if (cursor < text.length) {
    pieces.push(<React.Fragment key={`${keyPrefix}-tail`}>{text.slice(cursor)}</React.Fragment>);
  }
  return pieces;
}
