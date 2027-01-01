import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Bot } from '../../src/renderer/features/bots/live-types';
import type { ProjectListItem } from '../../src/renderer/features/projects/live-types';
import { ProjectCreateModal } from '../../src/renderer/features/projects/ProjectCreateModal';
import { SidebarProjectList } from '../../src/renderer/features/projects/SidebarProjectList';
import { resolveProjectSettingsAccess } from '../../src/renderer/features/projects/settings/project-settings-access';
import { ProjectMaintenanceSection } from '../../src/renderer/features/projects/settings/sections/ProjectMaintenanceSection';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot_1',
    version: 1,
    name: 'Lead Bot',
    role: 'Helper',
    allowShell: true,
    allowWebSearch: false,
    archived: false,
    updatedAt: 1,
    ...overrides,
  };
}

function makeProjectItem(overrides: Partial<ProjectListItem> = {}): ProjectListItem {
  return {
    id: 'prj_1',
    version: 1,
    name: 'Research Hub',
    rootPath: '/tmp/research',
    folderLabel: 'research',
    extraReadPaths: [],
    leadBotId: 'bot_1',
    memberBotIds: ['bot_1'],
    groupChatIds: [],
    flowIds: [],
    archived: false,
    lastActivityAt: 100,
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

const views: RenderedView[] = [];

afterEach(() => {
  while (views.length > 0) views.pop()?.unmount();
});

describe('Desktop Project smart import, archive recovery, and remove guidance UI', () => {
  it('auto-switches ProjectCreateModal into Import mode, prefills metadata, hides templates, and submits import + reclaim', async () => {
    const titles: string[] = [];
    const onCreated = vi.fn();
    const view = renderWithProviders(
      () => (
        <ProjectCreateModal
          bots={[makeBot({ id: 'bot_1', name: 'General' }), makeBot({ id: 'bot_2', name: 'Analyst' })]}
          onTitleChange={(title) => titles.push(title)}
          onCancel={() => {}}
          onCreated={onCreated}
        />
      ),
      {
        handlers: {
          'projects.templates.list': () => ({ templates: [] }),
          'files.select': () => '/tmp/existing-research',
          'projects.inspectDirectory': () => ({
            kind: 'existing_project',
            rootPath: '/tmp/existing-research',
            folderLabel: 'existing-research',
            hasManifest: true,
            manifestPreview: {
              name: 'AI Research Notes',
              icon: 'book',
              color: 'indigo',
              privacyIsolated: true,
              pinnedFilesCount: 2,
              actionsCount: 3,
              immutableDirsCount: 1,
              dailyNoteEnabled: false,
            },
            resolvedInstructionsFile: 'PROJECT.md',
            memoryFileCount: 2,
            automationsCount: 1,
            reclaimable: {
              tombstoneIds: ['prj_old'],
              previousName: 'AI Research Notes',
              previousLeadBotId: 'bot_2',
              previousLeadBotExists: true,
              conversationCount: 4,
              pdfAnnotationFilesCount: 2,
              removedAt: 500,
            },
          }),
          'projects.create': (input) => ({
            project: makeProjectItem({ id: 'prj_imported', name: String(input?.name ?? '') }),
            reclaimed: { conversations: 4, pdfAnnotationFiles: 2 },
          }),
        },
      },
    );
    views.push(view);
    await flushUi();

    const chooseBtn = [...view.container.querySelectorAll('button')].find((b) =>
      /Choose folder|选择文件夹/i.test(b.textContent ?? ''),
    ) as HTMLButtonElement;
    expect(chooseBtn).toBeTruthy();
    chooseBtn.click();
    await flushUi();

    expect(view.container.querySelector('[data-testid="project-create-import-detected"]')).toBeTruthy();
    const nameInput = view.container.querySelector(
      'input[aria-label="Project name"], input[aria-label="项目名称"]',
    ) as HTMLInputElement;
    expect(nameInput.value).toBe('AI Research Notes');
    expect(view.container.querySelector('.project-starter-grid')).toBeNull();
    expect(view.container.querySelector('[data-testid="project-create-reclaim-toggle"]')).toBeTruthy();
    expect(titles.some((t) => /Import existing project|导入已有项目/i.test(t))).toBe(true);

    const submitBtn = view.container.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(/Import project|导入项目/i.test(submitBtn.textContent ?? '')).toBe(true);
    submitBtn.click();
    await flushUi();

    expect(onCreated).toHaveBeenCalledTimes(1);
    const createCall = view.bridge.calls.find((c) => c.action === 'projects.create');
    expect(createCall?.input).toMatchObject({
      rootPath: '/tmp/existing-research',
      name: 'AI Research Notes',
      leadBotId: 'bot_2',
      mode: 'import',
      reclaimHistory: true,
      privacyIsolated: true,
    });
  });

  it('auto-switches ProjectCreateModal to Restore mode on archived_bound directory and restores via projects.archive', async () => {
    const onCreated = vi.fn();
    const view = renderWithProviders(
      () => <ProjectCreateModal bots={[makeBot()]} onCancel={() => {}} onCreated={onCreated} />,
      {
        handlers: {
          'projects.templates.list': () => ({ templates: [] }),
          'files.select': () => '/tmp/archived-folder',
          'projects.inspectDirectory': () => ({
            kind: 'archived_bound',
            rootPath: '/tmp/archived-folder',
            folderLabel: 'archived-folder',
            boundProject: {
              id: 'prj_archived_1',
              name: 'Q4 Review',
              archived: true,
              conversationCount: 7,
              memoryFileCount: 2,
            },
            hasManifest: true,
            memoryFileCount: 2,
            automationsCount: 0,
          }),
          'projects.archive': () => ({
            project: makeProjectItem({ id: 'prj_archived_1', name: 'Q4 Review', archived: false }),
          }),
        },
      },
    );
    views.push(view);
    await flushUi();

    const chooseBtn = [...view.container.querySelectorAll('button')].find((b) =>
      /Choose folder|选择文件夹/i.test(b.textContent ?? ''),
    ) as HTMLButtonElement;
    chooseBtn.click();
    await flushUi();

    expect(view.container.querySelector('[data-testid="project-create-archived-bound"]')).toBeTruthy();
    const restoreBtn = [...view.container.querySelectorAll('button')].find((b) =>
      /Restore & open project|恢复并打开项目/i.test(b.textContent ?? ''),
    ) as HTMLButtonElement;
    expect(restoreBtn).toBeTruthy();
    restoreBtn.click();
    await flushUi();

    expect(onCreated).toHaveBeenCalledTimes(1);
    const archiveCall = view.bridge.calls.find((c) => c.action === 'projects.archive');
    expect(archiveCall?.input).toEqual({ projectId: 'prj_archived_1', archived: false });
  });

  it('renders collapsible Archived projects section in SidebarProjectList and restores archived projects on click', async () => {
    const view = renderWithProviders(
      () => (
        <SidebarProjectList
          projects={[]}
          archivedProjects={[makeProjectItem({ id: 'prj_arch', name: 'Old Sprint', archived: true })]}
          onNavigate={() => {}}
        />
      ),
      {
        handlers: {
          'projects.archive': () => ({ project: makeProjectItem({ id: 'prj_arch', archived: false }) }),
        },
      },
    );
    views.push(view);
    await flushUi();

    const section = view.container.querySelector('[data-testid="sidebar-archived-projects-section"]') as HTMLElement;
    expect(section).toBeTruthy();
    const toggle = section.querySelector('button.sidebar-archived-projects-toggle') as HTMLButtonElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    toggle.click();
    await flushUi();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    const restoreBtn = section.querySelector('button.sidebar-archived-restore-btn') as HTMLButtonElement;
    expect(restoreBtn).toBeTruthy();
    restoreBtn.click();
    await flushUi();
    const archiveCall = view.bridge.calls.find((c) => c.action === 'projects.archive');
    expect(archiveCall?.input).toEqual({ projectId: 'prj_arch', archived: false });
  });

  it('offers Archive instead inside ProjectMaintenanceSection remove confirmation modal', async () => {
    const view = renderWithProviders(
      () => (
        <ProjectMaintenanceSection
          project={makeProjectItem()}
          access={resolveProjectSettingsAccess({ isRemote: false, canManageProp: true })}
          onCloseSettings={() => {}}
        />
      ),
      {
        handlers: {
          'projects.files.propertiesSummary': () => ({ totalIndexedFiles: 5 }),
          'embeddings.getStatus': () => ({ settings: { mode: 'disabled' } }),
          'projects.archive': () => ({ project: makeProjectItem({ archived: true }) }),
        },
      },
    );
    views.push(view);
    await flushUi();

    const removeBtn = [...view.container.querySelectorAll('button')].find((b) =>
      /Remove project|移除项目/i.test(b.textContent ?? ''),
    ) as HTMLButtonElement;
    expect(removeBtn).toBeTruthy();
    removeBtn.click();
    await flushUi();

    const archiveInsteadBtn = [...document.body.querySelectorAll('button')].find((b) =>
      /Archive instead|改为归档/i.test(b.textContent ?? ''),
    ) as HTMLButtonElement;
    expect(archiveInsteadBtn).toBeTruthy();
    archiveInsteadBtn.click();
    await flushUi();
    const archiveCall = view.bridge.calls.find((c) => c.action === 'projects.archive');
    expect(archiveCall?.input).toEqual({ projectId: 'prj_1', archived: true });
  });

  it('resets privacyIsolated and identity when switching from existing_project to new_folder and disables submit while inspection is in flight', async () => {
    let pickStep = 0;
    let resolveSecondInspect: ((v: unknown) => void) | undefined;
    const view = renderWithProviders(
      () => <ProjectCreateModal bots={[makeBot()]} onCancel={() => {}} onCreated={() => {}} />,
      {
        handlers: {
          'projects.templates.list': () => ({ templates: [] }),
          'files.select': () => {
            pickStep += 1;
            return pickStep === 1 ? '/tmp/private-existing' : '/tmp/fresh-folder';
          },
          'projects.inspectDirectory': (input) => {
            if (input?.rootPath === '/tmp/private-existing') {
              return {
                kind: 'existing_project',
                rootPath: '/tmp/private-existing',
                folderLabel: 'private-existing',
                hasManifest: true,
                manifestPreview: {
                  name: 'Secret Diary',
                  icon: 'book',
                  color: 'indigo',
                  privacyIsolated: true,
                  pinnedFilesCount: 0,
                  actionsCount: 0,
                  immutableDirsCount: 0,
                  dailyNoteEnabled: false,
                },
                memoryFileCount: 0,
                automationsCount: 0,
              };
            }
            return new Promise((resolve) => {
              resolveSecondInspect = resolve;
            });
          },
        },
      },
    );
    views.push(view);
    await flushUi();

    const chooseBtn = [...view.container.querySelectorAll('button')].find((b) =>
      /Choose folder|选择文件夹/i.test(b.textContent ?? ''),
    ) as HTMLButtonElement;
    chooseBtn.click();
    await flushUi();

    // First folder sets privacyIsolated = true
    const privacyToggle = () => view.container.querySelector('[role="switch"]') as HTMLElement;
    expect(privacyToggle().getAttribute('aria-checked')).toBe('true');

    // Switch to second folder -> submit must be disabled while inspection is in flight
    chooseBtn.click();
    await flushUi();
    const submitBtn = view.container.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // Resolve second inspection as new_folder -> privacyIsolated resets to false and submit re-enables
    resolveSecondInspect?.({
      kind: 'new_folder',
      rootPath: '/tmp/fresh-folder',
      folderLabel: 'fresh-folder',
      hasManifest: false,
      memoryFileCount: 0,
      automationsCount: 0,
    });
    await flushUi();
    expect(privacyToggle().getAttribute('aria-checked')).toBe('false');
    expect(submitBtn.disabled).toBe(false);
  });
});
