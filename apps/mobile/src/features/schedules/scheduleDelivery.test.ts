import assert from 'node:assert/strict';
import test from 'node:test';
import { SCHEDULE_AUTO_SESSION_CAPABILITY } from '@tidehand/remote-protocol';
import { resolveRemoteScheduleSavePayload } from '../../context/remote-app/useFlowAndScheduleActions';
import type { MobileConversationItem } from '../bots/botChatStore';
import {
  AUTO_CREATE_SCHEDULE_SESSION,
  buildVisibleDeliverySessions,
  isScheduleDeliverySubmittable,
  resolveAutoSelectedSessionId,
  resolveHydratedScheduleTarget,
  resolveSavedScheduleDelivery,
  resolveSavedScheduleSessionId,
} from './scheduleDelivery';

test('confirmed unavailable bound session blocks submission once session loading finishes cleanly', () => {
  const existingRule = { targetId: 'bot-1', sessionId: 'sess-deleted' };
  const activeSessions: MobileConversationItem[] = [{ id: 'sess-live', botId: 'bot-1', title: 'Active Chat' }];

  // While loading or on error, preserve existing bound sessionId so edits remain possible offline/cold.
  assert.equal(
    isScheduleDeliverySubmittable({
      mode: 'bot',
      deliveryMode: 'conversation',
      sessionId: 'sess-deleted',
      targetId: 'bot-1',
      activeChatSessions: [],
      isEdit: true,
      existingRule,
      sessionsLoaded: false,
      hasSessionsError: false,
    }),
    true,
  );
  assert.equal(
    isScheduleDeliverySubmittable({
      mode: 'bot',
      deliveryMode: 'conversation',
      sessionId: 'sess-deleted',
      targetId: 'bot-1',
      activeChatSessions: [],
      isEdit: true,
      existingRule,
      sessionsLoaded: true,
      hasSessionsError: true,
    }),
    true,
  );

  // Once loading completes cleanly and confirms `sess-deleted` is unavailable, block submitting the dead sessionId!
  const visible = buildVisibleDeliverySessions({
    activeChatSessions: activeSessions,
    allTargetSessions: activeSessions,
    selectedSessionId: 'sess-deleted',
    isLoading: false,
    hasError: false,
  });
  assert.equal(visible[0]?.id, 'sess-deleted');
  assert.equal(visible[0]?.kind, 'unavailable');

  assert.equal(
    isScheduleDeliverySubmittable({
      mode: 'bot',
      deliveryMode: 'conversation',
      sessionId: 'sess-deleted',
      targetId: 'bot-1',
      activeChatSessions: activeSessions,
      isEdit: true,
      existingRule,
      sessionsLoaded: true,
      hasSessionsError: false,
    }),
    false,
  );
  assert.equal(
    resolveSavedScheduleSessionId({
      mode: 'bot',
      deliveryMode: 'conversation',
      sessionId: 'sess-deleted',
      targetId: 'bot-1',
      activeChatSessions: activeSessions,
      isEdit: true,
      existingRule,
      sessionsLoaded: true,
      hasSessionsError: false,
    }),
    undefined,
  );

  // Picking a valid active session OR switching to background immediately becomes submittable again.
  assert.equal(
    isScheduleDeliverySubmittable({
      mode: 'bot',
      deliveryMode: 'conversation',
      sessionId: 'sess-live',
      targetId: 'bot-1',
      activeChatSessions: activeSessions,
      isEdit: true,
      existingRule,
      sessionsLoaded: true,
      hasSessionsError: false,
    }),
    true,
  );
  assert.equal(
    isScheduleDeliverySubmittable({
      mode: 'bot',
      deliveryMode: 'background',
      sessionId: 'sess-deleted',
      targetId: 'bot-1',
      activeChatSessions: activeSessions,
      isEdit: true,
      existingRule,
      sessionsLoaded: true,
      hasSessionsError: false,
    }),
    true,
  );
});

