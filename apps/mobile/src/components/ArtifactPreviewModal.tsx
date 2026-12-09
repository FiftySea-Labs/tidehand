import { useEffect, useMemo, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import * as Sharing from 'expo-sharing';
import { WebView } from 'react-native-webview';
import {
  buildMobileArtifactThemeCss,
  buildSandboxedArtifactHtml,
  isArtifactNavigationAllowed,
} from '../features/attention/attentionStore';
import type { ArtifactPreviewKind } from '../features/media/binaryUtils';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';
import { HighlightedCodeText, RichMessageContent } from './RichMessageContent';
import { AdaptiveSheetModal } from './AdaptiveSheetFrame';
import { useRetainedModalValue } from './SafeModal';

export interface MobileArtifactPreviewPayload {
  name: string;
  mimeType: string;
  kind: ArtifactPreviewKind;
  text?: string;
  localUri?: string;
}

function isMarkdownArtifact(payload: MobileArtifactPreviewPayload): boolean {
  const mime = (payload.mimeType || '').toLowerCase();
  const name = (payload.name || '').toLowerCase();
  return mime === 'text/markdown' || /\.(md|markdown)$/i.test(name);
}

function isSvgArtifact(payload: MobileArtifactPreviewPayload): boolean {
  const mime = (payload.mimeType || '').toLowerCase();
  const name = (payload.name || '').toLowerCase();
  return mime === 'image/svg+xml' || /\.svg$/i.test(name);
}

function inferCodeLanguage(name: string, mimeType: string): string {
  const lower = (name || '').toLowerCase();
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
  const byExt: Record<string, string> = {
    ts: 'ts',
    tsx: 'tsx',
    js: 'js',
    jsx: 'jsx',
    mjs: 'js',
    cjs: 'js',
    json: 'json',
    jsonl: 'json',
    py: 'python',
    sh: 'bash',
    zsh: 'bash',
    bash: 'bash',
    yaml: 'yaml',
    yml: 'yaml',
    toml: 'toml',
    sql: 'sql',
    css: 'css',
    scss: 'css',
    html: 'html',
    htm: 'html',
    xml: 'xml',
    svg: 'xml',
    go: 'go',
    rs: 'rust',
    java: 'java',
    kt: 'kotlin',
    swift: 'swift',
    csv: 'csv',
    tsv: 'csv',
    md: 'markdown',
  };
  if (ext && byExt[ext]) return byExt[ext]!;
  if (mimeType.toLowerCase().includes('json')) return 'json';
  return 'text';
}

/**
 * Multi-format artifact preview modal (M12 / P1-2 + M4/M5 upgrades):
 * - Images & SVG: `expo-image` lightbox (supporting SVG on iOS/Android) with automatic
 *   zero-egress WebView fallback for complex SVGs and explicit decode-failure retry;
 * - HTML artifacts: zero-egress CSP sandboxed WebView with host theme variables & source toggle;
 * - PDF: native iOS WKWebView reader (Android falls back cleanly to system share/open);
 * - Markdown: rendered RichMessageContent with rendered/source toggle;
 * - Code / JSON / CSV / plain text: syntax-highlighted monospace viewer (never misrendered as Markdown);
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
  const [imageFailed, setImageFailed] = useState(false);
  const [imageRetryNonce, setImageRetryNonce] = useState(0);
  const [viewMode, setViewMode] = useState<'preview' | 'source'>('preview');
  const [payload, clearRetainedPayload] = useRetainedModalValue(props.payload);

  useEffect(() => {
    setImageFailed(false);
    setImageRetryNonce(0);
    setViewMode('preview');
  }, [props.payload?.localUri, props.payload?.name, props.payload?.kind]);

  const themeCss = useMemo(() => buildMobileArtifactThemeCss(theme), [theme]);
  const isMd = payload ? isMarkdownArtifact(payload) : false;
  const isSvg = payload ? isSvgArtifact(payload) : false;
  const canToggleSource = Boolean(payload && payload.text !== undefined && (payload.kind === 'html' || isMd || isSvg));
  const codeLang = payload ? inferCodeLanguage(payload.name, payload.mimeType) : 'text';

  async function handleShare() {
    if (!payload?.localUri || sharing) return;
    setSharing(true);
    setShareNote(null);
    try {
      const available = await Sharing.isAvailableAsync().catch(() => false);
      if (!available) {
        setShareNote(tMobile(props.language, 'mobile.workspace.systemSharingIsUnavailableOn'));
        return;
      }
      await Sharing.shareAsync(payload.localUri, {
        mimeType: payload.mimeType || undefined,
        dialogTitle: payload.name,
      });
    } catch {
      setShareNote(tMobile(props.language, 'mobile.workspace.couldNotOpenShareSheet'));
    } finally {
      setSharing(false);
    }
  }

  return (
    <AdaptiveSheetModal
      visible={Boolean(props.payload)}
      onClose={props.onClose}
      onDismiss={clearRetainedPayload}
      showIosGrabber
      maxWidth={860}
    >
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <Pressable onPress={props.onClose} hitSlop={12} style={styles.iconBtn}>
          <Reicon name="x" color={theme.colors.text} size={18} />
        </Pressable>
        <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '600', flex: 1 }} numberOfLines={1}>
          {payload?.name ?? ''}
        </Text>
        {canToggleSource ? (
          <Pressable
            onPress={() => setViewMode((m) => (m === 'preview' ? 'source' : 'preview'))}
            style={[styles.shareBtn, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
              {viewMode === 'preview'
                ? tMobile(props.language, 'mobile.inbox.source')
                : tMobile(props.language, 'mobile.inbox.preview')}
            </Text>
          </Pressable>
        ) : null}
        {payload?.localUri ? (
          <Pressable
            disabled={sharing}
            onPress={() => void handleShare()}
            style={[styles.shareBtn, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.workspace.share')}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {shareNote ? (
        <View style={[styles.noticeBar, { backgroundColor: theme.colors.quiet }]}>
          <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>{shareNote}</Text>
        </View>
      ) : null}

      {!payload ? null : canToggleSource && viewMode === 'source' && payload.text !== undefined ? (
        <ScrollView style={{ flex: 1, backgroundColor: theme.colors.codeBg }}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <HighlightedCodeText code={payload.text} language={codeLang} />
          </ScrollView>
        </ScrollView>
      ) : payload.kind === 'image' && (payload.localUri || (isSvg && payload.text)) ? (
        imageFailed && isSvg && payload.text ? (
          <WebView
            originWhitelist={['about:blank', 'data:*']}
            source={{ html: buildSandboxedArtifactHtml(payload.text, { themeCss }) }}
            javaScriptEnabled={false}
            domStorageEnabled={false}
            mixedContentMode="never"
            allowFileAccess={false}
            onShouldStartLoadWithRequest={(req) => isArtifactNavigationAllowed(req.url)}
            style={{ flex: 1, backgroundColor: theme.colors.surface }}
          />
        ) : imageFailed ? (
          <View style={styles.binaryFallback}>
            <Reicon name="alertCircle" color={theme.colors.danger} size={32} boxSize={44} />
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600', marginTop: 12 }}>
              {payload.name}
            </Text>
            <Text style={{ color: theme.colors.muted, fontSize: 13, marginTop: 4, textAlign: 'center' }}>
              {tMobile(props.language, 'common.media.imageDecodeFailed')}
            </Text>
            <Pressable
              onPress={() => {
                setImageFailed(false);
                setImageRetryNonce((n) => n + 1);
              }}
              style={[
                styles.shareBtn,
                {
                  marginTop: 14,
                  backgroundColor: theme.colors.quiet,
                  borderRadius: theme.radius.pill,
                },
              ]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                {tMobile(props.language, 'common.action.retry')}
              </Text>
            </Pressable>
          </View>
        ) : payload.localUri ? (
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={styles.imageStage}
            maximumZoomScale={4}
            minimumZoomScale={1}
          >
            <ExpoImage
              key={`${payload.localUri}:${imageRetryNonce}`}
              source={{ uri: payload.localUri }}
              style={styles.previewImage}
              contentFit="contain"
              cachePolicy="memory-disk"
              onError={() => setImageFailed(true)}
            />
          </ScrollView>
        ) : (
          <WebView
            originWhitelist={['about:blank', 'data:*']}
            source={{ html: buildSandboxedArtifactHtml(payload.text ?? '', { themeCss }) }}
            javaScriptEnabled={false}
            domStorageEnabled={false}
            mixedContentMode="never"
            allowFileAccess={false}
            onShouldStartLoadWithRequest={(req) => isArtifactNavigationAllowed(req.url)}
            style={{ flex: 1, backgroundColor: theme.colors.surface }}
          />
        )
      ) : payload.kind === 'html' && payload.text !== undefined ? (
        <View style={{ flex: 1 }}>
          <View
            style={[styles.noticeBar, { backgroundColor: theme.colors.quiet, borderBottomColor: theme.colors.border }]}
          >
            <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
              {tMobile(props.language, 'mobile.workspace.zeroEgressCspSandboxExternal')}
            </Text>
          </View>
          <WebView
            originWhitelist={['about:blank', 'data:*']}
            source={{ html: buildSandboxedArtifactHtml(payload.text, { themeCss }) }}
            javaScriptEnabled
            domStorageEnabled={false}
            mixedContentMode="never"
            allowFileAccess={false}
            onShouldStartLoadWithRequest={(req) => isArtifactNavigationAllowed(req.url)}
            style={{ flex: 1, backgroundColor: theme.colors.surface }}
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
        isMd ? (
          <ScrollView contentContainerStyle={{ padding: 18, paddingBottom: 32 }}>
            <RichMessageContent text={payload.text} language={props.language} />
          </ScrollView>
        ) : (
          <ScrollView style={{ flex: 1, backgroundColor: theme.colors.codeBg }}>
            <ScrollView horizontal showsHorizontalScrollIndicator={false}>
              <HighlightedCodeText code={payload.text} language={codeLang} />
            </ScrollView>
          </ScrollView>
        )
      ) : (
        <View style={styles.binaryFallback}>
          <Reicon name="fileText" color={theme.colors.muted} size={32} boxSize={44} />
          <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600', marginTop: 12 }}>
            {payload.name}
          </Text>
          <Text style={{ color: theme.colors.muted, fontSize: 13, marginTop: 4, textAlign: 'center' }}>
            {tMobile(props.language, 'mobile.workspace.useTheShareButtonAbove')}
          </Text>
        </View>
      )}
    </AdaptiveSheetModal>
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
