import { afterEach, describe, expect, it } from 'vitest';
import type { Bot } from '../../src/renderer/features/bots/live-types';
import type { Flow } from '../../src/renderer/features/flows/live-types';
import type { ProjectDetailResponse, ProjectRecord } from '../../src/renderer/features/projects/live-types';
import { ProjectSettingsModal } from '../../src/renderer/features/projects/settings/ProjectSettingsModal';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

const SAMPLE_PROJECT: ProjectRecord = {
  id: 'prj-1',
  version: 3,
  name: 'Alpha Space',
  icon: 'folder',
  color: 'coral',
  rootPath: '/tmp/alpha',
  extraReadPaths: [],
  leadBotId: 'bot-1',
  memberBotIds: ['bot-1'],
  groupChatIds: [],
  flowIds: [],
  archived: false,
  lastActivityAt: 1,
  createdAt: 1,
  updatedAt: 1,
};

const SAMPLE_DETAIL: ProjectDetailResponse = {
  project: SAMPLE_PROJECT,
  folderLabel: 'alpha',
  manifest: {
    schemaVersion: 1,
    instructionsFile: 'PROJECT.md',
    inboxDir: '00-Inbox',
    immutableDirs: ['04-Research'],
    autoRolloverEnabled: true,
  },
  automations: [],
};

const SAMPLE_BOTS: Bot[] = [
  { id: 'bot-1', name: 'Lead Bot', archived: false, version: 1 } as Bot,
  { id: 'bot-2', name: 'Helper Bot', archived: false, version: 1 } as Bot,
];

const SAMPLE_FLOWS: Flow[] = [{ id: 'flow-1', name: 'Weekly Digest', archived: false, version: 1 } as Flow];

describe('ProjectSettingsModal centered dual-pane architecture', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('renders 6 navigation sections, links Flows in Members, and triggers index rebuild in Maintenance', async () => {
    view = renderWithProviders(
      () => (
        <ProjectSettingsModal
          project={SAMPLE_PROJECT}
          detail={SAMPLE_DETAIL}
          bots={SAMPLE_BOTS}
          groupChats={[]}
          flows={SAMPLE_FLOWS}
          canManage={true}
          onClose={() => {}}
        />
      ),
      {
        handlers: {
          'projects.memory.proposals.list': () => ({ proposals: [] }),
          'projects.linkEntity': () => ({ project: { ...SAMPLE_PROJECT, flowIds: ['flow-1'] } }),
          'projects.files.propertiesSummary': () => ({ totalIndexedFiles: 42, properties: [], tags: [] }),
          'embeddings.getStatus': () => ({ settings: { mode: 'disabled' } }),
          'projects.index.rebuild': () => ({ indexedCount: 42, updatedCount: 1, removedCount: 0 }),
        },
      },
    );
    await flushUi();

    const modal = document.body.querySelector('.ps-modal');
    expect(modal).toBeTruthy();

    // Project Name input should expose the localized "Project name" accessible label (not "General")
    const nameInput = modal!.querySelector<HTMLInputElement>('.ps-identity-name-input');
    expect(nameInput?.getAttribute('aria-label')).toBe('Project name');

    // Verify Reveal in Finder calls projects.files.revealInFinder (never files.reveal)
    const revealBtn = Array.from(modal!.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.toLowerCase().includes('reveal'),
    );
    expect(revealBtn).toBeTruthy();
    revealBtn!.click();
    await flushUi();
    expect(view.bridge.calls.some((c) => c.action === 'projects.files.revealInFinder')).toBe(true);

    const navButtons = Array.from(modal!.querySelectorAll<HTMLButtonElement>('.ps-nav-item'));
    expect(navButtons.length).toBe(6);

    // Switch to Members and verify Flow switch triggers projects.linkEntity
    navButtons[1]!.click();
    await flushUi();
    const flowSwitch = Array.from(modal!.querySelectorAll<HTMLButtonElement>('button[role="switch"]')).find(
      (btn) => btn.getAttribute('aria-label') === 'Weekly Digest',
    );
    expect(flowSwitch).toBeTruthy();
    flowSwitch!.click();
    await flushUi();
    expect(view.bridge.calls.some((c) => c.action === 'projects.linkEntity')).toBe(true);

    // Switch to Maintenance and trigger Rebuild Index
    navButtons[5]!.click();
    await flushUi();
    const rebuildBtn = Array.from(modal!.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.toLowerCase().includes('rebuild'),
    );
    expect(rebuildBtn).toBeTruthy();
    rebuildBtn!.click();
    await flushUi();
    expect(view.bridge.calls.some((c) => c.action === 'projects.index.rebuild')).toBe(true);
  });
});
