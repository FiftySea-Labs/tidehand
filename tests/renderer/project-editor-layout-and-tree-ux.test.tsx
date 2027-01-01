import { deleteCharBackward, selectAll } from '@codemirror/commands';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectEditableDocView } from '../../src/renderer/features/projects/ProjectEditableDocView';
import { ProjectFileToolbar } from '../../src/renderer/features/projects/ProjectFileToolbar';
import { ProjectFrontmatterPanel } from '../../src/renderer/features/projects/ProjectFrontmatterPanel';
import { ProjectLeftRail } from '../../src/renderer/features/projects/ProjectLeftRail';
import {
  computeFrontmatterEndPos,
  computeHiddenFrontmatterEndPos,
  frontmatterFoldGuardExtension,
} from '../../src/renderer/features/projects/editor/livePreviewExtension';
import { ProjectMarkdownEditor } from '../../src/renderer/features/projects/editor/ProjectMarkdownEditor';
import { ProjectSelectionScope } from '../../src/renderer/features/projects/editor/ProjectSelectionWorkflows';
import { ProjectSnippetPicker } from '../../src/renderer/features/projects/editor/ProjectSnippetPicker';
import { readProjectAutoSavePref } from '../../src/renderer/features/projects/editor/projectDraftStore';
import { createWritingSlash } from '../../src/renderer/features/projects/editor/writing-slash';
import type { RemoteHostPublicEntry } from '../../src/renderer/features/remote/remote-clients-types';
import type { ProjectFileEntry, ProjectFileReadResult } from '../../src/shared/projects';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeEntry(relPath: string, kind: 'dir' | 'file', pinned = false): ProjectFileEntry {
  const name = relPath.split('/').pop() || relPath;
  return {
    name,
    relPath,
    kind,
    ext: kind === 'file' ? '.md' : '',
    size: kind === 'file' ? 256 : 0,
    mtimeMs: 1,
    tier: kind === 'file' ? 'editable' : 'view_only',
    editable: kind === 'file',
    aiReadOnly: false,
    ...(pinned ? { pinned: true } : {}),
  };
}

function makeFileResult(relPath: string, content: string): ProjectFileReadResult {
  return {
    relPath,
    name: relPath.split('/').pop() || relPath,
    ext: '.md',
    mimeType: 'text/markdown',
    size: content.length,
    mtimeMs: 1,
    sha256: 'sha-1',
    content,
    capability: { relPath, tier: 'editable', editable: true, aiReadOnly: false },
  };
}

