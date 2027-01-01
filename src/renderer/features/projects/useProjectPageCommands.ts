/**
 * Project-level command controller for Desktop `ProjectPage`:
 * - Today's Journal open/create (`projects.journal.openOrCreate` with v1 fallback)
 * - Quick note creation from `Cmd+P` search
 * - Keyboard shortcuts (`Cmd+Shift+D`, `Cmd+[`, `Cmd+]`, `Cmd+P`, `Cmd+Alt+F`, `Cmd+B`, `Cmd+.`)
 * - Global `Cmd+K` (`UnifiedSearchModal`) project action event bridge
 */

import { resolveProjectFileLinkCandidate } from '@tidehand/composer-kit';
import { matchesAppShortcut, PROJECT_SHORTCUTS, type ProjectShortcutId } from '../../app/shortcuts';
import { requestTree } from './project-directory-shortcuts';
import { noteTarget } from './project-entry-navigation';
import { invoke } from '../../app/host';
import { createKeyedEffect } from '../../ui/reactivity';
import { toast } from '../../ui/toast';
import type {
  ProjectActiveSelection,
  ProjectDetailResponse,
  ProjectListDirResponse,
  ProjectRecord,
  ProjectTopTab,
} from './live-types';

export async function openProjectLocalPathDesktop(params: {
  project: ProjectRecord;
  folderLabel?: string;
  activeSessionId?: string;
  rawPath: string;
  senderBotId?: string;
  onAmbiguous: (pick: {
    queryName: string;
    candidates: Array<{ displayPath: string; relativePath: string }>;
    lineStart?: number;
    lineEnd?: number;
  }) => void;
  onJump: (sel: ProjectActiveSelection, lineStart?: number, lineEnd?: number) => void;
  onOutsideFallback: (rawPath: string, senderBotId?: string) => Promise<boolean>;
}): Promise<boolean> {
  const { project, rawPath, senderBotId } = params;
  try {
    const resolved = await invoke<{
      found: boolean;
      relPath?: string;
      entryKind?: 'file' | 'directory';
      ambiguous?: boolean;
      candidates?: Array<{ displayPath: string; relativePath: string }>;
      lineStart?: number;
      lineEnd?: number;
    }>('projects.files.resolve', {
      projectId: project.id,
      query: rawPath,
      ...(params.activeSessionId ? { sessionId: params.activeSessionId } : {}),
    });
    if (resolved.ambiguous && resolved.candidates && resolved.candidates.length > 0) {
      params.onAmbiguous({
        queryName: rawPath.split(/[\\/]/).filter(Boolean).pop() ?? rawPath,
        candidates: resolved.candidates,
        lineStart: resolved.lineStart,
        lineEnd: resolved.lineEnd,
      });
      return true;
    }
    if (resolved.found && typeof resolved.relPath === 'string') {
      params.onJump(
        { kind: resolved.entryKind === 'directory' ? 'dir' : 'file', relPath: resolved.relPath },
        resolved.lineStart,
        resolved.lineEnd,
      );
      return true;
    }
  } catch {
    const candidate = resolveProjectFileLinkCandidate({
      rawPath,
      projectRootPath: typeof project.rootPath === 'string' ? project.rootPath : undefined,
      folderLabel: typeof params.folderLabel === 'string' ? params.folderLabel : undefined,
    });
    if (candidate) {
      const tryOpenDir = async (relDir: string): Promise<boolean> => {
        try {
          const res = await invoke<ProjectListDirResponse>('projects.files.listDir', {
            projectId: project.id,
            relDir,
          });
          params.onJump({ kind: 'dir', relPath: res.relDir ?? relDir });
          return true;
        } catch {
          return false;
        }
      };
      if (candidate.isExplicitDir || !candidate.relPath) {
        if (await tryOpenDir(candidate.relPath)) return true;
      } else {
        try {
          const res = await invoke<{ relPath?: string }>('projects.files.read', {
            projectId: project.id,
            relPath: candidate.relPath,
          });
          const resolvedRel = typeof res?.relPath === 'string' && res.relPath ? res.relPath : candidate.relPath;
          params.onJump({ kind: 'file', relPath: resolvedRel }, candidate.lineNumber, candidate.lineEnd);
          return true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err ?? '');
          const lastSeg = candidate.relPath.split('/').pop() ?? '';
          if (
            /INVALID_FIELD|Path is not a file|INVALID_DIRECTORY|EISDIR|IS_A_DIRECTORY|NOT_A_FILE/i.test(msg) ||
            (lastSeg && !lastSeg.includes('.'))
          ) {
            if (await tryOpenDir(candidate.relPath)) return true;
          }
        }
      }
    }
  }
  return params.onOutsideFallback(rawPath, senderBotId);
}

export const PROJECT_COMMAND_EVENT = 'tidehand:project-command';

