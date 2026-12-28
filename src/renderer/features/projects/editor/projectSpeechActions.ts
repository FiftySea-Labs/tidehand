import { createEffect } from 'solid-js';
import type { ProjectFsDeltaEvent, ProjectManifestV1 } from '../../../../shared/projects';
import type { ProjectActiveSelection, ProjectConversationSummary, ProjectRecord } from '../live-types';
import { isSpeechTtsSupported, isSpeakingProjectFile, speakProjectFile } from '../../bots/useSpeechTts';
import type { ProjectFileReadResult } from '../live-types';

export interface ProjectFileStageProps {
  project: ProjectRecord;
  manifest?: ProjectManifestV1;
  selection: ProjectActiveSelection;
  isFullWidth: boolean;
  canWrite: boolean;
  canManage?: boolean;
  zenMode?: boolean;
  outlineOpen?: boolean;
  onOutlineOpenChange?: (next: boolean) => void;
  onToggleZenMode?: () => void;
  lastFsDelta?: { seq: number; event: ProjectFsDeltaEvent };
  pdfTargetPage?: number;
  pdfTargetPageSeq?: number;
  lineJump?: { lineStart: number; lineEnd?: number; seq: number };
  onSelectEntry: (sel: ProjectActiveSelection | undefined) => void;
  onOpenConversation: (conv: ProjectConversationSummary) => void;
  onOpenSearchWithQuery?: (query: string) => void;
  onAskAiSelection?: (payload: { relPath: string; selectedText: string; promptPrefix: string }) => void;
  onQuoteFileToChat?: (relPath: string) => void;
  onDirtyChange?: (isDirty: boolean) => void;
  onFileMutated: () => void;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onAskPdfPrompt?: (params: { prompt: string; sendImmediately?: boolean }) => void;
}

const SPEECH_READABLE_EXTS = new Set(['.md', '.markdown', '.txt', '.rst', '.org', '.adoc']);

export function runProjectFileLineJump(params: {
  lineJump: () => { lineStart: number; lineEnd?: number; seq: number } | undefined;
  selectionKind: () => 'file' | 'dir';
  canEdit: () => boolean;
  docMode: () => string;
  setDocMode: (mode: 'source') => void;
  setScrollLine: (line: number) => void;
  setScrollLineSeq: (fn: (s: number) => number) => void;
}) {
  let lastSeq = 0;
  createEffect(
    () => ({ jump: params.lineJump(), kind: params.selectionKind() }),
    ({ jump, kind }) => {
      if (!jump || jump.seq === lastSeq || jump.lineStart < 1 || kind !== 'file') return;
      lastSeq = jump.seq;
      params.setScrollLine(jump.lineStart);
      params.setScrollLineSeq((s) => s + 1);
      if (params.docMode() === 'read' && params.canEdit()) {
        params.setDocMode('source');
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
