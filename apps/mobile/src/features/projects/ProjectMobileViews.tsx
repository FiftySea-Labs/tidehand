import { useEffect, useState } from 'react';
import { Image, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Reicon, type ReiconName } from '../../components/Reicon';
import { RichMessageContent } from '../../components/RichMessageContent';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import type {
  MobileProjectBacklinkEntry,
  MobileProjectConversationSummary,
  MobileProjectDirResponse,
  MobileProjectFileEntry,
  MobileProjectFileReadResult,
  MobileProjectFrontmatterValue,
  MobileProjectSchedulesSummary,
  MobileProjectSearchFileHit,
} from './projectClient';

function iconForFile(entry: { kind?: 'file' | 'dir'; ext: string }): ReiconName {
  if (entry.kind === 'dir') return 'folder';
  if (entry.ext === '.pdf') return 'filePdf';
  if (entry.ext === '.csv' || entry.ext === '.tsv') return 'table';
  if (entry.ext === '.png' || entry.ext === '.jpg' || entry.ext === '.jpeg' || entry.ext === '.webp') return 'image';
  if (entry.ext === '.ts' || entry.ext === '.js' || entry.ext === '.py' || entry.ext === '.json') return 'fileCode';
  return 'fileText';
}

function stripFrontmatterBlock(content: string): string {
  if (!content.startsWith('---\n') && !content.startsWith('---\r\n')) return content;
  const endMatch = content.slice(3).match(/\r?\n---(?:\r?\n|$)/);
  if (!endMatch || endMatch.index === undefined) return content;
  return content.slice(3 + endMatch.index + endMatch[0].length).replace(/^\r?\n+/, '');
}

