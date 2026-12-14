import React, { useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { SandboxedWebView } from './SandboxedWebView';
import { latexToMathMl, shouldUseRichMathView } from '@tidehand/composer-kit';
import {
  buildMobileArtifactThemeCss,
  buildSandboxedArtifactHtml,
  isArtifactNavigationAllowed,
} from '../../features/attention/attentionStore';
import { formatMathExpression } from '../../features/bots/codeHighlight';
import { useMobileTheme } from '../../theme/ThemeProvider';

/**
 * Tiered display-math renderer for Mobile:
 * - Simple expressions stay zero-overhead native `<Text>` via Unicode formatting;
 * - Complex expressions (fractions, roots, big operators with limits, matrices,
 *   cases, aligned equations) compile to standards-compliant MathML rendered natively
 *   inside a tiny zero-egress offline WebView with auto-measured height.
 */
export const MobileMathBlock = React.memo(function MobileMathBlock(props: {
  expression: string;
  selectable?: boolean;
}) {
  const { theme } = useMobileTheme();
  const selectable = props.selectable ?? true;
  const useRich = useMemo(() => shouldUseRichMathView(props.expression), [props.expression]);
  const [height, setHeight] = useState(64);
  const [failed, setFailed] = useState(false);

  const mathHtml = useMemo(() => {
    if (!useRich || failed) return '';
    try {
      const mml = latexToMathMl(props.expression, 'block');
      const themeCss = buildMobileArtifactThemeCss(theme);
      const body = `<style>
      html,body{margin:0;padding:0;background:transparent;overflow-x:auto;overflow-y:hidden;}
      .th-math-wrap{display:flex;justify-content:center;align-items:center;padding:12px 14px;min-width:100%;box-sizing:border-box;color:var(--th-fg);font-size:${theme.typography.base + 2}px;line-height:1.45;}
      math{color:var(--th-fg);font-size:1.08em;}
    </style><div class="th-math-wrap">${mml}</div>`;
      return buildSandboxedArtifactHtml(body, { themeCss, enableResizeBridge: true });
    } catch {
      return '';
    }
  }, [failed, props.expression, theme, useRich]);

  if (!useRich || failed || !mathHtml) {
    return (
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={[styles.mathBlock, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}
        contentContainerStyle={styles.nativeContent}
      >
        <Text
          selectable={selectable}
          style={{
            color: theme.colors.text,
            fontFamily: theme.typography.fontMono,
            fontSize: theme.typography.base + 0.5,
            lineHeight: 22,
            textAlign: 'center',
          }}
        >
          {formatMathExpression(props.expression)}
        </Text>
      </ScrollView>
    );
  }

  return (
    <View
      style={[
        styles.mathBlock,
        {
          height,
          backgroundColor: theme.colors.surfaceL2,
          borderColor: theme.colors.border,
          overflow: 'hidden',
        },
      ]}
    >
      <SandboxedWebView
        originWhitelist={['about:blank', 'data:*']}
        source={{ html: mathHtml }}
        javaScriptEnabled
        domStorageEnabled={false}
        mixedContentMode="never"
        allowFileAccess={false}
        scrollEnabled
        onError={() => setFailed(true)}
        onCrashFallback={() => setFailed(true)}
        onShouldStartLoadWithRequest={(req) => isArtifactNavigationAllowed(req.url)}
        onMessage={(ev) => {
          try {
            const msg = JSON.parse(ev.nativeEvent.data) as { type?: string; height?: number };
            if (msg.type === 'artifact/resize' && typeof msg.height === 'number' && Number.isFinite(msg.height)) {
              setHeight(Math.max(48, Math.min(340, Math.round(msg.height))));
            }
          } catch {
            // Ignore malformed guest messages.
          }
        }}
        style={{ flex: 1, backgroundColor: theme.colors.surfaceL2 }}
      />
    </View>
  );
});

const styles = StyleSheet.create({
  mathBlock: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  nativeContent: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    justifyContent: 'center',
    minWidth: '100%',
  },
});
