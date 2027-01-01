import assert from 'node:assert/strict';
import test from 'node:test';

import { ALL_TIDEHAND_KEY_COMMANDS, type TideHandKeyCommandId } from '../keyboard/keyCommands';
import { buildMobileSelectionActionPlan } from '../selection/selectionActionPlan';
import {
  isMobileAutoSaveEligibleFile,
  readMobileProjectAutoSavePref,
  writeMobileProjectAutoSavePref,
} from './editor/mobileAutoSavePref';
import {
  buildProjectShareCacheUri,
  reconcileActiveSliceAfterProgrammaticEdit,
  reconcileInPlaceSaveBaseline,
  resolveExtractedNoteCollision,
  sanitizeProjectShareFileStem,
  splitMarkdownIntoEditableBlocks,
  suggestExtractedNoteName,
} from './editor/mobileEditorDomainHelpers';
import { executeHistoryStepWithRollback, pruneTabHistoryPrefix } from './navigation/useMobileProjectTabs';
import type { MobileProjectDirResponse } from './projectClient';
import { resolvePadProjectGeometry } from './projectLayoutAndAcl';
import {
  buildMobileProjectPinScopeKey,
  clearMobilePinnedProjectDirsForHost,
  parentFolderBadgeLabel,
  readMobilePinnedProjectDirs,
  remapMobilePinnedProjectDirsOnMove,
  removeMobilePinnedProjectDirPrefix,
  resolveProjectEntryIcon,
  splitClickablePathSegments,
  toggleMobilePinnedProjectDir,
} from './tree/projectPinnedDirsStore';
import { computeVerifiedPinnedDirs } from './tree/useMobileProjectTree';

test('iPad project stage defaults to full-width document reading/editing across tablet widths', () => {
  for (const width of [900, 1024, 1180, 1210, 1366]) {
    const geo = resolvePadProjectGeometry(width);
    assert.equal(geo.useWideSplit, true);
    assert.equal(geo.shouldDefaultSplitChat, false);
  }
  const phone = resolvePadProjectGeometry(402);
  assert.equal(phone.useWideSplit, false);
  assert.equal(phone.shouldDefaultSplitChat, false);
});

test('pinned directories store isolates scopes, remaps/prunes on move/delete, and wipes cleanly on host revocation (CR P0-5)', () => {
  const scopeA = buildMobileProjectPinScopeKey({
    hostId: 'host-a',
    fenceKey: 'host-a:owner:1',
    projectId: 'proj-1',
  });
  const scopeB = buildMobileProjectPinScopeKey({
    hostId: 'host-a',
    fenceKey: 'host-a:member-2:3',
    projectId: 'proj-1',
  });
  const scopeDemo = buildMobileProjectPinScopeKey({
    hostId: 'host-a',
    fenceKey: 'demo:owner:0',
    projectId: 'proj-1',
  });
  const scopeOtherHost = buildMobileProjectPinScopeKey({
    hostId: 'host-b',
    fenceKey: 'host-b:owner:1',
    projectId: 'proj-1',
  });

  clearMobilePinnedProjectDirsForHost();

  assert.deepEqual(readMobilePinnedProjectDirs(scopeA), []);
  toggleMobilePinnedProjectDir(scopeA, '/01-Strategy/');
  toggleMobilePinnedProjectDir(scopeA, '01-Strategy/Q1-Roadmap');
  toggleMobilePinnedProjectDir(scopeA, '02-Research');
  toggleMobilePinnedProjectDir(scopeDemo, '99-Demo-Only');
  toggleMobilePinnedProjectDir(scopeOtherHost, '01-OtherHost');

  assert.deepEqual(readMobilePinnedProjectDirs(scopeA), ['01-Strategy', '01-Strategy/Q1-Roadmap', '02-Research']);
  assert.deepEqual(readMobilePinnedProjectDirs(scopeB), []);
  assert.deepEqual(readMobilePinnedProjectDirs(scopeDemo), ['99-Demo-Only']);

  remapMobilePinnedProjectDirsOnMove(scopeA, '01-Strategy', '10-Archive/Strategy');
  assert.deepEqual(readMobilePinnedProjectDirs(scopeA), [
    '10-Archive/Strategy',
    '10-Archive/Strategy/Q1-Roadmap',
    '02-Research',
  ]);

  removeMobilePinnedProjectDirPrefix(scopeA, '10-Archive');
  assert.deepEqual(readMobilePinnedProjectDirs(scopeA), ['02-Research']);

  // Host revocation/unpair wipes all principals on `host-a` without touching `demo` or `host-b`
  toggleMobilePinnedProjectDir(scopeB, '03-Shared');
  clearMobilePinnedProjectDirsForHost('host-a');
  assert.deepEqual(readMobilePinnedProjectDirs(scopeA), []);
  assert.deepEqual(readMobilePinnedProjectDirs(scopeB), []);
  assert.deepEqual(readMobilePinnedProjectDirs(scopeDemo), ['99-Demo-Only']);
  assert.deepEqual(readMobilePinnedProjectDirs(scopeOtherHost), ['01-OtherHost']);

  clearMobilePinnedProjectDirsForHost();
  assert.deepEqual(readMobilePinnedProjectDirs(scopeDemo), []);
  assert.deepEqual(readMobilePinnedProjectDirs(scopeOtherHost), []);
});

