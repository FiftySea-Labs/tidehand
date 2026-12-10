import { useEffect, useRef, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { MobileFlowGroup, MobileFlowSummary } from '../features/flows/flowStore';
import type { MobileBotGroup, MobileSidebarItemRef, MobileSidebarPrefs } from '../features/groups/groupChatStore';
import {
  movePinnedItemInOrder,
  moveRosterItemInOrder,
  type MobilePinnedSortableItem,
  type MobileRosterEntry,
} from '../features/groups/rosterLayout';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { MOBILE_OVERLAY_COLORS } from '../theme/tokens';
import { useMobileTheme } from '../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';
import { useRetainedModalValue } from './SafeModal';

/**
 * Scrollable cross-platform row action sheet replacing Android-truncating `Alert.alert` (BUG-4).
 * Supports Pin/Unpin, moving into any number of groups, moving to Ungrouped,
 * and one-step "+ Create new group & move here".
 */
export function RosterRowActionSheet(props: {
  entry: MobileRosterEntry | null;
  language: MobileLanguage;
  pinned: boolean;
  ownerAccess: boolean;
  botGroups: readonly MobileBotGroup[];
  onTogglePin: (kind: 'bot' | 'group', id: string) => Promise<void>;
  onAssignGroup: (ref: { kind: 'bot' | 'group'; id: string }, groupId: string | null) => Promise<void>;
  onCreateGroupWithMember: (name: string, member: { kind: 'bot' | 'group'; id: string }) => Promise<void>;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const [entry, clearRetainedEntry] = useRetainedModalValue(props.entry);
  const title = entry ? (entry.kind === 'bot' ? entry.bot.name : entry.groupChat.name) : '';

  function closeAndReset() {
    setCreatingGroup(false);
    setNewGroupName('');
    setErrorText(null);
    props.onClose();
  }

  async function runAction(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setErrorText(null);
    try {
      await task();
      closeAndReset();
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  return (
    <KeyboardAwareBottomSheet visible={Boolean(props.entry)} onClose={closeAndReset} onDismiss={clearRetainedEntry}>
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }} numberOfLines={1}>
          {title}
        </Text>
        <Pressable onPress={closeAndReset} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      {errorText ? (
        <View style={[styles.errorBar, { backgroundColor: theme.colors.dangerBg }]}>
          <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5 }}>{errorText}</Text>
        </View>
      ) : null}

      <ScrollView style={{ maxHeight: 400 }}>
        {entry ? (
          <>
            <Pressable
              disabled={busy}
              onPress={() => void runAction(() => props.onTogglePin(entry.kind, entry.id))}
              style={styles.row}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <Reicon
                  name="pin"
                  filled={props.pinned}
                  color={props.pinned ? theme.colors.accent : theme.colors.muted}
                  size={16}
                  boxSize={20}
                />
                <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                  {props.pinned
                    ? tMobile(props.language, 'common.action.unpin')
                    : tMobile(props.language, 'mobile.bots.pinToTop')}
                </Text>
              </View>
              <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={16} />
            </Pressable>

            {props.ownerAccess ? (
              <>
                <View
                  style={[
                    styles.sectionLabelRow,
                    { borderTopColor: theme.colors.border, backgroundColor: theme.colors.quiet },
                  ]}
                >
                  <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.bots.moveToGroup')}
                  </Text>
                </View>

                {props.botGroups.map((grp) => {
                  const current = entry.groupId === grp.id;
                  return (
                    <Pressable
                      key={grp.id}
                      disabled={busy || current}
                      onPress={() =>
                        void runAction(() => props.onAssignGroup({ kind: entry.kind, id: entry.id }, grp.id))
                      }
                      style={[
                        styles.row,
                        { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                      ]}
                    >
                      <Text
                        style={{
                          color: current ? theme.colors.accent : theme.colors.text,
                          fontSize: 14.5,
                          fontWeight: current ? '600' : '400',
                          flex: 1,
                        }}
                        numberOfLines={1}
                      >
                        {grp.name}
                      </Text>
                      {current ? <Reicon name="check" color={theme.colors.accent} size={15} boxSize={18} /> : null}
                    </Pressable>
                  );
                })}

                {entry.groupId ? (
                  <Pressable
                    disabled={busy}
                    onPress={() => void runAction(() => props.onAssignGroup({ kind: entry.kind, id: entry.id }, null))}
                    style={[
                      styles.row,
                      { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                    ]}
                  >
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 14.5 }}>
                      {tMobile(props.language, 'mobile.bots.moveToUngrouped')}
                    </Text>
                  </Pressable>
                ) : null}

                {creatingGroup ? (
                  <View
                    style={[
                      styles.inlineCreateRow,
                      { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                    ]}
                  >
                    <TextInput
                      autoFocus
                      maxLength={40}
                      value={newGroupName}
                      onChangeText={setNewGroupName}
                      placeholder={tMobile(props.language, 'mobile.bots.newGroupName')}
                      placeholderTextColor={theme.colors.muted}
                      style={[
                        styles.input,
                        {
                          backgroundColor: theme.colors.background,
                          borderColor: theme.colors.accent,
                          color: theme.colors.text,
                        },
                      ]}
                    />
                    <Pressable
                      disabled={busy || !newGroupName.trim()}
                      onPress={() =>
                        void runAction(() =>
                          props.onCreateGroupWithMember(newGroupName.trim(), {
                            kind: entry.kind,
                            id: entry.id,
                          }),
                        )
                      }
                      style={[
                        styles.primaryPill,
                        {
                          backgroundColor: theme.colors.action,
                          opacity: busy || !newGroupName.trim() ? 0.5 : 1,
                        },
                      ]}
                    >
                      <Text style={{ color: theme.colors.onAction, fontSize: 13, fontWeight: '600' }}>
                        {tMobile(props.language, 'mobile.bots.create')}
                      </Text>
                    </Pressable>
                  </View>
                ) : (
                  <Pressable
                    onPress={() => setCreatingGroup(true)}
                    style={[
                      styles.row,
                      { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                    ]}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <Reicon name="plus" color={theme.colors.accent} size={15} boxSize={18} />
                      <Text style={{ color: theme.colors.accent, fontSize: 14.5, fontWeight: '600' }}>
                        {tMobile(props.language, 'mobile.bots.newGroupMoveHere')}
                      </Text>
                    </View>
                  </Pressable>
                )}
              </>
            ) : null}
          </>
        ) : null}
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}

/**
 * Scrollable cross-platform Flow row action sheet mirroring `RosterRowActionSheet`.
 * Supports Pin/Unpin, moving into any Flow group, moving to Ungrouped,
 * and one-step "+ New group & move here".
 */
export function FlowRowActionSheet(props: {
  flow: MobileFlowSummary | null;
  language: MobileLanguage;
  pinned: boolean;
  ownerAccess: boolean;
  supportsFlowGroups?: boolean;
  flowGroups: readonly MobileFlowGroup[];
  onTogglePin: (flowId: string) => Promise<void>;
  onAssignGroup: (flowId: string, groupId: string | null) => Promise<void>;
  onCreateGroupWithFlow: (name: string, flowId: string) => Promise<void>;
  onRestoreFlow?: (flowId: string, expectedVersion: number) => Promise<void>;
  onDeleteFlow?: (flowId: string, expectedVersion: number) => Promise<void>;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const [flow, clearRetainedFlow] = useRetainedModalValue(props.flow);

  function closeAndReset() {
    setCreatingGroup(false);
    setNewGroupName('');
    setErrorText(null);
    props.onClose();
  }

  async function runAction(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setErrorText(null);
    try {
      await task();
      closeAndReset();
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  return (
    <KeyboardAwareBottomSheet visible={Boolean(props.flow)} onClose={closeAndReset} onDismiss={clearRetainedFlow}>
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }} numberOfLines={1}>
          {flow?.name ?? ''}
        </Text>
        <Pressable onPress={closeAndReset} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      {errorText ? (
        <View style={[styles.errorBar, { backgroundColor: theme.colors.dangerBg }]}>
          <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5 }}>{errorText}</Text>
        </View>
      ) : null}

      <ScrollView style={{ maxHeight: 400 }}>
        {flow && flow.archived ? (
          <>
            {props.ownerAccess && props.onRestoreFlow ? (
              <Pressable
                testID="flowAction.restore"
                disabled={busy}
                onPress={() => void runAction(() => props.onRestoreFlow!(flow.id, flow.version))}
                style={styles.row}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <Reicon name="restore" color={theme.colors.accent} size={16} boxSize={20} />
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.flows.restoreFlow')}
                  </Text>
                </View>
              </Pressable>
            ) : null}
            {props.ownerAccess && props.onDeleteFlow ? (
              <Pressable
                testID="flowAction.delete"
                disabled={busy}
                onPress={() => {
                  Alert.alert(tMobile(props.language, 'common.action.delete'), flow.name, [
                    { text: tMobile(props.language, 'common.action.cancel'), style: 'cancel' },
                    {
                      text: tMobile(props.language, 'common.action.delete'),
                      style: 'destructive',
                      onPress: () => void runAction(() => props.onDeleteFlow!(flow.id, flow.version)),
                    },
                  ]);
                }}
                style={[styles.row, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border }]}
              >
                <Text style={{ color: theme.colors.dangerFg, fontSize: 15, fontWeight: '500' }}>
                  {tMobile(props.language, 'common.action.delete')}
                </Text>
              </Pressable>
            ) : null}
          </>
        ) : flow ? (
          <>
            <Pressable
              disabled={busy}
              onPress={() => void runAction(() => props.onTogglePin(flow.id))}
              style={styles.row}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <Reicon
                  name="pin"
                  filled={props.pinned}
                  color={props.pinned ? theme.colors.accent : theme.colors.muted}
                  size={16}
                  boxSize={20}
                />
                <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                  {props.pinned
                    ? tMobile(props.language, 'common.action.unpin')
                    : tMobile(props.language, 'mobile.bots.pinToTop')}
                </Text>
              </View>
              <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={16} />
            </Pressable>

            {props.ownerAccess && props.supportsFlowGroups !== false ? (
              <>
                <View
                  style={[
                    styles.sectionLabelRow,
                    { borderTopColor: theme.colors.border, backgroundColor: theme.colors.quiet },
                  ]}
                >
                  <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.bots.moveToGroup')}
                  </Text>
                </View>

                {props.flowGroups.map((grp) => {
                  const current = flow.groupId === grp.id;
                  return (
                    <Pressable
                      key={grp.id}
                      disabled={busy || current}
                      onPress={() => void runAction(() => props.onAssignGroup(flow.id, grp.id))}
                      style={[
                        styles.row,
                        { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                      ]}
                    >
                      <Text
                        style={{
                          color: current ? theme.colors.accent : theme.colors.text,
                          fontSize: 14.5,
                          fontWeight: current ? '600' : '400',
                          flex: 1,
                        }}
                        numberOfLines={1}
                      >
                        {grp.name}
                      </Text>
                      {current ? <Reicon name="check" color={theme.colors.accent} size={15} boxSize={18} /> : null}
                    </Pressable>
                  );
                })}

                {flow.groupId ? (
                  <Pressable
                    disabled={busy}
                    onPress={() => void runAction(() => props.onAssignGroup(flow.id, null))}
                    style={[
                      styles.row,
                      { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                    ]}
                  >
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 14.5 }}>
                      {tMobile(props.language, 'mobile.bots.moveToUngrouped')}
                    </Text>
                  </Pressable>
                ) : null}

                {creatingGroup ? (
                  <View
                    style={[
                      styles.inlineCreateRow,
                      { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                    ]}
                  >
                    <TextInput
                      autoFocus
                      maxLength={40}
                      value={newGroupName}
                      onChangeText={setNewGroupName}
                      placeholder={tMobile(props.language, 'mobile.bots.newGroupName')}
                      placeholderTextColor={theme.colors.muted}
                      style={[
                        styles.input,
                        {
                          backgroundColor: theme.colors.background,
                          borderColor: theme.colors.accent,
                          color: theme.colors.text,
                        },
                      ]}
                    />
                    <Pressable
                      disabled={busy || !newGroupName.trim()}
                      onPress={() => void runAction(() => props.onCreateGroupWithFlow(newGroupName.trim(), flow.id))}
                      style={[
                        styles.primaryPill,
                        {
                          backgroundColor: theme.colors.action,
                          opacity: busy || !newGroupName.trim() ? 0.5 : 1,
                        },
                      ]}
                    >
                      <Text style={{ color: theme.colors.onAction, fontSize: 13, fontWeight: '600' }}>
                        {tMobile(props.language, 'mobile.bots.create')}
                      </Text>
                    </Pressable>
                  </View>
                ) : (
                  <Pressable
                    onPress={() => setCreatingGroup(true)}
                    style={[
                      styles.row,
                      { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                    ]}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <Reicon name="plus" color={theme.colors.accent} size={15} boxSize={18} />
                      <Text style={{ color: theme.colors.accent, fontSize: 14.5, fontWeight: '600' }}>
                        {tMobile(props.language, 'mobile.bots.newGroupMoveHere')}
                      </Text>
                    </View>
                  </Pressable>
                )}
              </>
            ) : null}
          </>
        ) : null}
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}

/**
 * Unified Groups & Sidebar Sort Manager consuming `botGroups.{create,rename,reorder,delete}`
 * and `sidebarPrefs.{setSortMode,reorder}` (BUG-5 + 6 already-allowlisted RPCs).
 */
export function ManageGroupsAndSortModal(props: {
  visible: boolean;
  language: MobileLanguage;
  ownerAccess: boolean;
  scope?: 'bots' | 'flows';
  botGroups: readonly { id: string; version: number; name: string; order: number }[];
  sidebarPrefs?: MobileSidebarPrefs | null;
  pinnedItems?: readonly MobilePinnedSortableItem[];
  regularEntries?: readonly MobileRosterEntry[];
  onCreateGroup: (name: string) => Promise<void>;
  onRenameGroup: (id: string, name: string, expectedVersion: number) => Promise<void>;
  onReorderGroups: (orderedIds: string[]) => Promise<void>;
  onDeleteGroup: (id: string, expectedVersion: number) => Promise<void>;
  onSetSortMode?: (mode: 'recent' | 'manual') => Promise<void>;
  onReorderItems?: (itemOrder: MobileSidebarItemRef[]) => Promise<void>;
  onReorderPins?: (pins: MobileSidebarItemRef[]) => Promise<void>;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const isFlowScope = props.scope === 'flows';
  const [newName, setNewName] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!props.visible) {
      setErrorText(null);
    }
  }, [props.visible]);

  const sortMode = props.sidebarPrefs?.sortMode === 'manual' ? 'manual' : 'recent';
  const pinnedItems = props.pinnedItems ?? [];
  const regularEntries = props.regularEntries ?? [];

  async function run(task: () => Promise<void>) {
    if (busyRef.current || busy) return;
    busyRef.current = true;
    setBusy(true);
    setErrorText(null);
    try {
      await task();
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function shiftGroup(index: number, direction: 'up' | 'down') {
    const ids = props.botGroups.map((g) => g.id);
    const targetIdx = direction === 'up' ? index - 1 : index + 1;
    if (targetIdx < 0 || targetIdx >= ids.length) return;
    const [moved] = ids.splice(index, 1);
    ids.splice(targetIdx, 0, moved!);
    void run(() => props.onReorderGroups(ids));
  }

  function shiftItem(entry: MobileRosterEntry, direction: 'up' | 'down') {
    if (!props.onReorderItems) return;
    const nextOrder = moveRosterItemInOrder(
      regularEntries,
      props.sidebarPrefs ?? null,
      { kind: entry.kind, id: entry.id },
      direction,
    );
    void run(() => props.onReorderItems!(nextOrder));
  }

  function shiftPinnedItem(item: MobilePinnedSortableItem, direction: 'up' | 'down') {
    if (!props.onReorderPins) return;
    const allPins = props.sidebarPrefs?.pins ?? [];
    const visiblePins = pinnedItems.map((entry): MobileSidebarItemRef => ({ kind: entry.kind, id: entry.id }));
    const nextPins = movePinnedItemInOrder(allPins, visiblePins, { kind: item.kind, id: item.id }, direction);
    if (!nextPins) return;
    void run(() => props.onReorderPins!(nextPins));
  }

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} maxHeightRatio={0.9}>
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {isFlowScope
            ? tMobile(props.language, props.ownerAccess ? 'mobile.flows.manageFlowGroups' : 'mobile.bots.pinnedOrder')
            : tMobile(props.language, 'mobile.bots.groupsSorting')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      {errorText ? (
        <View style={[styles.errorBar, { backgroundColor: theme.colors.dangerBg }]}>
          <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5 }}>{errorText}</Text>
        </View>
      ) : null}

      <ScrollView contentContainerStyle={{ padding: 16, gap: 16 }} style={{ maxHeight: 520 }}>
        {/* Pinned item order (both BOT/Group Chat and Flow scopes; synced per principal via sidebarPrefs.reorder) */}
        {pinnedItems.length > 1 && props.onReorderPins ? (
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.bots.pinnedOrder')}
            </Text>
            <View
              style={[styles.subList, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}
            >
              {pinnedItems.map((item, idx) => (
                <View
                  key={`pin:${item.kind}:${item.id}`}
                  style={[
                    styles.subRow,
                    {
                      borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                      borderTopColor: theme.colors.border,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 13.5, flex: 1 }} numberOfLines={1}>
                    {item.name}
                  </Text>
                  <View style={styles.tinyActions}>
                    <Pressable
                      disabled={busy || idx === 0}
                      onPress={() => shiftPinnedItem(item, 'up')}
                      style={[styles.tinyBtn, { opacity: idx === 0 ? 0.3 : 1 }]}
                      hitSlop={6}
                    >
                      <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>↑</Text>
                    </Pressable>
                    <Pressable
                      disabled={busy || idx === pinnedItems.length - 1}
                      onPress={() => shiftPinnedItem(item, 'down')}
                      style={[styles.tinyBtn, { opacity: idx === pinnedItems.length - 1 ? 0.3 : 1 }]}
                      hitSlop={6}
                    >
                      <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>↓</Text>
                    </Pressable>
                  </View>
                </View>
              ))}
            </View>
          </View>
        ) : null}

        {/* Sort mode switcher (BOT scope only; synced per principal via sidebarPrefs.setSortMode) */}
        {!isFlowScope && props.onSetSortMode ? (
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.bots.rosterSortOrderSynced')}
            </Text>
            <View style={[styles.segTrack, { backgroundColor: theme.colors.quiet }]}>
              {(
                [
                  ['recent', tMobile(props.language, 'mobile.bots.recent')],
                  ['manual', tMobile(props.language, 'mobile.bots.manual')],
                ] as const
              ).map(([mode, label]) => {
                const active = sortMode === mode;
                return (
                  <Pressable
                    key={mode}
                    disabled={busy}
                    onPress={() => void run(() => props.onSetSortMode!(mode))}
                    style={[styles.segBtn, { backgroundColor: active ? theme.colors.surface : 'transparent' }]}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.text : theme.colors.muted,
                        fontSize: 13,
                        fontWeight: active ? '600' : '500',
                      }}
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        {/* Manual item reorder list */}
        {!isFlowScope && sortMode === 'manual' && regularEntries.length > 1 ? (
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.bots.manualItemOrder')}
            </Text>
            <View
              style={[styles.subList, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}
            >
              {regularEntries.map((entry, idx) => (
                <View
                  key={`${entry.kind}:${entry.id}`}
                  style={[
                    styles.subRow,
                    {
                      borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                      borderTopColor: theme.colors.border,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 13.5, flex: 1 }} numberOfLines={1}>
                    {entry.kind === 'bot' ? entry.bot.name : entry.groupChat.name}
                  </Text>
                  <View style={styles.tinyActions}>
                    <Pressable
                      disabled={busy || idx === 0}
                      onPress={() => shiftItem(entry, 'up')}
                      style={[styles.tinyBtn, { opacity: idx === 0 ? 0.3 : 1 }]}
                      hitSlop={6}
                    >
                      <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>↑</Text>
                    </Pressable>
                    <Pressable
                      disabled={busy || idx === regularEntries.length - 1}
                      onPress={() => shiftItem(entry, 'down')}
                      style={[styles.tinyBtn, { opacity: idx === regularEntries.length - 1 ? 0.3 : 1 }]}
                      hitSlop={6}
                    >
                      <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>↓</Text>
                    </Pressable>
                  </View>
                </View>
              ))}
            </View>
          </View>
        ) : null}

        {/* Owner group CRUD */}
        {props.ownerAccess ? (
          <View style={{ gap: 10 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {isFlowScope
                ? tMobile(props.language, 'mobile.flows.flowGroupsSection')
                : tMobile(props.language, 'mobile.bots.manageBotGroups')}
            </Text>

            <View style={{ flexDirection: 'row', gap: 8 }}>
              <TextInput
                maxLength={40}
                value={newName}
                onChangeText={setNewName}
                placeholder={tMobile(props.language, 'mobile.bots.newGroupName2')}
                placeholderTextColor={theme.colors.muted}
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.border,
                    color: theme.colors.text,
                  },
                ]}
              />
              <Pressable
                disabled={busy || !newName.trim()}
                onPress={() =>
                  void run(async () => {
                    await props.onCreateGroup(newName.trim());
                    setNewName('');
                  })
                }
                style={[
                  styles.primaryPill,
                  {
                    backgroundColor: theme.colors.action,
                    opacity: busy || !newName.trim() ? 0.45 : 1,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.onAction, fontSize: 13, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.bots.add')}
                </Text>
              </Pressable>
            </View>

            {props.botGroups.length === 0 ? (
              <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                {tMobile(props.language, 'mobile.bots.noGroupsYetCreateOne')}
              </Text>
            ) : (
              <View
                style={[styles.subList, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}
              >
                {props.botGroups.map((group, idx) => {
                  const isEditing = editingId === group.id;
                  return (
                    <View
                      key={group.id}
                      style={[
                        styles.subRow,
                        {
                          borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                          borderTopColor: theme.colors.border,
                        },
                      ]}
                    >
                      {isEditing ? (
                        <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                          <TextInput
                            autoFocus
                            maxLength={40}
                            value={editName}
                            onChangeText={setEditName}
                            style={[
                              styles.input,
                              {
                                backgroundColor: theme.colors.surface,
                                borderColor: theme.colors.accent,
                                color: theme.colors.text,
                              },
                            ]}
                          />
                          <Pressable
                            disabled={busy || !editName.trim()}
                            onPress={() =>
                              void run(async () => {
                                await props.onRenameGroup(group.id, editName.trim(), group.version);
                                setEditingId(null);
                              })
                            }
                            hitSlop={6}
                          >
                            <Reicon name="check" color={theme.colors.accent} size={16} boxSize={20} />
                          </Pressable>
                          <Pressable onPress={() => setEditingId(null)} hitSlop={6}>
                            <Reicon name="x" color={theme.colors.muted} size={15} boxSize={18} />
                          </Pressable>
                        </View>
                      ) : (
                        <>
                          <Text
                            style={{ color: theme.colors.text, fontSize: 14, fontWeight: '500', flex: 1 }}
                            numberOfLines={1}
                          >
                            {group.name}
                          </Text>
                          <View style={styles.tinyActions}>
                            <Pressable
                              disabled={busy || idx === 0}
                              onPress={() => shiftGroup(idx, 'up')}
                              style={[styles.tinyBtn, { opacity: idx === 0 ? 0.3 : 1 }]}
                              hitSlop={6}
                            >
                              <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>↑</Text>
                            </Pressable>
                            <Pressable
                              disabled={busy || idx === props.botGroups.length - 1}
                              onPress={() => shiftGroup(idx, 'down')}
                              style={[styles.tinyBtn, { opacity: idx === props.botGroups.length - 1 ? 0.3 : 1 }]}
                              hitSlop={6}
                            >
                              <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>↓</Text>
                            </Pressable>
                            <Pressable
                              onPress={() => {
                                setEditingId(group.id);
                                setEditName(group.name);
                              }}
                              hitSlop={6}
                            >
                              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500' }}>
                                {tMobile(props.language, 'mobile.bots.rename')}
                              </Text>
                            </Pressable>
                            <Pressable
                              disabled={busy}
                              onPress={() => void run(() => props.onDeleteGroup(group.id, group.version))}
                              hitSlop={6}
                            >
                              <Text style={{ color: theme.colors.dangerFg, fontSize: 12, fontWeight: '500' }}>
                                {tMobile(props.language, 'common.action.delete')}
                              </Text>
                            </Pressable>
                          </View>
                        </>
                      )}
                    </View>
                  );
                })}
              </View>
            )}

            <Text style={{ color: theme.colors.muted, fontSize: 11.5, lineHeight: 16 }}>
              {tMobile(props.language, 'mobile.bots.deletingAGroupNeverRemoves')}
            </Text>
          </View>
        ) : null}
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}

/**
 * Lightweight top `+` action sheet on the BOTs tab for Owner quick creation.
 */
export function RosterCreateActionSheet(props: {
  visible: boolean;
  language: MobileLanguage;
  canCreateBot?: boolean;
  canStartGroupChat: boolean;
  onCreateBot?: () => void;
  onStartGroupChat: () => void;
  onManageGroups: () => void;
  onClose: () => void;
  onDismiss?: () => void;
}) {
  const { theme } = useMobileTheme();
  return (
    <KeyboardAwareBottomSheet
      visible={props.visible}
      onClose={props.onClose}
      onDismiss={props.onDismiss}
      maxHeightRatio={0.9}
    >
      {props.canCreateBot && props.onCreateBot ? (
        <Pressable
          onPress={() => {
            props.onClose();
            props.onCreateBot?.();
          }}
          style={styles.row}
          testID="bots.createMenu.newBot"
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <Reicon name="plus" color={theme.colors.accent} size={17} boxSize={20} />
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.bots.newBot')}
            </Text>
          </View>
          <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
        </Pressable>
      ) : null}
      {props.canStartGroupChat ? (
        <Pressable
          onPress={() => {
            props.onClose();
            props.onStartGroupChat();
          }}
          style={[
            styles.row,
            props.canCreateBot && props.onCreateBot
              ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border }
              : undefined,
          ]}
          testID="bots.createMenu.groupChat"
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <Reicon name="bots" color={theme.colors.accent} size={17} boxSize={20} />
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.bots.newMultiBotGroupChat2')}
            </Text>
          </View>
          <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
        </Pressable>
      ) : null}
      <Pressable
        onPress={() => {
          props.onClose();
          props.onManageGroups();
        }}
        style={[
          styles.row,
          props.canStartGroupChat || (props.canCreateBot && props.onCreateBot)
            ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border }
            : undefined,
        ]}
        testID="bots.createMenu.groups"
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <Reicon name="sliders" color={theme.colors.textSecondary} size={17} boxSize={20} />
          <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
            {tMobile(props.language, 'mobile.bots.manageGroupsSorting')}
          </Text>
        </View>
        <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
      </Pressable>
    </KeyboardAwareBottomSheet>
  );
}

/**
 * Top `+` action sheet on the Flows tab & Tablet Flows Master Pane mirroring `RosterCreateActionSheet`.
 */
export function FlowsCreateActionSheet(props: {
  visible: boolean;
  language: MobileLanguage;
  ownerAccess: boolean;
  canCreateFlow?: boolean;
  canSortPinned?: boolean;
  supportsFlowGroups: boolean;
  onCreateFlow: () => void;
  onGuidedCreate?: () => void;
  onImportFlow?: () => void;
  onManageFlowGroups?: () => void;
  onClose: () => void;
  onDismiss?: () => void;
}) {
  const { theme } = useMobileTheme();
  const dividerStyle = { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border };
  const canCreateFlow = props.canCreateFlow ?? true;
  const canImportFlow = canCreateFlow && props.ownerAccess && Boolean(props.onImportFlow);
  const canManageGroups = props.ownerAccess && props.supportsFlowGroups;
  const showManageOrSort = (canManageGroups || Boolean(props.canSortPinned)) && Boolean(props.onManageFlowGroups);
  const hasCreateRows = canCreateFlow || canImportFlow;
  return (
    <KeyboardAwareBottomSheet
      visible={props.visible}
      onClose={props.onClose}
      onDismiss={props.onDismiss}
      maxHeightRatio={0.85}
    >
      {canCreateFlow ? (
        <Pressable
          testID="flows.createMenu.newFlow"
          onPress={() => {
            props.onClose();
            props.onCreateFlow();
          }}
          style={styles.row}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <Reicon name="plus" color={theme.colors.accent} size={17} boxSize={20} />
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.flows.newFlow')}
            </Text>
          </View>
          <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
        </Pressable>
      ) : null}
      {canCreateFlow && props.onGuidedCreate ? (
        <Pressable
          testID="flows.createMenu.guided"
          onPress={() => {
            props.onClose();
            props.onGuidedCreate?.();
          }}
          style={[styles.row, dividerStyle]}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <Reicon name="sparkles" color={theme.colors.accent} size={17} boxSize={20} />
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
              {tMobile(props.language, 'mobile.onboarding.describeCreateBtn')}
            </Text>
          </View>
          <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
        </Pressable>
      ) : null}
      {canImportFlow ? (
        <Pressable
          testID="flows.createMenu.importFile"
          onPress={() => {
            props.onClose();
            props.onImportFlow?.();
          }}
          style={[styles.row, canCreateFlow ? dividerStyle : undefined]}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <Reicon name="download" color={theme.colors.textSecondary} size={17} boxSize={20} />
            <View style={{ gap: 2 }}>
              <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                {tMobile(props.language, 'mobile.flows.importFlowFile')}
              </Text>
              <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                {tMobile(props.language, 'mobile.flows.importFlowSubtitle')}
              </Text>
            </View>
          </View>
          <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
        </Pressable>
      ) : null}
      {showManageOrSort ? (
        <Pressable
          testID="flows.createMenu.manageGroups"
          onPress={() => {
            props.onClose();
            props.onManageFlowGroups?.();
          }}
          style={[styles.row, hasCreateRows ? dividerStyle : undefined]}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <Reicon name="sliders" color={theme.colors.textSecondary} size={17} boxSize={20} />
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
              {tMobile(props.language, canManageGroups ? 'mobile.flows.manageFlowGroups' : 'mobile.bots.pinnedOrder')}
            </Text>
          </View>
          <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
        </Pressable>
      ) : null}
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: MOBILE_OVERLAY_COLORS.scrim,
    justifyContent: 'flex-end',
    padding: 16,
  },
  sheet: {
    borderRadius: 22,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  errorBar: {
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  sectionLabelRow: {
    paddingHorizontal: 18,
    paddingVertical: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 15,
    gap: 12,
  },
  inlineCreateRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  input: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 14,
  },
  primaryPill: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segTrack: {
    flexDirection: 'row',
    padding: 4,
    borderRadius: 999,
  },
  segBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  subList: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    overflow: 'hidden',
  },
  subRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 10,
  },
  tinyActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  tinyBtn: {
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
});
