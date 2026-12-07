import test from 'node:test';
import { deepEqual, equal, match, ok } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { HostError, type Item, type Run, type Store } from '../../shared/host';
import { isScopeExportAllowed } from './allowlist';
import { buildDiagnosticBundle, buildFeedbackIssueUrl, packageBundleToZip, trimRecordsByAnchors } from './bundle';
import { buildErrorRef, extractErrorDiagnostic } from './error-ref';
import { createDiagnosticsService } from './index';
import { DiagnosticsLogger } from './logger';
import {
  clearRegisteredSecretsForTest,
  maskEmail,
  maskPath,
  redactOutboundText,
  redactText,
  redactValue,
  registerSecretValue,
  removeSecretGroup,
  replaceSecretGroup,
} from './redact';
import { RunMarkerStore, scanAndPruneCrashDumps } from './run-marker';
import { createDiagnosticStream } from './stderr-stream';
import { BoundedLogWriter } from './writer';

function createMemoryStore(initial: Record<string, Item[]> = {}): Store {
  const tables = new Map<string, Map<string, Item>>();
  for (const [table, items] of Object.entries(initial)) {
    tables.set(table, new Map(items.map((item) => [item.id, item])));
  }
  return {
    get<T extends Item>(table: string, id: string): T | undefined {
      return tables.get(table)?.get(id) as T | undefined;
    },
    list<T extends Item>(table: string): T[] {
      return [...(tables.get(table)?.values() ?? [])] as T[];
    },
    put<T extends Item>(table: string, item: T): T {
      let map = tables.get(table);
      if (!map) {
        map = new Map();
        tables.set(table, map);
      }
      map.set(item.id, item);
      return item;
    },
    remove(table: string, id: string): void {
      tables.get(table)?.delete(id);
    },
    transaction<T>(write: () => T): T {
      return write();
    },
  };
}

test('redact engine scrubs credentials, headers, truncated PEMs, emails, paths, and dynamic secrets while preserving public values', () => {
  clearRegisteredSecretsForTest();
  const opaqueCustomKey = 'zx9QpLmN8vRtYw2K4jHgFdSa';
  registerSecretValue(opaqueCustomKey);
  replaceSecretGroup('secret:test', ['myCustomOpaqueToken98765']);

  const raw = [
    'Authorization: Bearer abcdef1234567890 trailing-fragment',
    '{"x-api-key":"custom-hdr-val","provider":"anthropic","content-type":"application/json"}',
    `opaque=${opaqueCustomKey} group=myCustomOpaqueToken98765`,
    'key=sk-ant-1234567890abcdef123456',
    'jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    'url=https://admin:superpass123@private.example.com/api?access_token=tok987654321&ok=1',
    'email=alice.dev@company.org path=/Users/alice/Documents/SecretProj/app.ts',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtokenparttruncated',
  ].join('\n');

  const out = redactText(raw, { homeDir: '/Users/alice', maskNonLocalUrls: true });
  ok(!out.includes('abcdef1234567890'));
  ok(!out.includes('trailing-fragment'));
  ok(!out.includes('custom-hdr-val'));
  ok(!out.includes(opaqueCustomKey));
  ok(!out.includes('myCustomOpaqueToken98765'));
  ok(!out.includes('sk-ant-1234567890'));
  ok(!out.includes('eyJhbGciOiJIUzI1NiJ9'));
  ok(!out.includes('superpass123'));
  ok(!out.includes('tok987654321'));
  ok(!out.includes('alice.dev@company.org'));
  ok(!out.includes('/Users/alice/'));
  ok(!out.includes('MIIEowIBAAKCAQEA'));
  ok(!out.includes('private.example.com'));
  // Public values and non-sensitive correlation fragments remain intact.
  ok(out.includes('anthropic'));
  ok(out.includes('application/json'));
  ok(out.includes('a***@company.org'));
  ok(out.includes('/Users/<user>/'));
  ok(out.includes('[custom-host]'));

  // Recursive object redaction handles headers, circular references, and Errors.
  const circular: Record<string, unknown> = {
    headers: { 'Content-Type': 'application/json', 'X-Custom-Auth': 'secret-header-value' },
    apiKey: 'should-not-leak',
    err: new Error(`failed with ${opaqueCustomKey}`),
  };
  circular.self = circular;
  const cleanObj = redactValue(circular) as Record<string, unknown>;
  equal(cleanObj.apiKey, '<redacted:field>');
  equal(cleanObj.self, '[circular]');
  equal((cleanObj.headers as Record<string, unknown>)['Content-Type'], 'application/json');
  equal((cleanObj.headers as Record<string, unknown>)['X-Custom-Auth'], '<redacted:header>');
  ok(!JSON.stringify(cleanObj.err).includes(opaqueCustomKey));

  // Group removal stops redacting removed values.
  removeSecretGroup('secret:test');
  ok(redactText('value is myCustomOpaqueToken98765').includes('myCustomOpaqueToken98765'));

  // Compatibility helpers.
  equal(maskPath('/Users/alice/projects/TideHand'), '.../projects/TideHand');
  equal(maskEmail('alice@example.com'), 'a***@example.com');
  ok(!redactOutboundText('Bearer secret_token_1234567890').includes('secret_token_1234567890'));
  clearRegisteredSecretsForTest();
});