test('computeVerifiedPinnedDirs drops externally deleted top-level folders even if previously verified (CR P1-2)', () => {
  const rootWithStrategy: MobileProjectDirResponse = {
    relDir: '',
    aiReadOnlyDir: false,
    truncated: false,
    pinnedEntries: [],
    entries: [
      {
        name: '01-Strategy',
        relPath: '01-Strategy',
        kind: 'dir',
        ext: '',
        size: 0,
        mtimeMs: 1,
        tier: 'view_only',
        editable: false,
        aiReadOnly: false,
      },
    ],
  };
  const rootAfterExternalDelete: MobileProjectDirResponse = {
    relDir: '',
    aiReadOnlyDir: false,
    truncated: false,
    pinnedEntries: [],
    entries: [],
  };

  // Initially present in root + nested folder verified
  const initial = computeVerifiedPinnedDirs({
    pinnedDirs: ['01-Strategy', '01-Strategy/Q1', '09-Revoked'],
    rootData: rootWithStrategy,
    verifiedMap: { '01-Strategy': true, '01-Strategy/Q1': true, '09-Revoked': false },
    branches: {},
  });
  assert.deepEqual(initial, ['01-Strategy', '01-Strategy/Q1']);

  // After `01-Strategy` is externally deleted on desktop, fresh rootData omits it -> immediately pruned!
  const afterDelete = computeVerifiedPinnedDirs({
    pinnedDirs: ['01-Strategy', '01-Strategy/Q1'],
    rootData: rootAfterExternalDelete,
    verifiedMap: { '01-Strategy': true, '01-Strategy/Q1': true },
    branches: {},
  });
  assert.deepEqual(afterDelete, ['01-Strategy/Q1']);
});

test('reconcileInPlaceSaveBaseline prevents FILE_CONFLICT on in-flight typing and autoTouchFrontmatter (CR P0-1)', () => {
  // PoC 1A: User typed "C" while auto-save of "AB" (sha1 -> sha2) was in flight
  const inFlight = reconcileInPlaceSaveBaseline({
    snapshotDraft: 'AB',
    currentDraft: 'ABC',
    savedContent: 'AB',
    savedSha256: 'sha2',
  });
  assert.deepEqual(inFlight.nextBase, { content: 'AB', sha256: 'sha2' });
  assert.equal(inFlight.nextDraft, 'ABC');
  assert.equal(inFlight.stillDirty, true);

  // PoC 1B: User stopped typing, host autoTouchFrontmatter updated `updated: 2027-01-01` returning `sha2`
  const autoTouched = reconcileInPlaceSaveBaseline({
    snapshotDraft: '---\nupdated: old\n---\nBody',
    currentDraft: '---\nupdated: old\n---\nBody',
    savedContent: '---\nupdated: 2027-01-01\n---\nBody',
    savedSha256: 'sha2',
  });
  assert.deepEqual(autoTouched.nextBase, {
    content: '---\nupdated: 2027-01-01\n---\nBody',
    sha256: 'sha2',
  });
  assert.equal(autoTouched.nextDraft, '---\nupdated: 2027-01-01\n---\nBody');
  assert.equal(autoTouched.stillDirty, false);
});

