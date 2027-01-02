import * as Clipboard from 'expo-clipboard';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Reicon } from '../../components/Reicon';
import { HighlightedCodeText } from '../../components/rich-content/HighlightedCodeText';
import { MobileVideoPlayer } from '../../components/rich-content/MobileVideoPlayer';
import { SandboxedWebView } from '../../components/rich-content/SandboxedWebView';
import { mobileToast } from '../../components/toast';
import {
  buildMobileArtifactThemeCss,
  buildSandboxedArtifactHtml,
  isArtifactNavigationAllowed,
} from '../attention/attentionStore';
import { shareFileSafely } from '../media/safeSharing';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import type { MobileProjectFileReadResult } from './projectClient';
import {
  codeLanguageFromExt,
  formatProjectFileBytes,
  isProjectOfficeOrHtmlExt,
  isProjectVideoExt,
  MAX_MOBILE_MEDIA_STREAM_BYTES,
  type MobileProjectRichPreviewResult,
  type MobileProjectSpreadsheetCellReadResult,
  type MobileProjectSpreadsheetEditCellResult,
  type MobileProjectSpreadsheetSheetResult,
} from './projectMediaClient';
import { MobileProjectSpreadsheetView } from './MobileProjectSpreadsheetView';

/**
 * Wraps project HTML through the canonical zero-egress artifact sandbox
 * (`default-src 'none'; base-uri 'none'; form-action 'none'; ...`) so HTML comments
 * or injected tags can never bypass CSP.
 */
export function buildSafeProjectHtmlPreview(
  rawHtml: string,
  options?: { themeCss?: string; allowExternalAssets?: boolean },
): string {
  return buildSandboxedArtifactHtml(rawHtml, {
    themeCss: options?.themeCss,
    allowExternalAssets: options?.allowExternalAssets === true,
  });
}