test('error-ref produces stable categorized references and structured redacted diagnostics', () => {
  const protoErr = new HostError('MODEL_PROTOCOL_ERROR', {
    protocolCode: -32600,
    protocolMessage: 'bad request sk-1234567890abcdefghij',
  });
  equal(buildErrorRef(protoErr, 'codex'), 'codex/PROTO_-32600');

  const mcpErr = new HostError('MCP_PROTOCOL_ERROR', { jsonrpcCode: -32602 });
  equal(buildErrorRef(mcpErr), 'mcp/JSONRPC_-32602');

  const fieldErr = new HostError('INVALID_FIELD', { field: 'definition' });
  equal(buildErrorRef(fieldErr), 'tool/INVALID_FIELD/definition');

  const sqliteErr = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
  equal(buildErrorRef(sqliteErr), 'sqlite/SQLITE_BUSY');

  const diag = extractErrorDiagnostic(protoErr, 'codex');
  equal(diag.errRef, 'codex/PROTO_-32600');
  ok(!diag.message.includes('sk-1234567890'));
});

test('stderr diagnostic stream strips ANSI, reassembles multi-line JSON, redacts secrets, and keeps rolling ring', () => {
  const emitted: string[] = [];
  const stream = createDiagnosticStream({
    emit: (line) => emitted.push(line),
    ringSize: 5,
  });
  stream.push('\u001b[31mError:\u001b[0m bad token sk-1234567890abcdefghij\n');
  stream.push('{\n  "code": -32602,\n  "message": "missing field"\n}\n');
  stream.push('trailing partial without newline');
  stream.flush();

  equal(emitted.length, 3);
  ok(!emitted[0].includes('\u001b'));
  ok(!emitted[0].includes('sk-1234567890'));
  ok(emitted[1].includes('"code": -32602') && emitted[1].includes('"missing field"'));
  equal(emitted[2], 'trailing partial without newline');
  deepEqual(stream.recentLines(2), emitted.slice(-2));
});

test('stderr diagnostic stream excludes benign Node.js process warnings from recentLines ring while still emitting them', () => {
  const emitted: string[] = [];
  const stream = createDiagnosticStream({
    emit: (line) => emitted.push(line),
    ringSize: 4,
  });
  stream.push('Fatal: connection refused on 127.0.0.1:9999\n');
  stream.push('(node:12345) [DEP0040] DeprecationWarning: The `punycode` module is deprecated.\n');
  stream.push('(Use `node --trace-deprecation ...` to show where the warning was created)\n');
  stream.push('(node:12345) ExperimentalWarning: SQLite is an experimental feature.\n');
  stream.push('(Use `node --trace-warnings ...` to show where the warning was created)\n');
  stream.push('Error: ECONNRESET\n');
  stream.flush();

  // All 6 lines are still emitted for debug logging,
  equal(emitted.length, 6);
  // while the failure ring buffer retains ONLY real errors (zero Node warning noise).
  deepEqual(stream.recentLines(), ['Fatal: connection refused on 127.0.0.1:9999', 'Error: ECONNRESET']);
});

