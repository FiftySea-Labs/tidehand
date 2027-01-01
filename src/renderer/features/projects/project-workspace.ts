import { createEffect, createSignal, untrack } from 'solid-js';
import { invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { createKeyedEffect } from '../../ui/reactivity';
import { toast } from '../../ui/toast';
import { isIndependentDraftWindow, startIndependentDraftWindow } from './editor/projectDraftStore';
import { consumeProjectHashParams } from './editor/projectHashParams';
import type { ProjectActiveSelection as Entry } from './live-types';
import { validDirectory } from './project-entry-navigation';
import type { DocumentLocation } from './projectDocumentState';
import type { useProjectTabs } from './useProjectTabs';

type TabState = ReturnType<typeof useProjectTabs>;
type SavedEntry = { kind: 'file' | 'dir'; relPath: string; location?: DocumentLocation };
type Snapshot = { tabs: SavedEntry[]; recent: string[]; active?: string; secondary?: string };

export function workspaceKey(projectId: string, hostId: string, principalId: string, aclVersion: number) {
  return JSON.stringify(['tidehand.open-project.v1', hostId, principalId, aclVersion, projectId]);
}

export function parseWorkspace(raw: string | null): Snapshot | undefined {
  if (!raw) return;
  try {
    const saved = JSON.parse(raw);
    if (!Array.isArray(saved?.tabs) || !Array.isArray(saved.recent)) return;
    const tabs: SavedEntry[] = [];
    for (const item of saved.tabs.slice(0, 60)) {
      if (
        !item ||
        (item.kind !== 'file' && item.kind !== 'dir') ||
        typeof item.relPath !== 'string' ||
        !item.relPath ||
        !validDirectory(item.relPath) ||
        item.relPath.length > 600 ||
        tabs.some((row) => row.relPath === item.relPath)
      )
        continue;
      const tab: SavedEntry = { kind: item.kind, relPath: item.relPath };
      if (item.location) {
        const { anchor, head, scroll, innerScroll } = item.location;
        if (
          [anchor, head].every((n) => Number.isSafeInteger(n) && n >= 0) &&
          [scroll, innerScroll].every((n) => Number.isFinite(n) && n >= 0)
        )
          tab.location = { anchor, head, scroll, innerScroll };
      }
      tabs.push(tab);
    }
    const known = (p: unknown): p is string => typeof p === 'string' && tabs.some((entry) => entry.relPath === p);
    return {
      tabs,
      recent: [...new Set<string>(saved.recent.filter(known))],
      active: known(saved.active) ? saved.active : undefined,
      secondary: known(saved.secondary) ? saved.secondary : undefined,
    };
  } catch {
    return;
  }
}

export function captureWorkspace(state: TabState, selection?: Entry): Snapshot {
  const tabs = state
    .tabs()
    .filter((row) => row.relPath)
    .map(({ kind, relPath }) => ({ kind, relPath, location: state.memory.snapshot(relPath) }));
  const paths = new Set(tabs.map((tab) => tab.relPath));
  return {
    tabs,
    recent: state
      .recentEntries()
      .map((row) => row.relPath)
      .filter((path) => paths.has(path)),
    active: selection?.relPath,
    secondary: state.secondarySelection()?.relPath,
  };
}

export async function verifyWorkspace(projectId: string, snapshot: Snapshot, current: () => boolean) {
  const ok = new Set<string>();
  const pending = [...snapshot.tabs];
  let failed = false;
  async function verify() {
    while (current() && pending.length) {
      const tab = pending.shift()!;
      try {
        const result = await invoke<{ found: boolean; relPath?: string; source?: string; entryKind?: string }>(
          'projects.files.resolve',
          { projectId, query: tab.relPath },
        );
        if (
          result.found &&
          result.relPath === tab.relPath &&
          result.source === 'project_exact' &&
          (result.entryKind === 'directory') === (tab.kind === 'dir')
        )
          ok.add(tab.relPath);
      } catch {
        failed = true;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, pending.length) }, verify));
  if (!current() || failed) return;
  const tabs = snapshot.tabs.filter((row) => ok.has(row.relPath));
  const order = [...new Set([...snapshot.recent.filter((path) => ok.has(path)), ...tabs.map((row) => row.relPath)])];
  const entries = tabs.map(({ kind, relPath }) => ({ kind, relPath }));
  const active =
    entries.find((tab) => tab.relPath === snapshot.active) ?? entries.find((tab) => tab.relPath === order[0]);
  const secondary = entries.find((tab) => tab.kind === 'file' && tab !== active && tab.relPath === snapshot.secondary);
  return { tabs, entries, order, active, secondary };
}