export type ProjectCommandEventDetail =
  | { action: 'open_today_journal'; projectId?: string }
  | { action: 'toggle_zen'; projectId?: string }
  | { action: 'open_tasks_tags'; projectId?: string }
  | { action: ProjectShortcutId; projectId?: string }
  | { action: 'open_search'; projectId?: string };

export function dispatchProjectCommand(detail: ProjectCommandEventDetail): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<ProjectCommandEventDetail>(PROJECT_COMMAND_EVENT, { detail }));
}

export async function openOrCreateTodayJournalDesktop(params: {
  projectId: string;
  detail?: ProjectDetailResponse;
  supportsV10: boolean;
  canWrite: boolean;
  onSelectEntry: (sel: ProjectActiveSelection) => void;
  onMutated: () => void;
}): Promise<void> {
  if (!params.canWrite) return;
  try {
    if (params.supportsV10) {
      const res = await invoke<{ relPath: string }>('projects.journal.openOrCreate', {
        projectId: params.projectId,
      });
      params.onMutated();
      params.onSelectEntry({ kind: 'file', relPath: res.relPath });
      return;
    }
    const now = new Date();
    const yyyy = String(now.getFullYear());
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const iso = `${yyyy}-${mm}-${dd}`;
    const tpl = params.detail?.manifest?.dailyNote?.pathTemplate || '01-Daily/{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md';
    const rel = tpl
      .replaceAll('{{YYYY}}', yyyy)
      .replaceAll('{{YYYY-MM}}', `${yyyy}-${mm}`)
      .replaceAll('{{YYYY-MM-DD}}', iso)
      .replaceAll('{{date}}', iso)
      .replaceAll('{{MM}}', mm)
      .replaceAll('{{DD}}', dd)
      .replace(/^\/+/, '');
    const slash = rel.lastIndexOf('/');
    const res = await invoke<{ relPath: string }>('projects.files.createEntry', {
      projectId: params.projectId,
      parentRelDir: slash > 0 ? rel.slice(0, slash) : '',
      name: slash >= 0 ? rel.slice(slash + 1) : rel,
      kind: 'md',
      initialContent: `---\ndate: ${iso}\ntags:\n  - journal\n---\n\n# ${iso}\n\n`,
      onExists: 'open_or_append',
    });
    params.onMutated();
    params.onSelectEntry({ kind: 'file', relPath: res.relPath });
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err));
  }
}

export async function createNoteFromSearchDesktop(params: {
  projectId: string;
  title: string;
  defaultDir?: string;
  onSelectEntry: (sel: ProjectActiveSelection) => void;
  onMutated: () => void;
}): Promise<boolean> {
  const target = noteTarget(params.title, params.defaultDir);
  if (!target) return false;
  const res = await invoke<{ relPath: string }>('projects.files.createEntry', {
    projectId: params.projectId,
    parentRelDir: target.directory,
    name: target.name,
    kind: 'md',
  });
  params.onMutated();
  params.onSelectEntry({ kind: 'file', relPath: res.relPath });
  return true;
}

export async function resolveProjectPdfByNameDesktop(params: {
  projectId: string;
  fileName: string;
  currentSelection?: ProjectActiveSelection;
}): Promise<string | undefined> {
  const cleanTarget = params.fileName.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  const targetLower = cleanTarget.toLowerCase();
  const targetBase = cleanTarget.split('/').pop()?.toLowerCase() ?? targetLower;

  const curSel = params.currentSelection;
  if (curSel?.kind === 'file' && curSel.relPath.toLowerCase().endsWith('.pdf')) {
    const curBase = curSel.relPath.split('/').pop()?.toLowerCase();
    if (curSel.relPath.toLowerCase() === targetLower || curBase === targetBase) {
      return curSel.relPath;
    }
  }

  const queue: Array<{ relDir: string; depth: number }> = [{ relDir: '', depth: 0 }];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const next = queue.shift()!;
    if (visited.has(next.relDir)) continue;
    visited.add(next.relDir);
    try {
      const res = await invoke<ProjectListDirResponse>('projects.files.listDir', {
        projectId: params.projectId,
        relDir: next.relDir,
      });
      for (const entry of res.entries ?? []) {
        if (entry.kind === 'file' && entry.ext.toLowerCase() === '.pdf') {
          if (entry.relPath.toLowerCase() === targetLower || entry.name.toLowerCase() === targetBase) {
            return entry.relPath;
          }
        } else if (entry.kind === 'dir' && next.depth < 3) {
          queue.push({ relDir: entry.relPath, depth: next.depth + 1 });
        }
      }
    } catch {
      // Ignore unreadable or restricted subdirectories.
    }
  }
  return undefined;
}