test('BoundedLogWriter rolls over by size, tracks backpressure, cleans up expired/oversized files, and DiagnosticsLogger tails & queries by runId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-diag-writer-'));
  try {
    let tick = Date.parse('2026-11-27T12:00:00.000Z');
    const nextNow = () => (tick += 10);
    const writer = new BoundedLogWriter({ logDir: dir, maxFileBytes: 400, now: nextNow });
    const logger = new DiagnosticsLogger({ writer, level: 'debug', now: nextNow });

    const modelLog = logger.createLogger('models:codex');
    const appLog = logger.createLogger('ipc');
    for (let i = 0; i < 12; i++) {
      modelLog.info(
        `step ${i} payload ${'x'.repeat(30)}`,
        { i },
        { runId: 'run-alpha', errRef: i === 11 ? 'codex/PROTO_-32600' : undefined },
      );
    }
    appLog.warn('slow ipc', { durationMs: 410 }, { reqId: 'req-1' });
    logger.ingestRendererLogs([{ level: 'error', scope: 'error-boundary', msg: 'UI crash' }]);

    await logger.close();

    const files = writer.listFiles();
    ok(
      files.some((f) => f.stream === 'runtime' && f.part >= 1),
      'expected size rollover part >= 1',
    );
    ok(
      files.some((f) => f.stream === 'app'),
      'expected app stream file',
    );

    // Tail filtering works across stream, level, and runId.
    const runtimeTail = logger.tail({ stream: 'runtime', runId: 'run-alpha' });
    equal(runtimeTail.records.length, 12);
    const rendererTail = logger.tail({ stream: 'app', scope: 'r:error-boundary' });
    equal(rendererTail.records.length, 1);
    equal(rendererTail.records[0].proc, 'renderer');

    // Query run logs from disk on a fresh logger instance (cold restart simulation).
    const coldWriter = new BoundedLogWriter({ logDir: dir, now: nextNow });
    const coldLogger = new DiagnosticsLogger({ writer: coldWriter, level: 'info', now: nextNow });
    const runLogs = coldLogger.queryRunLogs('run-alpha');
    equal(runLogs.records.length, 12);
    equal(runLogs.records[11].ctx?.errRef, 'codex/PROTO_-32600');

    // Add an expired file and verify cleanup removes it.
    writeFileSync(join(dir, 'app-2026-10-01.ndjson'), '{"ts":1}\n');
    const cleaned = coldWriter.cleanup(14, 100);
    ok(cleaned.removedFiles >= 1);
    await coldLogger.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RunMarkerStore classifies clean, abnormal crash, sleep reboot, and incomplete shutdown exits accurately', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-diag-markers-'));
  try {
    const t0 = Date.parse('2026-11-27T10:00:00.000Z');
    writeFileSync(
      join(dir, 'run-1001.json'),
      JSON.stringify({
        v: 1,
        pid: 1001,
        version: '0.1.0',
        startedAt: new Date(t0).toISOString(),
        startedAtMs: t0,
        heartbeatAt: new Date(t0 + 60_000).toISOString(),
        heartbeatAtMs: t0 + 60_000,
        state: 'exited',
        exitCode: 0,
      }),
    );
    writeFileSync(
      join(dir, 'run-1002.json'),
      JSON.stringify({
        v: 1,
        pid: 1002,
        version: '0.1.0',
        startedAt: new Date(t0).toISOString(),
        startedAtMs: t0,
        heartbeatAt: new Date(t0 + 120_000).toISOString(),
        heartbeatAtMs: t0 + 120_000,
        state: 'running',
      }),
    );
    writeFileSync(
      join(dir, 'run-1003.json'),
      JSON.stringify({
        v: 1,
        pid: 1003,
        version: '0.1.0',
        startedAt: new Date(t0).toISOString(),
        startedAtMs: t0,
        heartbeatAt: new Date(t0 + 180_000).toISOString(),
        heartbeatAtMs: t0 + 180_000,
        state: 'running',
        suspendedAtMs: t0 + 170_000,
      }),
    );
    writeFileSync(
      join(dir, 'run-1004.json'),
      JSON.stringify({
        v: 1,
        pid: 1004,
        version: '0.1.0',
        startedAt: new Date(t0).toISOString(),
        startedAtMs: t0,
        heartbeatAt: new Date(t0 + 240_000).toISOString(),
        heartbeatAtMs: t0 + 240_000,
        state: 'shutdown-begin',
        shutdownReason: 'before-quit',
      }),
    );
    writeFileSync(
      join(dir, 'run-1005.json'),
      JSON.stringify({
        v: 1,
        pid: 1005,
        version: '0.1.0',
        startedAt: new Date(t0).toISOString(),
        startedAtMs: t0,
        heartbeatAt: new Date(t0 + 300_000).toISOString(),
        heartbeatAtMs: t0 + 300_000,
        state: 'running',
      }),
    );

    const store = new RunMarkerStore({
      dir,
      pid: 9999,
      version: '0.1.0',
      now: () => t0 + 600_000,
      bootedAtMs: () => t0 + 200_000, // Reboot happened after 1003 slept at t0+180s
      checkAlive: (pid) => pid === 1005,
    });
    const reports = store.analyzePreviousRuns();
    const byPid = new Map(reports.map((r) => [r.pid, r.kind]));
    equal(byPid.get(1001), 'clean');
    equal(byPid.get(1002), 'abnormal-crash-or-hang');
    equal(byPid.get(1003), 'sleep-os-reboot');
    equal(byPid.get(1004), 'shutdown-incomplete');
    equal(byPid.get(1005), 'still-running');

    // Crash dump scanner prunes old dumps.
    const dumpsDir = join(dir, 'dumps');
    mkdirSync(dumpsDir, { recursive: true });
    writeFileSync(join(dumpsDir, 'recent.dmp'), Buffer.from('MINIDUMP_BYTES'));
    const dumps = scanAndPruneCrashDumps(dumpsDir, Date.now(), true);
    equal(dumps.length, 1);
    equal(dumps[0].name, 'recent.dmp');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CANARY PRIVACY LOCK: diagnostic ZIP bundle excludes conversation text, memories, secrets, disallowed scopes, localOnly logs, and .dmp by default', async () => {
  clearRegisteredSecretsForTest();
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-diag-canary-'));
  try {
    const canarySecret = 'OpaqueSecretCanary99887766';
    const canaryMessage = 'PRIVATE_USER_CONVERSATION_CANARY_XYZ';
    const canaryMemory = 'PRIVATE_BOT_MEMORY_CANARY_XYZ';
    const canaryWorkspace = '/Users/alice/SecretClientRepo';
    const canaryTranscript = 'VOICE_TRANSCRIPT_CANARY_XYZ';
    const canaryWire = 'LOCAL_ONLY_WIRE_CANARY_XYZ';

    registerSecretValue(canarySecret);

    const run: Run = {
      id: 'run-fail-123',
      request: {
        requestId: 'req-123',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
      },
      status: 'failed',
      lastSeq: 2,
      createdAt: Date.now() - 10_000,
      startedAt: Date.now() - 9_000,
      endedAt: Date.now() - 8_000,
      text: canaryMessage,
      error: 'MODEL_PROTOCOL_ERROR',
      errorDetail: { errRef: 'codex/PROTO_-32600', protocolMessage: `bad auth ${canarySecret}` },
    };

    const store = createMemoryStore({
      bots: [{ id: 'bot-1', name: 'SecretBot', workspacePath: canaryWorkspace }],
      messages: [{ id: 'm-1', botId: 'bot-1', text: canaryMessage }],
      memories: [{ id: 'mem-1', botId: 'bot-1', text: canaryMemory }],
      runs: [run],
      tool_receipts: [
        { id: 'rcpt-1', runId: run.id, toolName: 'create_flow', status: 'failed', error: 'INVALID_FIELD' },
      ],
    });

    const dumpsDir = join(dir, 'crashDumps');
    mkdirSync(dumpsDir, { recursive: true });
    writeFileSync(join(dumpsDir, 'crash-1.dmp'), Buffer.from('BINARY_DMP_PAYLOAD'));

    const writer = new BoundedLogWriter({ logDir: join(dir, 'logs') });
    const logger = new DiagnosticsLogger({ writer, level: 'trace' });
    logger.createLogger('models:codex').warn(`Codex error in ${canaryWorkspace} with ${canarySecret}`, undefined, {
      runId: run.id,
      errRef: 'codex/PROTO_-32600',
    });
    logger.createLogger('dictation:transcript').info(canaryTranscript);
    logger.createLogger('unknown-feature').info('SHOULD_BE_DROPPED_BY_ALLOWLIST');
    logger.emit({ level: 'debug', scope: 'models:codex', msg: canaryWire, localOnly: true });

    // Verify allowlist rejects disallowed & unknown scopes.
    equal(isScopeExportAllowed('models:codex'), true);
    equal(isScopeExportAllowed('dictation:transcript'), false);
    equal(isScopeExportAllowed('r:console'), false);
    equal(isScopeExportAllowed('unknown-feature'), false);

    // 1. Standard bundle (includeCrashDumps = false by default).
    const built = buildDiagnosticBundle(
      {
        store,
        logger,
        appVersion: '0.1.0',
        isPackaged: true,
        rosettaTranslated: false,
        crashDumps: scanAndPruneCrashDumps(dumpsDir, Date.now(), false),
      },
      { mode: 'run', runId: run.id, includeCrashDumps: false },
    );

    match(built.code, /^TH-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
    const zipBytes = packageBundleToZip(built);
    const unzipped = unzipSync(zipBytes);
    const paths = Object.keys(unzipped);
    ok(paths.includes('manifest.json'));
    ok(paths.includes('system-summary.json'));
    ok(paths.includes('runtime-topology.json'));
    ok(paths.includes('recent-runs.json'));
    ok(paths.includes('logs/app.ndjson'));
    ok(paths.includes('logs/runtime.ndjson'));
    ok(!paths.some((p) => p.endsWith('.dmp')), 'binary .dmp MUST NOT be included by default');

    for (const [entryPath, content] of Object.entries(unzipped)) {
      const text = strFromU8(content);
      ok(!text.includes(canarySecret), `${entryPath} leaked canary secret`);
      ok(!text.includes(canaryMessage), `${entryPath} leaked conversation text`);
      ok(!text.includes(canaryMemory), `${entryPath} leaked BOT memory`);
      ok(!text.includes(canaryWorkspace), `${entryPath} leaked raw workspace path`);
      ok(!text.includes(canaryTranscript), `${entryPath} leaked disallowed dictation transcript`);
      ok(!text.includes(canaryWire), `${entryPath} leaked localOnly protocol wire log`);
      ok(!text.includes('SHOULD_BE_DROPPED_BY_ALLOWLIST'), `${entryPath} leaked non-allowlisted scope`);
    }

    const runtimeText = strFromU8(unzipped['logs/runtime.ndjson']);
    ok(runtimeText.includes('<workspace:bot:bot-1>'), 'workspace path should be replaced by stable alias');
    ok(runtimeText.includes('codex/PROTO_-32600'), 'diagnostic error reference should be preserved');

    // 2. Opt-in crash dumps includes .dmp.
    const withDumps = buildDiagnosticBundle(
      {
        store,
        logger,
        appVersion: '0.1.0',
        isPackaged: true,
        rosettaTranslated: false,
        crashDumps: scanAndPruneCrashDumps(dumpsDir, Date.now(), false),
      },
      { mode: 'standard', includeCrashDumps: true },
    );
    const unzippedWithDumps = unzipSync(packageBundleToZip(withDumps));
    ok(Object.keys(unzippedWithDumps).includes('crashes/crash-1.dmp'));

    // 3. Anchor trimming preserves records nearest to crash anchor even if newer logs pile up.
    const anchor = 5_000;
    const records = Array.from({ length: 100 }, (_, i) => ({
      ts: i * 1_000,
      iso: new Date(i * 1_000).toISOString(),
      level: 'info' as const,
      stream: 'app' as const,
      proc: 'main' as const,
      scope: 'lifecycle',
      msg: `msg-${i}`,
    }));
    const trimmed = trimRecordsByAnchors(records, [anchor], 5, 1024 * 1024);
    equal(trimmed.kept.length, 5);
    ok(
      trimmed.kept.some((r) => r.ts === anchor),
      'anchor record must survive trimming',
    );
    ok(!trimmed.kept.some((r) => r.ts === 99_000), 'far newer noise should be trimmed before crash anchor');

    // 4. Prefilled GitHub Issue URL is valid HTTPS and contains diagnostic code without leaking secrets.
    const issueUrl = buildFeedbackIssueUrl(
      {
        store,
        logger,
        appVersion: '0.1.0',
        isPackaged: true,
        rosettaTranslated: false,
        crashDumps: [],
      },
      { category: 'model_or_tool', runId: run.id, errorRef: 'codex/PROTO_-32600', bundleCode: built.code },
    );
    ok(issueUrl.startsWith('https://github.com/FiftySea-Labs/tidehand/issues/new?'));
    ok(issueUrl.includes(built.code));
    ok(!issueUrl.includes(canarySecret));

    await logger.close();
  } finally {
    clearRegisteredSecretsForTest();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createDiagnosticsService handles config persistence, live tail, preview, export, clipboard summary, and log clearing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-diag-svc-'));
  try {
    let savedName = '';
    let savedBytes = 0;
    let copiedText = '';
    let openedUrl = '';

    const store = createMemoryStore();
    const svc = createDiagnosticsService({
      root: join(dir, 'workspace'),
      logDir: join(dir, 'logs'),
      crashDumpsDir: join(dir, 'dumps'),
      store,
      appVersion: '0.1.0',
      gitCommit: '1697e1a999',
      isPackaged: false,
      hooks: {
        saveZipFile: async (name, bytes) => {
          savedName = name;
          savedBytes = bytes.byteLength;
          return { saved: true, path: join(dir, name) };
        },
        openPath: async () => true,
        openExternalUrl: async (url) => {
          openedUrl = url;
          return true;
        },
        copyToClipboard: (text) => {
          copiedText = text;
          return true;
        },
      },
    });

    const initial = svc.getState();
    equal(initial.appVersion, '0.1.0');
    equal(initial.gitCommit, '1697e1a');
    equal(initial.config.retentionDays, 14);

    const updated = svc.handlers['diagnostics.updateConfig']({
      level: 'trace',
      retentionDays: 30,
      developerMode: true,
    }) as { config: { level: string; retentionDays: number; developerMode: boolean } };
    equal(updated.config.level, 'trace');
    equal(updated.config.retentionDays, 30);
    equal(updated.config.developerMode, true);

    const preview = svc.handlers['diagnostics.previewBundle']({ mode: 'standard' }) as {
      code: string;
      files: Array<{ path: string; previewText?: string }>;
    };
    match(preview.code, /^TH-/);
    ok(preview.files.length >= 6);
    const sysSummaryPreview = preview.files.find((f) => f.path === 'system-summary.json');
    ok(sysSummaryPreview?.previewText?.includes('"commit": "1697e1a"'));

    const exported = (await svc.handlers['diagnostics.exportBundle']({ mode: 'standard', code: preview.code })) as {
      saved: boolean;
      code: string;
    };
    equal(exported.saved, true);
    equal(exported.code, preview.code);
    ok(savedName.endsWith(`${preview.code}.zip`));
    ok(savedBytes > 200);

    const summary = svc.handlers['diagnostics.copySummary']({ bundleCode: preview.code }) as { copied: boolean };
    equal(summary.copied, true);
    ok(copiedText.includes(preview.code));
    ok(copiedText.includes('v0.1.0'));
    ok(copiedText.includes('1697e1a'));

    await svc.handlers['diagnostics.openFeedbackIssue']({ category: 'bug', bundleCode: preview.code });
    ok(openedUrl.includes('template=bug_report.yml'));
    ok(openedUrl.includes(preview.code));
    ok(openedUrl.includes('1697e1a'));

    await svc.handlers['diagnostics.openFeedbackIssue']({ category: 'suggestion', title: 'Add keyboard shortcut' });
    ok(openedUrl.includes('template=feature_request.yml'));

    await svc.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