function serializeCsvCells(headers: readonly string[], rows: ReadonlyArray<readonly string[]>): string {
  const esc = (cell: string) => {
    if (/[",\r\n]/.test(cell)) return `"${cell.replace(/"/g, '""')}"`;
    return cell;
  };
  const lines = [headers.map((h) => esc(String(h ?? ''))).join(',')];
  for (const row of rows) {
    lines.push(headers.map((_, idx) => esc(String(row[idx] ?? ''))).join(','));
  }
  return `${lines.join('\n')}\n`;
}

export function MobileProjectCsvView(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  file: MobileProjectFileReadResult;
  editable?: boolean;
  onSaveCsvContent?: (nextCsvText: string) => Promise<boolean>;
}) {
  const { theme, language, file } = props;
  const c = theme.colors;
  const [headers, setHeaders] = useState<string[]>(() => [...(file.csvPreview?.headers ?? [])]);
  const [rawRows, setRawRows] = useState<string[][]>(() => (file.csvPreview?.rows ?? []).map((r) => [...r]));
  const [filter, setFilter] = useState('');
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortAsc, setSortAsc] = useState(true);
  const [undoSnapshot, setUndoSnapshot] = useState<{ headers: string[]; rows: string[][] } | null>(null);
  const pendingLocalCommitsRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Clear undo snapshot only when switching to a different CSV file (never when our own save updates sha256).
  useEffect(() => {
    setUndoSnapshot(null);
    pendingLocalCommitsRef.current = 0;
  }, [file.relPath]);

  // Auto-expire row-delete Undo button after 8 seconds so stale snapshots don't linger indefinitely.
  useEffect(() => {
    if (!undoSnapshot) return;
    const timer = setTimeout(() => {
      setUndoSnapshot(null);
    }, 8000);
    return () => clearTimeout(timer);
  }, [undoSnapshot]);

  useEffect(() => {
    if (pendingLocalCommitsRef.current > 0) {
      pendingLocalCommitsRef.current -= 1;
      return;
    }
    setHeaders([...(file.csvPreview?.headers ?? [])]);
    setRawRows((file.csvPreview?.rows ?? []).map((r) => [...r]));
  }, [file.csvPreview?.headers, file.csvPreview?.rows, file.relPath, file.sha256]);

  const canStructureEdit = Boolean(props.editable && !file.csvPreview?.truncated && props.onSaveCsvContent);

  const commitTable = (
    nextHeaders: string[],
    nextRows: string[][],
    prevSnapshot: { headers: string[]; rows: string[][] },
    options?: { clearUndoOnFail?: boolean },
  ) => {
    setHeaders(nextHeaders);
    setRawRows(nextRows);
    const saveFn = props.onSaveCsvContent;
    if (!saveFn) return;
    pendingLocalCommitsRef.current += 1;
    void Promise.resolve(saveFn(serializeCsvCells(nextHeaders, nextRows)))
      .then((ok) => {
        if (ok === false) {
          pendingLocalCommitsRef.current = Math.max(0, pendingLocalCommitsRef.current - 1);
          if (mountedRef.current) {
            setHeaders(prevSnapshot.headers);
            setRawRows(prevSnapshot.rows);
            if (options?.clearUndoOnFail) setUndoSnapshot(null);
          }
        }
      })
      .catch(() => {
        pendingLocalCommitsRef.current = Math.max(0, pendingLocalCommitsRef.current - 1);
        if (mountedRef.current) {
          setHeaders(prevSnapshot.headers);
          setRawRows(prevSnapshot.rows);
          if (options?.clearUndoOnFail) setUndoSnapshot(null);
        }
      });
  };

  const handleAddRow = () => {
    if (!canStructureEdit) return;
    const prev = { headers: [...headers], rows: rawRows.map((r) => [...r]) };
    const blank = headers.map(() => '');
    commitTable(headers, [...rawRows, blank], prev);
  };

  const handleAddColumn = () => {
    if (!canStructureEdit) return;
    const prev = { headers: [...headers], rows: rawRows.map((r) => [...r]) };
    const nextColName = `Col ${headers.length + 1}`;
    commitTable(
      [...headers, nextColName],
      rawRows.map((r) => [...r, '']),
      prev,
    );
  };

  const handleDeleteRow = (rowIndex: number) => {
    if (!canStructureEdit) return;
    const prev = { headers: [...headers], rows: rawRows.map((r) => [...r]) };
    setUndoSnapshot(prev);
    const nextRows = rawRows.filter((_, idx) => idx !== rowIndex);
    commitTable(headers, nextRows, prev, { clearUndoOnFail: true });
    mobileToast.info(tMobile(language, 'mobile.projects.csvRowDeletedUndo'));
  };

  const filteredRows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const indexed = rawRows.map((row, originalIndex) => ({ row, originalIndex }));
    const list = q
      ? indexed.filter(({ row }) =>
          row.some((cell) =>
            String(cell ?? '')
              .toLowerCase()
              .includes(q),
          ),
        )
      : indexed;
    if (sortCol !== null) {
      list.sort((a, b) => {
        const av = String(a.row[sortCol] ?? '');
        const bv = String(b.row[sortCol] ?? '');
        const an = Number(av);
        const bn = Number(bv);
        const cmp = !Number.isNaN(an) && !Number.isNaN(bn) && av !== '' && bv !== '' ? an - bn : av.localeCompare(bv);
        return sortAsc ? cmp : -cmp;
      });
    }
    return list;
  }, [filter, rawRows, sortAsc, sortCol]);

  const toggleSort = (colIdx: number) => {
    if (sortCol === colIdx) setSortAsc((v) => !v);
    else {
      setSortCol(colIdx);
      setSortAsc(true);
    }
  };

  const copyCsv = () => {
    const body = file.content ?? serializeCsvCells(headers, rawRows);
    if (!body) return;
    void Clipboard.setStringAsync(body).then(() => {
      mobileToast.success(tMobile(language, 'mobile.projects.csvCopiedToast'));
    });
  };

  return (
    <View style={styles.root}>
      {file.csvPreview?.truncated ? (
        <Text style={[styles.meta, { color: c.muted }]}>{tMobile(language, 'mobile.projects.csvTruncatedHint')}</Text>
      ) : null}
      <View style={styles.csvBar}>
        <View style={[styles.filterBox, { backgroundColor: c.surfaceL2, borderColor: c.fieldBorder }]}>
          <Reicon name="search" color={c.muted} size={13} boxSize={16} />
          <TextInput
            value={filter}
            onChangeText={setFilter}
            placeholder={tMobile(language, 'mobile.projects.csvFilterPlaceholder')}
            placeholderTextColor={c.muted}
            style={[styles.filterInput, { color: c.text }]}
          />
        </View>
        {canStructureEdit ? (
          <>
            <Pressable
              onPress={handleAddRow}
              style={[styles.ghostBtn, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
            >
              <Text style={[styles.ghostText, { color: c.text }]}>
                {tMobile(language, 'mobile.projects.csvAddRow')}
              </Text>
            </Pressable>
            <Pressable
              onPress={handleAddColumn}
              style={[styles.ghostBtn, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
            >
              <Text style={[styles.ghostText, { color: c.text }]}>
                {tMobile(language, 'mobile.projects.csvAddCol')}
              </Text>
            </Pressable>
            {undoSnapshot ? (
              <Pressable
                onPress={() => {
                  const snap = undoSnapshot;
                  const current = { headers: [...headers], rows: rawRows.map((r) => [...r]) };
                  setUndoSnapshot(null);
                  commitTable(snap.headers, snap.rows, current);
                }}
                style={[styles.ghostBtn, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
              >
                <Text style={[styles.ghostText, { color: c.accent }]}>
                  {tMobile(language, 'mobile.projects.fmtUndo')}
                </Text>
              </Pressable>
            ) : null}
          </>
        ) : null}
        {file.content ? (
          <Pressable
            onPress={copyCsv}
            style={[styles.ghostBtn, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
          >
            <Text style={[styles.ghostText, { color: c.textSecondary }]}>
              {tMobile(language, 'mobile.projects.copyCsv')}
            </Text>
          </Pressable>
        ) : null}
      </View>

      <ScrollView horizontal showsHorizontalScrollIndicator>
        <View style={[styles.tableCard, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
          <View style={[styles.tableRow, { backgroundColor: c.quiet, borderBottomColor: c.border }]}>
            {headers.map((header, idx) => (
              <Pressable key={`h-${idx}`} onPress={() => toggleSort(idx)} style={styles.csvCell}>
                <Text style={[styles.csvHeaderText, { color: c.textSecondary }]} numberOfLines={1}>
                  {header}
                  {sortCol === idx ? (sortAsc ? ' ↑' : ' ↓') : ''}
                </Text>
              </Pressable>
            ))}
            {canStructureEdit ? <View style={{ width: 32 }} /> : null}
          </View>
          {filteredRows.map(({ row, originalIndex }) => (
            <View key={`r-${originalIndex}`} style={[styles.tableRow, { borderBottomColor: c.border }]}>
              {headers.map((_, cIdx) => (
                <Text key={`c-${cIdx}`} style={[styles.csvCell, styles.csvCellText, { color: c.text }]}>
                  {row[cIdx] ?? ''}
                </Text>
              ))}
              {canStructureEdit ? (
                <Pressable
                  onPress={() => handleDeleteRow(originalIndex)}
                  accessibilityLabel={tMobile(language, 'mobile.projects.csvDeleteRow')}
                  style={{ width: 32, alignItems: 'center', justifyContent: 'center' }}
                >
                  <Reicon name="trash" color={c.muted} size={12} boxSize={16} />
                </Pressable>
              ) : null}
            </View>
          ))}
        </View>
      </ScrollView>
    </View>
  );
}

export function MobileProjectCodeView(props: { theme: MobileTheme; file: MobileProjectFileReadResult }) {
  const { theme, file } = props;
  const c = theme.colors;
  const lang = codeLanguageFromExt(file.ext);
  return (
    <View style={[styles.codeCard, { backgroundColor: c.surfaceL2, borderColor: c.border }]}>
      <ScrollView horizontal showsHorizontalScrollIndicator>
        <HighlightedCodeText code={file.content ?? ''} language={lang} selectable />
      </ScrollView>
    </View>
  );
}

const OFFICE_TABLE_MIN_COL_W = 76;
const OFFICE_TABLE_MAX_COL_W = 220;

function estimateCellVisualWidth(text: string): number {
  let px = 20;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    px += code > 0x2e7f ? 14.5 : 8.2;
    if (px >= OFFICE_TABLE_MAX_COL_W) return OFFICE_TABLE_MAX_COL_W;
  }
  return Math.max(OFFICE_TABLE_MIN_COL_W, Math.ceil(px));
}

function computeOfficeTableColWidths(rows: readonly (readonly string[])[]): number[] {
  const widths: number[] = [];
  for (const row of rows) {
    for (let c = 0; c < row.length; c++) {
      const w = estimateCellVisualWidth(String(row[c] ?? ''));
      widths[c] = Math.max(widths[c] ?? OFFICE_TABLE_MIN_COL_W, w);
    }
  }
  return widths;
}

export function MobileProjectRichPreview(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  file: MobileProjectFileReadResult;
  canEdit?: boolean;
  supportsV2: boolean;
  supportsV9?: boolean;
  isOnline: boolean;
  onLoadPreview?: (relPath: string, sheet?: string, chapter?: number) => Promise<MobileProjectRichPreviewResult>;
  onReadSpreadsheetSheet?: (relPath: string, sheetIndex?: number) => Promise<MobileProjectSpreadsheetSheetResult>;
  onReadSpreadsheetCell?: (
    relPath: string,
    sheetIndex: number,
    row: number,
    col: number,
  ) => Promise<MobileProjectSpreadsheetCellReadResult>;
  onEditSpreadsheetCell?: (params: {
    relPath: string;
    sheetIndex: number;
    row: number;
    col: number;
    input: string;
    expectedSha256: string;
  }) => Promise<MobileProjectSpreadsheetEditCellResult>;
  onDownloadMedia?: (relPath: string, onProgress: (pct: number) => void) => Promise<{ localUri: string }>;
}) {
  const {
    theme,
    language,
    file,
    canEdit,
    supportsV2,
    supportsV9,
    isOnline,
    onLoadPreview,
    onReadSpreadsheetSheet,
    onReadSpreadsheetCell,
    onEditSpreadsheetCell,
    onDownloadMedia,
  } = props;
  const c = theme.colors;
  const isVideo = isProjectVideoExt(file.ext);
  const extLower = file.ext.toLowerCase();
  const isV9Spreadsheet =
    Boolean(supportsV9 && isOnline && onReadSpreadsheetSheet && onReadSpreadsheetCell && onEditSpreadsheetCell) &&
    (extLower === '.xlsx' || extLower === '.xls');
  const isRich = isProjectOfficeOrHtmlExt(file.ext) && !isV9Spreadsheet;
  const isEpub = extLower === '.epub';
  const oversized = file.size > MAX_MOBILE_MEDIA_STREAM_BYTES;

  const [videoUri, setVideoUri] = useState<string | null>(null);
  const [downloadPct, setDownloadPct] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<MobileProjectRichPreviewResult | null>(null);
  const [activeSheet, setActiveSheet] = useState<string | undefined>(undefined);
  const [activeChapter, setActiveChapter] = useState<number>(1);
  const [sharing, setSharing] = useState(false);

  useEffect(() => {
    setVideoUri(null);
    setPreview(null);
    setActiveSheet(undefined);
    setActiveChapter(1);
    setError(null);
  }, [file.relPath]);

  // Video chunked download
  useEffect(() => {
    if (!isVideo || oversized || !onDownloadMedia) return;
    let cancelled = false;
    setLoading(true);
    setDownloadPct(0);
    setError(null);
    void onDownloadMedia(file.relPath, (pct) => {
      if (!cancelled) setDownloadPct(pct);
    })
      .then((res) => {
        if (!cancelled) setVideoUri(res.localUri);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [file.relPath, isVideo, onDownloadMedia, oversized]);

  // Office / EPUB / HTML preview via projects.files.preview (v2)
  useEffect(() => {
    if (!isRich || !supportsV2 || !isOnline || !onLoadPreview) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void onLoadPreview(file.relPath, activeSheet, isEpub ? activeChapter : undefined)
      .then((res) => {
        if (!cancelled) setPreview(res);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeChapter, activeSheet, file.relPath, isEpub, isOnline, isRich, onLoadPreview, supportsV2]);

  const handleDownloadAndShare = async () => {
    if (!onDownloadMedia || sharing || oversized) return;
    setSharing(true);
    try {
      const res = await onDownloadMedia(file.relPath, (pct) => setDownloadPct(pct));
      await shareFileSafely(res.localUri, { mimeType: file.mimeType, dialogTitle: file.name });
    } catch (err) {
      mobileToast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSharing(false);
    }
  };

  if (isV9Spreadsheet && onReadSpreadsheetSheet && onReadSpreadsheetCell && onEditSpreadsheetCell) {
    return (
      <MobileProjectSpreadsheetView
        theme={theme}
        language={language}
        file={file}
        canEdit={Boolean(canEdit)}
        onReadSheet={onReadSpreadsheetSheet}
        onReadCell={onReadSpreadsheetCell}
        onEditCell={onEditSpreadsheetCell}
      />
    );
  }

  if (isVideo) {
    if (oversized) {
      return (
        <View style={[styles.card, { backgroundColor: c.surfaceL2, borderColor: c.border }]}>
          <Text style={[styles.title, { color: c.text }]}>{file.name}</Text>
          <Text style={[styles.meta, { color: c.muted }]}>
            {formatProjectFileBytes(file.size)} · {tMobile(language, 'mobile.projects.mediaTooLargeHint')}
          </Text>
        </View>
      );
    }
    if (loading) {
      return (
        <View style={[styles.card, { backgroundColor: c.surfaceL2, borderColor: c.border, alignItems: 'center' }]}>
          <ActivityIndicator color={c.accent} />
          <Text style={[styles.meta, { color: c.muted }]}>
            {tMobile(language, 'mobile.projects.mediaDownloading', { percent: downloadPct })}
          </Text>
        </View>
      );
    }
    if (videoUri) {
      return <MobileVideoPlayer uri={videoUri} name={file.name} mimeType={file.mimeType} language={language} />;
    }
  }

  if (isRich && loading) {
    return (
      <View style={[styles.card, { backgroundColor: c.surfaceL2, borderColor: c.border, alignItems: 'center' }]}>
        <ActivityIndicator color={c.accent} />
      </View>
    );
  }

  if (preview?.previewKind === 'html' && preview.text) {
    const themeCss = buildMobileArtifactThemeCss(theme);
    return (
      <View style={[styles.htmlShell, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
        <SandboxedWebView
          source={{ html: buildSafeProjectHtmlPreview(preview.text, { themeCss }) }}
          style={{ height: 520, width: '100%' }}
          javaScriptEnabled
          domStorageEnabled={false}
          allowFileAccess={false}
          mixedContentMode="never"
          originWhitelist={['about:blank', 'data:*']}
          onShouldStartLoadWithRequest={(req) => isArtifactNavigationAllowed(req.url)}
        />
      </View>
    );
  }

  if (preview?.previewKind === 'sheet' && preview.sheet) {
    const sh = preview.sheet;
    const sheetNames = Array.isArray(sh.sheets) ? sh.sheets : [];
    const allRows = Array.isArray(sh.rows) ? sh.rows : [];
    const headerRow = allRows[0] ?? [];
    const bodyRows = allRows.slice(1);
    return (
      <View style={styles.root}>
        {sheetNames.length > 1 ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.sheetTabs}>
            {sheetNames.map((name) => {
              const active = name === sh.activeSheet;
              return (
                <Pressable
                  key={name}
                  onPress={() => setActiveSheet(name)}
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
        <ScrollView horizontal showsHorizontalScrollIndicator>
          <View style={[styles.tableCard, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
            {headerRow.length > 0 ? (
              <View style={[styles.tableRow, { backgroundColor: c.quiet, borderBottomColor: c.border }]}>
                {headerRow.map((h, i) => (
                  <Text key={`sh-${i}`} style={[styles.csvCell, styles.csvHeaderText, { color: c.textSecondary }]}>
                    {String(h ?? '')}
                  </Text>
                ))}
              </View>
            ) : null}
            {bodyRows.map((r, ri) => (
              <View key={`sr-${ri}`} style={[styles.tableRow, { borderBottomColor: c.border }]}>
                {(Array.isArray(r) ? r : []).map((cell, ci) => (
                  <Text key={`sc-${ci}`} style={[styles.csvCell, styles.csvCellText, { color: c.text }]}>
                    {String(cell ?? '')}
                  </Text>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
      </View>
    );
  }

  if (preview?.previewKind === 'docx' && preview.docx) {
    const blocks = Array.isArray(preview.docx.blocks) && preview.docx.blocks.length > 0 ? preview.docx.blocks : null;
    return (
      <View style={[styles.card, { backgroundColor: c.surfaceL2, borderColor: c.border, gap: 10 }]}>
        {blocks
          ? blocks.map((block, idx) => {
              if (block.kind === 'heading') {
                return (
                  <Text
                    key={`db-${idx}`}
                    selectable
                    style={[
                      styles.title,
                      {
                        color: c.text,
                        fontSize: block.level === 1 ? 19 : block.level === 2 ? 17 : 15,
                        marginTop: idx > 0 ? 6 : 0,
                      },
                    ]}
                  >
                    {block.text}
                  </Text>
                );
              }
              if (block.kind === 'table') {
                const colWidths = computeOfficeTableColWidths(block.rows);
                return (
                  <ScrollView key={`db-${idx}`} horizontal showsHorizontalScrollIndicator>
                    <View style={[styles.tableCard, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
                      {block.rows.map((row, rIdx) => {
                        const isHeader = Boolean(block.hasHeaderRow && rIdx === 0);
                        return (
                          <View
                            key={`dbr-${rIdx}`}
                            style={{
                              flexDirection: 'row',
                              borderBottomWidth: rIdx < block.rows.length - 1 ? 1 : 0,
                              borderBottomColor: c.border,
                              backgroundColor: isHeader ? c.quiet : 'transparent',
                            }}
                          >
                            {row.map((cell, cIdx) => (
                              <Text
                                key={`dbc-${cIdx}`}
                                selectable
                                style={[
                                  styles.prose,
                                  {
                                    color: isHeader ? c.textSecondary : c.text,
                                    width: colWidths[cIdx] ?? OFFICE_TABLE_MIN_COL_W,
                                    paddingHorizontal: 10,
                                    paddingVertical: 7,
                                    fontWeight: isHeader ? '600' : '400',
                                    fontVariant: ['tabular-nums'],
                                  },
                                ]}
                              >
                                {cell}
                              </Text>
                            ))}
                          </View>
                        );
                      })}
                    </View>
                  </ScrollView>
                );
              }
              if (block.kind === 'comment') {
                return (
                  <View key={`db-${idx}`} style={{ borderLeftWidth: 2, borderLeftColor: c.border, paddingLeft: 10 }}>
                    <Text selectable style={[styles.meta, { color: c.muted }]}>
                      {block.author ? `[${block.author}] ${block.text}` : block.text}
                    </Text>
                  </View>
                );
              }
              return (
                <Text
                  key={`db-${idx}`}
                  selectable
                  style={[
                    styles.prose,
                    { color: c.text, paddingLeft: block.listLevel !== undefined ? (block.listLevel + 1) * 10 : 0 },
                  ]}
                >
                  {block.listLevel !== undefined ? `• ${block.text}` : block.text}
                </Text>
              );
            })
          : (Array.isArray(preview.docx.paragraphs) ? preview.docx.paragraphs : []).map((p, idx) => (
              <Text key={`dp-${idx}`} selectable style={[styles.prose, { color: c.text }]}>
                {p}
              </Text>
            ))}
      </View>
    );
  }

  if (preview?.previewKind === 'pptx' && preview.pptx) {
    return (
      <View style={styles.root}>
        {(Array.isArray(preview.pptx.slides) ? preview.pptx.slides : []).map((slide) => (
          <View
            key={slide.index}
            style={[styles.card, { backgroundColor: c.surfaceL2, borderColor: c.border, gap: 6 }]}
          >
            <Text style={[styles.meta, { color: c.muted }]}>
              #{slide.index}
              {preview.pptx?.totalSlides ? ` / ${preview.pptx.totalSlides}` : ''}
              {slide.title ? ` · ${slide.title}` : ''}
              {slide.imageCount
                ? ` · ${tMobile(language, 'mobile.projects.pptxImagesBadge', { count: slide.imageCount })}`
                : ''}
            </Text>
            {(Array.isArray(slide.lines) ? slide.lines : []).map((line, i) => (
              <Text key={`sl-${slide.index}-${i}`} selectable style={[styles.prose, { color: c.text }]}>
                {line}
              </Text>
            ))}
            {(Array.isArray(slide.tables) ? slide.tables : []).map((rows, tIdx) => {
              const colWidths = computeOfficeTableColWidths(rows);
              return (
                <ScrollView key={`st-${slide.index}-${tIdx}`} horizontal showsHorizontalScrollIndicator>
                  <View style={[styles.tableCard, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}>
                    {rows.map((row, rIdx) => {
                      const isHeader = rIdx === 0;
                      return (
                        <View
                          key={`str-${rIdx}`}
                          style={{
                            flexDirection: 'row',
                            borderBottomWidth: rIdx < rows.length - 1 ? 1 : 0,
                            borderBottomColor: c.border,
                            backgroundColor: isHeader ? c.quiet : 'transparent',
                          }}
                        >
                          {row.map((cell, cIdx) => (
                            <Text
                              key={`stc-${cIdx}`}
                              selectable
                              style={[
                                styles.prose,
                                {
                                  color: isHeader ? c.textSecondary : c.text,
                                  width: colWidths[cIdx] ?? OFFICE_TABLE_MIN_COL_W,
                                  paddingHorizontal: 10,
                                  paddingVertical: 7,
                                  fontWeight: isHeader ? '600' : '400',
                                  fontVariant: ['tabular-nums'],
                                },
                              ]}
                            >
                              {cell}
                            </Text>
                          ))}
                        </View>
                      );
                    })}
                  </View>
                </ScrollView>
              );
            })}
            {slide.notes ? (
              <View style={{ borderLeftWidth: 2, borderLeftColor: c.border, paddingLeft: 10, marginTop: 4 }}>
                <Text selectable style={[styles.meta, { color: c.muted }]}>
                  {slide.notes}
                </Text>
              </View>
            ) : null}
          </View>
        ))}
      </View>
    );
  }

  if (preview?.previewKind === 'epub' && preview.epub) {
    const epub = preview.epub;
    const canPrev = epub.activeChapter > 1;
    const canNext = epub.activeChapter < epub.totalChapters;
    const seenChapters = new Set<number>();
    const tocItems = (Array.isArray(epub.toc) ? epub.toc : []).filter((item) => {
      if (seenChapters.has(item.chapterIndex)) return false;
      seenChapters.add(item.chapterIndex);
      return true;
    });
    return (
      <View style={styles.root}>
        <View style={[styles.card, { backgroundColor: c.surfaceL2, borderColor: c.border, gap: 10 }]}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <View style={{ flex: 1 }}>
              <Text style={[styles.title, { color: c.text }]} numberOfLines={1}>
                {epub.title}
              </Text>
              {epub.author ? (
                <Text style={[styles.meta, { color: c.muted }]} numberOfLines={1}>
                  {epub.author}
                </Text>
              ) : null}
            </View>
            <Text style={[styles.meta, { color: c.muted }]}>
              {epub.activeChapter} / {epub.totalChapters}
            </Text>
          </View>

          {tocItems.length > 1 ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.sheetTabs}>
              {tocItems.map((item) => {
                const active = item.chapterIndex === epub.activeChapter;
                return (
                  <Pressable
                    key={`epub-toc-${item.chapterIndex}`}
                    onPress={() => setActiveChapter(item.chapterIndex)}
                    style={[
                      styles.sheetPill,
                      {
                        borderColor: c.border,
                        backgroundColor: active ? c.selected : c.surface,
                      },
                    ]}
                  >
                    <Text
                      style={[styles.sheetPillText, { color: active ? c.text : c.textSecondary }]}
                      numberOfLines={1}
                    >
                      {item.title}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}

          <View style={{ gap: 8 }}>
            {(Array.isArray(epub.blocks) ? epub.blocks : []).map((block, idx) => {
              if (block.kind === 'heading') {
                return (
                  <Text
                    key={`eb-${idx}`}
                    selectable
                    style={{
                      color: c.text,
                      fontWeight: '600',
                      fontSize: block.level === 1 ? 18 : block.level === 2 ? 16 : 15,
                      lineHeight: 24,
                      marginTop: idx > 0 ? 6 : 0,
                    }}
                  >
                    {block.text}
                  </Text>
                );
              }
              if (block.kind === 'blockquote') {
                return (
                  <View key={`eb-${idx}`} style={{ borderLeftWidth: 2, borderLeftColor: c.border, paddingLeft: 10 }}>
                    <Text selectable style={[styles.prose, { color: c.textSecondary }]}>
                      {block.text}
                    </Text>
                  </View>
                );
              }
              if (block.kind === 'list_item') {
                return (
                  <Text
                    key={`eb-${idx}`}
                    selectable
                    style={[styles.prose, { color: c.text, paddingLeft: ((block.depth ?? 0) + 1) * 10 }]}
                  >
                    • {block.text}
                  </Text>
                );
              }
              if (block.kind === 'code') {
                return (
                  <View
                    key={`eb-${idx}`}
                    style={[styles.codeCard, { backgroundColor: c.surface, borderColor: c.border, padding: 10 }]}
                  >
                    <Text selectable style={[styles.meta, { color: c.text, fontFamily: 'Courier' }]}>
                      {block.text}
                    </Text>
                  </View>
                );
              }
              if (block.kind === 'table') {
                const colWidths = computeOfficeTableColWidths(block.rows);
                return (
                  <ScrollView key={`eb-${idx}`} horizontal showsHorizontalScrollIndicator>
                    <View style={[styles.tableCard, { borderColor: c.border, backgroundColor: c.surface }]}>
                      {block.rows.map((row, rIdx) => (
                        <View
                          key={`er-${rIdx}`}
                          style={{
                            flexDirection: 'row',
                            borderBottomWidth: rIdx < block.rows.length - 1 ? 1 : 0,
                            borderBottomColor: c.border,
                            backgroundColor: block.hasHeaderRow && rIdx === 0 ? c.quiet : 'transparent',
                          }}
                        >
                          {row.map((cell, cIdx) => (
                            <Text
                              key={`ec-${cIdx}`}
                              selectable
                              style={[
                                styles.prose,
                                {
                                  color: block.hasHeaderRow && rIdx === 0 ? c.textSecondary : c.text,
                                  width: colWidths[cIdx] ?? OFFICE_TABLE_MIN_COL_W,
                                  paddingHorizontal: 10,
                                  paddingVertical: 6,
                                },
                              ]}
                            >
                              {cell}
                            </Text>
                          ))}
                        </View>
                      ))}
                    </View>
                  </ScrollView>
                );
              }
              return (
                <Text key={`eb-${idx}`} selectable style={[styles.prose, { color: c.text }]}>
                  {block.text}
                </Text>
              );
            })}
          </View>

          {epub.truncated ? (
            <Text style={[styles.meta, { color: c.muted }]}>{tMobile(language, 'mobile.projects.epubTruncated')}</Text>
          ) : null}

          <View
            style={{
              flexDirection: 'row',
              justifyContent: 'space-between',
              paddingTop: 10,
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: c.border,
            }}
          >
            <Pressable
              disabled={!canPrev}
              onPress={() => setActiveChapter(epub.activeChapter - 1)}
              style={[styles.ghostBtn, { borderColor: c.border, opacity: canPrev ? 1 : 0.4 }]}
            >
              <Text style={[styles.ghostText, { color: c.text }]}>
                {tMobile(language, 'mobile.projects.epubPrevChapter')}
              </Text>
            </Pressable>
            <Pressable
              disabled={!canNext}
              onPress={() => setActiveChapter(epub.activeChapter + 1)}
              style={[styles.ghostBtn, { borderColor: c.border, opacity: canNext ? 1 : 0.4 }]}
            >
              <Text style={[styles.ghostText, { color: c.text }]}>
                {tMobile(language, 'mobile.projects.epubNextChapter')}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    );
  }

  // Fallback for unknown binaries, plugin-backed desktop viewers, or offline rich files
  const isDesktopPluginFormat =
    Boolean(file.capability.viewerPluginId) ||
    ['.stl', '.obj', '.3mf', '.kicad_pcb', '.kicad_sch', '.gbr'].includes(file.ext.toLowerCase());
  return (
    <View style={[styles.card, { backgroundColor: c.surfaceL2, borderColor: c.border }]}>
      <Text style={[styles.title, { color: c.text }]}>{file.name}</Text>
      <Text style={[styles.meta, { color: c.muted }]}>
        {formatProjectFileBytes(file.size)} ·{' '}
        {error ||
          tMobile(
            language,
            isDesktopPluginFormat ? 'mobile.projects.desktopPluginPreviewHint' : 'mobile.projects.readOnlyHint',
          )}
      </Text>
      {file.sidecarSummary ? (
        <View
          style={{
            borderLeftWidth: 1.5,
            borderLeftColor: c.fieldBorder,
            paddingLeft: 10,
            marginVertical: 4,
          }}
        >
          <Text selectable style={[styles.meta, { color: c.text, lineHeight: 18 }]}>
            {file.sidecarSummary}
          </Text>
        </View>
      ) : null}
      {isOnline && onDownloadMedia && !oversized ? (
        <Pressable
          disabled={sharing}
          onPress={() => void handleDownloadAndShare()}
          style={[
            styles.ctaBtn,
            { backgroundColor: c.ctaNeutral, alignSelf: 'flex-start', opacity: sharing ? 0.6 : 1 },
          ]}
          testID="projectBinary.downloadShare"
        >
          <Reicon name="share" color={c.onCtaNeutral} size={13} boxSize={16} />
          <Text style={[styles.ctaText, { color: c.onCtaNeutral }]}>
            {tMobile(language, sharing ? 'mobile.projects.downloading' : 'mobile.projects.downloadAndShare')}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 10 },
  card: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 8,
  },
  title: { fontSize: 14, fontWeight: '600' },
  meta: { fontSize: 12, fontVariant: ['tabular-nums'] },
  prose: { fontSize: 14, lineHeight: 21 },
  codeCard: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  htmlShell: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  csvBar: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  filterBox: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 10,
    height: 34,
  },
  filterInput: { flex: 1, fontSize: 13, paddingVertical: 0 },
  ghostBtn: {
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  ghostText: { fontSize: 12, fontWeight: '500' },
  tableCard: { borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  tableRow: { flexDirection: 'row', borderBottomWidth: StyleSheet.hairlineWidth },
  csvCell: { width: 128, paddingHorizontal: 10, paddingVertical: 8 },
  csvHeaderText: { fontSize: 12, fontWeight: '600' },
  csvCellText: { fontSize: 12, fontVariant: ['tabular-nums'] },
  sheetTabs: { gap: 6 },
  sheetPill: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  sheetPillText: { fontSize: 12, fontWeight: '500' },
  ctaBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
  },
  ctaText: { fontSize: 12, fontWeight: '600' },
});
