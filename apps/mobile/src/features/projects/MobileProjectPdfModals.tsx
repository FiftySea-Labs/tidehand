import type { ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Reicon } from '../../components/Reicon';
import { MobilePdfPreview } from '../../components/rich-content/MobilePdfPreview';
import { SafeModal } from '../../components/SafeModal';
import { tMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../theme/tokens';
import { flattenMobilePdfOutline } from './mobilePdfLayoutHelpers';
import { mobileProjectPdfViewStyles as styles } from './mobileProjectPdfViewStyles';
import type {
  MobileProjectPdfAnnotation,
  MobileProjectPdfHighlightColor,
  MobileProjectPdfHighlightRect,
  MobileProjectPdfInfoResult,
} from './projectMediaClient';

export function MobileProjectPdfModals(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  fileName: string;
  pdfLocalUri: string | null;
  pdfInfo: MobileProjectPdfInfoResult | null;
  outlineOpen: boolean;
  fullscreenOpen: boolean;
  activePdfPage: number;
  pdfJumpSeq: number;
  hasEditingAnnotation: boolean;
  canEdit: boolean;
  canClip: boolean;
  canAsk: boolean;
  annotations?: readonly MobileProjectPdfAnnotation[];
  onCloseOutline: () => void;
  onSelectOutlinePage: (page: number) => void;
  onCloseFullscreen: () => void;
  onDismissEditingAnnotation: () => void;
  onPageChange: (page: number) => void;
  onClipSelection: (p: { page: number; quote: string }) => void;
  onAskSelection: (p: { page: number; quote: string }) => void;
  onCreateHighlight?: (params: {
    page: number;
    quote: string;
    rects: MobileProjectPdfHighlightRect[];
    color: MobileProjectPdfHighlightColor;
  }) => Promise<void>;
  onSelectAnnotation: (ann: MobileProjectPdfAnnotation | null) => void;
  renderAnnotationSheet: (inline: boolean) => ReactNode;
}) {
  const { theme, language } = props;
  const insets = useSafeAreaInsets();

  return (
    <>
      <SafeModal visible={props.outlineOpen} transparent animationType="fade" onRequestClose={props.onCloseOutline}>
        <View style={[styles.modalBackdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={props.onCloseOutline} />
          <View
            style={[
              styles.outlineSheet,
              { backgroundColor: theme.colors.surfaceL3, borderColor: theme.colors.fieldBorder },
            ]}
          >
            <View
              style={[
                styles.pdfNotesHeader,
                {
                  paddingHorizontal: 0,
                  paddingBottom: 10,
                  borderBottomColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.fileName, { color: theme.colors.text }]}>
                {tMobile(language, 'mobile.projects.pdfOutline')}
                {props.pdfInfo?.pageCount ? ` (${props.pdfInfo.pageCount})` : ''}
              </Text>
              <Pressable onPress={props.onCloseOutline} hitSlop={8}>
                <Reicon name="x" color={theme.colors.muted} size={16} boxSize={20} />
              </Pressable>
            </View>
            <ScrollView style={{ maxHeight: 380 }} contentContainerStyle={{ gap: 6, paddingTop: 10 }}>
              {flattenMobilePdfOutline(props.pdfInfo?.outline ?? []).map((item, idx) => (
                <Pressable
                  key={`${item.title}-${idx}`}
                  onPress={() => {
                    if (item.page) props.onSelectOutlinePage(item.page);
                    props.onCloseOutline();
                  }}
                  style={[
                    styles.outlineRow,
                    {
                      backgroundColor: theme.colors.surfaceL2,
                      borderColor: theme.colors.border,
                      marginLeft: Math.min(3, item.depth) * 12,
                    },
                  ]}
                >
                  <Text style={[styles.ghostBtnText, { color: theme.colors.text, flex: 1 }]} numberOfLines={1}>
                    {item.title}
                  </Text>
                  {item.page ? (
                    <Text style={[styles.metaText, { color: theme.colors.muted }]}>p.{item.page}</Text>
                  ) : null}
                </Pressable>
              ))}
            </ScrollView>
          </View>
        </View>
      </SafeModal>

      <SafeModal
        visible={props.fullscreenOpen && Boolean(props.pdfLocalUri)}
        transparent={false}
        animationType="fade"
        onRequestClose={() => {
          if (props.hasEditingAnnotation) props.onDismissEditingAnnotation();
          else props.onCloseFullscreen();
        }}
      >
        <View
          style={[
            styles.fullscreenRoot,
            { backgroundColor: theme.colors.background, paddingTop: Math.max(12, insets.top) },
          ]}
        >
          <View style={[styles.fullscreenBar, { borderBottomColor: theme.colors.border }]}>
            <Text style={[styles.fileName, { color: theme.colors.text, flex: 1 }]} numberOfLines={1}>
              {props.fileName}
            </Text>
            <Pressable
              onPress={props.onCloseFullscreen}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'common.action.close')}
            >
              <Reicon name="x" color={theme.colors.text} size={18} boxSize={22} />
            </Pressable>
          </View>
          {props.pdfLocalUri ? (
            <View style={{ flex: 1 }}>
              <MobilePdfPreview
                localUri={props.pdfLocalUri}
                name={props.fileName}
                language={language}
                active={props.fullscreenOpen}
                slotPriority="modal"
                bottomInset={insets.bottom}
                targetPage={props.activePdfPage}
                targetPageSeq={props.pdfJumpSeq}
                onPageChange={props.onPageChange}
                onClipSelection={props.canClip ? props.onClipSelection : undefined}
                onAskSelection={props.canAsk ? props.onAskSelection : undefined}
                highlights={props.annotations}
                onHighlightSelection={
                  props.canEdit && props.onCreateHighlight ? (p) => void props.onCreateHighlight?.(p) : undefined
                }
                onTapHighlight={(hit) =>
                  props.onSelectAnnotation((props.annotations ?? []).find((a) => a.id === hit.id) ?? null)
                }
              />
            </View>
          ) : null}
          {props.fullscreenOpen ? props.renderAnnotationSheet(true) : null}
        </View>
      </SafeModal>

      {!props.fullscreenOpen ? props.renderAnnotationSheet(false) : null}
    </>
  );
}
