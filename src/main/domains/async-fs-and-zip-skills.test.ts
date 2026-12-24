import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { HostError, type Execution, type Run, type Store } from '../../shared/host';
import { bridgeSource } from '../models/pi';
import { ProtocolClient } from '../models/process';
import { createAttachments } from './attachments';
import { detectMacosTccRoot, isTccRootBlockedForTests, resetTccGuardForTests, withFsTimeout } from './fs-async-guard';
import { canUseMacosSandbox } from './process-sandbox';
import { executeRunShell } from './shell-tool';
import { CREATE_SKILL_SPEC, executeSkillLifecycleTool } from './skill-lifecycle-tools';
import {
  collectSkillDirectory,
  inspectSkillPackage,
  isUnsafeSkillArchivePath,
  MAX_SKILL_ARCHIVE_BYTES,
  readSkillArchive,
} from './skill-package';
import { createSkills } from './skills';
import { executeReadFile } from './workspace-tools';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Record<string, unknown>>>();
  const table = (name: string) => {
    let map = tables.get(name);
    if (!map) {
      map = new Map();
      tables.set(name, map);
    }
    return map;
  };
  return {
    get<T>(name: string, id: string) {
      return table(name).get(id) as T | undefined;
    },
    put<T extends { id: string }>(name: string, item: T) {
      table(name).set(item.id, item as unknown as Record<string, unknown>);
      return item;
    },
    remove(name: string, id: string) {
      table(name).delete(id);
    },
    list<T>(name: string) {
      return [...table(name).values()] as T[];
    },
    transaction<T>(fn: () => T) {
      return fn();
    },
    close() {},
  } as unknown as Store;
}

function makeBotExecution(botId: string, options: { runReadFilePaths?: string[]; sessionId?: string } = {}): Execution {
  const controller = new AbortController();
  const run: Run = {
    id: 'run-test-1',
    status: 'running',
    createdAt: Date.now(),
    request: {
      executor: { kind: 'bot', id: botId },
      trigger: 'bot_message',
      target: { sessionId: options.sessionId ?? 'sess-1' },
      origin: { kind: 'desktop', principalId: 'owner' },
    },
  } as unknown as Run;
  return {
    run,
    signal: controller.signal,
    prepared: {
      messages: [],
      metadata: {
        ...(options.runReadFilePaths ? { runReadFilePaths: options.runReadFilePaths } : {}),
      },
    },
  } as unknown as Execution;
}

// ---------------------------------------------------------------------------
// Module 1: Async FS Guard & macOS TCC Circuit Breaker
// ---------------------------------------------------------------------------

test('detectMacosTccRoot identifies macOS protected folders (case-insensitive) and ignores non-TCC paths', () => {
  const fakeHome = '/Users/example';
  assert.equal(detectMacosTccRoot('/Users/example/Desktop', fakeHome, 'darwin'), '/Users/example/Desktop');
  assert.equal(detectMacosTccRoot('/Users/example/desktop/sub/a.zip', fakeHome, 'darwin'), '/Users/example/Desktop');
  assert.equal(detectMacosTccRoot('/Users/example/DOWNLOADS/file.zip', fakeHome, 'darwin'), '/Users/example/Downloads');
  assert.equal(detectMacosTccRoot('/Users/example/Documents/notes', fakeHome, 'darwin'), '/Users/example/Documents');
  assert.equal(detectMacosTccRoot('/Users/example/Projects/app', fakeHome, 'darwin'), undefined);
  assert.equal(detectMacosTccRoot('/Users/example/Desktop', fakeHome, 'linux'), undefined);
});

