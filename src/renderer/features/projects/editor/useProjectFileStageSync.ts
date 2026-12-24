import { createEffect } from 'solid-js';
import type { ProjectFsDeltaEvent } from '../../../../shared/projects';
import type { ProjectActiveSelection, ProjectFileReadResult } from '../live-types';
import { checkExternalFileConflict } from './projectReadingActions';

export interface ExternalConflictState {
  relPath: string;
  diskContent: string;
  diskSha256: string;
  showDiff: boolean;
}

/**
 * Keeps an open project directory or file hot-synced with host filesystem delta events,
 * surfacing a non-destructive external conflict banner when unsaved local edits diverge.
 */
export function useProjectFileStageFsSync(params: {
  projectId: () => string;
  selection: () => ProjectActiveSelection;
  lastFsDelta: () => { seq: number; event: ProjectFsDeltaEvent } | undefined;
  file: () => ProjectFileReadResult | undefined;
  dirty: () => boolean;
  csvDirty: () => boolean;
  keptDraftBaseSha256: () => string | undefined;
  companionNotesRelPath: () => string | undefined;
  companionNotesEditing: () => boolean;
  refreshDir: () => void;
  refreshFile: () => void;
  refreshSpreadsheet?: () => void;
  refreshCompanionNotes: () => void;
  shouldRefreshHtmlForDelta: (relPaths: readonly string[]) => boolean;
  refreshHtml: () => void;
  setExternalConflict: (
    updater: (prev: ExternalConflictState | undefined) => ExternalConflictState | undefined,
  ) => void;
}) {
  createEffect(
    () => params.lastFsDelta(),
    (deltaState) => {
      if (!deltaState) return;
      const ev = deltaState.event;
      if (ev.projectId !== params.projectId()) return;
      if (ev.transcribeProgress && ev.relPaths.length === 0 && !ev.fullRefresh) return;
      const sel = params.selection();
      if (sel.kind === 'dir') {
        params.refreshDir();
        return;
      }
      const openRel = sel.relPath;
      const notesRel = params.companionNotesRelPath();
      const fileTouched = ev.fullRefresh || ev.relPaths.includes(openRel);
      const notesTouched = Boolean(notesRel && (ev.fullRefresh || ev.relPaths.includes(notesRel)));
      if (notesTouched && !params.companionNotesEditing()) {
        params.refreshCompanionNotes();
        params.refreshFile();
      }
      if (!fileTouched) {
        if (!params.dirty() && params.shouldRefreshHtmlForDelta(ev.relPaths)) {
          params.refreshHtml();
        }
        return;
      }
      if (!params.dirty() && !params.csvDirty()) {
        params.refreshFile();
        params.refreshSpreadsheet?.();
        params.refreshHtml();
        return;
      }
      let cancelled = false;
      void checkExternalFileConflict({
        projectId: params.projectId(),
        relPath: openRel,
        knownSha256: params.keptDraftBaseSha256() ?? params.file()?.sha256 ?? '',
      })
        .then((conflict) => {
          if (cancelled || !conflict || params.selection().relPath !== openRel) return;
          params.setExternalConflict((prev) => ({
            relPath: openRel,
            ...conflict,
            showDiff: prev?.showDiff ?? false,
          }));
        })
        .catch(() => {
          // Ignore transient read errors while external editors are mid-save.
        });
      return () => {
        cancelled = true;
      };
    },
  );
}
