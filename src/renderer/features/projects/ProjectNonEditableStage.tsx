import { Match, Switch } from 'solid-js';
import type { ProjectFileReadResult } from './live-types';
import { IMAGE_EXTS, isAudioFile } from './project-file-utils';
import { ProjectAudioView } from './ProjectAudioView';
import { ProjectImageOcrStage, ProjectPdfNotesStage } from './ProjectPdfAndImageStage';
import { ProjectRichPreview, type ProjectRichPreviewPayload } from './ProjectRichPreview';

export function ProjectNonEditableStage(props: {
  projectId: string;
  file: ProjectFileReadResult;
  canWrite: boolean;
  saving: boolean;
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
  analyzingImage: boolean;
  onAnalyzeImage: () => void;
  companionNotesRelPath?: string;
  companionNotesContent?: string;
  notesEditing: boolean;
  notesDraft: string;
  onStartNotesEdit: () => void;
  onCancelNotesEdit: () => void;
  onChangeNotesDraft: (val: string) => void;
  onSaveCompanionNotes: () => void;
  onClipToNotes: (params: { page: number; quote: string }) => void;
  onAskPdfPrompt?: (params: { prompt: string; sendImmediately?: boolean }) => void;
  onCompanionCitationClick: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenLink: (target: string) => void;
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
          pdfView={props.pdfView}
          onChangePdfView={props.onChangePdfView}
          pdfPageAnchor={props.pdfPageAnchor}
          pdfPageJumpSeq={props.pdfPageJumpSeq}
          pdfTotalPages={props.pdfTotalPages}
          onPageChange={props.onPdfPageChange}
          companionNotesRelPath={props.companionNotesRelPath}
          companionNotesContent={props.companionNotesContent}
          notesEditing={props.notesEditing}
          notesDraft={props.notesDraft}
          onStartNotesEdit={props.onStartNotesEdit}
          onCancelNotesEdit={props.onCancelNotesEdit}
          onChangeNotesDraft={props.onChangeNotesDraft}
          onSaveCompanionNotes={props.onSaveCompanionNotes}
          onClipToNotes={props.onClipToNotes}
          onAskPdfPrompt={props.onAskPdfPrompt}
          onCompanionCitationClick={props.onCompanionCitationClick}
          onOpenLink={props.onOpenLink}
        />
      </Match>

      <Match when={isAudioFile(props.file)}>
        <ProjectAudioView
          projectId={props.projectId}
          file={props.file}
          canWrite={props.canWrite}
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
          companionNotesRelPath={props.companionNotesRelPath}
          companionNotesContent={props.companionNotesContent}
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
          companionNotesRelPath={props.companionNotesRelPath}
          companionNotesContent={props.companionNotesContent}
          notesEditing={props.notesEditing}
          notesDraft={props.notesDraft}
          onStartNotesEdit={props.onStartNotesEdit}
          onCancelNotesEdit={props.onCancelNotesEdit}
          onChangeNotesDraft={props.onChangeNotesDraft}
          onSaveCompanionNotes={props.onSaveCompanionNotes}
          onOpenLink={props.onOpenLink}
        />
      </Match>
    </Switch>
  );
}
