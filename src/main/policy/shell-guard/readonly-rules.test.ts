import assert from 'node:assert/strict';
import test from 'node:test';
import { assessShellCommand } from './index';
import { isInternalFetchTarget } from './readonly-rules';

test('assessShellCommand recognizes strictly read-only gh subcommands while rejecting mutating or token-leaking flags', () => {
  const ws = '/tmp/ws-gh';
  for (const safeCmd of [
    'gh pr view 123',
    'gh pr list --state open',
    'gh pr diff 42',
    'gh pr checks 42',
    'gh issue view 88',
    'gh issue list',
    'gh run list --limit 5',
    'gh release list',
    'gh repo view FiftySea-Labs/tidehand',
    'gh workflow list',
    'gh search prs --author @me',
    'gh auth status',
  ]) {
    const res = assessShellCommand(safeCmd, ws);
    assert.equal(res.risk, 'safe_readonly', `expected safe_readonly for: ${safeCmd}`);
  }

  for (const unsafeCmd of [
    'gh auth status --show-token',
    'gh auth status -t',
    'gh auth token',
    'gh pr view 123 --web',
    'gh pr view 123 -w',
    'gh pr merge 123',
    'gh pr create --title test',
    'gh issue close 88',
    'gh repo delete foo/bar',
    'gh secret list',
    'gh api /user',
  ]) {
    const res = assessShellCommand(unsafeCmd, ws);
    assert.notEqual(res.risk, 'safe_readonly', `must NOT be safe_readonly: ${unsafeCmd}`);
  }
});

test('assessShellCommand allows read-only git config queries while blocking config writes and dangerous flags', () => {
  const ws = '/tmp/ws-git';
  for (const safeCmd of [
    'git config --get user.name',
    'git config --get-all remote.origin.fetch',
    'git config --get-regexp "^remote\\."',
    'git config --list',
    'git config -l',
    'git --no-pager config --get user.email',
    'git remote -v',
    'git remote get-url origin',
    'git reflog -n 5',
  ]) {
    const res = assessShellCommand(safeCmd, ws);
    assert.equal(res.risk, 'safe_readonly', `expected safe_readonly for: ${safeCmd}`);
  }

  for (const unsafeCmd of [
    'git config user.name attacker',
    'git config --unset user.name',
    'git config --add alias.x "!sh"',
    'git config --replace-all user.name evil',
    'git config --edit',
    'git config --list --file /etc/passwd',
    'git -c core.pager=evil status',
    'git --git-dir=/outside/.git status',
    'git remote set-url origin https://evil.example/repo.git',
    'git reflog expire --expire=now --all',
  ]) {
    const res = assessShellCommand(unsafeCmd, ws);
    assert.notEqual(res.risk, 'safe_readonly', `must NOT be safe_readonly: ${unsafeCmd}`);
  }
});

test('assessShellCommand allows strict public read-only curl while blocking uploads, output files, redirects, queries, and internal/metadata hosts', () => {
  const ws = '/tmp/ws-curl';
  for (const safeCmd of [
    'curl -s https://api.github.com/repos/FiftySea-Labs/tidehand',
    'curl -sS -I https://example.com/health',
    'curl --silent --fail --max-time 10 https://docs.example.org/guide',
  ]) {
    const res = assessShellCommand(safeCmd, ws);
    assert.equal(res.risk, 'safe_readonly', `expected safe_readonly for: ${safeCmd}`);
  }

  for (const unsafeCmd of [
    'curl -X POST https://example.com/api',
    'curl -d "secret=1" https://example.com/api',
    'curl -o out.txt https://example.com/file',
    'curl -O https://example.com/file',
    'curl -L https://example.com/redirect',
    'curl -H "Authorization: Bearer tok" https://example.com/api',
    'curl -u user:pass https://example.com/api',
    'curl https://user:pass@example.com/api',
    'curl https://example.com/api?token=abc',
    'curl file:///etc/passwd',
    'curl http://localhost:3000/status',
    'curl http://127.0.0.1:8080/health',
    'curl http://169.254.169.254/latest/meta-data/',
    'curl http://100.100.100.200/latest/meta-data/',
    'curl http://metadata.google.internal/computeMetadata/v1/',
    'curl http://0x7f000001/admin',
    'curl http://2130706433/admin',
    'curl http://10.0.0.1/internal',
    'curl http://192.168.1.1/printer',
    'curl http://172.16.0.5/internal',
    'curl http://[::1]:8080/',
    'curl http://printer.local/status',
  ]) {
    const res = assessShellCommand(unsafeCmd, ws);
    assert.notEqual(res.risk, 'safe_readonly', `must NOT be safe_readonly: ${unsafeCmd}`);
  }

  assert.equal(isInternalFetchTarget('http://127.0.0.1'), true);
  assert.equal(isInternalFetchTarget('http://%31%32%37.0.0.1'), true);
  assert.equal(isInternalFetchTarget('https://api.github.com/zen'), false);
});

test('assessShellCommand hardens readonly bins against write/exec/env-leak flags and enforces promptEachTime on full env dumps', () => {
  const ws = '/tmp/ws-hardened';
  for (const unsafeBinCmd of [
    'sort -o output.txt input.txt',
    'sort --compress-program=sh input.txt',
    'base64 -o out.b64 input.txt',
    'tree -o out.txt',
    'rg --pre=sh pattern .',
    'jq -i ".a=1" data.json',
    'jq "env" data.json',
    'uniq in.txt out.txt',
    'ps -E',
    'ps auxe',
  ]) {
    const res = assessShellCommand(unsafeBinCmd, ws);
    assert.notEqual(res.risk, 'safe_readonly', `must NOT be safe_readonly: ${unsafeBinCmd}`);
  }

  for (const envDumpCmd of ['env', 'printenv', 'export -p', 'set']) {
    const res = assessShellCommand(envDumpCmd, ws);
    assert.notEqual(res.risk, 'safe_readonly');
    assert.equal(res.promptEachTime, true, `expected promptEachTime for: ${envDumpCmd}`);
    assert.equal(res.prefixKey, undefined, `must not emit rememberable prefixKey for: ${envDumpCmd}`);
  }
});
