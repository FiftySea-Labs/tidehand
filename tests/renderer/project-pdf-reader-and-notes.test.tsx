import { createSignal } from 'solid-js';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ProjectFsDeltaEvent } from '../../src/shared/projects';
import type {
  ProjectActiveSelection,
  ProjectFileReadResult,
  ProjectRecord,
} from '../../src/renderer/features/projects/live-types';
import { ProjectFileStage } from '../../src/renderer/features/projects/ProjectFileStage';
import { ProjectPdfNotesStage } from '../../src/renderer/features/projects/ProjectPdfAndImageStage';
import { extractCitedPdfPages } from '../../src/renderer/features/projects/ProjectPdfNotesPane';
import { normalizePdfSelectionText } from '../../src/renderer/features/projects/ProjectPdfReader';
import { toast } from '../../src/renderer/ui/toast';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makePdfFile(overrides?: Partial<ProjectFileReadResult>): ProjectFileReadResult {
  return {
    relPath: 'research/handbook.pdf',
    name: 'handbook.pdf',
    ext: '.pdf',
    size: 245_760,
    mtimeMs: 1_700_000_000_000,
    sha256: 'sha-pdf-1',
    capability: {
      relPath: 'research/handbook.pdf',
      tier: 'view_only',
      editable: false,
      aiReadOnly: true,
      companionNotesRelPath: 'research/handbook.notes.md',
    },
    ...overrides,
  };
}

