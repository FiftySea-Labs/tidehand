import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { SafeAreaProvider, SafeAreaView, initialWindowMetrics } from 'react-native-safe-area-context';
import type { EffectiveAclView } from '@tidehand/remote-protocol';
import type { MobileBotSummary } from '../features/bots/botChatStore';
import { formatLibraryBytes, type MobileLibraryItem } from '../features/library/libraryClient';
import { canStageLibraryToBot, formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { MobileBotAvatar } from './EntityAvatar';
import { Reicon } from './Reicon';
import { SafeModal, useRetainedModalValue } from './SafeModal';

/**
 * Target BOT chooser sheet for "Continue with BOT" from Mobile Library.
 * Calls `library.stageToTarget` on the Mac host and returns the staged attachment
 * so the caller hands it off to the BOT composer draft without auto-sending.
 */
export function LibrarySendToBotModal(props: {
  item: MobileLibraryItem | null;
  language: MobileLanguage;
  bots: readonly MobileBotSummary[];
  effectiveAcl: EffectiveAclView | null;
  hostCapabilities: ReadonlySet<string>;
  onConfirm: (params: {
    item: MobileLibraryItem;
    targetBotId: string;
    sessionMode: 'current' | 'new';
    note: string;
  }) => Promise<void>;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const [item, clearRetainedItem] = useRetainedModalValue(props.item);
  const [query, setQuery] = useState('');
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [sessionMode, setSessionMode] = useState<'current' | 'new'>('current');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const writableBots = useMemo(
    () =>
      props.bots.filter(
        (bot) => !bot.archived && canStageLibraryToBot(props.effectiveAcl, bot.id, props.hostCapabilities),
      ),
    [props.bots, props.effectiveAcl, props.hostCapabilities],
  );

  const filteredBots = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return writableBots;
    return writableBots.filter(
      (bot) => bot.name.toLowerCase().includes(q) || (bot.summary ?? bot.role ?? '').toLowerCase().includes(q),
    );
  }, [writableBots, query]);

  useEffect(() => {
    if (!props.item) {
      setQuery('');
      setNote('');
      setSessionMode('current');
      setSubmitting(false);
      setErrorText(null);
      return;
    }
    const sourceBotId = props.item.provenance.sourceKind === 'bot' ? props.item.provenance.sourceId : undefined;
    const preferred =
      (sourceBotId && writableBots.find((b) => b.id === sourceBotId)?.id) || writableBots[0]?.id || null;
    setSelectedBotId(preferred);
    setErrorText(null);
  }, [props.item, writableBots]);

  async function handleConfirm() {
    if (!item || !selectedBotId || submitting) return;
    if (Platform.OS === 'ios') {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
    }
    setSubmitting(true);
    setErrorText(null);
    try {
      await props.onConfirm({
        item,
        targetBotId: selectedBotId,
        sessionMode,
        note: note.trim(),
      });
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
      setSubmitting(false);
    }
  }

  const isIosSheet = Platform.OS === 'ios';

  return (
    <SafeModal
      visible={Boolean(props.item)}
      animationType="slide"
      presentationStyle={isIosSheet ? 'pageSheet' : 'fullScreen'}
      onRequestClose={props.onClose}
      onDismiss={clearRetainedItem}
    >
      <SafeAreaProvider initialMetrics={initialWindowMetrics}>
        <SafeAreaView
          style={[styles.screen, { backgroundColor: theme.colors.background }]}
          edges={isIosSheet ? ['bottom'] : ['top', 'bottom']}
          testID="library.sendModal"
        >
          {isIosSheet ? (
            <View style={styles.grabberWrap}>
              <View style={[styles.grabber, { backgroundColor: theme.colors.border }]} />
            </View>
          ) : null}

          <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
            <Pressable onPress={props.onClose} hitSlop={10} style={styles.iconBtn} disabled={submitting}>
              <Reicon name="x" color={theme.colors.text} size={18} />
            </Pressable>
            <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '600', flex: 1 }} numberOfLines={1}>
              {tMobile(props.language, 'mobile.library.sendModalTitle')}
            </Text>
          </View>

          <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
            {item ? (
              <View
                style={[
                  styles.fileSummary,
                  { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                ]}
              >
                <Reicon name="fileText" color={theme.colors.textSecondary} size={18} boxSize={24} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600' }} numberOfLines={1}>
                    {item.name}
                  </Text>
                  <Text style={{ color: theme.colors.muted, fontSize: 12, marginTop: 2 }} numberOfLines={1}>
                    {item.provenance.sourceName} · {formatLibraryBytes(item.bytes)}
                  </Text>
                </View>
              </View>
            ) : null}

            <Text style={{ color: theme.colors.muted, fontSize: 12.5, lineHeight: 18 }}>
              {tMobile(props.language, 'mobile.library.sendModalHint')}
            </Text>

            {errorText ? (
              <View style={[styles.errorBanner, { backgroundColor: theme.colors.dangerBg }]}>
                <Text style={{ color: theme.colors.dangerFg, fontSize: 13 }}>{errorText}</Text>
              </View>
            ) : null}

            <View style={{ gap: 8 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.library.conversationMode')}
              </Text>
              <View style={[styles.segBar, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}>
                {(['current', 'new'] as const).map((mode) => {
                  const active = sessionMode === mode;
                  return (
                    <Pressable
                      key={mode}
                      onPress={() => setSessionMode(mode)}
                      style={[
                        styles.segBtn,
                        {
                          backgroundColor: active ? theme.colors.surface : 'transparent',
                          borderRadius: theme.radius.pill,
                        },
                      ]}
                      testID={`library.sendMode.${mode}`}
                    >
                      <Text
                        style={{
                          color: active ? theme.colors.text : theme.colors.muted,
                          fontSize: 13,
                          fontWeight: active ? '600' : '500',
                        }}
                      >
                        {tMobile(
                          props.language,
                          mode === 'current' ? 'mobile.library.conversationLatest' : 'mobile.library.conversationNew',
                        )}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={{ gap: 8 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.library.optionalPrompt')}
              </Text>
              <TextInput
                value={note}
                onChangeText={setNote}
                multiline
                numberOfLines={2}
                placeholder={tMobile(props.language, 'mobile.library.optionalPromptPlaceholder')}
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.noteInput,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.fieldBorder,
                    color: theme.colors.text,
                  },
                ]}
                testID="library.sendNoteInput"
              />
            </View>

            <View style={{ gap: 10 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.library.targetBot')}
              </Text>

              {writableBots.length > 5 ? (
                <TextInput
                  value={query}
                  onChangeText={setQuery}
                  placeholder={tMobile(props.language, 'mobile.library.searchBot')}
                  placeholderTextColor={theme.colors.muted}
                  style={[
                    styles.searchInput,
                    {
                      backgroundColor: theme.colors.surface,
                      borderColor: theme.colors.fieldBorder,
                      color: theme.colors.text,
                    },
                  ]}
                />
              ) : null}

              <View
                style={[styles.botList, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
              >
                {filteredBots.length === 0 ? (
                  <Text style={{ color: theme.colors.muted, fontSize: 13.5, padding: 16 }}>
                    {tMobile(props.language, 'mobile.library.noWritableBots')}
                  </Text>
                ) : (
                  filteredBots.map((bot, idx) => {
                    const selected = selectedBotId === bot.id;
                    return (
                      <Pressable
                        key={bot.id}
                        onPress={() => setSelectedBotId(bot.id)}
                        style={[
                          styles.botRow,
                          {
                            backgroundColor: selected ? theme.colors.selected : 'transparent',
                            borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                            borderTopColor: theme.colors.border,
                          },
                        ]}
                        testID={`library.sendBot.${bot.id}`}
                      >
                        <MobileBotAvatar bot={bot} size={34} cutoutColor={theme.colors.surface} />
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text
                            style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600' }}
                            numberOfLines={1}
                          >
                            {bot.name}
                          </Text>
                          {bot.summary || bot.role ? (
                            <Text style={{ color: theme.colors.muted, fontSize: 12, marginTop: 1 }} numberOfLines={1}>
                              {bot.summary ?? bot.role}
                            </Text>
                          ) : null}
                        </View>
                        {selected ? <Reicon name="check" color={theme.colors.accent} size={16} boxSize={20} /> : null}
                      </Pressable>
                    );
                  })
                )}
              </View>
            </View>
          </ScrollView>

          <View
            style={[styles.footer, { borderTopColor: theme.colors.border, backgroundColor: theme.colors.background }]}
          >
            <Pressable
              disabled={!selectedBotId || submitting}
              onPress={() => void handleConfirm()}
              style={[
                styles.confirmBtn,
                {
                  backgroundColor: !selectedBotId || submitting ? theme.colors.quiet : theme.colors.action,
                  borderRadius: theme.radius.pill,
                },
              ]}
              testID="library.sendConfirmButton"
            >
              {submitting ? (
                <ActivityIndicator size="small" color={theme.colors.onAction} />
              ) : (
                <Reicon
                  name="send"
                  color={!selectedBotId ? theme.colors.muted : theme.colors.onAction}
                  size={15}
                  boxSize={18}
                />
              )}
              <Text
                style={{
                  color: !selectedBotId ? theme.colors.muted : theme.colors.onAction,
                  fontSize: 15,
                  fontWeight: '600',
                }}
              >
                {submitting
                  ? tMobile(props.language, 'mobile.library.staging')
                  : tMobile(props.language, 'mobile.library.sendConfirm')}
              </Text>
            </Pressable>
          </View>
        </SafeAreaView>
      </SafeAreaProvider>
    </SafeModal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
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
  content: { padding: 16, gap: 16, paddingBottom: 32 },
  fileSummary: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
  },
  errorBanner: { paddingHorizontal: 14, paddingVertical: 10, borderRadius: 12 },
  segBar: { flexDirection: 'row', padding: 3, gap: 4 },
  segBtn: { flex: 1, paddingVertical: 8, alignItems: 'center', justifyContent: 'center' },
  noteInput: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 14,
    minHeight: 64,
    textAlignVertical: 'top',
  },
  searchInput: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 9,
    fontSize: 14,
  },
  botList: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 18,
    overflow: 'hidden',
  },
  botRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  footer: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  confirmBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 13,
  },
});
