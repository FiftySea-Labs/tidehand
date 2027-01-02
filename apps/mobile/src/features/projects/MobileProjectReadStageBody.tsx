import type { ReactNode, RefObject } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { RichMessageContent } from '../../components/RichMessageContent';
import type { MobileResolvedLocalImage } from '../../components/rich-content/MobileMarkdownImage';
import { MobileLineNumberedCodeBody } from '../../components/rich-content/MobileRichDocPreviewBody';
import { MobileInlineSelectionContext, type MobileInlineSelectionContextValue } from '../selection/selectionContext';
import { translateForMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import { MobileProjectAudioView } from './MobileProjectAudioView';
import { MobileProjectHtmlView } from './MobileProjectHtmlView';
import { MobileProjectImageView } from './MobileProjectImageView';
import { MobileProjectCodeView, MobileProjectCsvView, MobileProjectRichPreview } from './MobileProjectRichPreview';
import type { MobileProjectConversationSummary, MobileProjectFileReadResult } from './projectClient';
import type {
  MobileProjectHtmlRenderResult,
  MobileProjectRichPreviewResult,
  MobileProjectSpreadsheetCellReadResult,
  MobileProjectSpreadsheetEditCellResult,
  MobileProjectSpreadsheetSheetResult,
} from './projectMediaClient';
import { projectMobileViewStyles as styles } from './projectMobileViewStyles';
import { CachedNoteAction } from './quick-capture/CachedNoteAction';
import type { useProjectReaderViewport } from './useProjectReaderViewport';

export function MobileProjectReadStageBody(props: {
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
  canEdit: boolean;
  supportsV2?: boolean;
  supportsV9?: boolean;
  isMarkdown: boolean;
  isHtml: boolean;
  isCode: boolean;
  isImage: boolean;
  isAudio: boolean;
  htmlSourceMode: boolean;
  showRelated: boolean;
  relatedConversations: readonly MobileProjectConversationSummary[];
  displayProse: string;
  bottomSafeClearance: number;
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
  dailyNavNode?: ReactNode;
  frontmatterNode: ReactNode;
  backlinksFooterNode: ReactNode;
  onSaveCsvContent?: (nextCsvText: string) => Promise<boolean>;
  onSelectConversation: (conv: MobileProjectConversationSummary) => void;
  onRenderHtml?: (relPath: string, draftHtml?: string) => Promise<MobileProjectHtmlRenderResult>;
  onBundledHtmlChange: (bundled: string | null) => void;
  onShareHtml: () => void;
  onResolveLocalImage?: (path: string) => Promise<MobileResolvedLocalImage | null>;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenWikiLink?: (target: string) => void;
  onToggleTaskCheckbox?: (taskIndex: number) => void;
  onAnalyzeImage?: (relPath: string) => Promise<{ companionNotesRelPath: string }>;
  onTranscribeAudio?: (relPath: string) => Promise<{ companionNotesRelPath: string }>;
  onReadCompanionNotes?: (relPath: string) => Promise<MobileProjectFileReadResult | null>;
  onOpenCompanionNotes?: (relPath: string, exists: boolean) => void;
  onDownloadProjectMedia?: (
    relPath: string,
    onProgress: (percent: number) => void,
    cacheHint?: { sha256?: string; fileName?: string; signal?: AbortSignal },
  ) => Promise<{ localUri: string; base64?: string }>;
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
}) {
  const { theme, language, file, viewport } = props;
  const c = theme.colors;
  const t = translateForMobile(language);
  const cardL2 = [styles.cardL2, { backgroundColor: c.surfaceL2, borderColor: c.border }];

  return (
    <ScrollView
      ref={viewport.reader as RefObject<ScrollView>}
      onScroll={({ nativeEvent: e }) => {
        viewport.progress.current = e.contentOffset.y / Math.max(1, e.contentSize.height);
      }}
      scrollEventThrottle={100}
      onContentSizeChange={viewport.onContentSizeChange}
      onLayout={(e) => viewport.setHeight(e.nativeEvent.layout.height)}
      onScrollBeginDrag={viewport.cancel}
      contentContainerStyle={[
        styles.viewerPad,
        props.isWide ? { paddingHorizontal: 36, paddingTop: 20 } : undefined,
        { paddingBottom: props.bottomSafeClearance },
      ]}
      keyboardShouldPersistTaps="handled"
    >
      <View
        style={
          props.isWide && props.isMarkdown
            ? { maxWidth: 740, width: '100%', alignSelf: 'center', gap: 14 }
            : { gap: 14 }
        }
      >
        {props.offlineCached ? (
          <View style={[styles.frontmatterRail, { borderLeftColor: c.warning }]}>
            {props.projectId && props.hostId && props.isMarkdown && file.capability.editable && file.sha256 ? (
              <CachedNoteAction file={file} hostId={props.hostId} projectId={props.projectId} />
            ) : null}
            <Text style={[styles.metaText, { color: c.muted }]}>{t('mobile.projects.offlineReadOnly')}</Text>
          </View>
        ) : null}

        {props.showRelated ? (
          <View style={cardL2}>
            {props.relatedConversations.length === 0 ? (
              <Text style={[styles.metaText, { color: c.muted }]}>{t('mobile.projects.noRelatedConversations')}</Text>
            ) : (
              props.relatedConversations.map((conv) => (
                <Pressable
                  key={conv.sessionId}
                  onPress={() => props.onSelectConversation(conv)}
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
        ) : null}

        {props.dailyNavNode}

        {props.frontmatterNode}

        {file.capability.tier === 'editable' ? (
          file.csvPreview ? (
            <MobileProjectCsvView
              theme={theme}
              language={language}
              file={file}
              editable={props.editable}
              onSaveCsvContent={props.onSaveCsvContent}
            />
          ) : props.isHtml ? (
            props.htmlSourceMode ? (
              <MobileProjectCodeView theme={theme} file={file} />
            ) : (
              <MobileProjectHtmlView
                theme={theme}
                language={language}
                scopeKey={props.scopeKey}
                file={file}
                rawHtml={file.content ?? ''}
                isWide={props.isWide}
                supportsV2={Boolean(props.supportsV2)}
                isOnline={props.isOnline}
                onRenderHtml={props.onRenderHtml}
                onDownloadAsset={props.onDownloadProjectMedia}
                onRenderedHtmlChange={props.onBundledHtmlChange}
                onShareHtml={props.onShareHtml}
              />
            )
          ) : props.isMarkdown ? (
            <MobileInlineSelectionContext.Provider value={props.readingSelectionCtx}>
              <RichMessageContent
                text={props.displayProse}
                {...viewport.headings}
                language={language}
                selectable={true}
                onResolveLocalImage={props.onResolveLocalImage}
                onOpenPdfCitation={props.onOpenPdfCitation}
                onOpenWikiLink={props.onOpenWikiLink}
                onToggleTaskCheckbox={props.editable ? props.onToggleTaskCheckbox : undefined}
              />
            </MobileInlineSelectionContext.Provider>
          ) : props.isCode ? (
            props.targetLine && props.targetLine >= 1 ? (
              <MobileLineNumberedCodeBody
                text={file.content ?? ''}
                lineStart={props.targetLine}
                lineEnd={props.targetLineEnd}
                targetLineSeq={props.targetLineSeq}
                language={language}
                embedded={true}
                onTargetLineOffset={viewport.lineOffset}
              />
            ) : (
              <MobileProjectCodeView theme={theme} file={file} />
            )
          ) : (
            <View style={{ gap: 12 }}>
              {file.sidecarSummary ? (
                <View style={{ borderLeftWidth: 1.5, borderLeftColor: c.fieldBorder, paddingLeft: 10 }}>
                  <Text selectable style={[styles.proseText, { color: c.text }]}>
                    {file.sidecarSummary}
                  </Text>
                </View>
              ) : null}
              {(() => {
                const MAX_INLINE_LINES = 300;
                const MAX_INLINE_CHARS = 32_000;
                const lines = props.displayProse.split('\n');
                const clippedByLines = lines.length > MAX_INLINE_LINES;
                const joined = clippedByLines ? lines.slice(0, MAX_INLINE_LINES).join('\n') : props.displayProse;
                const clippedText = joined.length > MAX_INLINE_CHARS ? `${joined.slice(0, MAX_INLINE_CHARS)}…` : joined;
                const wasClipped = clippedByLines || joined.length > MAX_INLINE_CHARS || Boolean(file.truncated);
                return (
                  <>
                    <Text selectable style={[styles.proseText, { color: c.text }]}>
                      {clippedText}
                    </Text>
                    {wasClipped ? (
                      <Text style={[styles.metaText, { color: c.muted }]}>
                        {`… ${Math.min(lines.length, MAX_INLINE_LINES)} / ${lines.length}`}
                      </Text>
                    ) : null}
                  </>
                );
              })()}
            </View>
          )
        ) : props.isImage && file.dataUrl ? (
          <MobileProjectImageView
            theme={theme}
            language={language}
            file={file}
            canEdit={props.canEdit}
            isOnline={props.isOnline}
            isWide={props.isWide}
            onAnalyzeImage={props.onAnalyzeImage}
            onReadCompanionNotes={props.onReadCompanionNotes}
            onOpenCompanionNotes={props.onOpenCompanionNotes}
            onOpenWikiLink={props.onOpenWikiLink}
          />
        ) : props.isAudio ? (
          <MobileProjectAudioView
            theme={theme}
            language={language}
            file={file}
            canEdit={props.canEdit}
            isOnline={props.isOnline}
            transcribeProgress={props.transcribeProgress}
            onDownloadMedia={props.onDownloadProjectMedia}
            onTranscribeAudio={props.onTranscribeAudio}
            onReadCompanionNotes={props.onReadCompanionNotes}
            onOpenCompanionNotes={props.onOpenCompanionNotes}
            onOpenWikiLink={props.onOpenWikiLink}
          />
        ) : props.isHtml ? (
          props.htmlSourceMode ? (
            <MobileProjectCodeView theme={theme} file={file} />
          ) : (
            <MobileProjectHtmlView
              theme={theme}
              language={language}
              scopeKey={props.scopeKey}
              file={file}
              rawHtml={file.content ?? ''}
              isWide={props.isWide}
              supportsV2={Boolean(props.supportsV2)}
              isOnline={props.isOnline}
              onRenderHtml={props.onRenderHtml}
              onDownloadAsset={props.onDownloadProjectMedia}
              onRenderedHtmlChange={props.onBundledHtmlChange}
              onShareHtml={props.onShareHtml}
            />
          )
        ) : (
          <MobileProjectRichPreview
            theme={theme}
            language={language}
            file={file}
            canEdit={props.canEdit}
            supportsV2={Boolean(props.supportsV2)}
            supportsV9={Boolean(props.supportsV9)}
            isOnline={props.isOnline}
            onLoadPreview={props.onLoadRichPreview}
            onReadSpreadsheetSheet={props.onReadSpreadsheetSheet}
            onReadSpreadsheetCell={props.onReadSpreadsheetCell}
            onEditSpreadsheetCell={props.onEditSpreadsheetCell}
            onDownloadMedia={props.onDownloadProjectMedia}
          />
        )}

        {props.backlinksFooterNode}
      </View>
    </ScrollView>
  );
}
