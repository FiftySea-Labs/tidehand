import React, { useState } from 'react';
import { Alert, LayoutAnimation, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import type { UnifiedInboxItem } from '@tidehand/remote-protocol';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import type { MobileInboxItemActions } from './MobileInboxTriageCard';
import { Reicon } from './Reicon';

/**
 * Collapsible per-BOT memory suggestion group card for Mobile & iPad Unified Inbox.
 * Renders as a calm L2 surface with zero nested boxes, inline hairline dividers when
 * expanded, in-place edit-before-apply, and one-tap accept-all / dismiss-all controls.
 */
export const MobileInboxMemoryGroupCard = React.memo(function MobileInboxMemoryGroupCard(props: {
  botName: string;
  hostAlias?: string;
  showHostAlias?: boolean;
  items: UnifiedInboxItem[];
  language: MobileLanguage;
  selectMode?: boolean;
  allSelected?: boolean;
  busy?: boolean;
  onToggleSelectGroup?: () => void;
  onBatchAction: (action: 'apply_memory' | 'reject_memory', items: UnifiedInboxItem[]) => Promise<void>;
  actions: MobileInboxItemActions;
}) {
  const { theme } = useMobileTheme();
  const {
    botName,
    hostAlias,
    showHostAlias,
    items,
    language,
    selectMode,
    allSelected,
    busy,
    onToggleSelectGroup,
    onBatchAction,
    actions,
  } = props;

  const [expanded, setExpanded] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');

  const tInbox = (key: string, params?: Record<string, string | number>) =>
    (tMobile as (l: MobileLanguage, k: string, p?: Record<string, string | number>) => string)(language, key, params);

  const headItem = items[0];
  if (!headItem) return null;

  const firstText =
    typeof headItem.payload.text === 'string' && headItem.payload.text.trim()
      ? headItem.payload.text.trim()
      : headItem.title || headItem.summary;

  const toggleExpanded = () => {
    if (Platform.OS === 'ios') {
      LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
    }
    setExpanded((prev) => !prev);
  };

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surfaceL2,
          borderColor: allSelected ? theme.colors.accent : theme.colors.border,
        },
      ]}
    >
      <View style={styles.headerRow}>
        <Pressable disabled={!selectMode} onPress={() => onToggleSelectGroup?.()} style={styles.headerMeta}>
          {selectMode ? (
            <View
              style={[
                styles.checkbox,
                {
                  borderColor: allSelected ? theme.colors.accent : theme.colors.border,
                  backgroundColor: allSelected ? theme.colors.accent : 'transparent',
                },
              ]}
            >
              {allSelected ? <Reicon name="check" size={11} boxSize={12} color={theme.colors.onAction} /> : null}
            </View>
          ) : (
            <View style={[styles.dot, { backgroundColor: theme.colors.info }]} />
          )}
          <Text style={[styles.botName, { color: theme.colors.text }]} numberOfLines={1}>
            {botName}
          </Text>
          <Text style={{ color: theme.colors.muted, fontSize: 12 }}>·</Text>
          <Text style={[styles.kindTag, { color: theme.colors.info }]} numberOfLines={1}>
            {tInbox('inbox.memoryGroup.summary', { count: items.length })}
          </Text>
          {showHostAlias && hostAlias ? (
            <Text style={{ color: theme.colors.muted, fontSize: 11.5 }} numberOfLines={1}>
              · {hostAlias}
            </Text>
          ) : null}
        </Pressable>

        <Pressable hitSlop={8} onPress={() => actions.onOpenSource(headItem)} style={styles.openLink}>
          <Text style={{ color: theme.colors.muted, fontSize: 12 }}>{tInbox('inbox.action.openChat')}</Text>
          <Reicon name="chevronRight" size={12} boxSize={14} color={theme.colors.muted} />
        </Pressable>
      </View>

      {!expanded ? (
        <View style={styles.body}>
          <Pressable onPress={selectMode ? () => onToggleSelectGroup?.() : toggleExpanded} style={{ gap: 4 }}>
            <Text style={[styles.previewText, { color: theme.colors.text }]} numberOfLines={2}>
              {firstText}
            </Text>
            <View style={styles.previewMetaRow}>
              {items.length > 1 ? (
                <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                  {tInbox('inbox.memoryGroup.moreCount', { count: items.length - 1 })}
                </Text>
              ) : null}
              <Pressable hitSlop={8} onPress={toggleExpanded} style={styles.expandBtn}>
                <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                  {tInbox('inbox.memoryGroup.expand', { count: items.length })}
                </Text>
                <Reicon name="chevronDown" size={12} boxSize={14} color={theme.colors.accent} />
              </Pressable>
            </View>
          </Pressable>

          {!selectMode ? (
            <View style={styles.actionsRow}>
              <Pressable
                disabled={busy}
                onPress={() => void onBatchAction('reject_memory', items)}
                style={[styles.secondaryBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
              >
                <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500' }}>
                  {tInbox('inbox.memoryGroup.rejectAll')}
                </Text>
              </Pressable>
              <Pressable
                disabled={busy}
                onPress={() => void onBatchAction('apply_memory', items)}
                style={[styles.primaryBtn, { backgroundColor: theme.colors.ctaNeutral }]}
              >
                <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 12.5, fontWeight: '600' }}>
                  {tInbox('inbox.memoryGroup.applyAll')}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : (
        <View style={styles.expandedList}>
          {items.map((subItem, idx) => {
            const fullText =
              typeof subItem.payload.text === 'string' && subItem.payload.text.trim()
                ? subItem.payload.text.trim()
                : subItem.title || subItem.summary;
            const prevText =
              typeof subItem.payload.previousText === 'string' && subItem.payload.previousText.trim()
                ? subItem.payload.previousText.trim()
                : '';
            const isEditing = editingId === subItem.id;
            return (
              <View
                key={subItem.id}
                style={[
                  styles.subRow,
                  idx > 0
                    ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border, paddingTop: 10 }
                    : null,
                ]}
              >
                {prevText ? (
                  <Text style={[styles.previousText, { color: theme.colors.muted }]} selectable>
                    {prevText}
                  </Text>
                ) : null}
                {isEditing ? (
                  <View style={{ gap: 8 }}>
                    <TextInput
                      multiline
                      value={editDraft}
                      onChangeText={setEditDraft}
                      placeholder={tInbox('inbox.editMemoryPlaceholder')}
                      placeholderTextColor={theme.colors.muted}
                      style={[
                        styles.editInput,
                        {
                          backgroundColor: theme.colors.background,
                          borderColor: theme.colors.border,
                          color: theme.colors.text,
                        },
                      ]}
                    />
                    <View style={styles.actionsRow}>
                      <Pressable
                        disabled={busy}
                        onPress={() => {
                          setEditingId(null);
                          setEditDraft('');
                        }}
                        style={[
                          styles.secondaryBtn,
                          { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                        ]}
                      >
                        <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500' }}>
                          {tInbox('inbox.action.cancel')}
                        </Text>
                      </Pressable>
                      <Pressable
                        disabled={busy || !editDraft.trim()}
                        onPress={async () => {
                          const nextText = editDraft.trim();
                          if (!nextText) return;
                          try {
                            await actions.onApplyMemory(subItem, nextText);
                            setEditingId(null);
                            setEditDraft('');
                          } catch (err) {
                            Alert.alert(tInbox('inbox.action.apply'), formatRemoteErrorMessage(err, language));
                          }
                        }}
                        style={[
                          styles.primaryBtn,
                          { backgroundColor: theme.colors.ctaNeutral, opacity: busy || !editDraft.trim() ? 0.45 : 1 },
                        ]}
                      >
                        <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 12.5, fontWeight: '600' }}>
                          {tInbox('inbox.action.saveApply')}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                ) : (
                  <>
                    <Text style={[styles.itemText, { color: theme.colors.text }]} selectable>
                      {fullText}
                    </Text>
                    <View style={styles.actionsRow}>
                      <Pressable
                        disabled={busy}
                        onPress={() => {
                          setEditingId(subItem.id);
                          setEditDraft(fullText);
                        }}
                        style={[
                          styles.secondaryBtn,
                          { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                        ]}
                      >
                        <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '500' }}>
                          {tInbox('inbox.action.edit')}
                        </Text>
                      </Pressable>
                      <Pressable
                        disabled={busy}
                        onPress={() => void actions.onRejectMemory(subItem)}
                        style={[
                          styles.secondaryBtn,
                          { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                        ]}
                      >
                        <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '500' }}>
                          {tInbox('inbox.action.reject')}
                        </Text>
                      </Pressable>
                      <Pressable
                        disabled={busy}
                        onPress={() => void actions.onApplyMemory(subItem)}
                        style={[styles.primaryBtn, { backgroundColor: theme.colors.ctaNeutral }]}
                      >
                        <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 12, fontWeight: '600' }}>
                          {tInbox('inbox.action.apply')}
                        </Text>
                      </Pressable>
                    </View>
                  </>
                )}
              </View>
            );
          })}

          <View style={[styles.footerRow, { borderTopColor: theme.colors.border }]}>
            <Pressable hitSlop={8} onPress={toggleExpanded} style={styles.expandBtn}>
              <Reicon name="chevronUp" size={12} boxSize={14} color={theme.colors.muted} />
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500' }}>
                {tInbox('inbox.memoryGroup.collapse')}
              </Text>
            </Pressable>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <Pressable
                disabled={busy}
                onPress={() => void onBatchAction('reject_memory', items)}
                style={[styles.secondaryBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
              >
                <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '500' }}>
                  {tInbox('inbox.memoryGroup.rejectAll')}
                </Text>
              </Pressable>
              <Pressable
                disabled={busy}
                onPress={() => void onBatchAction('apply_memory', items)}
                style={[styles.primaryBtn, { backgroundColor: theme.colors.ctaNeutral }]}
              >
                <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 12, fontWeight: '600' }}>
                  {tInbox('inbox.memoryGroup.applyAll')}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 12,
    marginBottom: 10,
    gap: 10,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  headerMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  checkbox: {
    width: 18,
    height: 18,
    borderRadius: 5,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  botName: {
    fontSize: 13,
    fontWeight: '600',
    flexShrink: 1,
  },
  kindTag: {
    fontSize: 12,
    fontWeight: '500',
  },
  openLink: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  body: {
    gap: 10,
  },
  previewText: {
    fontSize: 14,
    lineHeight: 20,
  },
  previewMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginTop: 2,
  },
  expandBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  expandedList: {
    gap: 10,
  },
  subRow: {
    gap: 8,
  },
  previousText: {
    fontSize: 12.5,
    lineHeight: 18,
    textDecorationLine: 'line-through',
  },
  itemText: {
    fontSize: 14,
    lineHeight: 20,
  },
  editInput: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
    minHeight: 72,
    fontSize: 13.5,
    lineHeight: 19,
    textAlignVertical: 'top',
  },
  actionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 8,
    flexWrap: 'wrap',
  },
  secondaryBtn: {
    minHeight: 32,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryBtn: {
    minHeight: 32,
    paddingHorizontal: 14,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  footerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    flexWrap: 'wrap',
  },
});
