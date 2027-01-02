import type { MemoryReadReceipt } from '@tidehand/remote-protocol';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { MobileMemoryItem } from '../features/bots/controlAndInsightsStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { useModalStepBack } from '../features/navigation/useModalStepBack';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';

function addDaysLocalIso(days: number): string {
  const target = new Date(Date.now() + days * 86_400_000);
  const year = target.getFullYear();
  const month = String(target.getMonth() + 1).padStart(2, '0');
  const day = String(target.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export type MobileMemoryReceiptSheetRequest =
  | { kind: 'reads'; botId: string; reads: readonly MemoryReadReceipt[] }
  | { kind: 'edit_by_id'; botId: string; memoryId: string };

/**
 * Calm L1 single-line footer trigger on settled BOT assistant messages showing
 * how many memories were referenced during the turn. Mounts zero modals per row;
 * tapping delegates to the screen-level `MobileMemoryReceiptSheet`.
 */
export function MemoryReadsFooter(props: {
  reads: readonly MemoryReadReceipt[];
  language: MobileLanguage;
  onPress: (reads: readonly MemoryReadReceipt[]) => void;
}) {
  const { theme } = useMobileTheme();
  if (!props.reads.length) return null;

  const label =
    props.reads.length === 1
      ? tMobile(props.language, 'mobile.bots.memoryReadsSingle')
      : tMobile(props.language, 'mobile.bots.memoryReadsMany', { count: props.reads.length });

  return (
    <Pressable
      onPress={() => props.onPress(props.reads)}
      accessibilityRole="button"
      testID="memoryReadsFooter.trigger"
      style={({ pressed }) => [styles.triggerRow, pressed ? { backgroundColor: theme.colors.quiet } : null]}
      hitSlop={6}
    >
      <Reicon name="sparkles" color={theme.colors.muted} size={13} boxSize={16} />
      <Text style={[styles.triggerText, { color: theme.colors.textSecondary }]} numberOfLines={1}>
        {label}
      </Text>
      <Reicon name="chevronRight" color={theme.colors.muted} size={13} boxSize={16} />
    </Pressable>
  );
}

/**
 * Unified single-SafeModal bottom sheet shared by `MemoryReadsFooter` (list ->
 * in-place edit) and `AppliedActionList` `save_memory` write receipts (direct
 * in-place edit). Switching between `'list'` and `'edit'` occurs inside one
 * mounted modal so iOS never stacks two native modals concurrently.
 */
export function MobileMemoryReceiptSheet(props: {
  request: MobileMemoryReceiptSheetRequest | null;
  language: MobileLanguage;
  canManage: boolean;
  memoryLifecycleSupported?: boolean;
  onClose: () => void;
  onDismiss?: () => void;
  onGetMemory: (
    botId: string,
    id: string,
  ) => Promise<{ memory: MobileMemoryItem | null; status: 'active' | 'paused' | 'retired' | 'deleted' }>;
  onSaveMemory: (input: {
    botId: string;
    id?: string;
    expectedVersion?: number;
    text: string;
    tier?: 'essential' | 'searchable';
    pinned?: boolean;
    until?: string | null;
  }) => Promise<MobileMemoryItem | undefined>;
  onDeleteMemory: (botId: string, id: string, expectedVersion: number) => Promise<void>;
  onOpenMemoryTab?: () => void;
  onNotice?: (message: string) => void;
}) {
  const { theme } = useMobileTheme();
  const insets = useSafeAreaInsets();
  const lifecycle = props.memoryLifecycleSupported === true;

  const [retainedRequest, setRetainedRequest] = useState<MobileMemoryReceiptSheetRequest | null>(props.request);
  const [viewMode, setViewMode] = useState<'list' | 'edit'>('list');
  const [loadingMemoryId, setLoadingMemoryId] = useState<string | null>(null);
  const [editingMemory, setEditingMemory] = useState<MobileMemoryItem | null>(null);
  const [draftText, setDraftText] = useState('');
  const [draftTier, setDraftTier] = useState<'essential' | 'searchable'>('essential');
  const [draftPinned, setDraftPinned] = useState(false);
  const [draftUntil, setDraftUntil] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);
  const pendingAfterDismissRef = useRef<(() => void) | null>(null);
  const loadSeqRef = useRef(0);

  const visible = props.request !== null;
  const activeRequest = props.request ?? retainedRequest;

  useEffect(() => {
    if (!props.request) return;
    setRetainedRequest(props.request);
    setFeedback(null);
    setConfirmDelete(false);
    setBusy(false);

    if (props.request.kind === 'reads') {
      setViewMode('list');
      setEditingMemory(null);
      setLoadingMemoryId(null);
      return;
    }

    // Direct open for `save_memory` write receipt.
    setViewMode('edit');
    setEditingMemory(null);
    const { botId, memoryId } = props.request;
    const seq = ++loadSeqRef.current;
    setLoadingMemoryId(memoryId);
    void props
      .onGetMemory(botId, memoryId)
      .then((res) => {
        if (loadSeqRef.current !== seq) return;
        if (res.status === 'deleted' || !res.memory) {
          props.onNotice?.(tMobile(props.language, 'mobile.bots.memoryUnavailable'));
          props.onClose();
          return;
        }
        hydrateEditor(res.memory);
      })
      .catch((err) => {
        if (loadSeqRef.current !== seq) return;
        const msg =
          formatRemoteErrorMessage(err, props.language) || tMobile(props.language, 'mobile.bots.memoryLoadFailed');
        setFeedback({ text: msg, tone: 'error' });
      })
      .finally(() => {
        if (loadSeqRef.current === seq) setLoadingMemoryId(null);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.request]);

  function hydrateEditor(memory: MobileMemoryItem) {
    setEditingMemory(memory);
    setDraftText(memory.text);
    setDraftTier(memory.tier === 'searchable' ? 'searchable' : 'essential');
    setDraftPinned(Boolean(memory.pinned));
    setDraftUntil(memory.until ?? null);
    setConfirmDelete(false);
    setFeedback(null);
    setViewMode('edit');
  }

  function handleDismiss() {
    setRetainedRequest(null);
    setEditingMemory(null);
    setLoadingMemoryId(null);
    setFeedback(null);
    const queued = pendingAfterDismissRef.current;
    pendingAfterDismissRef.current = null;
    queued?.();
    props.onDismiss?.();
  }

  function formatReadMeta(item: MemoryReadReceipt): string {
    const parts: string[] = [
      item.source === 'search' || item.source === 'list'
        ? tMobile(props.language, 'mobile.bots.memoryReadsSearched')
        : tMobile(props.language, 'mobile.bots.memoryReadsAlwaysOn'),
    ];
    if (item.pinned) parts.push(tMobile(props.language, 'mobile.bots.memoryReadsPinned'));
    if (item.until) parts.push(tMobile(props.language, 'mobile.bots.memoryReadsUntil', { date: item.until }));
    return parts.join(' · ');
  }

  async function handleSelectReadItem(item: MemoryReadReceipt) {
    if (!props.canManage || !activeRequest || loadingMemoryId) return;
    const seq = ++loadSeqRef.current;
    setLoadingMemoryId(item.memoryId);
    setFeedback(null);
    try {
      const res = await props.onGetMemory(activeRequest.botId, item.memoryId);
      if (loadSeqRef.current !== seq) return;
      if (res.status === 'deleted' || !res.memory) {
        setFeedback({ text: tMobile(props.language, 'mobile.bots.memoryUnavailable'), tone: 'info' });
        return;
      }
      hydrateEditor(res.memory);
    } catch (err) {
      if (loadSeqRef.current !== seq) return;
      const msg =
        formatRemoteErrorMessage(err, props.language) || tMobile(props.language, 'mobile.bots.memoryLoadFailed');
      setFeedback({ text: msg, tone: 'error' });
    } finally {
      if (loadSeqRef.current === seq) setLoadingMemoryId(null);
    }
  }

  async function handleSave() {
    if (!editingMemory || !activeRequest || busy || !draftText.trim()) return;
    setBusy(true);
    setFeedback(null);
    try {
      await props.onSaveMemory({
        botId: activeRequest.botId,
        id: editingMemory.id,
        expectedVersion: editingMemory.version,
        text: draftText.trim(),
        tier: draftTier,
        ...(lifecycle ? { pinned: draftPinned, until: draftUntil } : {}),
      });
      props.onNotice?.(tMobile(props.language, 'mobile.bots.memorySavedNotice'));
      props.onClose();
    } catch (err) {
      setFeedback({ text: formatRemoteErrorMessage(err, props.language), tone: 'error' });
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    if (!editingMemory || !activeRequest || busy) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      await props.onDeleteMemory(activeRequest.botId, editingMemory.id, editingMemory.version);
      props.onNotice?.(tMobile(props.language, 'mobile.bots.memoryDeletedNotice'));
      props.onClose();
    } catch (err) {
      setFeedback({ text: formatRemoteErrorMessage(err, props.language), tone: 'error' });
    } finally {
      setBusy(false);
    }
  }

  function handleOpenMemoryTab() {
    if (!props.onOpenMemoryTab) return;
    pendingAfterDismissRef.current = props.onOpenMemoryTab;
    props.onClose();
  }

  const canGoBackToList = activeRequest?.kind === 'reads' && viewMode === 'edit';
  const handleStepBackToList = () => {
    setViewMode('list');
    setEditingMemory(null);
    setConfirmDelete(false);
    setFeedback(null);
  };
  const handleMemorySheetRequestClose = useModalStepBack({
    canStepBack: canGoBackToList,
    onStepBack: handleStepBackToList,
    onClose: props.onClose,
    busy,
  });
  const reads = activeRequest?.kind === 'reads' ? activeRequest.reads : [];
  const headerTitle =
    viewMode === 'edit'
      ? tMobile(props.language, 'mobile.bots.memoryEditTitle')
      : tMobile(props.language, 'mobile.bots.memoryReadsSheetTitle');

  return (
    <KeyboardAwareBottomSheet
      visible={visible}
      onClose={props.onClose}
      onRequestClose={handleMemorySheetRequestClose}
      onDismiss={handleDismiss}
      maxHeightRatio={0.78}
      maxWidth={560}
      testID="memoryReceiptSheet"
    >
      <View style={styles.container}>
        <View style={styles.grabberWrap}>
          <View style={[styles.grabber, { backgroundColor: theme.colors.border }]} />
        </View>

        <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
          <View style={styles.headerLeading}>
            {canGoBackToList ? (
              <Pressable
                onPress={() => {
                  setViewMode('list');
                  setEditingMemory(null);
                  setConfirmDelete(false);
                  setFeedback(null);
                }}
                accessibilityRole="button"
                accessibilityLabel={tMobile(props.language, 'common.action.back')}
                style={[styles.iconBtn, { backgroundColor: theme.colors.quiet }]}
                hitSlop={8}
              >
                <Reicon name="back" color={theme.colors.textSecondary} size={16} boxSize={20} />
              </Pressable>
            ) : null}
            <Text style={[styles.title, { color: theme.colors.text }]} numberOfLines={1}>
              {headerTitle}
            </Text>
          </View>
          <Pressable
            onPress={props.onClose}
            accessibilityRole="button"
            accessibilityLabel={tMobile(props.language, 'common.action.close')}
            style={[styles.iconBtn, { backgroundColor: theme.colors.quiet }]}
            hitSlop={8}
          >
            <Reicon name="x" color={theme.colors.textSecondary} size={16} boxSize={20} />
          </Pressable>
        </View>

        {feedback ? (
          <View
            style={[
              styles.feedbackBar,
              {
                backgroundColor: feedback.tone === 'error' ? theme.colors.dangerBg : theme.colors.quiet,
                borderBottomColor: theme.colors.border,
              },
            ]}
          >
            <Text
              style={{
                color: feedback.tone === 'error' ? theme.colors.dangerFg : theme.colors.textSecondary,
                fontSize: 12.5,
                lineHeight: 18,
              }}
            >
              {feedback.text}
            </Text>
          </View>
        ) : null}

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={[styles.scrollContent, { paddingBottom: Math.max(20, insets.bottom + 14) }]}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {viewMode === 'list' ? (
            <View style={styles.listWrap}>
              {reads.map((item, idx) => {
                const isRowLoading = loadingMemoryId === item.memoryId;
                return (
                  <Pressable
                    key={item.memoryId}
                    disabled={!props.canManage || Boolean(loadingMemoryId)}
                    onPress={() => void handleSelectReadItem(item)}
                    testID={`memoryReadItem.${item.memoryId}`}
                    style={({ pressed }) => [
                      styles.readItem,
                      idx > 0
                        ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border }
                        : null,
                      pressed && props.canManage ? { backgroundColor: theme.colors.quiet } : null,
                    ]}
                  >
                    <View style={styles.readItemBody}>
                      <Text style={[styles.readPreview, { color: theme.colors.text }]} numberOfLines={3}>
                        {item.preview}
                      </Text>
                      <Text style={[styles.readMeta, { color: theme.colors.muted }]} numberOfLines={1}>
                        {formatReadMeta(item)}
                      </Text>
                    </View>
                    {props.canManage ? (
                      isRowLoading ? (
                        <ActivityIndicator size="small" color={theme.colors.muted} />
                      ) : (
                        <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={18} />
                      )
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          ) : loadingMemoryId && !editingMemory ? (
            <View style={styles.centerSpinner}>
              <ActivityIndicator size="small" color={theme.colors.accent} />
            </View>
          ) : editingMemory ? (
            <View style={styles.editorWrap}>
              {editingMemory.status === 'retired' ? (
                <Text style={{ color: theme.colors.muted, fontSize: 12.5, lineHeight: 18 }}>
                  {tMobile(props.language, 'mobile.bots.memoryRetiredHint')}
                </Text>
              ) : null}

              <TextInput
                value={draftText}
                onChangeText={setDraftText}
                multiline
                editable={!busy}
                textAlignVertical="top"
                testID="memoryReceiptSheet.textInput"
                style={[
                  styles.textInput,
                  {
                    color: theme.colors.text,
                    backgroundColor: theme.colors.quiet,
                    borderColor: theme.colors.border,
                  },
                ]}
              />

              <View style={styles.tierRow}>
                {(['essential', 'searchable'] as const).map((tierValue) => {
                  const active = draftTier === tierValue;
                  return (
                    <Pressable
                      key={tierValue}
                      disabled={busy}
                      onPress={() => {
                        setDraftTier(tierValue);
                        if (tierValue === 'searchable') setDraftPinned(false);
                      }}
                      style={[
                        styles.tierChip,
                        {
                          backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={{
                          color: active ? theme.colors.accent : theme.colors.textSecondary,
                          fontSize: 12.5,
                          fontWeight: active ? '600' : '500',
                        }}
                      >
                        {tierValue === 'essential'
                          ? tMobile(props.language, 'mobile.bots.memoryTierEssential')
                          : tMobile(props.language, 'mobile.bots.memoryTierSearchable')}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {lifecycle ? (
                <>
                  <View style={styles.pinRow}>
                    <Text style={{ color: theme.colors.text, fontSize: 13.5, flex: 1 }}>
                      {tMobile(props.language, 'mobile.bots.memoryPinLabel')}
                    </Text>
                    <Switch
                      value={draftPinned}
                      disabled={busy}
                      onValueChange={(next) => {
                        setDraftPinned(next);
                        if (next) setDraftTier('essential');
                      }}
                      trackColor={{ false: theme.colors.quiet, true: theme.colors.accent }}
                    />
                  </View>

                  <View style={styles.expiryRow}>
                    {(
                      [
                        [null, tMobile(props.language, 'mobile.bots.memoryExpiryClear')],
                        [addDaysLocalIso(7), '+7d'],
                        [addDaysLocalIso(30), '+30d'],
                      ] as Array<[string | null, string]>
                    ).map(([value, label]) => {
                      const active = (draftUntil ?? null) === value;
                      return (
                        <Pressable
                          key={label}
                          disabled={busy}
                          onPress={() => setDraftUntil(value)}
                          style={[
                            styles.expiryChip,
                            {
                              backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                              borderColor: active ? theme.colors.accent : theme.colors.border,
                            },
                          ]}
                        >
                          <Text
                            style={{
                              color: active ? theme.colors.accent : theme.colors.textSecondary,
                              fontSize: 12,
                              fontWeight: active ? '600' : '500',
                            }}
                          >
                            {label}
                          </Text>
                        </Pressable>
                      );
                    })}
                    {draftUntil ? (
                      <Text style={{ color: theme.colors.muted, fontSize: 12, marginLeft: 'auto' }}>
                        {tMobile(props.language, 'mobile.bots.memoryReadsUntil', { date: draftUntil })}
                      </Text>
                    ) : null}
                  </View>
                </>
              ) : null}

              <View style={styles.editorActions}>
                <Pressable
                  disabled={busy || !draftText.trim()}
                  onPress={() => void handleSave()}
                  testID="memoryReceiptSheet.saveBtn"
                  style={[
                    styles.saveBtn,
                    {
                      backgroundColor: theme.colors.ctaNeutral,
                      opacity: busy || !draftText.trim() ? 0.5 : 1,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 14, fontWeight: '600' }}>
                    {tMobile(props.language, 'common.action.save')}
                  </Text>
                </Pressable>
              </View>

              <View style={[styles.footerLinks, { borderTopColor: theme.colors.border }]}>
                <Pressable
                  disabled={busy}
                  onPress={() => void handleDelete()}
                  testID="memoryReceiptSheet.deleteBtn"
                  hitSlop={8}
                >
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 13, fontWeight: '500' }}>
                    {confirmDelete
                      ? tMobile(props.language, 'common.action.confirm')
                      : tMobile(props.language, 'common.action.delete')}
                  </Text>
                </Pressable>

                {props.onOpenMemoryTab ? (
                  <Pressable disabled={busy} onPress={handleOpenMemoryTab} hitSlop={8}>
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 13, fontWeight: '500' }}>
                      {tMobile(props.language, 'mobile.bots.memoryOpenTab')}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          ) : null}
        </ScrollView>
      </View>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  triggerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 6,
    paddingVertical: 4,
    paddingHorizontal: 6,
    marginLeft: -6,
    borderRadius: 8,
  },
  triggerText: {
    fontSize: 12.5,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
  },
  container: {
    flexShrink: 1,
    minHeight: 160,
  },
  grabberWrap: {
    alignItems: 'center',
    paddingTop: 8,
    paddingBottom: 4,
  },
  grabber: {
    width: 36,
    height: 4,
    borderRadius: 999,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerLeading: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: 16,
    fontWeight: '600',
    lineHeight: 22,
    flex: 1,
  },
  iconBtn: {
    width: 28,
    height: 28,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  feedbackBar: {
    paddingHorizontal: 20,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  scroll: {
    flexShrink: 1,
  },
  scrollContent: {
    paddingHorizontal: 20,
    paddingTop: 8,
  },
  listWrap: {
    gap: 2,
  },
  readItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 12,
    paddingHorizontal: 4,
    borderRadius: 8,
  },
  readItemBody: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  readPreview: {
    fontSize: 13.5,
    lineHeight: 19,
  },
  readMeta: {
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
  centerSpinner: {
    paddingVertical: 32,
    alignItems: 'center',
  },
  editorWrap: {
    gap: 14,
    paddingTop: 8,
  },
  textInput: {
    minHeight: 108,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    lineHeight: 20,
  },
  tierRow: {
    flexDirection: 'row',
    gap: 8,
  },
  tierChip: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pinRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  expiryRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  expiryChip: {
    paddingVertical: 5,
    paddingHorizontal: 10,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  editorActions: {
    paddingTop: 2,
  },
  saveBtn: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 11,
    borderRadius: 12,
  },
  footerLinks: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
});
