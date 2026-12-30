import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createModalTransitionController, shouldKeepModalChildrenMounted } from './features/ui/modalTransition';

const __dirname = dirname(fileURLToPath(import.meta.url));
const mobileRoot = join(__dirname, '..');

function listTsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...listTsxFiles(full));
    } else if (entry.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

test('shouldKeepModalChildrenMounted retains live children on iOS only until dismissal completes', () => {
  assert.equal(shouldKeepModalChildrenMounted(true, false, true), true);
  assert.equal(shouldKeepModalChildrenMounted(true, true, true), true);
  assert.equal(shouldKeepModalChildrenMounted(false, true, true), true);
  assert.equal(shouldKeepModalChildrenMounted(false, false, true), false);

  // Android and Web unmount children synchronously when `visible` flips false.
  assert.equal(shouldKeepModalChildrenMounted(true, true, false), true);
  assert.equal(shouldKeepModalChildrenMounted(false, true, false), false);
  assert.equal(shouldKeepModalChildrenMounted(false, false, false), false);
});

test('createModalTransitionController runs queued transition once after native onDismiss and clears fallback', () => {
  const events: string[] = [];
  const frames: Array<() => void> = [];
  let clearedTimers = 0;
  let timerSeq = 0;
  const activeTimers = new Map<number, () => void>();

  const controller = createModalTransitionController({
    fallbackMs: 500,
    scheduleFrame: (cb) => {
      frames.push(cb);
      return () => {
        const idx = frames.indexOf(cb);
        if (idx >= 0) frames.splice(idx, 1);
      };
    },
    setTimer: (cb) => {
      const id = ++timerSeq;
      activeTimers.set(id, cb);
      return id;
    },
    clearTimer: (id) => {
      if (activeTimers.delete(Number(id))) clearedTimers += 1;
    },
  });

  controller.scheduleAfterDismiss(() => events.push('open-files'));
  assert.equal(controller.hasPending(), true);
  assert.equal(activeTimers.size, 1);

  controller.notifyDismissed();
  assert.equal(controller.hasPending(), false);
  assert.equal(clearedTimers, 1);
  assert.equal(activeTimers.size, 0);
  assert.deepEqual(events, [], 'follow-up should wait for the post-dismiss frame');
  assert.equal(frames.length, 1);

  frames.shift()?.();
  assert.deepEqual(events, ['open-files']);

  // Duplicate dismiss notifications must not double-fire.
  controller.notifyDismissed();
  assert.deepEqual(events, ['open-files']);
});

test('createModalTransitionController falls back cleanly if native onDismiss never arrives and supports cancel/replace', () => {
  const events: string[] = [];
  let timerSeq = 0;
  const activeTimers = new Map<number, () => void>();

  const controller = createModalTransitionController({
    fallbackMs: 550,
    scheduleFrame: (cb) => {
      cb();
      return () => {};
    },
    setTimer: (cb) => {
      const id = ++timerSeq;
      activeTimers.set(id, cb);
      return id;
    },
    clearTimer: (id) => {
      activeTimers.delete(Number(id));
    },
  });

  controller.scheduleAfterDismiss(() => events.push('stale'));
  controller.scheduleAfterDismiss(() => events.push('latest'));
  assert.equal(activeTimers.size, 1, 'replacing queued transition must clear previous fallback timer');

  const [[timerId, fireFallback]] = [...activeTimers.entries()] as Array<[number, () => void]>;
  activeTimers.delete(timerId);
  fireFallback();
  assert.deepEqual(events, ['latest']);
  assert.equal(controller.hasPending(), false);

  // Late onDismiss after fallback already ran must be a no-op.
  controller.notifyDismissed();
  assert.deepEqual(events, ['latest']);

  // Cancel aborts pending action and timer.
  controller.scheduleAfterDismiss(() => events.push('cancelled'));
  controller.cancel();
  assert.equal(controller.hasPending(), false);
  assert.equal(activeTimers.size, 0);
  controller.notifyDismissed();
  assert.deepEqual(events, ['latest']);
});

test('All mobile screens and components route native Modal through SafeModal to avoid Fabric snapshot recycling flash', () => {
  const files = [...listTsxFiles(join(mobileRoot, 'app')), ...listTsxFiles(join(mobileRoot, 'src/components'))];
  const rawModalUsers: string[] = [];

  for (const file of files) {
    if (file.endsWith('SafeModal.tsx')) continue;
    const src = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    if (/<Modal[\s>]/.test(src)) {
      rawModalUsers.push(file.slice(mobileRoot.length + 1));
    }
  }

  assert.deepEqual(
    rawModalUsers,
    [],
    `Expected every Modal usage to go through SafeModal, found raw <Modal in: ${rawModalUsers.join(', ')}`,
  );

  // Keep-mounted wrappers must never short-circuit `return null` above <SafeModal> or <KeyboardAwareBottomSheet>.
  const keepMountedFiles = [
    'src/components/KeyboardAwareBottomSheet.tsx',
    'src/components/BotModals.tsx',
    'src/components/BotInspectorModal.tsx',
    'src/components/TurnChangesAndDiff.tsx',
    'src/components/GlobalSearchModal.tsx',
    'src/features/sessions/MobileSessionsSheets.tsx',
  ];
  for (const rel of keepMountedFiles) {
    const src = readFileSync(join(mobileRoot, rel), 'utf8');
    assert.doesNotMatch(
      src,
      /if\s*\((?:!props\.visible(?:\s*\|\|\s*!bot)?|!item)\)\s*return\s+null;/,
      `${rel} must keep SafeModal/KeyboardAwareBottomSheet mounted while closed so visible transitions true -> false`,
    );
  }
});

test('BOT chat, Group chat, and Flow detail use AnchoredHeaderMenu and keep KeyboardStickyView mounted', () => {
  const botScreen = ['src/features/bots/EmbeddedBotChatView.tsx', 'src/features/bots/BotChatFloatingComposerDock.tsx']
    .map((rel) => readFileSync(join(mobileRoot, rel), 'utf8'))
    .join('\n');
  assert.match(botScreen, /<AnchoredHeaderMenu/);
  assert.match(botScreen, /createModalTransitionController/);
  assert.match(botScreen, /<KeyboardStickyView\s+enabled=\{!anyModalOpen\}/);
  assert.doesNotMatch(botScreen, /const ComposerContainer\s*=\s*anyModalOpen/);
  assert.doesNotMatch(botScreen, /scheduleNextModal/);
  assert.doesNotMatch(
    botScreen,
    /\{show(?:Sessions|Models|DiffModal|SearchModal|WorkspaceFiles|HeaderMenu|Inspector|EditBot|Capabilities|AddSchedule|CreateGroupFromBot|RunDetail|AttachSheet)\s*\?/,
  );

  const flowScreen = readFileSync(join(mobileRoot, 'app/flows/[flowId]/index.tsx'), 'utf8');
  assert.match(flowScreen, /<AnchoredHeaderMenu/);
  assert.doesNotMatch(flowScreen, /scheduleNextModal/);
  assert.doesNotMatch(flowScreen, /\{show(?:DefinitionModal|MoreMenu|EditFlow|AddSchedule|DiffModal)\s*\?/);

  const groupScreen = readFileSync(join(mobileRoot, 'src/features/groups/EmbeddedGroupChatView.tsx'), 'utf8');
  assert.match(groupScreen, /<KeyboardStickyView\s+enabled=\{!anyModalOpen\}/);
  assert.doesNotMatch(groupScreen, /const GroupComposerContainer\s*=\s*anyModalOpen/);
  assert.doesNotMatch(groupScreen, /\{showInspector\s*\?/);
});

test('Tablet shell keeps all SafeModal instances persistently mounted outside conditional panes and split empty stages', () => {
  const botsTab = readFileSync(join(mobileRoot, 'app/(tabs)/bots.tsx'), 'utf8');
  assert.doesNotMatch(
    botsTab,
    /if\s*\(\s*shell\.showSplitEmptyStage\s*\)\s*\{\s*return\s*\(/,
    'bots.tsx must keep GlobalSearchModal and SafeModals mounted when rendering TabletEmptyDetailStage',
  );

  const flowsTab = readFileSync(join(mobileRoot, 'app/(tabs)/flows.tsx'), 'utf8');
  assert.doesNotMatch(
    flowsTab,
    /if\s*\(\s*shell\.showSplitEmptyStage\s*\)\s*\{\s*return\s*\(/,
    'flows.tsx must keep GlobalSearchModal and SafeModals mounted when rendering TabletEmptyDetailStage',
  );

  const sessionsTab = readFileSync(join(mobileRoot, 'app/(tabs)/sessions.tsx'), 'utf8');
  assert.doesNotMatch(
    sessionsTab,
    /if\s*\(\s*shell\.showSplitEmptyStage\s*\)\s*\{\s*return\s*\(/,
    'sessions.tsx must keep GlobalSearchModal and Sessions sheets mounted when rendering TabletEmptyDetailStage',
  );

  const forbiddenModalPattern =
    /<(?:SafeModal|KeyboardAwareBottomSheet|GlobalSearchModal|HostSwitcherModal|BotEditorModal|FlowEditorModal|FlowRunInputSheet|ScheduleEditorModal|GroupCreateModal|RosterCreateActionSheet|RosterRowActionSheet|ManageGroupsAndSortModal|MobileSessionsFilterSheet|MobileSessionActionSheet|MobileNewSessionSheet)\b/;
  for (const rel of [
    'src/components/TabletBotsMasterPane.tsx',
    'src/components/TabletFlowsMasterPane.tsx',
    'src/components/TabletSchedulesMasterPane.tsx',
    'src/components/TabletSessionsMasterPane.tsx',
  ]) {
    const paneSrc = readFileSync(join(mobileRoot, rel), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(
      paneSrc,
      forbiddenModalPattern,
      `${rel} must delegate all modals to persistent TabletShellModals so drawer/sidebar collapse never unmounts animating modals`,
    );
  }

  const shellSrc = readFileSync(join(mobileRoot, 'src/components/AdaptiveTabletShell.tsx'), 'utf8');
  assert.match(shellSrc, /<TabletShellModals\b/);
});
