import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { PtyPushEvent } from '../../shared/terminals';
import {
  createDesktopPtyManager,
  ensureSpawnHelperExecutable,
  PtyScrollbackRing,
  sanitizePtyEnv,
  sliceUtf16SafeTail,
  type NodePtyModuleLike,
  type PtyProcessLike,
} from './agent-terminals';

class FakePtyProcess implements PtyProcessLike {
  readonly pid = 4242;
  readonly writes: string[] = [];
  readonly resizes: Array<{ cols: number; rows: number }> = [];
  readonly kills: Array<string | undefined> = [];
  private dataListeners: Array<(data: string) => void> = [];
  private exitListeners: Array<(ev: { exitCode: number; signal?: number }) => void> = [];

  write(data: string): void {
    this.writes.push(data);
  }
  resize(cols: number, rows: number): void {
    this.resizes.push({ cols, rows });
  }
  kill(signal?: string): void {
    this.kills.push(signal);
  }
  onData(listener: (data: string) => void) {
    this.dataListeners.push(listener);
    return {
      dispose: () => {
        this.dataListeners = this.dataListeners.filter((l) => l !== listener);
      },
    };
  }
  onExit(listener: (ev: { exitCode: number; signal?: number }) => void) {
    this.exitListeners.push(listener);
    return {
      dispose: () => {
        this.exitListeners = this.exitListeners.filter((l) => l !== listener);
      },
    };
  }
  emitData(chunk: string) {
    for (const l of [...this.dataListeners]) l(chunk);
  }
  emitExit(exitCode: number, signal?: number) {
    for (const l of [...this.exitListeners]) l({ exitCode, signal });
  }
}

test('sanitizePtyEnv strips Electron, multiplexer, editor, and askpass vars and injects terminal metadata', () => {
  const sanitized = sanitizePtyEnv({
    PATH: '/usr/bin:/bin',
    HOME: '/Users/tester',
    ELECTRON_RUN_AS_NODE: '1',
    ELECTRON_ENABLE_LOGGING: '1',
    TMUX: '/tmp/tmux-1000/default,123,0',
    TMUX_PANE: '%1',
    ZELLIJ: '0',
    ZELLIJ_SESSION_NAME: 'main',
    VSCODE_IPC_HOOK_CLI: '/tmp/vscode.sock',
    GIT_ASKPASS: '/tmp/askpass.sh',
  });

  assert.equal(sanitized.PATH, '/usr/bin:/bin');
  assert.equal(sanitized.HOME, '/Users/tester');
  assert.equal(sanitized.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(sanitized.ELECTRON_ENABLE_LOGGING, undefined);
  assert.equal(sanitized.TMUX, undefined);
  assert.equal(sanitized.TMUX_PANE, undefined);
  assert.equal(sanitized.ZELLIJ, undefined);
  assert.equal(sanitized.ZELLIJ_SESSION_NAME, undefined);
  assert.equal(sanitized.VSCODE_IPC_HOOK_CLI, undefined);
  assert.equal(sanitized.GIT_ASKPASS, undefined);
  assert.equal(sanitized.TERM, 'xterm-256color');
  assert.equal(sanitized.COLORTERM, 'truecolor');
  assert.equal(sanitized.TERM_PROGRAM, 'TideHand');
});

test('PtyScrollbackRing enforces byte budget without splitting UTF-16 surrogate pairs or UTF-8 characters', () => {
  const ring = new PtyScrollbackRing(64);
  const emojiLine = '🌊🚀🔥✨你好世界'.repeat(8);
  ring.append(emojiLine);

  const content = ring.read();
  assert.ok(Buffer.byteLength(content, 'utf8') <= 64);
  assert.equal(content.includes('\uFFFD'), false);
  // Verify no lone surrogate exists anywhere in the sliced output.
  for (let i = 0; i < content.length; i += 1) {
    const code = content.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = content.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, 'High surrogate must be paired with low surrogate');
      i += 1;
    } else {
      assert.ok(!(code >= 0xdc00 && code <= 0xdfff), 'Unexpected lone low surrogate');
    }
  }

  // Direct tail slicing on multibyte boundary.
  const sliced = sliceUtf16SafeTail('abc🌊def', 6);
  assert.equal(sliced.includes('\uFFFD'), false);
  assert.equal(sliced, 'def');
});

