import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatA2uiActionMessage,
  type KeyValueStorage,
  type MessageCardActionMeta,
  type RemoteRpcClient,
} from '@tidehand/remote-protocol';
import {
  buildMobileA2uiSubmission,
  createAttentionController,
  extractMobileA2uiCardSpec,
  formatMobileA2uiActionMessage,
  resolveMobileA2uiSendPayload,
} from './features/attention/attentionStore';
import { createDurableOutboxStore, outboxEntryToChatMessage } from './features/bots/durableOutbox';
import { formatMobileMessageShareText } from './features/bots/messageActionBarModel';
import {
  projectMobileBotShareMessages,
  projectMobileGroupShareMessages,
} from './features/bots/mobileConversationShareModel';
import { resolveScheduleTargetMeta } from './features/schedules/schedulePresentation';

test('extractMobileA2uiCardSpec parses A2UI v0.9 render_interactive_card blocks and legacy flat blocks', () => {
  const v09Block: Record<string, unknown> = {
    id: 'a2ui:card-meituan-1',
    kind: 'a2ui',
    surfaceId: 'card-meituan',
    title: 'Tracking Renewal',
    messages: [
      {
        version: 'v0.9',
        createSurface: { surfaceId: 'card-meituan', title: 'Tracking Renewal', root: 'root' },
      },
      {
        version: 'v0.9',
        updateComponents: {
          surfaceId: 'card-meituan',
          components: [
            {
              id: 'root',
              component: 'Column',
              children: ['card-description', 'field-mode', 'field-note', 'card-actions'],
            },
            { id: 'card-description', component: 'Text', text: 'Pick how to handle the paused tracker.' },
            {
              id: 'field-mode',
              component: 'ChoicePicker',
              label: 'Mode',
              variant: 'singleSelection',
              maxAllowedSelections: 1,
              required: true,
              selections: { path: '/fields/mode' },
              options: [
                { value: 'pause', label: 'Keep paused' },
                { value: 'renew', label: 'Create new tracker' },
              ],
            },
            {
              id: 'field-note',
              component: 'TextField',
              label: 'New conditions',
              placeholder: 'Price / deadline',
              textFieldType: 'longText',
              multiline: true,
              text: { path: '/fields/note' },
            },
            {
              id: 'action-confirm',
              component: 'Button',
              label: 'Apply',
              primary: true,
              variant: 'primary',
              validates: true,
              action: { name: 'confirm' },
            },
            {
              id: 'action-cancel',
              component: 'Button',
              label: 'Keep paused',
              variant: 'secondary',
              validates: false,
              action: { name: 'keep_paused' },
            },
          ],
        },
      },
      {
        version: 'v0.9',
        updateDataModel: {
          surfaceId: 'card-meituan',
          path: '/fields',
          value: { mode: ['renew'] },
        },
      },
    ],
  };

  const spec = extractMobileA2uiCardSpec(v09Block, 'Submit');
  assert.equal(spec.isStructured, true);
  assert.equal(spec.surfaceId, 'card-meituan');
  assert.equal(spec.title, 'Tracking Renewal');
  assert.equal(spec.description, 'Pick how to handle the paused tracker.');
  assert.equal(spec.fields.length, 2);
  assert.equal(spec.fields[0]?.id, 'mode');
  assert.equal(spec.fields[0]?.kind, 'single_select');
  assert.equal(spec.fields[0]?.required, true);
  assert.equal(spec.fields[0]?.options?.length, 2);
  assert.equal(spec.fields[1]?.id, 'note');
  assert.equal(spec.fields[1]?.kind, 'textarea');
  assert.deepEqual(spec.initialValues, { mode: ['renew'] });
  assert.equal(spec.actions.length, 2);
  assert.equal(spec.actions[0]?.name, 'confirm');
  assert.equal(spec.actions[0]?.style, 'primary');
  assert.equal(spec.actions[0]?.validates, true);
  assert.equal(spec.actions[1]?.name, 'keep_paused');
  assert.equal(spec.actions[1]?.validates, false);

  // Legacy flat block fallback remains intact.
  const flatSpec = extractMobileA2uiCardSpec(
    {
      id: 'a2ui:legacy',
      kind: 'a2ui',
      title: 'Quick Confirm',
      description: 'Proceed?',
      options: ['Yes', 'No'],
      actions: [{ name: 'ok', label: 'OK' }],
    },
    'Submit',
  );
  assert.equal(flatSpec.isStructured, false);
  assert.equal(flatSpec.fields.length, 2);
  assert.equal(flatSpec.actions[0]?.name, 'ok');

  // Repeated updateComponents with the same component id deduplicates cleanly (latest wins).
  const dedupSpec = extractMobileA2uiCardSpec(
    {
      id: 'a2ui:dedup',
      kind: 'a2ui',
      surfaceId: 'card-dedup',
      messages: [
        {
          version: 'v0.9',
          updateComponents: {
            surfaceId: 'card-dedup',
            components: [
              { id: 'field-note', component: 'TextField', label: 'Draft label', text: { path: '/fields/note' } },
              { id: 'action-ok', component: 'Button', label: 'Old OK', primary: true, action: { name: 'ok' } },
            ],
          },
        },
        {
          version: 'v0.9',
          updateComponents: {
            surfaceId: 'card-dedup',
            components: [
              { id: 'field-note', component: 'TextField', label: 'Final label', text: { path: '/fields/note' } },
              { id: 'action-ok', component: 'Button', label: 'Apply Now', primary: true, action: { name: 'ok' } },
            ],
          },
        },
      ],
    },
    'Submit',
  );
  assert.equal(dedupSpec.fields.length, 1);
  assert.equal(dedupSpec.fields[0]?.label, 'Final label');
  assert.equal(dedupSpec.actions.length, 1);
  assert.equal(dedupSpec.actions[0]?.label, 'Apply Now');
});

