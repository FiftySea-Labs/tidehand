import { useCallback, useEffect, useMemo, useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, TextInput, View, type ListRenderItemInfo } from 'react-native';
import type { MobileConversationItem, MobileModelCatalog } from '../features/bots/botChatStore';
import {
  filterActiveModelCatalog,
  formatEffortLabel,
  resolveEffectiveModelSelection,
  type MobileEffortLevel,
  type ResolvedMobileModelSelection,
} from '../features/bots/modelSelection';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { translateMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';

/** Bottom-sheet modal for switching, creating, renaming, or archiving BOT conversations (M09 / P1-3). */
export function SessionSwitcherModal(props: {
  visible: boolean;
  language: MobileLanguage;
  conversations: readonly MobileConversationItem[];
  activeSessionId?: string;
  allowCreate?: boolean;
  onSelect: (sessionId: string) => void;
  onCreateNew: () => void;
  onRename?: (sessionId: string, title: string) => Promise<void> | void;
  onArchive?: (sessionId: string) => Promise<void> | void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [showSystem, setShowSystem] = useState(false);

  const chatConversations = useMemo(
    () => props.conversations.filter((c) => !c.purpose || c.purpose === 'chat'),
    [props.conversations],
  );
  const systemConversations = useMemo(
    () => props.conversations.filter((c) => Boolean(c.purpose && c.purpose !== 'chat')),
    [props.conversations],
  );
  const visibleConversations = useMemo(
    () => (showSystem ? [...chatConversations, ...systemConversations] : chatConversations),
    [chatConversations, showSystem, systemConversations],
  );

  useEffect(() => {
    if (!props.visible) {
      setEditingId(null);
      setEditTitle('');
      setBusyId(null);
      setErrorText(null);
      setShowSystem(false);
    }
  }, [props.visible]);

  async function commitRename(sessionId: string) {
    const trimmed = editTitle.trim();
    if (!trimmed) {
      setEditingId(null);
      return;
    }
    setBusyId(sessionId);
    setErrorText(null);
    try {
      await props.onRename?.(sessionId, trimmed);
      setEditingId(null);
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusyId(null);
    }
  }

  async function commitArchive(sessionId: string) {
    setBusyId(sessionId);
    setErrorText(null);
    try {
      await props.onArchive?.(sessionId);
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusyId(null);
    }
  }

  const keyExtractor = useCallback((conv: MobileConversationItem) => conv.id, []);

  const renderConversationRow = useCallback(
    ({ item: conv, index: idx }: ListRenderItemInfo<MobileConversationItem>) => {
      const active = conv.id === props.activeSessionId;
      const isEditing = editingId === conv.id;
      const isBusy = busyId === conv.id;
      const isSystem = Boolean(conv.purpose && conv.purpose !== 'chat');
      const sourceTag =
        conv.purpose === 'schedule'
          ? props.language === 'zh-CN'
            ? '定时'
            : 'Schedule'
          : conv.purpose === 'call'
            ? props.language === 'zh-CN'
              ? '委派'
              : 'Delegation'
            : conv.purpose === 'channel'
              ? props.language === 'zh-CN'
                ? '渠道'
                : 'Channel'
              : null;
      return (
        <View
          style={[
            isEditing ? styles.row : styles.sessionRowContainer,
            {
              backgroundColor: active ? theme.colors.selected : 'transparent',
              borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
              borderTopColor: theme.colors.border,
              opacity: isBusy ? 0.6 : 1,
            },
          ]}
        >
          {isEditing ? (
            <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <TextInput
                testID="sessionSwitcher.renameInput"
                autoFocus
                editable={!isBusy}
                value={editTitle}
                onChangeText={setEditTitle}
                returnKeyType="done"
                onSubmitEditing={() => void commitRename(conv.id)}
                style={[
                  styles.renameInput,
                  {
                    backgroundColor: theme.colors.background,
                    borderColor: theme.colors.accent,
                    color: theme.colors.text,
                  },
                ]}
              />
              <Pressable
                testID="sessionSwitcher.renameConfirm"
                disabled={isBusy}
                onPress={() => void commitRename(conv.id)}
                hitSlop={8}
              >
                <Reicon name="check" color={theme.colors.accent} size={16} boxSize={20} />
              </Pressable>
              <Pressable
                disabled={isBusy}
                onPress={() => {
                  setEditingId(null);
                  setErrorText(null);
                }}
                hitSlop={8}
              >
                <Reicon name="x" color={theme.colors.muted} size={15} boxSize={18} />
              </Pressable>
            </View>
          ) : (
            <>
              <Pressable
                testID={`sessionSwitcher.row.${conv.id}`}
                accessibilityRole="button"
                disabled={isBusy}
                onPress={() => props.onSelect(conv.id)}
                style={({ pressed }) => [
                  styles.sessionRowMainPress,
                  pressed && !active ? { backgroundColor: theme.colors.quiet } : null,
                ]}
              >
                <Text
                  style={{
                    flex: 1,
                    color: theme.colors.text,
                    fontSize: 14.5,
                    fontWeight: active ? '600' : '400',
                  }}
                  numberOfLines={1}
                >
                  {sourceTag ? `[${sourceTag}] ` : ''}
                  {conv.title || conv.id}
                </Text>
                {active ? <Reicon name="check" color={theme.colors.accent} size={15} boxSize={18} /> : null}
              </Pressable>
              {!isSystem &&
              props.allowCreate !== false &&
              (props.onRename || (props.onArchive && chatConversations.length > 1)) ? (
                <View style={styles.sessionRowActions}>
                  {props.onRename ? (
                    <Pressable
                      testID={`sessionSwitcher.rename.${conv.id}`}
                      accessibilityRole="button"
                      disabled={isBusy}
                      onPress={() => {
                        setErrorText(null);
                        setEditingId(conv.id);
                        setEditTitle(conv.title || '');
                      }}
                      hitSlop={6}
                      style={styles.sessionRowActionBtn}
                    >
                      <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500' }}>
                        {props.language === 'zh-CN' ? '改名' : 'Rename'}
                      </Text>
                    </Pressable>
                  ) : null}
                  {props.onArchive && chatConversations.length > 1 ? (
                    <Pressable
                      testID={`sessionSwitcher.archive.${conv.id}`}
                      accessibilityRole="button"
                      disabled={isBusy}
                      onPress={() => void commitArchive(conv.id)}
                      hitSlop={6}
                      style={styles.sessionRowActionBtn}
                    >
                      <Text style={{ color: theme.colors.dangerFg, fontSize: 12, fontWeight: '500' }}>
                        {props.language === 'zh-CN' ? '归档' : 'Archive'}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}
            </>
          )}
        </View>
      );
    },
    [busyId, chatConversations.length, editTitle, editingId, props, theme],
  );

  if (!props.visible) return null;

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} testID="chat.sessionSwitcher">
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700' }}>
          {translateMobile(props.language, 'chatSessions')}
        </Text>
        {props.allowCreate !== false ? (
          <Pressable
            onPress={props.onCreateNew}
            style={[styles.newPill, { backgroundColor: theme.colors.action, borderRadius: theme.radius.pill }]}
          >
            <Reicon name="plus" color={theme.colors.onAction} size={14} boxSize={16} />
            <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
              {translateMobile(props.language, 'chatNewSession')}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {errorText ? (
        <View
          style={[
            styles.errorBanner,
            { backgroundColor: theme.colors.dangerBg, borderBottomColor: theme.colors.border },
          ]}
        >
          <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, lineHeight: 18 }}>{errorText}</Text>
        </View>
      ) : null}

      <FlatList
        data={visibleConversations}
        extraData={`${props.activeSessionId ?? ''}:${editingId ?? ''}:${busyId ?? ''}:${editTitle}`}
        keyExtractor={keyExtractor}
        renderItem={renderConversationRow}
        style={{ maxHeight: 340 }}
        keyboardShouldPersistTaps="handled"
        initialNumToRender={12}
        maxToRenderPerBatch={10}
        windowSize={5}
        ListFooterComponent={
          systemConversations.length > 0 ? (
            <Pressable
              onPress={() => setShowSystem((prev) => !prev)}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                paddingHorizontal: 18,
                paddingVertical: 12,
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontWeight: '600' }}>
                {props.language === 'zh-CN'
                  ? `自动化与来源记录（${systemConversations.length}）`
                  : `Automation & source records (${systemConversations.length})`}
              </Text>
              <Reicon
                name={showSystem ? 'chevronDown' : 'chevronRight'}
                color={theme.colors.muted}
                size={14}
                boxSize={16}
              />
            </Pressable>
          ) : null
        }
      />
    </KeyboardAwareBottomSheet>
  );
}

const EFFORT_OPTIONS: ReadonlyArray<{ id: MobileEffortLevel; en: string; zh: string }> = [
  { id: '', en: 'Default', zh: '默认' },
  { id: 'low', en: 'Low', zh: '轻度' },
  { id: 'medium', en: 'Medium', zh: '标准' },
  { id: 'high', en: 'High', zh: '深度' },
];

/** Lightweight model/route + reasoning effort selector modal for remote BOTs (M09 / P1-3). */
export function ModelPickerModal(props: {
  visible: boolean;
  language: MobileLanguage;
  catalog: MobileModelCatalog | null;
  botSelection?: Record<string, unknown>;
  resolvedSelection?: ResolvedMobileModelSelection;
  activeSelectionKey?: string;
  onSelect: (selection: Record<string, unknown>) => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();

  const activeCatalog = useMemo(() => filterActiveModelCatalog(props.catalog), [props.catalog]);
  const resolved = useMemo(
    () =>
      props.resolvedSelection ??
      resolveEffectiveModelSelection({
        botSelection: props.botSelection,
        catalog: activeCatalog,
        language: props.language,
      }),
    [activeCatalog, props.botSelection, props.language, props.resolvedSelection],
  );

  const [effort, setEffort] = useState<MobileEffortLevel>(resolved.effort);
  const [fast, setFast] = useState(resolved.fast);

  useEffect(() => {
    if (props.visible) {
      setEffort(resolved.effort);
      setFast(resolved.fast);
    }
  }, [props.visible, resolved.effort, resolved.fast]);

  const effectiveSelectionKey = props.activeSelectionKey ?? resolved.selectionKey;
  const connName = useMemo(
    () => new Map((activeCatalog?.connections ?? []).map((c) => [c.id, c.name])),
    [activeCatalog?.connections],
  );

  const withEffort = (selection: Record<string, unknown>) => ({
    ...selection,
    ...(effort ? { effort } : {}),
    ...(fast ? { fast: true } : {}),
  });

  const currentEffortText = formatEffortLabel(resolved.effort, props.language, false);
  const currentMetaParts: string[] = [];
  if (resolved.providerName) currentMetaParts.push(resolved.providerName);
  if (currentEffortText) currentMetaParts.push(currentEffortText);
  if (resolved.fast) currentMetaParts.push(props.language === 'zh-CN' ? '极速' : 'Fast');
  if (resolved.source === 'workspace') {
    currentMetaParts.push(props.language === 'zh-CN' ? '跟随工作区默认' : 'Workspace default');
  } else if (resolved.source === 'bot') {
    currentMetaParts.push(props.language === 'zh-CN' ? '当前助手指定' : 'BOT override');
  }

  const routes = activeCatalog?.routes ?? [];
  const models = activeCatalog?.models ?? [];

  const pickerRows = useMemo(() => {
    const list: Array<
      | { key: string; kind: 'route'; route: (typeof routes)[number] }
      | { key: string; kind: 'model'; model: (typeof models)[number] }
    > = [];
    for (const route of routes) {
      list.push({ key: `route-${route.id}`, kind: 'route', route });
    }
    for (const model of models) {
      list.push({ key: `${model.connectionId}:${model.id}`, kind: 'model', model });
    }
    return list;
  }, [models, routes]);

  if (!props.visible) return null;

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} testID="chat.modelPicker">
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700' }}>
          {translateMobile(props.language, 'chatModelPicker')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>

      {/* Active model status strip */}
      <View
        style={[
          styles.currentStrip,
          {
            backgroundColor: resolved.unavailable ? theme.colors.dangerBg : theme.colors.background,
            borderBottomColor: theme.colors.border,
          },
        ]}
      >
        <View style={styles.currentHeaderRow}>
          <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
            {props.language === 'zh-CN' ? '当前使用' : 'Currently using'}
          </Text>
          {resolved.unavailable ? (
            <Text style={{ color: theme.colors.dangerFg, fontSize: 11.5, fontWeight: '600' }}>
              {props.language === 'zh-CN' ? '桌面端已移除，请重新选择' : 'Removed on Mac — select another'}
            </Text>
          ) : null}
        </View>
        <Text
          style={{
            color: resolved.unavailable ? theme.colors.dangerFg : theme.colors.text,
            fontSize: 14.5,
            fontWeight: '600',
          }}
          numberOfLines={1}
        >
          {resolved.label}
        </Text>
        {currentMetaParts.length > 0 ? (
          <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
            {currentMetaParts.join(' · ')}
          </Text>
        ) : null}
      </View>

      <View style={[styles.effortBar, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
          {props.language === 'zh-CN' ? '思考力度' : 'Reasoning effort'}
        </Text>
        <View style={styles.effortPills}>
          {EFFORT_OPTIONS.map((opt) => {
            const selected = effort === opt.id;
            return (
              <Pressable
                key={opt.id || 'default'}
                onPress={() => setEffort(opt.id)}
                style={[
                  styles.effortChip,
                  {
                    backgroundColor: selected ? theme.colors.selected : theme.colors.quiet,
                    borderColor: selected ? theme.colors.accent : 'transparent',
                  },
                ]}
              >
                <Text
                  style={{
                    color: selected ? theme.colors.accent : theme.colors.textSecondary,
                    fontSize: 12,
                    fontWeight: selected ? '600' : '500',
                  }}
                >
                  {props.language === 'zh-CN' ? opt.zh : opt.en}
                </Text>
              </Pressable>
            );
          })}
          <Pressable
            onPress={() => setFast((v) => !v)}
            style={[
              styles.effortChip,
              {
                backgroundColor: fast ? theme.colors.selected : theme.colors.quiet,
                borderColor: fast ? theme.colors.accent : 'transparent',
              },
            ]}
          >
            <Text
              style={{
                color: fast ? theme.colors.accent : theme.colors.textSecondary,
                fontSize: 12,
                fontWeight: fast ? '600' : '500',
              }}
            >
              {props.language === 'zh-CN' ? `极速模式${fast ? ' ✓' : ''}` : `Fast${fast ? ' ✓' : ''}`}
            </Text>
          </Pressable>
        </View>
      </View>

      <FlatList
        data={pickerRows}
        keyExtractor={(item) => item.key}
        style={{ maxHeight: 340 }}
        initialNumToRender={12}
        maxToRenderPerBatch={10}
        windowSize={5}
        ListEmptyComponent={
          <View style={styles.emptyBox}>
            <Text style={{ color: theme.colors.muted, fontSize: 13.5 }}>
              {props.language === 'zh-CN' ? '桌面端暂无可用模型连接' : 'No active models configured on Mac'}
            </Text>
          </View>
        }
        renderItem={({ item, index: idx }) => {
          if (item.kind === 'route') {
            const route = item.route;
            const key = `route:${route.id}`;
            const isSelected = effectiveSelectionKey === key;
            return (
              <Pressable
                onPress={() =>
                  props.onSelect(
                    withEffort({
                      kind: route.kind === 'provider' ? 'providerRoute' : 'modelRoute',
                      routeId: route.id,
                    }),
                  )
                }
                style={[
                  styles.row,
                  {
                    backgroundColor: isSelected ? theme.colors.selected : 'transparent',
                    borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                    borderTopColor: theme.colors.border,
                  },
                ]}
              >
                <View style={{ flex: 1 }}>
                  <Text
                    style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: isSelected ? '700' : '600' }}
                    numberOfLines={1}
                  >
                    {route.name}
                  </Text>
                  <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                    {props.language === 'zh-CN' ? '智能路由' : 'Route'}
                  </Text>
                </View>
                {isSelected ? (
                  <Reicon name="check" color={theme.colors.accent} size={15} boxSize={18} />
                ) : (
                  <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
                )}
              </Pressable>
            );
          }

          const m = item.model;
          const key = `direct:${m.connectionId}:${m.id}`;
          const isSelected = effectiveSelectionKey === key;
          return (
            <Pressable
              onPress={() =>
                props.onSelect(
                  withEffort({
                    kind: 'direct',
                    connectionId: m.connectionId,
                    modelId: m.id,
                  }),
                )
              }
              style={[
                styles.row,
                {
                  backgroundColor: isSelected ? theme.colors.selected : 'transparent',
                  borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                  borderTopColor: theme.colors.border,
                },
              ]}
            >
              <View style={{ flex: 1 }}>
                <Text
                  style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: isSelected ? '700' : '500' }}
                  numberOfLines={1}
                >
                  {m.label ?? m.name ?? m.id}
                </Text>
                <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                  {connName.get(m.connectionId) ?? m.connectionId}
                </Text>
              </View>
              {isSelected ? (
                <Reicon name="check" color={theme.colors.accent} size={15} boxSize={18} />
              ) : (
                <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
              )}
            </Pressable>
          );
        }}
      />
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  errorBanner: {
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  currentStrip: {
    paddingHorizontal: 18,
    paddingVertical: 12,
    gap: 3,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  currentHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  effortBar: {
    paddingHorizontal: 18,
    paddingVertical: 12,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  effortPills: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  effortChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  newPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
    gap: 12,
  },
  sessionRowContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 48,
  },
  sessionRowMainPress: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 48,
    paddingLeft: 18,
    paddingRight: 10,
    paddingVertical: 14,
  },
  sessionRowActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingRight: 12,
  },
  sessionRowActionBtn: {
    paddingHorizontal: 6,
    paddingVertical: 10,
  },
  renameInput: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 14,
  },
  emptyBox: {
    paddingVertical: 32,
    paddingHorizontal: 18,
    alignItems: 'center',
  },
});
