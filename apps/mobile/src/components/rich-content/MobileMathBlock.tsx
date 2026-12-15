import React, { useEffect, useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import {
  getCachedKatexWebViewRuntime,
  loadKatexWebViewRuntime,
  type KatexWebViewRuntime,
} from '../../features/media/katexRuntimeAsset';
import {
  buildKatexHeightCacheKey,
  buildKatexWebViewHtml,
  getCachedKatexHeight,
  isKatexWebViewNavigationAllowed,
  parseKatexWebViewMessage,
  setCachedKatexHeight,
} from '../../features/media/katexWebViewHtml';
import { parseKatexNative } from '../../features/media/mobileKatexNative';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { MobileKatexMath } from './MobileKatexMath';
import { SandboxedWebView } from './SandboxedWebView';

/**
 * Tiered local KaTeX display-math renderer for Mobile:
 * - Tier 1 (zero WebView, 60fps): runs KaTeX in MathML-only mode and renders pure React
 *   Native `<View>` + `<Text>` typography with the 12 bundled `KaTeX_*.ttf` fonts.
 * - Tier 2 (offline `katex.cgz` inside `SandboxedWebView`): automatically escalates complex
 *   display environments (numbered `\begin{aligned}`, `\cancel`, ruled `\array`, nested
 *   matrices) with zero-egress CSP, `trust: false`, `fitFormula()` scaling, and LRU height caching.
 * - Invalid LaTeX degrades cleanly to calm raw text without error banners.
 */
export const MobileMathBlock = React.memo(function MobileMathBlock(props: {
  expression: string;
  selectable?: boolean;
}) {
  const { theme } = useMobileTheme();
  const selectable = props.selectable ?? true;
  const parsed = useMemo(() => parseKatexNative(props.expression, true), [props.expression]);
  const needsTier2 = parsed.valid && !parsed.supported;

  const fontSize = theme.typography.base;
  const heightKey = useMemo(() => buildKatexHeightCacheKey(props.expression, fontSize), [fontSize, props.expression]);
  const cachedHeight = useMemo(
    () => (needsTier2 ? getCachedKatexHeight(heightKey) : undefined),
    [heightKey, needsTier2],
  );
  const [height, setHeight] = useState<number>(() => cachedHeight ?? 72);
  const [hasSettledHeight, setHasSettledHeight] = useState<boolean>(() => cachedHeight !== undefined);
  const [runtime, setRuntime] = useState<KatexWebViewRuntime | null>(() =>
    needsTier2 ? getCachedKatexWebViewRuntime() : null,
  );
  const [tier2Failed, setTier2Failed] = useState(false);

  useEffect(() => {
    setTier2Failed(false);
    const hit = needsTier2 ? getCachedKatexHeight(heightKey) : undefined;
    setHeight(hit ?? 72);
    setHasSettledHeight(hit !== undefined);
  }, [heightKey, needsTier2]);

  useEffect(() => {
    if (!needsTier2 || tier2Failed) return;
    const cached = getCachedKatexWebViewRuntime();
    if (cached) {
      setRuntime(cached);
      return;
    }
    let cancelled = false;
    void loadKatexWebViewRuntime()
      .then((loaded) => {
        if (!cancelled) setRuntime(loaded);
      })
      .catch(() => {
        if (!cancelled) setTier2Failed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [needsTier2, tier2Failed]);

  const tier2Html = useMemo(() => {
    if (!needsTier2 || tier2Failed || !runtime) return '';
    return buildKatexWebViewHtml({
      runtime,
      latex: props.expression,
      fontSize,
      themeVars: {
        background: theme.colors.surfaceL2,
        text: theme.colors.text,
        muted: theme.colors.muted,
        errorColor: theme.colors.muted,
      },
    });
  }, [
    fontSize,
    needsTier2,
    props.expression,
    runtime,
    theme.colors.muted,
    theme.colors.surfaceL2,
    theme.colors.text,
    tier2Failed,
  ]);

  // Tier 1: pure React Native KaTeX typography (0 WebView slots).
  if (parsed.supported) {
    return (
      <View style={[styles.mathBlock, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}>
        <MobileKatexMath
          tree={parsed.tree}
          tex={props.expression}
          displayMode
          fontSize={fontSize}
          color={theme.colors.text}
        />
      </View>
    );
  }

  // Invalid LaTeX or Tier 2 loading/failure fallback: calm raw text in L2 container.
  if (!needsTier2 || tier2Failed || !tier2Html) {
    return (
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={[styles.mathBlock, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}
        contentContainerStyle={styles.rawContent}
      >
        <Text
          selectable={selectable}
          style={{
            color: theme.colors.text,
            fontFamily: theme.typography.fontMono,
            fontSize: Math.max(13, fontSize - 0.5),
            lineHeight: 22,
          }}
        >
          {props.expression}
        </Text>
      </ScrollView>
    );
  }

  // Tier 2: complex display-math environment rendered offline via `katex.cgz`.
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
        source={{ html: tier2Html }}
        javaScriptEnabled
        domStorageEnabled={false}
        mixedContentMode="never"
        allowFileAccess={false}
        scrollEnabled
        onError={() => setTier2Failed(true)}
        onCrashFallback={() => setTier2Failed(true)}
        onShouldStartLoadWithRequest={(req) => isKatexWebViewNavigationAllowed(req.url)}
        onMessage={(ev) => {
          const msg = parseKatexWebViewMessage(ev.nativeEvent.data);
          if (!msg) return;
          if (msg.type === 'katex-error') {
            setTier2Failed(true);
            return;
          }
          if (msg.stage === 'source' && hasSettledHeight) {
            return;
          }
          setHeight(msg.height);
          if (msg.stage === 'katex') {
            setHasSettledHeight(true);
            setCachedKatexHeight(heightKey, msg.height);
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
  rawContent: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    justifyContent: 'center',
    minWidth: '100%',
  },
});
