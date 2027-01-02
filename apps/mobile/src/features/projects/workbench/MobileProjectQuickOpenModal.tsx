import { normalizeProjectFolderRelDir } from '@tidehand/composer-kit';
import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Keyboard, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useKeyboardHeight } from '../../../components/KeyboardAwareBottomSheet';
import { Reicon } from '../../../components/Reicon';
import { useReliableWindowDimensions } from '../../../components/ResponsiveLayout';
import { SafeModal } from '../../../components/SafeModal';
import { mobileToast } from '../../../components/toast';
import { useRemoteActions } from '../../../context/RemoteAppContext';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../../theme/tokens';
import type { MobileProjectConversationSummary, MobileProjectSearchFileHit } from '../projectClient';
import { parentFolderBadgeLabel, resolveProjectEntryIcon } from '../tree/projectPinnedDirsStore';

export type ProjectQuickOpenMode = 'files' | 'body' | 'all';

export function MobileProjectQuickOpenModal(props: {
  visible: boolean;
  theme: MobileTheme;
  language: MobileLanguage;
  projectId?: string;
  initialQuery?: string;
  initialMode?: ProjectQuickOpenMode;
  activeFolderScope?: string;
  recentRelPaths: readonly string[];
  canEdit: boolean;
  isOnline: boolean;
  supportsSearch: boolean;
  onOpenFile: (relPath: string) => void;
  onOpenConversation: (conv: MobileProjectConversationSummary) => void;
  onCreateNote?: (title: string, parentRelDir: string) => Promise<void>;
  onClose: () => void;
}) {
  const { visible, theme, language, projectId } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const insets = useSafeAreaInsets();
  const keyboardHeight = useKeyboardHeight();
  const { height: windowHeight } = useReliableWindowDimensions();
  const { searchProject } = useRemoteActions();

  const [query, setQuery] = useState(props.initialQuery ?? '');
  const [mode, setMode] = useState<ProjectQuickOpenMode>(props.initialMode ?? 'all');
  const [folderScope, setFolderScope] = useState<string>(() =>
    normalizeProjectFolderRelDir(props.activeFolderScope ?? ''),
  );
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [fileHits, setFileHits] = useState<MobileProjectSearchFileHit[]>([]);
  const [convHits, setConvHits] = useState<MobileProjectConversationSummary[]>([]);

  useEffect(() => {
    if (!visible) return;
    setQuery(props.initialQuery ?? '');
    setMode(props.initialMode ?? 'all');
    setFolderScope(normalizeProjectFolderRelDir(props.activeFolderScope ?? ''));
  }, [props.activeFolderScope, props.initialMode, props.initialQuery, visible]);

  useEffect(() => {
    if (!visible || !projectId || !props.isOnline || !props.supportsSearch) {
      setFileHits([]);
      setConvHits([]);
      setLoading(false);
      return;
    }
    const trimmed = query.trim();
    if (!trimmed) {
      setFileHits([]);
      setConvHits([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(() => {
      const cleanScope = normalizeProjectFolderRelDir(folderScope);
      const effectiveQuery = cleanScope ? `in:${cleanScope} ${trimmed}` : trimmed;
      const plainFileNeedle = trimmed
        .replace(/\b(?:tag|in):\S+/gi, '')
        .trim()
        .toLowerCase();
      void searchProject({ projectId, query: effectiveQuery, limit: 30 })
        .then((res) => {
          if (cancelled) return;
          const files = res.files ?? [];
          setFileHits(
            mode === 'files' && plainFileNeedle.length > 0
              ? files.filter(
                  (f) =>
                    f.title.toLowerCase().includes(plainFileNeedle) ||
                    f.relPath.toLowerCase().includes(plainFileNeedle),
                )
              : files,
          );
          setConvHits(mode === 'all' ? (res.conversations ?? []) : []);
        })
        .catch(() => {
          if (!cancelled) {
            setFileHits([]);
            setConvHits([]);
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [folderScope, mode, projectId, props.isOnline, props.supportsSearch, query, searchProject, visible]);

  const recentItems = useMemo(
    () =>
      props.recentRelPaths.slice(0, 12).map((relPath) => {
        const name = relPath.split('/').pop() || relPath;
        const dot = name.lastIndexOf('.');
        const ext = dot > 0 ? name.slice(dot).toLowerCase() : '';
        return { relPath, name, ext, parent: parentFolderBadgeLabel(relPath) };
      }),
    [props.recentRelPaths],
  );

  const cleanCreateTitle = query
    .trim()
    .replace(/\b(?:tag|in):\S+/gi, '')
    .replace(/[/\\:*?"<>|\0]+/g, '-')
    .replace(/^\.+|\.+$/g, '')
    .trim();

  const handleCreateFromQuery = async () => {
    if (!props.onCreateNote || !cleanCreateTitle || creating) return;
    setCreating(true);
    try {
      const fileName = /\.(md|markdown)$/i.test(cleanCreateTitle) ? cleanCreateTitle : `${cleanCreateTitle}.md`;
      await props.onCreateNote(fileName, normalizeProjectFolderRelDir(folderScope));
      props.onClose();
    } catch (err) {
      mobileToast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const topPad = keyboardHeight > 0 ? Math.max(12, insets.top + 6) : Math.max(44, insets.top + 24);
  const maxCardHeight =
    keyboardHeight > 0
      ? Math.max(230, windowHeight - keyboardHeight - topPad - 14)
      : Math.max(320, Math.round(windowHeight * 0.76));

  const dismissModal = () => {
    Keyboard.dismiss();
    props.onClose();
  };

  return (
    <SafeModal visible={visible} transparent animationType="fade" onRequestClose={dismissModal}>
      <View
        style={[
          styles.backdrop,
          {
            backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet,
            paddingTop: topPad,
          },
        ]}
      >
        <Pressable style={StyleSheet.absoluteFill} onPress={dismissModal} />

        <View
          style={[
            styles.card,
            {
              maxHeight: maxCardHeight,
              backgroundColor: c.surfaceL3,
              borderColor: c.fieldBorder,
              shadowColor: MOBILE_OVERLAY_COLORS.shadow,
            },
          ]}
          testID="projectPad.quickOpenModal"
        >
          <View style={[styles.inputHeader, { borderBottomColor: c.border }]}>
            <Reicon name="search" color={c.muted} size={16} boxSize={20} />
            <TextInput
              autoFocus={!props.initialQuery}
              value={query}
              onChangeText={setQuery}
              placeholder={t('mobile.projects.quickOpenPlaceholder')}
              placeholderTextColor={c.muted}
              accessibilityLabel={t('mobile.projects.quickOpenTitle')}
              style={[styles.input, { color: c.text }]}
              testID="projectQuickOpen.input"
            />
            {query.length > 0 ? (
              <Pressable onPress={() => setQuery('')} hitSlop={6}>
                <Reicon name="closeCircle" color={c.muted} size={15} boxSize={18} />
              </Pressable>
            ) : null}
            <Pressable onPress={dismissModal} hitSlop={8} testID="projectQuickOpen.closeBtn">
              <Reicon name="x" color={c.muted} size={16} boxSize={20} />
            </Pressable>
          </View>

          <View style={[styles.modeBar, { borderBottomColor: c.border }]}>
            <View style={styles.modePills}>
              {(
                [
                  ['all', 'mobile.projects.quickOpenModeAll'],
                  ['files', 'mobile.projects.quickOpenModeFiles'],
                  ['body', 'mobile.projects.quickOpenModeBody'],
                ] as const
              ).map(([id, labelKey]) => {
                const active = mode === id;
                return (
                  <Pressable
                    key={id}
                    onPress={() => setMode(id)}
                    style={[
                      styles.modePill,
                      active ? { backgroundColor: c.selected, borderColor: c.border } : { borderColor: 'transparent' },
                    ]}
                  >
                    <Text style={[styles.modePillText, { color: active ? c.text : c.muted }]}>{t(labelKey)}</Text>
                  </Pressable>
                );
              })}
            </View>

            {folderScope ? (
              <Pressable
                onPress={() => setFolderScope('')}
                style={[styles.scopeChip, { backgroundColor: c.surfaceL2, borderColor: c.border }]}
              >
                <Reicon name="folder" color={c.accent} size={12} boxSize={14} />
                <Text style={[styles.scopeText, { color: c.text }]} numberOfLines={1}>
                  {t('mobile.projects.quickOpenScopeFolder', { dir: folderScope })}
                </Text>
                <Reicon name="x" color={c.muted} size={11} boxSize={13} />
              </Pressable>
            ) : (
              <Text style={[styles.scopeHint, { color: c.muted }]}>{t('mobile.projects.quickOpenScopeAll')}</Text>
            )}
          </View>

          <ScrollView
            style={styles.resultsScroll}
            contentContainerStyle={styles.resultsPad}
            keyboardShouldPersistTaps="handled"
          >
            {query.trim().length === 0 ? (
              recentItems.length === 0 ? (
                <Text style={[styles.emptyText, { color: c.muted }]}>{t('mobile.projects.searchPlaceholder')}</Text>
              ) : (
                <View style={styles.group}>
                  <Text style={[styles.groupLabel, { color: c.muted }]}>{t('mobile.projects.quickOpenRecent')}</Text>
                  {recentItems.map((item) => (
                    <Pressable
                      key={item.relPath}
                      onPress={() => {
                        props.onClose();
                        props.onOpenFile(item.relPath);
                      }}
                      style={({ pressed }) => [styles.hitRow, pressed ? { backgroundColor: c.selected } : null]}
                    >
                      <Reicon
                        name={resolveProjectEntryIcon({ kind: 'file', ext: item.ext })}
                        color={c.textSecondary}
                        size={15}
                        boxSize={18}
                      />
                      <Text style={[styles.hitTitle, { color: c.text }]} numberOfLines={1}>
                        {item.name}
                      </Text>
                      {item.parent ? (
                        <Text style={[styles.hitParent, { color: c.muted }]} numberOfLines={1}>
                          {item.parent}
                        </Text>
                      ) : null}
                    </Pressable>
                  ))}
                </View>
              )
            ) : loading ? (
              <ActivityIndicator style={{ marginVertical: 24 }} color={c.muted} />
            ) : (
              <>
                {fileHits.length > 0 ? (
                  <View style={styles.group}>
                    {convHits.length > 0 ? (
                      <Text style={[styles.groupLabel, { color: c.muted }]}>
                        {t('mobile.projects.searchFilesHeading')}
                      </Text>
                    ) : null}
                    {fileHits.map((hit) => {
                      const slash = hit.relPath.lastIndexOf('/');
                      const parentDir = slash > 0 ? hit.relPath.slice(0, slash) : '';
                      return (
                        <Pressable
                          key={hit.relPath}
                          onPress={() => {
                            props.onClose();
                            props.onOpenFile(hit.relPath);
                          }}
                          style={({ pressed }) => [styles.hitRowCol, pressed ? { backgroundColor: c.selected } : null]}
                        >
                          <View style={styles.hitTopLine}>
                            <Reicon
                              name={resolveProjectEntryIcon({ kind: 'file', ext: hit.ext })}
                              color={c.textSecondary}
                              size={15}
                              boxSize={18}
                            />
                            <Text style={[styles.hitTitle, { color: c.text }]} numberOfLines={1}>
                              {hit.title}
                            </Text>
                            {parentDir ? (
                              <Text style={[styles.hitParent, { color: c.muted }]} numberOfLines={1}>
                                {parentDir}
                              </Text>
                            ) : null}
                          </View>
                          {hit.snippet ? (
                            <Text style={[styles.hitSnippet, { color: c.muted }]} numberOfLines={1}>
                              {hit.snippet}
                            </Text>
                          ) : null}
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}

                {convHits.length > 0 ? (
                  <View style={styles.group}>
                    <Text style={[styles.groupLabel, { color: c.muted }]}>
                      {t('mobile.projects.searchConversationsHeading')}
                    </Text>
                    {convHits.map((conv) => (
                      <Pressable
                        key={conv.sessionId}
                        onPress={() => {
                          props.onClose();
                          props.onOpenConversation(conv);
                        }}
                        style={({ pressed }) => [styles.hitRow, pressed ? { backgroundColor: c.selected } : null]}
                      >
                        <Reicon
                          name={conv.kind === 'group' ? 'users' : 'bots'}
                          color={c.textSecondary}
                          size={15}
                          boxSize={18}
                        />
                        <Text style={[styles.hitTitle, { color: c.text }]} numberOfLines={1}>
                          {conv.title}
                        </Text>
                        <Text style={[styles.hitParent, { color: c.muted }]} numberOfLines={1}>
                          {conv.entityName}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                ) : null}

                {fileHits.length === 0 && convHits.length === 0 ? (
                  <Text style={[styles.emptyText, { color: c.muted }]}>{t('mobile.projects.noSearchResults')}</Text>
                ) : null}

                {props.canEdit && props.isOnline && props.onCreateNote && cleanCreateTitle.length > 0 ? (
                  <Pressable
                    disabled={creating}
                    onPress={() => void handleCreateFromQuery()}
                    style={[styles.createRow, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
                    testID="projectQuickOpen.createNoteBtn"
                  >
                    <Reicon name="plus" color={c.accent} size={15} boxSize={18} />
                    <Text style={[styles.createText, { color: c.text }]} numberOfLines={1}>
                      {t('mobile.projects.quickOpenCreateNote', { title: cleanCreateTitle })}
                    </Text>
                  </Pressable>
                ) : null}
              </>
            )}
          </ScrollView>
        </View>
      </View>
    </SafeModal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    alignItems: 'center',
    paddingHorizontal: 18,
  },
  card: {
    width: '100%',
    maxWidth: 580,
    maxHeight: '78%',
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    shadowOffset: { width: 0, height: 14 },
    shadowOpacity: 0.16,
    shadowRadius: 28,
    elevation: 12,
  },
  inputHeader: {
    height: 48,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  input: {
    flex: 1,
    fontSize: 15,
    paddingVertical: 0,
  },
  modeBar: {
    minHeight: 38,
    paddingHorizontal: 12,
    paddingVertical: 5,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  modePills: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  modePill: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
  },
  modePillText: {
    fontSize: 12,
    fontWeight: '600',
  },
  scopeChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 210,
  },
  scopeText: {
    fontSize: 11,
    fontWeight: '500',
    flexShrink: 1,
  },
  scopeHint: {
    fontSize: 11.5,
  },
  resultsScroll: {
    flexShrink: 1,
  },
  resultsPad: {
    padding: 10,
    gap: 10,
  },
  group: {
    gap: 3,
  },
  groupLabel: {
    fontSize: 11,
    fontWeight: '600',
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  hitRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: 10,
  },
  hitRowCol: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 10,
    gap: 3,
  },
  hitTopLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  hitTitle: {
    flex: 1,
    fontSize: 13.5,
    fontWeight: '500',
  },
  hitParent: {
    fontSize: 11.5,
    maxWidth: '42%',
  },
  hitSnippet: {
    fontSize: 11.5,
    paddingLeft: 26,
  },
  emptyText: {
    fontSize: 13,
    textAlign: 'center',
    paddingVertical: 22,
  },
  createRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: 4,
  },
  createText: {
    flex: 1,
    fontSize: 13,
    fontWeight: '600',
  },
});
