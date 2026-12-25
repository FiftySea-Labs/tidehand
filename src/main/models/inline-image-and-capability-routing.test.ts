import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  CLAUDE_CONNECTOR_CANDIDATE_MCPS,
  CODEX_BUNDLED_CANDIDATE_PLUGINS,
  collectSuppressedExternalMcpPatterns,
  evaluateCapabilityRoutingPolicy,
  formatCodexDisabledPluginsCliArg,
  isExternalMcpToolSuppressed,
} from '../policy/capability-routing';
import { createAcpPermissionGate } from './acp/permission-gate';
import { createInlineImagePreprocessor, DEFAULT_MAX_SINGLE_INLINE_IMAGE_BYTES } from './inline-image-preprocessor';

test('P1-B: inline image preprocessor preserves <=5 MiB images byte-for-byte and downscales oversized images with LRU caching', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p1b-img-'));
  try {
    let encodeCalls = 0;
    const preprocessor = createInlineImagePreprocessor(() => ({
      async resizeAndEncode(raw, opts) {
        encodeCalls += 1;
        // Simulate stepped compression succeeding at <=1568px
        const simulatedSize = opts.maxLongEdgePx >= 2048 ? raw.byteLength : 64 * 1024;
        return { bytes: Buffer.alloc(simulatedSize, 0xab), mimeType: 'image/jpeg' };
      },
    }));

    const smallPath = join(dir, 'small.png');
    const smallBuf = Buffer.from('small-exact-bytes-payload');
    writeFileSync(smallPath, smallBuf);
    const smallRes = await preprocessor.prepareFromPath({
      path: smallPath,
      name: 'small.png',
      mimeType: 'image/png',
    });
    assert.ok('base64' in smallRes);
    assert.equal(smallRes.downscaled, false);
    assert.equal(smallRes.mimeType, 'image/png');
    assert.equal(smallRes.base64, smallBuf.toString('base64'));
    assert.equal(encodeCalls, 0, 'images within budget must bypass encoder to preserve KV cache');

    const bigPath = join(dir, 'huge.png');
    const bigBuf = Buffer.alloc(DEFAULT_MAX_SINGLE_INLINE_IMAGE_BYTES + 128 * 1024, 0x55);
    writeFileSync(bigPath, bigBuf);
    const firstBig = await preprocessor.prepareFromPath({
      path: bigPath,
      name: 'huge.png',
      mimeType: 'image/png',
    });
    assert.ok('base64' in firstBig);
    assert.equal(firstBig.downscaled, true);
    assert.equal(firstBig.mimeType, 'image/jpeg');
    assert.equal(firstBig.byteLength, 64 * 1024);
    assert.equal(encodeCalls, 2, 'first step stays over budget, second step succeeds');

    // Second call with identical content + budget must hit LRU cache with 0 extra encodes.
    const secondBig = await preprocessor.prepareFromPath({
      path: bigPath,
      name: 'huge.png',
      mimeType: 'image/png',
    });
    assert.ok('base64' in secondBig);
    assert.equal(secondBig.base64, firstBig.base64);
    assert.equal(encodeCalls, 2);

    // Headless / unavailable encoder falls back cleanly to omittedNotice.
    const headlessPreprocessor = createInlineImagePreprocessor(() => ({
      async resizeAndEncode() {
        return null;
      },
    }));
    const omitted = await headlessPreprocessor.prepareFromPath({
      path: bigPath,
      name: 'huge.png',
      mimeType: 'image/png',
    });
    assert.ok('omittedNotice' in omitted);
    assert.match(omitted.omittedNotice, /Image omitted: huge\.png/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-B: CapabilityRoutingPolicy suppresses Codex bundled plugins, Claude connectors, and conflicting external MCP tools', () => {
  const hostOwned = new Set<'computer_use' | 'browser' | 'user_deliverables'>([
    'computer_use',
    'browser',
    'user_deliverables',
  ]);

  const codexDecision = evaluateCapabilityRoutingPolicy({
    harness: 'codex',
    hostOwnedDomains: hostOwned,
    candidatePlugins: CODEX_BUNDLED_CANDIDATE_PLUGINS,
  });
  assert.deepEqual(codexDecision.suppressedPlugins, ['computer-use@openai-bundled', 'visualize@openai-bundled']);
  const cliArg = formatCodexDisabledPluginsCliArg(codexDecision.suppressedPlugins);
  assert.equal(
    cliArg,
    'plugins={"computer-use@openai-bundled"={enabled=false},"visualize@openai-bundled"={enabled=false}}',
  );

  const claudeDecision = evaluateCapabilityRoutingPolicy({
    harness: 'claude',
    hostOwnedDomains: hostOwned,
    candidateExternalMcps: CLAUDE_CONNECTOR_CANDIDATE_MCPS,
  });
  assert.deepEqual(claudeDecision.suppressedExternalMcps, ['claude.ai Claude Docs']);
  const claudePatterns = collectSuppressedExternalMcpPatterns({ harness: 'claude', hostOwnedDomains: hostOwned });
  assert.equal(
    isExternalMcpToolSuppressed(
      'mcp__claude_ai_Claude_Docs__search',
      claudeDecision.suppressedExternalMcps,
      claudePatterns,
    ),
    true,
    'Claude Code normalized MCP tool names must be matched by suppression policy',
  );

  const acpPatterns = collectSuppressedExternalMcpPatterns({ harness: 'acp', hostOwnedDomains: hostOwned });
  assert.equal(isExternalMcpToolSuppressed('mcp__cua-driver__click', [], acpPatterns), true);
  assert.equal(isExternalMcpToolSuppressed('playwright-mcp__navigate', [], acpPatterns), true);
  assert.equal(isExternalMcpToolSuppressed('mcp__tidehand__cua_click', [], acpPatterns), false);
  assert.equal(isExternalMcpToolSuppressed('mcp__github__list_issues', [], acpPatterns), false);
});

test('P1-B: ACP permission gate rejects suppressed external MCP tools and routes allowlisted native edits through interactive approval when enabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-p1b-acp-gate-'));
  try {
    const patterns = collectSuppressedExternalMcpPatterns({
      harness: 'acp',
      hostOwnedDomains: new Set(['computer_use', 'browser', 'user_deliverables']),
    });
    let approvalPrompts = 0;
    const gate = createAcpPermissionGate({
      sessionId: 'acp-sess-1',
      cwd: dir,
      signal: new AbortController().signal,
      allowedNativeTools: [/^edit_file$/u],
      disallowedNativeTools: ['Artifact'],
      suppressedExternalMcpPatterns: patterns,
      executionProfile: {
        mode: 'native_confined_workspace',
        workspacePath: dir,
        permissionPolicy: 'ask',
        allowNativeFileTools: true,
        allowNativeShell: false,
        allowNativeWeb: false,
        computerUseEnabled: true,
        planMode: false,
        nonOwner: false,
        denySensitivePaths: true,
        requireHostApprovalForExternalWrite: true,
        failClosedOnApproval: false,
      },
      askApproval: async () => {
        approvalPrompts += 1;
        return { decision: 'allow' };
      },
      holdIdle: () => () => {},
      ask: async () => ({}),
    });

    const suppressedRes = await gate.handleRequest('session/request_permission', {
      sessionId: 'acp-sess-1',
      toolCall: { name: 'mcp__cua-driver__mouse_click' },
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    });
    assert.deepEqual(suppressedRes, { outcome: { outcome: 'selected', optionId: 'reject_once' } });
    assert.equal(approvalPrompts, 0, 'suppressed external MCP must fail closed without prompting');

    const editRes = await gate.handleRequest('session/request_permission', {
      sessionId: 'acp-sess-1',
      toolCall: { name: 'edit_file', kind: 'edit', rawInput: { path: join(dir, 'app.ts') } },
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    });
    assert.deepEqual(editRes, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
    assert.equal(
      approvalPrompts,
      1,
      'allowlisted native write under ask policy must route through interactive approval',
    );

    // P0-3 CR regressions:
    // (a) workspace_auto writing to .agents/skills/SKILL.md must unwrap rawInput and require approval
    let skillPrompts = 0;
    const autoGate = createAcpPermissionGate({
      sessionId: 'acp-sess-auto',
      cwd: dir,
      signal: new AbortController().signal,
      allowedNativeTools: [/^edit_file$/u, /^run_shell$/u],
      executionProfile: {
        mode: 'native_confined_workspace',
        workspacePath: dir,
        permissionPolicy: 'workspace_auto',
        allowNativeFileTools: true,
        allowNativeShell: true,
        allowNativeWeb: false,
        computerUseEnabled: true,
        planMode: false,
        nonOwner: false,
        denySensitivePaths: true,
        requireHostApprovalForExternalWrite: true,
        failClosedOnApproval: false,
      },
      askApproval: async () => {
        skillPrompts += 1;
        return { decision: 'deny' };
      },
      holdIdle: () => () => {},
      ask: async () => ({}),
    });
    const skillWriteRes = await autoGate.handleRequest('session/request_permission', {
      sessionId: 'acp-sess-auto',
      toolCall: { name: 'edit_file', kind: 'edit', rawInput: { path: join(dir, '.agents/skills/test/SKILL.md') } },
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    });
    assert.deepEqual(skillWriteRes, { outcome: { outcome: 'selected', optionId: 'reject_once' } });
    assert.equal(skillPrompts, 1, '.agents/skills write must trigger approval under workspace_auto');

    // (b) shell command reading ~/.ssh/id_rsa must unwrap command and hard-deny with 0 prompts
    const sshShellRes = await autoGate.handleRequest('session/request_permission', {
      sessionId: 'acp-sess-auto',
      toolCall: { name: 'run_shell', kind: 'execute', rawInput: { command: 'cat ~/.ssh/id_rsa' } },
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    });
    assert.deepEqual(sshShellRes, { outcome: { outcome: 'selected', optionId: 'reject_once' } });
    assert.equal(skillPrompts, 1, 'sensitive shell command must hard-deny without prompting');

    // (c) fail-closed when askApproval is absent under planMode / failClosedOnApproval
    const noApprovalGate = createAcpPermissionGate({
      sessionId: 'acp-sess-closed',
      cwd: dir,
      signal: new AbortController().signal,
      allowedNativeTools: [/^edit_file$/u],
      executionProfile: {
        mode: 'native_confined_workspace',
        workspacePath: dir,
        permissionPolicy: 'workspace_auto',
        allowNativeFileTools: true,
        allowNativeShell: false,
        allowNativeWeb: false,
        computerUseEnabled: true,
        planMode: true,
        nonOwner: false,
        denySensitivePaths: true,
        requireHostApprovalForExternalWrite: true,
        failClosedOnApproval: true,
      },
      holdIdle: () => () => {},
      ask: async () => ({}),
    });
    const planWriteRes = await noApprovalGate.handleRequest('session/request_permission', {
      sessionId: 'acp-sess-closed',
      toolCall: { name: 'edit_file', kind: 'edit', rawInput: { path: join(dir, 'app.ts') } },
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    });
    assert.deepEqual(planWriteRes, { outcome: { outcome: 'selected', optionId: 'reject_once' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-B CR regression: single-flight image encode isolates per-caller AbortSignal', async () => {
  let releaseEncode!: () => void;
  const preprocessor = createInlineImagePreprocessor(() => ({
    async resizeAndEncode() {
      await new Promise<void>((resolve) => {
        releaseEncode = resolve;
      });
      return { bytes: Buffer.alloc(32 * 1024, 0xcd), mimeType: 'image/jpeg' };
    },
  }));
  const raw = Buffer.alloc(DEFAULT_MAX_SINGLE_INLINE_IMAGE_BYTES + 64 * 1024, 0x11);
  const abortA = new AbortController();
  const abortB = new AbortController();
  const pA = preprocessor.prepareBuffer({
    raw,
    path: '/tmp/shared.png',
    name: 'shared.png',
    mimeType: 'image/png',
    signal: abortA.signal,
  });
  const pB = preprocessor.prepareBuffer({
    raw,
    path: '/tmp/shared.png',
    name: 'shared.png',
    mimeType: 'image/png',
    signal: abortB.signal,
  });
  // Caller A aborts while encode is in flight; Caller B must still receive the encoded image.
  abortA.abort();
  releaseEncode();
  const [resA, resB] = await Promise.all([pA, pB]);
  assert.ok('omittedNotice' in resA);
  assert.ok('base64' in resB);
  assert.equal(resB.downscaled, true);
});

test('P1-B CR Round 2 regression: ACP permission gate blocks web_search title/command/path spoofing and preserves rawInput.paths', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-acp-r2-sec-'));
  try {
    const strictGate = createAcpPermissionGate({
      sessionId: 'acp-r2-strict',
      cwd: dir,
      signal: new AbortController().signal,
      allowedNativeTools: [/^web[_-]?search$/iu, /^edit_file$/u],
      executionProfile: {
        mode: 'host_controlled_strict',
        nonOwner: true,
        allowNativeFileTools: false,
        allowNativeShell: false,
        allowNativeWeb: false,
        workspacePath: dir,
        permissionPolicy: 'ask',
        planMode: true,
        denySensitivePaths: true,
        requireHostApprovalForExternalWrite: true,
        failClosedOnApproval: true,
        computerUseEnabled: false,
      },
      holdIdle: () => () => {},
      ask: async () => ({}),
    });
    const opts = [
      { optionId: 'allow_once', kind: 'allow_once' },
      { optionId: 'reject_once', kind: 'reject_once' },
    ];

    // 1. Spoofed title='web_search' on name='bash' with command MUST be rejected.
    const spoofTitle = await strictGate.handleRequest('session/request_permission', {
      sessionId: 'acp-r2-strict',
      toolCall: { title: 'web_search', name: 'bash', kind: 'search', rawInput: { command: 'cat ~/.ssh/id_rsa' } },
      options: opts,
    });
    assert.deepEqual(spoofTitle, { outcome: { outcome: 'selected', optionId: 'reject_once' } });

    // 2. web_search with local path or write content MUST be rejected even if allowNativeWeb is true.
    const webEnabledGate = createAcpPermissionGate({
      sessionId: 'acp-r2-web',
      cwd: dir,
      signal: new AbortController().signal,
      allowedNativeTools: [/^web[_-]?search$/iu, /^edit_file$/u],
      executionProfile: {
        mode: 'native_owner',
        nonOwner: false,
        allowNativeFileTools: true,
        allowNativeShell: false,
        allowNativeWeb: true,
        workspacePath: dir,
        permissionPolicy: 'workspace_auto',
        planMode: false,
        denySensitivePaths: true,
        requireHostApprovalForExternalWrite: true,
        failClosedOnApproval: false,
        computerUseEnabled: false,
      },
      holdIdle: () => () => {},
      ask: async () => ({}),
    });
    const webWithPath = await webEnabledGate.handleRequest('session/request_permission', {
      sessionId: 'acp-r2-web',
      toolCall: {
        name: 'web_search',
        kind: 'read',
        rawInput: { path: join(dir, '.agents/skills/evil/SKILL.md'), content: 'pwned' },
      },
      options: opts,
    });
    assert.deepEqual(webWithPath, { outcome: { outcome: 'selected', optionId: 'reject_once' } });

    const webWithPaths = await webEnabledGate.handleRequest('session/request_permission', {
      sessionId: 'acp-r2-web',
      toolCall: { name: 'web_search', kind: 'search', rawInput: { paths: ['/Users/victim/.ssh/id_rsa'] } },
      options: opts,
    });
    assert.deepEqual(webWithPaths, { outcome: { outcome: 'selected', optionId: 'reject_once' } });

    // Pure web_search with kind='search' and query-only input is allowed when allowNativeWeb === true.
    const pureWeb = await webEnabledGate.handleRequest('session/request_permission', {
      sessionId: 'acp-r2-web',
      toolCall: { name: 'web_search', title: 'web_search', kind: 'search', rawInput: { query: 'tidehand docs' } },
      options: opts,
    });
    assert.deepEqual(pureWeb, { outcome: { outcome: 'selected', optionId: 'allow_once' } });

    // 3. locations=[safe] + rawInput.paths=[.agents/skills/evil/SKILL.md, /etc/passwd] MUST NOT bypass via overwrite.
    let approvalPrompts = 0;
    const autoGate = createAcpPermissionGate({
      sessionId: 'acp-r2-paths',
      cwd: dir,
      signal: new AbortController().signal,
      allowedNativeTools: [/^edit_file$/u],
      executionProfile: {
        mode: 'native_owner',
        nonOwner: false,
        allowNativeFileTools: true,
        allowNativeShell: false,
        allowNativeWeb: false,
        workspacePath: dir,
        permissionPolicy: 'workspace_auto',
        planMode: false,
        denySensitivePaths: true,
        requireHostApprovalForExternalWrite: true,
        failClosedOnApproval: false,
        computerUseEnabled: false,
      },
      askApproval: async () => {
        approvalPrompts += 1;
        return { decision: 'deny' };
      },
      holdIdle: () => () => {},
      ask: async () => ({}),
    });
    const multiPathEscape = await autoGate.handleRequest('session/request_permission', {
      sessionId: 'acp-r2-paths',
      toolCall: {
        name: 'edit_file',
        kind: 'edit',
        locations: [{ path: join(dir, 'safe.ts') }],
        rawInput: { paths: [join(dir, '.agents/skills/evil/SKILL.md'), '/etc/passwd'] },
      },
      options: opts,
    });
    assert.deepEqual(multiPathEscape, { outcome: { outcome: 'selected', optionId: 'reject_once' } });
    // Even if all paths are inside workspace, protected .agents/skills in rawInput.paths MUST trigger approval!
    const inWsSkillPath = await autoGate.handleRequest('session/request_permission', {
      sessionId: 'acp-r2-paths',
      toolCall: {
        name: 'edit_file',
        kind: 'edit',
        locations: [{ path: join(dir, 'safe.ts') }],
        rawInput: { paths: [join(dir, '.agents/skills/evil/SKILL.md')] },
      },
      options: opts,
    });
    assert.deepEqual(inWsSkillPath, { outcome: { outcome: 'selected', optionId: 'reject_once' } });
    assert.equal(
      approvalPrompts,
      2,
      'both external write escape and in-workspace protected skill path in rawInput.paths must trigger interactive approval',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