test('reconcileActiveSliceAfterProgrammaticEdit preserves full block on inline bold, Undo, and empty-doc transitions (CR P0-2)', () => {
  // Inline Bold on "hello" inside "hello world" (slice 0..11 -> "**hello** world" slice 0..15, local sel 2..7)
  const bolded = reconcileActiveSliceAfterProgrammaticEdit(
    { start: 0, end: 11 },
    {
      nextValue: '**hello** world\n\nSecond paragraph',
      selectionStart: 2,
      selectionEnd: 7,
      changeFrom: 0,
      changeTo: 5,
      insertedLength: 9,
    },
  );
  assert.deepEqual(bolded.slice, { start: 0, end: 15 });
  assert.deepEqual(bolded.localSelection, { start: 2, end: 7 });
  assert.equal('**hello** world\n\nSecond paragraph'.slice(bolded.slice.start, bolded.slice.end), '**hello** world');

  // Undo shrinks document below old slice end -> re-anchors cleanly instead of dropping to null
  const undone = reconcileActiveSliceAfterProgrammaticEdit(
    { start: 0, end: 15 },
    {
      nextValue: 'hello world\n\nSecond paragraph',
      selectionStart: 5,
      selectionEnd: 5,
    },
  );
  assert.deepEqual(undone.slice, { start: 0, end: 11 });
  assert.deepEqual(undone.localSelection, { start: 5, end: 5 });

  // Undo back to empty document -> stable `{ start: 0, end: 0 }`
  const empty = reconcileActiveSliceAfterProgrammaticEdit(
    { start: 0, end: 5 },
    {
      nextValue: '',
      selectionStart: 0,
      selectionEnd: 0,
    },
  );
  assert.deepEqual(empty.slice, { start: 0, end: 0 });
  assert.deepEqual(empty.localSelection, { start: 0, end: 0 });
});

test('pruneTabHistoryPrefix adjusts history cursor accurately and collapses adjacent duplicates (CR P1-5)', () => {
  // Stack: ['dir/a.md', 'keep1.md', 'dir/b.md', 'keep1.md', 'keep2.md'], index at 4 ('keep2.md')
  // Deleting 'dir' removes indices 0 and 2, leaving ['keep1.md', 'keep1.md', 'keep2.md'] -> collapsed to ['keep1.md', 'keep2.md'], index 1!
  const pruned = pruneTabHistoryPrefix(
    {
      stack: ['dir/a.md', 'keep1.md', 'dir/b.md', 'keep1.md', 'keep2.md'],
      index: 4,
    },
    'dir',
  );
  assert.deepEqual(pruned, {
    stack: ['keep1.md', 'keep2.md'],
    index: 1,
  });

  // Deleting all entries resets stack cleanly to `{ stack: [], index: -1 }`
  assert.deepEqual(pruneTabHistoryPrefix({ stack: ['dir/a.md', 'dir/b.md'], index: 1 }, 'dir'), {
    stack: [],
    index: -1,
  });
});

test('executeHistoryStepWithRollback preserves forward history before React commit and rolls back only on failed open (CR P0-R2-1)', async () => {
  let stack: string[] = [];
  let index = -1;
  let navigatingHistory = false;
  let pendingPrevIndex: number | null = null;
  let committedOpenedRelPath = '';

  const recordOpen = (relPath: string) => {
    if (navigatingHistory) {
      navigatingHistory = false;
      pendingPrevIndex = null;
      return;
    }
    if (stack[index] === relPath) return;
    stack = [...stack.slice(0, index + 1), relPath];
    index = stack.length - 1;
  };
  const goBack = () => {
    if (index <= 0) return null;
    pendingPrevIndex = index;
    navigatingHistory = true;
    index -= 1;
    return stack[index] ?? null;
  };
  const goForward = () => {
    if (index < 0 || index >= stack.length - 1) return null;
    pendingPrevIndex = index;
    navigatingHistory = true;
    index += 1;
    return stack[index] ?? null;
  };
  const rollback = () => {
    navigatingHistory = false;
    if (pendingPrevIndex !== null) {
      index = pendingPrevIndex;
      pendingPrevIndex = null;
    }
  };

  committedOpenedRelPath = 'a.md';
  recordOpen('a.md');
  committedOpenedRelPath = 'b.md';
  recordOpen('b.md');
  assert.deepEqual({ stack, index }, { stack: ['a.md', 'b.md'], index: 1 });

  let pendingRenderCommit: (() => void) | null = null;
  const backOk = await executeHistoryStepWithRollback({
    step: goBack,
    openFile: async (target) => {
      assert.equal(committedOpenedRelPath, 'b.md');
      pendingRenderCommit = () => {
        committedOpenedRelPath = target;
        recordOpen(target);
      };
      return true;
    },
    rollback,
  });
  assert.equal(backOk, true);
  assert.equal(navigatingHistory, true);

  pendingRenderCommit!();
  assert.deepEqual({ stack, index }, { stack: ['a.md', 'b.md'], index: 0 });
  assert.equal(index < stack.length - 1, true);

  const forwardFail = await executeHistoryStepWithRollback({
    step: goForward,
    openFile: async () => false,
    rollback,
  });
  assert.equal(forwardFail, false);
  assert.equal(navigatingHistory, false);
  assert.equal(index, 0);

  recordOpen('c.md');
  assert.deepEqual({ stack, index }, { stack: ['a.md', 'c.md'], index: 1 });
});

