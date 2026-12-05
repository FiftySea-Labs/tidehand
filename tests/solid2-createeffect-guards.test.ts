import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';

type SolidBrowserApi = {
  createRoot: <T>(fn: (dispose: () => void) => T) => T;
  createSignal: <T>(value: T) => [() => T, (v: T | ((prev: T) => T)) => T];
  createMemo: <T>(fn: () => T) => () => T;
  createEffect: <T>(compute: () => T, effect: (value: T, prev: T | undefined) => undefined | (() => void)) => void;
  flush: () => void;
};

async function loadSolidBrowser(): Promise<SolidBrowserApi> {
  return (await import('../node_modules/solid-js/dist/solid.js')) as unknown as SolidBrowserApi;
}

function walkRendererFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkRendererFiles(full, out);
    } else if (full.endsWith('.ts') || full.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

test('createKeyedEffect semantics preserve state across same-key object churn and run returned cleanups on switch/unmount', async () => {
  const { createRoot, createSignal, createMemo, createEffect, flush } = await loadSolidBrowser();

  const UNSET = Symbol('unset');
  function createKeyedEffect<T>(
    source: () => T,
    effect: ((value: T, prev: T | undefined) => (() => void) | undefined) | ((value: T, prev: T | undefined) => void),
    options?: { skipInitial?: boolean },
  ): void {
    const memoized = createMemo(source);
    const skipInitial = options?.skipInitial ?? true;
    let lastValue: T | typeof UNSET = UNSET;
    createEffect(memoized, (value) => {
      if (lastValue === UNSET) {
        lastValue = value;
        if (skipInitial) return undefined;
        const cleanup = effect(value, undefined);
        return typeof cleanup === 'function' ? cleanup : undefined;
      }
      if (Object.is(value, lastValue)) return undefined;
      const prev = lastValue;
      lastValue = value;
      const cleanup = effect(value, prev);
      return typeof cleanup === 'function' ? cleanup : undefined;
    });
  }

  // 1. Default skipInitial: true (entity state reset pattern, e.g. AttentionCardView / FlowInspector).
  createRoot((dispose) => {
    const [item, setItem] = createSignal({ id: 'att-1', status: 'pending', tick: 0 });
    const [draft, setDraft] = createSignal('user-typed-answer');
    const resets: Array<{ next: string; prev: string | undefined }> = [];

    createKeyedEffect(
      () => item().id,
      (next, prev) => {
        resets.push({ next, prev });
        setDraft('');
      },
    );

    flush();
    assert.equal(resets.length, 0, 'skipInitial: true must not reset on initial mount');
    assert.equal(draft(), 'user-typed-answer');

    // Simulate 20 host refreshes producing fresh object references for the same item.id.
    for (let tick = 1; tick <= 20; tick += 1) {
      setItem({ id: 'att-1', status: 'pending', tick });
      flush();
    }
    assert.equal(resets.length, 0, 'same-ID object updates must never reset draft state');
    assert.equal(draft(), 'user-typed-answer');

    // Switching to a different item resets cleanly once.
    setItem({ id: 'att-2', status: 'pending', tick: 21 });
    flush();
    assert.deepEqual(resets, [{ next: 'att-2', prev: 'att-1' }]);
    assert.equal(draft(), '');

    dispose();
  });

  // 2. skipInitial: false (listener/observer binding pattern, e.g. FlowCanvas / EntityActionMenu).
  createRoot((dispose) => {
    const [entity, setEntity] = createSignal<{ id: string | undefined; rev: number }>({ id: undefined, rev: 0 });
    const events: string[] = [];

    createKeyedEffect(
      () => entity().id,
      (next, prev) => {
        events.push(`mount:${String(prev)}->${String(next)}`);
        return () => {
          events.push(`cleanup:${String(next)}`);
        };
      },
      { skipInitial: false },
    );

    flush();
    assert.deepEqual(events, ['mount:undefined->undefined'], 'must run once even when initial key is undefined');

    // Same key (undefined) with fresh object must not churn listeners.
    setEntity({ id: undefined, rev: 1 });
    flush();
    assert.deepEqual(events, ['mount:undefined->undefined']);

    // Key changes undefined -> flow-1: cleans up previous run first, then mounts new key.
    setEntity({ id: 'flow-1', rev: 2 });
    flush();
    assert.deepEqual(events, ['mount:undefined->undefined', 'cleanup:undefined', 'mount:undefined->flow-1']);

    // Same key (flow-1) with fresh object updates must not re-register listeners.
    setEntity({ id: 'flow-1', rev: 3 });
    setEntity({ id: 'flow-1', rev: 4 });
    flush();
    assert.deepEqual(events, ['mount:undefined->undefined', 'cleanup:undefined', 'mount:undefined->flow-1']);

    // Root disposal runs final cleanup.
    dispose();
    assert.deepEqual(events, [
      'mount:undefined->undefined',
      'cleanup:undefined',
      'mount:undefined->flow-1',
      'cleanup:flow-1',
    ]);
  });
});

test('src/renderer has zero unmemoized createEffect(() => props.*.id) and zero onCleanup() calls inside createEffect callbacks', () => {
  const rendererDir = join(process.cwd(), 'src/renderer');
  const files = walkRendererFiles(rendererDir);
  const unmemoizedIdViolations: string[] = [];
  const onCleanupInsideEffectViolations: string[] = [];

  for (const file of files) {
    const rel = file.slice(process.cwd().length + 1);
    const sourceText = readFileSync(file, 'utf8');
    if (!sourceText.includes('createEffect')) continue;

    const sf = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

    const containsOnCleanupCall = (node: ts.Node): boolean => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'onCleanup') {
        return true;
      }
      // Do not descend into nested createRoot / standalone function declarations that own a different reactive scope.
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'createRoot') {
        return false;
      }
      let found = false;
      ts.forEachChild(node, (child) => {
        if (!found && containsOnCleanupCall(child)) found = true;
      });
      return found;
    };

    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'createEffect') {
        const [firstArg, secondArg] = node.arguments;
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

        // Guard 1: forbid `createEffect(() => props.<obj>.id, ...)` without createMemo/createKeyedEffect.
        if (firstArg && (ts.isArrowFunction(firstArg) || ts.isFunctionExpression(firstArg))) {
          const firstText = firstArg.getText(sf);
          if (/^\(\)\s*=>\s*props\.[a-zA-Z0-9_]+\??\.id$/.test(firstText.trim())) {
            unmemoizedIdViolations.push(`${rel}:${line} (${firstText.trim()})`);
          }
        }

        // Guard 2: forbid calling `onCleanup(...)` inside SolidJS 2.0 `createEffect(compute, effect)` effect body.
        if (secondArg && (ts.isArrowFunction(secondArg) || ts.isFunctionExpression(secondArg))) {
          if (containsOnCleanupCall(secondArg.body)) {
            onCleanupInsideEffectViolations.push(`${rel}:${line}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(sf);
  }

  assert.deepEqual(
    unmemoizedIdViolations,
    [],
    `Found unmemoized createEffect(() => props.*.id): use createKeyedEffect or createMemo instead:\n${unmemoizedIdViolations.join('\n')}`,
  );
  assert.deepEqual(
    onCleanupInsideEffectViolations,
    [],
    `Found onCleanup() inside createEffect callback body (must return () => ... in SolidJS 2.0):\n${onCleanupInsideEffectViolations.join('\n')}`,
  );
});

test('MessageSteps resets hasOverflow when switching to a new run', () => {
  const src = readFileSync(join(process.cwd(), 'src/renderer/shared/execution/MessageSteps.tsx'), 'utf8');
  assert.match(src, /setPinnedToBottom\(true\);\s*setHasOverflow\(false\);/);
});
