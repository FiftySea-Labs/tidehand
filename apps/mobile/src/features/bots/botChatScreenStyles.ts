import { StyleSheet } from 'react-native';
import { MOBILE_OVERLAY_COLORS } from '../../theme/tokens';
import type { PickedMobileAssetMeta } from '../media/pickerClient';
import { MOBILE_CHAT_CHROME_Z } from './mobileChatChromeLayers';

export interface NativeProgressiveBlurProps {
  colorScheme?: 'light' | 'dark';
  backgroundColor?: string;
  style?: object;
}

export interface ComposerAttachmentItem {
  localId: string;
  name: string;
  status: 'preparing' | 'uploading' | 'ready' | 'error';
  percent: number;
  uri?: string;
  isImage?: boolean;
  sourceAsset?: PickedMobileAssetMeta;
  attachmentId?: string;
  errorMessage?: string;
  abort?: AbortController;
}

export const botChatScreenStyles = StyleSheet.create({
  screen: { flex: 1 },
  stream: { flex: 1 },
  messageRow: { marginBottom: 18 },
  floatingHeader: {
    position: 'absolute',
    left: 16,
    right: 16,
    minHeight: 40,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    zIndex: MOBILE_CHAT_CHROME_Z.floatingHeader,
  },
  headerEdgeControl: {
    zIndex: 2,
    flexShrink: 0,
  },
  headerRightActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  circleGlassBtn: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dualGlassCapsule: {
    height: 40,
    flexDirection: 'row',
    alignItems: 'center',
  },
  dualGlassHalfBtn: {
    width: 38,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dualGlassDivider: {
    width: StyleSheet.hairlineWidth,
    height: 18,
  },
  titlePillCenterLayer: {
    flex: 1,
    minWidth: 0,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 1,
  },
  titlePillWrap: {
    maxWidth: '100%',
    alignItems: 'center',
  },
  titlePillContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 9,
    maxWidth: '100%',
  },
  loadMoreBtn: {
    alignSelf: 'center',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 16,
  },
  starterWrap: {
    gap: 10,
    paddingVertical: 20,
  },
  starterChip: {
    paddingHorizontal: 16,
    paddingVertical: 13,
    borderRadius: 16,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
  },
  userBubble: {
    alignSelf: 'flex-end',
    paddingHorizontal: 16,
    paddingVertical: 12,
    maxWidth: '84%',
    borderCurve: 'continuous',
    gap: 8,
  },
  inlineChipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  miniChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 180,
  },
  assistantFlow: {
    alignSelf: 'stretch',
    gap: 12,
    paddingRight: 4,
  },
  queueBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 6,
  },
  queueRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  composerDock: {
    position: 'absolute',
    left: 16,
    right: 16,
    gap: 8,
    zIndex: MOBILE_CHAT_CHROME_Z.composerDock,
  },
  noticePill: {
    alignSelf: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  attachChipsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    paddingHorizontal: 4,
  },
  attachChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  attachThumb: {
    width: 22,
    height: 22,
    borderRadius: 6,
  },
  quoteThumb: {
    width: 28,
    height: 28,
    borderRadius: 6,
  },
  composerStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 4,
  },
  composerStatusStart: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  composerSigilPill: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  composerSigilText: {
    fontSize: 13.5,
    lineHeight: 16,
    fontWeight: '700',
    includeFontPadding: false,
  },
  composerStatusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    height: 28,
    paddingHorizontal: 10,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchSheet: {
    flex: 1,
  },
  searchSheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  searchInputWrap: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  searchInputField: {
    flex: 1,
    fontSize: 14.5,
    paddingVertical: 0,
  },
  searchResultRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 13,
  },
  contextTray: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingBottom: 6,
  },
  contextTrayChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingLeft: 8,
    paddingRight: 6,
    paddingVertical: 5,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  composerInner: {
    position: 'relative',
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  composerInputWrap: {
    flexDirection: 'row',
    alignItems: 'stretch',
    minWidth: 0,
  },
  composerPasteWrap: {
    flex: 1,
    flexDirection: 'row',
    minWidth: 0,
  },
  composerControlsRow: {
    position: 'absolute',
    left: 10,
    right: 10,
    bottom: 8,
    height: 34,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  composerTrailingControls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  composerControlSpacer: {
    width: 1,
    height: 1,
  },
  measureText: {
    position: 'absolute',
    top: 0,
    opacity: 0,
  },
  attachBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  mentionBtnText: {
    fontSize: 15,
    lineHeight: 18,
    fontWeight: '700',
    includeFontPadding: false,
  },
  input: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 2,
  },
  sendCircle: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  steerPill: {
    height: 34,
    minWidth: 50,
    paddingHorizontal: 11,
    borderRadius: 17,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  steerPillText: {
    fontSize: 12.5,
    lineHeight: 16,
    fontWeight: '600',
    includeFontPadding: false,
  },
  sheetBackdrop: {
    flex: 1,
    backgroundColor: MOBILE_OVERLAY_COLORS.scrim,
    justifyContent: 'flex-end',
    padding: 16,
  },
});
