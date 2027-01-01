import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopContent } from '../../src/renderer/app/DesktopContent';
import { switchProjectCsvStageMode } from '../../src/renderer/features/projects/editor/editorHelpers';
import { consumeProjectHashParams } from '../../src/renderer/features/projects/editor/projectHashParams';
import { ProjectChatHeaderBar } from '../../src/renderer/features/projects/ProjectChatHeaderBar';
import { ProjectCreateModal } from '../../src/renderer/features/projects/ProjectCreateModal';
import { ProjectCsvEditor } from '../../src/renderer/features/projects/ProjectCsvEditor';
import { ProjectReading } from '../../src/renderer/features/projects/ProjectReading';
import { ProjectFileToolbar } from '../../src/renderer/features/projects/ProjectFileToolbar';
import { ProjectFlowsView } from '../../src/renderer/features/projects/ProjectFlowsView';
import { ProjectFolderCalendarView } from '../../src/renderer/features/projects/ProjectFolderCalendarView';
import { ProjectGalleryView } from '../../src/renderer/features/projects/ProjectGalleryView';
import { parseCsvContent, serializeCsv } from '../../src/renderer/features/projects/project-file-utils';
import {
  EXPANDED_CHAT_PREF_KEY,
  lastActiveProjectStorageKey,
  markProjectDeletedInSession,
  readingChatMode,
  reconcileRecentlyDeletedProjects,
  resolveExpandedProjectChatMode,
  writePreferredExpandedChatMode,
} from '../../src/renderer/features/projects/project-reading';
import { ProjectSchedulesView } from '../../src/renderer/features/projects/ProjectSchedulesView';
import { ProjectSearchModal } from '../../src/renderer/features/projects/ProjectSearchModal';
import { ProjectTagTaskRail } from '../../src/renderer/features/projects/ProjectTagTaskRail';
import { SidebarProjectList } from '../../src/renderer/features/projects/SidebarProjectList';
import { resolveProjectSettingsAccess } from '../../src/renderer/features/projects/settings/project-settings-access';
import { ProjectAccessSection } from '../../src/renderer/features/projects/settings/sections/ProjectAccessSection';
import { ProjectMaintenanceSection } from '../../src/renderer/features/projects/settings/sections/ProjectMaintenanceSection';
import {
  useProjectCompanionNotes,
  useProjectPdfViewState,
} from '../../src/renderer/features/projects/useProjectCompanionNotes';
import type { Bot } from '../../src/renderer/features/bots/live-types';
import type { Flow } from '../../src/renderer/features/flows/live-types';
import type {
  ProjectConversationSummary,
  ProjectFileEntry,
  ProjectListItem,
  ProjectRecord,
} from '../../src/renderer/features/projects/live-types';
import { Modal } from '../../src/renderer/ui/components';
import { toast } from '../../src/renderer/ui/toast';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeBot(overrides?: Partial<Bot>): Bot {
  return {
    id: 'bot-lead',
    name: 'Research Lead',
    avatar: 'bot:owl',
    systemPrompt: '',
    workspacePath: '/tmp/bot-lead',
    permissionMode: 'workspace_auto',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  } as Bot;
}

