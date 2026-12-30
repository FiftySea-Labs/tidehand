import { createSignal } from 'solid-js';
import { it, afterEach, vi, expect } from 'vitest';
import {
  createProjectWorkspace,
  captureWorkspace,
  parseWorkspace,
  workspaceKey,
} from '../../src/renderer/features/projects/project-workspace';
import { useProjectTabs } from '../../src/renderer/features/projects/useProjectTabs';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';
import type { ProjectActiveSelection } from '../../src/renderer/features/projects/live-types';

const key = workspaceKey('p', 'local', 'local', 0);
const location = { anchor: 23, head: 23, scroll: 72, innerScroll: 8 };
const saved = {
  tabs: [
    { kind: 'file', relPath: 'a.md', location },
    { kind: 'file', relPath: 'b.md' },
    { kind: 'file', relPath: 'missing.md' },
  ],
  recent: ['a.md', 'b.md'],
  active: 'a.md',
  secondary: 'b.md',
};
let view: RenderedView | undefined;
afterEach(() => {
  view?.unmount();
  view = undefined;
  sessionStorage.clear();
  localStorage.clear();
  window.location.hash = '';
});
function mount(verify?: (path: string) => Promise<boolean>) {
  let tabs!: ReturnType<typeof useProjectTabs>;
  let workspace!: ReturnType<typeof createProjectWorkspace>;
  const [selection, setSelection] = createSignal<ProjectActiveSelection>();
  const [locked, setLocked] = createSignal(false);
  const resolve = vi.fn(async ({ query }: Record<string, unknown> = {}) => {
    const relPath = String(query);
    return {
      found: verify ? await verify(relPath) : relPath !== 'missing.md',
      entryKind: 'file',
      relPath,
      source: 'project_exact',
    };
  });
  function Probe() {
    tabs = useProjectTabs();
    workspace = createProjectWorkspace({
      id: () => 'p',
      locked,
      selection,
      tabs,
      open: setSelection,
      session: vi.fn(),
      restore: setSelection,
      blocked: () => false,
    });
    return <span>{selection()?.relPath}</span>;
  }
  view = renderWithProviders(() => <Probe />, { handlers: { 'projects.files.resolve': resolve } });
  return {
    get tabs() {
      return tabs;
    },
    get workspace() {
      return workspace;
    },
    selection,
    setSelection,
    resolve,
    setLocked,
  };
}
it('only stores relative locations, no draft body or untrusted keys', () => {
  const snapshot = parseWorkspace(
    JSON.stringify({
      ...saved,
      tabs: [
        { ...saved.tabs[0], draft: 'secret' },
        { kind: 'file', relPath: '../outside' },
      ],
    }),
  );
  expect(snapshot?.tabs).toEqual([saved.tabs[0]]);
  expect(workspaceKey('p', 'host', 'a', 1)).not.toBe(workspaceKey('p', 'host', 'b', 1));
  expect(workspaceKey('p', 'host', 'a', 1)).not.toBe(workspaceKey('p', 'host', 'a', 2));
});
it('restores verified tabs and split view, remembers cursor, and allows disabling', async () => {
  localStorage.setItem(key, JSON.stringify(saved));
  const probe = mount();
  await vi.waitFor(() => expect(probe.selection()?.relPath).toBe('a.md'));
  expect(probe.tabs.secondarySelection()?.relPath).toBe('b.md');
  expect(probe.tabs.memory.read('a.md')).toEqual(location);
  expect(captureWorkspace(probe.tabs, probe.selection()).tabs.map((t) => t.relPath)).toEqual(['a.md', 'b.md']);
  probe.workspace.toggle();
  await flushUi();
  expect(localStorage.getItem(key)).toBeNull();
  expect(sessionStorage.getItem(key)).toBeNull();
});
it('does not overwrite navigation or reapply a delayed result after locking', async () => {
  localStorage.setItem(key, JSON.stringify(saved));
  let release!: (ok: boolean) => void;
  const result = new Promise<boolean>((r) => {
    release = r;
  });
  const probe = mount(() => result);
  await vi.waitFor(() => expect(probe.resolve).toHaveBeenCalled());
  probe.setSelection({ kind: 'file', relPath: 'other.md' });
  probe.setLocked(true);
  await flushUi();
  release(true);
  await flushUi();
  expect(probe.selection()?.relPath).toBe('other.md');
  expect(probe.tabs.tabs()).toEqual([]);
});
it('an explicit file wins over the last active tab', async () => {
  window.history.replaceState(null, '', '#/projects/p?file=c.md');
  localStorage.setItem(key, JSON.stringify(saved));
  const probe = mount();
  await vi.waitFor(() => expect(probe.selection()?.relPath).toBe('c.md'));
  expect(probe.resolve).not.toHaveBeenCalled();
});

it('clearing the workspace does not rewrite the old snapshot on exit', async () => {
  localStorage.setItem(key, JSON.stringify(saved));
  const probe = mount();
  await vi.waitFor(() => expect(probe.selection()?.relPath).toBe('a.md'));
  probe.workspace.clear();
  window.dispatchEvent(new Event('pagehide'));
  expect(localStorage.getItem(key)).toBeNull();
  expect(sessionStorage.getItem(key)).toBeNull();
});

it('does not open a file on a different host while the new window starts', async () => {
  window.history.replaceState(null, '', '#/projects/p?file=notes.md&host=another');
  const state = mount();
  await flushUi();
  expect(state.selection()).toBeUndefined();
  expect(window.location.hash).toBe('#/projects/p');
});

it('preserves the current host workspace when the new window target is rejected', async () => {
  localStorage.setItem(key, JSON.stringify(saved));
  window.history.replaceState(null, '', '#/projects/p?file=notes.md&host=another');
  const probe = mount();
  await flushUi();
  window.dispatchEvent(new Event('focus'));
  window.dispatchEvent(new Event('blur'));
  expect(probe.selection()?.relPath).not.toBe('notes.md');
  expect(JSON.parse(localStorage.getItem(key)!).tabs).toEqual(saved.tabs);
});
