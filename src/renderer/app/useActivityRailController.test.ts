import assert from 'node:assert/strict';
import test from 'node:test';
import { createRoot, createSignal } from 'solid-js';
import type { EntityKind } from './navigation';
import { useActivityRailController } from './useActivityRailController';

function createHarness(initial?: {
  parts?: string[];
  compact?: boolean;
  firstVisit?: boolean;
  dockedOpen?: boolean;
  projects?: { id: string }[];
  lastEntityRoute?: string;
}) {
  let dispose!: () => void;
  const navigated: string[] = [];
  let finishedIntro = false;

  const api = createRoot((d) => {
    dispose = d;
    const [parts, setParts] = createSignal<string[]>(initial?.parts ?? ['bots', 'bot-1']);
    const [compact, setCompact] = createSignal(initial?.compact ?? false);
    const [firstVisit, setFirstVisit] = createSignal(initial?.firstVisit ?? false);
    const [navOpen, setNavOpen] = createSignal(false);
    const [dockedOpen, setDockedOpen] = createSignal(initial?.dockedOpen ?? true);
    const [kind, setKind] = createSignal<EntityKind>('bots');
    const [projects, setProjects] = createSignal<{ id: string }[]>(initial?.projects ?? [{ id: 'proj-1' }]);
    let lastEntityRoute = initial?.lastEntityRoute ?? 'bots/bot-1';

    const page = () => parts()[0] ?? 'home';

    const rail = useActivityRailController({
      page,
      parts,
      firstVisit,
      firstVisitPending: () => false,
      compact,
      navigationOpen: navOpen,
      dockedSidebarOpen: dockedOpen,
      setDockedSidebarCollapsed: (collapsed) => setDockedOpen(!collapsed),
      toggleDockedSidebar: () => setDockedOpen((v) => !v),
      toggleCompactNavigation: () => setNavOpen((v) => !v),
      closeCompactNavigation: () => setNavOpen(false),
      onFinishFirstVisit: () => {
        finishedIntro = true;
        setFirstVisit(false);
      },
      getLastEntityRoute: () => lastEntityRoute,
      getLastNonInboxRoute: () => 'bots/bot-1',
      getLastBot: () => 'bot-1',
      getLastFlow: () => 'flow-1',
      getLastProject: () => 'proj-1',
      navigationBots: () => [{ id: 'bot-1' }],
      navigationFlows: () => [{ id: 'flow-1' }],
      activeProjects: projects,
      setKind,
      navigate: (path) => {
        navigated.push(path);
        const nextParts = path ? path.split('/').filter(Boolean) : [];
        setParts(nextParts);
        const { skipOverlayClose } = rail.onRouteChanged();
        if (!skipOverlayClose) setNavOpen(false);
      },
    });

    return {
      rail,
      navigated,
      dockedOpen,
      navOpen,
      kind,
      setParts,
      setCompact,
      setDockedOpen,
      setProjects,
      setLastEntityRoute: (r: string) => {
        lastEntityRoute = r;
      },
      didFinishIntro: () => finishedIntro,
    };
  });

  return { ...api, dispose };
}

test('projects/:id auto-collapses, collapses temporary override without mutating dockedSidebar, and Zen Mode leaves dockedSidebar intact', () => {
  const h = createHarness({ parts: ['projects', 'proj-1'], dockedOpen: true });
  try {
    // Auto-collapsed by default inside an active project.
    assert.equal(h.rail.listOpen(), false);
    assert.equal(h.dockedOpen(), true);

    // Expanding temporarily via toggle opens project list without touching dockedSidebar.
    h.rail.toggleList();
    assert.equal(h.rail.listOpen(), true);
    assert.equal(h.dockedOpen(), true);

    // Project file open calls collapseList(): collapses project override, NOT dockedSidebar!
    h.rail.collapseList();
    assert.equal(h.rail.listOpen(), false);
    assert.equal(h.dockedOpen(), true);

    // Entering and exiting Zen Mode hides rail cleanly without ever polluting dockedSidebar.
    const prevCollapsed = !h.rail.listOpen();
    h.rail.setZenModeActive(true);
    h.rail.setListCollapsed(true);
    assert.equal(h.rail.railHidden(), true);
    assert.equal(h.dockedOpen(), true);

    h.rail.setZenModeActive(false);
    h.rail.setListCollapsed(prevCollapsed);
    assert.equal(h.rail.railHidden(), false);
    assert.equal(h.dockedOpen(), true);
  } finally {
    h.dispose();
  }
});

test('compact standalone page toggle opens drawer without route effect closing it', () => {
  const h = createHarness({ parts: ['inbox'], compact: true, lastEntityRoute: 'bots/bot-1' });
  try {
    assert.equal(h.navOpen(), false);
    h.rail.toggleList();
    assert.deepEqual(h.navigated, ['bots/bot-1']);
    assert.equal(h.navOpen(), true);
  } finally {
    h.dispose();
  }
});

test('toggling list from hidden standalone page back to projects/:id opens project list override', () => {
  const h = createHarness({ parts: ['settings', 'overview'], lastEntityRoute: 'projects/proj-1', dockedOpen: true });
  try {
    assert.equal(h.rail.listOpen(), false);
    h.rail.toggleList();
    assert.deepEqual(h.navigated, ['projects/proj-1']);
    assert.equal(h.rail.listOpen(), true);
  } finally {
    h.dispose();
  }
});

test('clicking Projects rail icon with 0 projects expands empty Projects list even when docked sidebar was collapsed', () => {
  const h = createHarness({ parts: ['bots', 'bot-1'], dockedOpen: false, projects: [] });
  try {
    assert.equal(h.rail.listOpen(), false);
    h.rail.selectEntityDomain('projects');
    assert.deepEqual(h.navigated, ['projects']);
    assert.equal(h.dockedOpen(), true);
    assert.equal(h.rail.listOpen(), true);
  } finally {
    h.dispose();
  }
});

test('FirstVisit keeps primary rail visible, starts Context List collapsed, and lets toggle expand or domain click exit intro', () => {
  const h = createHarness({ parts: [], firstVisit: true, dockedOpen: true });
  try {
    assert.equal(h.rail.railHidden(), false);
    assert.equal(h.rail.listOpen(), false);
    h.rail.toggleList();
    assert.equal(h.rail.listOpen(), true);
    h.rail.selectEntityDomain('flows');
    assert.equal(h.didFinishIntro(), true);
    assert.deepEqual(h.navigated, ['flows/flow-1']);
  } finally {
    h.dispose();
  }
});