test('formatMobileA2uiActionMessage and submitA2uiAction forward full BOT/Group context', async () => {
  const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
  const fakeClient = {
    onTopicEvent: () => () => {},
    invoke: async (action: string, input: Record<string, unknown>) => {
      calls.push({ action, input });
      return { runId: input.runId, botId: input.botId, sessionId: input.sessionId, blockId: input.blockId };
    },
  } as unknown as RemoteRpcClient;

  const ctrl = createAttentionController(fakeClient);
  await ctrl.submitA2uiAction({
    blockId: 'a2ui:card-1',
    surfaceId: 'card-meituan',
    sourceComponentId: 'action-confirm',
    actionName: 'confirm',
    values: { mode: ['renew'] },
    summary: 'confirm (mode=renew)',
    runId: 'run-1',
    messageId: 'run:run-1',
    botId: 'bot-1',
    sessionId: 'sess-1',
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.action, 'mcpApps.recordA2uiAction');
  assert.equal(calls[0]?.input.botId, 'bot-1');
  assert.equal(calls[0]?.input.sessionId, 'sess-1');
  assert.equal(calls[0]?.input.runId, 'run-1');
  assert.equal(calls[0]?.input.messageId, 'run:run-1');

  const msg = formatMobileA2uiActionMessage({
    blockId: 'a2ui:card-1',
    surfaceId: 'card-meituan',
    sourceComponentId: 'action-confirm',
    actionName: 'confirm',
    values: { mode: ['renew'] },
    summary: 'confirm (mode=renew)',
  });
  assert.ok(msg.startsWith('[A2UI Action] confirm (mode=renew)\n```json\n'));
  assert.ok(msg.includes('"name": "confirm"'));
  assert.ok(msg.includes('"surfaceId": "card-meituan"'));

  const structuredSend = resolveMobileA2uiSendPayload({
    blockId: 'a2ui:card-1',
    surfaceId: 'card-meituan',
    sourceComponentId: 'action-confirm',
    actionName: 'confirm',
    actionLabel: '确认续费',
    displayText: '确认续费\n续费周期：自动续费',
    cardAction: {
      version: 1,
      kind: 'a2ui',
      surfaceId: 'card-meituan',
      sourceComponentId: 'action-confirm',
      actionName: 'confirm',
      actionLabel: '确认续费',
      cardTitle: '续费确认',
      fields: [{ id: 'mode', label: '续费周期', valueText: '自动续费' }],
      context: { mode: ['renew'] },
    },
  });
  assert.equal(structuredSend.text, '确认续费\n续费周期：自动续费');
  assert.equal(structuredSend.cardAction.actionLabel, '确认续费');
  assert.deepEqual(structuredSend.cardAction.context, { mode: ['renew'] });

  const spec = extractMobileA2uiCardSpec(
    {
      id: 'a2ui:card-meituan-2',
      kind: 'a2ui',
      surfaceId: 'card-meituan',
      messages: [
        { createSurface: { surfaceId: 'card-meituan', title: 'Tracking Renewal', root: 'root' } },
        {
          updateComponents: {
            surfaceId: 'card-meituan',
            root: 'root',
            components: [
              { id: 'root', component: 'Column', children: ['field-mode', 'action-confirm'] },
              {
                id: 'field-mode',
                component: 'ChoicePicker',
                label: 'Renewal mode',
                selections: { path: '/fields/mode' },
                options: [{ value: 'renew', label: 'Auto-renew' }],
              },
              {
                id: 'action-confirm',
                component: 'Button',
                label: 'Confirm renewal',
                primary: true,
                action: { name: 'confirm', context: { mode: { path: '/fields/mode' } } },
              },
            ],
          },
        },
      ],
    },
    'Submit',
  );
  const sub = buildMobileA2uiSubmission(spec, spec.actions[0]!, { mode: ['renew'] }, 'en');
  assert.equal(sub.displayText, 'Confirm renewal\nRenewal mode: Auto-renew');
  assert.equal(sub.cardAction.cardTitle, 'Tracking Renewal');
  assert.equal(sub.cardAction.actionLabel, 'Confirm renewal');
  ctrl.dispose();
});

test('resolveScheduleTargetMeta resolves dedicated schedule session ID for background BOT schedules', () => {
  const bots = new Map([['bot-1', { id: 'bot-1', name: 'TrackerBot' }]]);
  const flows = new Map();
  const resolved = resolveScheduleTargetMeta(
    {
      id: 'sched-1',
      version: 1,
      name: 'Daily Check',
      mode: 'bot',
      targetId: 'bot-1',
      enabled: true,
      frequency: 'daily',
      time: '09:00',
    },
    bots,
    flows,
    {
      'bot-1': [
        { id: 'sess-chat', botId: 'bot-1', title: 'Main chat', purpose: 'chat' },
        { id: 'sess-sched-1', botId: 'bot-1', title: 'Daily Check', purpose: 'schedule', purposeRef: 'sched-1' },
      ],
    },
  );
  assert.equal(resolved.deliveryMode, 'background');
  assert.equal(resolved.sessionId, undefined);
  assert.equal(resolved.dedicatedSessionId, 'sess-sched-1');
});

test('DurableOutbox preserves cardAction across persistence, reload, projection, and retry flush', async () => {
  const kv = new Map<string, string>();
  const storage: KeyValueStorage = {
    getItem: async (k) => kv.get(k) ?? null,
    setItem: async (k, v) => {
      kv.set(k, v);
    },
    removeItem: async (k) => {
      kv.delete(k);
    },
  };
  const cardAction: MessageCardActionMeta = {
    version: 1,
    kind: 'a2ui',
    surfaceId: 'card-retry-1',
    sourceComponentId: 'btn-skip',
    actionName: 'skip',
    actionLabel: '跳过',
    cardTitle: '清理过期会话',
  };

  const outbox1 = createDurableOutboxStore({ storage });
  const queued = await outbox1.enqueue({
    hostId: 'h1',
    botId: 'b1',
    sessionId: 's1',
    text: '跳过',
    clientRequestId: 'req-card-1',
    cardAction,
  });
  assert.deepEqual(queued.cardAction, cardAction);
  assert.deepEqual(outboxEntryToChatMessage(queued).cardAction, cardAction);

  // Reload in a fresh outbox instance (simulating app restart / reconnect) and flush.
  const outbox2 = createDurableOutboxStore({ storage });
  await outbox2.loadHost('h1');
  const sentEntries: Array<{ clientRequestId: string; cardAction?: MessageCardActionMeta }> = [];
  const flushRes = await outbox2.flushHost(
    'h1',
    async (entry) => {
      sentEntries.push({ clientRequestId: entry.clientRequestId, cardAction: entry.cardAction });
      return { messageId: 'm1', runId: 'r1', requestId: entry.clientRequestId };
    },
    { language: 'zh-CN' },
  );
  assert.equal(flushRes.sent, 1);
  assert.equal(sentEntries.length, 1);
  assert.equal(sentEntries[0]?.clientRequestId, 'req-card-1');
  assert.deepEqual(sentEntries[0]?.cardAction, cardAction);
});

test('Mobile share text and share projections localize legacy [A2UI Action] messages in zh-CN without JSON', () => {
  const legacySkip = formatA2uiActionMessage('skip', {
    name: 'skip',
    surfaceId: 'card-missing',
    sourceComponentId: 'btn-skip',
    timestamp: '2026-12-15T05:00:00.000Z',
    context: {},
  });
  assert.equal(formatMobileMessageShareText(legacySkip, 'zh-CN'), '跳过');
  assert.equal(formatMobileMessageShareText(legacySkip, 'en'), 'Skip');

  const botProjected = projectMobileBotShareMessages([{ id: 'm1', role: 'user', text: legacySkip, createdAt: 1 }], {
    botName: 'Planner',
    userLabel: '你',
    language: 'zh-CN',
  });
  assert.equal(botProjected[0]?.text, '跳过');

  const groupProjected = projectMobileGroupShareMessages(
    [
      {
        id: 'gm1',
        seq: 1,
        sender: { kind: 'user', displayName: '你' },
        text: legacySkip,
        createdAt: 1,
      },
    ],
    { userLabel: '你', groupName: 'Ops', language: 'zh-CN' },
  );
  assert.equal(groupProjected[0]?.text, '跳过');
});
