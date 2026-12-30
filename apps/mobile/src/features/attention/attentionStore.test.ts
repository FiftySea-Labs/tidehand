import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveMobileTheme } from '../../theme/tokens';
import {
  buildMobileArtifactThemeCss,
  buildSandboxedArtifactHtml,
  createAttentionController,
  type MobileAttentionItem,
} from './attentionStore';

test('buildMobileArtifactThemeCss exports --th-* host theme variables', () => {
  const theme = resolveMobileTheme({
    mode: 'light',
    systemScheme: 'light',
    presetId: 'stone',
    accent: 'coral',
    fontSize: 'default',
  });
  const css = buildMobileArtifactThemeCss(theme);
  assert.ok(css.includes('color-scheme:light'));
  assert.ok(css.includes('--th-bg:'));
  assert.ok(css.includes('--th-surface:'));
  assert.ok(css.includes('--th-fg:'));
  assert.ok(css.includes('--th-accent:'));
});

test('buildSandboxedArtifactHtml enforces zero-egress CSP and injects theme + resize bridge when enabled', () => {
  const theme = resolveMobileTheme({
    mode: 'dark',
    systemScheme: 'dark',
    presetId: 'stone',
    accent: 'coral',
    fontSize: 'default',
  });
  const themeCss = buildMobileArtifactThemeCss(theme);
  const raw = '<svg viewBox="0 0 40 40"><circle cx="20" cy="20" r="15"/></svg>';
  const html = buildSandboxedArtifactHtml(raw, { themeCss, enableResizeBridge: true });

  assert.ok(html.includes("default-src 'none'"));
  assert.ok(html.includes("connect-src 'none'"));
  assert.ok(html.includes('color-scheme:dark'));
  assert.ok(html.includes("type: 'artifact/resize'"));
  assert.ok(html.includes('<circle cx="20" cy="20" r="15"/>'));
});

test('createMobileAttentionController excludes readonly delegated approvals from pendingCount and supports cancelRequest', async () => {
  const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
  const client = {
    subscribe: async () => [],
    onTopicEvent: () => () => {},
    invoke: async (action: string, input: Record<string, unknown>) => {
      calls.push({ action, input });
      if (action === 'attention.cancelRequest') {
        return { attentionId: input.attentionId, runId: 'run-1', cancelled: true, status: 'cancelled', version: 2 };
      }
      return [];
    },
  };
  const ctrl = createAttentionController(client as never);
  const items: MobileAttentionItem[] = [
    {
      id: 'att-del',
      version: 1,
      runId: 'run-1',
      kind: 'approval',
      status: 'pending',
      createdAt: 1000,
      delegatedToOwner: true,
      approvalViewMode: 'readonly_waiting',
      canCancelRequest: true,
      details: {},
    },
    {
      id: 'att-input',
      version: 1,
      runId: 'run-2',
      kind: 'input',
      status: 'pending',
      createdAt: 1100,
      details: { type: 'ask_user' },
    },
  ];
  ctrl.hydrate(items);
  assert.equal(ctrl.listPending().length, 2);
  assert.equal(ctrl.pendingCount(), 1);

  const res = await ctrl.cancelRequest('att-del');
  assert.equal(res.cancelled, true);
  assert.equal(res.status, 'cancelled');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.action, 'attention.cancelRequest');
  assert.equal(calls[0]?.input.attentionId, 'att-del');
  assert.equal(calls[0]?.input.expectedVersion, 1);
  assert.equal(ctrl.listAll().find((i) => i.id === 'att-del')?.status, 'cancelled');
});

test('file approvals on mobile guard missing fields, expiration, delegation and high risk', async () => {
  const decisions: string[] = [];
  const ctrl = createAttentionController({
    onTopicEvent: () => () => {},
    invoke: async (_action: string, input: { decision: string }) => {
      decisions.push(input.decision);
    },
  } as never);
  const make = (id: string, caption = '', recipient = 'Review team', fileName = 'Draft.md'): MobileAttentionItem => ({
    id,
    version: 1,
    runId: 'run',
    kind: 'approval',
    status: 'pending',
    createdAt: 1,
    details: {
      toolName: 'channel_send_file',
      riskLevel: 'high',
      presentation: {
        schemaVersion: 1,
        category: 'outbound_message',
        intentTitle: { key: '', fallback: 'Send file' },
        risk: { level: 'high', reasons: [] },
        capabilities: { requireStrongConfirm: true },
        technical: { toolName: 'channel_send_file', truncated: false },
        preview: {
          kind: 'outbound_message',
          recipient,
          platform: 'Slack',
          chatType: 'group',
          messagePreview: caption,
          file: { name: fileName, path: 'notes/source.md', bytes: 30 },
        },
      },
    },
  });
  ctrl.hydrate([
    make('a'),
    make('b', 'caption'),
    make('c', 'caption', ''),
    make('d', 'caption', 'Team', ''),
    { ...make('expired'), expiresAt: 2 },
    { ...make('guest'), delegatedToOwner: true, approvalViewMode: 'readonly_waiting' },
  ]);
  const allow = (attentionId: string, confirmedHighRisk = true) =>
    ctrl.respond({ attentionId, decision: 'allow', confirmedHighRisk });
  await assert.rejects(allow('a', false), { code: 'HIGH_RISK_CONFIRMATION_REQUIRED' });
  await assert.rejects(allow('expired'), { code: 'ATTENTION_EXPIRED' });
  await assert.rejects(allow('guest'), { code: 'ACL_FORBIDDEN' });
  for (const id of ['c', 'd']) {
    await assert.rejects(allow(id), { code: 'APPROVAL_DETAILS_REQUIRED' });
    await ctrl.respond({ attentionId: id, decision: 'deny' });
  }
  await allow('a');
  await allow('b');
  assert.deepEqual(decisions, ['deny', 'deny', 'allow', 'allow']);
});