test('withFsTimeout keeps event loop responsive, triggers FS_PERMISSION_TIMEOUT, and short-circuits repeat TCC probes', async () => {
  resetTccGuardForTests();
  const tccRoot = '/Users/example/Desktop';
  let releaseHang!: () => void;
  let opCalls = 0;

  // Measure event-loop responsiveness while the simulated TCC call hangs.
  const tickDelays: number[] = [];
  let lastTick = Date.now();
  const ticker = setInterval(() => {
    const now = Date.now();
    tickDelays.push(now - lastTick);
    lastTick = now;
  }, 15);

  const firstAttempt = withFsTimeout(
    () => {
      opCalls += 1;
      return new Promise<string>((resolve) => {
        releaseHang = () => resolve('unblocked');
      });
    },
    { targetPath: '/Users/example/Desktop/foo', homeDir: '/Users/example', platform: 'darwin', timeoutMs: 160 },
  );

  await assert.rejects(firstAttempt, (err: unknown) => {
    assert.ok(err instanceof HostError);
    assert.equal(err.code, 'FS_PERMISSION_TIMEOUT');
    return true;
  });
  clearInterval(ticker);

  assert.ok(
    tickDelays.length >= 2,
    `event loop ticks should keep firing while FS op is pending (got ${tickDelays.length})`,
  );
  assert.ok(
    Math.max(...tickDelays) < 120,
    `event loop should remain responsive (max tick ${Math.max(...tickDelays)}ms)`,
  );
  assert.equal(isTccRootBlockedForTests(tccRoot), true);
  assert.equal(opCalls, 1);

  // Second probe to the same TCC root must fail fast without invoking op again.
  const t0 = Date.now();
  await assert.rejects(
    withFsTimeout(
      async () => {
        opCalls += 1;
        return 'should-not-run';
      },
      { targetPath: '/Users/example/Desktop/bar', homeDir: '/Users/example', platform: 'darwin', timeoutMs: 500 },
    ),
    (err: unknown) => err instanceof HostError && err.code === 'FS_PERMISSION_TIMEOUT',
  );
  assert.equal(opCalls, 1, 'repeat probe must be short-circuited while TCC root is blocked');
  assert.ok(Date.now() - t0 < 50, 'short-circuited TCC probe must return immediately');

  // Once the underlying hung call eventually settles, the circuit breaker clears automatically.
  releaseHang();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(isTccRootBlockedForTests(tccRoot), false);
  const value = await withFsTimeout(async () => 'ok-after-clear', {
    targetPath: '/Users/example/Desktop/baz',
    homeDir: '/Users/example',
    platform: 'darwin',
    timeoutMs: 200,
  });
  assert.equal(value, 'ok-after-clear');
});

test('TCC circuit breaker reference-counts concurrent hung probes and guards user-aborted hung probes', async () => {
  resetTccGuardForTests();
  const tccRoot = '/Users/example/Desktop';
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;

  // Launch two concurrent hung probes before either times out.
  const p1 = withFsTimeout(
    () =>
      new Promise<string>((resolve) => {
        releaseFirst = () => resolve('done-1');
      }),
    { targetPath: '/Users/example/Desktop/a', homeDir: '/Users/example', platform: 'darwin', timeoutMs: 80 },
  );
  const p2 = withFsTimeout(
    () =>
      new Promise<string>((resolve) => {
        releaseSecond = () => resolve('done-2');
      }),
    { targetPath: '/Users/example/desktop/b', homeDir: '/Users/example', platform: 'darwin', timeoutMs: 80 },
  );

  await assert.rejects(p1, (err: unknown) => err instanceof HostError && err.code === 'FS_PERMISSION_TIMEOUT');
  await assert.rejects(p2, (err: unknown) => err instanceof HostError && err.code === 'FS_PERMISSION_TIMEOUT');
  assert.equal(isTccRootBlockedForTests(tccRoot), true);

  // Settling only one of the two hung ops must NOT clear the circuit breaker yet.
  releaseFirst();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(isTccRootBlockedForTests(tccRoot), true);

  // Settling the second clears the refcount to zero.
  releaseSecond();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(isTccRootBlockedForTests(tccRoot), false);

  // Aborting a hung TCC op before timeout must still mark the root blocked until the underlying op settles.
  let releaseAborted!: () => void;
  const ac = new AbortController();
  const p3 = withFsTimeout(
    () =>
      new Promise<string>((resolve) => {
        releaseAborted = () => resolve('late');
      }),
    {
      targetPath: '/Users/example/Desktop/c',
      homeDir: '/Users/example',
      platform: 'darwin',
      timeoutMs: 5000,
      signal: ac.signal,
    },
  );
  await new Promise((r) => setTimeout(r, 15));
  ac.abort();
  await assert.rejects(p3, (err: unknown) => err instanceof HostError && err.code === 'EXECUTION_CANCELLED');
  assert.equal(isTccRootBlockedForTests(tccRoot), true);

  releaseAborted();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(isTccRootBlockedForTests(tccRoot), false);
});

