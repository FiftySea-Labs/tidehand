import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BOOTSTRAP_FATAL_LOG_FILE, createBootstrapFatalHandler } from './bootstrap-fatal';

test('createBootstrapFatalHandler persists redacted NDJSON log, shows error box, exits once, and guards re-entrancy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-bootstrap-fatal-'));
  try {
    const logsDir = join(dir, 'logs');
    const dialogs: Array<{ title: string; content: string }> = [];
    const exitCodes: number[] = [];

    const handler = createBootstrapFatalHandler({
      logsDir,
      showErrorBox: (title, content) => dialogs.push({ title, content }),
      exit: (code) => exitCodes.push(code),
      now: () => 1_797_340_000_000,
    });

    const err = new Error(
      "The 'screen' module can't be used before the app 'ready' event (token=sk-1234567890abcdef1234567890)",
    );
    assert.equal(handler.handle(err), true);
    // Re-entrant calls must be ignored so cascading errors never loop.
    assert.equal(handler.handle(new Error('secondary failure')), false);

    assert.equal(dialogs.length, 1);
    assert.equal(dialogs[0]?.title, 'TideHand failed to start');
    assert.match(dialogs[0]?.content ?? '', /screen/);
    assert.doesNotMatch(dialogs[0]?.content ?? '', /sk-1234567890abcdef1234567890/);
    assert.deepEqual(exitCodes, [1]);

    const raw = readFileSync(join(logsDir, BOOTSTRAP_FATAL_LOG_FILE), 'utf8').trim();
    const lines = raw.split('\n');
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0] ?? '{}') as {
      level: string;
      scope: string;
      errRef: string;
      data: { message: string };
    };
    assert.equal(parsed.level, 'fatal');
    assert.equal(parsed.scope, 'bootstrap');
    assert.equal(parsed.errRef, 'process/BOOTSTRAP_UNCAUGHT_EXCEPTION');
    assert.match(parsed.data.message, /screen/);
    assert.doesNotMatch(raw, /sk-1234567890abcdef1234567890/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createBootstrapFatalHandler skips dialog when suppressDialog is true while still logging and exiting', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-bootstrap-fatal-silent-'));
  try {
    const logsDir = join(dir, 'logs');
    let dialogCalled = false;
    const exitCodes: number[] = [];

    const handler = createBootstrapFatalHandler({
      logsDir,
      showErrorBox: () => {
        dialogCalled = true;
      },
      exit: (code) => exitCodes.push(code),
      suppressDialog: true,
    });

    assert.equal(handler.handle(new Error('bootstrap failure')), true);
    assert.equal(dialogCalled, false);
    assert.deepEqual(exitCodes, [1]);

    const raw = readFileSync(join(logsDir, BOOTSTRAP_FATAL_LOG_FILE), 'utf8').trim();
    assert.match(raw, /bootstrap failure/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
