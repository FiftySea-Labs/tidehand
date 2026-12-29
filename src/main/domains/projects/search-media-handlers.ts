import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { HostError, type Data, type Handlers, type Models, type Store } from '../../../shared/host';
import type { FrontmatterValue, ProjectFsDeltaEvent, ProjectRecord } from '../../../shared/projects';
import type { Secrets } from '../../models/types';
import {
  classifyProjectFileCapability,
  isPathInExcludedSubdir,
  isPathInImmutableDir,
  normalizeProjectRelPath,
  readProjectImmutableDirsSync,
} from '../../policy/project-scope';
import { optionalText, text } from '../common';
import { cancelProjectAiInlineEdit, runProjectAiInlineEdit } from './ai-inline-edit';
import { transcribeProjectAudio, type TranscribeProjectAudioOptions } from './audio-transcribe';
import { captureProjectFileSnapshot } from './file-history';
import { resolveSafeProjectPath } from './files';
import { parseMarkdownFrontmatter, patchMarkdownFrontmatter, type DisplayFrontmatterMap } from './frontmatter';
import type { ProjectIndexer } from './indexer';
import { writeFileAtomicChecked } from './manifest';
import { analyzeProjectImage, getOrCreateProjectThumb, PROJECT_THUMB_MAX_REMOTE_BYTES } from './media';
import { createProjectWritingAndCalendarHandlers } from './writing-calendar-handlers';
import { analyzeProjectImagesBatch, ocrProjectPdfPages, type PdfPageRendererFn } from './ocr-batch';

export function patchProjectFileFrontmatter(
  project: ProjectRecord,
  params: {
    relPath: string;
    patch: Record<string, FrontmatterValue | undefined>;
    expectedSha256?: string;
    isRemote?: boolean;
    isOwner?: boolean;
    excludedSubdirs?: readonly string[];
    dataRoot?: string;
  },
): {
  relPath: string;
  sha256: string;
  bytes: number;
  mtimeMs: number;
  frontmatter?: DisplayFrontmatterMap;
} {
  if (
    params.excludedSubdirs &&
    params.excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(project.rootPath, params.relPath, params.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(params.relPath) });
  }
  const { realRoot, relPath, absPath } = resolveSafeProjectPath(project.rootPath, params.relPath, {
    mustExist: true,
  });
  if (isPathInExcludedSubdir(realRoot, absPath, params.excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }
  if (!existsSync(absPath) || !statSync(absPath).isFile()) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }
  const ext = extname(relPath).toLowerCase();
  if (ext !== '.md' && ext !== '.markdown') {
    throw new HostError('FILE_NOT_EDITABLE', { relPath, reason: 'Frontmatter editing requires a Markdown file.' });
  }
  if (params.isRemote && (!params.expectedSha256 || !params.expectedSha256.trim())) {
    throw new HostError('INVALID_FIELD', {
      field: 'expectedSha256',
      reason: 'Remote frontmatter updates require expectedSha256.',
    });
  }

  const immutableDirs = readProjectImmutableDirsSync(realRoot);
  const cap = classifyProjectFileCapability({
    rootPath: realRoot,
    relPath,
    sizeBytes: statSync(absPath).size,
    immutableDirs,
    isRemote: params.isRemote,
    canWrite: true,
  });
  if (cap.tier !== 'editable') {
    throw new HostError('FILE_NOT_EDITABLE', { relPath, tier: cap.tier });
  }
  if (!params.isOwner && (cap.aiReadOnly || isPathInImmutableDir(realRoot, absPath, immutableDirs).blocked)) {
    throw new HostError('IMMUTABLE_SOURCE_DIR', {
      relPath,
      reason: 'Files inside protected source directories cannot be modified by non-owner collaborators.',
    });
  }

  const currentContent = readFileSync(absPath, 'utf8');
  const nextContent = patchMarkdownFrontmatter(currentContent, params.patch);
  const written = writeFileAtomicChecked(absPath, nextContent, params.expectedSha256);
  if (params.dataRoot) {
    captureProjectFileSnapshot({
      dataRoot: params.dataRoot,
      project,
      relPath,
      beforeContent: currentContent,
      afterContent: nextContent,
      source: params.isRemote ? 'mobile' : 'desktop',
    });
  }
  const st = statSync(absPath);
  const frontmatter = parseMarkdownFrontmatter(nextContent);
  return {
    relPath,
    sha256: written.sha256,
    bytes: written.bytes,
    mtimeMs: st.mtimeMs,
    ...(frontmatter ? { frontmatter } : {}),
  };
}

