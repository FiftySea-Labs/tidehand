import { StyleSheet } from 'react-native';
import { INLINE_CHIP_PADDING_VERTICAL } from '../../features/bots/inlineTextLayout';

export const richMessageContentStyles = StyleSheet.create({
  root: { gap: 10 },
  headingBlockWithTopSpace: { marginTop: 6 },
  hr: { height: StyleSheet.hairlineWidth, width: '100%', marginVertical: 4 },
  mathBlock: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  codeBlock: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  codeHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  copyBtn: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  tableWrap: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  tableScrollContent: { flexGrow: 1, minWidth: '100%' },
  tableInner: { minWidth: '100%' },
  tableRow: { flexDirection: 'row', width: '100%', borderBottomWidth: StyleSheet.hairlineWidth },
  tableCell: { paddingHorizontal: 12, paddingVertical: 9, flexShrink: 0 },
  quote: {
    borderLeftWidth: 2.5,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  list: { gap: 6 },
  listRow: { flexDirection: 'row', alignItems: 'flex-start' },
  taskBox: {
    width: 15,
    height: 15,
    borderRadius: 4,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 5,
    marginRight: 8,
  },
  inlineLinkIconWrap: {
    paddingRight: 3,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inlineChipWrap: {
    paddingHorizontal: 2,
  },
  inlineChipPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: INLINE_CHIP_PADDING_VERTICAL,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 320,
    overflow: 'hidden',
  },
});
