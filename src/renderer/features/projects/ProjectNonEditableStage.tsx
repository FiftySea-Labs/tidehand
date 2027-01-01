import { Match, Switch } from 'solid-js';
import type { ProjectTranscribeProgressEvent } from '../../../shared/projects';
import type { ProjectFileReadResult } from './live-types';
import { IMAGE_EXTS, isAudioFile } from './project-file-utils';
import { ProjectAudioView } from './ProjectAudioView';
import { ProjectImageOcrStage, ProjectPdfNotesStage } from './ProjectPdfAndImageStage';
import { ProjectPluginViewerStage } from './ProjectPluginViewerStage';
import { ProjectRichPreview, type ProjectRichPreviewPayload } from './ProjectRichPreview';
import type { ProjectCompanionNotesController } from './useProjectCompanionNotes';

export function ProjectNonEditableStage(props: {
  projectId: string;
  file: ProjectFileReadResult;
  canWrite: boolean;
  saving: boolean;
  autoSaveEnabled?: boolean;
  hidePdfStageHeader?: boolean;
  pdfView: 'source' | 'split' | 'notes';
  onChangePdfView: (mode: 'source' | 'split' | 'notes') => void;
  pdfPageAnchor: number;
  pdfPageJumpSeq: number;
  pdfTotalPages: number;
  onPdfPageChange: (page: number, total: number) => void;
  onChangePdfPageDirect: (page: number) => void;
  videoStreamUrl?: string;
  richPreview?: ProjectRichPreviewPayload;
  selectedSheet?: string;
  onSelectSheet: (sheet: string) => void;
  selectedChapter?: number;
  onSelectChapter?: (chapter: number) => void;
  analyzingImage: boolean;
  onAnalyzeImage: () => void;
  companionNotes: ProjectCompanionNotesController;
  onAskPdfPrompt?: (params: { prompt: string; sendImmediately?: boolean }) => void;
  onCompanionCitationClick: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenLink: (target: string) => void;
  onOpenStandaloneNotes?: (relPath: string) => void;
  onAskAiSelection?: (payload: { relPath: string; selectedText: string; promptPrefix: string }) => void;
  resolveLocalImageUrl?: (rawHref: string) => Promise<{ url: string; name: string } | null>;
  onOpenImageLightbox?: (url: string, alt: string) => void;
  onAssetSaved?: () => void;
  transcribeProgress?: ProjectTranscribeProgressEvent;
  onAudioMutated: () => void;
}) {
  return (
    <Switch>
      <Match when={props.file.ext.toLowerCase() === '.pdf'}>
        <ProjectPdfNotesStage
          projectId={props.projectId}
          file={props.file}
          canWrite={props.canWrite}
          saving={props.saving}
          autoSaveEnabled={props.autoSaveEnabled}
          hideStageHeader={props.hidePdfStageHeader}
          pdfView={props.pdfView}
          onChangePdfView={props.onChangePdfView}
          pdfPageAnchor={props.pdfPageAnchor}
          pdfPageJumpSeq={props.pdfPageJumpSeq}
          pdfTotalPages={props.pdfTotalPages}
          onPageChange={props.onPdfPageChange}
          companionNotesRelPath={props.companionNotes.relPath()}
          companionNotesExists={props.companionNotes.exists()}
          companionNotesContent={props.companionNotes.content()}
          notesEditing={props.companionNotes.editing()}
          notesMode={props.companionNotes.mode()}
          notesDirty={props.companionNotes.dirty()}
          notesDraft={props.companionNotes.draft()}
          onStartNotesEdit={(mode) => props.companionNotes.startEdit(mode)}
          onFinishNotesEdit={() => void props.companionNotes.finishEdit()}
          onCancelNotesEdit={props.companionNotes.cancelEdit}
          onChangeNotesDraft={props.companionNotes.changeDraft}
          onNotesComposingChange={props.companionNotes.setComposing}
          onSaveCompanionNotes={(exitEdit) => void props.companionNotes.save({ exitEdit })}
          onToggleNotesCheckbox={(idx) => props.companionNotes.toggleCheckboxAt(idx)}
          onClipToNotes={(params) => void props.companionNotes.clipPdfQuote(params)}
          onAskPdfPrompt={props.onAskPdfPrompt}
          onCompanionCitationClick={props.onCompanionCitationClick}
          onOpenLink={props.onOpenLink}
          onOpenStandaloneNotes={props.onOpenStandaloneNotes}
          onAskAiSelection={props.onAskAiSelection}
          resolveLocalImageUrl={props.resolveLocalImageUrl}
          onOpenImageLightbox={props.onOpenImageLightbox}
          onAssetSaved={props.onAssetSaved}
        />
      </Match>

      <Match when={isAudioFile(props.file)}>
        <ProjectAudioView
          projectId={props.projectId}
          file={props.file}
          canWrite={props.canWrite}
          transcribeProgress={props.transcribeProgress}
          onMutated={props.onAudioMutated}
        />
      </Match>

      <Match when={props.file.dataUrl || IMAGE_EXTS.has(props.file.ext.toLowerCase())}>
        <ProjectImageOcrStage
          projectId={props.projectId}
          file={props.file}
          canWrite={props.canWrite}
          analyzingImage={props.analyzingImage}
          onAnalyzeImage={props.onAnalyzeImage}
          companionNotesRelPath={props.companionNotes.relPath()}
          companionNotesContent={props.companionNotes.content()}
        />
      </Match>

      <Match when={Boolean(props.file.capability.viewerPluginId) || props.file.capability.tier === 'external_only'}>
        <ProjectPluginViewerStage
          projectId={props.projectId}
          file={props.file}
          onPluginChanged={props.onAudioMutated}
        />
      </Match>

      <Match when={true}>
        <ProjectRichPreview
          projectId={props.projectId}
          file={props.file}
          canWrite={props.canWrite}
          saving={props.saving}
          pdfView={props.pdfView}
          onChangePdfView={props.onChangePdfView}
          pdfPageAnchor={props.pdfPageAnchor}
          onChangePdfPage={props.onChangePdfPageDirect}
          videoStreamUrl={props.videoStreamUrl}
          richPreview={props.richPreview}
          selectedSheet={props.selectedSheet}
          onSelectSheet={props.onSelectSheet}
          selectedChapter={props.selectedChapter}
          onSelectChapter={props.onSelectChapter}
          companionNotesRelPath={props.companionNotes.relPath()}
          companionNotesContent={props.companionNotes.content()}
          notesEditing={props.companionNotes.editing()}
          notesDraft={props.companionNotes.draft()}
          onStartNotesEdit={() => props.companionNotes.startEdit()}
          onCancelNotesEdit={props.companionNotes.cancelEdit}
          onChangeNotesDraft={props.companionNotes.changeDraft}
          onSaveCompanionNotes={() => void props.companionNotes.save({ exitEdit: true })}
          onOpenLink={props.onOpenLink}
        />
      </Match>
    </Switch>
  );
}