test('resolveHydratedScheduleTarget auto-picks first available target in new mode when targets hydrate after modal open', () => {
  // Edit mode or already-selected targetId is never overridden.
  assert.equal(
    resolveHydratedScheduleTarget({
      isEdit: true,
      mode: 'bot',
      targetId: '',
      creatableBots: [{ id: 'bot-1' }],
      creatableFlows: [{ id: 'flow-1' }],
    }),
    null,
  );
  assert.equal(
    resolveHydratedScheduleTarget({
      isEdit: false,
      mode: 'bot',
      targetId: 'bot-existing',
      creatableBots: [{ id: 'bot-1' }],
      creatableFlows: [{ id: 'flow-1' }],
    }),
    null,
  );

  // Hydrating bots in bot mode picks first available bot (or matching defaultTarget).
  assert.deepEqual(
    resolveHydratedScheduleTarget({
      isEdit: false,
      mode: 'bot',
      targetId: '',
      creatableBots: [{ id: 'bot-1' }, { id: 'bot-2' }],
      creatableFlows: [],
    }),
    { mode: 'bot', targetId: 'bot-1' },
  );
  assert.deepEqual(
    resolveHydratedScheduleTarget({
      isEdit: false,
      mode: 'bot',
      targetId: '',
      defaultTarget: { mode: 'bot', targetId: 'bot-2' },
      creatableBots: [{ id: 'bot-1' }, { id: 'bot-2' }],
      creatableFlows: [],
    }),
    { mode: 'bot', targetId: 'bot-2' },
  );

  // When unpinned mode has no targets yet and the other mode hydrates first, falls back cleanly.
  assert.deepEqual(
    resolveHydratedScheduleTarget({
      isEdit: false,
      mode: 'bot',
      targetId: '',
      creatableBots: [],
      creatableFlows: [{ id: 'flow-1' }],
    }),
    { mode: 'flow', targetId: 'flow-1' },
  );

  // After user manually switches mode tab (allowModeFallback: false), NEVER snap back to another mode
  // or redirect via a cross-mode defaultTarget when the selected mode has an empty target list.
  assert.equal(
    resolveHydratedScheduleTarget({
      isEdit: false,
      mode: 'flow',
      targetId: '',
      defaultTarget: { mode: 'bot', targetId: 'bot-1' },
      creatableBots: [{ id: 'bot-1' }],
      creatableFlows: [],
      allowModeFallback: false,
    }),
    null,
  );
  // If a target later arrives in the user's manually selected mode, still hydrate it cleanly.
  assert.deepEqual(
    resolveHydratedScheduleTarget({
      isEdit: false,
      mode: 'flow',
      targetId: '',
      defaultTarget: { mode: 'bot', targetId: 'bot-1' },
      creatableBots: [{ id: 'bot-1' }],
      creatableFlows: [{ id: 'flow-arrived' }],
      allowModeFallback: false,
    }),
    { mode: 'flow', targetId: 'flow-arrived' },
  );
});

test('auto-create conversation sentinel enables zero-friction saving when BOT has no active chats and never leaks as a raw sessionId', () => {
  // Empty active list once cleanly loaded -> auto-selects AUTO_CREATE_SCHEDULE_SESSION.
  assert.equal(
    resolveAutoSelectedSessionId([], '', undefined, { sessionsLoaded: true, hasSessionsError: false }),
    AUTO_CREATE_SCHEDULE_SESSION,
  );
  // While loading or errored, do not misclassify empty cache as zero sessions.
  assert.equal(resolveAutoSelectedSessionId([], '', undefined, { sessionsLoaded: false, hasSessionsError: false }), '');
  assert.equal(resolveAutoSelectedSessionId([], '', undefined, { sessionsLoaded: true, hasSessionsError: true }), '');

  // Confirmed unavailable bound session when BOT has 0 active chats -> auto-transitions to AUTO_CREATE_SCHEDULE_SESSION.
  assert.equal(
    resolveAutoSelectedSessionId([], 'sess-deleted', undefined, {
      sessionsLoaded: true,
      hasSessionsError: false,
      replaceUnavailableWhenEmpty: true,
    }),
    AUTO_CREATE_SCHEDULE_SESSION,
  );

  // Confirmed unavailable bound session when BOT has other active chats -> preserves dead id until user picks active or auto-create.
  const active: MobileConversationItem[] = [{ id: 'sess-1', botId: 'bot-1', title: 'Main Chat' }];
  assert.equal(
    resolveAutoSelectedSessionId(active, 'sess-deleted', undefined, {
      sessionsLoaded: true,
      hasSessionsError: false,
      replaceUnavailableWhenEmpty: true,
    }),
    'sess-deleted',
  );

  // Visible options append auto_create chip cleanly and never classify the sentinel as unavailable.
  const visibleEmpty = buildVisibleDeliverySessions({
    activeChatSessions: [],
    allTargetSessions: [],
    selectedSessionId: AUTO_CREATE_SCHEDULE_SESSION,
    isLoading: false,
    hasError: false,
    includeAutoCreate: true,
  });
  assert.deepEqual(visibleEmpty, [{ id: AUTO_CREATE_SCHEDULE_SESSION, kind: 'auto_create' }]);

  const visibleWithActive = buildVisibleDeliverySessions({
    activeChatSessions: active,
    allTargetSessions: active,
    selectedSessionId: 'sess-1',
    isLoading: false,
    hasError: false,
    includeAutoCreate: true,
  });
  assert.deepEqual(
    visibleWithActive.map((opt) => ({ id: opt.id, kind: opt.kind })),
    [
      { id: 'sess-1', kind: 'active' },
      { id: AUTO_CREATE_SCHEDULE_SESSION, kind: 'auto_create' },
    ],
  );

  // Delivery validation and payload resolution: submittable = true, sessionId = undefined, autoCreateSession = true.
  const params = {
    mode: 'bot' as const,
    deliveryMode: 'conversation' as const,
    sessionId: AUTO_CREATE_SCHEDULE_SESSION,
    targetId: 'bot-1',
    activeChatSessions: [],
    isEdit: false,
    sessionsLoaded: true,
    hasSessionsError: false,
  };
  assert.equal(isScheduleDeliverySubmittable(params), true);
  assert.equal(resolveSavedScheduleSessionId(params), undefined);
  assert.deepEqual(resolveSavedScheduleDelivery(params), { autoCreateSession: true });

  // Flow schedules never emit autoCreateSession.
  assert.deepEqual(resolveSavedScheduleDelivery({ ...params, mode: 'flow' }), {});
});

