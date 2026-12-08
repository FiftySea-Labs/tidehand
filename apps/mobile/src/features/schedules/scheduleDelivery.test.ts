import assert from 'node:assert/strict';
import test from 'node:test';
import type { MobileConversationItem } from '../bots/botChatStore';
import {
  buildVisibleDeliverySessions,
  isScheduleDeliverySubmittable,
  resolveHydratedScheduleTarget,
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
