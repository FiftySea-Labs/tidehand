import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import appConfig from '../app.config';
import { parseInlineSpans, parseRichBlocks } from './features/bots/botChatStore';
import { formatMathExpression, tableToCsv, tokenizeCodeLine } from './features/bots/codeHighlight';
import { buildRedactedMobileDiagnostics } from './features/diagnostics/connectionDiagnostics';
import { buildWorkspaceFileTree, flattenVisibleWorkspaceTree } from './features/files/workspaceTree';
import { classifyArtifactPreviewKind, uint8ArrayToBase64 } from './features/media/binaryUtils';
import { createEncryptedKeyValueStorage } from './transport/encryptedStorage';

const __dirname = dirname(fileURLToPath(import.meta.url));
const mobileRoot = join(__dirname, '..');
const repoRoot = join(mobileRoot, '..', '..');

test('P1-1 & P1-2: SDK 53 voice/WebView/sharing dependencies and plugin config are wired', () => {
  const pkg = JSON.parse(readFileSync(join(mobileRoot, 'package.json'), 'utf8'));
  assert.ok(typeof pkg.dependencies['expo-speech-recognition'] === 'string');
  assert.ok(typeof pkg.dependencies['react-native-webview'] === 'string');
  assert.ok(typeof pkg.dependencies['expo-sharing'] === 'string');
  assert.ok(
    appConfig.expo.plugins.some(
      (p) => p === 'expo-speech-recognition' || (Array.isArray(p) && p[0] === 'expo-speech-recognition'),
    ),
  );
});

test('P1-2: chunked uint8ArrayToBase64 matches Buffer encoding on >256KiB payloads and classifies artifacts', () => {
  const big = new Uint8Array(300_005);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) & 0xff;
  assert.equal(uint8ArrayToBase64(big), Buffer.from(big).toString('base64'));
  assert.equal(uint8ArrayToBase64(new Uint8Array(0)), '');

  assert.equal(classifyArtifactPreviewKind('chart.png', 'image/png'), 'image');
  assert.equal(classifyArtifactPreviewKind('report.pdf', 'application/pdf'), 'pdf');
  assert.equal(classifyArtifactPreviewKind('dashboard.html', 'text/html'), 'html');
  assert.equal(classifyArtifactPreviewKind('notes.md', 'text/markdown'), 'text');
  assert.equal(classifyArtifactPreviewKind('archive.zip', 'application/zip'), 'binary');
});

test('P1-3: syntax highlighter, math beautifier, table CSV exporter, extended Markdown, and workspace tree work accurately', () => {
  const tokens = tokenizeCodeLine('const count = 42; // items', 'ts');
  assert.equal(tokens[0]?.kind, 'keyword');
  assert.equal(tokens[0]?.text, 'const');
  assert.ok(tokens.some((t) => t.kind === 'number' && t.text === '42'));
  assert.ok(tokens.some((t) => t.kind === 'comment' && t.text.includes('items')));

  assert.equal(formatMathExpression('\\sum_{i} \\alpha^2 = \\frac{1}{2}'), '∑_{i} α² = (1)/(2)');
  assert.equal(
    tableToCsv(['Name', 'Note'], [['Alpha', 'Hello, "world"']]),
    'Name,Note\nAlpha,"Hello, ""world"""',
  );

  const spans = parseInlineSpans('Use ~~old~~ and $x^2$ now');
  assert.ok(spans.some((s) => s.kind === 'strike' && s.text === 'old'));
  assert.ok(spans.some((s) => s.kind === 'math' && s.text === 'x^2'));

  const blocks = parseRichBlocks('Intro\n\n---\n\n$$\n\\alpha + \\beta\n$$');
  assert.ok(blocks.some((b) => b.kind === 'hr'));
  assert.ok(blocks.some((b) => b.kind === 'math' && b.expression === '\\alpha + \\beta'));

  const tree = buildWorkspaceFileTree([
    { path: 'src/b.ts', displayPath: 'src/b.ts', name: 'b.ts', kind: 'file', size: 10 },
    { path: 'README.md', displayPath: 'README.md', name: 'README.md', kind: 'file', size: 20 },
    { path: 'src/nested/a.ts', displayPath: 'src/nested/a.ts', name: 'a.ts', kind: 'file', size: 30 },
  ]);
  assert.equal(tree[0]?.kind, 'dir');
  assert.equal(tree[0]?.name, 'src');
  assert.equal(tree[1]?.kind, 'file');
  assert.equal(tree[1]?.name, 'README.md');

  const collapsed = flattenVisibleWorkspaceTree(tree, new Set(), false);
  assert.equal(collapsed.length, 2);
  const expanded = flattenVisibleWorkspaceTree(tree, new Set(['src', 'src/nested']), false);
  assert.equal(expanded.length, 5);
});

