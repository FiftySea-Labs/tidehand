import assert from 'node:assert/strict';
import test from 'node:test';
import { formatLocalFileLineSuffix, isDangerousExecutableFileName, parseLocalFileTarget } from './local-file-target';

test('parseLocalFileTarget handles bare filenames, relative paths, line ranges, and #L anchors', () => {
  assert.deepEqual(parseLocalFileTarget('2026-12-28.md'), {
    cleanPath: '2026-12-28.md',
    isAbsolute: false,
    isHomeRelative: false,
    isExplicitDir: false,
    isExplicitScheme: false,
    rawInput: '2026-12-28.md',
  });

  assert.deepEqual(parseLocalFileTarget('src/app.ts:42-58'), {
    cleanPath: 'src/app.ts',
    isAbsolute: false,
    isHomeRelative: false,
    isExplicitDir: false,
    isExplicitScheme: false,
    lineStart: 42,
    lineEnd: 58,
    rawInput: 'src/app.ts:42-58',
  });

  assert.deepEqual(parseLocalFileTarget('docs/guide.md#L12C4-L20C8'), {
    cleanPath: 'docs/guide.md',
    isAbsolute: false,
    isHomeRelative: false,
    isExplicitDir: false,
    isExplicitScheme: false,
    lineStart: 12,
    lineEnd: 20,
    col: 4,
    rawInput: 'docs/guide.md#L12C4-L20C8',
  });
});

test('parseLocalFileTarget normalizes file://, sandbox:/, Windows drives, and full-width tilde', () => {
  const fileUri = parseLocalFileTarget('file:///Users/alice/reports/2026-12-28.md#L9');
  assert.equal(fileUri?.cleanPath, '/Users/alice/reports/2026-12-28.md');
  assert.equal(fileUri?.isAbsolute, true);
  assert.equal(fileUri?.isExplicitScheme, true);
  assert.equal(fileUri?.lineStart, 9);

  const sandboxUri = parseLocalFileTarget('sandbox:/mnt/data/summary.xlsx');
  assert.equal(sandboxUri?.cleanPath, '/mnt/data/summary.xlsx');
  assert.equal(sandboxUri?.isAbsolute, true);
  assert.equal(sandboxUri?.isExplicitScheme, true);

  const winUri = parseLocalFileTarget('file:///C:/repo/src/index.ts:15:3');
  assert.equal(winUri?.cleanPath, 'C:/repo/src/index.ts');
  assert.equal(winUri?.isAbsolute, true);
  assert.equal(winUri?.lineStart, 15);
  assert.equal(winUri?.col, 3);

  const cjkTilde = parseLocalFileTarget('～/Documents/notes/2026-12-28.md');
  assert.equal(cjkTilde?.cleanPath, '~/Documents/notes/2026-12-28.md');
  assert.equal(cjkTilde?.isHomeRelative, true);
});

test('parseLocalFileTarget rejects unsafe schemes, remote file:// hosts, traversal, and encoded separators', () => {
  assert.equal(parseLocalFileTarget('https://example.com/a.md'), null);
  assert.equal(parseLocalFileTarget('javascript:alert(1)'), null);
  assert.equal(parseLocalFileTarget('file://evil.example/share/a.md'), null);
  assert.equal(parseLocalFileTarget('file:///tmp/foo%2fbar.md'), null);
  assert.equal(parseLocalFileTarget('../secret.env'), null);
  assert.equal(parseLocalFileTarget('foo\nbar.md'), null);
});

test('isDangerousExecutableFileName catches executables, scripts, installers, and macOS .app bundles', () => {
  assert.equal(isDangerousExecutableFileName('/tmp/installer.dmg'), true);
  assert.equal(isDangerousExecutableFileName('/Applications/Foo.app/'), true);
  assert.equal(isDangerousExecutableFileName('run.sh'), true);
  assert.equal(isDangerousExecutableFileName('setup.exe'), true);
  assert.equal(isDangerousExecutableFileName('2026-12-28.md'), false);
  assert.equal(isDangerousExecutableFileName('report.pdf'), false);
  assert.equal(formatLocalFileLineSuffix(42, 58), ':42-58');
  assert.equal(formatLocalFileLineSuffix(42), ':42');
});

test('parseLocalFileTarget strips remote relative sentinels for both project and workspace links', () => {
  const wsUri = parseLocalFileTarget('file:///__tidehand_workspace__/reports/my%20spec%20v2.md#L12-L18');
  assert.deepEqual(wsUri, {
    cleanPath: 'reports/my spec v2.md',
    isAbsolute: false,
    isHomeRelative: false,
    isExplicitDir: false,
    isExplicitScheme: true,
    lineStart: 12,
    lineEnd: 18,
    rawInput: 'file:///__tidehand_workspace__/reports/my%20spec%20v2.md#L12-L18',
  });

  const prjDecoded = parseLocalFileTarget('/__tidehand_project__/方案/my spec (v2).md:42');
  assert.deepEqual(prjDecoded, {
    cleanPath: '方案/my spec (v2).md',
    isAbsolute: false,
    isHomeRelative: false,
    isExplicitDir: false,
    isExplicitScheme: false,
    lineStart: 42,
    rawInput: '/__tidehand_project__/方案/my spec (v2).md:42',
  });

  const wsRoot = parseLocalFileTarget('file:///__tidehand_workspace__/');
  assert.equal(wsRoot?.cleanPath, '.');
  assert.equal(wsRoot?.isAbsolute, false);
  assert.equal(wsRoot?.isExplicitDir, true);

  assert.equal(parseLocalFileTarget('/__tidehand_workspace__/../secret.env'), null);
});