export function createProjectWorkspace(options: {
  id: () => string;
  locked: () => boolean;
  selection: () => Entry | undefined;
  tabs: TabState;
  open: (entry: Entry) => void;
  session: (id: string) => void;
  openSettings?: () => void;
  restore: (entry: Entry, secondary?: Entry) => void;
  blocked: () => boolean;
}) {
  const remote = useRemoteContext();
  const { t } = usePreferences();
  const [enabled, setEnabled] = createSignal(true);
  const key = () => {
    const host = remote.activeHost();
    if (options.locked() || (host && !host.effectiveAcl?.principalId)) return '';
    return workspaceKey(
      options.id(),
      host?.hostId ?? 'local',
      host?.effectiveAcl?.principalId ?? 'local',
      host?.effectiveAcl?.aclVersion ?? 0,
    );
  };
  const [readyScope, setReadyScope] = createSignal<string>();
  let checkpoint = () => {};
  let cancel = () => {};
  let lastWarning = '';
  const warn = (scope: string) => {
    if (lastWarning !== scope) {
      lastWarning = scope;
      toast.error(t('desktop.projects.workspaceFailure'));
    }
  };
  function clear() {
    const scope = key();
    if (!scope) return;
    cancel();
    try {
      sessionStorage.removeItem(scope);
      localStorage.removeItem(scope);
    } catch {
      warn(scope);
    }
  }
  function toggle() {
    const scope = key();
    if (!scope) return;
    const next = !enabled();
    if (!next) clear();
    try {
      if (next) localStorage.removeItem(scope + ':off');
      else localStorage.setItem(scope + ':off', '1');
      setEnabled(next);
    } catch {
      warn(scope);
    }
  }
  createKeyedEffect(
    key,
    (scope) => {
      setReadyScope(undefined);
      if (!scope) return;
      const id = options.id();
      let alive = true,
        interacted = false,
        ready = false;
      let canPublish = document.hasFocus();
      let rejectedTarget = false;
      const interrupt = () => {
        interacted = true;
      };
      let cleared = false;
      cancel = () => {
        cleared = true;
        interrupt();
      };
      const startRemembering = () => {
        cleared = false;
        interrupt();
      };
      const applyHash = () => {
        const target = consumeProjectHashParams(id);
        if (!target) return;
        // Only interrupt saved-tab restoration when the deep link overrides the active file/session/host.
        // Pure `?settings=1` must open Project Settings while keeping the project's saved workspace tabs intact.
        const overridesWorkspace = Boolean(target.file || target.sessionId || target.hostId !== undefined);
        if (overridesWorkspace) interrupt();
        if (target.hostId !== undefined && target.file) startIndependentDraftWindow();
        rejectedTarget = target.hostId !== undefined && target.hostId !== (remote.activeHost()?.hostId ?? 'local');
        if (rejectedTarget) {
          toast.error(t('desktop.projects.wrongFileHost'));
          return;
        }
        if (target.file) options.open({ kind: 'file', relPath: target.file });
        if (target.sessionId) options.session(target.sessionId);
        if (target.openSettings) options.openSettings?.();
      };
      applyHash();
      let disabled = false;
      let saved: Snapshot | undefined;
      try {
        disabled = localStorage.getItem(scope + ':off') === '1';
        if (!disabled && !interacted) {
          const prior =
            sessionStorage.getItem(scope) ?? (isIndependentDraftWindow() ? null : localStorage.getItem(scope));
          saved = parseWorkspace(prior);
        }
      } catch {
        warn(scope);
      }
      setEnabled(!disabled);
      const current = () => alive && scope === key() && !interacted && !options.selection() && !options.blocked();
      const save = () => {
        if (!alive || scope !== key() || !ready || !enabled() || cleared || rejectedTarget) return;
        try {
          if (localStorage.getItem(scope + ':off')) return;
          const snapshot = captureWorkspace(options.tabs, options.selection());
          if (!snapshot.tabs.length && !interacted && saved?.tabs.length) return;
          const raw = JSON.stringify(snapshot);
          sessionStorage.setItem(scope, raw);
          if (canPublish && !isIndependentDraftWindow()) localStorage.setItem(scope, raw);
        } catch {
          warn(scope);
        }
      };
      checkpoint = save;
      const focus = () => {
        canPublish = true;
      };
      const blur = () => {
        save();
        canPublish = false;
      };
      const invalidated = (e: StorageEvent) => {
        if (e.key === scope + ':off' || (e.key === scope && e.newValue === null)) {
          sessionStorage.removeItem(scope);
          if (e.key === scope + ':off') setEnabled(!e.newValue);
          cancel();
        }
      };
      window.addEventListener('hashchange', applyHash);
      window.addEventListener('storage', invalidated);
      window.addEventListener('keydown', startRemembering, true);
      window.addEventListener('pointerdown', startRemembering, true);
      window.addEventListener('pagehide', save);
      window.addEventListener('focus', focus);
      window.addEventListener('blur', blur);
      const load = async () => {
        await Promise.resolve();
        if (!saved?.tabs.length || !current()) return;
        const verified = await verifyWorkspace(id, saved, current);
        if (!verified || !current() || !verified.active) return;
        for (const row of verified.tabs) if (row.location) options.tabs.memory.restore(row.relPath, row.location);
        options.tabs.restore(verified.entries, verified.order, verified.active, verified.secondary);
        options.restore(verified.active, verified.secondary);
      };
      void load().finally(() => {
        if (alive && scope === key()) {
          ready = true;
          setReadyScope(scope);
        }
      });
      return () => {
        save();
        alive = false;
        window.removeEventListener('hashchange', applyHash);
        window.removeEventListener('storage', invalidated);
        window.removeEventListener('keydown', startRemembering, true);
        window.removeEventListener('pointerdown', startRemembering, true);
        window.removeEventListener('pagehide', save);
        window.removeEventListener('focus', focus);
        window.removeEventListener('blur', blur);
      };
    },
    { skipInitial: false },
  );
  createEffect(
    () => [options.selection(), options.tabs.tabs(), options.tabs.secondarySelection(), enabled()] as const,
    () => {
      queueMicrotask(() => untrack(() => checkpoint()));
    },
  );
  return { enabled, clear, toggle, key, ready: () => !!key() && readyScope() === key() };
}