test('ensureSpawnHelperExecutable restores executable mode on macOS spawn-helper', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-spawn-helper-'));
  try {
    const helper = join(dir, 'spawn-helper');
    writeFileSync(helper, '#!/bin/sh\n');
    chmodSync(helper, 0o644);
    const ensured = ensureSpawnHelperExecutable({
      platform: 'darwin',
      arch: 'arm64',
      candidatePaths: [helper],
    });
    assert.deepEqual(ensured, [helper]);
    assert.equal(statSync(helper).mode & 0o111, 0o111);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createDesktopPtyManager batches output with monotonic seq, replays scrollback, escalates SIGHUP -> SIGKILL, and degrades cleanly if unavailable', async () => {
  // 1. Graceful degradation when @lydell/node-pty is unavailable (headless server build).
  const unavailable = createDesktopPtyManager({ loadNodePty: async () => null });
  const errRes = await unavailable.handleIpcAction('pty.open', { botId: 'bot-1' });
  assert.equal(errRes?.ok, false);
  if (errRes && !errRes.ok) {
    assert.equal(errRes.error.code, 'TERMINAL_PTY_UNAVAILABLE');
  }

  // 2. Full lifecycle with batched output, scrollback replay, and SIGHUP -> SIGKILL shutdown.
  const events: PtyPushEvent[] = [];
  const spawned: FakePtyProcess[] = [];
  const fakeMod: NodePtyModuleLike = {
    spawn: () => {
      const p = new FakePtyProcess();
      spawned.push(p);
      return p;
    },
  };

  const manager = createDesktopPtyManager({
    loadNodePty: async () => fakeMod,
    ensureSpawnHelper: () => {},
    batchIntervalMs: 16,
    sigkillGraceMs: 40,
    onPushEvent: (ev) => events.push(ev),
  });

  const first = await manager.open({ botId: 'bot-1', cols: 100, rows: 30 });
  assert.equal(first.reused, false);
  assert.equal(first.seq, 0);
  assert.equal(spawned.length, 1);

  const proc = spawned[0]!;
  proc.emitData('hello ');
  proc.emitData('world\r\n');
  // Wait for 16ms batch flush.
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(events.length, 1);
  assert.equal(events[0]!.kind, 'data');
  if (events[0]!.kind === 'data') {
    assert.equal(events[0]!.seq, 1);
    assert.equal(events[0]!.data, 'hello world\r\n');
  }

  // Reopening returns existing session with scrollback replay and updated seq.
  const reopened = await manager.open({ botId: 'bot-1', cols: 120, rows: 36 });
  assert.equal(reopened.reused, true);
  assert.equal(reopened.seq, 1);
  assert.equal(reopened.scrollback, 'hello world\r\n');
  assert.deepEqual(proc.resizes[0], { cols: 120, rows: 36 });

  // Close sends SIGHUP immediately and escalates to SIGKILL after grace timeout if still alive.
  manager.close({ botId: 'bot-1' });
  assert.deepEqual(proc.kills, ['SIGHUP']);
  await new Promise((r) => setTimeout(r, 65));
  assert.deepEqual(proc.kills, ['SIGHUP', 'SIGKILL']);
  proc.emitExit(0);
  assert.equal(manager.activeCount(), 0);
});

test('T1-CR2-P1-5: deduplicates concurrent pty.open calls and aborts cleanly when close/closeAll arrives during loadNodePty', async () => {
  // 1. Concurrent open() calls for the same botId spawn only ONE PTY process.
  const spawned: FakePtyProcess[] = [];
  let releaseLoad!: () => void;
  const fakeMod: NodePtyModuleLike = {
    spawn: () => {
      const p = new FakePtyProcess();
      spawned.push(p);
      return p;
    },
  };

  const manager = createDesktopPtyManager({
    loadNodePty: async () => {
      await new Promise<void>((resolve) => {
        releaseLoad = resolve;
      });
      return fakeMod;
    },
    ensureSpawnHelper: () => {},
    batchIntervalMs: 0,
  });

  const p1 = manager.open({ botId: 'bot-concurrent', cols: 80, rows: 24 });
  const p2 = manager.open({ botId: 'bot-concurrent', cols: 110, rows: 32 });
  await Promise.resolve();
  releaseLoad();

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(spawned.length, 1, 'concurrent pty.open must spawn at most one shell');
  assert.equal(manager.activeCount(), 1);
  assert.equal(r1.terminalId, r2.terminalId);
  assert.equal(r1.reused, false);
  assert.equal(r2.reused, true);
  assert.equal(r2.cols, 110);
  assert.equal(r2.rows, 32);
  manager.closeAll();

  // 2. close({ botId }) arriving during await loadNodePty() prevents orphan spawn.
  const spawnedAfterClose: FakePtyProcess[] = [];
  let releaseLoad2!: () => void;
  const manager2 = createDesktopPtyManager({
    loadNodePty: async () => {
      await new Promise<void>((resolve) => {
        releaseLoad2 = resolve;
      });
      return {
        spawn: () => {
          const p = new FakePtyProcess();
          spawnedAfterClose.push(p);
          return p;
        },
      };
    },
    ensureSpawnHelper: () => {},
  });

  const openPromise = manager2.open({ botId: 'bot-closing' });
  await Promise.resolve();
  const closeRes = manager2.close({ botId: 'bot-closing' });
  assert.equal(closeRes.closed, true);
  releaseLoad2();

  await assert.rejects(openPromise, /TERMINAL_PTY_CLOSED/);
  assert.equal(spawnedAfterClose.length, 0);
  assert.equal(manager2.activeCount(), 0);

  // 3. closeAll() arriving synchronously inside spawn() immediately kills the newly spawned PTY.
  const spawnedDuringCloseAll: FakePtyProcess[] = [];
  let manager3!: ReturnType<typeof createDesktopPtyManager>;
  manager3 = createDesktopPtyManager({
    loadNodePty: async () => ({
      spawn: () => {
        const p = new FakePtyProcess();
        spawnedDuringCloseAll.push(p);
        manager3.closeAll();
        return p;
      },
    }),
    ensureSpawnHelper: () => {},
  });

  await assert.rejects(manager3.open({ botId: 'bot-closeall' }), /TERMINAL_PTY_CLOSED/);
  assert.equal(spawnedDuringCloseAll.length, 1);
  assert.deepEqual(spawnedDuringCloseAll[0]!.kills, ['SIGKILL']);
  assert.equal(manager3.activeCount(), 0);
});
