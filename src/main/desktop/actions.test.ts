import assert from 'node:assert/strict';
import test from 'node:test';
import { createActions, DEFAULT_MAX_STRING_CHARS, resolveActionMaxStringChars } from './actions';

test('createActions allows >800KB payloads for large-payload actions while preserving 800K cap on ordinary RPCs', async () => {
  const warnings: Array<{ msg: string; data?: Record<string, unknown> }> = [];
  const invoke = createActions(
    {
      'artifactSandbox.registerView': (input) => ({
        bytes: Buffer.byteLength(String(input.html ?? ''), 'utf8'),
      }),
      'artifactSandbox.registerProjectFile': (input) => ({
        bytes: Buffer.byteLength(String(input.draftHtml ?? ''), 'utf8'),
      }),
      'shareImage.renderPng': (input) => ({
        bytes: Buffer.byteLength(String(input.html ?? ''), 'utf8'),
      }),
      'files.saveText': (input) => ({
        bytes: Buffer.byteLength(String(input.content ?? ''), 'utf8'),
      }),
      'projects.files.write': (input) => ({
        bytes: Buffer.byteLength(String(input.content ?? ''), 'utf8'),
      }),
      'projects.files.saveAsset': (input) => ({
        chars: String(input.base64 ?? '').length,
      }),
      'bots.list': () => [],
    },
    {
      logger: {
        warn(msg, data) {
          warnings.push({ msg, data: data as Record<string, unknown> | undefined });
        },
        error() {},
        trace() {},
      },
    },
  );

  // 3.5 MiB HTML (regression for multi-image HTML previously rejected at 800K chars).
  const html35 = `<div>${'a'.repeat(3_500_000)}</div>`;
  const sandboxRes = await invoke('artifactSandbox.registerView', {
    html: html35,
    themeCss: ':root{--th-bg:#fff;}',
  });
  assert.equal(sandboxRes.ok, true);
  assert.equal((sandboxRes.ok ? (sandboxRes.value as { bytes: number }).bytes : 0) > 3_500_000, true);

  // 2 MiB project draftHtml & write.
  const draft2m = 'x'.repeat(2 * 1024 * 1024);
  assert.equal((await invoke('artifactSandbox.registerProjectFile', { draftHtml: draft2m })).ok, true);
  assert.equal((await invoke('projects.files.write', { content: draft2m })).ok, true);

  // 12 MiB share image HTML, 15 MB saveText, 12M base64 saveAsset.
  assert.equal((await invoke('shareImage.renderPng', { html: 'x'.repeat(12 * 1024 * 1024) })).ok, true);
  assert.equal((await invoke('files.saveText', { content: 'x'.repeat(15_000_000) })).ok, true);
  assert.equal((await invoke('projects.files.saveAsset', { base64: 'A'.repeat(12_000_000) })).ok, true);

  // Ordinary control-plane action still rejects > 800,000 chars with diagnostic size metadata.
  assert.equal(resolveActionMaxStringChars('bots.list'), DEFAULT_MAX_STRING_CHARS);
  const blocked = await invoke('bots.list', { padding: 'z'.repeat(DEFAULT_MAX_STRING_CHARS + 100) });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.error.code, 'INVALID_INPUT');
  }
  const invalidLog = warnings.find((w) => w.msg === 'Invalid action input');
  assert.ok(invalidLog);
  assert.equal(invalidLog.data?.action, 'bots.list');
  assert.equal(invalidLog.data?.maxSize, DEFAULT_MAX_STRING_CHARS);
  assert.ok(typeof invalidLog.data?.actualSize === 'number' && invalidLog.data.actualSize > DEFAULT_MAX_STRING_CHARS);
});
