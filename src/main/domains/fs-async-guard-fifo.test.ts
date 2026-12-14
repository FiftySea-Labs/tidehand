import { equal, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError, type Execution } from '../../shared/host';
import { openWorkspace } from '../storage/sqlite';
import { readBoundedFileAsync } from './fs-async-guard';
import { executeReadFile } from './workspace/read-ops';

const IS_POSIX = process.platform !== 'win32';

/**
 * Unblocks any pending blocking open() on a FIFO in cleanup so test workers exit cleanly
 * even when running against an unpatched blocking implementation.
 */
async function unblockFifoForCleanup(fifoPath: string): Promise<void> {
  try {
    const nonBlock = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
    const h = await open(fifoPath, fsConstants.O_WRONLY | nonBlock);
    await h.close();
  } catch {
    // Ignore when no reader is waiting on the FIFO.
  }
}

test('readBoundedFileAsync rejects a POSIX named pipe (FIFO) immediately without blocking or timing out', {
  skip: !IS_POSIX,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'tidehand-fifo-bounded-'));
  const fifoPath = join(root, 'pipe.txt');
  try {
    execFileSync('mkfifo', [fifoPath]);
    const startedAt = Date.now();
    let caught: unknown;
    try {
      await readBoundedFileAsync(fifoPath, root, 4096, { timeoutMs: 80 });
    } catch (err) {
      caught = err;
    }
    const elapsedMs = Date.now() - startedAt;
    ok(caught instanceof HostError, `Expected HostError, got ${String(caught)}`);
    equal(caught.code, 'RESOURCE_UNREADABLE');
    equal(
      caught.details?.reason,
      undefined,
      `Expected immediate non-regular-file rejection instead of timeout: ${JSON.stringify(caught.details)}`,
    );
    ok(elapsedMs < 70, `Expected immediate non-blocking rejection (< 70ms), took ${elapsedMs}ms`);
  } finally {
    await unblockFifoForCleanup(fifoPath);
    await rm(root, { recursive: true, force: true });
  }
});

test('executeReadFile magic-byte sniffing rejects a POSIX named pipe immediately without blocking', {
  skip: !IS_POSIX,
}, async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'tidehand-fifo-data-'));
  const wsRoot = await mkdtemp(join(tmpdir(), 'tidehand-fifo-ws-'));
  const fifoPath = join(wsRoot, 'stream.dat');
  const store = openWorkspace(dataRoot);
  try {
    execFileSync('mkfifo', [fifoPath]);
    store.put('bots', {
      id: 'bot-fifo',
      name: 'FIFO Bot',
      role: 'Tester',
      workspacePath: wsRoot,
      permissionPolicy: 'ask',
    });

    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 90);
    abortTimer.unref?.();

    const execution: Execution = {
      run: {
        id: 'run-fifo',
        request: {
          requestId: 'req-fifo',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-fifo' },
          target: {},
          input: { text: 'read fifo' },
        },
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      prepared: {
        messages: [],
        tools: [],
        sessionMode: 'new_ephemeral',
      },
      signal: controller.signal,
      attempt: () => 'att-fifo',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    };

    const startedAt = Date.now();
    let caught: unknown;
    try {
      await executeReadFile(store, execution, [], { path: 'stream.dat' }, undefined, dataRoot);
    } catch (err) {
      caught = err;
    } finally {
      clearTimeout(abortTimer);
    }
    const elapsedMs = Date.now() - startedAt;
    ok(caught instanceof HostError, `Expected HostError, got ${String(caught)}`);
    equal(
      caught.code,
      'RESOURCE_UNREADABLE',
      `Expected RESOURCE_UNREADABLE (not EXECUTION_CANCELLED from hung FIFO open), got ${caught.code}`,
    );
    ok(elapsedMs < 80, `Expected immediate non-blocking rejection (< 80ms), took ${elapsedMs}ms`);
  } finally {
    await unblockFifoForCleanup(fifoPath);
    store.close();
    await rm(wsRoot, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('executeReadFile rejects .pdf and .zip named pipes (FIFOs) via O_NONBLOCK + O_NOFOLLOW + isFile() before sniffing or PDF extraction', {
  skip: !IS_POSIX,
}, async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'tidehand-fifo-pdf-data-'));
  const wsRoot = await mkdtemp(join(tmpdir(), 'tidehand-fifo-pdf-ws-'));
  const pdfFifo = join(wsRoot, 'trap.pdf');
  const zipFifo = join(wsRoot, 'trap.zip');
  const store = openWorkspace(dataRoot);
  try {
    execFileSync('mkfifo', [pdfFifo]);
    execFileSync('mkfifo', [zipFifo]);
    store.put('bots', {
      id: 'bot-fifo-pdf',
      name: 'FIFO PDF Bot',
      role: 'Tester',
      workspacePath: wsRoot,
      permissionPolicy: 'ask',
    });

    for (const fileName of ['trap.pdf', 'trap.zip']) {
      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), 90);
      abortTimer.unref?.();

      const execution: Execution = {
        run: {
          id: `run-${fileName}`,
          request: {
            requestId: `req-${fileName}`,
            trigger: 'bot_message',
            executor: { kind: 'bot', id: 'bot-fifo-pdf' },
            target: {},
            input: { text: `read ${fileName}` },
          },
          status: 'running',
          lastSeq: 0,
          text: '',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
        prepared: {
          messages: [],
          tools: [],
          sessionMode: 'new_ephemeral',
        },
        signal: controller.signal,
        attempt: () => `att-${fileName}`,
        delta: () => {},
        phase: () => {},
        callTool: async () => ({}),
        ask: async () => ({}),
      };

      const startedAt = Date.now();
      let caught: unknown;
      try {
        await executeReadFile(store, execution, [], { path: fileName }, undefined, dataRoot);
      } catch (err) {
        caught = err;
      } finally {
        clearTimeout(abortTimer);
      }
      const elapsedMs = Date.now() - startedAt;
      ok(caught instanceof HostError, `Expected HostError for ${fileName}, got ${String(caught)}`);
      equal(caught.code, 'RESOURCE_UNREADABLE', `Expected RESOURCE_UNREADABLE for ${fileName}, got ${caught.code}`);
      ok(elapsedMs < 80, `Expected immediate non-blocking rejection for ${fileName} (< 80ms), took ${elapsedMs}ms`);
    }
  } finally {
    await unblockFifoForCleanup(pdfFifo);
    await unblockFifoForCleanup(zipFifo);
    store.close();
    await rm(wsRoot, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});
