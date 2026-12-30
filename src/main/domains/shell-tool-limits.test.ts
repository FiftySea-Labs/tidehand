import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Execution, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { openWorkspace } from '../storage/sqlite';
import {
  DEFAULT_SHELL_TIMEOUT_MS,
  executeRunShell,
  MAX_SHELL_COMMAND_CHARS,
  MAX_SHELL_INPUT_CHARS,
  MAX_SHELL_TIMEOUT_MS,
  normalizeRunShellInput,
  RUN_SHELL_SPEC,
  runShellSchema,
} from './shell-tool';
import { TERMINAL_START_SPEC, terminalStartSchema } from './terminal-tool-specs';
import { parseToolArguments } from './tool-registry';

function makeExecution(botId: string, trigger: Run['request']['trigger'] = 'schedule'): Execution {
  const run: Run = {
    id: `run-${Math.random().toString(36).slice(2, 8)}`,
    status: 'running',
    lastSeq: 0,
    createdAt: Date.now(),
    text: '',
    request: {
      requestId: 'req-shell-limits',
      trigger,
      executor: { kind: 'bot', id: botId },
      target: { sessionId: 'sess-1' },
      input: { text: 'test' },
    },
  };
  return {
    run,
    prepared: {
      messages: [{ role: 'user', content: 'test' }],
      tools: [],
      sessionMode: 'new_ephemeral',
    },
    signal: new AbortController().signal,
    attempt: () => 'att-1',
    phase: () => {},
    delta: () => {},
    callTool: async () => ({}),
    ask: async () => ({}),
  };
}

test('run_shell and terminal_start allow commands up to 32000 chars and reserve 65536 maxInputChars', () => {
  assert.equal(MAX_SHELL_COMMAND_CHARS, 32_000);
  assert.equal(MAX_SHELL_TIMEOUT_MS, 600_000);
  assert.equal(DEFAULT_SHELL_TIMEOUT_MS, 30_000);
  assert.equal(RUN_SHELL_SPEC.maxInputChars, MAX_SHELL_INPUT_CHARS);
  assert.equal(RUN_SHELL_SPEC.maxInputChars, 65_536);
  assert.equal(TERMINAL_START_SPEC.maxInputChars, 65_536);

  const longScript = `python3 - <<'PY'\n${'x = 1\n'.repeat(1200)}PY`;
  assert.ok(longScript.length > 4_000 && longScript.length < MAX_SHELL_COMMAND_CHARS);

  const parsedShell = parseToolArguments(
    RUN_SHELL_SPEC.name,
    runShellSchema,
    { command: longScript, timeoutMs: 300_000 },
    RUN_SHELL_SPEC.inputSchema,
  );
  assert.equal(parsedShell.command, longScript);
  assert.equal(parsedShell.timeoutMs, 300_000);

  const parsedTerm = parseToolArguments(
    TERMINAL_START_SPEC.name,
    terminalStartSchema,
    { command: longScript },
    TERMINAL_START_SPEC.inputSchema,
  );
  assert.equal(parsedTerm.command, longScript);

  const tooLong = 'a'.repeat(MAX_SHELL_COMMAND_CHARS + 1);
  assert.throws(
    () => parseToolArguments(RUN_SHELL_SPEC.name, runShellSchema, { command: tooLong }, RUN_SHELL_SPEC.inputSchema),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_TOOL_ARGUMENTS',
  );
  assert.throws(
    () =>
      parseToolArguments(
        TERMINAL_START_SPEC.name,
        terminalStartSchema,
        { command: tooLong },
        TERMINAL_START_SPEC.inputSchema,
      ),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_TOOL_ARGUMENTS',
  );
});

test('normalizeRunShellInput clamps oversized safe integer timeoutMs without silently guessing <1000 unit slips', () => {
  const original = { command: 'echo ok', timeoutMs: 900_000 };
  const normalized = normalizeRunShellInput(original);
  assert.equal(normalized.timeoutMs, MAX_SHELL_TIMEOUT_MS);
  assert.equal(original.timeoutMs, 900_000, 'must not mutate rawInput');

  // Stringified oversized integer is also clamped cleanly before Zod validation.
  const parsedStr = parseToolArguments(
    RUN_SHELL_SPEC.name,
    runShellSchema,
    normalizeRunShellInput({ command: 'echo ok', timeoutMs: '900000' }),
    RUN_SHELL_SPEC.inputSchema,
  );
  assert.equal(parsedStr.timeoutMs, MAX_SHELL_TIMEOUT_MS);

  // Valid bounds stay unchanged.
  assert.equal(normalizeRunShellInput({ command: 'echo ok', timeoutMs: 180_000 }).timeoutMs, 180_000);

  // Sub-1000ms values (likely seconds slip), negatives, and floats still fail Zod clearly.
  assert.throws(
    () =>
      parseToolArguments(
        RUN_SHELL_SPEC.name,
        runShellSchema,
        normalizeRunShellInput({ command: 'echo ok', timeoutMs: 60 }),
        RUN_SHELL_SPEC.inputSchema,
      ),
    (err: unknown) =>
      err instanceof HostError &&
      err.code === 'INVALID_TOOL_ARGUMENTS' &&
      String(err.details?.reason ?? '').includes('milliseconds'),
  );
  assert.throws(
    () =>
      parseToolArguments(
        RUN_SHELL_SPEC.name,
        runShellSchema,
        normalizeRunShellInput({ command: 'echo ok', timeoutMs: 600_000.5 }),
        RUN_SHELL_SPEC.inputSchema,
      ),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_TOOL_ARGUMENTS',
  );
});

test('executeRunShell keeps SENSITIVE_PATH_BLOCKED fail-closed and adds migration hint for legacy dataRoot/bots paths', async () => {
  const root = mkdtempSync(join(tmpdir(), 'th-shell-legacy-hint-'));
  const dataRoot = join(root, 'data-root');
  const workspaceDir = join(root, 'user-bot-workspace');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  const store = openWorkspace(dataRoot);
  try {
    const botId = 'bot-legacy-1';
    store.put(STORE_TABLES.bots, {
      id: botId,
      version: 1,
      name: 'Legacy Bot',
      workspacePath: workspaceDir,
      permissionPolicy: 'trusted',
      allowShell: true,
    });

    // 1. Legacy <dataRoot>/bots/<id> path stays SENSITIVE_PATH_BLOCKED with migration hint.
    const legacyPath = join(dataRoot, 'bots', botId, 'minecraft');
    await assert.rejects(
      () =>
        executeRunShell(
          store,
          makeExecution(botId, 'schedule'),
          { command: `cd "${legacyPath}" && ls -la` },
          () => {},
          async () => {},
          undefined,
          dataRoot,
        ),
      (err: unknown) =>
        err instanceof HostError &&
        err.code === 'SENSITIVE_PATH_BLOCKED' &&
        String(err.details?.reason ?? '').includes('migrated out of TideHand internal storage'),
    );

    // 2. Non-bots internal dataRoot path stays SENSITIVE_PATH_BLOCKED with standard reason (no migration hint).
    const internalCachePath = join(dataRoot, 'cache');
    await assert.rejects(
      () =>
        executeRunShell(
          store,
          makeExecution(botId, 'schedule'),
          { command: `ls "${internalCachePath}"` },
          () => {},
          async () => {},
          undefined,
          dataRoot,
        ),
      (err: unknown) =>
        err instanceof HostError &&
        err.code === 'SENSITIVE_PATH_BLOCKED' &&
        !String(err.details?.reason ?? '').includes('migrated out of TideHand internal storage'),
    );
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