export interface ProjectCallerAccess {
  isRemote: boolean;
  principalId: string;
  isOwner: boolean;
  canWrite: boolean;
  excludedSubdirs: string[];
}

export interface ProjectSearchMediaHandlerDeps {
  store: Store;
  dataRoot?: string;
  getProject: (projectId: string) => ProjectRecord;
  resolveCallerAccess: (input: Data, projectId: string) => ProjectCallerAccess;
  indexer: ProjectIndexer;
  markInternalWrite: (projectId: string, relPath: string) => void;
  getModels?: () => Models | undefined;
  getSecrets?: () => Secrets | undefined;
  localAudioRunner?: TranscribeProjectAudioOptions['localRunner'];
  cloudAudioTranscriber?: TranscribeProjectAudioOptions['cloudTranscriber'];
  pdfPageRenderer?: PdfPageRendererFn;
  onProjectFsChanged?: (event: ProjectFsDeltaEvent) => void;
  nowFn: () => number;
  notify: () => void;
}

const VALID_AUDIO_LANGS = new Set<'auto' | 'zh' | 'en'>(['auto', 'zh', 'en']);
const OCR_HANDLER_TIMEOUT_MS = 115_000;

export function createProjectSearchAndMediaHandlers(deps: ProjectSearchMediaHandlerDeps): Handlers {
  return {
    'projects.files.patchFrontmatter': async (input) => {
      const project = deps.getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const access = deps.resolveCallerAccess(input, project.id);
      if (!input.patch || typeof input.patch !== 'object' || Array.isArray(input.patch)) {
        throw new HostError('INVALID_FIELD', { field: 'patch' });
      }
      const expectedSha256 =
        input.expectedSha256 === '' ? '' : optionalText(input.expectedSha256, 'expectedSha256', 128);
      deps.markInternalWrite(project.id, relPath);
      const res = patchProjectFileFrontmatter(project, {
        relPath,
        patch: input.patch as Record<string, FrontmatterValue | undefined>,
        expectedSha256,
        isRemote: access.isRemote,
        isOwner: access.isOwner,
        excludedSubdirs: access.excludedSubdirs,
        dataRoot: deps.dataRoot,
      });
      await deps.indexer.indexFileNow(project, res.relPath);
      deps.notify();
      return res;
    },

    'projects.files.thumb': async (input) => {
      const project = deps.getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const access = deps.resolveCallerAccess(input, project.id);
      const thumb = await getOrCreateProjectThumb(project, relPath, {
        dataRoot: deps.dataRoot,
        excludedSubdirs: access.excludedSubdirs,
        maxBytes: PROJECT_THUMB_MAX_REMOTE_BYTES,
      });
      return {
        relPath: thumb.relPath,
        mimeType: thumb.mimeType,
        sha256: thumb.sha256,
        bytes: thumb.bytes.byteLength,
        dataUrl: thumb.dataUrl,
      };
    },

    'projects.files.analyzeImage': async (input) => {
      const project = deps.getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const access = deps.resolveCallerAccess(input, project.id);
      const models = deps.getModels?.();
      if (!models) {
        throw new HostError('VISION_MODEL_UNAVAILABLE', {
          reason: 'Configure an AI model provider with vision support in Model settings first.',
        });
      }
      const outputLocale = optionalText(input.language, 'language', 16);
      const mode = input.mode === 'replace' ? 'replace' : 'merge';
      const result = await analyzeProjectImage({
        store: deps.store,
        models,
        project,
        relPath,
        dataRoot: deps.dataRoot,
        excludedSubdirs: access.excludedSubdirs,
        outputLocale,
        mode,
        signal: AbortSignal.timeout(OCR_HANDLER_TIMEOUT_MS),
        now: deps.nowFn,
      });
      deps.markInternalWrite(project.id, result.companionNotesRelPath);
      await deps.indexer.indexFileNow(project, result.companionNotesRelPath);
      deps.notify();
      return result;
    },

    'projects.files.ocrPdfPages': async (input) => {
      const project = deps.getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const access = deps.resolveCallerAccess(input, project.id);
      if (!access.canWrite) {
        throw new HostError('FORBIDDEN', { reason: 'Project write permission is required for PDF OCR.' });
      }
      const pages = Array.isArray(input.pages) ? input.pages.map((p) => Number(p)) : [];
      const syncCompanionNotes = input.syncCompanionNotes !== false;
      const outputLocale = optionalText(input.language, 'language', 16);
      const result = await ocrProjectPdfPages({
        store: deps.store,
        models: deps.getModels?.(),
        project,
        relPath,
        pages,
        dataRoot: deps.dataRoot,
        excludedSubdirs: access.excludedSubdirs,
        syncCompanionNotes,
        outputLocale,
        signal: AbortSignal.timeout(OCR_HANDLER_TIMEOUT_MS),
        pdfPageRenderer: deps.pdfPageRenderer,
        now: deps.nowFn,
      });
      if (result.companionNotesRelPath) {
        deps.markInternalWrite(project.id, result.companionNotesRelPath);
        await deps.indexer.indexFileNow(project, result.companionNotesRelPath);
      }
      await deps.indexer.indexFileNow(project, result.relPath, { force: true });
      deps.notify();
      return result;
    },

    'projects.files.analyzeImagesBatch': async (input) => {
      const project = deps.getProject(text(input.projectId, 'projectId', 200));
      const access = deps.resolveCallerAccess(input, project.id);
      if (!access.canWrite) {
        throw new HostError('FORBIDDEN', { reason: 'Project write permission is required for batch image OCR.' });
      }
      const relPaths = Array.isArray(input.relPaths)
        ? input.relPaths.filter((p): p is string => typeof p === 'string')
        : [];
      const outputMode = input.outputMode === 'merged_note' ? 'merged_note' : 'per_image';
      const mergedNoteRelPath = optionalText(input.mergedNoteRelPath, 'mergedNoteRelPath', 600);
      const mergeStrategy = input.mergeStrategy === 'append_block' ? 'append_block' : 'replace_block';
      const startIndex =
        typeof input.startIndex === 'number' && Number.isInteger(input.startIndex) && input.startIndex >= 1
          ? input.startIndex
          : undefined;
      const title = optionalText(input.title, 'title', 160);
      const outputLocale = optionalText(input.language, 'language', 16);
      const result = await analyzeProjectImagesBatch({
        store: deps.store,
        models: deps.getModels?.(),
        project,
        relPaths,
        outputMode,
        mergedNoteRelPath,
        mergeStrategy,
        startIndex,
        title,
        dataRoot: deps.dataRoot,
        excludedSubdirs: access.excludedSubdirs,
        outputLocale,
        isRemote: access.isRemote,
        signal: AbortSignal.timeout(OCR_HANDLER_TIMEOUT_MS),
        now: deps.nowFn,
      });
      if (result.createdNoteRelPath) {
        deps.markInternalWrite(project.id, result.createdNoteRelPath);
        await deps.indexer.indexFileNow(project, result.createdNoteRelPath);
      }
      for (const item of result.results) {
        if (item.ok && item.companionNotesRelPath) {
          deps.markInternalWrite(project.id, item.companionNotesRelPath);
          await deps.indexer.indexFileNow(project, item.companionNotesRelPath);
        }
      }
      deps.notify();
      return result;
    },

    'projects.files.transcribeAudio': async (input) => {
      const project = deps.getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const canonicalRelPath = normalizeProjectRelPath(relPath);
      const access = deps.resolveCallerAccess(input, project.id);
      const mode = input.mode === 'local' || input.mode === 'cloud' ? input.mode : 'auto';
      const rawLang = typeof input.language === 'string' ? input.language.trim() : '';
      const audioLang: 'auto' | 'zh' | 'en' = VALID_AUDIO_LANGS.has(rawLang as 'auto' | 'zh' | 'en')
        ? (rawLang as 'auto' | 'zh' | 'en')
        : 'auto';
      const result = await transcribeProjectAudio({
        store: deps.store,
        secrets: deps.getSecrets?.(),
        dataRoot: deps.dataRoot,
        project,
        relPath,
        mode,
        language: audioLang,
        excludedSubdirs: access.excludedSubdirs,
        now: deps.nowFn,
        localRunner: deps.localAudioRunner,
        cloudTranscriber: deps.cloudAudioTranscriber,
        onProgress: (progress) => {
          deps.onProjectFsChanged?.({
            projectId: project.id,
            relPaths: [],
            fullRefresh: false,
            manifestChanged: false,
            automationsChanged: false,
            memoryChanged: false,
            transcribeProgress: {
              relPath: canonicalRelPath,
              completedSegments: progress.completedSegments,
              totalSegments: progress.totalSegments,
              percent: progress.percent,
            },
          });
        },
      });
      deps.markInternalWrite(project.id, result.companionNotesRelPath);
      await deps.indexer.indexFileNow(project, result.companionNotesRelPath);
      deps.notify();
      return result;
    },

    'projects.files.aiInlineEdit': async (input) => {
      const project = deps.getProject(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const access = deps.resolveCallerAccess(input, project.id);
      if (!access.canWrite) {
        throw new HostError('FORBIDDEN', { reason: 'Project write permission is required for inline AI edits.' });
      }
      const models = deps.getModels?.();
      if (!models) {
        throw new HostError('MODEL_UNAVAILABLE', {
          reason: 'Configure an AI model provider in Model settings first.',
        });
      }
      const selectionText = typeof input.selectionText === 'string' ? input.selectionText : '';
      const instruction = text(input.instruction, 'instruction', 1000);
      const prefixContext = typeof input.prefixContext === 'string' ? input.prefixContext : undefined;
      const suffixContext = typeof input.suffixContext === 'string' ? input.suffixContext : undefined;
      const requestId = optionalText(input.requestId, 'requestId', 120);
      const language = optionalText(input.language, 'language', 16);
      const insertMode = input.insertMode === true;
      return runProjectAiInlineEdit({
        store: deps.store,
        models,
        project,
        relPath,
        selectionText,
        instruction,
        prefixContext,
        suffixContext,
        requestId,
        language,
        insertMode,
        principalId: access.principalId,
        isOwner: access.isOwner,
        excludedSubdirs: access.excludedSubdirs,
        now: deps.nowFn,
      });
    },

    'projects.files.aiInlineEditCancel': (input) => {
      const project = deps.getProject(text(input.projectId, 'projectId', 200));
      const access = deps.resolveCallerAccess(input, project.id);
      if (!access.canWrite) {
        throw new HostError('FORBIDDEN', { reason: 'Project write permission is required.' });
      }
      const requestId = text(input.requestId, 'requestId', 120);
      return cancelProjectAiInlineEdit({
        requestId,
        projectId: project.id,
        principalId: access.principalId,
        isOwner: access.isOwner,
      });
    },
    ...createProjectWritingAndCalendarHandlers({
      store: deps.store,
      dataRoot: deps.dataRoot,
      getProject: deps.getProject,
      resolveCallerAccess: deps.resolveCallerAccess,
      indexer: deps.indexer,
      markInternalWrite: deps.markInternalWrite,
      nowFn: deps.nowFn,
      notify: deps.notify,
    }),
  };
}
