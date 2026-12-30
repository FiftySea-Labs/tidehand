import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  buildFallbackAttentionPresentation,
  extractAttentionPresentation,
  type AttentionPresentation,
  type RemoteRpcClient,
} from '@tidehand/remote-protocol';
import { createAttentionController, type MobileAttentionItem } from './features/attention/attentionStore';

function makeStubClient() {
  const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
  const client = {
    onTopicEvent: () => () => {},
    subscribe: async () => {},
    invoke: async <T>(action: string, input: Record<string, unknown>): Promise<T> => {
      calls.push({ action, input });
      if (action === 'attention.getFullPayload') {
        return {
          attentionId: String(input.attentionId),
          rawArguments: '{"command":"echo full"}',
          fullByteLength: 24,
          truncated: false,
        } as T;
      }
      return { ok: true } as T;
    },
  } as unknown as RemoteRpcClient;
  return { client, calls };
}

test('Mobile attention controller forwards rememberForSession on non-high-risk approval and blocks it on high-risk', async () => {
  const { client, calls } = makeStubClient();
  const ctrl = createAttentionController(
    client,
    () => 1_000_000,
    () => 'req-fixed',
  );

  const safeItem: MobileAttentionItem = {
    id: 'att-safe-1',
    version: 1,
    runId: 'run-1',
    kind: 'approval',
    status: 'pending',
    createdAt: 999_000,
    details: {
      toolName: 'edit_file',
      path: 'notes.md',
      riskLevel: 'low',
      sessionApprovalEligible: true,
    },
  };
  const highRiskItem: MobileAttentionItem = {
    id: 'att-high-1',
    version: 1,
    runId: 'run-2',
    kind: 'approval',
    status: 'pending',
    createdAt: 999_000,
    details: {
      toolName: 'run_shell',
      command: 'echo hello',
      riskLevel: 'high',
      destructive: true,
      sessionApprovalEligible: true,
    },
  };

  ctrl.hydrate([safeItem, highRiskItem]);

  await ctrl.respond({
    attentionId: 'att-safe-1',
    decision: 'allow',
    rememberForSession: true,
  });
  const firstCall = calls.find((c) => c.action === 'attention.respond');
  assert.ok(firstCall);
  assert.equal(firstCall.input.rememberForSession, true);

  await ctrl.respond({
    attentionId: 'att-high-1',
    decision: 'allow',
    confirmedHighRisk: true,
    rememberForSession: true,
  });
  const secondCall = calls.filter((c) => c.action === 'attention.respond')[1];
  assert.ok(secondCall);
  assert.equal(secondCall.input.rememberForSession, undefined);

  const full = await ctrl.getFullPayload('att-high-1');
  assert.equal(full.truncated, false);
  assert.equal(full.rawArguments, '{"command":"echo full"}');
  ctrl.dispose();
});

test('Mobile fallback and host presentation never surface raw UUID as body text', () => {
  const legacyShell: MobileAttentionItem = {
    id: '9f4a81c2-7b3d-4e11-a05f-8c2d91f43b0a',
    version: 1,
    runId: 'run-legacy',
    kind: 'approval',
    status: 'pending',
    createdAt: 100,
    details: {
      type: 'controlled_shell',
      toolName: 'run_shell',
      argumentSummary: '{"command":"/bin/zsh -lc \'pnpm test\'","cwd":"/Users/alex/app"}',
      sandboxed: true,
    },
  };
  const fallback = buildFallbackAttentionPresentation(legacyShell);
  assert.equal(fallback.category, 'shell');
  assert.equal(fallback.preview.kind, 'shell');
  if (fallback.preview.kind === 'shell') {
    assert.equal(fallback.preview.command, 'pnpm test');
    assert.equal(fallback.preview.directory, '~/app');
  }
  assert.ok(!fallback.intentTitle.fallback.includes(legacyShell.id));

  const structured: AttentionPresentation = {
    schemaVersion: 1,
    category: 'file',
    icon: 'file',
    intentTitle: { key: 'attention.intent.editFile', fallback: 'Modify workspace file' },
    targetLabel: 'src/index.ts',
    risk: { level: 'low', reasons: [] },
    preview: {
      kind: 'file',
      operation: 'edit',
      path: 'src/index.ts',
      diffPreview: { addedLines: 2, removedLines: 1, hunks: '-old\n+new\n+line2' },
    },
    technical: { toolName: 'edit_file', rawArguments: '{"path":"src/index.ts"}', truncated: false },
    capabilities: { requireStrongConfirm: false },
    notification: {
      title: { key: 'attention.push.approvalTitleNoActor', fallback: 'Modify workspace file' },
      body: { key: 'attention.ui.kvDetails', fallback: 'src/index.ts' },
      canQuickApprove: true,
    },
  };
  const extracted = extractAttentionPresentation({ presentation: structured });
  assert.ok(extracted);
  assert.equal(extracted.category, 'file');
});

test('Mobile screens wire onLoadFullPayload and fallback leaves unknown sandboxed undefined', () => {
  const nativeShellFallback = buildFallbackAttentionPresentation({
    kind: 'approval',
    details: { type: 'tool_approval', toolName: 'Bash', argumentSummary: '{"command":"ls -la"}' },
  });
  assert.equal(nativeShellFallback.preview.kind, 'shell');
  if (nativeShellFallback.preview.kind === 'shell') {
    assert.equal(nativeShellFallback.preview.sandboxed, undefined);
  }

  const mobileRoot = resolve(__dirname, '..');
  const screens = [
    'app/inbox/index.tsx',
    'src/features/groups/EmbeddedGroupChatView.tsx',
    'app/flows/[flowId]/index.tsx',
    'app/flows/[flowId]/runs/[runId].tsx',
    'src/components/BotChatStreamView.tsx',
  ];
  for (const rel of screens) {
    const src = readFileSync(resolve(mobileRoot, rel), 'utf8');
    assert.ok(src.includes('onLoadFullPayload={'), `Expected ${rel} to wire onLoadFullPayload`);
  }
});

test('old and delegated approvals never acquire a remembered rule without a visible operation', async () => {
  const { client, calls } = makeStubClient();
  const ctrl = createAttentionController(client);
  const item: MobileAttentionItem = {
    id: 'legacy',
    version: 1,
    runId: 'r',
    kind: 'approval',
    status: 'pending',
    createdAt: Date.now(),
    details: {
      toolName: 'write_file',
      riskLevel: 'low',
      summary: 'Save document',
      sessionApprovalEligible: true,
      runApprovalEligible: true,
    },
  };
  ctrl.hydrate([item, { ...item, id: 'readonly', delegatedToOwner: true, details: {} }]);
  await assert.rejects(
    ctrl.respond({ attentionId: 'legacy', decision: 'allow', rememberForRun: true, rememberForSession: true }),
    { code: 'APPROVAL_DETAILS_REQUIRED' },
  );
  for (const decision of ['allow', 'deny'] as const) {
    await assert.rejects(ctrl.respond({ attentionId: 'readonly', decision }), { code: 'ACL_FORBIDDEN' });
  }
  assert.equal(calls.length, 0);
  await ctrl.respond({ attentionId: 'legacy', decision: 'deny' });
  assert.equal(calls[0]?.input.decision, 'deny');
  ctrl.hydrate([{ ...item, version: 2, details: { ...item.details, args: { path: 'notes.md' } } }]);
  await ctrl.respond({ attentionId: 'legacy', decision: 'allow' });
  assert.equal(calls[1]?.input.expectedVersion, 2);
  ctrl.dispose();
});
