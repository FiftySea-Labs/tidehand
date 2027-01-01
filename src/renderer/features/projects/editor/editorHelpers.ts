import { extractDocumentOutline, findOutlineHeadingByAnchor } from '@tidehand/composer-kit';
import { createEffect, createSignal, onCleanup } from 'solid-js';
import type {
  ProjectDocumentTemplate,
  ProjectFrontmatterValue,
  ProjectPropertiesSummary,
} from '../../../../shared/projects';
import { invoke } from '../../../app/host';
import type { ProjectFileReadResult } from '../live-types';
import {
  extractOutlineHeadings,
  isAudioFile,
  parseCsvContent,
  preprocessProjectReadingMarkdown,
  serializeCsv,
  VIDEO_EXTS,
  type DocStageMode,
  type OutlineHeading,
} from '../project-file-utils';
import type { WikiLinkHoverPreviewState } from '../ProjectHoverPreviewCard';
import { loadProjectDraft, saveProjectDraft } from './projectDraftStore';
import { runProjectFileExportAction } from './projectExportActions';
import {
  createProjectConflictCopyFile,
  patchProjectFrontmatterOrDraft,
  registerLocalProjectVideoStream,
  writeProjectSimpleTextFile,
} from './projectReadingActions';

export async function runProjectExportWithToast(params: {
  kind: 'rich' | 'html' | 'pdf';
  projectId: string;
  file?: ProjectFileReadResult;
  docMode: DocStageMode;
  editDraft: string;
  isMarkdown: boolean;
  isHtml: boolean;
  isRemote: boolean;
  onCopied: () => void;
  onExported: () => void;
  onError: (msg: string) => void;
}): Promise<void> {
  if (!params.file) return;
  try {
    const content =
      params.docMode === 'read' && params.isHtml
        ? undefined
        : params.docMode === 'read'
          ? (params.file.content ?? '')
          : params.editDraft;
    const outcome = await runProjectFileExportAction({
      kind: params.kind,
      projectId: params.projectId,
      relPath: params.file.relPath,
      fileName: params.file.name,
      content,
      isMarkdown: params.isMarkdown,
      isHtml: params.isHtml,
      isRemote: params.isRemote,
    });
    if (outcome === 'copied') params.onCopied();
    else if (outcome === 'exported') params.onExported();
  } catch (err) {
    params.onError(err instanceof Error ? err.message : String(err));
  }
}

export async function runProjectSaveConflictCopy(params: {
  projectId: string;
  file?: ProjectFileReadResult;
  localContent?: string;
  onSuccess: (relPath: string) => void;
  onError: (msg: string) => void;
}): Promise<void> {
  if (!params.file || params.localContent === undefined) return;
  try {
    const relPath = await createProjectConflictCopyFile({
      projectId: params.projectId,
      relPath: params.file.relPath,
      fileName: params.file.name,
      ext: params.file.ext,
      localContent: params.localContent,
    });
    params.onSuccess(relPath);
  } catch (err) {
    params.onError(err instanceof Error ? err.message : String(err));
  }
}

export async function runProjectSaveCsvEdit(params: {
  projectId: string;
  file?: ProjectFileReadResult;
  headers: readonly string[];
  rows: readonly (readonly string[])[];
  expectedSha256?: string;
  setSaving: (v: boolean) => void;
  onSuccess: () => void;
  onError: (isConflict: boolean, msg: string) => void;
}): Promise<boolean> {
  const f = params.file;
  if (!f || f.csvPreview?.truncated) return false;
  params.setSaving(true);
  try {
    await writeProjectSimpleTextFile({
      projectId: params.projectId,
      relPath: f.relPath,
      content: serializeCsv(
        [...params.headers],
        params.rows.map((r) => [...r]),
      ),
      expectedSha256: params.expectedSha256 ?? f.sha256,
    });
    params.onSuccess();
    return true;
  } catch (err) {
    params.onError((err as { code?: string })?.code === 'FILE_CONFLICT', String(err));
    return false;
  } finally {
    params.setSaving(false);
  }
}