describe('Desktop project editor layout, unified pinned tree & context menu UX', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it('defaults project Markdown auto-save preference to enabled when unset', () => {
    window.localStorage.clear();
    expect(readProjectAutoSavePref()).toBe(true);
  });

  it('unifies pinned folders and files in one Pinned section, expands pinned folders in place, and toggles tree folders on row click without navigating away', async () => {
    const dirStorageKey = JSON.stringify(['tidehand.project.directories.v2', 'local', 'local', 'prj-ux']);
    window.localStorage.setItem(
      dirStorageKey,
      JSON.stringify({
        pinned: ['01-Plan/Q1'],
        recent: ['03-Archive'],
        sets: [],
      }),
    );

    const onSelectEntry = vi.fn();
    view = renderWithProviders(
      () => (
        <ProjectLeftRail
          project={{
            id: 'prj-ux',
            version: 1,
            name: 'Roadmap',
            rootPath: '/tmp/roadmap',
            extraReadPaths: [],
            leadBotId: 'bot-1',
            memberBotIds: [],
            groupChatIds: [],
            flowIds: [],
            archived: false,
            lastActivityAt: 1,
            createdAt: 1,
            updatedAt: 1,
          }}
          bots={[]}
          groupChats={[]}
          activeEntity={{ kind: 'bot', id: 'bot-1' }}
          railTab="files"
          onRailTabChange={vi.fn()}
          selection={{ kind: 'file', relPath: '01-Plan/Q1/Spec.md' }}
          onSelectEntry={onSelectEntry}
          onSelectConversation={vi.fn()}
          onNewConversation={vi.fn()}
          onConversationRemoved={vi.fn()}
          onOpenSearch={vi.fn()}
          canWrite={true}
          fileRefreshTick={0}
          onFilesMutated={vi.fn()}
        />
      ),
      {
        language: 'en',
        handlers: {
          'projects.files.listDir': ({ relDir } = {}) => {
            if (relDir === '01-Plan/Q1') {
              return {
                relDir,
                entries: [makeEntry('01-Plan/Q1/Spec.md', 'file')],
                pinnedEntries: [],
                aiReadOnlyDir: false,
                truncated: false,
              };
            }
            if (relDir === '01-Plan') {
              return {
                relDir,
                entries: [makeEntry('01-Plan/Q1', 'dir')],
                pinnedEntries: [],
                aiReadOnlyDir: false,
                truncated: false,
              };
            }
            return {
              relDir: '',
              entries: [makeEntry('01-Plan', 'dir'), makeEntry('README.md', 'file')],
              pinnedEntries: [makeEntry('00-Goals/OKR.md', 'file', true)],
              aiReadOnlyDir: false,
              truncated: false,
            };
          },
        },
      },
    );

    await flushUi();
    // Redundant "Back to active chat" button is omitted from the Files rail.
    expect(view.container.querySelector('.project-rail-back-chat')).toBeNull();

    // Wait for directory shortcuts ACL check to verify '01-Plan/Q1' and render inside the unified Pinned group.
    await vi.waitFor(() => {
      const pinnedGroup = view?.container.querySelector('.project-rail-pinned-group');
      expect(pinnedGroup?.textContent).toContain('Pinned (2)');
      expect(pinnedGroup?.textContent).toContain('Q1');
      expect(pinnedGroup?.textContent).toContain('OKR.md');
    });

    // Clicking the pinned folder row expands its children in place without navigating away from the open doc.
    const pinnedDirRow = view.container.querySelector<HTMLElement>(
      '.project-rail-pinned-group [data-project-pinned-entry="01-Plan/Q1"]',
    )!;
    pinnedDirRow.click();
    await flushUi();
    expect(onSelectEntry).not.toHaveBeenCalled();

    await vi.waitFor(() => {
      const nestedPinnedFile = view?.container.querySelector<HTMLElement>(
        '.project-rail-pinned-group [data-project-pinned-entry="01-Plan/Q1/Spec.md"]',
      );
      expect(nestedPinnedFile).toBeTruthy();
    });

    // Clicking a folder row in the main tree expands/collapses it in place rather than opening folder stage.
    const mainDirRow = view.container.querySelector<HTMLElement>('[data-project-entry="01-Plan"]')!;
    mainDirRow.click();
    await flushUi();
    expect(onSelectEntry).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(view?.container.querySelector('[data-project-entry="01-Plan/Q1"]')).toBeTruthy());

    // Alt+Click (or folder menu "Open folder view") explicitly opens the folder stage.
    mainDirRow.dispatchEvent(new MouseEvent('click', { altKey: true, bubbles: true }));
    await flushUi();
    expect(onSelectEntry).toHaveBeenCalledWith({ kind: 'dir', relPath: '01-Plan' });
  });

  it('renders a single-row file toolbar without a trailing close button, hierarchical sibling breadcrumbs, compact mode pill, and ··· overflow menu', async () => {
    const dirStorageKey = JSON.stringify(['tidehand.project.directories.v2', 'local', 'local', 'prj-bar']);
    window.localStorage.setItem(
      dirStorageKey,
      JSON.stringify({
        pinned: ['UnrelatedPinned'],
        recent: ['UnrelatedRecent'],
        sets: [],
      }),
    );

    const onSelectEntry = vi.fn();
    const onToggleAutoSave = vi.fn();
    view = renderWithProviders(
      () => (
        <ProjectFileToolbar
          projectId="prj-bar"
          selection={{ kind: 'file', relPath: '01-Strategy/Q1/Plan.md' }}
          file={makeFileResult('01-Strategy/Q1/Plan.md', '# Plan')}
          dirty={false}
          csvDirty={false}
          saving={false}
          autoSaveEnabled={true}
          autoSaveStatus="idle"
          onToggleAutoSave={onToggleAutoSave}
          onSelectEntry={onSelectEntry}
          folderMode="list"
          onChangeFolderMode={vi.fn()}
          docMode="live_preview"
          onSetDocModeRead={vi.fn()}
          onStartEdit={vi.fn()}
          onCancelTextEdit={vi.fn()}
          onSaveTextEdit={vi.fn()}
          isMarkdownFile={true}
          canEditCurrentFile={true}
          rawCsvMode={false}
          onAddCsvRow={vi.fn()}
          onSaveCsvEdit={vi.fn()}
          relatedList={[]}
          onOpenConversation={vi.fn()}
          readingEnabled={true}
        />
      ),
      {
        language: 'en',
        handlers: {
          'projects.files.listDir': ({ relDir } = {}) => ({
            relDir,
            entries:
              relDir === '01-Strategy/Q1'
                ? [makeEntry('01-Strategy/Q1/Plan.md', 'file'), makeEntry('01-Strategy/Q1/Research.md', 'file')]
                : [],
            pinnedEntries: [],
            aiReadOnlyDir: false,
            truncated: false,
          }),
          'projects.reading.list': () => ({ enabled: false, positions: [] }),
        },
      },
    );

    await flushUi();
    // No trailing close button and no static "Editable" noise, and black Save CTA is hidden while auto-save is active.
    expect(view.container.querySelector('[title="Back to active chat"]')).toBeNull();
    expect(view.container.textContent).not.toContain('Editable');
    expect(view.container.querySelector('.project-neutral-cta')).toBeNull();

    // Hierarchical top-down breadcrumb segments: 01-Strategy -> Q1 -> Plan.md
    const segs = [...view.container.querySelectorAll('.project-crumb-seg')].map((el) => el.textContent?.trim());
    expect(segs).toEqual(['01-Strategy', 'Q1']);
    expect(view.container.querySelector('.project-crumb-leaf')?.textContent?.trim()).toBe('Plan.md');

    // Clicking parent segment 'Q1' lists ONLY siblings in '01-Strategy/Q1', never unrelated pinned/recent dirs.
    const q1Btn = [...view.container.querySelectorAll<HTMLButtonElement>('.project-crumb-seg')].find(
      (b) => b.textContent?.trim() === 'Q1',
    )!;
    q1Btn.click();
    await flushUi();
    await vi.waitFor(() => {
      const menuText = document.querySelector('.project-breadcrumb-menu')?.textContent ?? '';
      expect(menuText).toContain('Research.md');
      expect(menuText).not.toContain('UnrelatedPinned');
      expect(menuText).not.toContain('UnrelatedRecent');
    });

    // Cross-device reading sync lives cleanly inside the ··· document actions menu.
    view.container.querySelector<HTMLButtonElement>('.project-file-more-btn')!.click();
    await flushUi();
    await vi.waitFor(() => {
      const moreText = document.querySelector('.project-file-more-menu')?.textContent ?? '';
      expect(moreText).toContain('Cross-device reading sync');
      expect(moreText).toContain('Auto-save');
    });
  });

  it('hides empty frontmatter panels, collapses populated frontmatter to a summary pill by default, and supports unified Read-mode right-click Quote in chat', async () => {
    const [addSeq, setAddSeq] = createSignal(0);
    const onAskAiSelection = vi.fn();

    view = renderWithProviders(
      () => (
        <div>
          <div class="empty-fm">
            <ProjectFrontmatterPanel
              frontmatter={{}}
              canWrite={true}
              forceAddSeq={addSeq()}
              onPatchFrontmatter={vi.fn(async () => {})}
            />
          </div>
          <div class="populated-fm">
            <ProjectFrontmatterPanel
              frontmatter={{ status: 'drafting', tags: ['roadmap'] }}
              canWrite={true}
              onPatchFrontmatter={vi.fn(async () => {})}
            />
          </div>
          <ProjectEditableDocView
            projectId="prj-read"
            file={makeFileResult('Plan.md', '# Heading\n\nImportant planning paragraph.')}
            isMarkdownFile={true}
            canEditCurrentFile={true}
            docMode="read"
            editDraft=""
            splitPreviewText=""
            scrollLineSeq={0}
            autoSaveEnabled={true}
            autoSaveStatus="idle"
            outlineOpen={false}
            backlinksOpen={false}
            backlinks={[]}
            setReadingContainerRef={() => {}}
            setSplitPreviewScrollRef={() => {}}
            onSplitPreviewScroll={() => {}}
            onEditorScrollRatio={() => {}}
            onToggleAutoSave={() => {}}
            onDraftChange={() => {}}
            onSave={() => {}}
            onOpenLink={() => {}}
            onToggleOutline={() => {}}
            onToggleBacklinks={() => {}}
            onSelectBacklink={() => {}}
            onPatchFrontmatter={async () => {}}
            onFilterByTag={() => {}}
            onReadingInteraction={() => {}}
            resolveLocalImageUrl={async () => null}
            onOpenImageLightbox={() => {}}
            onComposingChange={() => {}}
            onAskAiSelection={onAskAiSelection}
            onAssetSaved={() => {}}
          />
        </div>
      ),
      { language: 'en' },
    );

    await flushUi();
    // Empty frontmatter takes 0 DOM nodes until forceAddSeq is triggered.
    expect(view.container.querySelector('.empty-fm .project-properties-panel')).toBeNull();
    setAddSeq(1);
    await flushUi();
    expect(view.container.querySelector('.empty-fm .project-property-add-form')).toBeTruthy();

    // Populated frontmatter renders as a collapsed summary pill with zero visible delete buttons.
    const pill = view.container.querySelector<HTMLButtonElement>('.populated-fm .project-properties-pill');
    expect(pill).toBeTruthy();
    expect(pill?.textContent).toContain('Properties (2)');
    expect(pill?.textContent).toContain('drafting');
    expect(pill?.textContent).toContain('#roadmap');
    expect(view.container.querySelector('.populated-fm .project-property-del')).toBeNull();

    // Read mode right-click with active text selection opens ProjectDocContextMenu and quotes into chat.
    vi.spyOn(window, 'getSelection').mockReturnValue({
      toString: () => 'Important planning paragraph.',
    } as unknown as Selection);

    const readStage = view.container.querySelector<HTMLElement>('.project-read-prose-stage')!;
    readStage.dispatchEvent(new MouseEvent('contextmenu', { clientX: 120, clientY: 160, bubbles: true }));
    await flushUi();

    const quoteBtn = [...document.querySelectorAll<HTMLButtonElement>('.project-doc-context-menu button')].find((b) =>
      b.textContent?.includes('Quote in chat'),
    );
    expect(quoteBtn).toBeTruthy();
    quoteBtn!.click();
    await flushUi();
    expect(onAskAiSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        selectedText: 'Important planning paragraph.',
      }),
    );
  });

  it('guards folded YAML frontmatter against Backspace corruption, cursor entry, Mod+A deletion, and pure-frontmatter collapse', () => {
    const docWithBody = '---\nstatus: drafting\n---\n# Title\nBody';
    const host = document.createElement('div');
    document.body.appendChild(host);
    const cm = new EditorView({
      state: EditorState.create({
        doc: docWithBody,
        selection: { anchor: 25 },
        extensions: [frontmatterFoldGuardExtension],
      }),
      parent: host,
    });

    try {
      expect(computeHiddenFrontmatterEndPos(cm.state.doc)).toBe(25);

      // Backspace at the first visible body character (pos 25) must NOT delete the newline after '---'.
      deleteCharBackward(cm);
      expect(cm.state.doc.toString()).toBe(docWithBody);
      expect(computeFrontmatterEndPos(cm.state.doc.toString())).toBe(24);
      expect(computeHiddenFrontmatterEndPos(cm.state.doc)).toBe(25);

      // Moving selection into [0, 25) clamps back to pos 25 so the cursor never disappears inside hidden YAML.
      cm.dispatch({ selection: { anchor: 5 } });
      expect(cm.state.selection.main.head).toBe(25);

      // Dispatching Mod-a (and selectAll command) selects only the visible body [25, doc.length], preserving YAML frontmatter.
      cm.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true }));
      expect(cm.state.selection.main.from).toBe(25);
      expect(cm.state.selection.main.to).toBe(docWithBody.length);

      cm.dispatch({ selection: { anchor: 25 } });
      selectAll(cm);
      expect(cm.state.selection.main.from).toBe(25);
      expect(cm.state.selection.main.to).toBe(docWithBody.length);

      // Pure-frontmatter documents without body text never fold to 0 visible lines.
      const pureDoc = EditorState.create({ doc: '---\ntitle: test\n---' }).doc;
      const pureTrailingNewlineDoc = EditorState.create({ doc: '---\ntitle: test\n---\n' }).doc;
      expect(computeHiddenFrontmatterEndPos(pureDoc)).toBe(0);
      expect(computeHiddenFrontmatterEndPos(pureTrailingNewlineDoc)).toBe(0);
    } finally {
      cm.destroy();
      host.remove();
    }
  });

  it('isolates pinned-folder expansion from main tree collapse/expand, preserves Shift+Click folder multi-selection anchors, and resets on project switch', async () => {
    for (const pid of ['prj-ux', 'prj-2']) {
      window.localStorage.setItem(
        JSON.stringify(['tidehand.project.directories.v2', 'local', 'local', pid]),
        JSON.stringify({ pinned: ['01-Plan/Q1'], recent: [], sets: [] }),
      );
    }

    const [projectId, setProjectId] = createSignal('prj-ux');
    view = renderWithProviders(
      () => (
        <ProjectLeftRail
          project={{
            id: projectId(),
            version: 1,
            name: projectId(),
            rootPath: `/tmp/${projectId()}`,
            extraReadPaths: [],
            leadBotId: 'bot-1',
            memberBotIds: [],
            groupChatIds: [],
            flowIds: [],
            archived: false,
            lastActivityAt: 1,
            createdAt: 1,
            updatedAt: 1,
          }}
          bots={[]}
          groupChats={[]}
          activeEntity={{ kind: 'bot', id: 'bot-1' }}
          railTab="files"
          onRailTabChange={vi.fn()}
          selection={{ kind: 'file', relPath: 'README.md' }}
          onSelectEntry={vi.fn()}
          onSelectConversation={vi.fn()}
          onNewConversation={vi.fn()}
          onConversationRemoved={vi.fn()}
          onOpenSearch={vi.fn()}
          canWrite={true}
          fileRefreshTick={0}
          onFilesMutated={vi.fn()}
        />
      ),
      {
        language: 'en',
        handlers: {
          'projects.files.listDir': ({ relDir } = {}) => {
            if (relDir === '01-Plan/Q1') {
              return {
                relDir,
                entries: [makeEntry('01-Plan/Q1/Spec.md', 'file')],
                pinnedEntries: [],
                aiReadOnlyDir: false,
                truncated: false,
              };
            }
            if (relDir === '01-Plan') {
              return {
                relDir,
                entries: [makeEntry('01-Plan/Q1', 'dir'), makeEntry('01-Plan/Child.md', 'file')],
                pinnedEntries: [],
                aiReadOnlyDir: false,
                truncated: false,
              };
            }
            if (relDir === '02-Notes') {
              return {
                relDir,
                entries: [makeEntry('02-Notes/Child.md', 'file')],
                pinnedEntries: [],
                aiReadOnlyDir: false,
                truncated: false,
              };
            }
            return {
              relDir: '',
              entries: [makeEntry('01-Plan', 'dir'), makeEntry('02-Notes', 'dir'), makeEntry('README.md', 'file')],
              pinnedEntries: [],
              aiReadOnlyDir: false,
              truncated: false,
            };
          },
        },
      },
    );

    await flushUi();
    await vi.waitFor(() =>
      expect(view?.container.querySelector('[data-project-pinned-entry="01-Plan/Q1"]')).toBeTruthy(),
    );

    // 1. Expanding pinned '01-Plan/Q1' does NOT expand main-tree '01-Plan'.
    const pinnedRow = view.container.querySelector<HTMLElement>('[data-project-pinned-entry="01-Plan/Q1"]')!;
    pinnedRow.click();
    await flushUi();
    await vi.waitFor(() =>
      expect(view?.container.querySelector('[data-project-pinned-entry="01-Plan/Q1/Spec.md"]')).toBeTruthy(),
    );
    const mainPlanRow = view.container.querySelector<HTMLElement>('[data-project-entry="01-Plan"]')!;
    expect(mainPlanRow.getAttribute('aria-expanded')).toBe('false');

    // 2. Plain-clicking main-tree '01-Plan' expands it AND preserves the anchor for Shift+Click on '02-Notes'.
    mainPlanRow.click();
    await flushUi();
    await vi.waitFor(() => expect(mainPlanRow.getAttribute('aria-expanded')).toBe('true'));

    const mainNotesRow = view.container.querySelector<HTMLElement>('[data-project-entry="02-Notes"]')!;
    mainNotesRow.dispatchEvent(new MouseEvent('click', { shiftKey: true, bubbles: true }));
    await flushUi();
    // Range selection from '01-Plan' (with expanded children '01-Plan/Q1' & '01-Plan/Child.md') through '02-Notes' selects all 4 rows (never losing '01-Plan'!).
    expect(view.container.querySelector('.project-tree-batch')?.textContent).toContain('4 selected');

    // 3. Clicking 'Collapse all folders' collapses main tree while keeping pinned '01-Plan/Q1' expanded & populated.
    const collapseBtn = view.container.querySelector<HTMLButtonElement>('[aria-label="Collapse all folders"]')!;
    collapseBtn.click();
    await flushUi();
    expect(mainPlanRow.getAttribute('aria-expanded')).toBe('false');
    expect(pinnedRow.getAttribute('aria-expanded')).toBe('true');
    expect(view.container.querySelector('[data-project-pinned-entry="01-Plan/Q1/Spec.md"]')).toBeTruthy();

    // 4. Switching project resets pinned expansion cleanly without leaving an empty expanded shell.
    setProjectId('prj-2');
    await flushUi();
    await vi.waitFor(() => {
      const nextPinned = view?.container.querySelector<HTMLElement>('[data-project-pinned-entry="01-Plan/Q1"]');
      expect(nextPinned?.getAttribute('aria-expanded')).toBe('false');
    });
  });

  it('reactively populates selection workflows when readOnly flips, decouples Mod+E from Mod+Shift+E, and keeps Copy/Cut on >12k selections', async () => {
    const [readOnly, setReadOnly] = createSignal(true);
    const longBody = `hello world ${'Long planning text. '.repeat(660)}`;
    const [draft, setDraft] = createSignal(longBody);
    const onSwitchToRead = vi.fn();

    view = renderWithProviders(
      () => (
        <ProjectSelectionScope
          value={{
            project: { id: 'prj-cm' },
            selection: { kind: 'file', relPath: 'Plan.md' },
            dailyJournalEnabled: true,
            get canWrite() {
              return !readOnly();
            },
            canManage: true,
            onFileMutated: vi.fn(),
            onSelectEntry: vi.fn(),
          }}
        >
          <ProjectMarkdownEditor
            projectId="prj-cm"
            relPath="Plan.md"
            value={draft()}
            mode="live_preview"
            isMarkdown={true}
            readOnly={readOnly()}
            onChange={setDraft}
            onSave={vi.fn()}
            onSwitchToRead={onSwitchToRead}
          />
        </ProjectSelectionScope>
      ),
      { language: 'en' },
    );

    await flushUi();
    // Flip readOnly from true -> false and verify workflows register reactively without Solid 2.0 scope errors.
    setReadOnly(false);
    await flushUi();

    const cmRoot = view.container.querySelector<HTMLElement>('.cm-editor')!;
    const cm = EditorView.findFromDOM(cmRoot)!;
    expect(cm).toBeTruthy();

    // Select 'hello world' (0..11) and verify right-click menu exposes reactive selection workflows.
    cm.dispatch({ selection: { anchor: 0, head: 11 } });
    cm.contentDOM.dispatchEvent(new MouseEvent('contextmenu', { clientX: 80, clientY: 90, bubbles: true }));
    await flushUi();

    const menuTextSmall = document.querySelector('.project-doc-context-menu')?.textContent ?? '';
    expect(menuTextSmall).toContain('Edit lines');
    expect(menuTextSmall).toContain('Extract to new note');
    expect(menuTextSmall).toContain('Append to…');

    // Close context menu, then press Mod+E -> switches to Read mode without inserting backticks.
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushUi();

    cm.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', ctrlKey: true, bubbles: true }));
    expect(onSwitchToRead).toHaveBeenCalledTimes(1);
    expect(cm.state.sliceDoc(0, 13)).toBe('hello world L');

    // Press Mod+Shift+E -> wraps 'hello world' in inline code backticks.
    cm.contentDOM.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'E', keyCode: 69, shiftKey: true, ctrlKey: true, bubbles: true }),
    );
    expect(cm.state.sliceDoc(0, 13)).toBe('`hello world`');

    // Select the entire >12,000-character document and right-click -> Copy, Cut, and Extract remain available!
    expect(cm.state.doc.length).toBeGreaterThan(12_000);
    cm.dispatch({ selection: { anchor: 0, head: cm.state.doc.length } });
    cm.contentDOM.dispatchEvent(new MouseEvent('contextmenu', { clientX: 100, clientY: 110, bubbles: true }));
    await flushUi();

    const menuTextLarge = document.querySelector('.project-doc-context-menu')?.textContent ?? '';
    expect(menuTextLarge).toContain('Copy');
    expect(menuTextLarge).toContain('Cut');
    expect(menuTextLarge).toContain('Extract to new note');
    expect(menuTextLarge).not.toContain('Polish');
  });

  it('hides unsupported remote host reading-sync and snippet-library items, shows manual Save when conflict-paused, and deduplicates .xlsx history', async () => {
    const legacyHost: RemoteHostPublicEntry = {
      hostId: 'host-legacy',
      alias: 'Legacy Studio Mac',
      hostName: 'Legacy Studio Mac',
      fingerprint: 'fp-legacy',
      relayUrl: 'wss://relay.example.com',
      pairedAt: 1,
      connectionState: { kind: 'online', route: 'relay', connectedAt: 1 },
      subscriptionMode: 'full',
      pendingAttentionCount: 0,
      capabilities: ['projects-v1'],
    };

    const onSaveTextEdit = vi.fn();
    view = renderWithProviders(
      () => {
        const writing = createWritingSlash({
          projectId: 'prj-rem',
          relPath: 'Plan.md',
        });
        return (
          <div>
            <ProjectFileToolbar
              projectId="prj-rem"
              selection={{ kind: 'file', relPath: 'Plan.md' }}
              file={makeFileResult('Plan.md', '# Plan')}
              dirty={true}
              csvDirty={false}
              saving={false}
              autoSaveEnabled={true}
              autoSaveStatus="paused"
              onToggleAutoSave={vi.fn()}
              folderMode="list"
              onChangeFolderMode={vi.fn()}
              docMode="live_preview"
              onSetDocModeRead={vi.fn()}
              onStartEdit={vi.fn()}
              onCancelTextEdit={vi.fn()}
              onSaveTextEdit={onSaveTextEdit}
              isMarkdownFile={true}
              canEditCurrentFile={true}
              rawCsvMode={false}
              onAddCsvRow={vi.fn()}
              onSaveCsvEdit={vi.fn()}
              relatedList={[]}
              onOpenConversation={vi.fn()}
              readingEnabled={true}
            />
            <div class="xlsx-toolbar">
              <ProjectFileToolbar
                projectId="prj-rem"
                selection={{ kind: 'file', relPath: 'Budget.xlsx' }}
                file={{
                  ...makeFileResult('Budget.xlsx', ''),
                  ext: '.xlsx',
                  capability: { relPath: 'Budget.xlsx', tier: 'editable', editable: true, aiReadOnly: false },
                }}
                dirty={false}
                csvDirty={false}
                saving={false}
                folderMode="list"
                onChangeFolderMode={vi.fn()}
                docMode="read"
                onSetDocModeRead={vi.fn()}
                onStartEdit={vi.fn()}
                onCancelTextEdit={vi.fn()}
                onSaveTextEdit={vi.fn()}
                isMarkdownFile={false}
                canEditCurrentFile={true}
                effectiveEditable={true}
                rawCsvMode={false}
                onAddCsvRow={vi.fn()}
                onSaveCsvEdit={vi.fn()}
                relatedList={[]}
                onOpenConversation={vi.fn()}
              />
            </div>
            <ProjectSnippetPicker
              projectId="prj-rem"
              writing={writing}
              editor={() => undefined}
              relPath="Plan.md"
              position={0}
              anchorPoint={{ x: 40, y: 40 }}
              close={vi.fn()}
            />
          </div>
        );
      },
      { language: 'en', remoteHost: legacyHost },
    );

    await flushUi();

    // Conflict-paused Markdown toolbar shows both 'Auto-save paused (conflict)' status and manual 'Save' CTA.
    expect(view.container.textContent).toContain('Auto-save paused (conflict)');
    const saveCta = view.container.querySelector<HTMLButtonElement>('.project-neutral-cta');
    expect(saveCta?.textContent).toContain('Save');
    saveCta!.click();
    expect(onSaveTextEdit).toHaveBeenCalledWith(false);

    // Legacy remote host without project-reading-v1 omits 'Cross-device reading sync' header in ··· menu.
    // Note: dirty={false} on xlsx toolbar lets us inspect ··· menu cleanly as well!
    const xlsxMoreBtn = view.container.querySelector<HTMLButtonElement>('.xlsx-toolbar .project-file-more-btn')!;
    xlsxMoreBtn.click();
    await flushUi();
    const moreText = document.querySelector('.project-file-more-menu')?.textContent ?? '';
    expect(moreText).not.toContain('Cross-device reading sync');
    // .xlsx renders dedicated toolbar clock button and does NOT duplicate 'Local history' inside ··· menu.
    expect(view.container.querySelector('.xlsx-toolbar [aria-label="Local history"]')).toBeTruthy();
    expect(moreText).not.toContain('Local history');

    // Legacy remote host without project-snippets-v1 omits 'My project snippets' button in ProjectSnippetPicker.
    const snippetMenuText = document.querySelector('.project-snippet-popover')?.textContent ?? '';
    expect(snippetMenuText).toContain('Meeting notes');
    expect(snippetMenuText).not.toContain('My project snippets');
  });

  it('guards Read-mode extract against self-collision and project switches, and isolates Split preview context menu & Mod+Shift+L', async () => {
    const [projectId, setProjectId] = createSignal('prj-a');
    const [docMode, setDocMode] = createSignal<'read' | 'split'>('read');
    const writeCalls: unknown[] = [];
    const onAskAiSelection = vi.fn();
    const onSwitchToEdit = vi.fn();

    view = renderWithProviders(
      () => (
        <ProjectEditableDocView
          projectId={projectId()}
          file={makeFileResult('Plan.md', '# Heading\n\nParagraph to extract.')}
          isMarkdownFile={true}
          canEditCurrentFile={true}
          docMode={docMode()}
          editDraft={'# Heading\n\nParagraph to extract.'}
          splitPreviewText={'# Heading\n\nParagraph to extract.'}
          scrollLineSeq={0}
          autoSaveEnabled={true}
          autoSaveStatus="idle"
          outlineOpen={false}
          backlinksOpen={false}
          backlinks={[]}
          setReadingContainerRef={() => {}}
          setSplitPreviewScrollRef={() => {}}
          onSplitPreviewScroll={() => {}}
          onEditorScrollRatio={() => {}}
          onToggleAutoSave={() => {}}
          onDraftChange={() => {}}
          onSave={() => {}}
          onOpenLink={() => {}}
          onToggleOutline={() => {}}
          onToggleBacklinks={() => {}}
          onSelectBacklink={() => {}}
          onPatchFrontmatter={async () => {}}
          onFilterByTag={() => {}}
          onReadingInteraction={() => {}}
          resolveLocalImageUrl={async () => null}
          onOpenImageLightbox={() => {}}
          onComposingChange={() => {}}
          onAskAiSelection={onAskAiSelection}
          onSwitchToEdit={onSwitchToEdit}
          onAssetSaved={() => {}}
        />
      ),
      {
        language: 'en',
        handlers: {
          'projects.files.writeText': (input) => {
            writeCalls.push(input);
            return { relPath: 'Out.md', sha256: 'sha-2', size: 10, mtimeMs: 2 };
          },
        },
      },
    );

    await flushUi();

    vi.spyOn(window, 'getSelection').mockReturnValue({
      toString: () => 'Paragraph to extract.',
    } as unknown as Selection);

    const readStage = view.container.querySelector<HTMLElement>('.project-read-prose-stage')!;
    readStage.dispatchEvent(new MouseEvent('contextmenu', { clientX: 100, clientY: 120, bubbles: true }));
    await flushUi();

    const extractBtn = [...document.querySelectorAll<HTMLButtonElement>('.project-doc-context-menu button')].find((b) =>
      b.textContent?.includes('Extract to new note'),
    )!;
    expect(extractBtn).toBeTruthy();
    extractBtn.click();
    await flushUi();

    // Attempt self-collision ('Plan.md') -> must reject without invoking projects.files.writeText.
    const modalInput = document.querySelector<HTMLInputElement>('dialog[open] input, .dialog input')!;
    expect(modalInput).toBeTruthy();
    modalInput.value = 'Plan.md';
    modalInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();
    const form = modalInput.closest('form')!;
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushUi();
    expect(writeCalls).toHaveLength(0);

    // Switching projectId while the Read-mode extract modal is open closes the modal immediately.
    setProjectId('prj-b');
    await flushUi();
    expect(document.querySelector('dialog[open] input, .dialog input')).toBeNull();

    // Switch to Split mode: right-clicking the right preview pane without selection must NOT offer 'Edit in Live Preview'.
    setDocMode('split');
    await flushUi();
    vi.spyOn(window, 'getSelection').mockReturnValue({
      toString: () => '',
    } as unknown as Selection);

    const splitPreview = view.container.querySelector<HTMLElement>('.project-split-pane.is-preview')!;
    splitPreview.dispatchEvent(new MouseEvent('contextmenu', { clientX: 200, clientY: 140, bubbles: true }));
    await flushUi();
    const splitMenuText = document.querySelector('.project-doc-context-menu')?.textContent ?? '';
    expect(splitMenuText).not.toContain('Edit in Live Preview');

    // Mod+Shift+L in Split mode with active selection quotes into chat.
    vi.spyOn(window, 'getSelection').mockReturnValue({
      toString: () => 'Split preview quote',
    } as unknown as Selection);
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'L', shiftKey: true, metaKey: true, ctrlKey: true, bubbles: true }),
    );
    expect(onAskAiSelection).toHaveBeenCalledWith(expect.objectContaining({ selectedText: 'Split preview quote' }));
  });
});