export function MobileProjectFileBrowser(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  relDir: string;
  dirData: MobileProjectDirResponse | null;
  selectedRelPath?: string;
  filter: 'all' | 'md' | 'pdf' | 'media' | 'sheet';
  sort: 'name' | 'recent';
  searchQuery: string;
  searchHits: MobileProjectSearchFileHit[];
  supportsSearch?: boolean;
  canEdit: boolean;
  isOwner?: boolean;
  onFilterChange: (next: 'all' | 'md' | 'pdf' | 'media' | 'sheet') => void;
  onSortToggle: () => void;
  onSearchChange: (q: string) => void;
  onOpenCreate: () => void;
  onNavigateDir: (relDir: string) => void;
  onSelectFile: (entry: MobileProjectFileEntry) => void;
  onOpenSearchHit: (relPath: string) => void;
  onEntryMenu?: (entry: MobileProjectFileEntry) => void;
}) {
  const { theme, language, dirData } = props;
  const parentDir = props.relDir.includes('/') ? props.relDir.slice(0, props.relDir.lastIndexOf('/')) : '';
  const isSearching = props.searchQuery.trim().length > 0;

  return (
    <ScrollView contentContainerStyle={styles.listPad} keyboardShouldPersistTaps="handled">
      {/* Full-project search input (requires host projects-v2) */}
      {props.supportsSearch !== false ? (
        <View
          style={[styles.searchRow, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.fieldBorder }]}
        >
          <Reicon name="search" color={theme.colors.muted} size={14} boxSize={18} />
          <TextInput
            value={props.searchQuery}
            onChangeText={props.onSearchChange}
            placeholder={tMobile(language, 'mobile.projects.searchPlaceholder')}
            placeholderTextColor={theme.colors.muted}
            style={[styles.searchInput, { color: theme.colors.text }]}
          />
          {isSearching ? (
            <Pressable onPress={() => props.onSearchChange('')} hitSlop={8}>
              <Reicon name="closeCircle" color={theme.colors.muted} size={13} boxSize={16} />
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {isSearching ? (
        props.searchHits.length === 0 ? (
          <Text style={[styles.emptyText, { color: theme.colors.muted }]}>
            {tMobile(language, 'mobile.projects.emptyFolder')}
          </Text>
        ) : (
          props.searchHits.map((hit) => (
            <Pressable
              key={hit.relPath}
              onPress={() => props.onOpenSearchHit(hit.relPath)}
              style={[
                styles.fileRow,
                {
                  backgroundColor:
                    props.selectedRelPath === hit.relPath ? theme.colors.selected : theme.colors.surfaceL2,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Reicon name={iconForFile(hit)} color={theme.colors.textSecondary} size={15} boxSize={20} />
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={[styles.fileName, { color: theme.colors.text }]} numberOfLines={1}>
                  {hit.title}
                </Text>
                <Text style={[styles.metaText, { color: theme.colors.muted }]} numberOfLines={1}>
                  {hit.relPath}
                  {hit.snippet ? ` · ${hit.snippet}` : ''}
                </Text>
              </View>
            </Pressable>
          ))
        )
      ) : (
        <>
          {/* Filter + Sort + New controls */}
          <View style={styles.filterBarRow}>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filterPills}>
              {(
                [
                  ['all', 'mobile.projects.filterAll'],
                  ['md', 'mobile.projects.filterMd'],
                  ['pdf', 'mobile.projects.filterPdf'],
                  ['media', 'mobile.projects.filterMedia'],
                  ['sheet', 'mobile.projects.filterSheet'],
                ] as const
              ).map(([val, labelKey]) => {
                const active = props.filter === val;
                return (
                  <Pressable
                    key={val}
                    onPress={() => props.onFilterChange(val)}
                    style={[
                      styles.filterChip,
                      {
                        backgroundColor: active ? theme.colors.selected : theme.colors.surfaceL2,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text style={[styles.pillText, { color: active ? theme.colors.text : theme.colors.muted }]}>
                      {tMobile(language, labelKey)}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
            <Pressable onPress={props.onSortToggle} style={[styles.ghostBtn, { borderColor: theme.colors.border }]}>
              <Text style={[styles.ghostBtnText, { color: theme.colors.textSecondary }]}>
                {tMobile(language, props.sort === 'name' ? 'mobile.projects.sortName' : 'mobile.projects.sortRecent')}
              </Text>
            </Pressable>
            {props.canEdit ? (
              <Pressable onPress={props.onOpenCreate} style={[styles.ghostBtn, { borderColor: theme.colors.border }]}>
                <Text style={[styles.ghostBtnText, { color: theme.colors.text }]}>+</Text>
              </Pressable>
            ) : null}
          </View>

          {props.relDir ? (
            <Pressable
              onPress={() => props.onNavigateDir(parentDir)}
              style={[styles.crumbRow, { borderColor: theme.colors.border, backgroundColor: theme.colors.surfaceL2 }]}
            >
              <Reicon name="back" color={theme.colors.text} size={14} boxSize={18} />
              <Text style={[styles.crumbText, { color: theme.colors.text }]} numberOfLines={1}>
                {props.relDir}
              </Text>
            </Pressable>
          ) : null}

          {!props.relDir && (dirData?.pinnedEntries?.length ?? 0) > 0 ? (
            <View style={styles.sectionBlock}>
              <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
                {tMobile(language, 'mobile.projects.pinned')}
              </Text>
              {dirData?.pinnedEntries.map((entry) => (
                <Pressable
                  key={`pin:${entry.relPath}`}
                  onPress={() => props.onSelectFile(entry)}
                  style={[
                    styles.fileRow,
                    {
                      backgroundColor:
                        props.selectedRelPath === entry.relPath ? theme.colors.selected : theme.colors.surfaceL2,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Reicon name="pin" color={theme.colors.accent} size={13} boxSize={18} />
                  <Text style={[styles.rowFileName, { color: theme.colors.text }]} numberOfLines={1}>
                    {entry.name}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}

          {(dirData?.entries?.length ?? 0) === 0 ? (
            <Text style={[styles.emptyText, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.projects.emptyFolder')}
            </Text>
          ) : (
            dirData?.entries.map((entry) => (
              <Pressable
                key={entry.relPath}
                onPress={() => {
                  if (entry.kind === 'dir') props.onNavigateDir(entry.relPath);
                  else props.onSelectFile(entry);
                }}
                style={[
                  styles.fileRow,
                  {
                    backgroundColor:
                      props.selectedRelPath === entry.relPath ? theme.colors.selected : theme.colors.surfaceL2,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Reicon name={iconForFile(entry)} color={theme.colors.textSecondary} size={15} boxSize={20} />
                <Text style={[styles.rowFileName, { color: theme.colors.text }]} numberOfLines={1}>
                  {entry.name}
                </Text>
                {entry.aiReadOnly ? (
                  <View style={[styles.pill, { backgroundColor: theme.colors.quiet }]}>
                    <Text style={[styles.pillText, { color: theme.colors.muted }]}>
                      {tMobile(language, 'mobile.projects.aiProtected')}
                    </Text>
                  </View>
                ) : null}
                {entry.hasCompanionNotes ? (
                  <View style={[styles.pill, { backgroundColor: theme.colors.quiet }]}>
                    <Text style={[styles.pillText, { color: theme.colors.muted }]}>
                      {tMobile(language, 'mobile.projects.hasNotes')}
                    </Text>
                  </View>
                ) : null}
                {props.canEdit && props.onEntryMenu && (props.isOwner || !entry.aiReadOnly) ? (
                  <Pressable
                    hitSlop={8}
                    onPress={(e) => {
                      e.stopPropagation?.();
                      props.onEntryMenu?.(entry);
                    }}
                  >
                    <Reicon name="moreHorizontal" color={theme.colors.muted} size={14} boxSize={18} />
                  </Pressable>
                ) : null}
                {entry.kind === 'dir' ? (
                  <Reicon name="chevronRight" color={theme.colors.muted} size={13} boxSize={16} />
                ) : null}
              </Pressable>
            ))
          )}
        </>
      )}
    </ScrollView>
  );
}

export function MobileProjectFileViewer(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  file: MobileProjectFileReadResult;
  backlinks?: MobileProjectBacklinkEntry[];
  offlineCached?: boolean;
  relatedConversations: MobileProjectConversationSummary[];
  canEdit: boolean;
  isOwner?: boolean;
  saving: boolean;
  splitToggleLabel?: string;
  onToggleSplit?: () => void;
  onBack: () => void;
  onSaveContent: (content: string) => Promise<boolean>;
  onPatchFrontmatter?: (patch: Record<string, MobileProjectFrontmatterValue | null>) => Promise<void>;
  onOpenCompanionNotes?: (relPath: string, exists: boolean) => void;
  onOpenLinkedFile?: (relPath: string) => void;
  onSelectConversation: (conv: MobileProjectConversationSummary) => void;
}) {
  const { theme, language, file } = props;
  const [editing, setEditing] = useState(false);
  const [previewDraft, setPreviewDraft] = useState(false);
  const [draft, setDraft] = useState(file.content ?? '');
  const [showRelated, setShowRelated] = useState(false);
  const [editingPropKey, setEditingPropKey] = useState<string | null>(null);
  const [propDraftVal, setPropDraftVal] = useState('');
  const [addingProp, setAddingProp] = useState(false);
  const [newPropKey, setNewPropKey] = useState('');
  const [newPropVal, setNewPropVal] = useState('');

  // Reset edit buffer whenever the active file path or version changes so drafts never leak across files.
  useEffect(() => {
    setEditing(false);
    setPreviewDraft(false);
    setDraft(file.content ?? '');
    setShowRelated(false);
    setEditingPropKey(null);
    setAddingProp(false);
  }, [file.relPath, file.sha256, file.content]);

  const isMarkdown = file.ext === '.md' || file.ext === '.markdown';
  const csvTruncated = Boolean(file.csvPreview?.truncated);
  const editable =
    !props.offlineCached &&
    props.canEdit &&
    file.capability.editable &&
    file.capability.tier === 'editable' &&
    !csvTruncated &&
    (props.isOwner === true || !file.capability.aiReadOnly);
  const displayProse = file.frontmatter ? stripFrontmatterBlock(file.content ?? '') : (file.content ?? '');

  function insertMdToken(token: string) {
    setDraft((cur) => `${cur}${cur.endsWith('\n') || !cur ? '' : ' '}${token}`);
  }

  return (
    <View style={styles.viewerRoot}>
      <View
        style={[styles.viewerBar, { borderBottomColor: theme.colors.border, backgroundColor: theme.colors.background }]}
      >
        <Pressable onPress={props.onBack} hitSlop={8} style={styles.inlineBtn}>
          <Reicon name="back" color={theme.colors.text} size={15} boxSize={18} />
          <Text style={[styles.fileName, { color: theme.colors.text }]} numberOfLines={1}>
            {file.name}
          </Text>
        </Pressable>
        <View style={styles.inlineActions}>
          {!editing && props.onToggleSplit && props.splitToggleLabel ? (
            <Pressable onPress={props.onToggleSplit} style={[styles.ghostBtn, { borderColor: theme.colors.border }]}>
              <Text style={[styles.ghostBtnText, { color: theme.colors.textSecondary }]}>{props.splitToggleLabel}</Text>
            </Pressable>
          ) : null}
          {!editing ? (
            <Pressable
              onPress={() => setShowRelated((v) => !v)}
              style={[styles.ghostBtn, { borderColor: theme.colors.border }]}
            >
              <Text style={[styles.ghostBtnText, { color: theme.colors.textSecondary }]}>
                {tMobile(language, 'mobile.projects.relatedConversations', {
                  count: props.relatedConversations.length,
                })}
              </Text>
            </Pressable>
          ) : null}
          {editable ? (
            editing ? (
              <>
                {isMarkdown ? (
                  <Pressable
                    onPress={() => setPreviewDraft((v) => !v)}
                    style={[styles.ghostBtn, { borderColor: theme.colors.border }]}
                  >
                    <Text style={[styles.ghostBtnText, { color: theme.colors.textSecondary }]}>
                      {tMobile(language, previewDraft ? 'mobile.projects.edit' : 'mobile.projects.preview')}
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  onPress={() => {
                    setDraft(file.content ?? '');
                    setEditing(false);
                    setPreviewDraft(false);
                  }}
                  style={[styles.ghostBtn, { borderColor: theme.colors.border }]}
                >
                  <Text style={[styles.ghostBtnText, { color: theme.colors.textSecondary }]}>
                    {tMobile(language, 'mobile.projects.cancel')}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={props.saving}
                  onPress={() => {
                    void props.onSaveContent(draft).then((ok) => {
                      if (ok) {
                        setEditing(false);
                        setPreviewDraft(false);
                      }
                    });
                  }}
                  style={[
                    styles.neutralCta,
                    { backgroundColor: theme.colors.ctaNeutral, opacity: props.saving ? 0.5 : 1 },
                  ]}
                >
                  <Text style={[styles.neutralCtaText, { color: theme.colors.onCtaNeutral }]}>
                    {props.saving
                      ? tMobile(language, 'mobile.projects.saving')
                      : tMobile(language, 'mobile.projects.save')}
                  </Text>
                </Pressable>
              </>
            ) : (
              <Pressable
                onPress={() => {
                  setDraft(file.content ?? '');
                  setEditing(true);
                  setPreviewDraft(false);
                }}
                style={[styles.ghostBtn, { borderColor: theme.colors.border }]}
              >
                <Text style={[styles.ghostBtnText, { color: theme.colors.text }]}>
                  {tMobile(language, 'mobile.projects.edit')}
                </Text>
              </Pressable>
            )
          ) : null}
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.viewerPad} keyboardShouldPersistTaps="handled">
        {props.offlineCached ? (
          <View style={[styles.frontmatterRail, { borderLeftColor: theme.colors.warning }]}>
            <Text style={[styles.metaText, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.projects.offlineReadOnly')}
            </Text>
          </View>
        ) : null}

        {showRelated ? (
          <View style={[styles.cardL2, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}>
            {props.relatedConversations.length === 0 ? (
              <Text style={[styles.metaText, { color: theme.colors.muted }]}>
                {tMobile(language, 'mobile.projects.noRelatedConversations')}
              </Text>
            ) : (
              props.relatedConversations.map((conv) => (
                <Pressable
                  key={conv.sessionId}
                  onPress={() => props.onSelectConversation(conv)}
                  style={styles.relatedRow}
                >
                  <Text style={[styles.fileName, { color: theme.colors.text }]} numberOfLines={1}>
                    {conv.title}
                  </Text>
                  <Text style={[styles.metaText, { color: theme.colors.muted }]}>{conv.entityName}</Text>
                </Pressable>
              ))
            )}
          </View>
        ) : null}

        {/* Structured YAML Frontmatter Properties Panel */}
        {!editing && isMarkdown && (file.frontmatter || (editable && props.onPatchFrontmatter)) ? (
          <View style={[styles.frontmatterRail, { borderLeftColor: theme.colors.fieldBorder }]}>
            <View style={styles.propHeaderRow}>
              <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
                {tMobile(language, 'mobile.projects.propertiesTitle', {
                  count: Object.keys(file.frontmatter ?? {}).length,
                })}
              </Text>
              {editable && props.onPatchFrontmatter ? (
                <Pressable onPress={() => setAddingProp((v) => !v)}>
                  <Text style={[styles.metaText, { color: theme.colors.accent }]}>
                    + {tMobile(language, 'mobile.projects.addProperty')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
            {Object.entries(file.frontmatter ?? {}).map(([k, v]) => (
              <View key={k} style={styles.propRow}>
                <Text style={[styles.metaText, { color: theme.colors.muted, minWidth: 74 }]}>{k}:</Text>
                {editingPropKey === k ? (
                  <View style={styles.propEditInline}>
                    <TextInput
                      value={propDraftVal}
                      onChangeText={setPropDraftVal}
                      style={[
                        styles.propInput,
                        {
                          color: theme.colors.text,
                          borderColor: theme.colors.fieldBorder,
                          backgroundColor: theme.colors.surfaceL2,
                        },
                      ]}
                    />
                    <Pressable
                      onPress={() => {
                        const raw = propDraftVal.trim();
                        const nextVal: MobileProjectFrontmatterValue | null = !raw
                          ? null
                          : Array.isArray(v)
                            ? raw
                                .split(/[,，]/)
                                .map((s) => s.trim())
                                .filter(Boolean)
                            : raw;
                        setEditingPropKey(null);
                        void props.onPatchFrontmatter?.({ [k]: nextVal });
                      }}
                    >
                      <Text style={[styles.metaText, { color: theme.colors.accent }]}>✓</Text>
                    </Pressable>
                  </View>
                ) : (
                  <Pressable
                    style={{ flex: 1 }}
                    onPress={() => {
                      if (!editable || !props.onPatchFrontmatter) return;
                      setEditingPropKey(k);
                      setPropDraftVal(Array.isArray(v) ? v.join(', ') : String(v));
                    }}
                  >
                    <Text style={[styles.metaText, { color: theme.colors.text }]}>
                      {Array.isArray(v) ? v.map((t) => `#${t}`).join(' ') : String(v)}
                    </Text>
                  </Pressable>
                )}
              </View>
            ))}
            {addingProp ? (
              <View style={styles.propEditInline}>
                <TextInput
                  value={newPropKey}
                  onChangeText={setNewPropKey}
                  placeholder="key"
                  placeholderTextColor={theme.colors.muted}
                  style={[styles.propInput, { color: theme.colors.text, borderColor: theme.colors.fieldBorder }]}
                />
                <TextInput
                  value={newPropVal}
                  onChangeText={setNewPropVal}
                  placeholder="value"
                  placeholderTextColor={theme.colors.muted}
                  style={[styles.propInput, { color: theme.colors.text, borderColor: theme.colors.fieldBorder }]}
                />
                <Pressable
                  onPress={() => {
                    const k = newPropKey.trim();
                    const v = newPropVal.trim();
                    setAddingProp(false);
                    setNewPropKey('');
                    setNewPropVal('');
                    if (k && v) void props.onPatchFrontmatter?.({ [k]: v });
                  }}
                >
                  <Text style={[styles.metaText, { color: theme.colors.accent }]}>✓</Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        ) : null}

        {file.capability.tier === 'editable' ? (
          editing ? (
            previewDraft && isMarkdown ? (
              <RichMessageContent text={stripFrontmatterBlock(draft)} language={language} selectable={true} />
            ) : (
              <View style={{ gap: 8 }}>
                {isMarkdown ? (
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={styles.mdFormatBar}
                  >
                    {[
                      ['H1', '# '],
                      ['H2', '## '],
                      ['B', '**bold**'],
                      ['I', '*italic*'],
                      ['☐', '- [ ] '],
                      ['</>', '`code`'],
                      ['[[]]', '[['],
                    ].map(([label, token]) => (
                      <Pressable
                        key={label}
                        onPress={() => insertMdToken(token)}
                        style={[
                          styles.ghostBtn,
                          { borderColor: theme.colors.border, backgroundColor: theme.colors.surfaceL2 },
                        ]}
                      >
                        <Text style={[styles.ghostBtnText, { color: theme.colors.text }]}>{label}</Text>
                      </Pressable>
                    ))}
                  </ScrollView>
                ) : null}
                <TextInput
                  multiline
                  value={draft}
                  onChangeText={setDraft}
                  textAlignVertical="top"
                  style={[
                    styles.editorInput,
                    {
                      backgroundColor: theme.colors.surfaceL2,
                      borderColor: theme.colors.fieldBorder,
                      color: theme.colors.text,
                    },
                  ]}
                />
              </View>
            )
          ) : file.csvPreview ? (
            <View style={styles.csvContainer}>
              {csvTruncated ? (
                <Text style={[styles.metaText, { color: theme.colors.muted, marginBottom: 8 }]}>
                  {tMobile(language, 'mobile.projects.csvTruncatedHint')}
                </Text>
              ) : null}
              <ScrollView horizontal showsHorizontalScrollIndicator>
                <View
                  style={[
                    styles.csvTable,
                    { borderColor: theme.colors.border, backgroundColor: theme.colors.surfaceL2 },
                  ]}
                >
                  <View
                    style={[
                      styles.csvRow,
                      { backgroundColor: theme.colors.quiet, borderBottomColor: theme.colors.border },
                    ]}
                  >
                    {file.csvPreview.headers.map((header, hIdx) => (
                      <Text
                        key={`h-${hIdx}`}
                        style={[styles.csvCell, styles.csvHeaderText, { color: theme.colors.textSecondary }]}
                      >
                        {header}
                      </Text>
                    ))}
                  </View>
                  {file.csvPreview.rows.map((row, rIdx) => (
                    <View key={`r-${rIdx}`} style={[styles.csvRow, { borderBottomColor: theme.colors.border }]}>
                      {row.map((cell, cIdx) => (
                        <Text key={`c-${cIdx}`} style={[styles.csvCell, { color: theme.colors.text }]}>
                          {cell}
                        </Text>
                      ))}
                    </View>
                  ))}
                </View>
              </ScrollView>
            </View>
          ) : isMarkdown ? (
            <RichMessageContent text={displayProse} language={language} selectable={true} />
          ) : (
            <Text selectable style={[styles.proseText, { color: theme.colors.text }]}>
              {displayProse}
            </Text>
          )
        ) : file.dataUrl ? (
          <View
            style={[
              styles.cardL2,
              { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border, alignItems: 'center' },
            ]}
          >
            <Image source={{ uri: file.dataUrl }} style={styles.previewImage} resizeMode="contain" />
          </View>
        ) : (
          <View style={[styles.cardL2, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}>
            <Text style={[styles.fileName, { color: theme.colors.text }]}>{file.name}</Text>
            <Text style={[styles.metaText, { color: theme.colors.muted, marginTop: 6 }]}>
              {tMobile(language, 'mobile.projects.readOnlyHint')}
            </Text>
            {file.ext === '.pdf' &&
            props.onOpenCompanionNotes &&
            (Boolean(file.capability.companionNotesRelPath) || props.canEdit) ? (
              <Pressable
                onPress={() =>
                  props.onOpenCompanionNotes?.(
                    file.capability.companionNotesRelPath ?? `${file.relPath.replace(/\.pdf$/i, '')}.notes.md`,
                    Boolean(file.capability.companionNotesRelPath),
                  )
                }
                style={[
                  styles.neutralCta,
                  { backgroundColor: theme.colors.ctaNeutral, alignSelf: 'flex-start', marginTop: 12 },
                ]}
              >
                <Text style={[styles.neutralCtaText, { color: theme.colors.onCtaNeutral }]}>
                  {tMobile(language, 'mobile.projects.openCompanionNotes')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        )}

        {/* Backlinks Footer */}
        {!editing && isMarkdown && (props.backlinks?.length ?? 0) > 0 ? (
          <View style={[styles.cardL2, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}>
            <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.projects.backlinksTitle', { count: props.backlinks?.length ?? 0 })}
            </Text>
            {props.backlinks?.map((bl) => (
              <Pressable
                key={bl.relPath}
                onPress={() => props.onOpenLinkedFile?.(bl.relPath)}
                style={styles.relatedRow}
              >
                <Text style={[styles.fileName, { color: theme.colors.text }]}>{bl.title}</Text>
                <Text style={[styles.metaText, { color: theme.colors.muted }]} numberOfLines={1}>
                  {bl.relPath}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}

export function MobileProjectFlowsView(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  flows: Array<{ id: string; name: string; goal?: string }>;
  onRunFlow: (flowId: string) => Promise<void>;
}) {
  const { theme, language } = props;
  const [busyId, setBusyId] = useState<string | null>(null);

  return (
    <ScrollView contentContainerStyle={styles.listPad}>
      {props.flows.length === 0 ? (
        <Text style={[styles.emptyText, { color: theme.colors.muted }]}>
          {tMobile(language, 'mobile.projects.noFlows')}
        </Text>
      ) : (
        props.flows.map((flow) => (
          <View
            key={flow.id}
            style={[
              styles.scheduleCardShell,
              { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border },
            ]}
          >
            <View style={styles.scheduleCardBody}>
              <View style={{ flex: 1, gap: 3 }}>
                <Text style={[styles.fileName, { color: theme.colors.text }]}>{flow.name}</Text>
                {flow.goal ? (
                  <Text style={[styles.metaText, { color: theme.colors.muted }]} numberOfLines={2}>
                    {flow.goal}
                  </Text>
                ) : null}
              </View>
              <Pressable
                disabled={busyId === flow.id}
                onPress={() => {
                  setBusyId(flow.id);
                  void props.onRunFlow(flow.id).finally(() => setBusyId(null));
                }}
                style={[
                  styles.neutralCta,
                  { backgroundColor: theme.colors.ctaNeutral, opacity: busyId === flow.id ? 0.5 : 1 },
                ]}
              >
                <Text style={[styles.neutralCtaText, { color: theme.colors.onCtaNeutral }]}>
                  {tMobile(language, 'mobile.projects.runFlow')}
                </Text>
              </Pressable>
            </View>
          </View>
        ))
      )}
    </ScrollView>
  );
}

export function MobileProjectTasksView(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  summary: MobileProjectSchedulesSummary | null;
  isOwner: boolean;
  onApprove: (key: string, sha256: string) => Promise<void>;
  onRunNow: (scheduleId: string, expectedVersion?: number) => Promise<void>;
}) {
  const { theme, language, summary } = props;
  const [busyKey, setBusyKey] = useState<string | null>(null);

  return (
    <ScrollView contentContainerStyle={styles.listPad}>
      <View style={[styles.metricsRow, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border }]}>
        <View style={styles.metricCell}>
          <Text style={[styles.metaText, { color: theme.colors.muted }]}>
            {tMobile(language, 'mobile.projects.enabledCount')}
          </Text>
          <Text style={[styles.metricNum, { color: theme.colors.text }]}>{summary?.enabledCount ?? 0}</Text>
        </View>
        <View style={styles.metricCell}>
          <Text style={[styles.metaText, { color: theme.colors.muted }]}>
            {tMobile(language, 'mobile.projects.todayCount')}
          </Text>
          <Text style={[styles.metricNum, { color: theme.colors.text }]}>{summary?.executedTodayCount ?? 0}</Text>
        </View>
        <View style={styles.metricCell}>
          <Text style={[styles.metaText, { color: theme.colors.muted }]}>
            {tMobile(language, 'mobile.projects.failedCount')}
          </Text>
          <Text
            style={[
              styles.metricNum,
              { color: (summary?.failedCount ?? 0) > 0 ? theme.colors.danger : theme.colors.text },
            ]}
          >
            {summary?.failedCount ?? 0}
          </Text>
        </View>
      </View>

      {(summary?.pendingConsents?.length ?? 0) > 0 ? (
        <View
          style={[
            styles.consentCardShell,
            { backgroundColor: theme.colors.surfaceL3, borderColor: theme.colors.fieldBorder },
          ]}
        >
          <View style={[styles.accentRail, { backgroundColor: theme.colors.warning }]} />
          <View style={styles.consentCardBody}>
            <Text style={[styles.fileName, { color: theme.colors.text }]}>
              {tMobile(language, 'mobile.projects.pendingConsentTitle')}
            </Text>
            <Text style={[styles.metaText, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.projects.pendingConsentDesc')}
            </Text>
            {summary?.pendingConsents.map((item, idx) => (
              <View
                key={item.key}
                style={[
                  styles.consentRow,
                  idx > 0
                    ? { borderTopColor: theme.colors.border, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 10 }
                    : undefined,
                ]}
              >
                <View style={{ flex: 1 }}>
                  <Text style={[styles.fileName, { color: theme.colors.text }]}>{item.name}</Text>
                  <Text style={[styles.metaText, { color: theme.colors.muted }]}>
                    {item.kind} · {item.sha256.slice(0, 10)}
                  </Text>
                </View>
                {props.isOwner ? (
                  <Pressable
                    disabled={busyKey === item.key}
                    onPress={() => {
                      setBusyKey(item.key);
                      void props.onApprove(item.key, item.sha256).finally(() => setBusyKey(null));
                    }}
                    style={[
                      styles.neutralCta,
                      { backgroundColor: theme.colors.ctaNeutral, opacity: busyKey === item.key ? 0.5 : 1 },
                    ]}
                  >
                    <Text style={[styles.neutralCtaText, { color: theme.colors.onCtaNeutral }]}>
                      {tMobile(language, 'mobile.projects.approve')}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ))}
          </View>
        </View>
      ) : null}

      {(summary?.items?.length ?? 0) === 0 ? (
        <Text style={[styles.emptyText, { color: theme.colors.muted }]}>
          {tMobile(language, 'mobile.projects.noSchedules')}
        </Text>
      ) : (
        summary?.items.map((item) => (
          <View
            key={item.id}
            style={[
              styles.scheduleCardShell,
              { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border },
            ]}
          >
            {item.hasFailure ? <View style={[styles.accentRail, { backgroundColor: theme.colors.danger }]} /> : null}
            <View style={styles.scheduleCardBody}>
              <View style={{ flex: 1, gap: 3 }}>
                <Text style={[styles.fileName, { color: theme.colors.text }]}>{item.name}</Text>
                <Text style={[styles.metaText, { color: theme.colors.muted }]}>
                  {item.targetName} · {item.rhythmLabel}
                </Text>
                {item.lastSummary ? (
                  <Text style={[styles.metaText, { color: theme.colors.muted }]} numberOfLines={2}>
                    {item.lastSummary}
                  </Text>
                ) : null}
                <View style={styles.dotRow}>
                  {item.recentDots.map((dot, idx) => (
                    <View
                      key={`${item.id}-d-${idx}`}
                      style={[
                        styles.healthDot,
                        {
                          backgroundColor:
                            dot === 'ok'
                              ? theme.colors.success
                              : dot === 'fail'
                                ? theme.colors.danger
                                : dot === 'running'
                                  ? theme.colors.accent
                                  : theme.colors.fieldBorder,
                        },
                      ]}
                    />
                  ))}
                </View>
              </View>
              {item.kind === 'schedule' ? (
                <Pressable
                  disabled={busyKey === item.id}
                  onPress={() => {
                    setBusyKey(item.id);
                    void props.onRunNow(item.id, item.version).finally(() => setBusyKey(null));
                  }}
                  style={[
                    styles.ghostBtn,
                    { borderColor: theme.colors.border, opacity: busyKey === item.id ? 0.5 : 1 },
                  ]}
                >
                  <Text style={[styles.ghostBtnText, { color: theme.colors.text }]}>
                    {tMobile(language, 'mobile.projects.runNow')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ))
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  viewerRoot: { flex: 1 },
  listPad: { padding: 14, gap: 10 },
  viewerPad: { padding: 16, gap: 14 },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    height: 36,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchInput: { flex: 1, fontSize: 13.5, paddingVertical: 0 },
  filterBarRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  filterPills: { gap: 5, paddingRight: 4 },
  filterChip: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  crumbRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  crumbText: { fontSize: 13, fontWeight: '500', flex: 1 },
  sectionBlock: { gap: 6 },
  sectionLabel: { fontSize: 11.5, fontWeight: '600', paddingHorizontal: 4 },
  fileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  rowFileName: { fontSize: 14, fontWeight: '600', flex: 1 },
  fileName: { fontSize: 14, fontWeight: '600', flexShrink: 1 },
  pill: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6 },
  pillText: { fontSize: 11, fontWeight: '500' },
  emptyText: { fontSize: 13.5, textAlign: 'center', paddingVertical: 28 },
  viewerBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  inlineBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 },
  inlineActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  ghostBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  ghostBtnText: { fontSize: 12.5, fontWeight: '500' },
  neutralCta: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
  },
  neutralCtaText: { fontSize: 12.5, fontWeight: '600' },
  cardL2: {
    padding: 14,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 6,
  },
  relatedRow: { paddingVertical: 6, gap: 2 },
  frontmatterRail: {
    borderLeftWidth: 1.5,
    paddingLeft: 10,
    gap: 6,
  },
  propHeaderRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  propRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  propEditInline: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 6 },
  propInput: {
    flex: 1,
    height: 28,
    paddingHorizontal: 8,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 12.5,
  },
  mdFormatBar: { gap: 6, paddingVertical: 2 },
  metaText: { fontSize: 12.5, lineHeight: 18 },
  proseText: { fontSize: 14.5, lineHeight: 22 },
  editorInput: {
    minHeight: 300,
    padding: 12,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    fontSize: 13.5,
    lineHeight: 20,
  },
  csvContainer: { width: '100%' },
  csvTable: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  csvRow: {
    flexDirection: 'row',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  csvCell: {
    minWidth: 92,
    maxWidth: 180,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 12.5,
  },
  csvHeaderText: { fontWeight: '600' },
  previewImage: { width: '100%', height: 320, borderRadius: 10 },
  metricsRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    padding: 14,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  metricCell: { flex: 1, gap: 4 },
  metricNum: { fontSize: 20, fontWeight: '700', fontVariant: ['tabular-nums'] },
  consentCardShell: {
    flexDirection: 'row',
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  consentCardBody: {
    flex: 1,
    padding: 14,
    gap: 8,
  },
  accentRail: {
    width: 3,
  },
  consentRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 4 },
  scheduleCardShell: {
    flexDirection: 'row',
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  scheduleCardBody: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 13,
  },
  dotRow: { flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 4 },
  healthDot: { width: 7, height: 7, borderRadius: 4 },
});