export function switchProjectCsvStageMode(params: {
  raw: boolean;
  file?: ProjectFileReadResult;
  csvDirty: boolean;
  textDirty: boolean;
  csvHeaders: string[];
  csvRows: string[][];
  editDraft: string;
  setRawCsvMode: (v: boolean) => void;
  setDocMode: (m: DocStageMode) => void;
  setCsvDirty: (v: boolean) => void;
  setCsvHeaders: (h: string[]) => void;
  setCsvRows: (r: string[][]) => void;
  handleDraftChange: (text: string) => void;
  startSourceEdit: () => void;
  exitEditToRead: (opts?: { clearDraft?: boolean }) => void;
  saveTruncatedTextFirst: () => Promise<boolean>;
  onDirtyChange?: (dirty: boolean) => void;
}): void {
  const f = params.file;
  if (params.raw) {
    if (params.csvDirty && !f?.csvPreview?.truncated) {
      const synced = serializeCsv(params.csvHeaders, params.csvRows);
      params.setRawCsvMode(true);
      params.setDocMode('source');
      params.setCsvDirty(false);
      params.handleDraftChange(synced);
      params.onDirtyChange?.(synced !== (f?.content ?? ''));
      return;
    }
    params.setRawCsvMode(true);
    params.startSourceEdit();
    return;
  }
  if (params.textDirty) {
    if (f?.csvPreview?.truncated) {
      void params.saveTruncatedTextFirst().then((ok) => {
        if (ok) params.setRawCsvMode(false);
      });
      return;
    }
    const parsed = parseCsvContent(params.editDraft);
    params.setCsvHeaders(parsed.headers);
    params.setCsvRows(parsed.rows);
    params.setCsvDirty(true);
    params.exitEditToRead({ clearDraft: true });
    params.setRawCsvMode(false);
    params.onDirtyChange?.(true);
    return;
  }
  params.setRawCsvMode(false);
  params.exitEditToRead({ clearDraft: true });
}

