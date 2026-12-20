import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Reicon } from '../../components/Reicon';
import { SafeModal } from '../../components/SafeModal';
import { tMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../theme/tokens';
import type { MobileProjectConversationSummary } from './projectClient';

function formatConvTime(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) {
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function MobileProjectConversationsSheet(props: {
  visible: boolean;
  theme: MobileTheme;
  language: MobileLanguage;
  conversations: readonly MobileProjectConversationSummary[];
  activeSessionId?: string;
  canCreateNewChat: boolean;
  onSelectConversation: (conv: MobileProjectConversationSummary) => void;
  onCreateNewChat: () => void;
  onClose: () => void;
}) {
  const { theme, language } = props;
  const c = theme.colors;

  return (
    <SafeModal visible={props.visible} transparent animationType="fade" onRequestClose={props.onClose}>
      <View style={[styles.backdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={props.onClose} />
        <View
          style={[
            styles.card,
            {
              backgroundColor: c.surfaceL3,
              borderColor: c.fieldBorder,
              shadowColor: MOBILE_OVERLAY_COLORS.shadow,
            },
          ]}
        >
          <View style={[styles.header, { borderBottomColor: c.border }]}>
            <Text style={[styles.title, { color: c.text }]}>
              {tMobile(language, 'mobile.projects.historyTitle')}
            </Text>
            <View style={styles.headerActions}>
              {props.canCreateNewChat ? (
                <Pressable
                  onPress={() => {
                    props.onClose();
                    props.onCreateNewChat();
                  }}
                  style={[styles.newBtn, { backgroundColor: c.ctaNeutral }]}
                  testID="projectHistory.newChat"
                >
                  <Reicon name="plus" color={c.onCtaNeutral} size={13} boxSize={16} />
                  <Text style={[styles.newBtnText, { color: c.onCtaNeutral }]}>
                    {tMobile(language, 'mobile.projects.newChat')}
                  </Text>
                </Pressable>
              ) : null}
              <Pressable onPress={props.onClose} hitSlop={8} style={styles.closeBtn}>
                <Reicon name="x" color={c.muted} size={16} boxSize={20} />
              </Pressable>
            </View>
          </View>

          {props.conversations.length === 0 ? (
            <Text style={[styles.empty, { color: c.muted }]}>
              {tMobile(language, 'mobile.projects.noConversations')}
            </Text>
          ) : (
            <ScrollView style={styles.list} contentContainerStyle={styles.listPad}>
              {props.conversations.map((conv) => {
                const active = props.activeSessionId === conv.sessionId;
                return (
                  <Pressable
                    key={conv.sessionId}
                    onPress={() => {
                      props.onSelectConversation(conv);
                      props.onClose();
                    }}
                    style={[
                      styles.row,
                      {
                        backgroundColor: active ? c.selected : c.surfaceL2,
                        borderColor: c.border,
                      },
                    ]}
                    testID={`projectHistory.row.${conv.sessionId}`}
                  >
                    <Reicon
                      name={conv.kind === 'group' ? 'users' : 'bots'}
                      color={active ? c.text : c.textSecondary}
                      size={15}
                      boxSize={20}
                    />
                    <View style={styles.rowBody}>
                      <Text style={[styles.rowTitle, { color: c.text }]} numberOfLines={1}>
                        {conv.title}
                      </Text>
                      <Text style={[styles.rowMeta, { color: c.muted }]} numberOfLines={1}>
                        {conv.entityName}
                        {conv.messageCount > 0 ? ` · ${conv.messageCount}` : ''}
                        {conv.hasHandoffSummary ? ` · ${tMobile(language, 'mobile.projects.rolloverShort')}` : ''}
                      </Text>
                    </View>
                    <Text style={[styles.timeText, { color: c.muted }]}>{formatConvTime(conv.updatedAt)}</Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          )}
        </View>
      </View>
    </SafeModal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end' },
  card: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    maxHeight: '76%',
    paddingBottom: 24,
    shadowOffset: { width: 0, height: -4 },
    shadowOpacity: 0.14,
    shadowRadius: 16,
    elevation: 10,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  title: { fontSize: 16, fontWeight: '600' },
  headerActions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  newBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
  },
  newBtnText: { fontSize: 12, fontWeight: '600' },
  closeBtn: { padding: 4 },
  empty: { paddingHorizontal: 18, paddingVertical: 28, fontSize: 13, textAlign: 'center' },
  list: { maxHeight: 460 },
  listPad: { padding: 12, gap: 8 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 11,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  rowBody: { flex: 1, minWidth: 0, gap: 2 },
  rowTitle: { fontSize: 14, fontWeight: '500' },
  rowMeta: { fontSize: 12 },
  timeText: { fontSize: 11, fontVariant: ['tabular-nums'] },
});