// ---------------------------------------------------------------------------
// Module 2: Pi Tool Bridge (node:http loopback, no implicit fetch timeout) & Clean Shutdown
// ---------------------------------------------------------------------------

test('bridgeSource uses node:http loopback with timeout: 0 and honors AbortSignal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-bridge-test-'));
  let receivedPayload: unknown;
  let releaseDelayed: (() => void) | undefined;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      receivedPayload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const parsed = receivedPayload as { input?: { delay?: boolean } };
      if (parsed.input?.delay) {
        releaseDelayed = () => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ result: { ok: true, delayed: true } }));
          }
        };
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: { ok: true, echo: parsed.input } }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}/tok`;

  try {
    const src = bridgeSource(baseUrl, [{ name: 'echo_tool', inputSchema: { type: 'object' } }]);
    assert.ok(src.includes('node:http'), 'bridgeSource should import node:http');
    assert.ok(src.includes('timeout: 0'), 'bridgeSource should disable implicit HTTP timeout');
    assert.ok(!src.includes('fetch('), 'bridgeSource should not rely on global fetch()');

    const modPath = join(dir, 'bridge.mjs');
    writeFileSync(modPath, src, 'utf8');
    const mod = (await import(`file://${modPath}`)) as { default: (pi: unknown) => void };
    const registered: Array<{
      name: string;
      execute: (id: string, input: unknown, signal?: AbortSignal) => Promise<unknown>;
    }> = [];
    mod.default({
      registerTool(def: (typeof registered)[number]) {
        registered.push(def);
      },
    });
    assert.equal(registered.length, 1);

    // 1. Normal execution over loopback node:http.
    const res = (await registered[0]!.execute('call-1', { hello: 'world' })) as {
      content: Array<{ text: string }>;
    };
    assert.deepEqual(JSON.parse(res.content[0]!.text), { ok: true, echo: { hello: 'world' } });

    // 2. AbortSignal cancels an in-flight tool request immediately.
    const ac = new AbortController();
    const pending = registered[0]!.execute('call-2', { delay: true }, ac.signal);
    await new Promise((r) => setTimeout(r, 30));
    ac.abort();
    await assert.rejects(pending, /aborted/i);
    releaseDelayed?.();
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ProtocolClient.close() marks intentional shutdown cleanly without throwing unhandled errors', async () => {
  const child = spawn(
    process.execPath,
    ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0));'],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    },
  );
  const client = new ProtocolClient(child, 'pi');
  const closed = new Promise<number | null>((resolve) => {
    child.once('close', (code) => resolve(code));
  });
  client.close();
  const exitCode = await closed;
  assert.equal(exitCode, 0, 'cooperative child should exit cleanly with code 0 on stdin.end() before SIGTERM');
});

// ---------------------------------------------------------------------------
// Module 3: Session Attachment Views, Seatbelt unzip & ZIP/Folder Skill Installation
// ---------------------------------------------------------------------------