test('P1-4: createEncryptedKeyValueStorage encrypts at rest with AES-256-GCM and migrates legacy plaintext', async () => {
  const rawDisk = new Map<string, string>();
  const secretBox = new Map<string, string>();
  const storage = createEncryptedKeyValueStorage({
    inner: {
      getItem: (k) => rawDisk.get(k) ?? null,
      setItem: (k, v) => {
        rawDisk.set(k, v);
      },
      removeItem: (k) => {
        rawDisk.delete(k);
      },
    },
    secrets: {
      getItemAsync: async (k) => secretBox.get(k) ?? null,
      setItemAsync: async (k, v) => {
        secretBox.set(k, v);
      },
      deleteItemAsync: async (k) => {
        secretBox.delete(k);
      },
    },
  });

  // Legacy plaintext remains readable until overwritten.
  rawDisk.set('legacy-key', JSON.stringify({ hello: 'world' }));
  assert.equal(await storage.getItem('legacy-key'), JSON.stringify({ hello: 'world' }));

  // New write stores ciphertext only (zero plaintext on disk).
  const sensitive = JSON.stringify({ messages: [{ text: 'Top secret project codename Orion' }] });
  await storage.setItem('host-1', sensitive);
  const onDisk = rawDisk.get('host-1') ?? '';
  assert.equal(onDisk.includes('Orion'), false);
  assert.ok(onDisk.includes('"enc":"aes-256-gcm"'));
  assert.equal(await storage.getItem('host-1'), sensitive);

  // Tampered ciphertext returns null instead of crashing or leaking garbage.
  rawDisk.set('host-1', onDisk.replace('"ct":"', '"ct":"AAAA'));
  assert.equal(await storage.getItem('host-1'), null);
});

test('P1-4 & P1-5: diagnostics report is strictly redacted and self-hosted relay Caddy/Docker bundle assets exist', () => {
  const report = buildRedactedMobileDiagnostics({
    appVersion: '0.1.0',
    runtimeVersion: 'fp-test',
    otaUpdateId: null,
    platform: 'ios',
    language: 'en',
    relayEnv: 'production',
    connectionState: { kind: 'online', route: 'relay', connectedAt: 1_700_000_000_000 },
    activeHost: {
      hostId: 'host-1',
      hostName: 'Studio Mac',
      hostPubKey: 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
      deviceId: 'dev-1',
      relayUrl: 'https://relay.tidehand.app/v1/ws?token=SHOULD_NOT_APPEAR',
      lanHint: '192.168.1.10:51234',
    },
    hostCount: 1,
    effectiveAcl: null,
    pushStatus: { registered: true },
    events: [{ at: 1_700_000_000_000, hostId: 'host-1', route: 'relay', event: 'connected:full' }],
  });

  assert.equal(report.includes('SHOULD_NOT_APPEAR'), false);
  assert.equal(report.includes('192.168.1.10'), false);
  assert.ok(report.includes('https://relay.tidehand.app'));
  assert.ok(report.includes('AbCdEfGhIjKl…'));

  assert.equal(existsSync(join(repoRoot, 'packages', 'remote-relay', 'Caddyfile')), true);
  const dockerfile = readFileSync(join(repoRoot, 'packages', 'remote-relay', 'Dockerfile'), 'utf8');
  assert.ok(dockerfile.includes('ENTRYPOINT ["node", "/app/dist/relay.mjs"]'));
  assert.equal(dockerfile.includes('--import", "tsx"'), false);
});
