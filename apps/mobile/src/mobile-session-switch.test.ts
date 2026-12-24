import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSessionSwitchGuard } from './features/bots/sessionSwitchGuard';

const here = dirname(fileURLToPath(import.meta.url));
const mobileRoot = join(here, '..');
const readMobileFile = (absPath: string) => readFileSync(absPath, 'utf8');

function scanCallbackStateViolations(fileLabel: string, src: string, stateNames: ReadonlySet<string>): string[] {
  const lines = src.split('\n');
  const violations: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const startMatch = lines[i]!.match(/^\s*const (\w+) = useCallback\(/);
    if (!startMatch) continue;
    const fnName = startMatch[1]!;

    let depth = 0;
    let started = false;
    for (let j = i; j < lines.length; j += 1) {
      for (const ch of lines[j]!) {
        if (ch === '(') {
          depth += 1;
          started = true;
        } else if (ch === ')') {
          depth -= 1;
        }
      }
      if (started && depth <= 0) {
        const tail = lines.slice(Math.max(i, j - 12), j + 1).join(' ');
        const depMatch = tail.match(/\[([^\]]*)\]\s*,?\s*\)\s*;?\s*$/);
        if (depMatch) {
          const deps = depMatch[1]!
            .split(',')
            .map((d) => d.trim())
            .filter(Boolean);
          const badDeps = deps.filter((d) => stateNames.has(d));
          if (badDeps.length > 0) {
            violations.push(`${fileLabel}:${fnName} (L${i + 1}) depends on state [${badDeps.join(', ')}]`);
          }
        }
        break;
      }
    }
  }
  return violations;
}

