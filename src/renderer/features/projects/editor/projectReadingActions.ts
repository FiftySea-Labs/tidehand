import { createTwoFilesPatch } from 'diff';
import {
  findOutlineHeadingByAnchor,
  resolveProjectFileLinkCandidate,
  resolveProjectRelativeHref,
  splitLinkTargetAndAnchor,
  toggleMarkdownTaskCheckboxAt,
} from '@tidehand/composer-kit';
import type { ProjectFrontmatterValue } from '../../../../shared/projects';
import { invoke } from '../../../app/host';
import type { ProjectActiveSelection, ProjectFileReadResult } from '../live-types';
import type { DocStageMode, OutlineHeading } from '../project-file-utils';
import { applyFrontmatterPatchToDraft } from './frontmatterDraft';

/**
 * Scrolls to a heading in Read mode (via `[data-heading-slug]`) or Editor mode (via line jump).
 */
export function jumpToProjectHeading(params: {
  heading: OutlineHeading;
  docMode: DocStageMode;
  readingContainer?: HTMLDivElement;
  onJumpEditorLine: (line: number) => void;
}): void {
  if (params.docMode === 'read' && params.readingContainer) {
    const match =
      params.readingContainer.querySelector<HTMLElement>(`[data-heading-slug="${CSS.escape(params.heading.slug)}"]`) ??
      Array.from(params.readingContainer.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')).find(
        (el) => (el.textContent ?? '').trim().toLowerCase() === params.heading.text.toLowerCase(),
      );
    if (match) {
      match.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
  }
  params.onJumpEditorLine(params.heading.line);
}

/**
 * Resolves and opens a wiki-link, relative Markdown link, `#heading` anchor, or `[p.N]` PDF page link.
 */
export async function resolveAndOpenProjectLink(params: {
  rawTarget: string;
  projectId: string;
  currentFile?: ProjectFileReadResult;
  outlineHeadings: readonly OutlineHeading[];
  onJumpPdfPage: (page: number) => void;
  onJumpHeading: (heading: OutlineHeading) => void;
  onSetPendingAnchor: (anchor: string) => void;
  onNavigate: (sel: ProjectActiveSelection) => void;
  onNotFound: (target: string) => void;
  canCreateOnMiss?: boolean;
  defaultCreateDir?: string;
  onCreatedFile?: () => void;
}): Promise<void> {
  const clean = params.rawTarget.trim();
  if (!clean) return;
  if (/^https?:\/\//i.test(clean)) {
    window.open(clean, '_blank', 'noopener');
    return;
  }
  const pageMatch = clean.match(/^p\.?(\d+)$/i);
  if (pageMatch?.[1] && params.currentFile?.ext.toLowerCase() === '.pdf') {
    params.onJumpPdfPage(Number(pageMatch[1]));
    return;
  }
  const { path: targetPath, anchor } = splitLinkTargetAndAnchor(clean);
  if (!targetPath && anchor) {
    const hit = findOutlineHeadingByAnchor(params.outlineHeadings, anchor);
    if (hit) params.onJumpHeading(hit);
    else params.onNotFound(`#${anchor}`);
    return;
  }
  if (!targetPath) return;
  if (params.currentFile && /^\.\.?\//.test(targetPath)) {
    // Explicit relative destinations must never fall back to an identically named project file or a new note.
    const query = resolveProjectRelativeHref(params.currentFile.relPath, targetPath);
    if (query) {
      try {
        const match = await invoke<{ found: boolean; source?: string; relPath?: string; entryKind?: string }>(
          'projects.files.resolve',
          { projectId: params.projectId, query },
        );
        if (match.found && match.source === 'project_exact' && match.relPath === query) {
          if (anchor) params.onSetPendingAnchor(anchor);
          params.onNavigate({ kind: match.entryKind === 'directory' ? 'dir' : 'file', relPath: query });
          return;
        }
      } catch {
        // Keep unavailable and excluded targets indistinguishable.
      }
    }
    params.onNotFound(targetPath);
    return;
  }
  const tryCreateMissingNote = async (): Promise<boolean> => {
    if (!params.canCreateOnMiss || targetPath.includes('..') || targetPath.startsWith('/')) return false;
    const cleanRel = targetPath.replace(/^\.\//, '').replace(/\\/g, '/').trim();
    if (!cleanRel) return false;
    const lastSlash = cleanRel.lastIndexOf('/');
    const parentRelDir = lastSlash > 0 ? cleanRel.slice(0, lastSlash) : (params.defaultCreateDir ?? '');
    const rawBase = lastSlash >= 0 ? cleanRel.slice(lastSlash + 1) : cleanRel;
    const fileName = /\.(md|markdown|txt)$/i.test(rawBase) ? rawBase : `${rawBase}.md`;
    const title = rawBase.replace(/\.(md|markdown|txt)$/i, '');
    try {
      const created = await invoke<{ relPath: string }>('projects.files.createEntry', {
        projectId: params.projectId,
        parentRelDir,
        name: fileName,
        kind: 'md',
        initialContent: `# ${title}\n\n`,
        onExists: 'open_or_append',
      });
      params.onCreatedFile?.();
      params.onNavigate({ kind: 'file', relPath: created.relPath });
      return true;
    } catch {
      return false;
    }
  };

  try {
    const cleanTarget = targetPath.replace(/^\.\//, '').replace(/\\/g, '/').trim();
    const cleanLower = cleanTarget.toLowerCase();
    const cleanStem = cleanLower.replace(/\.(md|markdown)$/i, '');
    const res = await invoke<{
      files: Array<{ relPath: string; name?: string; title?: string; aliases?: string[] }>;
    }>('projects.search', {
      projectId: params.projectId,
      query: cleanTarget,
      limit: 12,
    });
    const stripMd = (s: string) => s.toLowerCase().replace(/\.(md|markdown)$/i, '');
    const baseOf = (rel: string) => (rel.split('/').pop() ?? rel).toLowerCase();
    const exact =
      res.files.find((f) => f.relPath.toLowerCase() === cleanLower || stripMd(f.relPath) === cleanStem) ??
      res.files.find((f) => baseOf(f.relPath) === cleanLower || stripMd(baseOf(f.relPath)) === cleanStem) ??
      res.files.find((f) => (f.title ? f.title.trim().toLowerCase() === cleanStem : false)) ??
      res.files.find((f) =>
        Array.isArray(f.aliases) ? f.aliases.some((a) => a.trim().toLowerCase() === cleanStem) : false,
      );
    if (exact) {
      if (anchor) {
        if (exact.relPath === params.currentFile?.relPath) {
          const hit = findOutlineHeadingByAnchor(params.outlineHeadings, anchor);
          if (hit) params.onJumpHeading(hit);
          return;
        }
        params.onSetPendingAnchor(anchor);
      }
      params.onNavigate({ kind: 'file', relPath: exact.relPath });
      return;
    }
  } catch {
    // Search failed; fall through to optional note creation or onNotFound.
  }

  if (await tryCreateMissingNote()) return;
  params.onNotFound(targetPath);
}

/**
 * Handles clicks inside Read-mode and Split-preview Markdown containers (wiki-links, `#heading`
 * anchors, relative project links, and interactive GFM task checkboxes).
 */
export async function runAnalyzeOpenProjectImage(params: {
  projectId: string;
  relPath?: string;
  language: string;
  analyzing: boolean;
  setAnalyzing: (next: boolean) => void;
  onSuccess: (file: string) => void;
  onError: (msg: string) => void;
}): Promise<void> {
  if (!params.relPath || params.analyzing) return;
  params.setAnalyzing(true);
  try {
    const file = await analyzeProjectImageFile({
      projectId: params.projectId,
      relPath: params.relPath,
      language: params.language,
    });
    params.onSuccess(file);
  } catch (err) {
    params.onError(err instanceof Error ? err.message : String(err));
  } finally {
    params.setAnalyzing(false);
  }
}

export async function handleProjectReadingClick(params: {
  event: MouseEvent;
  project: { id: string; rootPath?: unknown; folderLabel?: unknown };
  currentFile?: ProjectFileReadResult;
  canEdit: boolean;
  isMarkdown: boolean;
  onOpenTarget: (target: string) => Promise<void>;
  onToggleInMemoryDraftCheckbox?: (index: number) => void;
  onCheckboxSaved: () => void;
  onError: (msg: string) => void;
}): Promise<void> {
  const projectId = params.project.id;
  const projectRootPath = typeof params.project.rootPath === 'string' ? params.project.rootPath : undefined;
  const folderLabel = typeof params.project.folderLabel === 'string' ? params.project.folderLabel : undefined;
  const targetEl = params.event.target as HTMLElement | null;
  const linkEl = targetEl?.closest('a[href]') as HTMLAnchorElement | null;
  if (linkEl) {
    const href = linkEl.getAttribute('href') ?? '';
    if (href.startsWith('#project-link:')) {
      params.event.preventDefault();
      params.event.stopPropagation();
      const raw = href.slice('#project-link:'.length);
      let decoded = raw;
      try {
        decoded = decodeURIComponent(raw);
      } catch {
        // Keep raw target if percent-encoding is malformed.
      }
      await params.onOpenTarget(decoded);
      return;
    }
    if (href.startsWith('#') && href.length > 1) {
      params.event.preventDefault();
      params.event.stopPropagation();
      await params.onOpenTarget(href);
      return;
    }
    if (href && !/^(?:https?:|mailto:|tel:|#)/i.test(href)) {
      params.event.preventDefault();
      params.event.stopPropagation();
      await params.onOpenTarget(href);
      return;
    }
  }

  // Intercept project file micro-chips (`data-copy-path`), including project-root absolute paths.
  const copyPathEl = targetEl?.closest<HTMLElement>('[data-copy-path]');
  const copyPath = copyPathEl?.dataset.copyPath?.trim();
  if (copyPath) {
    const isRel = !copyPath.startsWith('/') && !/^[a-zA-Z]:[\\/]/.test(copyPath);
    const resolvedCand = isRel
      ? { relPath: copyPath }
      : resolveProjectFileLinkCandidate({
          rawPath: copyPath,
          projectRootPath,
          folderLabel,
        });
    if (resolvedCand?.relPath) {
      params.event.preventDefault();
      params.event.stopPropagation();
      await params.onOpenTarget(resolvedCand.relPath);
      return;
    }
  }

  if (!params.canEdit) return;
  const inputTarget = params.event.target as HTMLInputElement | null;
  if (inputTarget?.tagName !== 'INPUT' || inputTarget.type !== 'checkbox') return;
  const container = params.event.currentTarget as HTMLElement;
  const boxes = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
  const idx = boxes.indexOf(inputTarget);
  if (idx < 0) return;

  // In Split mode, mutate the in-memory editDraft instead of writing stale disk bytes out-of-band.
  if (params.onToggleInMemoryDraftCheckbox) {
    params.onToggleInMemoryDraftCheckbox(idx);
    return;
  }

  const f = params.currentFile;
  if (!f?.content) return;
  const nextContent = toggleMarkdownTaskCheckboxAt(f.content, idx);
  if (!nextContent) return;
  try {
    await invoke('projects.files.write', {
      projectId,
      relPath: f.relPath,
      content: nextContent,
      expectedSha256: f.sha256,
      autoTouchFrontmatter: params.isMarkdown,
    });
    params.onCheckboxSaved();
  } catch (err) {
    inputTarget.checked = !inputTarget.checked;
    params.onError(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Builds the formatted Markdown block for a clipped PDF quote with `[p.N]` page anchor.
 */
export function formatClippedPdfQuoteMarkdown(params: {
  fileName: string;
  headingSuffix?: string;
  existingContent?: string;
  page: number;
  quote: string;
}): string {
  const stem = params.fileName.replace(/\.[^/.]+$/, '') || params.fileName;
  const suffix = params.headingSuffix?.trim() || 'Notes';
  const base = params.existingContent?.trimEnd()
    ? `${params.existingContent.trimEnd()}\n\n`
    : `# ${stem} ${suffix}\n\n`;
  const quoteLines = params.quote
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n');
  return `${base}${quoteLines}\n> — [p.${params.page}]\n`;
}

/**
 * Appends a clipped PDF quote with `[p.N]` page anchor into the companion `*.notes.md` file.
 */
export async function appendClippedPdfQuoteToNotes(params: {
  projectId: string;
  fileName: string;
  headingSuffix?: string;
  notesRelPath: string;
  existingContent?: string;
  existingSha256?: string;
  page: number;
  quote: string;
}): Promise<{ content: string; sha256?: string }> {
  const nextContent = formatClippedPdfQuoteMarkdown({
    fileName: params.fileName,
    headingSuffix: params.headingSuffix,
    existingContent: params.existingContent,
    page: params.page,
    quote: params.quote,
  });
  const res = await invoke<{ content?: string; sha256?: string }>('projects.files.write', {
    projectId: params.projectId,
    relPath: params.notesRelPath,
    content: nextContent,
    expectedSha256: params.existingSha256 ?? '',
    autoTouchFrontmatter: true,
  });
  return {
    content: typeof res?.content === 'string' ? res.content : nextContent,
    sha256: res?.sha256,
  };
}

/**
 * Creates a timestamped conflict-copy sibling file (`name.conflict-YYYY-MM-DDTHH-MM.md`).
 */
export async function createProjectConflictCopyFile(params: {
  projectId: string;
  relPath: string;
  fileName: string;
  ext: string;
  localContent: string;
}): Promise<string> {
  const parent = params.relPath.includes('/') ? params.relPath.slice(0, params.relPath.lastIndexOf('/')) : '';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
  const stem = params.fileName.replace(/\.[^.]+$/, '');
  const copyName = `${stem}.conflict-${stamp}${params.ext || '.md'}`;
  const res = await invoke<{ relPath: string }>('projects.files.createEntry', {
    projectId: params.projectId,
    parentRelDir: parent,
    name: copyName,
    kind: params.ext === '.csv' ? 'csv' : 'md',
    initialContent: params.localContent,
  });
  return res.relPath;
}

/**
 * Triggers Vision OCR extraction on an open project image into companion `.notes.md`.
 */
export async function analyzeProjectImageFile(params: {
  projectId: string;
  relPath: string;
  language: string;
}): Promise<string> {
  const res = await invoke<{ companionNotesRelPath: string }>('projects.files.analyzeImage', params);
  return res.companionNotesRelPath.split('/').pop() ?? res.companionNotesRelPath;
}

/**
 * Queries the host for the freshest disk revision of an open dirty file when an FS delta arrives.
 */
export async function checkExternalFileConflict(params: {
  projectId: string;
  relPath: string;
  knownSha256: string;
}): Promise<{ diskContent: string; diskSha256: string } | null> {
  const fresh = await invoke<ProjectFileReadResult>('projects.files.read', {
    projectId: params.projectId,
    relPath: params.relPath,
  });
  if (fresh.sha256 && fresh.sha256 !== params.knownSha256) {
    return { diskContent: fresh.content ?? '', diskSha256: fresh.sha256 };
  }
  return null;
}

/**
 * Resolves a declared `manifest.propertySchemas[dir].defaultView` for `relDir`
 * (matching exact directory or ancestor prefix).
 */
export function resolveManifestDefaultFolderView(
  manifest?: { propertySchemas?: Record<string, { defaultView?: 'list' | 'table' | 'gallery' | 'calendar' }> },
  relDir?: string,
): 'list' | 'table' | 'gallery' | 'calendar' | undefined {
  const cleanDir = (relDir ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!manifest?.propertySchemas || !cleanDir) return undefined;
  const exact = manifest.propertySchemas[cleanDir]?.defaultView;
  if (exact) return exact;
  for (const [key, schema] of Object.entries(manifest.propertySchemas)) {
    const cleanKey = key.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (cleanKey && schema.defaultView && (cleanDir === cleanKey || cleanDir.startsWith(`${cleanKey}/`))) {
      return schema.defaultView;
    }
  }
  return undefined;
}

/**
 * Resolves a smart default folder view mode (`calendar` / `gallery` / `table` / `list`)
 * honoring declared `manifest.propertySchemas[dir].defaultView` first.
 */
export function pickSmartFolderViewMode(
  entries: readonly { kind: string; ext: string; frontmatter?: Record<string, unknown> }[],
  imageExts: ReadonlySet<string>,
  manifest?: { propertySchemas?: Record<string, { defaultView?: 'list' | 'table' | 'gallery' | 'calendar' }> },
  relDir?: string,
): 'list' | 'table' | 'gallery' | 'calendar' {
  const manifestDefault = resolveManifestDefaultFolderView(manifest, relDir);
  if (manifestDefault) return manifestDefault;
  const files = entries.filter((e) => e.kind === 'file');
  if (files.length === 0) return 'list';
  const mediaCount = files.filter((e) => imageExts.has(e.ext.toLowerCase())).length;
  const fmCount = files.filter((e) => e.frontmatter && Object.keys(e.frontmatter).length > 0).length;
  if (mediaCount / files.length >= 0.6) return 'gallery';
  if (fmCount >= 2) return 'table';
  return 'list';
}

/**
 * Registers a local video preview stream URL via `previewProtocol.registerProjectFile`.
 */
export async function registerLocalProjectVideoStream(params: {
  projectId: string;
  relPath: string;
}): Promise<string | undefined> {
  try {
    const res = await invoke<{ url: string }>('previewProtocol.registerProjectFile', params);
    return res.url;
  } catch {
    return undefined;
  }
}

/**
 * Persists edited CSV rows or companion `.notes.md` content atomically via `projects.files.write`.
 */
export async function writeProjectSimpleTextFile(params: {
  projectId: string;
  relPath: string;
  content: string;
  expectedSha256?: string;
  autoTouchFrontmatter?: boolean;
}): Promise<void> {
  await invoke('projects.files.write', params);
}

export async function patchProjectFrontmatterOrDraft(params: {
  projectId: string;
  file: ProjectFileReadResult;
  docMode: DocStageMode;
  dirty: boolean;
  isMarkdown: boolean;
  editDraft: string;
  keptDraftBaseSha256?: string;
  patch: Record<string, ProjectFrontmatterValue | null>;
}): Promise<{ kind: 'draft'; content: string } | { kind: 'disk'; content: string; sha256: string }> {
  if (params.docMode !== 'read' && params.dirty && params.isMarkdown) {
    return { kind: 'draft', content: applyFrontmatterPatchToDraft(params.editDraft, params.patch) };
  }
  const res = await invoke<{ content: string; sha256: string }>('projects.files.updateFrontmatter', {
    projectId: params.projectId,
    relPath: params.file.relPath,
    patch: params.patch,
    expectedSha256: params.docMode === 'read' ? params.file.sha256 : (params.keptDraftBaseSha256 ?? params.file.sha256),
  });
  return { kind: 'disk', content: res.content, sha256: res.sha256 };
}

export function buildExternalConflictPatch(relPath: string, diskContent: string, myDraft: string): string {
  // This patch is display-only. Keep Unicode filenames readable without accepting multiline headers.
  const path = relPath.replace(/[\r\n\t]/g, ' ');
  return createTwoFilesPatch('disk', 'draft', diskContent, myDraft, '', '', { context: 3 })
    .replace(/^--- disk$/m, () => `--- ${path} (disk)`)
    .replace(/^\+\+\+ draft$/m, () => `+++ ${path} (my draft)`);
}

export function attachUnsavedBeforeUnloadGuard(): () => void {
  const onBeforeUnload = (e: BeforeUnloadEvent) => {
    e.preventDefault();
    e.returnValue = '';
  };
  window.addEventListener('beforeunload', onBeforeUnload);
  return () => window.removeEventListener('beforeunload', onBeforeUnload);
}
