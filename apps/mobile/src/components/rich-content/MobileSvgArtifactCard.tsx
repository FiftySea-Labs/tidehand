import React, { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import { SandboxedWebView } from './SandboxedWebView';
import { isStaticSvgMarkup } from '@tidehand/composer-kit';
import {
  buildMobileArtifactThemeCss,
  buildSandboxedArtifactHtml,
  isArtifactNavigationAllowed,
} from '../../features/attention/attentionStore';
import { uint8ArrayToBase64 } from '../../features/media/binaryUtils';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { SimpleMediaPreviewModal, type MobileArtifactPreviewPayload } from './SimpleMediaPreviewModal';
import { Reicon } from '../Reicon';

/**
 * Renders Markdown ```` ```svg ```` and ```` ```svg-preview ```` blocks on Mobile:
 * static vector markup renders natively via `expo-image` with automatic fallback
 * to a zero-egress sandboxed WebView for complex or active SVGs.
 */
export const MobileSvgArtifactCard = React.memo(function MobileSvgArtifactCard(props: {
  blockKey: string;
  code: string;
  defaultView: 'preview' | 'code';
  language: MobileLanguage;
  isCopied: boolean;
  onCopy: (key: string, text: string) => void;
  renderCodeFallback: (code: string) => React.ReactNode;
}) {
  const { theme } = useMobileTheme();
  const [mode, setMode] = useState<'preview' | 'code'>(props.defaultView);
  const [useWebViewFallback, setUseWebViewFallback] = useState(false);
  const [webViewHeight, setWebViewHeight] = useState(220);
  const [fullscreen, setFullscreen] = useState<MobileArtifactPreviewPayload | null>(null);

  useEffect(() => {
    setUseWebViewFallback(false);
  }, [props.code]);

  const isStatic = useMemo(() => isStaticSvgMarkup(props.code), [props.code]);
  const svgDataUri = useMemo(() => {
    if (!isStatic || useWebViewFallback) return undefined;
    try {
      let svg = props.code.trim();
      if (!/\bxmlns\s*=/i.test(svg)) {
        svg = svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
      }
      const bytes = new TextEncoder().encode(svg);
      return `data:image/svg+xml;base64,${uint8ArrayToBase64(bytes)}`;
    } catch {
      return undefined;
    }
  }, [isStatic, props.code, useWebViewFallback]);

  const themeCss = useMemo(() => buildMobileArtifactThemeCss(theme), [theme]);
  const sandboxedHtml = useMemo(() => {
    if (mode !== 'preview' || (isStatic && !useWebViewFallback && svgDataUri)) return '';
    return buildSandboxedArtifactHtml(props.code, { themeCss, enableResizeBridge: true });
  }, [isStatic, mode, props.code, svgDataUri, themeCss, useWebViewFallback]);

  return (
    <>
      <View style={[styles.card, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}>
        <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
          <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600', flex: 1 }}>SVG</Text>
          <View style={styles.actions}>
            <Pressable
              onPress={() =>
                setFullscreen({
                  name: 'graphic.svg',
                  mimeType: 'image/svg+xml',
                  kind: 'image',
                  text: props.code,
                })
              }
              hitSlop={8}
            >
              <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.inbox.expand')}
              </Text>
            </Pressable>
            <Pressable onPress={() => setMode((m) => (m === 'preview' ? 'code' : 'preview'))} hitSlop={8}>
              <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
                {mode === 'preview'
                  ? tMobile(props.language, 'mobile.inbox.source')
                  : tMobile(props.language, 'mobile.inbox.preview')}
              </Text>
            </Pressable>
            <Pressable onPress={() => props.onCopy(props.blockKey, props.code)} hitSlop={8}>
              <Reicon
                name={props.isCopied ? 'check' : 'copy'}
                color={props.isCopied ? theme.colors.successFg : theme.colors.muted}
                size={13}
                boxSize={16}
              />
            </Pressable>
          </View>
        </View>

        {mode === 'code' ? (
          props.renderCodeFallback(props.code)
        ) : svgDataUri ? (
          <Pressable
            onPress={() =>
              setFullscreen({
                name: 'graphic.svg',
                mimeType: 'image/svg+xml',
                kind: 'image',
                text: props.code,
              })
            }
            style={[styles.svgStage, { backgroundColor: theme.colors.surface }]}
          >
            <ExpoImage
              source={{ uri: svgDataUri }}
              style={styles.svgImg}
              contentFit="contain"
              onError={() => setUseWebViewFallback(true)}
            />
          </Pressable>
        ) : (
          <View style={{ height: webViewHeight, backgroundColor: theme.colors.surface }}>
            <SandboxedWebView
              language={props.language}
              originWhitelist={['about:blank', 'data:*']}
              source={{ html: sandboxedHtml }}
              javaScriptEnabled={!isStatic}
              domStorageEnabled={false}
              mixedContentMode="never"
              allowFileAccess={false}
              onShouldStartLoadWithRequest={(req) => isArtifactNavigationAllowed(req.url)}
              onMessage={(ev) => {
                try {
                  const msg = JSON.parse(ev.nativeEvent.data) as { type?: string; height?: number };
                  if (msg.type === 'artifact/resize' && typeof msg.height === 'number' && Number.isFinite(msg.height)) {
                    setWebViewHeight(Math.max(120, Math.min(440, Math.round(msg.height))));
                  }
                } catch {
                  // Ignore malformed messages.
                }
              }}
              style={{ flex: 1, backgroundColor: theme.colors.surface }}
            />
          </View>
        )}
      </View>
      <SimpleMediaPreviewModal payload={fullscreen} language={props.language} onClose={() => setFullscreen(null)} />
    </>
  );
});

const styles = StyleSheet.create({
  card: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  svgStage: {
    padding: 14,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 140,
  },
  svgImg: {
    width: '100%',
    height: 240,
  },
});
