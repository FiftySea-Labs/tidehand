import type { ReactNode } from 'react';
import { Pressable, Text, View } from 'react-native';
import type { MobileResolvedLocalImage } from '../../components/rich-content/MobileMarkdownImage';
import { translateForMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import { type MobileEditorSelectionSnapshot, MobileMarkdownEditor } from './editor/MobileMarkdownEditor';
import { MobileProjectPdfView } from './MobileProjectPdfView';
import { MobileProjectReadStageBody } from './MobileProjectReadStageBody';
import type { MobilePdfViewMode } from './mobilePdfLayoutHelpers';
import type { MobileDocViewMode } from './navigation/MobileProjectBreadcrumbHeader';
import type { MobileProjectConversationSummary, MobileProjectFileReadResult } from './projectClient';
import type {
  MobileProjectHtmlRenderResult,
  MobileProjectMediaDownloader,
  MobileProjectOcrPdfPagesResult,
  MobileProjectPdfAnnotation,
  MobileProjectPdfHighlightColor,
  MobileProjectPdfHighlightRect,
  MobileProjectPdfInfoResult,
  MobileProjectRichPreviewResult,
  MobileProjectSpreadsheetCellReadResult,
  MobileProjectSpreadsheetEditCellResult,
  MobileProjectSpreadsheetSheetResult,
} from './projectMediaClient';
import { projectMobileViewStyles as styles } from './projectMobileViewStyles';
import type { ProjectSnippetTarget } from './projectSnippetClient';
import type { MobileInlineSelectionContextValue } from '../selection/selectionContext';
import type { useProjectReaderViewport } from './useProjectReaderViewport';

export function MobileProjectPrimaryStageContent(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  scopeKey?: string;
  hostId?: string;
  projectId?: string;
  file: MobileProjectFileReadResult;
  isWide?: boolean;
  isOnline: boolean;
  offlineCached?: boolean;
  editable: boolean;
  editing: boolean;
  canEdit: boolean;
  isOwner?: boolean;
  supportsV2?: boolean;
  supportsV9?: boolean;
  isPdf: boolean;
  isMarkdown: boolean;
  isHtml: boolean;
  isCode: boolean;
  isImage: boolean;
  isAudio: boolean;
  docMode: MobileDocViewMode;
  pdfHeaderMode: MobilePdfViewMode;
  onChangePdfHeaderMode: (mode: MobilePdfViewMode) => void;
  pdfNotesWidth?: number;
  onChangePdfNotesWidth?: (width: number) => void;
  htmlSourceMode: boolean;
  showRelated: boolean;
  relatedConversations: readonly MobileProjectConversationSummary[];
  displayProse: string;
  splitDraftBody: string;
  bottomSafeClearance: number;
  firstInput: boolean;
  onClearFirstInput: () => void;
  snippetTarget?: ProjectSnippetTarget;
  canInsertImage?: boolean;
  canAiInlineEdit: boolean;
  uploadingImage?: boolean;
  jumpToOffset: { offset: number; length?: number; seq: number } | null;
  targetPage?: number;
  targetPageSeq?: number;
  targetLine?: number;
  targetLineEnd?: number;
  targetLineSeq?: number;
  transcribeProgress?: {
    relPath: string;
    completedSegments: number;
    totalSegments: number;
    percent: number;
  };
  viewport: ReturnType<typeof useProjectReaderViewport>;
  readingSelectionCtx: MobileInlineSelectionContextValue | null;
  dailyNavNode: ReactNode;
  frontmatterNode: ReactNode;
  backlinksFooterNode: ReactNode;
  pdfAnnotations?: readonly MobileProjectPdfAnnotation[];
  onConfirmSelectRelatedFromPdf: (conv: MobileProjectConversationSummary) => void;
  onSelectConversation: (conv: MobileProjectConversationSummary) => void;
  onEditorBodyChange: (nextBody: string) => void;
  onSaveCsvContent: (nextCsvText: string) => Promise<boolean>;
  onPickInsertImage?: (source: 'camera' | 'photos') => Promise<string | null>;
  onSearchWikiTargets?: (query: string) => Promise<Array<{ relPath: string; title: string }>>;
  onRequestAiInlineEdit: (sel: MobileEditorSelectionSnapshot | null) => void;
  onAskAiSelection?: (selectedText: string) => void;
  onOpenSelectionActions: (sel: MobileEditorSelectionSnapshot | null) => void;
  onResolveLocalImage?: (path: string) => Promise<MobileResolvedLocalImage | null>;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenWikiLink?: (target: string) => void;
  onToggleTaskCheckbox?: (taskIndex: number) => void;
  onDownloadProjectPdf?: (relPath: string, onProgress: (percent: number) => void) => Promise<{ localUri: string }>;
  onDownloadProjectMedia?: MobileProjectMediaDownloader;
  onLoadPdfInfo?: (relPath: string) => Promise<MobileProjectPdfInfoResult>;
  onCreatePdfHighlight?: (params: {
    page: number;
    quote: string;
    rects: MobileProjectPdfHighlightRect[];
    color: MobileProjectPdfHighlightColor;
  }) => Promise<void>;
  onUpdatePdfHighlight?: (
    ann: MobileProjectPdfAnnotation,
    patch: { color?: MobileProjectPdfHighlightColor; note?: string; syncToCompanionNotes?: boolean },
  ) => Promise<void>;
  onDeletePdfHighlight?: (ann: MobileProjectPdfAnnotation) => Promise<void>;
  onOcrPdfPages?: (relPath: string, pages: number[]) => Promise<MobileProjectOcrPdfPagesResult>;
  onExtractPdfTableWithAi?: (relPath: string, page: number) => void;
  onAskPdfPrompt?: (prompt: string) => void;
  onAnalyzeImage?: (relPath: string) => Promise<{ companionNotesRelPath: string }>;
  onTranscribeAudio?: (relPath: string) => Promise<{ companionNotesRelPath: string }>;
  onLoadRichPreview?: (relPath: string, sheet?: string, chapter?: number) => Promise<MobileProjectRichPreviewResult>;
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
  onRenderHtml?: (relPath: string, draftHtml?: string) => Promise<MobileProjectHtmlRenderResult>;
  onBundledHtmlChange: (bundled: string | null) => void;
  onShareHtml: () => void;
  onOpenCompanionNotes?: (relPath: string, exists: boolean) => void;
  onReadCompanionNotes?: (relPath: string) => Promise<MobileProjectFileReadResult | null>;
  onSaveCompanionNotes?: (
    relPath: string,
    content: string,
    expectedSha256?: string,
  ) => Promise<boolean | { ok: boolean; sha256?: string; content?: string }>;
  onPdfNotesDirtyChange: (dirty: boolean) => void;
}) {
  const { theme, language, file } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const cardL2 = [styles.cardL2, { backgroundColor: c.surfaceL2, borderColor: c.border }];

  if (props.isPdf && file.capability.tier !== 'editable') {
    return (
      <View style={styles.viewerRoot}>
        {props.offlineCached ? (
          <View style={{ paddingHorizontal: 10, paddingTop: 8 }}>
            <View style={[styles.frontmatterRail, { borderLeftColor: c.warning }]}>
              <Text style={[styles.metaText, { color: c.muted }]}>{t('mobile.projects.offlineReadOnly')}</Text>
            </View>
          </View>
        ) : null}
        {props.showRelated ? (
          <View style={{ paddingHorizontal: 10, paddingTop: 8 }}>
            <View style={cardL2}>
              {props.relatedConversations.length === 0 ? (
                <Text style={[styles.metaText, { color: c.muted }]}>{t('mobile.projects.noRelatedConversations')}</Text>
              ) : (
                props.relatedConversations.map((conv) => (
                  <Pressable
                    key={conv.sessionId}
                    onPress={() => props.onConfirmSelectRelatedFromPdf(conv)}
                    style={styles.relatedRow}
                  >
                    <Text style={[styles.fileName, { color: c.text }]} numberOfLines={1}>
                      {conv.title}
                    </Text>
                    <Text style={[styles.metaText, { color: c.muted }]}>{conv.entityName}</Text>
                  </Pressable>
                ))
              )}
            </View>
          </View>
        ) : null}
        <MobileProjectPdfView
          snippetTarget={props.snippetTarget}
          theme={theme}
          language={language}
          file={file}
          canEdit={Boolean(
            props.canEdit &&
              !props.offlineCached &&
              props.isOnline &&
              (props.isOwner === true || !file.capability.aiReadOnly),
          )}
          isWide={props.isWide}
          hideTopModeTabs={Boolean(props.isWide)}
          externalPdfMode={props.isWide ? props.pdfHeaderMode : undefined}
          onExternalPdfModeChange={props.isWide ? props.onChangePdfHeaderMode : undefined}
          customNotesWidth={props.pdfNotesWidth}
          onChangeNotesWidth={props.onChangePdfNotesWidth}
          targetPage={props.targetPage}
          targetPageSeq={props.targetPageSeq}
          onDownloadProjectPdf={props.onDownloadProjectPdf}
          onLoadPdfInfo={props.onLoadPdfInfo}
          annotations={props.pdfAnnotations}
          onCreateHighlight={props.onCreatePdfHighlight}
          onUpdateHighlight={props.onUpdatePdfHighlight}
          onDeleteHighlight={props.onDeletePdfHighlight}
          onOcrPdfPages={props.onOcrPdfPages}
          onExtractTableWithAi={props.onExtractPdfTableWithAi}
          onAskPdfPrompt={props.onAskPdfPrompt}
          onOpenStandaloneNotes={props.onOpenCompanionNotes}
          onReadCompanionNotes={props.onReadCompanionNotes}
          onSaveCompanionNotes={props.onSaveCompanionNotes}
          onOpenPdfCitation={props.onOpenPdfCitation}
          onOpenWikiLink={props.onOpenWikiLink}
          onNotesDirtyChange={props.onPdfNotesDirtyChange}
        />
      </View>
    );
  }

  if (props.editing && file.capability.tier === 'editable') {
    return (
      <MobileMarkdownEditor
        fillHeight
        frameless
        keyboardDockEnabled
        keyboardHeight={props.viewport.keyboard}
        isWide={props.isWide}
        mode={props.docMode === 'read' ? 'live' : props.docMode}
        headerSlot={
          props.dailyNavNode || props.frontmatterNode ? (
            <View style={{ gap: 8 }}>
              {props.dailyNavNode}
              {props.frontmatterNode}
            </View>
          ) : null
        }
        extraFooterSlot={props.backlinksFooterNode}
        bottomClearance={props.bottomSafeClearance}
        focusAtEnd={props.firstInput}
        onInitialFocus={props.onClearFirstInput}
        snippetTarget={props.snippetTarget}
        theme={theme}
        language={language}
        value={props.splitDraftBody}
        isMarkdown={props.isMarkdown}
        canInsertImage={Boolean(props.canInsertImage && props.isMarkdown)}
        canAiInlineEdit={props.canAiInlineEdit}
        uploadingImage={props.uploadingImage}
        jumpToOffset={props.jumpToOffset}
        onChange={props.onEditorBodyChange}
        onPickInsertImage={props.onPickInsertImage}
        onSearchWikiTargets={props.onSearchWikiTargets}
        onRequestAiInlineEdit={props.onRequestAiInlineEdit}
        onAskAiSelection={props.onAskAiSelection}
        onOpenSelectionActions={props.onOpenSelectionActions}
        onResolveLocalImage={props.onResolveLocalImage}
        onOpenPdfCitation={props.onOpenPdfCitation}
        onOpenWikiLink={props.onOpenWikiLink}
      />
    );
  }

  return (
    <MobileProjectReadStageBody
      theme={theme}
      language={language}
      scopeKey={props.scopeKey}
      hostId={props.hostId}
      projectId={props.projectId}
      file={file}
      isWide={props.isWide}
      isOnline={props.isOnline}
      offlineCached={props.offlineCached}
      editable={props.editable}
      canEdit={props.canEdit}
      supportsV2={props.supportsV2}
      supportsV9={props.supportsV9}
      isMarkdown={props.isMarkdown}
      isHtml={props.isHtml}
      isCode={props.isCode}
      isImage={props.isImage}
      isAudio={props.isAudio}
      htmlSourceMode={props.htmlSourceMode}
      showRelated={props.showRelated}
      relatedConversations={props.relatedConversations}
      displayProse={props.displayProse}
      bottomSafeClearance={props.bottomSafeClearance}
      targetLine={props.targetLine}
      targetLineEnd={props.targetLineEnd}
      targetLineSeq={props.targetLineSeq}
      transcribeProgress={props.transcribeProgress}
      viewport={props.viewport}
      readingSelectionCtx={props.readingSelectionCtx}
      dailyNavNode={props.dailyNavNode}
      frontmatterNode={props.frontmatterNode}
      backlinksFooterNode={props.backlinksFooterNode}
      onSaveCsvContent={props.onSaveCsvContent}
      onSelectConversation={props.onSelectConversation}
      onRenderHtml={props.onRenderHtml}
      onBundledHtmlChange={props.onBundledHtmlChange}
      onShareHtml={props.onShareHtml}
      onResolveLocalImage={props.onResolveLocalImage}
      onOpenPdfCitation={props.onOpenPdfCitation}
      onOpenWikiLink={props.onOpenWikiLink}
      onToggleTaskCheckbox={props.onToggleTaskCheckbox}
      onAnalyzeImage={props.onAnalyzeImage}
      onTranscribeAudio={props.onTranscribeAudio}
      onReadCompanionNotes={props.onReadCompanionNotes}
      onOpenCompanionNotes={props.onOpenCompanionNotes}
      onDownloadProjectMedia={props.onDownloadProjectMedia}
      onLoadRichPreview={props.onLoadRichPreview}
      onReadSpreadsheetSheet={props.onReadSpreadsheetSheet}
      onReadSpreadsheetCell={props.onReadSpreadsheetCell}
      onEditSpreadsheetCell={props.onEditSpreadsheetCell}
    />
  );
}
