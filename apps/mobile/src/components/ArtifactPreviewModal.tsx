import { useState } from 'react';
import { Image, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Sharing from 'expo-sharing';
import { SafeAreaProvider, SafeAreaView, initialWindowMetrics } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';
import { buildSandboxedArtifactHtml, isArtifactNavigationAllowed } from '../features/attention/attentionStore';
import type { ArtifactPreviewKind } from '../features/media/binaryUtils';
import type { MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';
import { RichMessageContent } from './RichMessageContent';

export interface MobileArtifactPreviewPayload {
  name: string;
  mimeType: string;
  kind: ArtifactPreviewKind;
  text?: string;
  localUri?: string;
}

/**
 * Multi-format artifact preview modal (M12 / P1-2):
 * - Images: responsive lightbox preview;
 * - HTML artifacts: zero-egress CSP sandboxed WebView with `isArtifactNavigationAllowed`;
 * - PDF: native iOS WKWebView reader (Android falls back cleanly to system share/open);
 * - Markdown/code/JSON: rich syntax-highlighted text viewer;
 * - System share / save via `expo-sharing`.
 */
export function ArtifactPreviewModal(props: {
  payload: MobileArtifactPreviewPayload | null;
  language: MobileLanguage;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const [sharing, setSharing] = useState(false);
  const [shareNote, setShareNote] = useState<string | null>(null);
  const payload = props.payload;
  const isIosSheet = Platform.OS === 'ios';

  async function handleShare() {
    if (!payload?.localUri || sharing) return;
    setSharing(true);
    setShareNote(null);
    try {
      const available = await Sharing.isAvailableAsync().catch(() => false);
      if (!available) {
        setShareNote(
          props.language === 'zh-CN' ? '当前设备暂不支持系统分享' : 'System sharing is unavailable on this device',
        );
        return;
      }
      await Sharing.shareAsync(payload.localUri, {
        mimeType: payload.mimeType || undefined,
        dialogTitle: payload.name,
      });
    } catch {
      setShareNote(props.language === 'zh-CN' ? '分享未能完成' : 'Could not open share sheet');
    } finally {
      setSharing(false);
    }
  }

  return (
    <Modal
      visible={Boolean(payload)}
      animationType="slide"
      presentationStyle={isIosSheet ? 'pageSheet' : 'fullScreen'}
      onRequestClose={props.onClose}
    >
      <SafeAreaProvider initialMetrics={initialWindowMetrics}>
        <SafeAreaView
          style={[styles.modal, { backgroundColor: theme.colors.background }]}
          edges={isIosSheet ? ['bottom'] : ['top', 'bottom']}
        >
          {isIosSheet ? (
            <View style={styles.grabberWrap}>
              <View style={[styles.grabber, { backgroundColor: theme.colors.border }]} />
            </View>
          ) : null}

          <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
            <Pressable onPress={props.onClose} hitSlop={12} style={styles.iconBtn}>
              <Reicon name="x" color={theme.colors.text} size={18} />
            </Pressable>
            <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '600', flex: 1 }} numberOfLines={1}>
              {payload?.name ?? ''}
            </Text>
            {payload?.localUri ? (
              <Pressable
                disabled={sharing}
                onPress={() => void handleShare()}
                style={[styles.shareBtn, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                  {props.language === 'zh-CN' ? '分享/保存' : 'Share'}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {shareNote ? (
            <View style={[styles.noticeBar, { backgroundColor: theme.colors.quiet }]}>
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>{shareNote}</Text>
            </View>
          ) : null}

          {!payload ? null : payload.kind === 'image' && payload.localUri ? (
            <ScrollView
              style={{ flex: 1 }}
              contentContainerStyle={styles.imageStage}
              maximumZoomScale={4}
              minimumZoomScale={1}
            >
              <Image source={{ uri: payload.localUri }} style={styles.previewImage} resizeMode="contain" />
            </ScrollView>
          ) : payload.kind === 'html' && payload.text !== undefined ? (
            <View style={{ flex: 1 }}>
              <View
                style={[
                  styles.noticeBar,
                  { backgroundColor: theme.colors.quiet, borderBottomColor: theme.colors.border },
                ]}
              >
                <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                  {props.language === 'zh-CN'
                    ? '零出网 CSP 沙箱视图（已阻止外部网络与跳转）'
                    : 'Zero-egress CSP sandbox (external network & navigation blocked)'}
                </Text>
              </View>
              <WebView
                originWhitelist={['about:blank', 'data:*']}
                source={{ html: buildSandboxedArtifactHtml(payload.text) }}
                javaScriptEnabled
                domStorageEnabled={false}
                mixedContentMode="never"
                allowFileAccess={false}
                onShouldStartLoadWithRequest={(req) => isArtifactNavigationAllowed(req.url)}
                style={{ flex: 1, backgroundColor: '#ffffff' }}
              />
            </View>
          ) : payload.kind === 'pdf' && payload.localUri && Platform.OS === 'ios' ? (
            <WebView
              originWhitelist={['file://*']}
              source={{ uri: payload.localUri }}
              allowFileAccess
              allowFileAccessFromFileURLs={false}
              javaScriptEnabled={false}
              style={{ flex: 1, backgroundColor: theme.colors.background }}
            />
          ) : payload.kind === 'text' && payload.text !== undefined ? (
            <ScrollView contentContainerStyle={{ padding: 18, paddingBottom: 32 }}>
              <RichMessageContent text={payload.text} language={props.language} />
            </ScrollView>
          ) : (
            <View style={styles.binaryFallback}>
              <Reicon name="fileText" color={theme.colors.muted} size={32} boxSize={44} />
              <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600', marginTop: 12 }}>
                {payload.name}
              </Text>
              <Text style={{ color: theme.colors.muted, fontSize: 13, marginTop: 4, textAlign: 'center' }}>
                {props.language === 'zh-CN'
                  ? '此文件格式需通过系统应用查看，请点击右上角「分享/保存」。'
                  : 'Use the Share button above to open or save this file in a system app.'}
              </Text>
            </View>
          )}
        </SafeAreaView>
      </SafeAreaProvider>
    </Modal>
  );
}

const styles = StyleSheet.create({
  modal: { flex: 1 },
  grabberWrap: { alignItems: 'center', paddingTop: 8, paddingBottom: 2 },
  grabber: { width: 38, height: 4.5, borderRadius: 999 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  iconBtn: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center' },
  shareBtn: { paddingHorizontal: 12, paddingVertical: 7 },
  noticeBar: { paddingHorizontal: 16, paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  imageStage: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: 16 },
  previewImage: { width: '100%', height: 460 },
  binaryFallback: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32 },
});
