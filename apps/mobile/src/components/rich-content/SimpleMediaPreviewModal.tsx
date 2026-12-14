import type React from 'react';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { shareFileSafely } from '../../features/media/safeSharing';
import { SandboxedWebView } from './SandboxedWebView';
import {
  buildMobileArtifactThemeCss,
  buildSandboxedArtifactHtml,
  isArtifactNavigationAllowed,
} from '../../features/attention/attentionStore';
import type { ArtifactPreviewKind } from '../../features/media/binaryUtils';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { AdaptiveSheetModal } from '../AdaptiveSheetFrame';
import { Reicon } from '../Reicon';
import { useRetainedModalValue } from '../SafeModal';
import { HighlightedCodeText } from './HighlightedCodeText';
import { MobileImageLightbox, type MobileGalleryImageItem } from './MobileImageLightbox';
import { MobilePdfPreview } from './MobilePdfPreview';
import { MobileVideoPlayer } from './MobileVideoPlayer';

export interface MobileArtifactPreviewPayload {
  name: string;
  mimeType: string;
  kind: ArtifactPreviewKind;
  text?: string;
  localUri?: string;
  caption?: string;
  width?: number;
  height?: number;
  gallery?: MobileGalleryImageItem[];
  initialIndex?: number;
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
 * Leaf multi-format media & artifact preview modal (no dependency on `RichMessageContent`).
 * Accepts an optional `renderMarkdown` slot used by `ArtifactPreviewModal` to keep the
 * component import graph strictly acyclic.
 *
 * Delegates image previews directly to `MobileImageLightbox` (pinch-zoom, swipe-to-dismiss,
 * multi-image gallery), PDFs to zero-egress `MobilePdfPreview` (Android + iOS), and videos
 * to `MobileVideoPlayer`.
 */
export function SimpleMediaPreviewModal(props: {
  payload: MobileArtifactPreviewPayload | null;
  language: MobileLanguage;
  onClose: () => void;
  renderMarkdown?: (text: string, language: MobileLanguage) => React.ReactNode;
}) {
  const { theme } = useMobileTheme();
  const [sharing, setSharing] = useState(false);
  const [shareNote, setShareNote] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'preview' | 'source'>('preview');
  const [payload, clearRetainedPayload] = useRetainedModalValue(props.payload);

  useEffect(() => {
    setViewMode('preview');
    setShareNote(null);
  }, [props.payload?.localUri, props.payload?.name, props.payload?.kind]);

  const themeCss = useMemo(() => buildMobileArtifactThemeCss(theme), [theme]);
  const isMd = payload ? isMarkdownArtifact(payload) && Boolean(props.renderMarkdown) : false;
  const isSvg = payload ? isSvgArtifact(payload) : false;
  const canToggleSource = Boolean(payload && payload.text !== undefined && (payload.kind === 'html' || isMd || isSvg));
  const codeLang = payload ? inferCodeLanguage(payload.name, payload.mimeType) : 'text';

  const lightboxItems = useMemo<MobileGalleryImageItem[]>(() => {
    if (!props.payload || props.payload.kind !== 'image') return [];
    if (props.payload.gallery && props.payload.gallery.length > 0) {
      return props.payload.gallery;
    }
    if (!props.payload.localUri && !props.payload.text) return [];
    return [
      {
        id: props.payload.localUri || props.payload.name,
        name: props.payload.name,
        mimeType: props.payload.mimeType || 'image/jpeg',
        uri: props.payload.localUri,
        caption: props.payload.caption,
        width: props.payload.width,
        height: props.payload.height,
        svgText: isSvgArtifact(props.payload) ? props.payload.text : undefined,
      },
    ];
  }, [props.payload]);

  const delegateToImageLightbox = Boolean(props.payload && props.payload.kind === 'image' && lightboxItems.length > 0);

  async function handleShare() {
    if (!payload?.localUri || sharing) return;
    setSharing(true);
    setShareNote(null);
    try {
      const result = await shareFileSafely(payload.localUri, {
        mimeType: payload.mimeType || undefined,
        dialogTitle: payload.name,
      });
      if (!result.ok) {
        if (result.reason === 'unavailable') {
          setShareNote(tMobile(props.language, 'mobile.workspace.systemSharingIsUnavailableOn'));
        } else if (result.reason !== 'busy') {
          setShareNote(tMobile(props.language, 'mobile.workspace.couldNotOpenShareSheet'));
        }
      }
    } finally {
      setSharing(false);
    }
  }

  return (
    <>
      <MobileImageLightbox
        visible={delegateToImageLightbox}
        items={lightboxItems}
        initialIndex={props.payload?.initialIndex ?? 0}
        language={props.language}
        onClose={props.onClose}
      />
      <AdaptiveSheetModal
        visible={Boolean(props.payload) && !delegateToImageLightbox}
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
          {payload?.localUri?.startsWith('file://') ? (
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
        ) : payload.kind === 'video' && payload.localUri ? (
          <MobileVideoPlayer
            uri={payload.localUri}
            name={payload.name}
            mimeType={payload.mimeType}
            language={props.language}
          />
        ) : payload.kind === 'pdf' && payload.localUri ? (
          <MobilePdfPreview localUri={payload.localUri} name={payload.name} language={props.language} />
        ) : payload.kind === 'html' && payload.text !== undefined ? (
          <View style={{ flex: 1 }}>
            <View
              style={[
                styles.noticeBar,
                { backgroundColor: theme.colors.quiet, borderBottomColor: theme.colors.border },
              ]}
            >
              <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                {tMobile(props.language, 'mobile.workspace.zeroEgressCspSandboxExternal')}
              </Text>
            </View>
            <SandboxedWebView
              slotPriority="modal"
              language={props.language}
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
        ) : payload.kind === 'text' && payload.text !== undefined ? (
          isMd && props.renderMarkdown ? (
            <ScrollView contentContainerStyle={{ padding: 18, paddingBottom: 32 }}>
              {props.renderMarkdown(payload.text, props.language)}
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
    </>
  );
}

const styles = StyleSheet.create({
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
  binaryFallback: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32 },
});