describe('Desktop PDF reader & companion notes UX', () => {
  let view: RenderedView | undefined;

  beforeAll(() => {
    // jsdom omits Range layout rect APIs invoked asynchronously by CodeMirror 6's rAF measure pass.
    if (typeof Range !== 'undefined') {
      const proto = Range.prototype as unknown as {
        getClientRects?: () => DOMRectList;
        getBoundingClientRect?: () => DOMRect;
      };
      if (typeof proto.getClientRects !== 'function') {
        proto.getClientRects = () =>
          ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
      }
      if (typeof proto.getBoundingClientRect !== 'function') {
        proto.getBoundingClientRect = () =>
          ({ x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0, toJSON: () => ({}) }) as DOMRect;
      }
    }
  });

  afterEach(() => {
    toast.reset();
    view?.unmount();
    view = undefined;
  });

  it('normalizePdfSelectionText cleans CJK line-wrap spaces while preserving Latin and numeric spacing', () => {
    expect(normalizePdfSelectionText('红利 策略\n在不同 市场')).toBe('红利策略在不同市场');
    expect(normalizePdfSelectionText('4% 分红 + 2% 价格增长 = 6% 总回报')).toBe('4% 分红 + 2% 价格增长 = 6% 总回报');
    expect(normalizePdfSelectionText('  Hello   world \n  page 2 ')).toBe('Hello world page 2');
  });

  it('extractCitedPdfPages extracts unique sorted positive page anchors and ignores links, code, and other PDFs', () => {
    const md = [
      '# Notes',
      '- See [p.5] and [handbook.pdf p.2]',
      '- Also [p.5-7] and [p.1]',
      '- Ignore [other.pdf p.8] and [link p.9](https://example.com)',
      '```md',
      '- Ignore [p.12] inside fenced code',
      '```',
    ].join('\n');
    expect(extractCitedPdfPages(md, 'handbook.pdf')).toEqual([1, 2, 5]);
    expect(extractCitedPdfPages(undefined, 'handbook.pdf')).toEqual([]);
  });

  it('renders PDF-first split view with resizer, cited page jump rail, and standalone note opening', async () => {
    const onCitationClick = vi.fn();
    const onOpenStandalone = vi.fn();
    const onToggleCheckbox = vi.fn();
    const notesContent = [
      '# handbook Notes',
      '',
      '## Key takeaways',
      '',
      '> Dividend reinvestment compounds return.',
      '> — [p.2]',
      '',
      '- [ ] Verify FCF coverage [p.5]',
    ].join('\n');

    view = renderWithProviders(
      () => {
        const [pdfView, setPdfView] = createSignal<'source' | 'split' | 'notes'>('split');
        return (
          <ProjectPdfNotesStage
            projectId="prj-1"
            file={makePdfFile()}
            canWrite={true}
            saving={false}
            pdfView={pdfView()}
            onChangePdfView={setPdfView}
            pdfPageAnchor={2}
            pdfPageJumpSeq={0}
            pdfTotalPages={9}
            onPageChange={() => {}}
            companionNotesRelPath="research/handbook.notes.md"
            companionNotesExists={true}
            companionNotesContent={notesContent}
            notesEditing={false}
            notesMode="live_preview"
            notesDirty={false}
            notesDraft={notesContent}
            onStartNotesEdit={() => {}}
            onFinishNotesEdit={() => {}}
            onCancelNotesEdit={() => {}}
            onChangeNotesDraft={() => {}}
            onSaveCompanionNotes={() => {}}
            onToggleNotesCheckbox={(idx) => {
              onToggleCheckbox(idx);
              return true;
            }}
            onClipToNotes={() => {}}
            onCompanionCitationClick={onCitationClick}
            onOpenLink={() => {}}
            onOpenStandaloneNotes={onOpenStandalone}
          />
        );
      },
      {
        language: 'en',
        handlers: {
          'projects.files.pdfInfo': () => ({ pageCount: 9, outline: [] }),
        },
      },
    );

    await flushUi(4);

    // Split view includes PDF pane, draggable col resizer, and companion notes pane.
    expect(view.container.querySelector('.project-pdf-split')).not.toBeNull();
    expect(view.container.querySelector('.project-pdf-col-resizer')).not.toBeNull();
    expect(view.container.querySelector('.project-pdf-notes-pane.is-split')).not.toBeNull();

    // Cited pages rail lists p.2 and p.5 and triggers citation jump on click.
    const railChips = Array.from(view.container.querySelectorAll<HTMLButtonElement>('.project-pdf-cited-rail button'));
    expect(railChips.map((b) => b.textContent?.trim())).toEqual(['p.2', 'p.5']);
    railChips[1]!.click();
    expect(onCitationClick).toHaveBeenCalledWith({ page: 5 });

    // Clicking standalone note button opens the `.notes.md` file directly.
    const openStandaloneBtn = view.container.querySelector<HTMLButtonElement>('button[title="Open note file"]');
    expect(openStandaloneBtn).not.toBeNull();
    openStandaloneBtn!.click();
    expect(onOpenStandalone).toHaveBeenCalledWith('research/handbook.notes.md');

    // Interactive checkbox in Read mode delegates cleanly.
    const checkbox = view.container.querySelector<HTMLInputElement>(
      '.project-pdf-notes-read-content input[type="checkbox"]',
    );
    expect(checkbox).not.toBeNull();
    checkbox!.click();
    expect(onToggleCheckbox).toHaveBeenCalledWith(0);

    // Switching to Notes-only switches to frameless full editorial canvas.
    const notesTab = Array.from(
      view.container.querySelectorAll<HTMLButtonElement>('.project-pdf-stage-header button'),
    ).find((b) => b.textContent?.trim() === 'Notes');
    expect(notesTab).not.toBeNull();
    notesTab!.click();
    await flushUi(3);
    expect(view.container.querySelector('.project-pdf-notes-pane.is-full')).not.toBeNull();
    expect(view.container.querySelector('.project-pdf-reader')).toBeNull();
    expect(view.container.querySelector('.project-pdf-notes-pane .project-mode-pill')).not.toBeNull();
  });

  it('renders calm actionable empty state in Notes-only mode without duplicate header actions', async () => {
    const onStartEdit = vi.fn();
    const onAskPrompt = vi.fn();

    view = renderWithProviders(
      () => (
        <ProjectPdfNotesStage
          projectId="prj-1"
          file={makePdfFile({
            capability: { relPath: 'research/handbook.pdf', tier: 'view_only', editable: false, aiReadOnly: true },
          })}
          canWrite={true}
          saving={false}
          pdfView="notes"
          onChangePdfView={() => {}}
          pdfPageAnchor={1}
          pdfPageJumpSeq={0}
          pdfTotalPages={4}
          onPageChange={() => {}}
          companionNotesRelPath="research/handbook.notes.md"
          companionNotesExists={false}
          companionNotesContent={undefined}
          notesEditing={false}
          notesMode="live_preview"
          notesDirty={false}
          notesDraft=""
          onStartNotesEdit={onStartEdit}
          onFinishNotesEdit={() => {}}
          onCancelNotesEdit={() => {}}
          onChangeNotesDraft={() => {}}
          onSaveCompanionNotes={() => {}}
          onToggleNotesCheckbox={() => true}
          onClipToNotes={() => {}}
          onAskPdfPrompt={onAskPrompt}
          onCompanionCitationClick={() => {}}
          onOpenLink={() => {}}
        />
      ),
      { language: 'en' },
    );

    await flushUi(3);

    expect(view.container.querySelector('.project-pdf-notes-empty')).not.toBeNull();
    // Header does not duplicate Start writing / Summarize when empty state is already centered.
    expect(view.container.querySelector('.project-pdf-notes-actions button')).toBeNull();

    const emptyButtons = Array.from(
      view.container.querySelectorAll<HTMLButtonElement>('.project-pdf-notes-empty-actions button'),
    );
    expect(emptyButtons.length).toBe(2);
    emptyButtons[0]!.click();
    expect(onStartEdit).toHaveBeenCalledWith('live_preview');

    emptyButtons[1]!.click();
    expect(onAskPrompt).toHaveBeenCalledTimes(1);
    expect(onAskPrompt.mock.calls[0]?.[0]).toMatchObject({ sendImmediately: true });
  });

  it('preserves cross-file [file.pdf p.N] citation jump and exits empty state when companion notes arrive via FS delta', async () => {
    const project: ProjectRecord = {
      id: 'prj-1',
      version: 1,
      name: 'Research',
      rootPath: '/tmp/research',
      extraReadPaths: [],
      leadBotId: 'bot-1',
      memberBotIds: ['bot-1'],
      groupChatIds: [],
      flowIds: [],
      archived: false,
      lastActivityAt: 1_700_000_000_000,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    };
    let notesCreated = false;
    const [selection, setSelection] = createSignal<ProjectActiveSelection>({ kind: 'file', relPath: 'summary.md' });
    const [jump, setJump] = createSignal<{ page: number; seq: number } | undefined>(undefined);
    const [fsDelta, setFsDelta] = createSignal<{ seq: number; event: ProjectFsDeltaEvent } | undefined>(undefined);

    view = renderWithProviders(
      () => (
        <ProjectFileStage
          project={project}
          selection={selection()}
          isFullWidth={true}
          canWrite={true}
          lastFsDelta={fsDelta()}
          pdfTargetPage={jump()?.page}
          pdfTargetPageSeq={jump()?.seq}
          onSelectEntry={() => {}}
          onOpenConversation={() => {}}
          onFileMutated={() => {}}
        />
      ),
      {
        language: 'en',
        handlers: {
          'projects.files.read': (params) => {
            const rel = (params as { relPath: string }).relPath;
            if (rel === 'summary.md') {
              return {
                relPath: 'summary.md',
                name: 'summary.md',
                ext: '.md',
                size: 16,
                mtimeMs: 1_700_000_000_000,
                sha256: 'md-1',
                content: '# Summary',
                capability: { relPath: 'summary.md', tier: 'editable', editable: true, aiReadOnly: false },
              };
            }
            if (rel === 'research/handbook.pdf') {
              return makePdfFile({
                capability: {
                  relPath: 'research/handbook.pdf',
                  tier: 'view_only',
                  editable: false,
                  aiReadOnly: true,
                  ...(notesCreated ? { companionNotesRelPath: 'research/handbook.notes.md' } : {}),
                },
              });
            }
            if (rel === 'research/handbook.notes.md' && notesCreated) {
              return {
                relPath: 'research/handbook.notes.md',
                name: 'handbook.notes.md',
                ext: '.md',
                size: 64,
                mtimeMs: 1_700_000_000_000,
                sha256: 'notes-created',
                content: '# handbook Notes\n\n- Key takeaway [p.5]\n',
                capability: {
                  relPath: 'research/handbook.notes.md',
                  tier: 'editable',
                  editable: true,
                  aiReadOnly: false,
                },
              };
            }
            throw new Error(`Not found: ${rel}`);
          },
          'projects.files.pdfInfo': () => ({ pageCount: 9, outline: [] }),
          'projects.files.propertiesSummary': () => ({ tags: [], properties: {} }),
          'projects.files.backlinks': () => ({ backlinks: [] }),
          'projects.conversations.forFile': () => ({ conversations: [] }),
        },
      },
    );

    await flushUi(5);

    // 1. Cross-file citation jump from `summary.md` to `handbook.pdf p.5` must land on page 5 (not reset to 1).
    setSelection({ kind: 'file', relPath: 'research/handbook.pdf' });
    setJump({ page: 5, seq: 1 });
    await flushUi(6);
    const pageInput = view.container.querySelector<HTMLInputElement>('.project-pdf-page-input');
    expect(pageInput?.value).toBe('5');

    // 2. Switch to Notes view via the compact mode pill in the unified single-row file header (zero duplicate inner .project-pdf-stage-header),
    // then simulate AI writing `handbook.notes.md` via FS delta -> exits empty state.
    expect(view.container.querySelector('.project-pdf-stage-header')).toBeNull();
    view.container.querySelector<HTMLButtonElement>('.project-file-toolbar .project-mode-pill')!.click();
    await flushUi(2);
    const notesOpt = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.project-mode-menu button')).find(
      (b) => b.textContent?.trim() === 'Notes',
    );
    notesOpt!.click();
    await flushUi(3);
    expect(view.container.querySelector('.project-pdf-notes-empty')).not.toBeNull();

    notesCreated = true;
    setFsDelta({
      seq: 1,
      event: {
        projectId: 'prj-1',
        relPaths: ['research/handbook.notes.md'],
        fullRefresh: false,
        manifestChanged: false,
        automationsChanged: false,
        memoryChanged: false,
      },
    });
    await flushUi(6);
    expect(view.container.querySelector('.project-pdf-notes-empty')).toBeNull();
    expect(view.container.textContent).toContain('Key takeaway');
  });

  it('does not replay consumed + p.N snippet on re-enter edit and preserves leading horizontal rule after frontmatter', async () => {
    const initial = '---\ntitle: Notes\n---\n---\n## Key Section\nBody\n---\n## End\n';
    const [editing, setEditing] = createSignal(false);
    const [draft, setDraft] = createSignal(initial);

    view = renderWithProviders(
      () => (
        <ProjectPdfNotesStage
          projectId="prj-1"
          file={makePdfFile()}
          canWrite={true}
          saving={false}
          pdfView="notes"
          onChangePdfView={() => {}}
          pdfPageAnchor={2}
          pdfPageJumpSeq={0}
          pdfTotalPages={9}
          onPageChange={() => {}}
          companionNotesRelPath="research/handbook.notes.md"
          companionNotesExists={true}
          companionNotesContent={initial}
          notesEditing={editing()}
          notesMode="live_preview"
          notesDirty={draft() !== initial}
          notesDraft={draft()}
          onStartNotesEdit={() => setEditing(true)}
          onFinishNotesEdit={() => setEditing(false)}
          onCancelNotesEdit={() => {
            setDraft(initial);
            setEditing(false);
          }}
          onChangeNotesDraft={setDraft}
          onSaveCompanionNotes={() => {}}
          onToggleNotesCheckbox={() => false}
          onClipToNotes={() => {}}
          onCompanionCitationClick={() => {}}
          onOpenLink={() => {}}
        />
      ),
      { language: 'en' },
    );

    await flushUi(4);

    // Leading `---` after frontmatter must NOT be double-stripped (Key Section remains visible).
    expect(view.container.textContent).toContain('Key Section');

    // Enter edit mode via compact mode pill -> click `+ Insert [p.2]` once -> exit -> re-enter edit mode: must NOT insert a second `[p.2]`.
    const selectNotesMode = async (label: string) => {
      view!.container.querySelector<HTMLButtonElement>('.project-pdf-notes-pane .project-mode-pill')!.click();
      await flushUi(2);
      const opt = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.project-mode-menu button')).find(
        (b) => b.textContent?.trim() === label,
      );
      opt!.click();
      await flushUi(4);
    };

    await selectNotesMode('Live Preview');

    const insertBtn = view.container.querySelector<HTMLButtonElement>('.project-pdf-insert-anchor-btn');
    insertBtn!.click();
    await flushUi(4);
    const afterFirstInsert = draft();
    expect((afterFirstInsert.match(/\[p\.2\]/g) ?? []).length).toBe(1);

    // Exit to Read and re-enter Live Preview -> draft must remain unchanged (no duplicate insert).
    await selectNotesMode('Read');
    await selectNotesMode('Live Preview');
    expect(draft()).toBe(afterFirstInsert);
  });
});
