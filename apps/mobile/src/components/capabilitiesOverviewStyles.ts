import { Platform, StyleSheet } from 'react-native';

export const capabilitiesOverviewStyles = StyleSheet.create({
  screen: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 18,
    paddingTop: Platform.OS === 'ios' ? 18 : 20,
    paddingBottom: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  segTrack: {
    flexDirection: 'row',
    padding: 3,
  },
  segBtn: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 7,
  },
  noticeInline: {
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 12,
  },
  catalogErrorCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  retryPill: {
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  contentWrap: {
    gap: 14,
  },
  body: {
    padding: 16,
    gap: 14,
    paddingBottom: 40,
  },
  centerBox: {
    alignItems: 'center',
    paddingVertical: 56,
  },
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 18,
    overflow: 'hidden',
  },
  itemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 13,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  bindPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 4,
  },
  detailPreview: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  companionWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  companionChip: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  foldRow: {
    alignItems: 'center',
    paddingVertical: 11,
  },
});
