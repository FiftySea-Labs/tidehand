import React, { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { SandboxedWebView } from './SandboxedWebView';
import {
  buildMobileArtifactThemeCss,
  buildSandboxedArtifactHtml,
  isArtifactNavigationAllowed,
} from '../../features/attention/attentionStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { SimpleMediaPreviewModal, type MobileArtifactPreviewPayload } from './SimpleMediaPreviewModal';
import { Reicon } from '../Reicon';

/**
 * Renders Markdown ```` ```html ```` and ```` ```html-preview ```` blocks in a zero-egress
 * CSP sandboxed WebView with host theme variables and dynamic ResizeObserver height.
 */
export const MobileHtmlArtifactCard = React.memo(function MobileHtmlArtifactCard(props: {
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
  const [height, setHeight] = useState(240);
  const [fullscreen, setFullscreen] = useState<MobileArtifactPreviewPayload | null>(null);

  const themeCss = useMemo(() => buildMobileArtifactThemeCss(theme), [theme]);
  const sandboxedHtml = useMemo(
    () => (mode === 'preview' ? buildSandboxedArtifactHtml(props.code, { themeCss, enableResizeBridge: true }) : ''),
    [mode, props.code, themeCss],
  );

  return (
    <>
      <View style={[styles.card, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}>
        <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
          <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600', flex: 1 }}>HTML</Text>
          <View style={styles.actions}>
            <Pressable
              onPress={() =>
                setFullscreen({
                  name: 'preview.html',
                  mimeType: 'text/html',
                  kind: 'html',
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
        ) : (
          <View style={{ height, backgroundColor: theme.colors.surface }}>
            <SandboxedWebView
              language={props.language}
              originWhitelist={['about:blank', 'data:*']}
              source={{ html: sandboxedHtml }}
              javaScriptEnabled
              domStorageEnabled={false}
              mixedContentMode="never"
              allowFileAccess={false}
              onShouldStartLoadWithRequest={(req) => isArtifactNavigationAllowed(req.url)}
              onMessage={(ev) => {
                try {
                  const msg = JSON.parse(ev.nativeEvent.data) as { type?: string; height?: number };
                  if (msg.type === 'artifact/resize' && typeof msg.height === 'number' && Number.isFinite(msg.height)) {
                    setHeight(Math.max(140, Math.min(560, Math.round(msg.height))));
                  }
                } catch {
                  // Ignore malformed guest messages.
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
});
