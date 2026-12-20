import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Reicon } from '../../components/Reicon';
import { SafeModal } from '../../components/SafeModal';
import { mobileToast } from '../../components/toast';
import { tMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../theme/tokens';
import type { MobileProjectFileEntry } from './projectClient';

export async function applyMobileFrontmatterPatch(params: {
  projectId: string | undefined;
  entry: MobileProjectFileEntry;
  key: string;
  value: string | string[] | number | boolean | null;
  language: MobileLanguage;
  patchProjectFrontmatter: (input: {
    projectId: string;
    relPath: string;
    patch: Record<string, string | string[] | number | boolean | null>;
    expectedSha256?: string;
  }) => Promise<unknown>;
  refreshDir: () => Promise<void>;
}): Promise<void> {
  if (!params.projectId) return;
  try {
    await params.patchProjectFrontmatter({
      projectId: params.projectId,
      relPath: params.entry.relPath,
      patch: { [params.key]: params.value },
      expectedSha256: params.entry.sha256,
    });
    mobileToast.success(tMobile(params.language, 'mobile.projects.saved'));
    await params.refreshDir();
  } catch (err) {
    const code = (err as { code?: string })?.code;
    mobileToast.error(
      code === 'FILE_CONFLICT'
        ? tMobile(params.language, 'mobile.projects.fileConflict')
        : err instanceof Error
          ? err.message
          : String(err),
    );
    throw err;
  }
}

export function MobileProjectFolderTable(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  entries: readonly MobileProjectFileEntry[];
  columns: readonly string[];
  canEdit?: boolean;
  isOwner?: boolean;
  onNavigateDir: (relDir: string) => void;
  onSelectFile: (entry: MobileProjectFileEntry) => void;
  onPatchFrontmatter?: (
    entry: MobileProjectFileEntry,
    key: string,
    value: string | string[] | number | boolean | null,
  ) => Promise<void>;
}) {
  const { theme, language, entries, columns } = props;
  const [editCell, setEditCell] = useState<{
    entry: MobileProjectFileEntry;
    key: string;
    draft: string;
    isArray: boolean;
    isBool: boolean;
    saving: boolean;
  } | null>(null);

  function canEditRow(entry: MobileProjectFileEntry): boolean {
    return Boolean(
      props.canEdit &&
        props.onPatchFrontmatter &&
        entry.kind === 'file' &&
        (entry.ext === '.md' || entry.ext === '.markdown') &&
        entry.editable &&
        (props.isOwner === true || !entry.aiReadOnly),
    );
  }

  async function commitEditCell() {
    if (!editCell || !props.onPatchFrontmatter) return;
    const { entry, key, draft, isArray, isBool } = editCell;
    const trimmed = draft.trim();
    let parsed: string | string[] | number | boolean | null;
    if (!trimmed) {
      parsed = null;
    } else if (isBool || trimmed === 'true' || trimmed === 'false') {
      parsed = trimmed === 'true';
    } else if (isArray) {
      parsed = trimmed
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      parsed = Number(trimmed);
    } else {
      parsed = trimmed;
    }
    setEditCell((cur) => (cur ? { ...cur, saving: true } : null));
    try {
      await props.onPatchFrontmatter(entry, key, parsed);
      setEditCell(null);
    } catch {
      setEditCell((cur) => (cur ? { ...cur, saving: false } : null));
    }
  }

  return (
    <>
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <View style={[styles.tableWrap, { borderColor: theme.colors.border, backgroundColor: theme.colors.surfaceL2 }]}>
          <View style={[styles.row, { borderBottomColor: theme.colors.border }]}>
            <Text style={[styles.headerCell, styles.nameCol, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.projects.tableColName')}
            </Text>
            {columns.map((col) => (
              <Text key={col} style={[styles.headerCell, { color: theme.colors.muted }]} numberOfLines={1}>
                {col}
              </Text>
            ))}
          </View>
          {entries.map((entry) => {
            const rowEditable = canEditRow(entry);
            return (
              <View key={entry.relPath} style={[styles.row, { borderBottomColor: theme.colors.border }]}>
                <Pressable
                  onPress={() => {
                    if (entry.kind === 'dir') props.onNavigateDir(entry.relPath);
                    else props.onSelectFile(entry);
                  }}
                  style={[styles.cell, styles.nameCol]}
                >
                  <Text style={[styles.nameText, { color: theme.colors.text }]} numberOfLines={1}>
                    {entry.title ?? entry.name}
                  </Text>
                </Pressable>
                {columns.map((col) => {
                  const rawVal = entry.frontmatter?.[col];
                  const display = Array.isArray(rawVal)
                    ? rawVal.join(', ')
                    : rawVal === undefined
                      ? '—'
                      : String(rawVal);
                  return (
                    <Pressable
                      key={col}
                      disabled={!rowEditable}
                      onPress={() => {
                        if (!rowEditable) return;
                        setEditCell({
                          entry,
                          key: col,
                          draft: Array.isArray(rawVal) ? rawVal.join(', ') : rawVal === undefined ? '' : String(rawVal),
                          isArray: Array.isArray(rawVal) || col.toLowerCase() === 'tags',
                          isBool: typeof rawVal === 'boolean',
                          saving: false,
                        });
                      }}
                      style={styles.cell}
                    >
                      <Text
                        style={[styles.cellText, { color: rowEditable ? theme.colors.text : theme.colors.muted }]}
                        numberOfLines={1}
                      >
                        {display}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            );
          })}
        </View>
      </ScrollView>

      <SafeModal visible={Boolean(editCell)} transparent animationType="fade" onRequestClose={() => setEditCell(null)}>
        <View style={[styles.modalBackdrop, { backgroundColor: MOBILE_OVERLAY_COLORS.scrim }]}>
          <View
            style={[styles.modalCard, { backgroundColor: theme.colors.surfaceL3, borderColor: theme.colors.border }]}
          >
            <View style={[styles.modalHead, { borderBottomColor: theme.colors.border }]}>
              <Text style={[styles.modalTitle, { color: theme.colors.text }]} numberOfLines={1}>
                {editCell ? tMobile(language, 'mobile.projects.editProperty', { key: editCell.key }) : ''}
              </Text>
              <Pressable onPress={() => setEditCell(null)} hitSlop={8}>
                <Reicon name="closeCircle" color={theme.colors.muted} size={16} boxSize={20} />
              </Pressable>
            </View>
            <View style={styles.modalBody}>
              <TextInput
                value={editCell?.draft ?? ''}
                onChangeText={(text) => setEditCell((cur) => (cur ? { ...cur, draft: text } : null))}
                placeholder={tMobile(language, 'mobile.projects.propertyValuePlaceholder')}
                placeholderTextColor={theme.colors.muted}
                autoFocus
                style={[
                  styles.modalInput,
                  {
                    color: theme.colors.text,
                    borderColor: theme.colors.fieldBorder,
                    backgroundColor: theme.colors.surfaceL2,
                  },
                ]}
              />
              <View style={styles.modalActions}>
                <Pressable
                  onPress={() => setEditCell(null)}
                  style={[styles.ghostBtn, { borderColor: theme.colors.border }]}
                >
                  <Text style={[styles.ghostBtnText, { color: theme.colors.textSecondary }]}>
                    {tMobile(language, 'mobile.projects.cancel')}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={Boolean(editCell?.saving)}
                  onPress={() => void commitEditCell()}
                  style={[
                    styles.ctaBtn,
                    { backgroundColor: theme.colors.ctaNeutral, opacity: editCell?.saving ? 0.5 : 1 },
                  ]}
                >
                  <Text style={[styles.ctaBtnText, { color: theme.colors.onCtaNeutral }]}>
                    {editCell?.saving
                      ? tMobile(language, 'mobile.projects.saving')
                      : tMobile(language, 'mobile.projects.save')}
                  </Text>
                </Pressable>
              </View>
            </View>
          </View>
        </View>
      </SafeModal>
    </>
  );
}

const styles = StyleSheet.create({
  tableWrap: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerCell: {
    width: 112,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 11.5,
    fontWeight: '600',
  },
  cell: {
    width: 112,
    paddingHorizontal: 10,
    paddingVertical: 10,
  },
  nameCol: {
    width: 150,
  },
  nameText: {
    fontSize: 13.5,
    fontWeight: '500',
  },
  cellText: {
    fontSize: 12.5,
  },
  modalBackdrop: {
    flex: 1,
    justifyContent: 'center',
    padding: 16,
  },
  modalCard: {
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  modalHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  modalTitle: {
    fontSize: 14,
    fontWeight: '600',
  },
  modalBody: {
    padding: 14,
    gap: 12,
  },
  modalInput: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  modalActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
  },
  ghostBtn: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  ghostBtnText: {
    fontSize: 13,
    fontWeight: '500',
  },
  ctaBtn: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
  },
  ctaBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
});
