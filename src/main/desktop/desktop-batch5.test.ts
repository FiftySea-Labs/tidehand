import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HostError, type Item, type Run, type Store } from '../../shared/host';
import { formatChartValue, parseInlineChartSpec } from '../../shared/inline-chart';
import { convertVsCodeThemeJson, stripJsoncComments } from '../../shared/vscode-theme';
import { createAppearanceService } from '../appearance';
import { createSessionWorktree, listSessionWorktrees, removeSessionWorktree } from '../domains/git-worktrees';
import { createTurnChanges } from '../domains/turn-changes';
import { buildMacPermissionGuidance, createCuaSafetyGuard } from '../integrations/cua-safety';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const ensure = (table: string) => {
    let map = tables.get(table);
    if (!map) {
      map = new Map();
      tables.set(table, map);
    }
    return map;
  };
  return {
    get<T extends Item = Item>(table: string, id: string): T | undefined {
      return ensure(table).get(id) as T | undefined;
    },
    list<T extends Item = Item>(table: string): T[] {
      return [...ensure(table).values()] as T[];
    },
    put<T extends Item>(table: string, item: T): T {
      ensure(table).set(item.id, item);
      return item;
    },
    remove(table: string, id: string): void {
      ensure(table).delete(id);
    },
    transaction<T>(write: () => T): T {
      return write();
    },
  };
}

describe('Desktop Batch 5 — Track 1: Inline Native Charts', () => {
  it('parses single-series and multi-series chart specs and rejects invalid input', () => {
    const bar = parseInlineChartSpec(
      JSON.stringify({
        type: 'bar',
        title: 'Weekly Latency',
        unit: 'ms',
        labels: ['Mon', 'Tue', 'Wed'],
        series: [
          { name: 'P50', values: [120, 110, 95] },
          { name: 'P95', values: [340, 290, 260] },
        ],
      }),
    );
    assert.ok(bar);
    assert.equal(bar.type, 'bar');
    assert.equal(bar.series.length, 2);
    assert.deepEqual(bar.series[0]?.values, [120, 110, 95]);

    const donut = parseInlineChartSpec(
      JSON.stringify({
        type: 'donut',
        title: 'Token Share',
        data: [
          { label: 'Input', value: 6200 },
          { label: 'Output', value: 1800 },
        ],
      }),
    );
    assert.ok(donut);
    assert.equal(donut.type, 'donut');
    assert.deepEqual(donut.labels, ['Input', 'Output']);

    assert.equal(parseInlineChartSpec('not json'), null);
    assert.equal(parseInlineChartSpec(JSON.stringify({ type: 'unknown', data: [{ label: 'a', value: 1 }] })), null);
    assert.equal(parseInlineChartSpec(JSON.stringify({ type: 'pie', data: [{ label: 'a', value: 0 }] })), null);
    assert.equal(formatChartValue(12500, 't'), '12.5Kt');
  });
});