export async function runProjectSaveTextEdit(params: {
  file?: ProjectFileReadResult;
  saving: boolean;
  canEdit: boolean;
  hasBlockingConflict: boolean;
  overrideSha256?: string;
  exitToRead?: boolean;
  silent?: boolean;
  projectId: string;
  draftScope: () => string;
  currentProjectId: () => string;
  currentFileRelPath: () => string | undefined;
  editDraft: () => string;
  keptDraftBaseSha256?: string;
  isMarkdown: boolean;
  setSaving: (v: boolean) => void;
  setConflictState: (s: { diskContent: string; diskSha256: string; localContent: string } | undefined) => void;
  setExternalConflict: (s: undefined) => void;
  setKeptDraftBaseSha256: (sha: string | undefined) => void;
  setEditDraft: (val: string) => void;
  setDirty: (v: boolean) => void;
  setDocMode: (m: DocStageMode) => void;
  clearLocalDraft: (relPath: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onRefreshAll: () => void;
  onConflictError: (errorCode?: string) => void;
  onSavedToast: () => void;
}): Promise<boolean> {
  const f = params.file;
  if (!f || params.saving || !params.canEdit || params.hasBlockingConflict) return false;
  const targetProjectId = params.projectId;
  const targetIdentity = params.draftScope();
  const targetRelPath = f.relPath;
  const submittedDraft = params.editDraft();
  params.setSaving(true);
  try {
    const result = await saveProjectTextFileWithConflict({
      projectId: targetProjectId,
      relPath: targetRelPath,
      content: submittedDraft,
      expectedSha256: params.overrideSha256 ?? params.keptDraftBaseSha256 ?? f.sha256,
      autoTouchFrontmatter: params.isMarkdown,
    });
    if (
      targetIdentity !== params.draftScope() ||
      params.currentProjectId() !== targetProjectId ||
      params.currentFileRelPath() !== targetRelPath
    ) {
      return false;
    }
    if (!result.ok) {
      if (result.conflict) {
        params.setConflictState({ ...result.conflict, localContent: params.editDraft() });
      } else {
        params.onConflictError(result.error);
      }
      return false;
    }
    if (result.sha256) params.setKeptDraftBaseSha256(result.sha256);
    params.setExternalConflict(undefined);
    params.setConflictState(undefined);
    const userTypedDuringSave = params.editDraft() !== submittedDraft;
    if (!userTypedDuringSave) {
      if (typeof result.content === 'string') params.setEditDraft(result.content);
      params.setDirty(false);
      params.onDirtyChange?.(false);
      params.clearLocalDraft(targetRelPath);
      if (params.exitToRead) {
        params.setDocMode('read');
        params.setKeptDraftBaseSha256(undefined);
      }
    } else {
      void saveProjectDraft({
        hostId: params.draftScope(),
        projectId: targetProjectId,
        relPath: targetRelPath,
        draft: params.editDraft(),
        baseSha256: result.sha256 ?? params.keptDraftBaseSha256 ?? f.sha256 ?? '',
      });
    }
    params.onRefreshAll();
    if (!params.silent) params.onSavedToast();
    return !userTypedDuringSave;
  } finally {
    params.setSaving(false);
  }
}

export async function runProjectFrontmatterPatch(params: {
  projectId: string;
  file?: ProjectFileReadResult;
  docMode: DocStageMode;
  dirty: boolean;
  isMarkdown: boolean;
  editDraft: string;
  keptDraftBaseSha256?: string;
  patch: Record<string, ProjectFrontmatterValue | null>;
  onDraftUpdated: (content: string) => void;
  onSaved: (content: string, sha256: string) => void;
  onError: (isConflict: boolean, msg: string) => void;
}): Promise<void> {
  if (!params.file) return;
  try {
    const outcome = await patchProjectFrontmatterOrDraft({
      projectId: params.projectId,
      file: params.file,
      docMode: params.docMode,
      dirty: params.dirty,
      isMarkdown: params.isMarkdown,
      editDraft: params.editDraft,
      keptDraftBaseSha256: params.keptDraftBaseSha256,
      patch: params.patch,
    });
    if (outcome.kind === 'draft') {
      params.onDraftUpdated(outcome.content);
      return;
    }
    params.onSaved(outcome.content, outcome.sha256);
  } catch (err) {
    params.onError((err as { code?: string })?.code === 'FILE_CONFLICT', String(err));
  }
}

export function buildProjectReloadDiskReset(params: {
  diskContent: string;
  diskSha?: string;
  clearLocalDraft: () => void;
  setEditDraft: (v: string) => void;
  setDirty: (v: boolean) => void;
  setConflictState: (v: undefined) => void;
  setExternalConflict: (v: undefined) => void;
  setKeptDraftBaseSha256: (v: string | undefined) => void;
  refreshFile: () => void;
}): void {
  params.clearLocalDraft();
  params.setEditDraft(params.diskContent);
  params.setDirty(false);
  params.setConflictState(undefined);
  params.setExternalConflict(undefined);
  params.setKeptDraftBaseSha256(params.diskSha || undefined);
  params.refreshFile();
}

export function useProjectStageAutosaveAndPreviewEffects(params: {
  docMode: () => DocStageMode;
  editDraft: () => string;
  fileRelPath: () => string;
  fileContent: () => string | undefined;
  isHtml: () => boolean;
  setSplitHtmlDraft: (d: string) => void;
  setSplitPreviewText: (t: string) => void;
  autoSaveEnabled: () => boolean;
  dirty: () => boolean;
  editorComposing: () => boolean;
  hasConflict: () => boolean;
  saving: () => boolean;
  canEdit: () => boolean;
  onAutoSave: () => void;
  pendingAnchor: () => string | undefined;
  selectionRelPath: () => string;
  clearPendingAnchor: () => void;
  onJumpHeading: (h: OutlineHeading) => void;
}) {
  createEffect(
    () => ({ mode: params.docMode(), draft: params.editDraft(), relPath: params.fileRelPath(), html: params.isHtml() }),
    ({ mode, draft, relPath, html }) => {
      if (mode !== 'split') return;
      const timer = window.setTimeout(
        () => {
          if (html) params.setSplitHtmlDraft(draft);
          else params.setSplitPreviewText(preprocessProjectReadingMarkdown(draft, relPath));
        },
        html ? 250 : 120,
      );
      return () => window.clearTimeout(timer);
    },
  );
  createEffect(
    () => ({
      enabled: params.autoSaveEnabled(),
      isDirty: params.dirty(),
      mode: params.docMode(),
      composing: params.editorComposing(),
      hasConflict: params.hasConflict(),
      isSaving: params.saving(),
      draft: params.editDraft(),
      canEdit: params.canEdit(),
    }),
    (s) => {
      if (!s.enabled || !s.isDirty || s.mode === 'read' || s.composing || s.hasConflict || s.isSaving || !s.canEdit)
        return;
      const timer = window.setTimeout(() => params.onAutoSave(), 1500);
      return () => window.clearTimeout(timer);
    },
  );
  createEffect(
    () => ({
      anchor: params.pendingAnchor(),
      targetRel: params.selectionRelPath(),
      loadedRel: params.fileRelPath(),
      content: params.fileContent(),
    }),
    ({ anchor, targetRel, loadedRel, content }) => {
      if (!anchor || !loadedRel || loadedRel !== targetRel || !content) return;
      const hit = findOutlineHeadingByAnchor(extractOutlineHeadings(content), anchor);
      params.clearPendingAnchor();
      if (hit) requestAnimationFrame(() => params.onJumpHeading(hit));
    },
  );
}

export function useProjectWikiHoverPreview(projectId: () => string) {
  const [preview, setPreview] = createSignal<WikiLinkHoverPreviewState>();
  let openTimer: ReturnType<typeof setTimeout> | undefined;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let reqSeq = 0;

  function cancelTimers() {
    if (openTimer) clearTimeout(openTimer);
    if (hideTimer) clearTimeout(hideTimer);
    openTimer = undefined;
    hideTimer = undefined;
  }

  function dismiss() {
    reqSeq += 1;
    cancelTimers();
    setPreview(undefined);
  }

  function keepOpen() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = undefined;
    }
  }

  function scheduleHide() {
    reqSeq += 1;
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      setPreview(undefined);
    }, 220);
  }

  function onEscape(event: KeyboardEvent) {
    if (event.key === 'Escape') dismiss();
  }
  window.addEventListener('keydown', onEscape);
  onCleanup(() => {
    window.removeEventListener('keydown', onEscape);
    reqSeq += 1;
    cancelTimers();
  });

  function handleMouseOver(e: MouseEvent) {
    const el = (e.target as HTMLElement | null)?.closest('.cm-lp-wikilink, a[data-wiki-target]') as HTMLElement | null;
    if (!el) return;
    const rawTarget = (el.dataset.wikiTarget || el.textContent || '').trim();
    if (!rawTarget) return;
    cancelTimers();
    const x = e.clientX;
    const y = e.clientY;
    const seq = ++reqSeq;
    const activePid = projectId();
    openTimer = setTimeout(() => {
      void resolveProjectEmbedNote(activePid, rawTarget.split('#')[0] ?? rawTarget).then((res) => {
        if (!res || seq !== reqSeq || projectId() !== activePid) return;
        setPreview({ target: rawTarget, title: res.title, relPath: res.relPath, excerpt: res.excerpt, x, y });
      });
    }, 360);
  }

  function handleMouseOut(e: MouseEvent) {
    const el = (e.target as HTMLElement | null)?.closest('.cm-lp-wikilink, a[data-wiki-target]');
    if (!el) return;
    if (openTimer) {
      clearTimeout(openTimer);
      openTimer = undefined;
    }
    scheduleHide();
  }

  return { preview, dismiss, keepOpen, handleMouseOver, handleMouseOut };
}

