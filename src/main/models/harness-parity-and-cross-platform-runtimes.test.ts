import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data } from '../../shared/host';
import { executeAcpTurn } from './acp/driver';
import { createAntigravity } from './antigravity';
import { createClaude } from './claude';
import { createCodex } from './codex';
import { codexProfiles } from './codex-profile';
import { ChildProcesses } from './process';
import { resolveArchiveFormat, unpackRuntime } from './runtimes/archive';
import { resolveManagedRuntimeAssets, type RuntimeAsset } from './runtimes/assets';
import { isShebangScript } from './runtimes/probe';
import { TOOL_METADATA } from './runtimes/tool-metadata';
import type { Connection } from './types';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

test('Claude runs natively without system node, preserves real HOME, omits CLAUDE_CONFIG_DIR on local, uses HTTP MCP, and sends multimodal image blocks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-phase3-claude-'));
  const capturePath = join(dir, 'claude-capture.json');
  const imgPath = join(dir, 'sample.png');
  writeFileSync(imgPath, TINY_PNG);

  const fakeClaude = join(dir, 'fake-claude');
  writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const argv = process.argv.slice(2);
const mcpIdx = argv.indexOf('--mcp-config');
const mcpConfig = mcpIdx >= 0 ? JSON.parse(fs.readFileSync(argv[mcpIdx + 1], 'utf8')) : null;
const capture = {
  argv,
  home: process.env.HOME,
  claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? null,
  mcpConfig,
  userMessage: null,
};
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    capture.userMessage = msg.message;
    fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(capture));
    process.stdout.write(JSON.stringify({ type: 'stream_event', session_id: 'cs-1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'claude-native-ok' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'cs-1', result: 'claude-native-ok', usage: { input_tokens: 12, output_tokens: 4 } }) + '\\n');
  }
});
`,
  );
  chmodSync(fakeClaude, 0o755);

  const prevClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  try {
    const claude = createClaude(new ChildProcesses(), join(dir, 'profiles'), join(dir, 'local-claude'));
    const conn: Connection = {
      id: '33333333-3333-4333-8333-333333333333',
      version: 1,
      name: 'Local Claude',
      kind: 'claude',
      authMode: 'local',
      executable: fakeClaude,
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const out = await claude.run({
      connection: conn,
      credentials: {},
      modelId: 'claude-opus-5',
      effort: 'xhigh',
      sessionMode: 'new_ephemeral',
      messages: [
        {
          role: 'user',
          content: 'describe this image',
          parts: [{ type: 'image', attachmentId: 'att-1', path: imgPath, mimeType: 'image/png', name: 'sample.png' }],
        },
      ],
      tools: [{ name: 'read_file', description: 'Read a file', inputSchema: { type: 'object', properties: {} } }],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({ ok: true }),
      ask: async () => ({}),
    });

    assert.equal(out.text, 'claude-native-ok');
    const captured = JSON.parse(readFileSync(capturePath, 'utf8')) as {
      argv: string[];
      home: string;
      claudeConfigDir: string | null;
      mcpConfig: { mcpServers: { tidehand: { type: string; url: string; headers: Record<string, string> } } };
      userMessage: { content: Data[] };
    };
    assert.equal(captured.home, homedir());
    assert.equal(captured.claudeConfigDir, null);
    assert.ok(captured.argv.includes('--effort'));
    assert.ok(captured.argv.includes('xhigh'));
    assert.equal(captured.mcpConfig.mcpServers.tidehand.type, 'http');
    assert.ok(captured.mcpConfig.mcpServers.tidehand.url.startsWith('http://127.0.0.1:'));
    assert.ok(captured.mcpConfig.mcpServers.tidehand.headers.Authorization?.startsWith('Bearer '));
    assert.equal(
      captured.userMessage.content.some((b) => b.type === 'image'),
      true,
    );
  } finally {
    if (prevClaudeConfigDir !== undefined) process.env.CLAUDE_CONFIG_DIR = prevClaudeConfigDir;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex sends serviceTier (not serviceTierForTurn), summary=auto, excludeTurns=true on resume, and preserves custom config.toml', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-phase3-codex-'));
  const capturePath = join(dir, 'codex-capture.json');
  const fakeCodex = join(dir, 'fake-codex');

  // 1. Non-destructive config.toml merge
  const profiles = codexProfiles(join(dir, 'profiles'));
  const profileId = '44444444-4444-4444-8444-444444444444';
  const profileDir = join(dir, 'profiles', profileId);
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, 'config.toml'), 'model = "gpt-5.4"\n');
  await profiles.prepare({
    id: 'c-codex',
    version: 1,
    name: 'Codex',
    kind: 'codex',
    authMode: 'subscription',
    profileId,
    enabled: true,
    identityEpoch: 1,
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
  });
  const mergedToml = readFileSync(join(profileDir, 'config.toml'), 'utf8');
  assert.ok(mergedToml.includes('model = "gpt-5.4"'));
  assert.ok(mergedToml.includes('cli_auth_credentials_store = "file"'));

  // 2. Codex app-server protocol params check
  writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const calls = [];
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  calls.push({ method: req.method, params: req.params });
  fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(calls));
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { serverInfo: { name: 'codex', version: '0.174.0' } } }) + '\\n');
  } else if (req.method === 'account/read') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { account: { type: 'chatgpt', email: 'test@example.com' } } }) + '\\n');
  } else if (req.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { thread: { id: 'thread-new-1' }, activePermissionProfile: { id: 'tidehand-restricted' }, approvalPolicy: 'never', sandbox: { type: 'readOnly', access: { type: 'restricted' }, networkAccess: false } } }) + '\\n');
  } else if (req.method === 'thread/resume') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { thread: { id: req.params.threadId }, activePermissionProfile: { id: 'tidehand-restricted' }, approvalPolicy: 'never', sandbox: { type: 'readOnly', access: { type: 'restricted' }, networkAccess: false } } }) + '\\n');
  } else if (req.method === 'turn/start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { turn: { id: 'turn-1' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: req.params.threadId, turnId: 'turn-1', itemId: 'm1', delta: 'codex-ok' } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: req.params.threadId, turn: { id: 'turn-1', status: 'completed' } } }) + '\\n');
  }
});
`,
  );
  chmodSync(fakeCodex, 0o755);

  try {
    const fingerprint = createHash('sha256').update('test@example.com').digest('hex');
    const codex = createCodex(new ChildProcesses(), join(dir, 'profiles'));
    const codexConn: Connection = {
      id: 'c-codex',
      version: 1,
      name: 'Codex',
      kind: 'codex',
      authMode: 'subscription',
      profileId,
      executable: fakeCodex,
      accountFingerprint: fingerprint,
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const out1 = await codex.run({
      connection: codexConn,
      credentials: {},
      modelId: 'gpt-5.4',
      effort: 'medium',
      fastTier: 'fast',
      sessionMode: 'new_owned',
      messages: [{ role: 'user', content: 'turn 1' }],
      tools: [],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });
    assert.ok(out1.handle);
    const out = await codex.run({
      connection: codexConn,
      credentials: {},
      modelId: 'gpt-5.4',
      effort: 'medium',
      fastTier: 'fast',
      sessionMode: 'resume_owned',
      handle: out1.handle,
      messages: [{ role: 'user', content: 'ping' }],
      tools: [],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    });

    assert.equal(out.text, 'codex-ok');
    const calls = JSON.parse(readFileSync(capturePath, 'utf8')) as Array<{ method: string; params?: Data }>;
    const resumeCall = calls.find((c) => c.method === 'thread/resume');
    const turnCall = calls.find((c) => c.method === 'turn/start');
    assert.equal(resumeCall?.params?.excludeTurns, true);
    assert.equal(turnCall?.params?.serviceTier, 'fast');
    assert.equal('serviceTierForTurn' in (turnCall?.params ?? {}), false);
    assert.equal(turnCall?.params?.summary, 'auto');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ACP driver encodes multimodal image blocks when capabilities.imagePrompt is true and Antigravity surfaces mid-turn VALIDATION_REQUIRED validationUrl', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-phase3-acp-'));
  const capturePath = join(dir, 'acp-capture.json');
  const imgPath = join(dir, 'img.png');
  writeFileSync(imgPath, TINY_PNG);

  const fakeAcp = join(dir, 'fake-acp');
  writeFileSync(
    fakeAcp,
    `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } }) + '\\n');
  } else if (req.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { sessionId: 's-img-1' } }) + '\\n');
  } else if (req.method === 'session/set_config_option') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { configOptions: [] } }) + '\\n');
  } else if (req.method === 'session/set_model') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {} }) + '\\n');
  } else if (req.method === 'session/prompt') {
    fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(req.params.prompt));
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-img-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'acp-saw-image' } } } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } }) + '\\n');
  }
});
`,
  );
  chmodSync(fakeAcp, 0o755);

  const fakeAgyValidation = join(dir, 'fake-agy');
  writeFileSync(
    fakeAgyValidation,
    `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');
  } else if (req.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { sessionId: 's-agy-1' } }) + '\\n');
  } else if (req.method === 'session/set_config_option') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { configOptions: [] } }) + '\\n');
  } else if (req.method === 'session/set_model') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {} }) + '\\n');
  } else if (req.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'VALIDATION_REQUIRED: please verify at https://accounts.google.com/v3/signin/challenge?id=xyz' } }) + '\\n');
  }
});
`,
  );
  chmodSync(fakeAgyValidation, 0o755);

  try {
    const out = await executeAcpTurn(
      new ChildProcesses(),
      {
        connection: {
          id: 'conn-acp-img',
          version: 1,
          name: 'ACP',
          kind: 'acp-plugin',
          enabled: true,
          identityEpoch: 1,
          configStatus: 'passed',
          catalogStatus: 'passed',
          authStatus: 'passed',
        },
        credentials: {},
        modelId: 'demo',
        sessionMode: 'new_ephemeral',
        messages: [
          {
            role: 'user',
            content: 'check image',
            parts: [{ type: 'image', attachmentId: 'att-2', path: imgPath, mimeType: 'image/png', name: 'img.png' }],
          },
        ],
        tools: [],
        signal: new AbortController().signal,
        sent: () => {},
        accepted: () => {},
        delta: () => {},
        callTool: async () => ({}),
        ask: async () => ({}),
      },
      {
        profileId: 'test-acp',
        prepareSpawn: async () => ({ command: fakeAcp, args: [], cwd: dir, env: process.env }),
      },
    );
    assert.equal(out.text, 'acp-saw-image');
    const blocks = JSON.parse(readFileSync(capturePath, 'utf8')) as Data[];
    assert.equal(
      blocks.some((b) => b.type === 'image' && b.mimeType === 'image/png' && typeof b.data === 'string'),
      true,
    );

    const agy = createAntigravity(new ChildProcesses(), join(dir, 'agy-profiles'), join(dir, 'agy-local'));
    const agyProfileId = '55555555-5555-4555-8555-555555555555';
    await assert.rejects(
      () =>
        agy.run({
          connection: {
            id: 'conn-agy',
            version: 1,
            name: 'Antigravity',
            kind: 'antigravity',
            authMode: 'subscription',
            profileId: agyProfileId,
            executable: fakeAgyValidation,
            enabled: true,
            identityEpoch: 1,
            configStatus: 'passed',
            catalogStatus: 'passed',
            authStatus: 'passed',
          },
          credentials: {},
          modelId: 'gemini-3-pro-high',
          sessionMode: 'new_ephemeral',
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
          signal: new AbortController().signal,
          sent: () => {},
          accepted: () => {},
          delta: () => {},
          callTool: async () => ({}),
          ask: async () => ({}),
        }),
      (err: unknown) => {
        const e = err as { code?: string; details?: Data };
        assert.equal(e.code, 'MODEL_AUTH_REQUIRED');
        assert.equal(e.details?.reason, 'VALIDATION_REQUIRED');
        assert.equal(e.details?.validationUrl, 'https://accounts.google.com/v3/signin/challenge?id=xyz');
        return true;
      },
    );
    agy.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('4-platform managed runtimes, raw/zip archive unpacking, and macOS shebang script probe work cleanly', async () => {
  // 1. All 4 target platforms populated
  for (const [platform, arch] of [
    ['darwin', 'arm64'],
    ['darwin', 'x64'],
    ['win32', 'x64'],
    ['linux', 'x64'],
  ] as const) {
    const manifest = resolveManagedRuntimeAssets(platform, arch);
    assert.ok(manifest?.codex?.sha256, `codex missing for ${platform}-${arch}`);
    assert.ok(manifest?.claude?.sha256, `claude missing for ${platform}-${arch}`);
    assert.ok(manifest?.pi?.sha256, `pi missing for ${platform}-${arch}`);
  }
  assert.equal(resolveArchiveFormat(resolveManagedRuntimeAssets('win32', 'x64')!.pi!), 'zip');
  assert.equal(resolveArchiveFormat(resolveManagedRuntimeAssets('win32', 'x64')!.claude!), 'raw');
  assert.equal(
    TOOL_METADATA.pi.upstream.kind === 'github-latest' && TOOL_METADATA.pi.upstream.assetNames?.['win32-x64'],
    'pi-windows-x64.zip',
  );

  const dir = mkdtempSync(join(tmpdir(), 'th-phase3-rt-'));
  try {
    // 2. isShebangScript detects Node CLI scripts cleanly
    const scriptPath = join(dir, 'pi');
    writeFileSync(scriptPath, '#!/usr/bin/env node\nconsole.log("1.8.0");\n', { mode: 0o755 });
    assert.equal(await isShebangScript(scriptPath), true);
    const binPath = join(dir, 'bin');
    writeFileSync(binPath, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01]));
    assert.equal(await isShebangScript(binPath), false);

    // 3. Raw single-binary unpack
    const rawDest = join(dir, 'raw-out');
    const rawAsset: RuntimeAsset = {
      version: '2.1.337',
      url: 'https://downloads.claude.ai/claude-code-releases/2.1.337/linux-x64/claude',
      archiveFormat: 'raw',
      downloadBytes: 10,
      expandedLimit: 1024,
      sha256: 'a'.repeat(64),
      roots: ['claude'],
      entry: 'claude',
      executables: {},
    };
    await unpackRuntime(scriptPath, rawDest, rawAsset, new AbortController().signal);
    assert.ok(readFileSync(join(rawDest, 'claude'), 'utf8').includes('1.8.0'));

    // 4. Zip unpack on POSIX (using system zip/unzip if installed)
    const zipSrcDir = join(dir, 'zip-src');
    mkdirSync(join(zipSrcDir, 'pi'), { recursive: true });
    writeFileSync(join(zipSrcDir, 'pi', 'pi.exe'), 'fake-win-pi');
    const zipFile = join(dir, 'pi-windows-x64.zip');
    execFileSync('zip', ['-q', '-r', zipFile, 'pi'], { cwd: zipSrcDir });
    const zipDest = join(dir, 'zip-out');
    mkdirSync(zipDest, { recursive: true });
    const zipAsset: RuntimeAsset = {
      version: '1.8.0',
      url: 'https://github.com/earendil-works/pi/releases/download/v1.8.0/pi-windows-x64.zip',
      archiveFormat: 'zip',
      downloadBytes: 1024,
      expandedLimit: 1024 * 1024,
      sha256: 'b'.repeat(64),
      roots: ['pi'],
      entry: 'pi/pi.exe',
      executables: {},
    };
    await unpackRuntime(zipFile, zipDest, zipAsset, new AbortController().signal);
    assert.equal(readFileSync(join(zipDest, 'pi', 'pi.exe'), 'utf8'), 'fake-win-pi');

    // 5. Zip unpack rejects symlink entries fail-closed
    const symlinkSrc = join(dir, 'zip-symlink-src');
    mkdirSync(join(symlinkSrc, 'pi'), { recursive: true });
    symlinkSync('/etc/hosts', join(symlinkSrc, 'pi', 'escape'));
    const badZipFile = join(dir, 'pi-symlink.zip');
    execFileSync('zip', ['-q', '-r', '-y', badZipFile, 'pi'], { cwd: symlinkSrc });
    const badZipDest = join(dir, 'zip-symlink-out');
    mkdirSync(badZipDest, { recursive: true });
    await assert.rejects(
      () => unpackRuntime(badZipFile, badZipDest, zipAsset, new AbortController().signal),
      /MODEL_RUNTIME_VERIFICATION_FAILED/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CR remediation: native Claude preserves can_use_tool input, enforces CLI isolation flags, and never downloads on hasLocalAccount', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-cr-claude-'));
  const capturePath = join(dir, 'control-capture.json');
  const fakeClaude = join(dir, 'fake-claude-control');
  writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const argv = process.argv.slice(2);
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    process.stdout.write(JSON.stringify({
      type: 'control_request',
      request_id: 'req-1',
      request: { subtype: 'can_use_tool', tool_name: 'Read', input: { file_path: ${JSON.stringify(join(dir, 'a.txt'))}, limit: 20 } },
    }) + '\\n');
  } else if (msg.type === 'control_response') {
    fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ argv, response: msg }));
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'cs-cr', result: 'ok' }) + '\\n');
  }
});
`,
  );
  chmodSync(fakeClaude, 0o755);
  try {
    let downloadCalled = false;
    const claude = createClaude(
      new ChildProcesses(),
      join(dir, 'profiles'),
      join(dir, 'local-claude'),
      async () => {
        downloadCalled = true;
        return fakeClaude;
      },
      async () => undefined,
    );
    await claude.hasLocalAccount?.();
    assert.equal(downloadCalled, false, 'hasLocalAccount must never trigger managed binary download');

    const conn: Connection = {
      id: '55555555-5555-4555-8555-555555555555',
      version: 1,
      name: 'Claude CR',
      kind: 'claude',
      authMode: 'local',
      executable: fakeClaude,
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const out = await claude.run({
      connection: conn,
      credentials: {},
      modelId: 'claude-sonnet-5',
      sessionMode: 'new_ephemeral',
      executionProfile: {
        mode: 'native_owner',
        nonOwner: false,
        allowNativeFileTools: true,
        allowNativeShell: false,
        allowNativeWeb: false,
        workspacePath: dir,
        permissionPolicy: 'ask',
        planMode: false,
        denySensitivePaths: true,
        requireHostApprovalForExternalWrite: true,
        failClosedOnApproval: false,
      },
      messages: [{ role: 'user', content: 'read file' }],
      tools: [],
      signal: new AbortController().signal,
      sent: () => {},
      accepted: () => {},
      delta: () => {},
      callTool: async () => ({ ok: true }),
      ask: async () => ({ decision: 'allow' }),
    });
    assert.equal(out.text, 'ok');
    const captured = JSON.parse(readFileSync(capturePath, 'utf8')) as {
      argv: string[];
      response: { response: { response: { behavior: string; updatedInput: Record<string, unknown> } } };
    };
    assert.ok(captured.argv.includes('--setting-sources'));
    assert.ok(captured.argv.includes('--strict-mcp-config'));
    assert.ok(captured.argv.includes('--permission-mode'));
    assert.equal(captured.response.response.response.behavior, 'allow');
    assert.deepEqual(captured.response.response.response.updatedInput, { file_path: join(dir, 'a.txt'), limit: 20 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
