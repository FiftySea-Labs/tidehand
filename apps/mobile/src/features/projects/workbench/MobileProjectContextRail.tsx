import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Reicon } from '../../../components/Reicon';
import { SafeModal } from '../../../components/SafeModal';
import { mobileToast } from '../../../components/toast';
import { useRemoteActions } from '../../../context/RemoteAppContext';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../../theme/tokens';
import type { MobileProjectBacklinkEntry } from '../projectClient';
import type { MobileProjectFileContextResult } from '../projectV10Client';

export interface ParsedDocHeading {
  level: number;
  title: string;
  offset: number;
  lineIndex: number;
}

export function extractMarkdownHeadings(markdown: string): ParsedDocHeading[] {
  if (!markdown) return [];
  const lines = markdown.split('\n');
  const out: ParsedDocHeading[] = [];
  let inFence = false;
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
    } else if (!inFence) {
      const m = /^(#{1,4})\s+(.+?)\s*#*$/.exec(line);
      if (m) {
        out.push({
          level: m[1]!.length,
          title: m[2]!.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, target, alias) => alias || target).trim(),
          offset,
          lineIndex: i,
        });
      }
    }
    offset += line.length + 1;
  }
  return out;
}

export function MobileProjectContextRail(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  projectId?: string;
  relPath: string;
  markdownContent: string;
  isMarkdown: boolean;
  supportsV10: boolean;
  isOnline: boolean;
  canEdit: boolean;
  fsRevision?: unknown;
  width: number;
  asSheet?: boolean;
  visible: boolean;
  fallbackBacklinks?: readonly MobileProjectBacklinkEntry[];
  onClose: () => void;
  onJumpHeading: (heading: ParsedDocHeading) => void;
  onOpenFile: (relPath: string, lineNumber?: number) => void;
  onCreateOrOpenWikiTarget?: (rawTarget: string) => void;
  onInsertWikiLink?: (stem: string) => void;
  onMutated?: () => void;
}) {
  const { theme, language, projectId, relPath, supportsV10, isOnline, canEdit } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const { getProjectFileContext, linkProjectMention } = useRemoteActions();

  const [ctx, setCtx] = useState<MobileProjectFileContextResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [linkingKey, setLinkingKey] = useState<string | null>(null);

  const headings = useMemo(
    () => (props.isMarkdown ? extractMarkdownHeadings(props.markdownContent) : []),
    [props.isMarkdown, props.markdownContent],
  );

  const loadContext = useCallback(() => {
    if (!props.visible || !projectId || !supportsV10 || !isOnline) {
      setCtx(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void getProjectFileContext({ projectId, relPath })
      .then((res) => {
        if (!cancelled) setCtx(res);
      })
      .catch(() => {
        if (!cancelled) setCtx(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [getProjectFileContext, isOnline, projectId, props.fsRevision, props.visible, relPath, supportsV10]);

  useEffect(() => loadContext(), [loadContext]);

  if (!props.visible) return null;

  const targetStem = (relPath.split('/').pop() ?? relPath).replace(/\.(md|markdown)$/i, '');
  const backlinks = ctx?.backlinks ?? props.fallbackBacklinks ?? [];

  const handleLinkMention = async (item: { relPath: string; lineNumber: number; matchedTerm: string }) => {
    if (!projectId || !canEdit || linkingKey) return;
    const key = `${item.relPath}:${item.lineNumber}`;
    setLinkingKey(key);
    try {
      await linkProjectMention({
        projectId,
        sourceRelPath: item.relPath,
        lineNumber: item.lineNumber,
        matchedTerm: item.matchedTerm,
        targetLink: targetStem,
      });
      mobileToast.success(t('mobile.projects.contextMentionLinked'));
      props.onMutated?.();
      loadContext();
    } catch (err) {
      mobileToast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLinkingKey(null);
    }
  };

  const body = (
    <View
      style={[
        props.asSheet ? styles.sheetBody : [styles.railRoot, { width: props.width }],
        {
          backgroundColor: props.asSheet ? c.surfaceL3 : c.surface,
          borderLeftColor: c.border,
        },
      ]}
      testID="projectViewer.contextRail"
    >
      <View style={[styles.headerRow, { borderBottomColor: c.border }]}>
        <Text style={[styles.headerTitle, { color: c.text }]} numberOfLines={1}>
          {t('mobile.projects.contextRailToggle')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8} accessibilityRole="button">
          <Reicon name="x" color={c.muted} size={14} boxSize={18} />
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.scrollPad} keyboardShouldPersistTaps="handled">
        {props.isMarkdown ? (
          <View style={styles.section}>
            <Text style={[styles.sectionLabel, { color: c.muted }]}>{t('mobile.projects.contextOutline')}</Text>
            {headings.length === 0 ? (
              <Text style={[styles.emptyHint, { color: c.muted }]}>{t('mobile.projects.outlineEmpty')}</Text>
            ) : (
              headings.map((h, idx) => (
                <Pressable
                  key={`${h.offset}-${idx}`}
                  onPress={() => {
                    props.onJumpHeading(h);
                    if (props.asSheet) props.onClose();
                  }}
                  style={({ pressed }) => [
                    styles.itemRow,
                    {
                      paddingLeft: 8 + Math.max(0, h.level - 1) * 10,
                      backgroundColor: pressed ? c.quiet : 'transparent',
                    },
                  ]}
                >
                  <Text
                    style={[styles.itemTitle, { color: c.text, fontWeight: h.level <= 2 ? '600' : '400' }]}
                    numberOfLines={1}
                  >
                    {h.title}
                  </Text>
                </Pressable>
              ))
            )}
          </View>
        ) : null}

        <View style={styles.section}>
          <Text style={[styles.sectionLabel, { color: c.muted }]}>
            {t('mobile.projects.backlinksTitle', { count: backlinks.length })}
          </Text>
          {loading && !ctx ? (
            <ActivityIndicator size="small" color={c.muted} style={{ alignSelf: 'flex-start', marginLeft: 8 }} />
          ) : backlinks.length === 0 ? (
            <Text style={[styles.emptyHint, { color: c.muted }]}>{t('mobile.projects.contextNoBacklinks')}</Text>
          ) : (
            backlinks.map((bl) => (
              <Pressable
                key={bl.relPath}
                onPress={() => {
                  props.onOpenFile(bl.relPath);
                  if (props.asSheet) props.onClose();
                }}
                style={({ pressed }) => [styles.itemRow, pressed ? { backgroundColor: c.quiet } : null]}
              >
                <Text style={[styles.itemTitle, { color: c.text, fontWeight: '500' }]} numberOfLines={1}>
                  {bl.title}
                </Text>
                {'snippet' in bl && bl.snippet ? (
                  <Text style={[styles.itemSub, { color: c.muted }]} numberOfLines={2}>
                    {bl.snippet}
                  </Text>
                ) : (
                  <Text style={[styles.itemSub, { color: c.muted }]} numberOfLines={1}>
                    {bl.relPath}
                  </Text>
                )}
              </Pressable>
            ))
          )}
        </View>

        {ctx && ctx.outgoingLinks.length > 0 ? (
          <View style={styles.section}>
            <Text style={[styles.sectionLabel, { color: c.muted }]}>
              {t('mobile.projects.contextOutgoing', { count: ctx.outgoingLinks.length })}
            </Text>
            {ctx.outgoingLinks.map((lnk) => (
              <Pressable
                key={lnk.rawTarget}
                onPress={() => {
                  if (lnk.resolvedRelPath) props.onOpenFile(lnk.resolvedRelPath);
                  else props.onCreateOrOpenWikiTarget?.(lnk.rawTarget);
                  if (props.asSheet) props.onClose();
                }}
                style={({ pressed }) => [styles.itemRow, pressed ? { backgroundColor: c.quiet } : null]}
              >
                <View style={styles.inlineRow}>
                  <Text
                    style={[
                      styles.itemTitle,
                      {
                        color: lnk.exists ? c.text : c.muted,
                        flex: 1,
                      },
                    ]}
                    numberOfLines={1}
                  >
                    {lnk.title ?? lnk.rawTarget}
                  </Text>
                  {!lnk.exists && canEdit ? (
                    <Text style={[styles.createTag, { color: c.accent }]}>
                      {t('mobile.projects.contextCreateNote')}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
            ))}
          </View>
        ) : null}

        {ctx && ctx.unlinkedMentions.length > 0 ? (
          <View style={styles.section}>
            <Text style={[styles.sectionLabel, { color: c.muted }]}>
              {t('mobile.projects.contextUnlinked', { count: ctx.unlinkedMentions.length })}
            </Text>
            {ctx.unlinkedMentions.map((m) => {
              const key = `${m.relPath}:${m.lineNumber}`;
              return (
                <View key={key} style={styles.mentionWrap}>
                  <Pressable
                    onPress={() => {
                      props.onOpenFile(m.relPath, m.lineNumber);
                      if (props.asSheet) props.onClose();
                    }}
                    style={styles.mentionTextCol}
                  >
                    <Text style={[styles.itemTitle, { color: c.text, fontWeight: '500' }]} numberOfLines={1}>
                      {m.title}
                    </Text>
                    <Text style={[styles.itemSub, { color: c.muted }]} numberOfLines={2}>
                      {m.snippet}
                    </Text>
                  </Pressable>
                  {canEdit ? (
                    <Pressable
                      disabled={linkingKey === key}
                      onPress={() => void handleLinkMention(m)}
                      style={[styles.miniActionBtn, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
                    >
                      <Text style={[styles.miniActionText, { color: c.text }]}>
                        {t('mobile.projects.contextLinkBtn')}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : null}

        {ctx && ctx.relatedNotes.length > 0 ? (
          <View style={styles.section}>
            <View style={styles.inlineLabel}>
              <Reicon name="sparkles" color={c.accent} size={12} boxSize={14} />
              <Text style={[styles.sectionLabel, { color: c.muted }]}>{t('mobile.projects.contextRelated')}</Text>
            </View>
            {ctx.relatedNotes.map((rel) => (
              <View key={rel.relPath} style={styles.mentionWrap}>
                <Pressable
                  onPress={() => {
                    props.onOpenFile(rel.relPath);
                    if (props.asSheet) props.onClose();
                  }}
                  style={styles.mentionTextCol}
                >
                  <Text style={[styles.itemTitle, { color: c.text, fontWeight: '500' }]} numberOfLines={1}>
                    {rel.title}
                  </Text>
                  {rel.sharedTags && rel.sharedTags.length > 0 ? (
                    <Text style={[styles.itemSub, { color: c.muted }]} numberOfLines={1}>
                      {rel.sharedTags.map((tg) => `#${tg}`).join(' ')}
                    </Text>
                  ) : null}
                </Pressable>
                {canEdit && props.onInsertWikiLink ? (
                  <Pressable
                    onPress={() => props.onInsertWikiLink?.(rel.relPath.replace(/\.(md|markdown)$/i, ''))}
                    style={[styles.miniActionBtn, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
                  >
                    <Text style={[styles.miniActionText, { color: c.text }]}>+[[ ]]</Text>
                  </Pressable>
                ) : null}
              </View>
            ))}
          </View>
        ) : null}
      </ScrollView>
    </View>
  );

  if (!props.asSheet) return body;

  return (
    <SafeModal visible transparent animationType="fade" onRequestClose={props.onClose}>
      <View style={[styles.modalBackdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={props.onClose} />
        <View style={[styles.sheetCard, { borderColor: c.fieldBorder }]}>{body}</View>
      </View>
    </SafeModal>
  );
}

const styles = StyleSheet.create({
  railRoot: {
    borderLeftWidth: StyleSheet.hairlineWidth,
    flexShrink: 0,
  },
  sheetBody: {
    maxHeight: 520,
    borderRadius: 20,
    overflow: 'hidden',
  },
  modalBackdrop: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  sheetCard: {
    width: '100%',
    maxWidth: 440,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  headerRow: {
    height: 38,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitle: {
    fontSize: 12.5,
    fontWeight: '600',
    flex: 1,
  },
  scrollPad: {
    padding: 10,
    gap: 14,
  },
  section: {
    gap: 4,
  },
  inlineLabel: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 6,
  },
  sectionLabel: {
    fontSize: 11,
    fontWeight: '600',
    paddingHorizontal: 6,
  },
  emptyHint: {
    fontSize: 11.5,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  itemRow: {
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 7,
    gap: 2,
  },
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  itemTitle: {
    fontSize: 12.5,
  },
  itemSub: {
    fontSize: 11,
    lineHeight: 15,
  },
  createTag: {
    fontSize: 10.5,
    fontWeight: '600',
  },
  mentionWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 6,
    paddingVertical: 4,
  },
  mentionTextCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  miniActionBtn: {
    paddingHorizontal: 7,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    flexShrink: 0,
  },
  miniActionText: {
    fontSize: 10.5,
    fontWeight: '600',
  },
});
