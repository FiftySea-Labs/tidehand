import React, { useMemo } from 'react';
import { Text } from 'react-native';
import { AndroidSelectionMenuText } from '../selection/InlineSelectableTextBlock';
import type { CodeTokenKind } from '../../features/bots/codeHighlight';
import { tokenizeCodeLineCached } from '../../features/bots/richContentCache';
import { useMobileTheme } from '../../theme/ThemeProvider';
import type { MobileTheme } from '../../theme/tokens';

function resolveCodeTokenColor(kind: CodeTokenKind, syntax: MobileTheme['syntax'], fallback: string): string {
  if (kind === 'plain') return fallback;
  return syntax[kind];
}

export const HighlightedCodeText = React.memo(function HighlightedCodeText(props: {
  code: string;
  language?: string;
  fontSize?: number;
  selectable?: boolean;
}) {
  const { theme } = useMobileTheme();
  const size = props.fontSize ?? theme.typography.code - 0.5;
  const selectable = props.selectable ?? true;
  const tokenizedLines = useMemo(
    () => props.code.split('\n').map((line) => tokenizeCodeLineCached(line, props.language)),
    [props.code, props.language],
  );

  return (
    <AndroidSelectionMenuText
      selectable={selectable}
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
                color: resolveCodeTokenColor(tok.kind, theme.syntax, theme.colors.codeText),
                fontStyle: tok.kind === 'comment' ? 'italic' : 'normal',
              }}
            >
              {tok.text}
            </Text>
          ))}
          {lIdx < tokenizedLines.length - 1 ? '\n' : ''}
        </React.Fragment>
      ))}
    </AndroidSelectionMenuText>
  );
});
