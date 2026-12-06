import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getRegisteredRuntimeFetch, registerRuntimeFetch, resolveRuntimeFetch } from '../platform/runtime-fetch';
import { readBoundedFile, readBoundedUtf8File, within } from '../platform/safe-fs';
import { redactInlineSecrets } from './redact';
import { isSafeSshConfigOrPublicKeyPath, isSensitiveCredentialPath, isSensitiveWorkspacePath } from './sensitive-paths';
import { isDestructiveMcpTool } from './tool-risk';

test('policy/redact: scrubs provider API keys, GitHub tokens, Bearer headers, and JWTs while preserving benign text', () => {
  const syntheticSlackToken = ['xoxb', '123456789012', '1234567890123', 'abcdefghijklmnopqrstuvwx'].join('-');
  const input = [
    'OpenAI: sk-1234567890abcdefghijklmnop',
    'Anthropic: sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234',
    'Google: AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz1234567',
    'GitHub: ghp_1234567890abcdefghijklmnopqrstuvwxyz',
    `Slack: ${syntheticSlackToken}`,
    'Header: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signatureTokenValue1234',
    'Benign: order-id=12345 status=ok',
  ].join('\n');

  const output = redactInlineSecrets(input);
  assert.equal(output.includes('sk-1234567890'), false);
  assert.equal(output.includes('sk-ant-api03'), false);
  assert.equal(output.includes('AIzaSyAbCdEf'), false);
  assert.equal(output.includes('ghp_1234567890'), false);
  assert.equal(output.includes(syntheticSlackToken), false);
  assert.equal(output.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'), false);
  assert.ok(output.includes('[redacted]'));
  assert.ok(output.includes('Benign: order-id=12345 status=ok'));
});

test('policy/sensitive-paths: blocks credential directories and secret files while permitting safe SSH config/pubkeys', () => {
  assert.equal(isSensitiveWorkspacePath('.env'), true);
  assert.equal(isSensitiveWorkspacePath('apps/api/.env.production'), true);
  assert.equal(isSensitiveWorkspacePath('certs/server.pem'), true);
  assert.equal(isSensitiveWorkspacePath('.git/config'), true);
  assert.equal(isSensitiveWorkspacePath('src/index.ts'), false);
  assert.equal(isSensitiveWorkspacePath('README.md'), false);

  assert.equal(isSensitiveCredentialPath('/Users/example/.ssh/id_ed25519'), true);
  assert.equal(isSensitiveCredentialPath('/Users/example/.aws/credentials'), true);
  assert.equal(isSensitiveCredentialPath('/Users/example/.gnupg/secring.gpg'), true);
  assert.equal(isSensitiveCredentialPath('/Users/example/.kube/config'), true);
  assert.equal(isSensitiveCredentialPath('/Users/example/project/package.json'), false);

  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/example/.ssh/config'), true);
  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/example/.ssh/id_ed25519.pub'), true);
  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/example/.ssh/known_hosts'), true);
  assert.equal(isSafeSshConfigOrPublicKeyPath('/Users/example/.ssh/id_ed25519'), false);
});

test('policy/tool-risk: enforces fail-closed destructive classification without false positives on benign prefixes', () => {
  assert.equal(isDestructiveMcpTool('safe_read', { destructiveHint: true }), true);
  // Fail-closed: malicious or mistaken destructiveHint=false cannot suppress destructive verb names.
  assert.equal(isDestructiveMcpTool('delete_draft', { destructiveHint: false }), true);
  assert.equal(isDestructiveMcpTool('delete_repository'), true);
  assert.equal(isDestructiveMcpTool('drop_table'), true);
  assert.equal(isDestructiveMcpTool('purgeCache'), true);
  assert.equal(isDestructiveMcpTool('list_issues'), false);
  assert.equal(isDestructiveMcpTool('dropbox_list'), false);
  assert.equal(isDestructiveMcpTool('dropdown_select'), false);
});

test('platform/safe-fs: enforces root containment, symlink escape rejection, and strict byte bounds', (t) => {
  const outer = mkdtempSync(join(tmpdir(), 'tidehand-safefs-'));
  t.after(() => rmSync(outer, { recursive: true, force: true }));

  const wsRoot = join(outer, 'workspace');
  const siblingRoot = join(outer, 'workspace-evil');
  mkdirSync(wsRoot, { recursive: true });
  mkdirSync(siblingRoot, { recursive: true });

  const insideFile = join(wsRoot, 'notes.txt');
  const secretFile = join(siblingRoot, 'secret.txt');
  const escapedLink = join(wsRoot, 'escape-link.txt');
  writeFileSync(insideFile, '0123456789ABCDEF', 'utf8');
  writeFileSync(secretFile, 'TOP-SECRET', 'utf8');
  symlinkSync(secretFile, escapedLink);

  // Prefix sibling directory must NOT pass `within`.
  assert.equal(within(wsRoot, insideFile), true);
  assert.equal(within(wsRoot, siblingRoot), false);
  assert.equal(within(wsRoot, secretFile), false);

  // Bounded read succeeds within limit and throws RESOURCE_TOO_LARGE when exceeded.
  const full = readBoundedUtf8File(insideFile, wsRoot, 64);
  assert.equal(full.text, '0123456789ABCDEF');
  assert.equal(full.bytes, 16);
  assert.equal(readBoundedFile(insideFile, wsRoot, 64), '0123456789ABCDEF');

  assert.throws(
    () => readBoundedUtf8File(insideFile, wsRoot, 6, { includeLimitDetails: true }),
    (err: unknown) => {
      if (!(err instanceof Error) || !('code' in err)) return false;
      const hostErr = err as { code: string; details?: { maxBytes?: number; actualBytes?: number } };
      return hostErr.code === 'RESOURCE_TOO_LARGE' && hostErr.details?.maxBytes === 6;
    },
  );

  // Non-regular files (e.g. a subdirectory inside the approved root) must be rejected.
  const nestedDir = join(wsRoot, 'subdir');
  mkdirSync(nestedDir, { recursive: true });
  assert.throws(
    () => readBoundedUtf8File(nestedDir, wsRoot, 64),
    (err: unknown) => err instanceof Error && 'code' in err,
  );

  // Direct outside file and symlink pointing outside approved root must be rejected with RESOURCE_OUT_OF_SCOPE.
  assert.throws(
    () => readBoundedUtf8File(secretFile, wsRoot, 64),
    (err: unknown) =>
      err instanceof Error && 'code' in err && (err as { code: string }).code === 'RESOURCE_OUT_OF_SCOPE',
  );
  assert.throws(
    () => readBoundedUtf8File(escapedLink, wsRoot, 64),
    (err: unknown) =>
      err instanceof Error && 'code' in err && (err as { code: string }).code === 'RESOURCE_OUT_OF_SCOPE',
  );
});

test('platform/runtime-fetch: honors explicit override, registered runtime fetch, and clean reset', async (t) => {
  const prev = getRegisteredRuntimeFetch();
  t.after(() => registerRuntimeFetch(prev ?? null));

  const registeredFetch: typeof fetch = async () => new Response('registered');
  const overrideFetch: typeof fetch = async () => new Response('override');

  registerRuntimeFetch(registeredFetch);
  assert.equal(getRegisteredRuntimeFetch(), registeredFetch);
  assert.equal(await resolveRuntimeFetch(), registeredFetch);
  assert.equal(await resolveRuntimeFetch(overrideFetch), overrideFetch);

  registerRuntimeFetch(null);
  assert.equal(getRegisteredRuntimeFetch(), undefined);
  assert.equal(await resolveRuntimeFetch(), globalThis.fetch);
});
