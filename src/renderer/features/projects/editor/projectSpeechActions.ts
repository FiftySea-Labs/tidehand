import type { DocumentMemory, DraftActions } from '../projectDocumentState';
import { createEffect } from 'solid-js';
import type { ProjectFsDeltaEvent, ProjectManifestV1 } from '../../../../shared/projects';
import type { ProjectActiveSelection, ProjectConversationSummary, ProjectRecord } from '../live-types';
import { isSpeechTtsSupported, isSpeakingProjectFile, speakProjectFile } from '../../bots/useSpeechTts';
import type { ProjectFileReadResult } from '../live-types';

export interface ProjectFileStageProps {
  memory?: DocumentMemory;
  registerDraftActions?: (actions: DraftActions | undefined) => void;
  project: ProjectRecord;
  manifest?: ProjectManifestV1;
  selection: ProjectActiveSelection;
  isFullWidth: boolean;
  canWrite: boolean;
  canManage?: boolean;
  dailyJournalEnabled?: boolean;
  obsidianNewFileFolder?: string;
  zenMode?: boolean;
  outlineOpen?: boolean;
  onOutlineOpenChange?: (next: boolean) => void;
  onToggleZenMode?: () => void;
  lastFsDelta?: { seq: number; event: ProjectFsDeltaEvent };
  pdfTargetPage?: number;
  pdfTargetPageSeq?: number;
  lineJump?: { relPath: string; lineStart: number; lineEnd?: number; seq: number };
  onSelectEntry: (sel: ProjectActiveSelection | undefined) => void;
  onOpenConversation: (conv: ProjectConversationSummary) => void;
  onOpenSearchWithQuery?: (query: string) => void;
  onAskAiSelection?: (payload: { relPath: string; selectedText: string; promptPrefix: string }) => void;
  onQuoteFileToChat?: (relPath: string, kind?: 'file' | 'dir') => void;
  onDirtyChange?: (dirty: boolean, companion?: string) => void;
  onFileMutated: () => void;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onAskPdfPrompt?: (params: { prompt: string; sendImmediately?: boolean }) => void;
}

const SPEECH_READABLE_EXTS = new Set(['.md', '.markdown', '.txt', '.rst', '.org', '.adoc']);

export function runProjectFileLineJump(params: {
  lineJump: () => { relPath: string; lineStart: number; lineEnd?: number; seq: number } | undefined;
  selectionLineNumber: () => number | undefined;
  selectionKind: () => 'file' | 'dir';
  selectionRelPath: () => string;
  loadedRelPath: () => string | undefined;
  fileTier: () => string | undefined;
  docMode: () => string;
  onEnterSourceMode: () => void;
  onEnterLivePreview: () => void;
  setScrollLine: (line: number) => void;
  setScrollLineSeq: (fn: (s: number) => number) => void;
}) {
  let lastSeq = 0;
  let lastSelectionLineKey = '';
  createEffect(
    () => ({
      jump: params.lineJump(),
      selLine: params.selectionLineNumber(),
      kind: params.selectionKind(),
      selRel: params.selectionRelPath(),
      loadedRel: params.loadedRelPath(),
      tier: params.fileTier(),
    }),
    ({ jump, selLine, kind, selRel, loadedRel, tier }) => {
      if (kind !== 'file' || !loadedRel || loadedRel !== selRel) return;
      if (jump && jump.relPath === selRel && jump.seq !== lastSeq && jump.lineStart >= 1) {
        lastSeq = jump.seq;
        lastSelectionLineKey = `${selRel}:${jump.lineStart}`;
        params.setScrollLine(jump.lineStart);
        params.setScrollLineSeq((s) => s + 1);
        if (params.docMode() === 'read' && tier === 'editable') {
          params.onEnterSourceMode();
        }
        return;
      }
      if (selLine && selLine > 0) {
        const key = `${selRel}:${selLine}`;
        if (key === lastSelectionLineKey) return;
        lastSelectionLineKey = key;
        params.setScrollLine(selLine);
        if (params.docMode() === 'read' && tier === 'editable') {
          params.onEnterLivePreview();
        }
      }
    },
  );
}

export function canSpeakProjectFile(file: ProjectFileReadResult | undefined): boolean {
  if (!file || !isSpeechTtsSupported()) return false;
  if (file.capability.tier !== 'editable' || file.csvPreview) return false;
  const ext = file.ext.toLowerCase();
  if (!SPEECH_READABLE_EXTS.has(ext) && !file.relPath.endsWith('.notes.md')) return false;
  return Boolean(file.content && file.content.trim().length > 0);
}

export function isProjectFileCurrentlyReading(projectId: string, relPath: string | undefined): boolean {
  return Boolean(relPath && isSpeakingProjectFile(projectId, relPath));
}

export function toggleProjectFileSpeech(params: {
  project: ProjectRecord;
  file: ProjectFileReadResult;
  overrideContent?: string;
}): void {
  const { project, file, overrideContent } = params;
  const content = overrideContent ?? file.content ?? '';
  if (!content.trim()) return;
  speakProjectFile(
    {
      projectId: project.id,
      projectName: project.name,
      relPath: file.relPath,
      title: file.name,
    },
    content,
  );
}