export function attachProjectPageShortcutsAndCommands(params: {
  projectId: () => string;
  topTab: () => ProjectTopTab;
  selection: () => ProjectActiveSelection | undefined;
  zenMode: () => boolean;
  dailyJournalEnabled: () => boolean;
  hasBlockingZenOverlay: () => boolean;
  exitZenMode: () => void;
  toggleZenMode: () => void;
  openSearch: (mode?: 'quick' | 'body' | 'all') => void;
  recent: () => ProjectActiveSelection[];
  closed: () => ProjectActiveSelection[];
  select: (entry: ProjectActiveSelection) => void;
  locked: () => boolean;
  home: () => void;
  toggleRail: () => void;
  cycleChatMode: () => void;
  openTodayJournal: () => void;
  openTasksTags: () => void;
  goBack: () => void;
  goForward: () => void;
}) {
  createKeyedEffect(
    params.projectId,
    (pid) => {
      const run = (id: ProjectShortcutId) => {
        if (params.locked()) return;
        if (id === 'projectQuickOpen' || id === 'projectSearchBody') {
          params.openSearch(id === 'projectQuickOpen' ? 'quick' : 'body');
          return;
        }
        params.home();
        if (id === 'projectPrevious' || id === 'projectReopen') {
          const items = id === 'projectPrevious' ? params.recent() : params.closed();
          const entry = items.find((item) => item.kind === 'file' && item.relPath !== params.selection()?.relPath);
          if (entry) params.select(entry);
          return;
        }
        requestAnimationFrame(() => {
          if (params.projectId() !== pid || params.locked()) return;
          if (id === 'projectDuplicate' || id === 'projectClipboard') {
            requestTree({ projectId: pid, path: '', action: id });
            return;
          }
          requestTree({
            projectId: pid,
            path: '',
            action: id === 'projectChoose' ? 'choose' : id === 'projectWorksets' ? 'worksets' : 'markdown',
          });
        });
      };
      const onKey = (e: KeyboardEvent) => {
        if (
          e.isComposing ||
          e.keyCode === 229 ||
          e.defaultPrevented ||
          e.repeat ||
          params.locked() ||
          document.body.dataset.shortcutRecording ||
          (e.target instanceof Element && e.target.closest('.xterm, [role=dialog],dialog'))
        )
          return;
        if (e.key === 'Escape' && params.zenMode()) {
          if (e.defaultPrevented || params.hasBlockingZenOverlay()) return;
          e.preventDefault();
          params.exitZenMode();
          return;
        }
        if (params.hasBlockingZenOverlay()) return;
        const command = PROJECT_SHORTCUTS.find((item) => matchesAppShortcut(e, item.id));
        if (command) {
          e.preventDefault();
          run(command.id);
          return;
        }
        if (!(e.metaKey || e.ctrlKey)) return;
        const key = e.key.toLowerCase();
        if (e.shiftKey && !e.altKey && key === 'd' && params.dailyJournalEnabled()) {
          e.preventDefault();
          params.openTodayJournal();
          return;
        }
        if (!e.shiftKey && !e.altKey && (e.key === '[' || e.key === ']')) {
          const target = e.target as HTMLElement | null;
          if (target?.tagName === 'TEXTAREA' || target?.tagName === 'INPUT' || target?.isContentEditable) return;
          e.preventDefault();
          if (e.key === '[') params.goBack();
          else params.goForward();
          return;
        }
        if (
          e.altKey &&
          !e.shiftKey &&
          (e.code === 'KeyF' || key === 'f') &&
          params.topTab() === 'home' &&
          params.selection()
        ) {
          e.preventDefault();
          params.toggleZenMode();
          return;
        }
        if (key === 'b' && !e.shiftKey && !e.altKey && params.topTab() === 'home') {
          const target = e.target as HTMLElement | null;
          if (target?.tagName === 'TEXTAREA' || target?.tagName === 'INPUT' || target?.isContentEditable) return;
          e.preventDefault();
          params.toggleRail();
          return;
        }
        if (e.key === '.' && params.topTab() === 'home' && !params.zenMode() && params.selection()) {
          e.preventDefault();
          params.cycleChatMode();
        }
      };

      const onCmd = (ev: Event) => {
        const detail = (ev as CustomEvent<ProjectCommandEventDetail>).detail;
        if (!detail || params.locked() || (detail.projectId && detail.projectId !== pid)) return;
        if (detail.action === 'open_today_journal') {
          if (params.dailyJournalEnabled()) params.openTodayJournal();
        } else if (detail.action === 'toggle_zen') params.toggleZenMode();
        else if (detail.action === 'open_tasks_tags') params.openTasksTags();
        else if (detail.action === 'open_search') params.openSearch();
        else run(detail.action);
      };

      window.addEventListener('keydown', onKey);
      window.addEventListener(PROJECT_COMMAND_EVENT, onCmd);
      return () => {
        window.removeEventListener('keydown', onKey);
        window.removeEventListener(PROJECT_COMMAND_EVENT, onCmd);
      };
    },
    { skipInitial: false },
  );
}