test('RemoteAppContext and extracted remote-app hooks: zero local useState and zero useCallback actions depend on React state', () => {
  const src = readMobileFile(join(mobileRoot, 'src/context/RemoteAppContext.tsx'));

  const localStateNames = new Set<string>();
  for (const match of src.matchAll(/const \[(\w+),\s*set\w+\]\s*=\s*useState/g)) {
    localStateNames.add(match[1]!);
  }
  assert.equal(
    localStateNames.size,
    0,
    `RemoteAppContext must use single-source Zustand stores with zero local useState (found: ${[...localStateNames].join(', ')})`,
  );

  const guardedStoreStateNames = new Set([
    'bootReady',
    'hydrationState',
    'quietStartUntil',
    'language',
    'relayEnv',
    'connectionState',
    'pairingState',
    'activeHost',
    'demoMode',
    'hostPoolEntries',
    'allPendingAttentions',
    'pushStatus',
    'nonGmsKeepaliveMode',
    'hostSummary',
    'effectiveAcl',
    'hostCapabilities',
    'securityEvents',
    'bots',
    'botGroups',
    'flowGroups',
    'sidebarPrefs',
    'groupChats',
    'projects',
    'groupSessionsByChat',
    'groupMessagesBySession',
    'conversationsByBot',
    'messagesBySession',
    'hasMoreBySession',
    'queuedBySession',
    'flows',
    'schedules',
    'attentions',
  ]);

  const violations = scanCallbackStateViolations('RemoteAppContext.tsx', src, guardedStoreStateNames);

  // Also verify every extracted action/pool/hydration hook in src/context/remote-app/use*.ts.
  const remoteAppDir = join(mobileRoot, 'src/context/remote-app');
  const excludedEffectHooks = new Set(['useLiveMetaPersistence.ts']);
  const hookFiles = readdirSync(remoteAppDir)
    .filter((name) => name.startsWith('use') && name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .filter((name) => !excludedEffectHooks.has(name))
    .sort();
  assert.ok(hookFiles.length >= 6, `expected extracted remote-app hooks, found ${hookFiles.length}`);

  for (const fileName of hookFiles) {
    const hookSrc = readMobileFile(join(remoteAppDir, fileName));
    if (/\buseState\s*[<(]/.test(hookSrc)) {
      violations.push(`${fileName} declares useState inside an action/pool hook`);
    }
    violations.push(...scanCallbackStateViolations(fileName, hookSrc, guardedStoreStateNames));
  }

  assert.deepEqual(violations, [], `useCallback actions must read mutable state via refs: ${violations.join('; ')}`);
  assert.match(src, /conversationsByBotRef\.current\[botId\]\?\.\[0\]\?\.id/);
  assert.match(src, /setProjectedBotConversations\(botId,\s*convs\)/);
  assert.match(src, /convListSeqByBotRef\.current\.get\(botId\)\s*===\s*listSeq/);
});

test('SessionSwitchGuard: route init settles once, supports StrictMode remount, and never overrides manual switch', () => {
  const guard = createSessionSwitchGuard();

  // StrictMode mount 1 (cancelled before settling)
  const mount1 = guard.beginRouteInit('bot-1::sess-1');
  assert.deepEqual(mount1, { seq: 1, routeChanged: true });

  // StrictMode mount 2 before settlement still gets a fresh seq and invalidates mount 1
  const mount2 = guard.beginRouteInit('bot-1::sess-1');
  assert.deepEqual(mount2, { seq: 2, routeChanged: false });
  assert.equal(guard.isCurrent(mount1!.seq), false);
  assert.equal(guard.isCurrent(mount2!.seq), true);

  // Settling mount 2 prevents redundant re-initialization for the same routeKey
  guard.markInitSettled(mount2!.seq, 'bot-1::sess-1');
  assert.equal(guard.beginRouteInit('bot-1::sess-1'), null);

  // User manually switches to sess-2
  const switchSeq = guard.beginManualSwitch();
  assert.equal(switchSeq, 3);
  assert.equal(guard.isCurrent(mount2!.seq), false);
  assert.equal(guard.isCurrent(switchSeq), true);

  // Any subsequent init attempt for the same routeKey is blocked
  assert.equal(guard.beginRouteInit('bot-1::sess-1'), null);

  // Navigating to a different deep-link session or different BOT resets manual override cleanly
  const nextRoute = guard.beginRouteInit('bot-1::sess-9');
  assert.deepEqual(nextRoute, { seq: 4, routeChanged: true });
  assert.equal(guard.isCurrent(switchSeq), false);
  assert.equal(guard.isCurrent(nextRoute!.seq), true);

  const otherBot = guard.beginRouteInit('bot-2::');
  assert.deepEqual(otherBot, { seq: 5, routeChanged: true });
  assert.equal(guard.isCurrent(nextRoute!.seq), false);
});

test('SessionSwitchGuard: prevents out-of-order responses from clobbering faster subsequent switches or creates', async () => {
  const guard = createSessionSwitchGuard();
  let activeSessionId: string | undefined = 'sess-init';

  // Start initial load (slow)
  const init = guard.beginRouteInit('bot-1::sess-init')!;
  const initPromise = new Promise<string>((resolve) => setTimeout(() => resolve('sess-init'), 35)).then((sid) => {
    if (!guard.isCurrent(init.seq)) return;
    guard.markInitSettled(init.seq, 'bot-1::sess-init');
    activeSessionId = sid;
  });

  // User quickly switches to sess-A (medium slow) then immediately switches to sess-B (fast)
  const seqA = guard.beginManualSwitch();
  activeSessionId = 'sess-A';
  const switchA = new Promise<string>((resolve) => setTimeout(() => resolve('sess-A'), 25)).then((sid) => {
    if (!guard.isCurrent(seqA)) return;
    activeSessionId = sid;
  });

  const seqB = guard.beginManualSwitch();
  activeSessionId = 'sess-B';
  const switchB = new Promise<string>((resolve) => setTimeout(() => resolve('sess-B'), 5)).then((sid) => {
    if (!guard.isCurrent(seqB)) return;
    activeSessionId = sid;
  });

  await Promise.all([initPromise, switchA, switchB]);
  assert.equal(activeSessionId, 'sess-B', 'latest manual switch must win over slower earlier responses');

  // Unmount invalidation drops any in-flight request
  const seqC = guard.beginManualSwitch();
  guard.invalidate();
  assert.equal(guard.isCurrent(seqC), false);
});

test('BotChatScreen and GroupChatScreen wire SessionSwitchGuard across init, switch, create, and fork flows', () => {
  const botScreen = ['src/features/bots/EmbeddedBotChatView.tsx', 'src/features/bots/useEmbeddedBotChatNavigation.ts']
    .map((rel) => readFileSync(join(mobileRoot, rel), 'utf8'))
    .join('\n');
  assert.match(botScreen, /createSessionSwitchGuard/);
  assert.match(botScreen, /beginRouteInit\(routeKey\)/);
  assert.match(botScreen, /guard\.beginManualSwitch\(\)/);
  assert.match(botScreen, /guard\.isCurrent\(seq\)/);
  assert.match(botScreen, /guard\.markInitSettled\(init\.seq,\s*routeKey\)/);

  const groupScreen = readFileSync(join(mobileRoot, 'src/features/groups/EmbeddedGroupChatView.tsx'), 'utf8');
  assert.match(groupScreen, /createSessionSwitchGuard/);
  assert.match(groupScreen, /beginRouteInit\(routeKey\)/);
  assert.match(groupScreen, /guard\.beginManualSwitch\(\)/);
  assert.match(groupScreen, /guard\.isCurrent\(seq\)/);
});

test('KeyboardAwareBottomSheet uses sibling backdrop Pressable + plain View sheet (no nested Pressables wrapping FlatList)', () => {
  const sheetSrc = readFileSync(join(mobileRoot, 'src/components/KeyboardAwareBottomSheet.tsx'), 'utf8');

  // Sibling backdrop + box-none host + plain sheet View
  assert.match(sheetSrc, /\.\.\.StyleSheet\.absoluteFillObject/);
  assert.match(sheetSrc, /pointerEvents="box-none"/);
  assert.match(sheetSrc, /<View\s+testID=\{props\.testID\}/);

  // Must not contain the old nested no-op <Pressable onPress={() => {}}> wrapper
  assert.doesNotMatch(sheetSrc, /<Pressable[^>]*onPress=\{\(\)\s*=>\s*\{\}\}/);

  // Backdrop Pressable must be self-closing (sibling, never enclosing children)
  assert.match(sheetSrc, /<Pressable[\s\S]*?style=\{styles\.backdrop\}[\s\S]*?\/>/);
});

test('Zero nested no-op <Pressable onPress={() => {}}> sheets exist anywhere in apps/mobile/{app,src} and FlowDefinitionModal is scrollable', () => {
  const collectTsx = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...collectTsx(full));
      else if (entry.isFile() && entry.name.endsWith('.tsx')) out.push(full);
    }
    return out;
  };
  const files = [...collectTsx(join(mobileRoot, 'app')), ...collectTsx(join(mobileRoot, 'src'))];
  const offenders: string[] = [];
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    if (/<Pressable[^>]*onPress=\{\(\)\s*=>\s*\{\}\}/m.test(src)) {
      offenders.push(file.slice(mobileRoot.length + 1));
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Nested no-op <Pressable onPress={() => {}}> wrappers break iOS ScrollView gestures: ${offenders.join(', ')}`,
  );

  const flowDefSrc = readFileSync(join(mobileRoot, 'src/components/FlowStructuredResult.tsx'), 'utf8');
  assert.match(flowDefSrc, /<KeyboardAwareBottomSheet[\s\S]*testID="flow\.definitionSheet"/);
  assert.match(flowDefSrc, /nestedScrollEnabled/);
  assert.doesNotMatch(flowDefSrc, /maxHeight:\s*520/);
});

test('SessionSwitcherModal renders full-row selectable Pressable with sibling Rename/Archive controls', () => {
  const modalsSrc = readFileSync(join(mobileRoot, 'src/components/BotModals.tsx'), 'utf8');

  assert.match(modalsSrc, /testID=\{`sessionSwitcher\.row\.\$\{conv\.id\}`\}/);
  assert.match(modalsSrc, /styles\.sessionRowMainPress/);
  assert.match(modalsSrc, /styles\.sessionRowActions/);
  assert.match(
    modalsSrc,
    /extraData=\{`\$\{props\.activeSessionId \?\? ''\}:\$\{editingId \?\? ''\}:\$\{busyId \?\? ''\}:\$\{editTitle\}[^`]*`\}/,
  );
});
