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
  formatCodexDisabledPluginsToml,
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
  const toml = formatCodexDisabledPluginsToml(codexDecision.suppressedPlugins);
  assert.match(toml, /\[plugins\."computer-use@openai-bundled"\]/);
  assert.match(toml, /enabled = false/);

  const claudeDecision = evaluateCapabilityRoutingPolicy({
    harness: 'claude',
    hostOwnedDomains: hostOwned,
    candidateExternalMcps: CLAUDE_CONNECTOR_CANDIDATE_MCPS,
  });
  assert.deepEqual(claudeDecision.suppressedExternalMcps, ['claude.ai Claude Docs']);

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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
