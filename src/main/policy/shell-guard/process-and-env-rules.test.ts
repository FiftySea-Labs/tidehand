import assert from 'node:assert/strict';
import test from 'node:test';
import { assessShellCommand } from './index';

test('assessShellCommand flags file-writing GIT_TRACE* environment assignments as non-readonly while allowing safe boolean/stderr values', () => {
  const ws = '/tmp/ws-git-trace';

  for (const safeCmd of [
    'GIT_TRACE=0 git status',
    'GIT_TRACE=1 git status',
    'GIT_TRACE=2 git log -n 3',
    'GIT_TRACE=true git diff',
    'GIT_TRACE=false git rev-parse HEAD',
    'GIT_TRACE="" git status',
    'env GIT_TRACE_PACKET=1 git status',
  ]) {
    const res = assessShellCommand(safeCmd, ws);
    assert.equal(res.risk, 'safe_readonly', `expected safe_readonly for boolean/stderr trace: ${safeCmd}`);
  }

  for (const writeTraceCmd of [
    'GIT_TRACE=/tmp/trace.log git status',
    'GIT_TRACE=./local-trace.log git status',
    'GIT_TRACE_PACKET=/tmp/pkt.log git log -n 1',
    'GIT_TRACE2_EVENT=trace.json git diff',
    'GIT_TRACE_PERFORMANCE=9 git status',
    'env GIT_TRACE=/tmp/pwn git status',
    'export GIT_TRACE=/tmp/pwn',
  ]) {
    const res = assessShellCommand(writeTraceCmd, ws);
    assert.notEqual(res.risk, 'safe_readonly', `file-writing GIT_TRACE* must NOT be safe_readonly: ${writeTraceCmd}`);
  }

  // Outside-workspace, Unix socket, and protected system targets escalate to dangerous_blocked / catastrophic.
  const outsideTrace = assessShellCommand('GIT_TRACE=/Users/other/trace.log git status', ws);
  assert.equal(outsideTrace.risk, 'dangerous_blocked');

  const socketTrace = assessShellCommand('GIT_TRACE2=af_unix:/tmp/git.sock git status', ws);
  assert.equal(socketTrace.risk, 'dangerous_blocked');

  const systemTrace = assessShellCommand('GIT_TRACE=/etc/cron.d/trace git status', ws);
  assert.equal(systemTrace.risk, 'dangerous_blocked');
  assert.equal(systemTrace.catastrophic, true);
});

test('assessShellCommand rejects git branch --delete-merged and --merged/--no-merged paired with -d/-D from safe_readonly', () => {
  const ws = '/tmp/ws-git-branch';

  for (const safeBranchCmd of [
    'git branch',
    'git branch --all',
    'git branch -a -v',
    'git branch --list "feat/*"',
    'git branch --merged',
    'git branch --no-merged main',
    'git branch --show-current',
    'git branch --contains HEAD --format="%(refname:short)"',
  ]) {
    const res = assessShellCommand(safeBranchCmd, ws);
    assert.equal(res.risk, 'safe_readonly', `expected safe_readonly for: ${safeBranchCmd}`);
  }

  for (const mutatingBranchCmd of [
    'git branch --delete-merged',
    'git branch --delete-merged main',
    'git branch --delete-merged=main',
    'git branch --no-merged -d',
    'git branch --no-merged -D',
    'git branch --merged -d',
    'git branch --merged -D',
    'git branch --no-merged main -D stale-branch',
    'git branch --merged main --delete',
  ]) {
    const res = assessShellCommand(mutatingBranchCmd, ws);
    assert.notEqual(
      res.risk,
      'safe_readonly',
      `branch deletion variant must NEVER be safe_readonly: ${mutatingBranchCmd}`,
    );
  }
});

test('assessShellCommand classifies BSD/macOS pkill and pgrep trailing options after the pattern as catastrophic', () => {
  const ws = '/tmp/ws-pkill';

  for (const hazardousCmd of [
    'pkill -f "server" -n',
    'pkill server -9',
    'pkill "node worker.js" -f',
    'pgrep -f "my-service" -l',
    'bash -c \'pkill -f "server" -n\'',
    'echo $(pkill -f "server" -n)',
  ]) {
    const res = assessShellCommand(hazardousCmd, ws);
    assert.equal(res.risk, 'dangerous_blocked', `expected dangerous_blocked for: ${hazardousCmd}`);
    assert.equal(res.catastrophic, true, `expected catastrophic=true for: ${hazardousCmd}`);
    assert.ok(
      res.catastrophicReasons.some((reason) => /trailing option/iu.test(reason)),
      `expected explicit trailing-option hazard reason, got: ${JSON.stringify(res.catastrophicReasons)}`,
    );
  }

  for (const validLeadingOptsCmd of [
    'pkill -n -f "server"',
    'pkill -9 -f "server"',
    'pkill -TERM -u 501 -f "worker"',
    'pkill -f -- -worker-with-dash',
    'pgrep -l -f "my-service"',
  ]) {
    const res = assessShellCommand(validLeadingOptsCmd, ws);
    assert.equal(
      res.catastrophic,
      false,
      `valid leading pkill/pgrep flags must not be catastrophic: ${validLeadingOptsCmd}`,
    );
  }
});
