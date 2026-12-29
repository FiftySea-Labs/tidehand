/**
 * Project-level command controller for Desktop `ProjectPage`:
 * - Today's Journal open/create (`projects.journal.openOrCreate` with v1 fallback)
 * - Quick note creation from `Cmd+P` search
 * - Keyboard shortcuts (`Cmd+Shift+D`, `Cmd+[`, `Cmd+]`, `Cmd+P`, `Cmd+Alt+F`, `Cmd+B`, `Cmd+.`)
 * - Global `Cmd+K` (`UnifiedSearchModal`) project action event bridge
 */

import { resolveProjectFileLinkCandidate } from '@tidehand/composer-kit';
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
}): Promise<void> {
  const clean = params.title.trim();
  if (!clean) return;
  try {
    const safeName = /\.(md|markdown)$/i.test(clean) ? clean : `${clean}.md`;
    const res = await invoke<{ relPath: string }>('projects.files.createEntry', {
      projectId: params.projectId,
      parentRelDir: params.defaultDir ?? '',
      name: safeName,
      kind: 'md',
      initialContent: `# ${clean.replace(/\.(md|markdown)$/i, '')}\n\n`,
      onExists: 'open_or_append',
    });
    params.onMutated();
    params.onSelectEntry({ kind: 'file', relPath: res.relPath });
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err));
  }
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
  openSearch: () => void;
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
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape' && params.zenMode()) {
          if (e.defaultPrevented || params.hasBlockingZenOverlay()) return;
          e.preventDefault();
          params.exitZenMode();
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
        if (key === 'p' || (e.shiftKey && key === 'f')) {
          e.preventDefault();
          params.openSearch();
          return;
        }
        if (key === 'b' && !e.shiftKey && !e.altKey && params.topTab() === 'home') {
          const target = e.target as HTMLElement | null;
          if (target?.tagName === 'TEXTAREA' || target?.tagName === 'INPUT' || target?.isContentEditable) return;
          e.preventDefault();
          params.toggleRail();
          return;
        }
        if (e.key === '.' && params.selection()) {
          e.preventDefault();
          params.cycleChatMode();
        }
      };

      const onCmd = (ev: Event) => {
        const detail = (ev as CustomEvent<ProjectCommandEventDetail>).detail;
        if (!detail || (detail.projectId && detail.projectId !== pid)) return;
        if (detail.action === 'open_today_journal') {
          if (params.dailyJournalEnabled()) params.openTodayJournal();
        } else if (detail.action === 'toggle_zen') params.toggleZenMode();
        else if (detail.action === 'open_tasks_tags') params.openTasksTags();
        else if (detail.action === 'open_search') params.openSearch();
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