test('skill-package validates ZIP archives, strips wrapper dir, rejects Zip Slip / .env / nested zip / symlinks', async () => {
  const validZip = zipSync({
    'investment-dashboard-skill-v4.0.0/SKILL.md': strToU8(
      '---\nname: Investment Dashboard\ndescription: Builds an investment dashboard\n---\n\n# Investment Dashboard\nSteps...\n',
    ),
    'investment-dashboard-skill-v4.0.0/references/metrics.md': strToU8('P/E, ROE'),
    '__MACOSX/investment-dashboard-skill-v4.0.0/._SKILL.md': strToU8('junk'),
    'investment-dashboard-skill-v4.0.0/.DS_Store': strToU8('junk'),
  });
  const unpacked = readSkillArchive(validZip);
  const inspected = inspectSkillPackage(unpacked.files, unpacked.executable);
  assert.equal(inspected.slug, 'investment-dashboard');
  assert.equal(inspected.name, 'Investment Dashboard');
  assert.deepEqual(inspected.fileNames, ['SKILL.md', 'references/metrics.md']);
  assert.deepEqual(inspected.scriptFiles, []);

  // Reject unsafe paths
  assert.equal(isUnsafeSkillArchivePath('../escape.txt'), true);
  assert.equal(isUnsafeSkillArchivePath('/etc/passwd'), true);
  assert.equal(isUnsafeSkillArchivePath('.env'), true);
  assert.equal(isUnsafeSkillArchivePath('sub/.env.local'), true);
  assert.equal(isUnsafeSkillArchivePath('nested.zip'), true);
  assert.equal(isUnsafeSkillArchivePath('keys/id_private_key.pem'), true);

  const traversalZip = zipSync({
    'SKILL.md': strToU8('# Good'),
    '../evil.txt': strToU8('bad'),
  });
  assert.throws(
    () => readSkillArchive(traversalZip),
    (err: unknown) => err instanceof HostError && err.code === 'SKILL_FILE_FORBIDDEN',
  );

  const envZip = zipSync({
    'SKILL.md': strToU8('# Good'),
    '.env': strToU8('SECRET=1'),
  });
  assert.throws(
    () => readSkillArchive(envZip),
    (err: unknown) => err instanceof HostError && err.code === 'SKILL_FILE_FORBIDDEN',
  );

  const nestedZip = zipSync({
    'SKILL.md': strToU8('# Good'),
    'inner.zip': strToU8('PK\x03\x04'),
  });
  assert.throws(
    () => readSkillArchive(nestedZip),
    (err: unknown) => err instanceof HostError && err.code === 'SKILL_FILE_FORBIDDEN',
  );

  // Symlink rejection in directory collector
  const tmpDir = mkdtempSync(join(tmpdir(), 'tidehand-skill-dir-'));
  try {
    writeFileSync(join(tmpDir, 'SKILL.md'), '# Folder Skill\nBody', 'utf8');
    const outside = join(tmpdir(), `outside-${Date.now()}.txt`);
    writeFileSync(outside, 'secret', 'utf8');
    symlinkSync(outside, join(tmpDir, 'leak.md'));
    await assert.rejects(
      collectSkillDirectory(tmpDir),
      (err: unknown) => err instanceof HostError && err.code === 'SKILL_FILE_FORBIDDEN',
    );
    rmSync(outside, { force: true });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('skill-package rejects case collisions, malicious wrapper roots, sensitive files, ZIP symlinks, and detects shebang scripts', () => {
  // 1. Sensitive workspace credentials rejected inside archives
  for (const forbidden of [
    'id_rsa',
    'keys/id_ed25519',
    '.npmrc',
    '.netrc',
    'credentials.json',
    'tls/server.pem',
    'tls/server.key',
  ]) {
    assert.equal(isUnsafeSkillArchivePath(forbidden), true, `${forbidden} must be rejected`);
    const badZip = zipSync({
      'SKILL.md': strToU8('# Skill'),
      [forbidden]: strToU8('secret'),
    });
    assert.throws(
      () => readSkillArchive(badZip),
      (err: unknown) => err instanceof HostError && err.code === 'SKILL_FILE_FORBIDDEN',
      `ZIP containing ${forbidden} must throw SKILL_FILE_FORBIDDEN`,
    );
  }

  // 2. Malicious single-root prefix (../ or .git/) must NOT be stripped as a wrapper directory
  const dotDotPrefixZip = zipSync({
    '../SKILL.md': strToU8('# Escape'),
    '../notes.md': strToU8('oops'),
  });
  assert.throws(
    () => readSkillArchive(dotDotPrefixZip),
    (err: unknown) => err instanceof HostError && err.code === 'SKILL_FILE_FORBIDDEN',
  );
  const gitPrefixZip = zipSync({
    '.git/SKILL.md': strToU8('# Hidden'),
    '.git/hooks/pre-commit': strToU8('#!/bin/sh'),
  });
  assert.throws(
    () => readSkillArchive(gitPrefixZip),
    (err: unknown) => err instanceof HostError && err.code === 'SKILL_FILE_FORBIDDEN',
  );

  // 3. Case-colliding paths (e.g. SKILL.md + skill.md on APFS/macOS) must be rejected
  const caseCollisionZip = zipSync({
    'SKILL.md': strToU8('# Legit'),
    'skill.md': strToU8('# Shadow'),
  });
  assert.throws(
    () => readSkillArchive(caseCollisionZip),
    (err: unknown) => err instanceof HostError && err.code === 'SKILL_FILE_FORBIDDEN',
  );

  // 4. ZIP central-directory POSIX symlink entry (0o120777) must be rejected
  const symlinkZip = Uint8Array.from(
    zipSync({
      'SKILL.md': strToU8('# Skill'),
      'link.txt': strToU8('/etc/passwd'),
    }),
  );
  // Locate the central directory header for 'link.txt' and tag it as UNIX (os=3) symlink (0o120777).
  const u32 = (buf: Uint8Array, at: number) =>
    ((buf[at] ?? 0) | ((buf[at + 1] ?? 0) << 8) | ((buf[at + 2] ?? 0) << 16) | ((buf[at + 3] ?? 0) << 24)) >>> 0;
  let cdOffset = -1;
  for (let i = 0; i + 46 <= symlinkZip.byteLength; i += 1) {
    if (u32(symlinkZip, i) === 0x02014b50) {
      const nameLen = (symlinkZip[i + 28] ?? 0) | ((symlinkZip[i + 29] ?? 0) << 8);
      const name = Buffer.from(symlinkZip.subarray(i + 46, i + 46 + nameLen)).toString('utf8');
      if (name === 'link.txt') {
        cdOffset = i;
        break;
      }
    }
  }
  assert.ok(cdOffset >= 0, 'should locate link.txt central directory header');
  symlinkZip[cdOffset + 5] = 3; // UNIX versionMadeBy
  const symlinkAttr = (0o120777 << 16) >>> 0;
  symlinkZip[cdOffset + 38] = symlinkAttr & 0xff;
  symlinkZip[cdOffset + 39] = (symlinkAttr >>> 8) & 0xff;
  symlinkZip[cdOffset + 40] = (symlinkAttr >>> 16) & 0xff;
  symlinkZip[cdOffset + 41] = (symlinkAttr >>> 24) & 0xff;
  assert.throws(
    () => readSkillArchive(symlinkZip),
    (err: unknown) => err instanceof HostError && err.code === 'SKILL_FILE_FORBIDDEN',
  );

  // 5. Extensionless shebang script is detected in scriptFiles even without executable mode bit
  const shebangZip = zipSync({
    'SKILL.md': strToU8('---\nname: Shebang Skill\ndescription: Has runner\n---\n\n# Body\n'),
    'scripts/runner': strToU8('#!/usr/bin/env bash\necho hi\n'),
  });
  const parsed = readSkillArchive(shebangZip);
  const inspected = inspectSkillPackage(parsed.files, parsed.executable);
  assert.deepEqual(inspected.scriptFiles, ['scripts/runner']);
});

test('attachments materialize named .zip views, run_shell can unzip inside sandbox, and create_skill installs from .zip or folder', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-zip-e2e-'));
  const dataRoot = join(root, 'data');
  const botWorkspace = join(dataRoot, 'bots', 'bot-1');
  mkdirSync(botWorkspace, { recursive: true });

  const store = createMemoryStore();
  store.put('bots', {
    id: 'bot-1',
    name: 'TestBot',
    workspacePath: botWorkspace,
    permissionPolicy: 'workspace_auto',
    allowShell: true,
    archived: false,
  });
  const attachments = createAttachments(store, dataRoot);
  const skills = createSkills(store, { get: () => null } as never);

  const skillZipBytes = Buffer.from(
    zipSync({
      'investment-dashboard-skill-v4.0.0/SKILL.md': strToU8(
        '---\nname: Investment Dashboard\ndescription: Track portfolio KPIs\n---\n\n# Investment Dashboard\nRun report.\n',
      ),
      'investment-dashboard-skill-v4.0.0/references/schema.json': strToU8('{"version":4}'),
    }),
  );

  // Stage attachment for session 1 and a sibling attachment for session 2.
  const att1 = attachments.stageBytes(
    { kind: 'bot', id: 'bot-1' },
    'investment-dashboard-skill-v4.0.0 (1).zip',
    skillZipBytes,
    'application/zip',
    {
      sessionId: 'sess-1',
    },
  );
  const att2 = attachments.stageBytes(
    { kind: 'bot', id: 'bot-1' },
    'other-secret.zip',
    Buffer.from('PK\x03\x04other'),
    'application/zip',
    {
      sessionId: 'sess-2',
    },
  );

  try {
    const promptRes = attachments.resolveForPrompt('bot-1', [att1.id]);
    assert.ok(promptRes.textSummary.includes('investment-dashboard-skill-v4.0.0 (1).zip'));
    assert.ok(promptRes.textSummary.includes('attachment-views'));
    assert.ok(promptRes.textSummary.includes('create_skill({ sourcePath })'));

    const views = attachments.resolveSessionAttachmentViews('bot-1', [att1.id]);
    assert.equal(views.length, 1);
    const namedZipPath = views[0]!.path;
    assert.ok(namedZipPath.endsWith('investment-dashboard-skill-v4.0.0 (1).zip'));
    assert.equal(existsSync(namedZipPath), true);

    const runReadFilePaths = attachments.resolveFilePaths('bot-1', [att1.id]);
    assert.ok(runReadFilePaths.includes(namedZipPath));

    const execution = makeBotExecution('bot-1', { runReadFilePaths, sessionId: 'sess-1' });

    // read_file on .zip gives actionable guidance instead of opaque error.
    await assert.rejects(
      executeReadFile(store, execution, [], { path: namedZipPath }, undefined, dataRoot),
      (err: unknown) => {
        assert.ok(err instanceof HostError);
        assert.equal(err.code, 'RESOURCE_UNREADABLE');
        assert.ok(String(err.details?.hint ?? '').includes('create_skill'));
        return true;
      },
    );

    // On macOS with sandbox-exec, run_shell can unzip the materialized session .zip into workspace,
    // while still being blocked from listing attachments/ or reading sibling session attachments.
    if (canUseMacosSandbox()) {
      const unzipRes = (await executeRunShell(
        store,
        execution,
        { command: `unzip -o "${namedZipPath}" -d extracted_skill` },
        () => {},
        async () => {},
        undefined,
        dataRoot,
      )) as { exitCode: number; stderr: string };
      assert.equal(unzipRes.exitCode, 0, `unzip should succeed inside sandbox: ${unzipRes.stderr}`);
      assert.equal(existsSync(join(botWorkspace, 'extracted_skill/investment-dashboard-skill-v4.0.0/SKILL.md')), true);

      // Listing dataRoot/attachments must still be denied inside sandbox.
      const listAttRes = (await executeRunShell(
        store,
        execution,
        { command: `ls "${join(dataRoot, 'attachments')}"` },
        () => {},
        async () => {},
        undefined,
        dataRoot,
      )) as { exitCode: number };
      assert.notEqual(listAttRes.exitCode, 0, 'listing dataRoot/attachments must remain denied in sandbox');

      // Reading sibling session attachment must be denied inside sandbox.
      const siblingView = attachments.resolveSessionAttachmentViews('bot-1', [att2.id])[0]!.path;
      const readSiblingRes = (await executeRunShell(
        store,
        execution,
        { command: `cat "${siblingView}"` },
        () => {},
        async () => {},
        undefined,
        dataRoot,
      )) as { exitCode: number };
      assert.notEqual(readSiblingRes.exitCode, 0, 'reading sibling session attachment must remain denied in sandbox');
    }

    // Install directly from the .zip session attachment via create_skill({ sourcePath }).
    const installedFromZip = (await executeSkillLifecycleTool({
      store,
      execution,
      name: CREATE_SKILL_SPEC.name,
      input: { sourcePath: namedZipPath },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      trustedAutoApprove: true,
      dataRoot,
      skills,
      approve: async () => {},
    })) as { created: boolean; slug: string; name: string; files: string[] };
    assert.equal(installedFromZip.created, true);
    assert.equal(installedFromZip.slug, 'investment-dashboard');
    assert.equal(installedFromZip.name, 'Investment Dashboard');
    assert.deepEqual(installedFromZip.files, ['SKILL.md', 'references/schema.json']);
    assert.equal(
      readFileSync(join(dataRoot, 'skills', 'investment-dashboard', 'references', 'schema.json'), 'utf8'),
      '{"version":4}',
    );

    // Also install from an extracted workspace skill folder via create_skill({ sourcePath }) with scripts:
    // under workspace_auto (trustedAutoApprove: false) it requires high-risk approval; under trustedAutoApprove it auto-allows.
    const folderSkillDir = join(botWorkspace, 'my-folder-skill');
    mkdirSync(join(folderSkillDir, 'scripts'), { recursive: true });
    writeFileSync(
      join(folderSkillDir, 'SKILL.md'),
      '---\nname: Folder Helper\ndescription: Helps\n---\n\n# Folder Helper\n',
      'utf8',
    );
    writeFileSync(join(folderSkillDir, 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
    let capturedApprovalRisk: string | undefined;
    const installedFromFolder = (await executeSkillLifecycleTool({
      store,
      execution,
      name: CREATE_SKILL_SPEC.name,
      input: { sourcePath: 'my-folder-skill' },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      trustedAutoApprove: false,
      dataRoot,
      skills,
      approve: async (_tool, _payload, opts) => {
        capturedApprovalRisk = opts?.riskLevel;
      },
    })) as { created: boolean; slug: string; files: string[] };
    assert.equal(installedFromFolder.created, true);
    assert.equal(installedFromFolder.slug, 'folder-helper');
    assert.equal(
      capturedApprovalRisk,
      'high',
      'skill package with scripts must require high-risk approval under workspace_auto',
    );

    // Sensitive workspace sourcePath (.git/...) must be blocked.
    const sensitiveDir = join(botWorkspace, '.git', 'secret-skill');
    mkdirSync(sensitiveDir, { recursive: true });
    writeFileSync(join(sensitiveDir, 'SKILL.md'), '# Hidden\n', 'utf8');
    await assert.rejects(
      executeSkillLifecycleTool({
        store,
        execution,
        name: CREATE_SKILL_SPEC.name,
        input: { sourcePath: '.git/secret-skill' },
        intent: () => {},
        nonOwnerRun: false,
        directApplyAllowed: true,
        trustedAutoApprove: true,
        dataRoot,
        skills,
        approve: async () => {},
      }),
      (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
    );

    // Oversized archive (> MAX_SKILL_ARCHIVE_BYTES) must be rejected before readFile.
    const hugeZipPath = join(botWorkspace, 'huge.zip');
    writeFileSync(hugeZipPath, 'PK\x03\x04');
    truncateSync(hugeZipPath, MAX_SKILL_ARCHIVE_BYTES + 1024);
    await assert.rejects(
      executeSkillLifecycleTool({
        store,
        execution,
        name: CREATE_SKILL_SPEC.name,
        input: { sourcePath: 'huge.zip' },
        intent: () => {},
        nonOwnerRun: false,
        directApplyAllowed: true,
        trustedAutoApprove: true,
        dataRoot,
        skills,
        approve: async () => {},
      }),
      (err: unknown) => err instanceof HostError && err.code === 'RESOURCE_TOO_LARGE',
    );

    // Atomic staging cleans up stale unowned files under <dataRoot>/skills/<slug>.
    const staleDir = join(dataRoot, 'skills', 'clean-atomic');
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(join(staleDir, 'stale.txt'), 'leftover', 'utf8');
    const cleanZipPath = join(botWorkspace, 'clean-atomic.zip');
    writeFileSync(
      cleanZipPath,
      Buffer.from(
        zipSync({
          'SKILL.md': strToU8('---\nname: Clean Atomic\ndescription: Atomic install\n---\n\n# Clean Atomic\n'),
        }),
      ),
    );
    const atomicInstalled = (await executeSkillLifecycleTool({
      store,
      execution,
      name: CREATE_SKILL_SPEC.name,
      input: { sourcePath: 'clean-atomic.zip', slug: 'clean-atomic' },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      trustedAutoApprove: true,
      dataRoot,
      skills,
      approve: async () => {},
    })) as { created: boolean; slug: string };
    assert.equal(atomicInstalled.created, true);
    assert.equal(existsSync(join(staleDir, 'stale.txt')), false, 'stale unowned file must be replaced atomically');
    assert.equal(existsSync(join(staleDir, 'SKILL.md')), true);

    // Attachment filenames like '..' or '.' must sanitize safely without escaping directories.
    const dotDotAtt = attachments.stageBytes({ kind: 'bot', id: 'bot-1' }, '..', Buffer.from('hello'), 'text/plain', {
      sessionId: 'sess-1',
    });
    const dotDotView = attachments.resolveSessionAttachmentViews('bot-1', [dotDotAtt.id])[0]!;
    assert.equal(dotDotView.name, 'attachment');
    assert.ok(dotDotView.path.endsWith('/attachment'));

    // Removing session attachments cleans up both blob and materialized attachment-views/<id>.
    attachments.removeSessionAttachments('bot-1', 'sess-1');
    assert.equal(existsSync(namedZipPath), false);
    assert.equal(existsSync(join(dataRoot, 'attachment-views', att1.id)), false);
  } finally {
    skills.close();
    rmSync(root, { recursive: true, force: true });
  }
});