test('resolveRemoteScheduleSavePayload passes autoCreateSession to capable hosts and creates conversation on legacy hosts', async () => {
  const createdCalls: Array<{ botId: string; title?: string }> = [];
  const createBotConversation = async (botId: string, title?: string): Promise<MobileConversationItem> => {
    createdCalls.push({ botId, title });
    return { id: 'sess-legacy-mobile', botId, title: title ?? 'New conversation' };
  };

  const baseInput = {
    name: 'Daily Reading',
    mode: 'bot',
    targetId: 'bot-1',
    autoCreateSession: true,
    instruction: 'Read a poem',
  };

  // 1. Modern host with SCHEDULE_AUTO_SESSION_CAPABILITY -> single atomic RPC with autoCreateSession: true.
  const modernPayload = await resolveRemoteScheduleSavePayload({
    input: baseInput,
    hostCapabilities: new Set(['mobile-manage-v1', SCHEDULE_AUTO_SESSION_CAPABILITY]),
    createBotConversation,
  });
  assert.equal(modernPayload.autoCreateSession, true);
  assert.equal(modernPayload.sessionId, undefined);
  assert.equal(createdCalls.length, 0);

  // 2. Legacy host without capability -> creates conversation first, strips autoCreateSession, attaches sessionId.
  const legacyPayload = await resolveRemoteScheduleSavePayload({
    input: baseInput,
    hostCapabilities: new Set(['mobile-manage-v1']),
    createBotConversation,
  });
  assert.equal(legacyPayload.sessionId, 'sess-legacy-mobile');
  assert.equal('autoCreateSession' in legacyPayload, false);
  assert.deepEqual(createdCalls, [{ botId: 'bot-1', title: 'Daily Reading' }]);

  // 3. Explicit active-RPC supportsAutoSession takes precedence over stale cached hostCapabilities.
  createdCalls.length = 0;
  const activeRpcFalse = await resolveRemoteScheduleSavePayload({
    input: baseInput,
    supportsAutoSession: false,
    hostCapabilities: new Set(['mobile-manage-v1', SCHEDULE_AUTO_SESSION_CAPABILITY]),
    createBotConversation,
  });
  assert.equal(activeRpcFalse.sessionId, 'sess-legacy-mobile');
  assert.equal(createdCalls.length, 1);

  createdCalls.length = 0;
  const activeRpcTrue = await resolveRemoteScheduleSavePayload({
    input: baseInput,
    supportsAutoSession: true,
    hostCapabilities: new Set(['mobile-manage-v1']),
    createBotConversation,
  });
  assert.equal(activeRpcTrue.autoCreateSession, true);
  assert.equal(createdCalls.length, 0);
});