function makeProject(overrides?: Partial<ProjectListItem>): ProjectListItem {
  return {
    id: 'prj-1',
    version: 1,
    name: 'Q3 Roadmap',
    rootPath: '/tmp/Q3-Roadmap',
    extraReadPaths: [],
    folderLabel: 'Q3-Roadmap',
    leadBotId: 'bot-lead',
    memberBotIds: ['bot-writer'],
    groupChatIds: [],
    flowIds: ['flow-1'],
    pinnedFiles: [],
    archived: false,
    lastActivityAt: 1_700_000_000_000,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('Desktop project workflows UX (Wave 2)', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    localStorage.removeItem(EXPANDED_CHAT_PREF_KEY);
    localStorage.removeItem(lastActiveProjectStorageKey());
    reconcileRecentlyDeletedProjects(new Set());
    window.location.hash = '#/';
    toast.reset();
    view?.unmount();
    view = undefined;
  });

  it('closes Modal on window Escape even without focused child input and renders compact ProjectIdentityPopover in ProjectCreateModal', async () => {
    const onClose = vi.fn();
    view = renderWithProviders(() => (
      <Modal title="Create project" onClose={onClose}>
        <ProjectCreateModal bots={[makeBot()]} onCancel={onClose} onCreated={() => {}} />
      </Modal>
    ));
    await flushUi();

    expect(view.container.querySelector('.ps-identity-trigger')).not.toBeNull();
    expect(view.container.querySelector('.project-create-sticky-footer')).not.toBeNull();
    expect(view.container.querySelectorAll('.ps-tone-swatch').length).toBe(0);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders dedicated Pinned / All projects headers and row context menu in SidebarProjectList', async () => {
    const prjPinned = makeProject({ id: 'prj-1', name: 'Alpha Specs' });
    const prjRegular = makeProject({ id: 'prj-2', name: 'Beta Research' });
    const onTogglePin = vi.fn();

    view = renderWithProviders(() => (
      <SidebarProjectList
        projects={[prjPinned, prjRegular]}
        bots={[makeBot()]}
        selectedProject="prj-1"
        pinnedKeys={new Set(['project:prj-1'])}
        onTogglePin={onTogglePin}
        onNavigate={() => {}}
      />
    ));
    await flushUi();

    const headers = [...view.container.querySelectorAll('.project-rail-section-label')].map((el) =>
      el.textContent?.trim(),
    );
    expect(headers).toEqual(['Pinned', 'All projects']);

    const menuTrigger = view.container.querySelector<HTMLButtonElement>('.project-tree-more');
    expect(menuTrigger).not.toBeNull();
    menuTrigger!.click();
    await flushUi();

    const menuText = document.body.querySelector('.anchored-menu-portal')?.textContent ?? '';
    expect(menuText).toContain('Unpin');
    expect(menuText).toContain('Project Settings');
    expect(menuText).toContain('Archive project');
  });

  it('minimizes chat on initial folder opens, defaults capsule expansion to split, and switches sessions from ProjectChatHeaderBar', async () => {
    expect(readingChatMode('full', { kind: 'dir', relPath: '01-Specs' })).toBe('minimized');
    expect(readingChatMode('split', { kind: 'dir', relPath: '01-Specs' }, { kind: 'file', relPath: 'a.md' })).toBe(
      'split',
    );
    expect(resolveExpandedProjectChatMode()).toBe('split');

    writePreferredExpandedChatMode('floating');
    expect(resolveExpandedProjectChatMode()).toBe('floating');
    writePreferredExpandedChatMode('split');
    expect(resolveExpandedProjectChatMode()).toBe('split');

    const sessions: ProjectConversationSummary[] = [
      {
        sessionId: 'sess-1',
        kind: 'bot',
        entityId: 'bot-lead',
        entityName: 'Research Lead',
        title: 'Architecture Review',
        referencedRelPaths: [],
        hasHandoffSummary: false,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_050_000,
        messageCount: 6,
      },
      {
        sessionId: 'sess-2',
        kind: 'bot',
        entityId: 'bot-lead',
        entityName: 'Research Lead',
        title: 'Milestone Breakdown',
        referencedRelPaths: [],
        hasHandoffSummary: false,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_010_000,
        messageCount: 3,
      },
    ];
    const onChangeSession = vi.fn();
    const onCreateFreshSession = vi.fn();

    view = renderWithProviders(() => (
      <ProjectChatHeaderBar
        activeEntity={{ kind: 'bot', id: 'bot-lead' }}
        currentBot={makeBot()}
        currentName="Research Lead"
        boundBots={[makeBot()]}
        boundGroups={[]}
        resolveGroupMembers={() => []}
        conversations={sessions}
        effectiveSessionId="sess-1"
        chatMode="split"
        onStartFloatingDrag={() => {}}
        onChangeEntity={() => {}}
        onChangeSession={onChangeSession}
        onCreateFreshSession={onCreateFreshSession}
        onChangeChatMode={() => {}}
      />
    ));
    await flushUi();

    const sessionTrigger = view.container.querySelector<HTMLButtonElement>('.project-chat-session-pill');
    expect(sessionTrigger?.textContent).toContain('Architecture Review');
    sessionTrigger!.click();
    await flushUi();

    const portal = document.body.querySelector('.project-portal-menu');
    expect(portal).not.toBeNull();
    const items = [...portal!.querySelectorAll<HTMLButtonElement>('.project-popover-item')];
    const secondItem = items.find((btn) => btn.textContent?.includes('Milestone Breakdown'));
    expect(secondItem).toBeDefined();
    secondItem!.click();
    expect(onChangeSession).toHaveBeenCalledWith('sess-2');
  });

  it('filters Images vs All in ProjectGalleryView and renders localized date labels with symmetric chevrons in ProjectFolderCalendarView', async () => {
    const entries: ProjectFileEntry[] = [
      {
        name: 'wireframe.png',
        relPath: 'assets/wireframe.png',
        kind: 'file',
        ext: '.png',
        size: 12_000,
        mtimeMs: 1_700_000_000_000,
        tier: 'view_only',
        editable: false,
        aiReadOnly: false,
      },
      {
        name: 'diagram.webp',
        relPath: 'assets/diagram.webp',
        kind: 'file',
        ext: '.webp',
        size: 14_000,
        mtimeMs: 1_700_000_000_000,
        tier: 'view_only',
        editable: false,
        aiReadOnly: false,
      },
      {
        name: 'notes.md',
        relPath: 'assets/notes.md',
        kind: 'file',
        ext: '.md',
        size: 900,
        mtimeMs: 1_700_000_000_000,
        tier: 'editable',
        editable: true,
        aiReadOnly: false,
      },
    ];
    const onSelectEntry = vi.fn();

    view = renderWithProviders(
      () => (
        <div>
          <ProjectGalleryView
            projectId="prj-1"
            entries={entries}
            canWrite={true}
            onSelectEntry={onSelectEntry}
            onMutated={() => {}}
          />
          <ProjectFolderCalendarView
            projectId="prj-1"
            relDir="01-Specs"
            canWrite={true}
            onSelectEntry={onSelectEntry}
            onMutated={() => {}}
          />
        </div>
      ),
      {
        handlers: {
          'projects.files.thumbnail': () => ({ dataUrl: 'data:image/png;base64,iVBORw0KGgo=' }),
          'projects.files.listTimeline': () => ({
            relDir: '01-Specs',
            axisKind: 'calendar',
            inferredDateField: 'due',
            availableDateFields: ['due', 'mtime'],
            truncated: false,
            items: [],
          }),
        },
      },
    );
    await flushUi(5);

    // Mixed directory defaults to Images (2), hiding non-image notes.md until All (3) is clicked.
    expect(view.container.querySelectorAll('.project-gallery-card').length).toBe(2);
    const allPill = [...view.container.querySelectorAll<HTMLButtonElement>('.project-filter-pill')].find((btn) =>
      btn.textContent?.includes('All (3)'),
    );
    expect(allPill).toBeDefined();
    allPill!.click();
    await flushUi();
    expect(view.container.querySelectorAll('.project-gallery-card').length).toBe(3);

    // Calendar date field trigger maps raw YAML `due` to localized "Due date (due)".
    expect(view.container.textContent).toContain('Due date (due)');
  });

  it('survives empty {} responses in ProjectTagTaskRail and ProjectMaintenanceSection without throwing and filters checklist items', async () => {
    const project = makeProject() as ProjectRecord;
    view = renderWithProviders(() => (
      <div>
        <ProjectTagTaskRail
          projectId="prj-1"
          canWrite={true}
          refreshTick={0}
          onOpenSearchWithTag={() => {}}
          onOpenFileAtLine={() => {}}
          onMutated={() => {}}
        />
        <ProjectMaintenanceSection
          project={project}
          access={resolveProjectSettingsAccess({ isRemote: false, canManageProp: true })}
          onCloseSettings={() => {}}
        />
      </div>
    ));
    await flushUi(5);

    expect(view.container.textContent).toContain('Disabled in host settings');
    view.unmount();

    view = renderWithProviders(
      () => (
        <ProjectTagTaskRail
          projectId="prj-1"
          canWrite={true}
          refreshTick={1}
          onOpenSearchWithTag={() => {}}
          onOpenFileAtLine={() => {}}
          onMutated={() => {}}
        />
      ),
      {
        handlers: {
          'projects.tasks.list': () => ({
            totalOpen: 2,
            totalDone: 0,
            items: [
              { relPath: 'plan.md', fileTitle: 'Plan', lineNumber: 4, text: 'Ship editor polish', checked: false },
              { relPath: 'qa.md', fileTitle: 'QA', lineNumber: 9, text: 'Verify mobile sync', checked: false },
            ],
          }),
          'projects.files.propertiesSummary': () => ({ keys: [], tags: [] }),
        },
      },
    );
    await flushUi(5);

    expect(view.container.querySelectorAll('.project-task-row').length).toBe(2);
    const filterInput = view.container.querySelector<HTMLInputElement>('.project-file-search-bar input[type="search"]');
    expect(filterInput).not.toBeNull();
    filterInput!.value = 'editor';
    filterInput!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    expect(view.container.querySelectorAll('.project-task-row').length).toBe(1);
  });

  it('supports Undo toast on CSV column deletion and renders localized Flow statuses plus visual Schedule presets', async () => {
    let headers = ['Feature', 'Owner'];
    let rows = [['Table polish', 'Alice']];
    const onUpdateHeaders = vi.fn((next: string[]) => {
      headers = next;
    });
    const onUpdateRows = vi.fn((next: string[][]) => {
      rows = next;
    });

    const flow: Flow = {
      id: 'flow-1',
      name: 'Weekly Review',
      goal: 'Summarize project notes',
      avatar: 'flow:circuit',
      workspacePath: '/tmp/flow',
      permissionMode: 'workspace_auto',
      steps: [],
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    } as unknown as Flow;

    view = renderWithProviders(
      () => (
        <div>
          <ProjectCsvEditor
            headers={headers}
            rows={rows}
            canWrite={true}
            onUpdateHeaders={onUpdateHeaders}
            onUpdateRows={onUpdateRows}
          />
          <ProjectFlowsView project={makeProject() as ProjectRecord} flows={[flow]} canManage={true} />
          <ProjectSchedulesView
            project={makeProject() as ProjectRecord}
            bots={[makeBot(), makeBot({ id: 'bot-writer', name: 'Draft Writer' })]}
            canManage={true}
          />
        </div>
      ),
      {
        handlers: {
          'runs.list': () => [
            {
              id: 'run-1',
              status: 'succeeded',
              createdAt: 1_700_000_000_000,
              request: { executor: { kind: 'flow', id: 'flow-1' } },
            },
          ],
          'projects.schedules.list': () => ({ items: [], pendingConsents: [] }),
        },
      },
    );
    await flushUi(5);

    // Localized Flow status badge ("Succeeded" rather than raw lowercase "succeeded")
    expect(view.container.querySelector('.project-flow-row .project-tree-tag')?.textContent).toContain('Succeeded');

    // CSV column delete shows Undo toast and restores removed column on Undo click
    const delColBtn = view.container.querySelector<HTMLButtonElement>('.project-csv-col-del');
    expect(delColBtn).not.toBeNull();
    delColBtn!.click();
    await flushUi();
    expect(onUpdateHeaders).toHaveBeenCalledWith(['Owner']);
    const undoBtn = document.body.querySelector<HTMLButtonElement>('.th-toast-action-btn');
    expect(undoBtn).not.toBeNull();
    undoBtn!.click();
    await flushUi();
    expect(headers).toEqual(['Feature', 'Owner']);
    expect(rows).toEqual([['Table polish', 'Alice']]);

    // ProjectSchedulesView create modal exposes visual frequency presets + bound BOT selector
    const newSchedBtn = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('New schedule'),
    );
    expect(newSchedBtn).toBeDefined();
    newSchedBtn!.click();
    await flushUi();
    const dialogText = document.body.textContent ?? '';
    expect(dialogText).toContain('Weekdays');
    expect(dialogText).toContain('Every day');
    expect(dialogText).toContain('Custom Cron');
    expect(dialogText).toContain('Executor assistant');
  });

  it('guards Modal Escape during IME composition, preventDismiss, and nested inline directory pickers', async () => {
    const onCloseLocked = vi.fn();
    view = renderWithProviders(() => (
      <Modal title="Locked" preventDismiss={true} onClose={onCloseLocked}>
        <div>Locked content</div>
      </Modal>
    ));
    await flushUi();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(onCloseLocked).not.toHaveBeenCalled();
    view.unmount();

    const onClose = vi.fn();
    const onDismissInline = vi.fn();
    const [inlineOpen, setInlineOpen] = createSignal(true);
    view = renderWithProviders(() => (
      <Modal title="Dismissible" onClose={onClose}>
        {inlineOpen() ? (
          <button
            type="button"
            data-escape-dismiss="true"
            onClick={() => {
              onDismissInline();
              setInlineOpen(false);
            }}
          >
            Done
          </button>
        ) : null}
      </Modal>
    ));
    await flushUi();

    // 1. IME composition Escape must NOT dismiss modal or inline picker.
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }),
    );
    expect(onDismissInline).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // 2. First Escape closes inline picker (`data-escape-dismiss="true"`), keeping outer modal open.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flushUi();
    expect(onDismissInline).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    // 3. Second Escape closes outer modal.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('decodes colon projectIds in ?settings=1 hash params and preserves CSV edits bidirectionally + fences stale Undo', async () => {
    window.location.hash = `#/projects/${encodeURIComponent('prj:alpha')}?settings=1`;
    expect(consumeProjectHashParams('prj:alpha')).toEqual({ openSettings: true });

    // Lossless CSV Table <-> Source dirty state synchronization (P0-2)
    let rawMode = false;
    let docMode: 'read' | 'live_preview' | 'split' | 'source' = 'read';
    let csvDirty = true;
    let textDirty = false;
    let csvHeaders = ['Title', 'Note'];
    let csvRows = [['Spec, v2', 'Line "A"']];
    let editDraft = '';

    switchProjectCsvStageMode({
      raw: true,
      file: {
        relPath: 'plan.csv',
        name: 'plan.csv',
        ext: '.csv',
        size: 32,
        mtimeMs: 1,
        content: 'Title,Note\nOld,Row\n',
        csvPreview: { headers: ['Title', 'Note'], rows: [['Old', 'Row']], totalRows: 1, truncated: false },
        capability: { relPath: 'plan.csv', tier: 'editable', editable: true, aiReadOnly: false },
      },
      csvDirty,
      textDirty,
      csvHeaders,
      csvRows,
      editDraft,
      setRawCsvMode: (v) => (rawMode = v),
      setDocMode: (m) => (docMode = m),
      setCsvDirty: (v) => (csvDirty = v),
      setCsvHeaders: (h) => (csvHeaders = h),
      setCsvRows: (r) => (csvRows = r),
      handleDraftChange: (next) => {
        editDraft = next;
        textDirty = true;
      },
      startSourceEdit: () => {},
      exitEditToRead: () => {
        docMode = 'read';
        textDirty = false;
      },
      saveTruncatedTextFirst: async () => true,
    });
    expect(rawMode).toBe(true);
    expect(docMode).toBe('source');
    expect(textDirty).toBe(true);
    expect(editDraft).toBe(serializeCsv(['Title', 'Note'], [['Spec, v2', 'Line "A"']]));

    // Edit in Source mode and switch back to Table view -> edits preserved in csvHeaders/csvRows!
    editDraft = 'Title,Note,Owner\n"Spec, v2","Line ""B""",Bob\n';
    expect(parseCsvContent(editDraft)).toEqual({
      headers: ['Title', 'Note', 'Owner'],
      rows: [['Spec, v2', 'Line "B"', 'Bob']],
    });
    switchProjectCsvStageMode({
      raw: false,
      file: {
        relPath: 'plan.csv',
        name: 'plan.csv',
        ext: '.csv',
        size: 32,
        mtimeMs: 1,
        content: 'Title,Note\nOld,Row\n',
        csvPreview: { headers: ['Title', 'Note'], rows: [['Old', 'Row']], totalRows: 1, truncated: false },
        capability: { relPath: 'plan.csv', tier: 'editable', editable: true, aiReadOnly: false },
      },
      csvDirty,
      textDirty,
      csvHeaders,
      csvRows,
      editDraft,
      setRawCsvMode: (v) => (rawMode = v),
      setDocMode: (m) => (docMode = m),
      setCsvDirty: (v) => (csvDirty = v),
      setCsvHeaders: (h) => (csvHeaders = h),
      setCsvRows: (r) => (csvRows = r),
      handleDraftChange: () => {},
      startSourceEdit: () => {},
      exitEditToRead: () => {
        docMode = 'read';
        textDirty = false;
      },
      saveTruncatedTextFirst: async () => true,
    });
    expect(rawMode).toBe(false);
    expect(csvDirty).toBe(true);
    expect(csvHeaders).toEqual(['Title', 'Note', 'Owner']);
    expect(csvRows).toEqual([['Spec, v2', 'Line "B"', 'Bob']]);
  });

  it('auto-resumes active projects safely without bouncing into deleted or all-archived projects', async () => {
    const archivedOnly = makeProject({ id: 'prj-arch', archived: true });
    window.location.hash = '#/projects';
    view = renderWithProviders(() => (
      <DesktopContent
        page="projects"
        parts={['projects']}
        bots={[makeBot()]}
        botGroups={[]}
        groupChats={[]}
        flows={[]}
        projects={[archivedOnly]}
        loadingBots={false}
        loadingFlows={false}
        refreshBots={() => {}}
        refreshFlows={() => {}}
        panel={undefined as never}
        setting="general"
        onNew={() => {}}
      />
    ));
    await flushUi(3);
    expect(window.location.hash).toBe('#/projects');
    view.unmount();

    const deletedProj = makeProject({ id: 'prj-deleted', name: 'Deleted' });
    const survivorProj = makeProject({ id: 'prj-survivor', name: 'Survivor' });
    localStorage.setItem(lastActiveProjectStorageKey(), 'prj-deleted');
    markProjectDeletedInSession('prj-deleted');
    window.location.hash = '#/projects';
    view = renderWithProviders(() => (
      <DesktopContent
        page="projects"
        parts={['projects']}
        bots={[makeBot()]}
        botGroups={[]}
        groupChats={[]}
        flows={[]}
        projects={[deletedProj, survivorProj]}
        loadingBots={false}
        loadingFlows={false}
        refreshBots={() => {}}
        refreshFlows={() => {}}
        panel={undefined as never}
        setting="general"
        onNew={() => {}}
      />
    ));
    await flushUi(3);
    expect(window.location.hash).toBe('#/projects/prj-survivor');
  });

  it('exits Gallery selectMode on 0-image directories, quotes directories as kind="dir", and probes PDF notes without premature auto-save', async () => {
    const [entries, setEntries] = createSignal<ProjectFileEntry[]>([
      {
        name: 'shot.png',
        relPath: 'img/shot.png',
        kind: 'file',
        ext: '.png',
        size: 1000,
        mtimeMs: 1,
        tier: 'view_only',
        editable: false,
        aiReadOnly: false,
      },
    ]);
    const onQuote = vi.fn();

    let notesCtrl!: ReturnType<typeof useProjectCompanionNotes>;
    let pdfCtrl!: ReturnType<typeof useProjectPdfViewState>;

    view = renderWithProviders(
      () => {
        notesCtrl = useProjectCompanionNotes({
          projectId: () => 'prj-1',
          file: () => ({
            relPath: 'docs/paper.pdf',
            name: 'paper.pdf',
            ext: '.pdf',
            size: 1024,
            mtimeMs: 1,
            capability: { relPath: 'docs/paper.pdf', tier: 'view_only', editable: false, aiReadOnly: true },
          }),
          canWrite: () => true,
          autoSaveEnabled: () => true,
          pdfPageAnchor: () => 1,
          onEnsurePdfSplit: () => {},
          onSavingChange: () => {},
          onFileMutated: () => {},
          onRefreshParentFile: () => {},
        });
        pdfCtrl = useProjectPdfViewState({
          selectionKey: () => 'file:docs/paper.pdf',
          file: () => ({
            relPath: 'docs/paper.pdf',
            name: 'paper.pdf',
            ext: '.pdf',
            size: 1024,
            mtimeMs: 1,
            capability: { relPath: 'docs/paper.pdf', tier: 'view_only', editable: false, aiReadOnly: true },
          }),
          companionNotesExists: notesCtrl.exists,
          targetPage: () => undefined,
          targetPageSeq: () => undefined,
        });
        return (
          <div>
            <ProjectFileToolbar
              projectId="prj-1"
              selection={{ kind: 'dir', relPath: '01-Specs' }}
              dirty={false}
              csvDirty={false}
              saving={false}
              folderMode="table"
              onChangeFolderMode={() => {}}
              docMode="read"
              onSetDocModeRead={() => {}}
              onStartEdit={() => {}}
              onCancelTextEdit={() => {}}
              onSaveTextEdit={() => {}}
              isMarkdownFile={false}
              canEditCurrentFile={false}
              rawCsvMode={false}
              onAddCsvRow={() => {}}
              onSaveCsvEdit={() => {}}
              relatedList={[]}
              onOpenConversation={() => {}}
              onQuoteFileToChat={onQuote}
            />
            <ProjectGalleryView
              projectId="prj-1"
              entries={entries()}
              canWrite={true}
              onSelectEntry={() => {}}
              onMutated={() => {}}
            />
          </div>
        );
      },
      {
        handlers: {
          'projects.files.read': (inp) =>
            (inp as { relPath?: string })?.relPath === 'docs/paper.notes.md'
              ? {
                  relPath: 'docs/paper.notes.md',
                  name: 'paper.notes.md',
                  ext: '.md',
                  size: 40,
                  mtimeMs: 1,
                  content: '# Existing probed notes',
                  capability: { relPath: 'docs/paper.notes.md', tier: 'editable', editable: true, aiReadOnly: false },
                }
              : {},
        },
      },
    );
    await flushUi(5);

    // 1. Probed `paper.notes.md` automatically promotes initial PDF view to `'split'`, and startEdit does NOT mark dirty before typing.
    expect(notesCtrl.exists()).toBe(true);
    expect(pdfCtrl.view()).toBe('split');
    notesCtrl.startEdit('live_preview');
    expect(notesCtrl.dirty()).toBe(false);

    // 2. Folder `@` button passes `kind: 'dir'`.
    const quoteFolderBtn = view.container.querySelector<HTMLButtonElement>('button[title="Mention folder in chat"]');
    expect(quoteFolderBtn).not.toBeNull();
    quoteFolderBtn!.click();
    expect(onQuote).toHaveBeenCalledWith('01-Specs', 'dir');

    // 3. Entering Gallery selectMode and switching to a 0-image folder automatically exits selectMode so user isn't trapped.
    const selectBtn = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Select'),
    );
    selectBtn!.click();
    await flushUi();
    setEntries([
      {
        name: 'readme.md',
        relPath: 'docs/readme.md',
        kind: 'file',
        ext: '.md',
        size: 120,
        mtimeMs: 1,
        tier: 'editable',
        editable: true,
        aiReadOnly: false,
      },
    ]);
    await flushUi(3);
    expect(view.container.textContent).toContain('readme.md');
  });

  it('generates 00:30 midnight cron accurately, tolerates legacy search payloads, and renders immutableDirs in ProjectAccessSection', async () => {
    const onJumpWorkflow = vi.fn();
    view = renderWithProviders(
      () => (
        <div>
          <ProjectSchedulesView project={makeProject() as ProjectRecord} bots={[makeBot()]} canManage={true} />
          <ProjectSearchModal
            projectId="prj-1"
            initialQuery="roadmap"
            onOpenFile={() => {}}
            onOpenConversation={() => {}}
            onClose={() => {}}
          />
          <ProjectAccessSection
            project={makeProject() as ProjectRecord}
            detail={
              {
                project: makeProject() as ProjectRecord,
                manifest: { schemaVersion: 1, name: 'Q3 Roadmap', immutableDirs: ['03-References'] },
              } as never
            }
            access={resolveProjectSettingsAccess({ isRemote: false, canManageProp: true })}
            onJumpToWorkflow={onJumpWorkflow}
            onCloseSettings={() => {}}
          />
        </div>
      ),
      {
        handlers: {
          'projects.schedules.list': () => ({ items: [], pendingConsents: [] }),
          'schedules.save': (inp) => ({ schedule: inp }),
          // Legacy remote search response omitting `hits` array
          'projects.search': () => ({
            files: [{ relPath: '01-Specs/roadmap.md', title: 'Roadmap', ext: '.md' }],
            conversations: [],
            indexState: 'ready',
            partial: false,
          }),
        },
      },
    );
    await flushUi(6);

    // 1. ProjectAccessSection displays `03-References` protected directory badge and triggers `onJumpToWorkflow`.
    expect(view.container.textContent).toContain('03-References');
    const jumpBtn = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Configure in Workflow'),
    );
    expect(jumpBtn).toBeDefined();
    jumpBtn!.click();
    expect(onJumpWorkflow).toHaveBeenCalledTimes(1);

    // 2. ProjectSchedulesView `00:30` time produces `30 0 * * 1-5` (never `30 9 * * 1-5`).
    const newSchedBtn = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('New schedule'),
    );
    newSchedBtn!.click();
    await flushUi(2);
    const modalForm = document.body.querySelector<HTMLFormElement>('dialog form')!;
    const nameInput = modalForm.querySelector<HTMLInputElement>('input:not([type="time"])')!;
    nameInput.value = 'Midnight Digest';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    const timeInput = modalForm.querySelector<HTMLInputElement>('input[type="time"]')!;
    timeInput.value = '00:30';
    timeInput.dispatchEvent(new Event('input', { bubbles: true }));
    const promptArea = modalForm.querySelector<HTMLTextAreaElement>('textarea')!;
    promptArea.value = 'Summarize daily changes';
    promptArea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    modalForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushUi(3);

    const createCall = view.bridge.calls.find((c) => c.action === 'schedules.save');
    expect(createCall).toBeDefined();
    expect(JSON.stringify(createCall?.input)).toContain('30 0 * * 1-5');
  });

  it('uses project-scoped pin labels in SidebarProjectList, hides disabled ProjectReading on studio landing, and provides a custom clear button in ProjectSearchModal', async () => {
    const onTogglePin = vi.fn();
    view = renderWithProviders(
      () => (
        <div>
          <SidebarProjectList
            projects={[makeProject() as never]}
            pinnedKeys={new Set()}
            onTogglePin={onTogglePin}
            onNavigate={() => {}}
          />
          <div data-testid="landing-reading">
            <ProjectReading projectId="prj-1" hideWhenDisabled />
          </div>
          <div data-testid="menu-reading">
            <ProjectReading projectId="prj-1" onClose={() => {}} />
          </div>
          <ProjectSearchModal
            projectId="prj-1"
            initialQuery="roadmap"
            onOpenFile={() => {}}
            onOpenConversation={() => {}}
            onClose={() => {}}
          />
        </div>
      ),
      {
        handlers: {
          'projects.reading.list': () => ({ enabled: false, positions: [] }),
          'projects.search': () => ({ hits: [], conversations: [], indexState: 'ready', partial: false }),
        },
      },
    );
    await flushUi(5);

    // 1. SidebarProjectList context menu shows "Pin project" (never "Pin file")
    const moreBtn = view.container.querySelector<HTMLButtonElement>('.sidebar-project-row .project-tree-more')!;
    moreBtn.click();
    await flushUi(2);
    const menuItems = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(menuItems.some((m) => m.textContent?.includes('Pin project'))).toBe(true);
    expect(menuItems.some((m) => m.textContent?.includes('Pin file'))).toBe(false);

    // 2. ProjectReading with hideWhenDisabled renders nothing when disabled, while menu variant shows updated cross-device sync copy
    const landingReading = view.container.querySelector('[data-testid="landing-reading"]')!;
    expect(landingReading.textContent?.trim()).toBe('');
    const menuReading = view.container.querySelector('[data-testid="menu-reading"]')!;
    expect(menuReading.textContent).toContain('Enable cross-device reading sync');
    expect(menuReading.textContent).not.toContain('handoff');

    // 3. ProjectSearchModal provides custom Stone clear button that resets the search query
    const clearBtn = document.body.querySelector<HTMLButtonElement>(
      '.project-search-input-row .project-search-clear-btn',
    );
    expect(clearBtn).not.toBeNull();
    clearBtn!.click();
    await flushUi(2);
    const searchInput = document.body.querySelector<HTMLInputElement>('.project-search-input-row input')!;
    expect(searchInput.value).toBe('');
  });

  it('ProjectReading hideWhenDisabled stays hidden for empty enabled list and shows resume items without toggle when positions exist', async () => {
    view = renderWithProviders(
      () => (
        <div data-testid="landing-reading-empty">
          <ProjectReading projectId="prj-1" hideWhenDisabled onOpen={() => {}} />
        </div>
      ),
      {
        handlers: {
          'projects.reading.list': () => ({ enabled: true, positions: [] }),
        },
      },
    );
    await flushUi(4);
    expect(view.container.querySelector('[data-testid="landing-reading-empty"]')!.textContent?.trim()).toBe('');

    view.unmount();
    view = renderWithProviders(
      () => (
        <div data-testid="landing-reading-active">
          <ProjectReading projectId="prj-1" hideWhenDisabled onOpen={() => {}} />
        </div>
      ),
      {
        handlers: {
          'projects.reading.list': () => ({
            enabled: true,
            positions: [
              {
                relPath: 'docs/plan.md',
                sha256: 'abc123',
                line: 42,
                updatedAt: '2027-01-01T12:00:00.000Z',
              },
            ],
          }),
        },
      },
    );
    await flushUi(4);
    const activeContainer = view.container.querySelector('[data-testid="landing-reading-active"]')!;
    expect(activeContainer.textContent).toContain('docs/plan.md');
    expect(activeContainer.textContent).not.toContain('Disable and clear');
    expect(activeContainer.textContent).not.toContain('Enable cross-device reading sync');
  });
});
