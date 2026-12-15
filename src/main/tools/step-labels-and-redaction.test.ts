import assert from 'node:assert/strict';
import test from 'node:test';
import { formatToolStepSummary, redactSummary } from './redaction';
import { formatToolStepLabel } from './step-labels';

test('formatToolStepLabel translates run_shell and ssh_exec commands into concise intents', () => {
  assert.equal(formatToolStepLabel('run_shell', { command: 'date "+%Y-%m-%d %H:%M %Z"' }), 'Check date & time');
  assert.equal(formatToolStepLabel('run_shell', { command: 'git status -sb' }), 'Check Git status');
  assert.equal(formatToolStepLabel('run_shell', {}), 'Run shell command');
  assert.equal(formatToolStepLabel('ssh_exec', { command: 'uname -a' }), 'Check system environment');
  assert.equal(formatToolStepLabel('ssh_exec', {}), 'Run SSH command');
});

test('formatToolStepSummary avoids raw JSON wrappers for shell, ask_user, delegation, and subagents, and redacts secret values', () => {
  assert.equal(formatToolStepSummary('run_shell', { command: 'date "+%Y-%m-%d"' }), 'date "+%Y-%m-%d"');
  assert.equal(formatToolStepSummary('ssh_exec', { command: 'uptime' }), 'uptime');
  assert.equal(formatToolStepSummary('ask_user', { question: 'Which branch?' }), 'Which branch?');
  assert.equal(formatToolStepSummary('delegate_to_bot', { targetBotName: 'Analyst' }), 'Analyst');
  assert.equal(formatToolStepSummary('run_subagent', { role: 'Code Reviewer' }), 'Code Reviewer');
  assert.equal(
    formatToolStepSummary('run_subagent', { tasks: [{ role: 'Researcher' }, { preset: 'verifier' }] }),
    'Researcher, verifier',
  );

  // `redactSummary` must also redact secret values inside non-secret-named keys.
  const redacted = redactSummary({ note: 'Bearer sk-1234567890abcdefghijklmnop' });
  assert.ok(redacted);
  assert.equal(redacted.includes('sk-1234567890abcdefghijklmnop'), false);
});
