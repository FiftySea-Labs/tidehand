import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from 'solid-js';
import type {
  ProjectBacklinkEntry,
  ProjectDirectoryPropertySchema,
  ProjectFrontmatterValue,
  ProjectManifestV1,
  ProjectPropertiesSummary,
} from '../../../shared/projects';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { createKeyedEffect } from '../../ui/reactivity';
import { toast } from '../../ui/toast';
import {
  ProjectMarkdownEditor,
  type ProjectEditorMode,
  type ProjectEditorSelectionAction,
} from './editor/ProjectMarkdownEditor';
import { ProjectConflictModal } from './ProjectConflictModal';
import { ProjectCsvEditor } from './ProjectCsvEditor';
import { ProjectFolderView } from './ProjectFolderView';
import { ProjectFrontmatterPanel } from './ProjectFrontmatterPanel';
import { ProjectRichPreview, type ProjectRichPreviewPayload } from './ProjectRichPreview';
import type {
  ProjectActiveSelection,
  ProjectConversationSummary,
  ProjectFileReadResult,
  ProjectFolderViewMode,
  ProjectListDirResponse,
  ProjectRecord,
} from './live-types';

type DocStageMode = 'read' | 'live_preview' | 'source';

interface OutlineHeading {
  level: number;
  text: string;
  line: number;
}

function stripMarkdownFrontmatter(content: string): string {
  if (!content.startsWith('---\n') && !content.startsWith('---\r\n')) return content;
  const endMatch = content.slice(3).match(/\r?\n---(?:\r?\n|$)/);
  if (!endMatch || endMatch.index === undefined) return content;
  return content.slice(3 + endMatch.index + endMatch[0].length);
}

function preprocessProjectReadingMarkdown(content: string): string {
  const body = stripMarkdownFrontmatter(content);
  return body.replace(/\[\[([^\]|\n]+?)(?:\|([^\]\n]+?))?\]\]/g, (_m, rawTarget: string, rawLabel?: string) => {
    const target = rawTarget.trim();
    const label = (rawLabel ?? target).trim();
    return `[${label}](#project-link:${encodeURIComponent(target)})`;
  });
}

function extractOutlineHeadings(content: string): OutlineHeading[] {
  const lines = content.split(/\r?\n/);
  const out: OutlineHeading[] = [];
  let inFence = false;
  let inFrontmatter = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (i === 0 && line.trim() === '---') {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (line.trim() === '---') inFrontmatter = false;
      continue;
    }
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^(#{1,4})\s+(.+?)\s*#*\s*$/);
    if (m?.[1] && m[2]) {
      out.push({ level: m[1].length, text: m[2].trim(), line: i + 1 });
    }
  }
  return out;
}

function resolveSchemaForRelPath(
  manifest: ProjectManifestV1 | undefined,
  relPath: string,
): ProjectDirectoryPropertySchema | undefined {
  const schemas = manifest?.propertySchemas;
  if (!schemas) return undefined;
  let bestLen = -1;
  let best: ProjectDirectoryPropertySchema | undefined;
  for (const [dir, spec] of Object.entries(schemas)) {
    const cleanDir = dir.replace(/^\/+|\/+$/g, '');
    if (!cleanDir || relPath === cleanDir || relPath.startsWith(`${cleanDir}/`)) {
      if (cleanDir.length > bestLen) {
        bestLen = cleanDir.length;
        best = spec;
      }
    }
  }
  return best;
}