export async function saveProjectTextFileWithConflict(params: {
  projectId: string;
  relPath: string;
  content: string;
  expectedSha256?: string;
  autoTouchFrontmatter: boolean;
}): Promise<
  | { ok: true; content?: string; sha256?: string }
  | { ok: false; conflict?: { diskContent: string; diskSha256: string }; error?: string }
> {
  try {
    const saved = await invoke<{ content?: string; sha256?: string }>('projects.files.write', {
      projectId: params.projectId,
      relPath: params.relPath,
      content: params.content,
      expectedSha256: params.expectedSha256,
      autoTouchFrontmatter: params.autoTouchFrontmatter,
    });
    return { ok: true, content: saved?.content, sha256: saved?.sha256 };
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === 'FILE_CONFLICT') {
      try {
        const latest = await invoke<{ content?: string; sha256?: string }>('projects.files.read', {
          projectId: params.projectId,
          relPath: params.relPath,
        });
        return { ok: false, conflict: { diskContent: latest.content ?? '', diskSha256: latest.sha256 ?? '' } };
      } catch {
        return { ok: false, error: 'FILE_CONFLICT' };
      }
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function resolveProjectEmbedNote(
  projectId: string,
  target: string,
  heading?: string,
): Promise<{ relPath: string; title: string; excerpt: string } | null> {
  try {
    const search = await invoke<{ files: Array<{ relPath: string; title: string }> }>('projects.search', {
      projectId,
      query: target,
      limit: 5,
    });
    const hit =
      search.files.find((f) => f.relPath.toLowerCase() === `${target.toLowerCase()}.md`) ??
      search.files.find((f) => f.relPath.toLowerCase() === target.toLowerCase()) ??
      search.files[0];
    if (!hit) return null;
    const read = await invoke<{ content?: string }>('projects.files.read', {
      projectId,
      relPath: hit.relPath,
    });
    const raw = (read.content ?? '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
    let excerpt = raw;
    if (heading) {
      const lines = raw.split(/\r?\n/);
      const idx = lines.findIndex(
        (ln) =>
          ln
            .replace(/^#+\s*/, '')
            .trim()
            .toLowerCase() === heading.toLowerCase(),
      );
      if (idx >= 0) excerpt = lines.slice(idx, idx + 12).join('\n');
    }
    return { relPath: hit.relPath, title: hit.title, excerpt: excerpt.slice(0, 600) };
  } catch {
    return null;
  }
}

export function renderInlineTemplateBody(tpl: ProjectDocumentTemplate, now = new Date(), title = ''): string {
  const yyyy = String(now.getFullYear());
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const dateStr = `${yyyy}-${mm}-${dd}`;
  if (/\{\{\s*seq\s*\}\}/.test(tpl.fileNameTemplate)) return '';
  const body = tpl.bodyTemplate
    .replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/, '')
    .replaceAll('{{date}}', dateStr)
    .replaceAll('{{YYYY-MM-DD}}', dateStr)
    .replaceAll('{{YYYY}}', yyyy)
    .replaceAll('{{MM}}', mm)
    .replaceAll('{{DD}}', dd)
    .replaceAll('{{title}}', () => title);
  return /\{\{[^}]+\}\}/.test(body) ? '' : body;
}

export async function queryProjectCompletionFiles(projectId: string, query: string) {
  try {
    const res = await invoke<{ files: Array<{ relPath: string; title: string; name: string }> }>('projects.search', {
      projectId,
      query,
      limit: 16,
    });
    return res.files ?? [];
  } catch {
    return [];
  }
}

export async function queryProjectCompletionTags(projectId: string) {
  try {
    const res = await invoke<ProjectPropertiesSummary>('projects.files.propertiesSummary', { projectId });
    return res.tags ?? [];
  } catch {
    return [];
  }
}

export async function queryProjectCompletionHeadings(
  projectId: string,
  fileTarget: string,
  fallbackCurrentDoc: () => string,
) {
  try {
    let content = '';
    if (!fileTarget) {
      content = fallbackCurrentDoc();
    } else {
      const res = await invoke<{ content?: string }>('projects.files.read', {
        projectId,
        relPath: fileTarget.endsWith('.md') || fileTarget.endsWith('.markdown') ? fileTarget : `${fileTarget}.md`,
      });
      content = res.content ?? '';
    }
    return extractDocumentOutline(content).map((h) => ({ text: h.text, slug: h.slug }));
  } catch {
    return [];
  }
}

export async function uploadProjectEditorAssetsToMarkdown(params: {
  projectId: string;
  currentRelPath: string;
  files: readonly File[];
  onError: (msg: string) => void;
}): Promise<string[]> {
  const supported = params.files.filter((f) => f.type.startsWith('image/') || f.name.toLowerCase().endsWith('.pdf'));
  const snippets: string[] = [];
  for (const file of supported) {
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => reject(new Error('Failed to read asset file'));
        reader.readAsDataURL(file);
      });
      const res = await invoke<{ relPath: string; markdownRelPath: string }>('projects.files.saveAsset', {
        projectId: params.projectId,
        currentRelPath: params.currentRelPath,
        fileName: file.name || `paste-${Date.now()}.png`,
        dataBase64: dataUrl,
      });
      const alt = file.name ? file.name.replace(/\.[^.]+$/, '') : 'image';
      snippets.push(
        file.name.toLowerCase().endsWith('.pdf')
          ? `[${file.name}](${res.markdownRelPath})`
          : `![${alt}](${res.markdownRelPath})`,
      );
    } catch (err) {
      params.onError(err instanceof Error ? err.message : String(err));
    }
  }
  return snippets;
}

