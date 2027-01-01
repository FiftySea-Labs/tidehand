import {
  MobileTextSelectionSheet,
  type MobileTextSelectionRequest,
} from '../../components/selection/MobileTextSelectionSheet';
import { mobileToast } from '../../components/toast';
import { translateForMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import { MobileDocOutlineSheet } from './editor/MobileDocOutlineSheet';
import type { MobileEditorSelectionSnapshot } from './editor/MobileMarkdownEditor';
import { MobileProjectAiInlineEditSheet } from './editor/MobileProjectAiInlineEditSheet';
import { MobileProjectDocMoreSheet } from './navigation/MobileProjectDocMoreSheet';
import type { MobileProjectFileReadResult } from './projectClient';
import { joinProjectFrontmatter, splitProjectFrontmatter } from './projectMarkdownHelpers';
import {
  type ExtractSelectionSnapshot,
  MobileProjectExtractNoteModal,
  MobileProjectSelectionActionsSheet,
} from './selection/MobileProjectDocSelectionSheet';

export function MobileProjectViewerOverlays(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  isWide?: boolean;
  effectiveScopeKey: string;
  projectId?: string;
  file: MobileProjectFileReadResult;
  isMarkdown: boolean;
  isHtml: boolean;
  isCode: boolean;
  isPdf: boolean;
  isImage: boolean;
  isAudio: boolean;
  editable: boolean;
  editing: boolean;
  dirty: boolean;
  isOnline: boolean;
  supportsV2?: boolean;
  offlineCached?: boolean;
  autoSaveSupported: boolean;
  autoSavePrefEnabled: boolean;
  hasPropertiesSection: boolean;
  canAddProperty: boolean;
  canReadDocAloud: boolean;
  isReadingThisDoc: boolean;
  canSelectFullText: boolean;
  htmlSourceMode: boolean;
  relatedConversationsCount: number;
  showRelated: boolean;
  splitToggleLabel?: string;
  outlineOpen: boolean;
  outlineContent: string;
  aiSelection: MobileEditorSelectionSnapshot | null;
  editorSelectionMenu: MobileEditorSelectionSnapshot | null;
  extractSnapshot: ExtractSelectionSnapshot | null;
  moreSheetOpen: boolean;
  selectionSheetRequest: MobileTextSelectionRequest | null;
  canAskInChat: boolean;
  canFactCheck: boolean;
  canExtract: boolean;
  canAppendDaily: boolean;
  getLatestDraft: () => string;
  isMountedForSource: (sourceRelPath: string) => boolean;
  isStillEditing: () => boolean;
  readingProgress: () => number;
  onJumpFromOutline: (offset: number, length?: number) => void;
  onCloseOutline: () => void;
  onRunAiInlineEdit?: (params: {
    relPath: string;
    selectionText: string;
    instruction: string;
    prefixContext?: string;
    suffixContext?: string;
    requestId: string;
  }) => Promise<{ rewrittenText: string }>;
  onCancelAiInlineEdit?: (requestId: string) => Promise<void>;
  onApplyDraftChange: (nextFullDraft: string) => void;
  onSetAiSelection: (sel: MobileEditorSelectionSnapshot | null) => void;
  onCloseEditorSelectionMenu: () => void;
  onAskAiSelection?: (selectedText: string) => void;
  onFactCheckSelection?: (selectedText: string) => void;
  onOpenExtractModal: (selectedText: string, replaceRange?: { start: number; end: number }) => void;
  onAppendSelectionToDaily?: (selectedText: string) => Promise<void>;
  onCloseExtractModal: () => void;
  onExtractSelectionToNewNote?: (params: {
    parentRelDir: string;
    fileName: string;
    content: string;
  }) => Promise<{ relPath: string } | null>;
  onCloseMoreSheet: () => void;
  onMoreModalDismissed: () => void;
  onToggleSplit?: () => void;
  onToggleAutoSave: (next: boolean) => void;
  onAddFirstProperty: () => void;
  onToggleReadAloud: () => void;
  onOpenOutlineFromMore: () => void;
  onOpenFullTextSelectionFromMore: () => void;
  onCopyMarkdown: () => void;
  onShareMarkdownFormat: (fmt: 'md' | 'html') => void;
  onToggleHtmlSourceMode: () => void;
  onShareHtml: () => void;
  onOpenCompanionNotes?: (relPath: string) => void;
  onToggleRelatedConversations: () => void;
  onCloseSelectionSheet: () => void;
}) {
  const { theme, language, file } = props;
  const t = translateForMobile(language);

  return (
    <>
      {props.isMarkdown ? (
        <MobileDocOutlineSheet
          visible={props.outlineOpen}
          theme={theme}
          language={language}
          content={props.outlineContent}
          onJumpToOffset={props.onJumpFromOutline}
          onClose={props.onCloseOutline}
        />
      ) : null}

      {props.isMarkdown && props.onRunAiInlineEdit ? (
        <MobileProjectAiInlineEditSheet
          visible={Boolean(props.aiSelection)}
          theme={theme}
          language={language}
          selectionText={props.aiSelection?.text ?? ''}
          onRunInlineEdit={(instruction, requestId) => {
            const split = splitProjectFrontmatter(props.getLatestDraft());
            const start = props.aiSelection?.start ?? 0;
            const end = props.aiSelection?.end ?? 0;
            return props.onRunAiInlineEdit!({
              relPath: file.relPath,
              selectionText: props.aiSelection?.text ?? '',
              instruction,
              prefixContext: split.body.slice(Math.max(0, start - 600), start),
              suffixContext: split.body.slice(end, Math.min(split.body.length, end + 600)),
              requestId,
            });
          }}
          onCancelInlineEdit={props.onCancelAiInlineEdit}
          onAcceptReplacement={(replacement) => {
            if (!props.aiSelection) return;
            const split = splitProjectFrontmatter(props.getLatestDraft());
            const nextBody = `${split.body.slice(0, props.aiSelection.start)}${replacement}${split.body.slice(props.aiSelection.end)}`;
            props.onApplyDraftChange(joinProjectFrontmatter(split.frontmatterBlock, nextBody));
            props.onSetAiSelection(null);
          }}
          onClose={() => props.onSetAiSelection(null)}
        />
      ) : null}

      <MobileProjectSelectionActionsSheet
        visible={Boolean(props.editorSelectionMenu)}
        theme={theme}
        language={language}
        isWide={props.isWide}
        selectionText={props.editorSelectionMenu?.text ?? ''}
        isEditableMode={props.editing && props.editable}
        canChat={props.canAskInChat}
        canAiInlineEdit={Boolean(props.supportsV2 && props.isOnline && props.onRunAiInlineEdit && props.isMarkdown)}
        canExtractNote={props.canExtract}
        canAppendDaily={props.canAppendDaily}
        onClose={props.onCloseEditorSelectionMenu}
        onQuoteInChat={() => {
          if (props.editorSelectionMenu) props.onAskAiSelection?.(props.editorSelectionMenu.text);
        }}
        onFactCheck={() => {
          if (props.editorSelectionMenu) props.onFactCheckSelection?.(props.editorSelectionMenu.text);
        }}
        onAiInlineEdit={() => {
          if (props.editorSelectionMenu) props.onSetAiSelection(props.editorSelectionMenu);
        }}
        onExtractToNewNote={() => {
          if (props.editorSelectionMenu) {
            props.onOpenExtractModal(props.editorSelectionMenu.text, {
              start: props.editorSelectionMenu.start,
              end: props.editorSelectionMenu.end,
            });
          }
        }}
        onAppendToDaily={() => {
          if (props.editorSelectionMenu) void props.onAppendSelectionToDaily?.(props.editorSelectionMenu.text);
        }}
      />

      <MobileProjectExtractNoteModal
        snapshot={props.extractSnapshot}
        currentScopeKey={props.effectiveScopeKey}
        theme={theme}
        language={language}
        onClose={props.onCloseExtractModal}
        onSubmitExtract={async ({ snapshot, fileName, replaceWithWikiLink, wikiStem }) => {
          if (!props.onExtractSelectionToNewNote || snapshot.scopeKey !== props.effectiveScopeKey) return false;
          const created = await props.onExtractSelectionToNewNote({
            parentRelDir: snapshot.parentRelDir,
            fileName,
            content: snapshot.text,
          });
          if (!created || !props.isMountedForSource(snapshot.sourceRelPath)) return false;
          if (
            replaceWithWikiLink &&
            props.isStillEditing() &&
            props.isMarkdown &&
            typeof snapshot.replaceStart === 'number' &&
            typeof snapshot.replaceEnd === 'number'
          ) {
            const split = splitProjectFrontmatter(props.getLatestDraft());
            const s = Math.max(0, Math.min(snapshot.replaceStart, split.body.length));
            const e = Math.max(s, Math.min(snapshot.replaceEnd, split.body.length));
            if (split.body.slice(s, e) === snapshot.text) {
              const nextBody = `${split.body.slice(0, s)}[[${wikiStem}]]${split.body.slice(e)}`;
              props.onApplyDraftChange(joinProjectFrontmatter(split.frontmatterBlock, nextBody));
            }
          }
          mobileToast.success(t('mobile.projects.extractedToast', { name: fileName }));
          return true;
        }}
      />

      <MobileProjectDocMoreSheet
        visible={props.moreSheetOpen}
        theme={theme}
        language={language}
        isWide={props.isWide}
        projectId={props.projectId}
        file={file}
        isMarkdown={props.isMarkdown}
        isHtml={props.isHtml}
        isCode={props.isCode}
        isPdf={props.isPdf}
        isImage={props.isImage}
        isAudio={props.isAudio}
        editable={props.editable}
        editing={props.editing}
        dirty={props.dirty}
        offlineCached={props.offlineCached}
        autoSaveSupported={props.autoSaveSupported}
        autoSaveEnabled={props.autoSavePrefEnabled}
        hasPropertiesSection={props.hasPropertiesSection}
        canAddProperty={props.canAddProperty}
        canReadDocAloud={props.canReadDocAloud}
        isReadingThisDoc={props.isReadingThisDoc}
        canSelectFullText={props.canSelectFullText}
        htmlSourceMode={props.htmlSourceMode}
        relatedConversationsCount={props.relatedConversationsCount}
        showRelated={props.showRelated}
        splitToggleLabel={props.splitToggleLabel}
        onToggleSplit={props.onToggleSplit}
        readingProgress={props.readingProgress}
        onClose={props.onCloseMoreSheet}
        onDismiss={props.onMoreModalDismissed}
        onToggleAutoSave={props.onToggleAutoSave}
        onAddFirstProperty={props.onAddFirstProperty}
        onToggleReadAloud={props.onToggleReadAloud}
        onOpenOutline={props.onOpenOutlineFromMore}
        onOpenFullTextSelection={props.onOpenFullTextSelectionFromMore}
        onCopyMarkdown={props.onCopyMarkdown}
        onShareMarkdownFormat={props.onShareMarkdownFormat}
        onToggleHtmlSourceMode={props.onToggleHtmlSourceMode}
        onShareHtml={props.onShareHtml}
        onOpenCompanionNotes={props.onOpenCompanionNotes}
        onToggleRelatedConversations={props.onToggleRelatedConversations}
      />

      <MobileTextSelectionSheet
        request={props.selectionSheetRequest}
        language={language}
        onClose={props.onCloseSelectionSheet}
        onDismiss={props.onMoreModalDismissed}
        onAskAiSelection={props.onAskAiSelection}
        onFactCheckSelection={props.onFactCheckSelection}
        onExtractNoteSelection={props.canExtract ? (txt) => props.onOpenExtractModal(txt) : undefined}
        onAppendDailySelection={props.canAppendDaily ? (txt) => void props.onAppendSelectionToDaily?.(txt) : undefined}
      />
    </>
  );
}
