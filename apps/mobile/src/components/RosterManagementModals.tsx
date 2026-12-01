import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import type { MobileBotGroup, MobileSidebarItemRef, MobileSidebarPrefs } from '../features/groups/groupChatStore';
import { moveRosterItemInOrder, type MobileRosterEntry } from '../features/groups/rosterLayout';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import type { MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';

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

  const entry = props.entry;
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
    <KeyboardAwareBottomSheet visible={Boolean(entry)} onClose={closeAndReset}>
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
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                    {props.pinned
                      ? props.language === 'zh-CN'
                        ? '取消置顶'
                        : 'Unpin'
                      : props.language === 'zh-CN'
                        ? '置顶'
                        : 'Pin to top'}
                  </Text>
                  <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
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
                        {props.language === 'zh-CN' ? '移动到分组' : 'Move to group'}
                      </Text>
                    </View>

                    {props.botGroups.map((grp) => {
                      const current = entry.groupId === grp.id;
                      return (
                        <Pressable
                          key={grp.id}
                          disabled={busy || current}
                          onPress={() =>
                            void runAction(() =>
                              props.onAssignGroup({ kind: entry.kind, id: entry.id }, grp.id),
                            )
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
                        onPress={() =>
                          void runAction(() =>
                            props.onAssignGroup({ kind: entry.kind, id: entry.id }, null),
                          )
                        }
                        style={[
                          styles.row,
                          { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                        ]}
                      >
                        <Text style={{ color: theme.colors.textSecondary, fontSize: 14.5 }}>
                          {props.language === 'zh-CN' ? '移出至未分组' : 'Move to Ungrouped'}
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
                          placeholder={props.language === 'zh-CN' ? '输入新分组名称…' : 'New group name…'}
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
                            {props.language === 'zh-CN' ? '创建并移入' : 'Create'}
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
                            {props.language === 'zh-CN' ? '新建分组并移入' : 'New group & move here'}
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
  botGroups: readonly MobileBotGroup[];
  sidebarPrefs: MobileSidebarPrefs | null;
  regularEntries: readonly MobileRosterEntry[];
  onCreateGroup: (name: string) => Promise<void>;
  onRenameGroup: (id: string, name: string, expectedVersion: number) => Promise<void>;
  onReorderGroups: (orderedIds: string[]) => Promise<void>;
  onDeleteGroup: (id: string, expectedVersion: number) => Promise<void>;
  onSetSortMode: (mode: 'recent' | 'manual') => Promise<void>;
  onReorderItems: (itemOrder: MobileSidebarItemRef[]) => Promise<void>;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const [newName, setNewName] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const sortMode = props.sidebarPrefs?.sortMode === 'manual' ? 'manual' : 'recent';

  async function run(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setErrorText(null);
    try {
      await task();
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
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
    const nextOrder = moveRosterItemInOrder(
      props.regularEntries,
      props.sidebarPrefs,
      { kind: entry.kind, id: entry.id },
      direction,
    );
    void run(() => props.onReorderItems(nextOrder));
  }

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} maxHeightRatio={0.9}>
          <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
            <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
              {props.language === 'zh-CN' ? '分组与排序' : 'Groups & sorting'}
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
            {/* Sort mode switcher (synced per principal via sidebarPrefs.setSortMode) */}
            <View style={{ gap: 8 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {props.language === 'zh-CN' ? '列表排序方式（跨端同步）' : 'Roster sort order (synced)'}
              </Text>
              <View style={[styles.segTrack, { backgroundColor: theme.colors.quiet }]}>
                {(
                  [
                    ['recent', props.language === 'zh-CN' ? '最近活跃' : 'Recent'],
                    ['manual', props.language === 'zh-CN' ? '手动排序' : 'Manual'],
                  ] as const
                ).map(([mode, label]) => {
                  const active = sortMode === mode;
                  return (
                    <Pressable
                      key={mode}
                      disabled={busy}
                      onPress={() => void run(() => props.onSetSortMode(mode))}
                      style={[
                        styles.segBtn,
                        { backgroundColor: active ? theme.colors.surface : 'transparent' },
                      ]}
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

            {/* Manual item reorder list */}
            {sortMode === 'manual' && props.regularEntries.length > 1 ? (
              <View style={{ gap: 8 }}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                  {props.language === 'zh-CN' ? '手动调整顺序' : 'Manual item order'}
                </Text>
                <View style={[styles.subList, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}>
                  {props.regularEntries.map((entry, idx) => (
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
                          disabled={busy || idx === props.regularEntries.length - 1}
                          onPress={() => shiftItem(entry, 'down')}
                          style={[styles.tinyBtn, { opacity: idx === props.regularEntries.length - 1 ? 0.3 : 1 }]}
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
                  {props.language === 'zh-CN' ? 'BOT 分组管理' : 'Manage BOT groups'}
                </Text>

                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <TextInput
                    maxLength={40}
                    value={newName}
                    onChangeText={setNewName}
                    placeholder={props.language === 'zh-CN' ? '输入分组名称（如：研发、日常）' : 'New group name…'}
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
                      {props.language === 'zh-CN' ? '新建' : 'Add'}
                    </Text>
                  </Pressable>
                </View>

                {props.botGroups.length === 0 ? (
                  <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                    {props.language === 'zh-CN'
                      ? '还没有分组。新建后可长按任意 BOT 或群聊归入分组。'
                      : 'No groups yet. Create one and long-press any BOT or group chat to organize it.'}
                  </Text>
                ) : (
                  <View style={[styles.subList, { borderColor: theme.colors.border, backgroundColor: theme.colors.background }]}>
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
                              <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '500', flex: 1 }} numberOfLines={1}>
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
                                    {props.language === 'zh-CN' ? '改名' : 'Rename'}
                                  </Text>
                                </Pressable>
                                <Pressable
                                  disabled={busy}
                                  onPress={() => void run(() => props.onDeleteGroup(group.id, group.version))}
                                  hitSlop={6}
                                >
                                  <Text style={{ color: theme.colors.dangerFg, fontSize: 12, fontWeight: '500' }}>
                                    {props.language === 'zh-CN' ? '删除' : 'Delete'}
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
                  {props.language === 'zh-CN'
                    ? '删除分组不会删除其中的 BOT 或群聊，它们会自动回到「未分组」。'
                    : 'Deleting a group never removes BOTs or group chats — they return to Ungrouped.'}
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
}) {
  const { theme } = useMobileTheme();
  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} maxHeightRatio={0.9}>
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
                  {props.language === 'zh-CN' ? '新建 BOT' : 'New BOT'}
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
                  {props.language === 'zh-CN' ? '发起多 BOT 群聊' : 'New multi-BOT group chat'}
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
                {props.language === 'zh-CN' ? '管理分组与排序' : 'Manage groups & sorting'}
              </Text>
            </View>
            <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
          </Pressable>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.36)',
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