export function hydrateStoredDraftOnEditStart(params: {
  file: ProjectFileReadResult;
  initial: string;
  hostScope: () => string;
  projectId: () => string;
  currentFile: () => ProjectFileReadResult | undefined;
  dirty: () => boolean;
  editDraft: () => string;
  onConflict: (stored: { draft: string; baseSha256: string }, openRel: string, openSha: string) => void;
  onRestored: (draft: string) => void;
}) {
  const openRel = params.file.relPath;
  const openSha = params.file.sha256 ?? '';
  const openedHost = params.hostScope();
  const openedProject = params.projectId();
  void loadProjectDraft(openedHost, openedProject, openRel).then((stored) => {
    if (
      openedHost !== params.hostScope() ||
      openedProject !== params.projectId() ||
      params.file.sha256 !== params.currentFile()?.sha256
    )
      return;
    if (!stored || params.dirty() || params.currentFile()?.relPath !== openRel || params.editDraft() !== params.initial)
      return;
    if (stored.draft === params.initial) return;
    if (stored.pendingDecision || stored.baseSha256 !== openSha) {
      params.onConflict(stored, openRel, openSha);
    } else {
      params.onRestored(stored.draft);
    }
  });
}

export function useProjectLocalVideoStreamEffect(params: {
  projectId: () => string;
  file: () => ProjectFileReadResult | undefined;
  isRemote: () => boolean;
  setVideoStreamUrl: (url: string | undefined) => void;
}) {
  createEffect(
    () => ({ f: params.file(), isRemote: params.isRemote() }),
    ({ f, isRemote }) => {
      if (!f || isRemote || isAudioFile(f) || !VIDEO_EXTS.has(f.ext.toLowerCase())) {
        params.setVideoStreamUrl(undefined);
        return;
      }
      let cancelled = false;
      void registerLocalProjectVideoStream({ projectId: params.projectId(), relPath: f.relPath }).then((url) => {
        if (!cancelled) params.setVideoStreamUrl(url);
      });
      return () => {
        cancelled = true;
      };
    },
  );
}
