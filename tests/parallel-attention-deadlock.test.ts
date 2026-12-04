import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Data, Domains, Execution, Models, PreparedRun, Run } from '../src/shared/host';
import { createRuntime } from '../src/main/runtime/runs';
import { openWorkspace } from '../src/main/storage/sqlite';

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
}

function makeDomains(): Domains {
  return {
    handlers: {},
    async prepare(_run: Run): Promise<PreparedRun> {
      return { messages: [{ role: 'user', content: 'test' }], tools: [] };
    },
    async perform() {
      return {};
    },
    settle() {},
  };
}

test('Concurrent parallel ask() approvals remain actionable without ATTENTION_INACTIVE deadlock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-parallel-ask-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);

  let replies: Data[] = [];
  const models: Models = {
    handlers: {},
    async execute(execution: Execution) {
      // Simulate 4 parallel tool calls requesting approval at the exact same time.
      replies = await Promise.all([
        execution.ask('approval', {
          toolName: 'mcp_notion_fetch',
          label: 'Notion · notion-fetch #1',
          sessionApprovalEligible: true,
          sessionScopeKey: 'mcp:notion:notion-fetch',
        }),
        execution.ask('approval', {
          toolName: 'mcp_notion_fetch',
          label: 'Notion · notion-fetch #2',
          sessionApprovalEligible: true,
          sessionScopeKey: 'mcp:notion:notion-fetch',
        }),
        execution.ask('approval', {
          toolName: 'mcp_notion_fetch',
          label: 'Notion · notion-fetch #3',
          sessionApprovalEligible: true,
          sessionScopeKey: 'mcp:notion:notion-fetch',
        }),
        execution.ask('approval', {
          toolName: 'mcp_notion_fetch',
          label: 'Notion · notion-fetch #4',
          sessionApprovalEligible: true,
          sessionScopeKey: 'mcp:notion:notion-fetch',
        }),
      ]);
      return { text: `resolved:${replies.map((r) => r.decision).join(',')}` };
    },
  };

  runtime.configure(makeDomains(), models);
  runtime.resume();

  try {
    const run = runtime.runs.start({
      requestId: 'parallel-ask-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'fetch 4 pages' },
    });

    const pending = await waitFor(() => {
      const list = (
        runtime.handlers['attention.list']!({}) as Array<{
          id: string;
          runId: string;
          status: string;
          version: number;
          details: Data;
        }>
      ).filter((item) => item.runId === run.id && item.status === 'pending');
      return list.length === 4 ? list : undefined;
    });

    assert.equal(runtime.runs.get(run.id)?.status, 'waiting_approval');
    const byLabel = (label: string) => pending.find((item) => item.details.label === label)!;

    // Deny the 4th card first (exact order that previously clobbered status to 'preparing').
    runtime.handlers['attention.respond']!({
      attentionId: byLabel('Notion · notion-fetch #4').id,
      expectedVersion: byLabel('Notion · notion-fetch #4').version,
      requestId: 'resp-4',
      decision: 'deny',
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(runtime.runs.get(run.id)?.status, 'waiting_approval');

    // Deny #3 and #2, then allow #1 — none may throw ATTENTION_INACTIVE.
    runtime.handlers['attention.respond']!({
      attentionId: byLabel('Notion · notion-fetch #3').id,
      expectedVersion: byLabel('Notion · notion-fetch #3').version,
      requestId: 'resp-3',
      decision: 'deny',
    });
    runtime.handlers['attention.respond']!({
      attentionId: byLabel('Notion · notion-fetch #2').id,
      expectedVersion: byLabel('Notion · notion-fetch #2').version,
      requestId: 'resp-2',
      decision: 'deny',
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(runtime.runs.get(run.id)?.status, 'waiting_approval');

    runtime.handlers['attention.respond']!({
      attentionId: byLabel('Notion · notion-fetch #1').id,
      expectedVersion: byLabel('Notion · notion-fetch #1').version,
      requestId: 'resp-1',
      decision: 'allow',
    });

    const settled = await waitFor(() => {
      const current = runtime.runs.get(run.id);
      return current?.status === 'succeeded' ? current : undefined;
    });
    assert.equal(settled.text, 'resolved:allow,deny,deny,deny');
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Granting rememberForSession auto-approves matching concurrent sibling approvals on the same run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-parallel-session-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);

  const models: Models = {
    handlers: {},
    async execute(execution: Execution) {
      const results = await Promise.all([
        execution.ask('approval', {
          toolName: 'mcp_notion_fetch',
          sessionApprovalEligible: true,
          sessionScopeKey: 'mcp:notion:notion-fetch',
        }),
        execution.ask('approval', {
          toolName: 'mcp_notion_fetch',
          sessionApprovalEligible: true,
          sessionScopeKey: 'mcp:notion:notion-fetch',
        }),
        execution.ask('approval', {
          toolName: 'mcp_notion_fetch',
          sessionApprovalEligible: true,
          sessionScopeKey: 'mcp:notion:notion-fetch',
        }),
        execution.ask('approval', {
          toolName: 'mcp_other_write',
          sessionApprovalEligible: true,
          sessionScopeKey: 'mcp:notion:notion-update',
        }),
      ]);
      return { text: results.map((r) => r.decision).join(',') };
    },
  };

  runtime.configure(makeDomains(), models);
  runtime.resume();

  try {
    const run = runtime.runs.start({
      requestId: 'parallel-session-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'fetch 3 + update 1' },
    });

    const pending = await waitFor(() => {
      const list = (
        runtime.handlers['attention.list']!({}) as Array<{
          id: string;
          runId: string;
          status: string;
          version: number;
          details: Data;
        }>
      ).filter((item) => item.runId === run.id && item.status === 'pending');
      return list.length === 4 ? list : undefined;
    });

    const firstFetch = pending.find((item) => item.details.sessionScopeKey === 'mcp:notion:notion-fetch')!;
    const otherWrite = pending.find((item) => item.details.sessionScopeKey === 'mcp:notion:notion-update')!;

    // Approving one notion-fetch with rememberForSession clears all 3 notion-fetch siblings immediately,
    // while keeping the distinct notion-update card pending and actionable!
    runtime.handlers['attention.respond']!({
      attentionId: firstFetch.id,
      expectedVersion: firstFetch.version,
      requestId: 'resp-session-allow',
      decision: 'allow',
      rememberForSession: true,
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    const remaining = (
      runtime.handlers['attention.list']!({}) as Array<{ id: string; runId: string; status: string; version: number }>
    ).filter((item) => item.runId === run.id && item.status === 'pending');
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]!.id, otherWrite.id);
    assert.equal(runtime.runs.get(run.id)?.status, 'waiting_approval');

    // Now deny the distinct card; run completes cleanly!
    runtime.handlers['attention.respond']!({
      attentionId: otherWrite.id,
      expectedVersion: otherWrite.version,
      requestId: 'resp-write-deny',
      decision: 'deny',
    });

    const settled = await waitFor(() => {
      const current = runtime.runs.get(run.id);
      return current?.status === 'succeeded' ? current : undefined;
    });
    assert.equal(settled.text, 'allow,allow,allow,deny');
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