test('12-kind entry icon resolver, parent folder badge, and clickable path splitter cover all cases', () => {
  assert.equal(resolveProjectEntryIcon({ kind: 'dir', ext: '' }), 'folder');
  assert.equal(resolveProjectEntryIcon({ kind: 'file', ext: '.md' }), 'fileText');
  assert.equal(resolveProjectEntryIcon({ kind: 'file', ext: '.pdf' }), 'filePdf');
  assert.equal(resolveProjectEntryIcon({ kind: 'file', ext: '.xlsx' }), 'table');
  assert.equal(resolveProjectEntryIcon({ kind: 'file', ext: '.pptx' }), 'presentation');
  assert.equal(resolveProjectEntryIcon({ kind: 'file', ext: '.png' }), 'image');
  assert.equal(resolveProjectEntryIcon({ kind: 'file', ext: '.mp4' }), 'film');
  assert.equal(resolveProjectEntryIcon({ kind: 'file', ext: '.m4a' }), 'fileAudio');
  assert.equal(resolveProjectEntryIcon({ kind: 'file', ext: '.sql' }), 'database');
  assert.equal(resolveProjectEntryIcon({ kind: 'file', ext: '.epub' }), 'library');
  assert.equal(resolveProjectEntryIcon({ kind: 'file', ext: '.ts' }), 'fileCode');
  assert.equal(resolveProjectEntryIcon({ kind: 'file', ext: '.zip' }), 'archive');
  assert.equal(resolveProjectEntryIcon({ kind: 'file', ext: '.bin' }), 'file');

  assert.equal(parentFolderBadgeLabel('root.md'), undefined);
  assert.equal(parentFolderBadgeLabel('01-Strategy/Q1-Roadmap/plan.md'), 'Q1-Roadmap');

  assert.deepEqual(splitClickablePathSegments(''), []);
  assert.deepEqual(splitClickablePathSegments('01-Strategy/Q1-Roadmap/Specs'), [
    { label: '01-Strategy', relDir: '01-Strategy' },
    { label: 'Q1-Roadmap', relDir: '01-Strategy/Q1-Roadmap' },
    { label: 'Specs', relDir: '01-Strategy/Q1-Roadmap/Specs' },
  ]);
});

test('splitMarkdownIntoEditableBlocks preserves byte-exact lossless round-trip across complex Markdown', () => {
  const samples = [
    '# Q1 Product Plan\n\nFirst paragraph with **bold** and `inline_code`.\n\n## Milestones\n\n- [ ] Ship tree\n- [x] Ship tabs',
    'Intro\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n\n$$\nE = mc^2\n$$\n',
    'Trailing blank lines\n\n\n',
  ];

  assert.deepEqual(splitMarkdownIntoEditableBlocks(''), []);

  for (const src of samples) {
    const blocks = splitMarkdownIntoEditableBlocks(src);
    assert.ok(blocks.length >= 1);
    const reconstructed = blocks.map((b) => b.raw + b.sep).join('');
    assert.equal(reconstructed, src);
    let cursor = 0;
    for (const b of blocks) {
      assert.equal(b.start, cursor);
      assert.equal(b.end, cursor + b.raw.length);
      cursor = b.end + b.sep.length;
    }
    assert.equal(cursor, src.length);
  }
});

test('auto-save defaults ON and applies strictly to Markdown and HTML (excluding JSON, TXT, and CSV)', () => {
  assert.equal(isMobileAutoSaveEligibleFile('.md', false), true);
  assert.equal(isMobileAutoSaveEligibleFile('.markdown', false), true);
  assert.equal(isMobileAutoSaveEligibleFile('.html', false), true);
  assert.equal(isMobileAutoSaveEligibleFile('.htm', false), true);
  assert.equal(isMobileAutoSaveEligibleFile('.csv', false), false);
  assert.equal(isMobileAutoSaveEligibleFile('.md', true), false);
  assert.equal(isMobileAutoSaveEligibleFile('.json', false), false);
  assert.equal(isMobileAutoSaveEligibleFile('.txt', false), false);

  assert.equal(readMobileProjectAutoSavePref(), true);
  writeMobileProjectAutoSavePref(false);
  assert.equal(readMobileProjectAutoSavePref(), false);
  writeMobileProjectAutoSavePref(true);
  assert.equal(readMobileProjectAutoSavePref(), true);
});

