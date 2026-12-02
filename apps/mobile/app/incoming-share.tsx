import { tMobile } from '../src/i18n';
import { useMemo, useState, useSyncExternalStore } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import * as FileSystem from 'expo-file-system';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { Reicon } from '../src/components/Reicon';
import { useAdaptiveLayout } from '../src/components/ResponsiveLayout';
import { useHostSessionStore, useRosterStore } from '../src/stores/remoteStores';
import { canChatWithBot } from '../src/features/security/aclPermissions';
import {
  clearIncomingShareBatch,
  formatIncomingShareText,
  getIncomingShareBatch,
  selectIncomingShareBot,
  subscribeIncomingShare,
} from '../src/features/share/incomingShareStore';
import { useMobileTheme } from '../src/theme/ThemeProvider';

/**
 * Incoming OS share destination chooser (P2-1).
 * Purely selects a writable BOT destination and hands the batch over to the
 * BOT composer's existing E2EE chunked attachment uploader.
 */
export default function IncomingShareScreen() {
  const router = useRouter();
  const adaptive = useAdaptiveLayout();
  const { theme } = useMobileTheme();
  const { language, activeHost, effectiveAcl } = useHostSessionStore(
    useShallow((s) => ({ language: s.language, activeHost: s.activeHost, effectiveAcl: s.effectiveAcl })),
  );
  const bots = useRosterStore((s) => s.bots);
  const batch = useSyncExternalStore(subscribeIncomingShare, getIncomingShareBatch, getIncomingShareBatch);
  const [query, setQuery] = useState('');

  const filteredBots = useMemo(() => {
    const q = query.trim().toLowerCase();
    return bots.filter((bot) => {
      if (!canChatWithBot(effectiveAcl, bot.id)) return false;
      if (!q) return true;
      return bot.name.toLowerCase().includes(q) || (bot.workspaceLabel ?? '').toLowerCase().includes(q);
    });
  }, [bots, effectiveAcl, query]);

  const previewText = batch ? formatIncomingShareText(batch) : '';

  async function handleCancel() {
    const removed = clearIncomingShareBatch(batch?.id);
    if (removed?.files.length) {
      await Promise.all(
        removed.files
          .map((f) => f.isolatedDir)
          .filter((dir): dir is string => Boolean(dir))
          .map((dir) => FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => {})),
      );
    }
    if (router.canGoBack()) router.back();
    else router.replace('/(tabs)/bots');
  }

  function handleSelectBot(botId: string) {
    if (!batch) return;
    if (selectIncomingShareBot(batch.id, botId)) {
      router.replace(`/bots/${encodeURIComponent(botId)}`);
    }
  }

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: theme.colors.background }]} testID="incomingShare.screen">
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <Pressable onPress={() => void handleCancel()} hitSlop={8} testID="incomingShare.cancel">
          <Reicon name="x" color={theme.colors.text} size={18} />
        </Pressable>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '600' }}>
          {tMobile(language, 'mobile.workspace.shareToBot')}
        </Text>
        <View style={{ width: 24 }} />
      </View>

      {!batch ? (
        <View style={styles.emptyWrap}>
          <Text style={{ color: theme.colors.muted, fontSize: 14 }}>
            {tMobile(language, 'mobile.workspace.noSharedContentWaiting')}
          </Text>
        </View>
      ) : (
        <ScrollView
          contentContainerStyle={[
            styles.content,
            {
              width: '100%',
              maxWidth: adaptive.isWide ? 600 : undefined,
              alignSelf: 'center',
              paddingHorizontal: adaptive.horizontalPadding,
            },
          ]}
        >
          <View
            style={[styles.previewCard, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
            testID="incomingShare.preview"
          >
            {previewText ? (
              <Text style={{ color: theme.colors.text, fontSize: 14, lineHeight: 20 }} numberOfLines={4}>
                {previewText}
              </Text>
            ) : null}
            {batch.files.length > 0 ? (
              <View style={styles.fileChipRow}>
                {batch.files.map((file) => (
                  <View
                    key={file.id}
                    style={[styles.fileChip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                  >
                    <Reicon name="fileText" color={theme.colors.muted} size={13} boxSize={16} />
                    <Text style={{ color: theme.colors.text, fontSize: 12.5, maxWidth: 200 }} numberOfLines={1}>
                      {file.name}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </View>

          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={tMobile(language, 'mobile.workspace.searchBot')}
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

          <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
            {activeHost
              ? `${activeHost.hostName} · ${tMobile(language, 'mobile.workspace.chooseDestinationBot')}`
              : tMobile(language, 'mobile.workspace.pairAndConnectAMac')}
          </Text>

          <View style={[styles.listCard, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
            {filteredBots.length === 0 ? (
              <Text style={{ color: theme.colors.muted, fontSize: 13.5, padding: 16 }}>
                {tMobile(language, 'mobile.workspace.noWritableBotsAvailable')}
              </Text>
            ) : (
              filteredBots.map((bot, idx) => (
                <Pressable
                  key={bot.id}
                  onPress={() => handleSelectBot(bot.id)}
                  style={[
                    styles.botRow,
                    {
                      borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                      borderTopColor: theme.colors.border,
                    },
                  ]}
                  testID={`incomingShare.bot.${bot.id}`}
                >
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }} numberOfLines={1}>
                      {bot.name}
                    </Text>
                    {bot.workspaceLabel && bot.workspaceLabel !== bot.id ? (
                      <Text style={{ color: theme.colors.muted, fontSize: 12, marginTop: 2 }} numberOfLines={1}>
                        {bot.workspaceLabel}
                      </Text>
                    ) : null}
                  </View>
                  <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
                </Pressable>
              ))
            )}
          </View>
        </ScrollView>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  emptyWrap: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  content: { padding: 16, gap: 16 },
  previewCard: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, padding: 16, gap: 10 },
  fileChipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  fileChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  searchInput: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 10,
    fontSize: 14,
  },
  listCard: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 16, overflow: 'hidden' },
  botRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 12,
  },
});
