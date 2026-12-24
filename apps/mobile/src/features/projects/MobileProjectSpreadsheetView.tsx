import { useMemo } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SafeModal } from '../../components/SafeModal';
import { mobileToast } from '../../components/toast';
import { tMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../theme/tokens';
import type { MobileProjectFileReadResult } from './projectClient';
import type {
  MobileProjectSpreadsheetCellReadResult,
  MobileProjectSpreadsheetEditCellResult,
  MobileProjectSpreadsheetReadOnlyReason,
  MobileProjectSpreadsheetSheetResult,
} from './projectMediaClient';
import { colIndexToLetters, useMobileProjectSpreadsheet } from './useMobileProjectSpreadsheet';

type MobileSpreadsheetReadOnlyKey =
  | 'mobile.projects.xlsxReadOnlyLegacy'
  | 'mobile.projects.xlsxReadOnlyTooLarge'
  | 'mobile.projects.xlsxReadOnlyImmutable'
  | 'mobile.projects.xlsxReadOnlyPermission'
  | 'mobile.projects.xlsxReadOnlyUnsupported'
  | 'mobile.projects.xlsxReadOnlyCorrupt';

function readOnlyReasonKey(reason: MobileProjectSpreadsheetReadOnlyReason): MobileSpreadsheetReadOnlyKey {
  switch (reason) {
    case 'legacy_xls':
      return 'mobile.projects.xlsxReadOnlyLegacy';
    case 'too_large':
      return 'mobile.projects.xlsxReadOnlyTooLarge';
    case 'immutable_dir':
      return 'mobile.projects.xlsxReadOnlyImmutable';
    case 'no_write_permission':
      return 'mobile.projects.xlsxReadOnlyPermission';
    case 'corrupt_workbook':
      return 'mobile.projects.xlsxReadOnlyCorrupt';
    default:
      return 'mobile.projects.xlsxReadOnlyUnsupported';
  }
}

export function MobileProjectSpreadsheetView(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  file: MobileProjectFileReadResult;
  canEdit: boolean;
  onReadSheet: (relPath: string, sheetIndex?: number) => Promise<MobileProjectSpreadsheetSheetResult>;
  onReadCell: (
    relPath: string,
    sheetIndex: number,
    row: number,
    col: number,
  ) => Promise<MobileProjectSpreadsheetCellReadResult>;
  onEditCell: (params: {
    relPath: string;
    sheetIndex: number;
    row: number;
    col: number;
    input: string;
    expectedSha256: string;
  }) => Promise<MobileProjectSpreadsheetEditCellResult>;
}) {
  const { theme, language, file, canEdit, onReadSheet, onReadCell, onEditCell } = props;
  const c = theme.colors;
  const insets = useSafeAreaInsets();

  const notifications = useMemo(
    () => ({
      onSaved: (a1: string, recalculatedCount: number) => {
        if (recalculatedCount > 0) {
          mobileToast.success(
            tMobile(language, 'mobile.projects.xlsxRecalculatedToast', {
              cell: a1,
              count: recalculatedCount,
            }),
          );
        } else {
          mobileToast.success(tMobile(language, 'mobile.projects.xlsxSavedToast', { cell: a1 }));
        }
      },
      onConflict: () => {
        mobileToast.info(tMobile(language, 'mobile.projects.xlsxConflictToast'));
      },
      onError: (message: string) => {
        mobileToast.error(message);
      },
    }),
    [language],
  );

  const {
    sheetIndex,
    sheet,
    loading,
    error,
    editingCell,
    setEditingCell,
    saving,
    highlighted,
    editable,
    colCount,
    handleSelectSheet,
    handleTapCell,
    handleRetryReadCell,
    handleSaveCell,
  } = useMobileProjectSpreadsheet({
    relPath: file.relPath,
    canEdit,
    onReadSheet,
    onReadCell,
    onEditCell,
    notifications,
  });

  if (loading && !sheet) {
    return (
      <View style={[styles.card, { backgroundColor: c.surfaceL2, borderColor: c.border, alignItems: 'center' }]}>
        <ActivityIndicator color={c.accent} />
      </View>
    );
  }

  if (error) {
    return (
      <View style={[styles.card, { backgroundColor: c.surfaceL2, borderColor: c.border }]}>
        <Text style={[styles.meta, { color: c.muted }]}>{error}</Text>
      </View>
    );
  }

  if (!sheet) return null;

  return (
    <View style={styles.root}>
      {!editable && sheet.readOnlyReason ? (
        <View style={[styles.noticeRow, { backgroundColor: c.surfaceL2, borderColor: c.border }]}>
          <Text style={[styles.meta, { color: c.textSecondary }]}>
            {tMobile(language, readOnlyReasonKey(sheet.readOnlyReason))}
          </Text>
        </View>
      ) : editable ? (
        <Text style={[styles.hintText, { color: c.muted }]}>
          {tMobile(language, 'mobile.projects.xlsxTapToEditHint')}
        </Text>
      ) : null}

      {sheet.sheetNames.length > 1 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.sheetTabs}>
          {sheet.sheetNames.map((name, idx) => {
            const active = idx === sheetIndex;
            return (
              <Pressable
                key={name}
                onPress={() => handleSelectSheet(idx)}
                style={[
                  styles.sheetPill,
                  { backgroundColor: active ? c.selected : c.surfaceL2, borderColor: c.border },
                ]}
              >
                <Text style={[styles.sheetPillText, { color: active ? c.text : c.muted }]}>{name}</Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {sheet.rows.length > 0 && colCount > 0 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator>
          <View style={[styles.tableCard, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
            <View style={[styles.tableRow, { backgroundColor: c.quiet, borderBottomColor: c.border }]}>
              <Text style={[styles.rowNumCell, styles.headerText, { color: c.muted }]} />
              {Array.from({ length: colCount }, (_, ci) => (
                <Text
                  key={`col-${ci}`}
                  style={[styles.dataCell, styles.headerText, { color: c.textSecondary, borderLeftColor: c.border }]}
                >
                  {colIndexToLetters(ci)}
                </Text>
              ))}
            </View>
            {sheet.rows.map((rowCells, ri) => (
              <View key={`row-${ri}`} style={[styles.tableRow, { borderBottomColor: c.border }]}>
                <Text style={[styles.rowNumCell, styles.rowNumText, { color: c.muted, backgroundColor: c.quiet }]}>
                  {ri + 1}
                </Text>
                {Array.from({ length: colCount }, (_, ci) => {
                  const cell = rowCells[ci];
                  const isRecalc = highlighted.has(`${sheet.activeSheetIndex}:${ri}:${ci}`);
                  return (
                    <Pressable
                      key={`cell-${ri}-${ci}`}
                      disabled={!editable}
                      onPress={() => handleTapCell(ri, ci)}
                      style={[
                        styles.dataCellWrap,
                        { borderLeftColor: c.border },
                        isRecalc ? { backgroundColor: c.selected } : null,
                      ]}
                    >
                      <Text
                        numberOfLines={2}
                        style={[styles.cellText, { color: c.text }, cell?.f ? { color: c.accent } : null]}
                      >
                        {cell?.v ?? ''}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ))}
          </View>
        </ScrollView>
      ) : null}

      <SafeModal
        visible={Boolean(editingCell)}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (!saving) setEditingCell(null);
        }}
      >
        <KeyboardAvoidingView
          style={[
            styles.backdrop,
            {
              backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet,
              paddingBottom: Math.max(12, insets.bottom + 8),
            },
          ]}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => {
              if (!saving) setEditingCell(null);
            }}
          />
          {editingCell ? (
            <View style={[styles.sheetCard, { backgroundColor: c.surfaceL3, borderColor: c.border }]}>
              <View style={styles.sheetHeader}>
                <Text style={[styles.sheetTitle, { color: c.text }]}>
                  {tMobile(language, 'mobile.projects.xlsxEditCellTitle', {
                    cell: `${editingCell.sheetName}!${editingCell.a1}`,
                  })}
                </Text>
                {editingCell.isFormula ? (
                  <Text style={[styles.formulaTag, { color: c.accent }]}>
                    {tMobile(language, 'mobile.projects.xlsxFormulaHint')}
                  </Text>
                ) : null}
              </View>

              {editingCell.isFormula && editingCell.displayText ? (
                <Text style={[styles.meta, { color: c.muted }]}>
                  {tMobile(language, 'mobile.projects.xlsxComputedValue', { value: editingCell.displayText })}
                </Text>
              ) : null}

              <TextInput
                autoFocus
                value={editingCell.draftInput}
                editable={!saving}
                onChangeText={(text) => setEditingCell((cur) => (cur ? { ...cur, draftInput: text } : null))}
                placeholder={tMobile(language, 'mobile.projects.xlsxInputPlaceholder')}
                placeholderTextColor={c.muted}
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  styles.input,
                  {
                    color: c.text,
                    backgroundColor: c.surfaceL2,
                    borderColor: c.border,
                  },
                ]}
              />

              {editingCell.rawLoadFailed ? (
                <View style={styles.rawErrorRow}>
                  <Text style={[styles.meta, { color: c.danger, flex: 1 }]}>
                    {tMobile(language, 'mobile.projects.xlsxCellLoadFailed')}
                  </Text>
                  <Pressable onPress={handleRetryReadCell} hitSlop={8}>
                    <Text style={[styles.retryLink, { color: c.accent }]}>
                      {tMobile(language, 'common.action.retry')}
                    </Text>
                  </Pressable>
                </View>
              ) : null}

              <View style={styles.actionsRow}>
                <Pressable
                  disabled={saving}
                  onPress={() => setEditingCell(null)}
                  style={[styles.secondaryBtn, { borderColor: c.border }]}
                >
                  <Text style={[styles.secondaryBtnText, { color: c.textSecondary }]}>
                    {tMobile(language, 'common.action.cancel')}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={saving || editingCell.loadingRaw || editingCell.rawLoadFailed}
                  onPress={() => void handleSaveCell()}
                  style={[
                    styles.primaryBtn,
                    {
                      backgroundColor: c.ctaNeutral,
                      opacity: saving || editingCell.loadingRaw || editingCell.rawLoadFailed ? 0.5 : 1,
                    },
                  ]}
                >
                  {saving ? (
                    <ActivityIndicator size="small" color={c.onCtaNeutral} />
                  ) : (
                    <Text style={[styles.primaryBtnText, { color: c.onCtaNeutral }]}>
                      {tMobile(language, 'common.action.save')}
                    </Text>
                  )}
                </Pressable>
              </View>
            </View>
          ) : null}
        </KeyboardAvoidingView>
      </SafeModal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 10 },
  card: {
    borderWidth: 1,
    borderRadius: 14,
    padding: 14,
    gap: 6,
  },
  noticeRow: {
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  hintText: {
    fontSize: 12,
    lineHeight: 17,
  },
  meta: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  sheetTabs: {
    flexDirection: 'row',
    gap: 8,
    paddingBottom: 2,
  },
  sheetPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  sheetPillText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  tableCard: {
    borderWidth: 1,
    borderRadius: 14,
    overflow: 'hidden',
  },
  tableRow: {
    flexDirection: 'row',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowNumCell: {
    width: 38,
    paddingVertical: 8,
    paddingHorizontal: 6,
    textAlign: 'right',
    fontVariant: ['tabular-nums'],
  },
  rowNumText: {
    fontSize: 11.5,
  },
  headerText: {
    fontSize: 11.5,
    fontWeight: '600',
    textAlign: 'center',
  },
  dataCell: {
    width: 112,
    paddingVertical: 8,
    paddingHorizontal: 8,
    borderLeftWidth: StyleSheet.hairlineWidth,
  },
  dataCellWrap: {
    width: 112,
    paddingVertical: 8,
    paddingHorizontal: 8,
    borderLeftWidth: StyleSheet.hairlineWidth,
    justifyContent: 'center',
  },
  cellText: {
    fontSize: 13,
    lineHeight: 18,
    fontVariant: ['tabular-nums'],
  },
  backdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    paddingHorizontal: 12,
  },
  sheetCard: {
    width: '100%',
    maxWidth: 520,
    alignSelf: 'center',
    borderWidth: 1,
    borderRadius: 20,
    padding: 16,
    gap: 12,
  },
  rawErrorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  retryLink: {
    fontSize: 13,
    fontWeight: '600',
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  sheetTitle: {
    fontSize: 16,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  formulaTag: {
    fontSize: 12,
    fontWeight: '600',
  },
  input: {
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }),
  },
  actionsRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
  },
  secondaryBtn: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 16,
    paddingVertical: 9,
  },
  secondaryBtnText: {
    fontSize: 14,
    fontWeight: '500',
  },
  primaryBtn: {
    borderRadius: 999,
    paddingHorizontal: 18,
    paddingVertical: 9,
    minWidth: 76,
    alignItems: 'center',
  },
  primaryBtnText: {
    fontSize: 14,
    fontWeight: '600',
  },
});
