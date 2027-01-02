import assert from 'node:assert/strict';
import test from 'node:test';
import type { Href } from 'expo-router';
import {
  buildProjectFileHref,
  createPushGuardController,
  goBackGuarded,
  MAX_PROJECT_FILE_STACK_DEPTH,
  resolveProjectFileNavigationMode,
} from './safeNavigationLogic';

test('goBackGuarded pops when history exists and replaces to fallback on cold-start stack depth 1', () => {
  const calls: Array<{ op: 'back' | 'replace'; href?: Href }> = [];
  const withHistory = {
    canGoBack: () => true,
    back: () => calls.push({ op: 'back' }),
    replace: (href: Href) => calls.push({ op: 'replace', href }),
  };
  assert.equal(goBackGuarded(withHistory, '/(tabs)/projects' as Href), 'back');
  assert.deepEqual(calls, [{ op: 'back' }]);

  calls.length = 0;
  const coldStart = {
    canGoBack: () => false,
    back: () => calls.push({ op: 'back' }),
    replace: (href: Href) => calls.push({ op: 'replace', href }),
  };
  assert.equal(goBackGuarded(coldStart, '/(tabs)/bots' as Href), 'replace');
  assert.deepEqual(calls, [{ op: 'replace', href: '/(tabs)/bots' }]);
});

test('createPushGuardController blocks rapid duplicate pushes until reset or timeout', () => {
  const guard = createPushGuardController(500);
  assert.equal(guard.canPush(1000), true);
  guard.markPushed(1000);
  assert.equal(guard.canPush(1100), false);
  assert.equal(guard.canPush(1499), false);
  assert.equal(guard.canPush(1500), true);

  guard.markPushed(2000);
  assert.equal(guard.canPush(2050), false);
  guard.reset();
  assert.equal(guard.canPush(2051), true);
});

test('resolveProjectFileNavigationMode distinguishes noop, sibling replace, link push, and max depth cap', () => {
  assert.equal(
    resolveProjectFileNavigationMode({
      currentRelPath: 'risk-assessments/2026-12-26.md',
      nextRelPath: '/risk-assessments/2026-12-26.md/',
      source: 'link',
    }),
    'noop',
  );
  assert.equal(
    resolveProjectFileNavigationMode({
      currentRelPath: 'risk-assessments/2026-12-26.md',
      nextRelPath: 'risk-assessments/2026-12-25.md',
      source: 'sibling',
    }),
    'replace',
  );
  assert.equal(
    resolveProjectFileNavigationMode({
      currentRelPath: 'risk-assessments/2026-12-26.md',
      nextRelPath: 'summary.md',
      source: 'link',
      stackDepth: 2,
    }),
    'push',
  );
  assert.equal(
    resolveProjectFileNavigationMode({
      currentRelPath: 'a.md',
      nextRelPath: 'b.md',
      source: 'link',
      stackDepth: MAX_PROJECT_FILE_STACK_DEPTH,
    }),
    'replace',
  );
});

test('buildProjectFileHref encodes projectId, relPath, and optional jump parameters cleanly', () => {
  const href = buildProjectFileHref({
    projectId: 'proj/alpha',
    relPath: 'risk-assessments/2026-12-26.md',
    targetLine: 42,
    targetLineEnd: 50,
    stackDepth: 2,
  });
  assert.equal(
    href,
    '/projects/proj%2Falpha/file?relPath=risk-assessments%2F2026-12-26.md&targetLine=42&targetLineEnd=50&stackDepth=2',
  );

  const noteHref = buildProjectFileHref({
    projectId: 'p1',
    relPath: 'paper.notes.md',
    createNotes: true,
    focusNew: true,
    targetPage: 3,
  });
  assert.equal(noteHref, '/projects/p1/file?relPath=paper.notes.md&createNotes=1&focusNew=1&targetPage=3');
});