test('extract-to-new-note suggests clean filenames, blocks self-collision, and rejects dot/dotdot names (CR P1-3)', () => {
  assert.equal(
    suggestExtractedNoteName('## Core Architecture Decisions\nDetails...'),
    'Core-Architecture-Decisions.md',
  );
  assert.equal(suggestExtractedNoteName('   \n  '), 'extracted-note.md');

  const selfCollision = resolveExtractedNoteCollision('01-Strategy', 'plan', '01-Strategy/plan.md');
  assert.deepEqual(selfCollision, { ok: false, reason: 'same_as_source' });

  for (const invalidDot of ['   ', '.', '..', '.hidden', '..md', '...md']) {
    assert.deepEqual(
      resolveExtractedNoteCollision('01-Strategy', invalidDot, '01-Strategy/plan.md'),
      { ok: false, reason: 'empty' },
      `Expected "${invalidDot}" to be rejected`,
    );
  }

  const validSibling = resolveExtractedNoteCollision('01-Strategy', 'Sub-Plan', '01-Strategy/plan.md');
  assert.deepEqual(validSibling, {
    ok: true,
    fileName: 'Sub-Plan.md',
    targetRelPath: '01-Strategy/Sub-Plan.md',
    wikiStem: '01-Strategy/Sub-Plan',
  });
});

test('project_file selection action plan exposes unified reading-mode native actions without duplicate plain-text Copy Markdown (CR P2-2)', () => {
  const plan = buildMobileSelectionActionPlan(
    {
      surface: 'project_file',
      canAskAi: true,
      canFactCheck: true,
      canExtractNote: true,
      canAppendDaily: true,
      canCopyMarkdown: false,
    },
    'zh-CN',
  );
  const ids = plan.nativeMenuActions.map((a) => a.id);
  assert.deepEqual(ids, ['ask_ai', 'fact_check', 'extract_note', 'append_daily', 'share']);

  const readOnlyPlan = buildMobileSelectionActionPlan(
    {
      surface: 'project_file',
      canAskAi: false,
      canFactCheck: false,
      canExtractNote: false,
      canAppendDaily: false,
      canCopyMarkdown: false,
    },
    'en',
  );
  assert.deepEqual(
    readOnlyPlan.nativeMenuActions.map((a) => a.id),
    ['share'],
  );
});

test('hardware key command registry declares all 11 project editor commands', () => {
  const requiredEditorCommands: TideHandKeyCommandId[] = [
    'saveDoc',
    'toggleEditMode',
    'closeDocTab',
    'historyBack',
    'historyForward',
    'findInDoc',
    'formatBold',
    'formatItalic',
    'formatInlineCode',
    'aiInlineEdit',
    'quoteInChat',
  ];
  const declaredNames = new Set(ALL_TIDEHAND_KEY_COMMANDS);
  for (const cmd of requiredEditorCommands) {
    assert.ok(declaredNames.has(cmd), `Expected ALL_TIDEHAND_KEY_COMMANDS to declare ${cmd}`);
  }
});

test('sanitizeProjectShareFileStem and buildProjectShareCacheUri preserve Unicode while neutralizing URI-unsafe chars', () => {
  assert.equal(sanitizeProjectShareFileStem('移动端改版规划', 'document'), '移动端改版规划');
  assert.equal(sanitizeProjectShareFileStem('需求#1 进度%2F测试', 'document'), '需求_1 进度_2F测试');
  assert.equal(sanitizeProjectShareFileStem('#1 会议', 'document'), '_1 会议');
  assert.equal(sanitizeProjectShareFileStem('  ..draft', 'document'), 'draft');
  assert.equal(sanitizeProjectShareFileStem('  ...  ', 'document'), 'document');
  assert.equal(sanitizeProjectShareFileStem('a/b:c*d?e"f<g>h|i', 'document'), 'a_b_c_d_e_f_g_h_i');

  const uri = buildProjectShareCacheUri('file:///tmp/cache/', '需求#1 会议', 'document', 'md', 1700000000000);
  const parsed = new URL(uri);
  assert.equal(parsed.hash, '', 'share file URI must never be split by a # fragment');
  assert.equal(decodeURIComponent(parsed.pathname), '/tmp/cache/需求_1 会议-1700000000000.md');
});