function serializeCsv(headers: string[], rows: string[][]): string {
  const escapeCell = (cell: string) => (/[",\n\r]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell);
  return `${[headers.map(escapeCell).join(','), ...rows.map((r) => r.map(escapeCell).join(','))].join('\n')}\n`;
}

function draftStorageKey(projectId: string, relPath: string): string {
  return `tidehand:proj-draft:${projectId}:${relPath}`;
}

export function ProjectFileStage(props: {
  project: ProjectRecord;
  manifest?: ProjectManifestV1;
  selection: ProjectActiveSelection;
  isFullWidth: boolean;
  canWrite: boolean;
  canManage?: boolean;
  onSelectEntry: (sel: ProjectActiveSelection | undefined) => void;
  onOpenConversation: (conv: ProjectConversationSummary) => void;
  onOpenSearchWithQuery?: (query: string) => void;
  onAskAiSelection?: (payload: { relPath: string; selectedText: string; promptPrefix: string }) => void;
  onQuoteFileToChat?: (relPath: string) => void;
  onDirtyChange?: (isDirty: boolean) => void;
  onFileMutated: () => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [folderMode, setFolderMode] = createSignal<ProjectFolderViewMode>('list');
  const [docMode, setDocMode] = createSignal<DocStageMode>('read');
  const [editDraft, setEditDraft] = createSignal('');
  const [dirty, setDirty] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [rawCsvMode, setRawCsvMode] = createSignal(false);
  const [csvHeaders, setCsvHeaders] = createSignal<string[]>([]);
  const [csvRows, setCsvRows] = createSignal<string[][]>([]);
  const [csvDirty, setCsvDirty] = createSignal(false);
  const [folderModePickedFor, setFolderModePickedFor] = createSignal<string>();
  const [pdfView, setPdfView] = createSignal<'source' | 'split' | 'notes'>('split');
  const [pdfPageAnchor, setPdfPageAnchor] = createSignal<number>(1);
  const [pdfStreamUrl, setPdfStreamUrl] = createSignal<string>();
  const [videoStreamUrl, setVideoStreamUrl] = createSignal<string>();
  const [selectedSheet, setSelectedSheet] = createSignal<string>();
  const [notesDraft, setNotesDraft] = createSignal('');
  const [notesEditing, setNotesEditing] = createSignal(false);
  const [relatedOpen, setRelatedOpen] = createSignal(false);
  const [outlineOpen, setOutlineOpen] = createSignal(false);
  const [backlinksOpen, setBacklinksOpen] = createSignal(false);
  const [scrollLine, setScrollLine] = createSignal<number>();
  const [conflictState, setConflictState] = createSignal<{
    diskContent: string;
    diskSha256: string;
    localContent: string;
  }>();
  const [pendingNav, setPendingNav] = createSignal<ProjectActiveSelection | null | undefined>(undefined);

  createEffect(
    () => relatedOpen(),
    (isOpen) => {
      if (!isOpen) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') setRelatedOpen(false);
      };
      const onPointerDown = (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('.project-anchored-popover') || target?.closest('.project-ghost-btn')) return;
        setRelatedOpen(false);
      };
      window.addEventListener('keydown', onKey);
      window.addEventListener('pointerdown', onPointerDown);
      return () => {
        window.removeEventListener('keydown', onKey);
        window.removeEventListener('pointerdown', onPointerDown);
      };
    },
  );

  const dirQuery = createHostQuery<ProjectListDirResponse>(
    'projects.files.listDir',
    () =>
      props.selection.kind === 'dir'
        ? { projectId: props.project.id, relDir: props.selection.relPath, includeFrontmatter: true }
        : undefined,
    true,
  );

  const fileQuery = createHostQuery<ProjectFileReadResult>(
    'projects.files.read',
    () =>
      props.selection.kind === 'file' ? { projectId: props.project.id, relPath: props.selection.relPath } : undefined,
    true,
  );

  const isRichPreviewExt = createMemo(() => {
    const ext = fileQuery.data()?.ext ?? '';
    return ['.docx', '.xlsx', '.xls', '.pptx', '.html', '.htm', '.mp4', '.mov', '.webm', '.m4v', '.mkv'].includes(ext);
  });

  const richPreviewQuery = createHostQuery<ProjectRichPreviewPayload>(
    'projects.files.preview',
    () =>
      props.selection.kind === 'file' && isRichPreviewExt()
        ? {
            projectId: props.project.id,
            relPath: props.selection.relPath,
            ...(selectedSheet() ? { sheet: selectedSheet() } : {}),
          }
        : undefined,
    false,
  );

  const propsSummaryQuery = createHostQuery<ProjectPropertiesSummary>(
    'projects.files.propertiesSummary',
    () => (props.selection.kind === 'file' ? { projectId: props.project.id } : undefined),
    false,
  );

  const backlinksQuery = createHostQuery<{ backlinks: ProjectBacklinkEntry[] }>(
    'projects.files.backlinks',
    () =>
      props.selection.kind === 'file' && (fileQuery.data()?.ext === '.md' || fileQuery.data()?.ext === '.markdown')
        ? { projectId: props.project.id, relPath: props.selection.relPath }
        : undefined,
    false,
  );

  const companionNotesRelPath = createMemo(() => {
    const f = fileQuery.data();
    if (f?.ext !== '.pdf') return undefined;
    return f.capability.companionNotesRelPath ?? `${f.relPath.replace(/\.pdf$/i, '')}.notes.md`;
  });

  const companionNotesQuery = createHostQuery<ProjectFileReadResult>(
    'projects.files.read',
    () => {
      const f = fileQuery.data();
      const rel = companionNotesRelPath();
      if (f?.ext !== '.pdf' || !f.capability.companionNotesRelPath || !rel) return undefined;
      return { projectId: props.project.id, relPath: rel };
    },
    false,
  );

  const relatedConvs = createHostQuery<{ conversations: ProjectConversationSummary[] }>(
    'projects.conversations.forFile',
    () =>
      props.selection.kind === 'file' ? { projectId: props.project.id, relPath: props.selection.relPath } : undefined,
    false,
  );

  createKeyedEffect(
    () => `${props.selection.kind}:${props.selection.relPath}`,
    () => {
      setDocMode('read');
      setDirty(false);
      setCsvDirty(false);
      setRawCsvMode(false);
      setNotesEditing(false);
      setRelatedOpen(false);
      setOutlineOpen(false);
      setBacklinksOpen(false);
      setPdfPageAnchor(1);
      setPdfStreamUrl(undefined);
      setVideoStreamUrl(undefined);
      setSelectedSheet(undefined);
      setConflictState(undefined);
      setScrollLine(props.selection.lineNumber);
    },
  );

  createEffect(
    () => ({
      ln: props.selection.lineNumber,
      relPath: props.selection.relPath,
      loadedRelPath: fileQuery.data()?.relPath,
    }),
    ({ ln, relPath, loadedRelPath }) => {
      if (!ln || ln <= 0 || loadedRelPath !== relPath) return;
      setScrollLine(ln);
      if (docMode() === 'read' && fileQuery.data()?.capability.tier === 'editable') {
        startEdit('live_preview');
      }
    },
  );

  createEffect(
    () => ({ ext: fileQuery.data()?.ext, relPath: fileQuery.data()?.relPath, isRemote: remote.isRemote() }),
    ({ ext, relPath, isRemote }) => {
      if (!relPath || isRemote) {
        setPdfStreamUrl(undefined);
        setVideoStreamUrl(undefined);
        return;
      }
      let cancelled = false;
      if (ext === '.pdf') {
        void invoke<{ url: string }>('previewProtocol.registerProjectFile', { projectId: props.project.id, relPath })
          .then((res) => {
            if (!cancelled) setPdfStreamUrl(res.url);
          })
          .catch(() => {
            if (!cancelled) setPdfStreamUrl(undefined);
          });
      } else if (ext && ['.mp4', '.mov', '.webm', '.m4v', '.mkv'].includes(ext)) {
        void invoke<{ url: string }>('previewProtocol.registerProjectFile', { projectId: props.project.id, relPath })
          .then((res) => {
            if (!cancelled) setVideoStreamUrl(res.url);
          })
          .catch(() => {
            if (!cancelled) setVideoStreamUrl(undefined);
          });
      } else {
        setPdfStreamUrl(undefined);
        setVideoStreamUrl(undefined);
      }
      return () => {
        cancelled = true;
      };
    },
  );

  createEffect(
    () => dirQuery.data(),
    (data) => {
      if (!data || props.selection.kind !== 'dir') return;
      if (folderModePickedFor() === props.selection.relPath) return;
      setFolderModePickedFor(props.selection.relPath);
      const files = data.entries.filter((e) => e.kind === 'file');
      if (files.length === 0) {
        setFolderMode('list');
        return;
      }
      const mediaCount = files.filter((e) => ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(e.ext)).length;
      const fmCount = files.filter((e) => e.frontmatter && Object.keys(e.frontmatter).length > 0).length;
      if (mediaCount / files.length >= 0.6) setFolderMode('gallery');
      else if (fmCount >= 2) setFolderMode('table');
      else setFolderMode('list');
    },
  );

  createEffect(
    () => fileQuery.data()?.csvPreview,
    (preview) => {
      if (!preview || csvDirty()) return;
      setCsvHeaders([...preview.headers]);
      setCsvRows(preview.rows.map((r) => [...r]));
    },
  );

  const isMarkdownFile = createMemo(() => {
    const ext = fileQuery.data()?.ext ?? '';
    return ext === '.md' || ext === '.markdown';
  });

  const canEditCurrentFile = createMemo(() => {
    const f = fileQuery.data();
    return Boolean(
      f?.capability.editable &&
        f.capability.tier === 'editable' &&
        props.canWrite &&
        (props.canManage !== false || !f.capability.aiReadOnly),
    );
  });

  const outlineHeadings = createMemo(() => {
    if (!isMarkdownFile()) return [];
    const text = docMode() === 'read' ? (fileQuery.data()?.content ?? '') : editDraft();
    return extractOutlineHeadings(text);
  });

  const activeDirSchema = createMemo(() =>
    props.selection.kind === 'file' ? resolveSchemaForRelPath(props.manifest, props.selection.relPath) : undefined,
  );

  createEffect(
    () => dirty() || csvDirty(),
    (isDirty) => {
      props.onDirtyChange?.(isDirty);
    },
  );

  function clearLocalDraft(relPath?: string) {
    const target = relPath ?? fileQuery.data()?.relPath ?? props.selection.relPath;
    if (!target) return;
    try {
      sessionStorage.removeItem(draftStorageKey(props.project.id, target));
    } catch {
      // Ignore storage errors.
    }
  }

  function requestNavigation(next: ProjectActiveSelection | undefined) {
    if (dirty() || csvDirty()) {
      setPendingNav(next ?? null);
      return;
    }
    props.onSelectEntry(next);
  }

  function startEdit(targetMode: ProjectEditorMode = 'live_preview') {
    const f = fileQuery.data();
    if (!f) return;
    if (docMode() === 'read') {
      let initial = f.content ?? '';
      try {
        const cached = sessionStorage.getItem(draftStorageKey(props.project.id, f.relPath));
        if (cached) {
          const parsed = JSON.parse(cached) as { baseSha256?: string; draft?: string };
          if (parsed.baseSha256 === f.sha256 && typeof parsed.draft === 'string' && parsed.draft !== initial) {
            initial = parsed.draft;
            setDirty(true);
            toast.info(t('desktop.projects.draftRestored'));
          }
        }
      } catch {
        // Ignore storage errors.
      }
      setEditDraft(initial);
    }
    setDocMode(isMarkdownFile() ? targetMode : 'source');
  }

  function handleDraftChange(next: string) {
    setEditDraft(next);
    const f = fileQuery.data();
    const isChanged = next !== (f?.content ?? '');
    setDirty(isChanged);
    if (f) {
      try {
        if (isChanged) {
          sessionStorage.setItem(
            draftStorageKey(props.project.id, f.relPath),
            JSON.stringify({ baseSha256: f.sha256, draft: next }),
          );
        } else {
          sessionStorage.removeItem(draftStorageKey(props.project.id, f.relPath));
        }
      } catch {
        // Ignore storage quota errors.
      }
    }
  }

  async function saveTextEdit(overrideSha256?: string, exitToRead = false): Promise<boolean> {
    const f = fileQuery.data();
    if (!f) return false;
    setSaving(true);
    try {
      const saved = await invoke<{ content?: string }>('projects.files.write', {
        projectId: props.project.id,
        relPath: f.relPath,
        content: editDraft(),
        expectedSha256: overrideSha256 ?? f.sha256,
        autoTouchFrontmatter: isMarkdownFile(),
      });
      if (typeof saved?.content === 'string') {
        setEditDraft(saved.content);
      }
      setDirty(false);
      props.onDirtyChange?.(false);
      setConflictState(undefined);
      clearLocalDraft(f.relPath);
      if (exitToRead) setDocMode('read');
      fileQuery.refresh();
      backlinksQuery.refresh();
      propsSummaryQuery.refresh();
      props.onFileMutated();
      toast.success(t('desktop.projects.saved'));
      return true;
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'FILE_CONFLICT') {
        try {
          const latest = await invoke<ProjectFileReadResult>('projects.files.read', {
            projectId: props.project.id,
            relPath: f.relPath,
          });
          setConflictState({
            diskContent: latest.content ?? '',
            diskSha256: latest.sha256 ?? '',
            localContent: editDraft(),
          });
        } catch {
          toast.error(t('desktop.projects.fileConflict'));
        }
      } else {
        toast.error(err instanceof Error ? err.message : String(err));
      }
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function saveConflictCopy() {
    const f = fileQuery.data();
    const conflict = conflictState();
    if (!f || !conflict) return;
    const parent = f.relPath.includes('/') ? f.relPath.slice(0, f.relPath.lastIndexOf('/')) : '';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
    const stem = f.name.replace(/\.[^.]+$/, '');
    const copyName = `${stem}.conflict-${stamp}${f.ext || '.md'}`;
    try {
      const res = await invoke<{ relPath: string }>('projects.files.createEntry', {
        projectId: props.project.id,
        parentRelDir: parent,
        name: copyName,
        kind: f.ext === '.csv' ? 'csv' : 'md',
        initialContent: conflict.localContent,
      });
      setConflictState(undefined);
      setDirty(false);
      setDocMode('read');
      props.onFileMutated();
      toast.success(t('desktop.projects.saved'));
      props.onSelectEntry({ kind: 'file', relPath: res.relPath });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function saveCsvEdit(): Promise<boolean> {
    const f = fileQuery.data();
    if (!f || f.csvPreview?.truncated) return false;
    setSaving(true);
    try {
      const content = serializeCsv(csvHeaders(), csvRows());
      await invoke('projects.files.write', {
        projectId: props.project.id,
        relPath: f.relPath,
        content,
        expectedSha256: f.sha256,
      });
      setCsvDirty(false);
      props.onDirtyChange?.(false);
      fileQuery.refresh();
      props.onFileMutated();
      toast.success(t('desktop.projects.saved'));
      return true;
    } catch (err) {
      const code = (err as { code?: string })?.code;
      toast.error(code === 'FILE_CONFLICT' ? t('desktop.projects.fileConflict') : String(err));
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function handlePatchFrontmatter(patch: Record<string, ProjectFrontmatterValue | null>) {
    const f = fileQuery.data();
    if (!f) return;
    try {
      const res = await invoke<{ content: string; sha256: string }>('projects.files.updateFrontmatter', {
        projectId: props.project.id,
        relPath: f.relPath,
        patch,
        expectedSha256: f.sha256,
      });
      if (docMode() !== 'read' && !dirty()) setEditDraft(res.content);
      fileQuery.refresh();
      propsSummaryQuery.refresh();
      props.onFileMutated();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      const code = (err as { code?: string })?.code;
      toast.error(code === 'FILE_CONFLICT' ? t('desktop.projects.fileConflict') : String(err));
    }
  }

  async function saveCompanionNotes() {
    const rel = companionNotesRelPath();
    if (!rel) return;
    setSaving(true);
    try {
      await invoke('projects.files.write', {
        projectId: props.project.id,
        relPath: rel,
        content: notesDraft(),
        expectedSha256: companionNotesQuery.data()?.sha256 ?? '',
      });
      setNotesEditing(false);
      fileQuery.refresh();
      companionNotesQuery.refresh();
      props.onFileMutated();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function openProjectLinkTarget(rawTarget: string) {
    const clean = rawTarget.trim();
    if (!clean) return;
    if (/^https?:\/\//i.test(clean)) {
      window.open(clean, '_blank', 'noopener');
      return;
    }
    const pageMatch = clean.match(/^p\.?(\d+)$/i);
    if (pageMatch?.[1] && fileQuery.data()?.ext === '.pdf') {
      setPdfPageAnchor(Number(pageMatch[1]));
      return;
    }
    const [targetPath] = clean.split('#');
    if (!targetPath) return;
    try {
      const res = await invoke<{ files: Array<{ relPath: string; name: string }> }>('projects.search', {
        projectId: props.project.id,
        query: targetPath.replace(/^\.\//, ''),
        limit: 8,
      });
      const exact =
        res.files.find((f) => f.relPath.toLowerCase() === targetPath.toLowerCase()) ??
        res.files.find((f) => f.relPath.toLowerCase() === `${targetPath.toLowerCase()}.md`) ??
        res.files[0];
      if (exact) {
        requestNavigation({ kind: 'file', relPath: exact.relPath });
        return;
      }
      toast.info(t('desktop.projects.linkTargetNotFound', { target: targetPath }));
    } catch {
      toast.info(t('desktop.projects.linkTargetNotFound', { target: targetPath }));
    }
  }

  async function handleReadingInteraction(event: MouseEvent) {
    const targetEl = event.target as HTMLElement | null;
    const linkEl = targetEl?.closest('a[href]') as HTMLAnchorElement | null;
    if (linkEl) {
      const href = linkEl.getAttribute('href') ?? '';
      if (href.startsWith('#project-link:')) {
        event.preventDefault();
        event.stopPropagation();
        const decoded = decodeURIComponent(href.slice('#project-link:'.length));
        await openProjectLinkTarget(decoded);
        return;
      }
      if (href && !/^(?:https?:|mailto:|tel:|#)/i.test(href)) {
        event.preventDefault();
        event.stopPropagation();
        await openProjectLinkTarget(href);
        return;
      }
    }
    await handleReadingCheckboxClick(event);
  }

  async function handleReadingCheckboxClick(event: MouseEvent) {
    if (!canEditCurrentFile()) return;
    const target = event.target as HTMLInputElement | null;
    if (!target || target.tagName !== 'INPUT' || target.type !== 'checkbox') return;
    const f = fileQuery.data();
    if (!f?.content) return;
    const container = event.currentTarget as HTMLElement;
    const boxes = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
    const idx = boxes.indexOf(target);
    if (idx < 0) return;
    let seen = 0;
    const lines = f.content.split('\n');
    let changed = false;
    const updatedLines = lines.map((line) => {
      if (changed) return line;
      const m = line.match(/^(\s*[-*+]\s+)\[([ xX])\](\s+.*)$/);
      if (!m) return line;
      if (seen === idx) {
        changed = true;
        const nextMark = m[2]?.toLowerCase() === 'x' ? ' ' : 'x';
        return `${m[1]}[${nextMark}]${m[3]}`;
      }
      seen += 1;
      return line;
    });
    if (!changed) return;
    try {
      await invoke('projects.files.write', {
        projectId: props.project.id,
        relPath: f.relPath,
        content: updatedLines.join('\n'),
        expectedSha256: f.sha256,
      });
      fileQuery.refresh();
      props.onFileMutated();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  const relatedList = () => relatedConvs.data()?.conversations ?? [];
  const backlinksList = () => backlinksQuery.data()?.backlinks ?? [];

  return (
    <section class={['project-file-stage', { 'is-full': props.isFullWidth }]}>
      <div class="project-file-toolbar">
        <div class="project-file-crumb">
          <Icon name={props.selection.kind === 'dir' ? 'folder' : 'file'} size="sm" />
          <span class="project-file-path">{props.selection.relPath}</span>
          <Show when={dirty() || csvDirty()}>
            <span class="project-dirty-dot" title={t('desktop.projects.unsavedIndicator')} />
          </Show>
          <Show when={props.selection.kind === 'file' && fileQuery.data()}>
            {(f) => (
              <span class="project-tier-meta">
                {'· '}
                {t(
                  f().capability.tier === 'editable'
                    ? 'desktop.projects.tierEditable'
                    : f().capability.tier === 'view_only'
                      ? 'desktop.projects.tierViewOnly'
                      : 'desktop.projects.tierExternalOnly',
                )}
                <Show when={f().capability.aiReadOnly}>
                  {' · '}
                  <Icon name="shield" size="xs" />
                  {t('desktop.projects.aiReadOnlyBadge')}
                </Show>
              </span>
            )}
          </Show>
        </div>

        <div class="project-file-actions">
          <Show when={props.selection.kind === 'dir'}>
            <div class="project-tabs">
              {(
                [
                  ['list', 'list', 'desktop.projects.viewList'],
                  ['table', 'fileSheet', 'desktop.projects.viewTable'],
                  ['gallery', 'grid', 'desktop.projects.viewGallery'],
                ] as const
              ).map(([mode, icon, labelKey]) => (
                <button
                  type="button"
                  class={['project-tab-btn', { 'is-active': folderMode() === mode }]}
                  onClick={() => setFolderMode(mode)}
                >
                  <Icon name={icon} size="xs" />
                  <span>{t(labelKey)}</span>
                </button>
              ))}
            </div>
          </Show>

          <Show when={props.selection.kind === 'file'}>
            <Show when={props.onQuoteFileToChat}>
              <button
                type="button"
                class="icon-button"
                title={t('desktop.projects.mentionInChat')}
                onClick={() => props.onQuoteFileToChat?.(props.selection.relPath)}
              >
                <Icon name="chat" size="xs" />
              </button>
            </Show>
            <Show when={!remote.isRemote()}>
              <button
                type="button"
                class="icon-button"
                title={t('desktop.projects.revealInFinder')}
                onClick={() =>
                  void invoke('projects.files.revealInFinder', {
                    projectId: props.project.id,
                    relPath: props.selection.relPath,
                  }).catch((err) => toast.error(String(err)))
                }
              >
                <Icon name="folder" size="xs" />
              </button>
              <button
                type="button"
                class="icon-button"
                title={t('desktop.projects.openExternalApp')}
                onClick={() =>
                  void invoke('projects.files.openExternal', {
                    projectId: props.project.id,
                    relPath: props.selection.relPath,
                  }).catch((err) => toast.error(String(err)))
                }
              >
                <Icon name="arrowUpRight" size="xs" />
              </button>
            </Show>

            <button type="button" class="project-ghost-btn" onClick={() => setRelatedOpen((v) => !v)}>
              <Icon name="history" size="xs" />
              <span>{t('desktop.projects.relatedConversations', { count: relatedList().length })}</span>
              <Icon name="down" size="xs" />
            </button>
            <Show when={relatedOpen()}>
              <div class="project-anchored-popover is-right">
                <Show
                  when={relatedList().length > 0}
                  fallback={<p class="sidebar-empty">{t('desktop.projects.noRelatedConversations')}</p>}
                >
                  <For each={relatedList()}>
                    {(conv) => (
                      <button
                        type="button"
                        class="project-popover-item"
                        onClick={() => {
                          setRelatedOpen(false);
                          props.onOpenConversation(conv);
                        }}
                      >
                        <Icon name="chat" size="sm" />
                        <span>
                          {conv.title} · {conv.entityName}
                        </span>
                      </button>
                    )}
                  </For>
                </Show>
              </div>
            </Show>

            <Show when={canEditCurrentFile() && (!fileQuery.data()?.csvPreview || rawCsvMode())}>
              <Show
                when={isMarkdownFile()}
                fallback={
                  <Show
                    when={docMode() !== 'read'}
                    fallback={
                      <button type="button" class="project-ghost-btn" onClick={() => startEdit('source')}>
                        <Icon name="edit" size="xs" />
                        <span>{t('desktop.projects.editFile')}</span>
                      </button>
                    }
                  >
                    <button
                      type="button"
                      class="project-ghost-btn"
                      onClick={() => {
                        clearLocalDraft();
                        setDirty(false);
                        setDocMode('read');
                      }}
                    >
                      {t('desktop.projects.cancelEdit')}
                    </button>
                    <button
                      type="button"
                      class="project-neutral-cta"
                      disabled={saving()}
                      onClick={() => void saveTextEdit(undefined, true)}
                    >
                      {saving() ? t('desktop.projects.saving') : t('desktop.projects.saveFile')}
                    </button>
                  </Show>
                }
              >
                <div class="project-tabs">
                  <button
                    type="button"
                    class={['project-tab-btn', { 'is-active': docMode() === 'read' }]}
                    onClick={() => {
                      if (dirty()) void saveTextEdit(undefined, true);
                      else setDocMode('read');
                    }}
                  >
                    {t('desktop.projects.modeRead')}
                  </button>
                  <button
                    type="button"
                    class={['project-tab-btn', { 'is-active': docMode() === 'live_preview' }]}
                    onClick={() => startEdit('live_preview')}
                  >
                    {t('desktop.projects.modeLivePreview')}
                  </button>
                  <button
                    type="button"
                    class={['project-tab-btn', { 'is-active': docMode() === 'source' }]}
                    onClick={() => startEdit('source')}
                  >
                    {t('desktop.projects.modeSource')}
                  </button>
                </div>
                <Show when={docMode() !== 'read'}>
                  <button
                    type="button"
                    class="project-neutral-cta"
                    disabled={saving() || !dirty()}
                    onClick={() => void saveTextEdit(undefined, false)}
                  >
                    {saving() ? t('desktop.projects.saving') : t('desktop.projects.saveFile')}
                  </button>
                </Show>
              </Show>
            </Show>

            <Show
              when={
                fileQuery.data()?.csvPreview &&
                !rawCsvMode() &&
                !fileQuery.data()?.csvPreview?.truncated &&
                canEditCurrentFile()
              }
            >
              <button
                type="button"
                class="project-ghost-btn"
                onClick={() => {
                  setCsvDirty(true);
                  setCsvRows((rows) => [...rows, csvHeaders().map(() => '')]);
                }}
              >
                <Icon name="plus" size="xs" />
                <span>{t('desktop.projects.addRow')}</span>
              </button>
              <button
                type="button"
                class="project-neutral-cta"
                disabled={saving() || !csvDirty()}
                onClick={() => void saveCsvEdit()}
              >
                {saving() ? t('desktop.projects.saving') : t('desktop.projects.saveFile')}
              </button>
            </Show>
          </Show>

          <button
            type="button"
            class="icon-button"
            title={t('desktop.projects.backToChat')}
            onClick={() => requestNavigation(undefined)}
          >
            <Icon name="close" size="sm" />
          </button>
        </div>
      </div>

      <div class="project-file-body">
        <Show
          when={props.selection.kind === 'file'}
          fallback={
            <ProjectFolderView
              entries={dirQuery.data()?.entries ?? []}
              mode={folderMode()}
              onSelectEntry={(sel) => requestNavigation(sel)}
            />
          }
        >
          <Show when={fileQuery.data()}>
            {(f) => (
              <div class="project-doc-layout">
                <div class="project-doc-measure">
                  <Switch>
                    <Match when={f().csvPreview && !rawCsvMode()}>
                      <ProjectCsvEditor
                        headers={csvHeaders()}
                        rows={csvRows()}
                        truncated={f().csvPreview?.truncated}
                        canWrite={canEditCurrentFile()}
                        onUpdateHeaders={(next) => {
                          setCsvDirty(true);
                          setCsvHeaders(next);
                        }}
                        onUpdateRows={(next) => {
                          setCsvDirty(true);
                          setCsvRows(next);
                        }}
                        onSwitchToRawSource={
                          canEditCurrentFile()
                            ? () => {
                                setRawCsvMode(true);
                                startEdit('source');
                              }
                            : undefined
                        }
                      />
                    </Match>

                    <Match when={f().capability.tier === 'editable'}>
                      <Show when={isMarkdownFile()}>
                        <ProjectFrontmatterPanel
                          frontmatter={f().frontmatter}
                          schema={activeDirSchema()}
                          summary={propsSummaryQuery.data()}
                          canWrite={canEditCurrentFile()}
                          onPatchFrontmatter={handlePatchFrontmatter}
                          onFilterByTag={(tag) => props.onOpenSearchWithQuery?.(`tag:${tag}`)}
                        />
                      </Show>

                      <Show
                        when={docMode() !== 'read'}
                        fallback={
                          <div onClick={(e) => void handleReadingInteraction(e)}>
                            <Show
                              when={isMarkdownFile()}
                              fallback={<pre class="project-l2-card">{f().content ?? ''}</pre>}
                            >
                              <MarkdownContent
                                text={preprocessProjectReadingMarkdown(f().content ?? '')}
                                scopeKey={`${props.project.id}:${f().relPath}`}
                                onNotice={(msg) => toast.info(msg)}
                              />
                            </Show>
                          </div>
                        }
                      >
                        <ProjectMarkdownEditor
                          projectId={props.project.id}
                          relPath={f().relPath}
                          value={editDraft()}
                          mode={docMode() === 'live_preview' ? 'live_preview' : 'source'}
                          isMarkdown={isMarkdownFile()}
                          readOnly={!canEditCurrentFile()}
                          scrollToLine={scrollLine()}
                          onChange={handleDraftChange}
                          onSave={() => void saveTextEdit(undefined, false)}
                          onOpenLink={(target) => void openProjectLinkTarget(target)}
                          onToggleOutline={isMarkdownFile() ? () => setOutlineOpen((v) => !v) : undefined}
                          outlineOpen={outlineOpen()}
                          onAskAiSelection={
                            props.onAskAiSelection
                              ? (act: ProjectEditorSelectionAction) =>
                                  props.onAskAiSelection?.({
                                    relPath: f().relPath,
                                    selectedText: act.selectedText,
                                    promptPrefix: act.promptPrefix,
                                  })
                              : undefined
                          }
                          onAssetSaved={() => props.onFileMutated()}
                        />
                      </Show>

                      <Show when={isMarkdownFile()}>
                        <div class="project-backlinks-section">
                          <button
                            type="button"
                            class="project-properties-toggle"
                            onClick={() => setBacklinksOpen((v) => !v)}
                          >
                            <Icon name={backlinksOpen() ? 'down' : 'next'} size="xs" />
                            <span>{t('desktop.projects.backlinksTitle', { count: backlinksList().length })}</span>
                          </button>
                          <Show when={backlinksOpen()}>
                            <Show
                              when={backlinksList().length > 0}
                              fallback={<p class="project-conv-meta">{t('desktop.projects.noBacklinks')}</p>}
                            >
                              <div class="project-backlinks-list">
                                <For each={backlinksList()}>
                                  {(bl) => (
                                    <button
                                      type="button"
                                      class="project-backlink-row"
                                      onClick={() => requestNavigation({ kind: 'file', relPath: bl.relPath })}
                                    >
                                      <strong>{bl.title}</strong>
                                      <span class="project-conv-meta">{bl.relPath}</span>
                                      <Show when={bl.snippet}>
                                        <span class="project-conv-meta">{bl.snippet}</span>
                                      </Show>
                                    </button>
                                  )}
                                </For>
                              </div>
                            </Show>
                          </Show>
                        </div>
                      </Show>
                    </Match>

                    <Match when={true}>
                      <ProjectRichPreview
                        projectId={props.project.id}
                        file={f()}
                        canWrite={props.canWrite}
                        saving={saving()}
                        pdfView={pdfView()}
                        onChangePdfView={setPdfView}
                        pdfPageAnchor={pdfPageAnchor()}
                        onChangePdfPage={setPdfPageAnchor}
                        pdfStreamUrl={pdfStreamUrl()}
                        videoStreamUrl={videoStreamUrl()}
                        richPreview={richPreviewQuery.data()}
                        selectedSheet={selectedSheet()}
                        onSelectSheet={setSelectedSheet}
                        companionNotesRelPath={companionNotesRelPath()}
                        companionNotesContent={companionNotesQuery.data()?.content}
                        notesEditing={notesEditing()}
                        notesDraft={notesDraft()}
                        onStartNotesEdit={() => {
                          setNotesDraft(
                            companionNotesQuery.data()?.content ??
                              `# ${f().name} Notes\n\n- [p.${pdfPageAnchor()}] Key takeaway\n`,
                          );
                          setNotesEditing(true);
                        }}
                        onCancelNotesEdit={() => setNotesEditing(false)}
                        onChangeNotesDraft={setNotesDraft}
                        onSaveCompanionNotes={() => void saveCompanionNotes()}
                        onOpenLink={(target) => void openProjectLinkTarget(target)}
                      />
                    </Match>
                  </Switch>
                </div>

                <Show when={outlineOpen() && outlineHeadings().length > 0}>
                  <aside class="project-outline-rail" aria-label={t('desktop.projects.outlineToc')}>
                    <div class="project-rail-section-label">{t('desktop.projects.outlineToc')}</div>
                    <For each={outlineHeadings()}>
                      {(h) => (
                        <button
                          type="button"
                          class="project-outline-item"
                          style={{ 'padding-left': `${(h.level - 1) * 10 + 8}px` }}
                          onClick={() => {
                            setScrollLine(h.line);
                            if (docMode() === 'read' && canEditCurrentFile()) startEdit('live_preview');
                          }}
                        >
                          {h.text}
                        </button>
                      )}
                    </For>
                  </aside>
                </Show>
              </div>
            )}
          </Show>
        </Show>
      </div>

      <Show when={conflictState()}>
        {(conflict) => (
          <ProjectConflictModal
            relPath={props.selection.relPath}
            diskContent={conflict().diskContent}
            localContent={conflict().localContent}
            busy={saving()}
            onReloadDisk={() => {
              setEditDraft(conflict().diskContent);
              setDirty(false);
              setConflictState(undefined);
              fileQuery.refresh();
            }}
            onOverwriteDisk={() => void saveTextEdit(conflict().diskSha256, false)}
            onSaveCopy={() => void saveConflictCopy()}
            onClose={() => setConflictState(undefined)}
          />
        )}
      </Show>

      <Show when={pendingNav() !== undefined}>
        <Modal title={t('desktop.projects.unsavedTitle')} onClose={() => setPendingNav(undefined)}>
          <p>{t('desktop.projects.unsavedDesc')}</p>
          <div class="project-modal-actions">
            <Action onClick={() => setPendingNav(undefined)}>{t('desktop.projects.unsavedStay')}</Action>
            <Action
              onClick={() => {
                const target = pendingNav();
                setPendingNav(undefined);
                clearLocalDraft();
                setDirty(false);
                setCsvDirty(false);
                props.onDirtyChange?.(false);
                props.onSelectEntry(target ?? undefined);
              }}
            >
              {t('desktop.projects.unsavedDiscard')}
            </Action>
            <button
              type="button"
              class="project-neutral-cta"
              onClick={() => {
                const target = pendingNav();
                setPendingNav(undefined);
                const isCsvTableEdit = csvDirty() && !rawCsvMode();
                void (isCsvTableEdit ? saveCsvEdit() : saveTextEdit(undefined, true)).then((ok) => {
                  if (ok) {
                    props.onDirtyChange?.(false);
                    props.onSelectEntry(target ?? undefined);
                  }
                });
              }}
            >
              {t('desktop.projects.unsavedSaveAndLeave')}
            </button>
          </div>
        </Modal>
      </Show>
    </section>
  );
}