describe('Desktop Batch 5 — Track 2: VSCode Color Theme Importer', () => {
  it('strips JSONC comments/trailing commas and converts VSCode themes through WCAG import pipeline', async () => {
    const jsonc = `{
      // Popular dark theme sample with alpha hex & trailing comma
      "name": "Nordic Slate",
      "type": "dark",
      /* colors section */
      "colors": {
        "editor.background": "#1f2430",
        "sideBar.background": "#191e2a",
        "panel.background": "#232834",
        "editor.foreground": "#d8dee9",
        "descriptionForeground": "#8b95a7cc",
        "panel.border": "#323a4c",
        "button.background": "#5e81ac",
        "button.foreground": "#ffffff",
      },
    }`;

    const stripped = stripJsoncComments(jsonc);
    assert.doesNotThrow(() => JSON.parse(stripped));

    const converted = convertVsCodeThemeJson(jsonc);
    assert.equal(converted.ok, true);
    if (!converted.ok) return;
    assert.equal(converted.polarity, 'dark');
    assert.equal(converted.document.id, 'nordic-slate');
    assert.equal(converted.document.variants.dark?.surface, '#1f2430');

    // End-to-end import via AppearanceService (with autoFix enabled)
    const root = mkdtempSync(join(tmpdir(), 'tidehand-b5-theme-'));
    try {
      const workspaceDir = join(root, 'workspace');
      const userDataDir = join(root, 'userData');
      mkdirSync(workspaceDir, { recursive: true });
      mkdirSync(userDataDir, { recursive: true });
      const svc = createAppearanceService(workspaceDir, userDataDir, { watchFiles: false });
      try {
        const result = await svc.importTheme({ rawJson: jsonc, autoFix: true });
        assert.equal(result.status, 'imported');
        assert.equal(result.themeId, 'custom:nordic-slate');
        assert.equal(svc.getPreference().themeId, 'custom:nordic-slate');
      } finally {
        svc.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Desktop Batch 5 — Track 3: Hunk-Level Undo & Git Worktree Isolation', () => {
  it('reverts a single hunk while preserving other hunks and detects external conflicts', () => {
    const root = mkdtempSync(join(tmpdir(), 'tidehand-b5-hunk-'));
    try {
      const rawWorkspace = join(root, 'ws');
      const detailDir = join(root, 'details');
      mkdirSync(rawWorkspace, { recursive: true });
      const workspaceDir = realpathSync(rawWorkspace);
      const targetFile = join(workspaceDir, 'notes.txt');

      const lines = Array.from({ length: 24 }, (_, i) => `line-${i + 1}`);
      writeFileSync(targetFile, `${lines.join('\n')}\n`, 'utf8');

      const store = createMemoryStore();
      const tc = createTurnChanges(store, detailDir);

      tc.beginTurn({
        botId: 'bot-1',
        sessionId: 'sess-1',
        runId: 'run-1',
        anchorMessageId: 'msg-1',
        workspacePath: workspaceDir,
      });
      tc.capturePreimage('run-1', targetFile);

      // Modify two far-apart lines to create 2 distinct diff hunks.
      const edited = [...lines];
      edited[1] = 'line-2-changed';
      edited[21] = 'line-22-changed';
      writeFileSync(targetFile, `${edited.join('\n')}\n`, 'utf8');

      const summary = tc.finalizeTurn({ id: 'run-1' } as Run);
      assert.ok(summary);

      const initialDetail = tc.handlers['turnChanges.get']({
        botId: 'bot-1',
        sessionId: 'sess-1',
        changeSetId: summary.id,
      }) as { diffs: Array<{ hunks: unknown[] }> };
      assert.equal(initialDetail.diffs[0]?.hunks.length, 2);

      // Revert ONLY hunk 0 (line-2-changed -> line-2); line-22-changed must remain!
      const afterRevert = tc.revertHunk('bot-1', 'sess-1', summary.id, 'notes.txt', 0);
      const diskAfter = readFileSync(targetFile, 'utf8');
      assert.ok(diskAfter.includes('line-2\n'), 'hunk 0 should be reverted');
      assert.ok(!diskAfter.includes('line-2-changed'), 'hunk 0 edit should be gone');
      assert.ok(diskAfter.includes('line-22-changed'), 'hunk 1 must remain intact');
      assert.equal(afterRevert.diffs[0]?.hunks.length, 1);

      // External edit conflicting with remaining hunk should throw TURN_CHANGE_CONFLICT.
      writeFileSync(targetFile, diskAfter.replace('line-22-changed', 'external-conflict'), 'utf8');
      assert.throws(
        () => tc.revertHunk('bot-1', 'sess-1', summary.id, 'notes.txt', 0),
        (err) => {
          return err instanceof HostError && err.code === 'TURN_CHANGE_CONFLICT';
        },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('creates, lists, guards dirty state, and cleans up isolated Git worktrees under .worktree/', () => {
    const repo = mkdtempSync(join(tmpdir(), 'tidehand-b5-wt-'));
    try {
      const git = (args: string[], cwd = repo) =>
        execFileSync('git', args, {
          cwd,
          encoding: 'utf8',
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'Test',
            GIT_COMMITTER_EMAIL: 'test@example.com',
          },
        });

      git(['init']);
      writeFileSync(join(repo, 'README.md'), '# Repo\n', 'utf8');
      git(['add', 'README.md']);
      git(['commit', '-m', 'init']);

      const created = createSessionWorktree({ workspacePath: repo, sessionId: 'Sess_42' });
      assert.ok(created.path.includes('/.worktree/session-sess_42'));
      assert.equal(created.branch, 'tidehand/session-sess_42');
      assert.equal(existsSync(join(created.path, 'README.md')), true);

      // Main repo git status must remain clean because `.worktree/` is written to `.git/info/exclude`.
      assert.equal(git(['status', '--porcelain']).trim(), '');

      const listed = listSessionWorktrees(repo);
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.dirtyCount, 0);

      // Dirty worktree refuses non-force removal.
      writeFileSync(join(created.path, 'draft.txt'), 'uncommitted\n', 'utf8');
      assert.throws(
        () => removeSessionWorktree({ workspacePath: repo, worktreePath: created.path }),
        (err) => err instanceof HostError && err.code === 'WORKTREE_DIRTY',
      );

      // Force removal succeeds and deletes temporary branch.
      const removed = removeSessionWorktree({ workspacePath: repo, worktreePath: created.path, force: true });
      assert.equal(removed.removed, true);
      assert.equal(removed.branchDeleted, true);
      assert.equal(listSessionWorktrees(repo).length, 0);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('Desktop Batch 5 — Track 4: CUA Safety Guard & macOS Permission Guidance', () => {
  it('ref-counts display wake locks across errors and yields on user mouse movement', async () => {
    let acquires = 0;
    let releases = 0;
    let cursor = { x: 100, y: 100 };

    const guard = createCuaSafetyGuard({
      acquireDisplayWakeLock: () => ++acquires,
      releaseDisplayWakeLock: () => {
        releases++;
      },
      getCursorPoint: () => cursor,
      yieldThresholdPx: 20,
    });

    // Normal mutating action acquires once and releases cleanly.
    await guard.runGuarded(true, async () => {
      assert.equal(guard.getActiveCount(), 1);
      assert.equal(guard.hasWakeLock(), true);
      cursor = { x: 200, y: 200 }; // Automation moved mouse to (200, 200)
    });
    assert.equal(guard.getActiveCount(), 0);
    assert.equal(acquires, 1);
    assert.equal(releases, 1);

    // User manually moves mouse away to (420, 350) -> next mutating call immediately yields!
    cursor = { x: 420, y: 350 };
    await assert.rejects(
      () => guard.runGuarded(true, async () => 'should-not-run'),
      (err) => err instanceof HostError && err.code === 'CUA_USER_YIELDED',
    );
    assert.equal(guard.getActiveCount(), 0);
    assert.equal(acquires, 1);

    // After yield reset, thrown error still releases display wake lock.
    await assert.rejects(
      () =>
        guard.runGuarded(true, async () => {
          throw new Error('boom');
        }),
      /boom/,
    );
    assert.equal(guard.getActiveCount(), 0);
    assert.equal(acquires, 2);
    assert.equal(releases, 2);

    const steps = buildMacPermissionGuidance({ screenRecording: 'denied', accessibility: 'granted' });
    assert.equal(steps.length, 2);
    assert.equal(steps[0]?.granted, false);
    assert.match(steps[0]?.settingsUrl ?? '', /Privacy_ScreenCapture/);
    assert.equal(steps[1]?.granted, true);
  });
});
