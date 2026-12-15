import assert from 'node:assert/strict';
import { createWriteStream, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspectAndRepairClaudeSessionJsonl } from './claude-profile';
import { isRefusedSessionMessage } from './types';

test('isRefusedSessionMessage recognizes unsupported content type mcp_tool_use/mcp_tool_result (2013)', () => {
  assert.equal(isRefusedSessionMessage("invalid_request_error (2013): unsupported content type 'mcp_tool_use'"), true);
  assert.equal(isRefusedSessionMessage('Gateway error 2013: unsupported content type "mcp_tool_result"'), true);
});

test('inspectAndRepairClaudeSessionJsonl streams files > 64 MiB and repairs trailing dangling tool_use', async () => {
  const configDir = mkdtempSync(join(tmpdir(), 'tidehand-claude-jsonl-stream-'));
  try {
    const projectDir = join(configDir, 'projects', '-workspace');
    mkdirSync(projectDir, { recursive: true });
    const sessionId = 'session-large-stream';
    const filePath = join(projectDir, `${sessionId}.jsonl`);

    // Write a > 64 MiB valid JSONL transcript with a trailing dangling tool_use
    const fillerLine = `${JSON.stringify({
      type: 'assistant',
      message: {
        id: 'msg-hist',
        role: 'assistant',
        content: [{ type: 'text', text: 'x'.repeat(32 * 1024) }],
      },
    })}\n`;
    const userLine = `${JSON.stringify({
      type: 'user',
      message: { role: 'user', content: 'Please inspect the build log' },
    })}\n`;
    const danglingLine = `${JSON.stringify({
      type: 'assistant',
      message: {
        id: 'msg-dangling',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_orphan_1', name: 'Read', input: { file_path: 'a.txt' } }],
      },
    })}\n`;

    await new Promise<void>((resolvePromise, rejectPromise) => {
      const ws = createWriteStream(filePath, { encoding: 'utf8' });
      ws.on('error', rejectPromise);
      ws.on('finish', () => resolvePromise());
      // ~66 MiB (> 64 MiB legacy cap)
      const count = 2100;
      let i = 0;
      const writeMore = () => {
        while (i < count) {
          i += 1;
          if (!ws.write(fillerLine)) {
            ws.once('drain', writeMore);
            return;
          }
        }
        ws.write(userLine);
        ws.write(danglingLine);
        ws.end();
      };
      writeMore();
    });

    const result = await inspectAndRepairClaudeSessionJsonl({
      configDir,
      sessionId,
      cwd: '/workspace',
    });

    assert.equal(
      result.status,
      'repaired',
      `> 64 MiB transcript with trailing dangling tool_use must be repaired via streaming (got ${result.status})`,
    );
    if (result.status === 'repaired') {
      assert.equal(result.removedLines, 1);
      assert.deepEqual(result.danglingToolUseIds, ['toolu_orphan_1']);
      // Verify the repaired file ends cleanly with the human user line
      const repairedTail = readFileSync(filePath, 'utf8').slice(-200);
      assert.ok(repairedTail.includes('Please inspect the build log'));
      assert.equal(repairedTail.includes('toolu_orphan_1'), false);
    }
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});

test('Minor: inspectAndRepairClaudeSessionJsonl handles multi-chunk single lines (> 1 MiB) cleanly via Buffer[] carry', async () => {
  const configDir = mkdtempSync(join(tmpdir(), 'tidehand-claude-jsonl-longline-'));
  try {
    const projectDir = join(configDir, 'projects', '-workspace');
    mkdirSync(projectDir, { recursive: true });
    const sessionId = 'session-long-single-line';
    const filePath = join(projectDir, `${sessionId}.jsonl`);

    // Single JSONL line > 1 MiB (spans > 4 x 256 KiB read chunks) followed by dangling tool_use
    const hugeLine = `${JSON.stringify({
      type: 'user',
      message: { role: 'user', content: `HUGE_PAYLOAD_${'a'.repeat(1_200_000)}_END` },
    })}\n`;
    const danglingLine = `${JSON.stringify({
      type: 'assistant',
      message: {
        id: 'msg-dangling-long',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_long_orphan', name: 'Read', input: { file_path: 'b.txt' } }],
      },
    })}\n`;

    await new Promise<void>((resolvePromise, rejectPromise) => {
      const ws = createWriteStream(filePath, { encoding: 'utf8' });
      ws.on('error', rejectPromise);
      ws.on('finish', () => resolvePromise());
      ws.write(hugeLine);
      ws.write(danglingLine);
      ws.end();
    });

    const result = await inspectAndRepairClaudeSessionJsonl({
      configDir,
      sessionId,
      cwd: '/workspace',
    });
    assert.equal(result.status, 'repaired');
    if (result.status === 'repaired') {
      assert.equal(result.removedLines, 1);
      assert.deepEqual(result.danglingToolUseIds, ['toolu_long_orphan']);
      const repaired = readFileSync(filePath, 'utf8');
      assert.ok(repaired.includes('_END'), 'multi-chunk huge line must remain completely intact');
      assert.equal(
        repaired.includes('toolu_long_orphan'),
        false,
        'dangling tool_use must be truncated at exact byte offset',
      );
    }
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
});
