import assert from 'node:assert/strict';
import test from 'node:test';
import { LEGACY_DEFAULT_SESSION_SENTINEL } from '@tidehand/remote-protocol';
import { buildSessionsRoute, parseSessionsRoute, resolveContextAwareSessionRoute } from './sessions-routing';

test('sessions-routing builds and parses bot, group, project, and legacy fallback session routes', () => {
  const botPath = buildSessionsRoute({ kind: 'bot', entityId: 'bot-1', sessionId: 'sess-1' });
  assert.equal(botPath, 'sessions/bot/bot-1/sess-1');
  assert.deepEqual(parseSessionsRoute(botPath.split('/')), {
    kind: 'bot',
    botId: 'bot-1',
    sessionId: 'sess-1',
  });

  const groupPath = buildSessionsRoute({ kind: 'group', entityId: 'gc-1', sessionId: 'gs-1' });
  assert.equal(groupPath, 'sessions/group/gc-1/gs-1');
  assert.deepEqual(parseSessionsRoute(groupPath.split('/')), {
    kind: 'group',
    groupId: 'gc-1',
    sessionId: 'gs-1',
  });

  const projBotPath = buildSessionsRoute({
    kind: 'bot',
    entityId: 'bot-1',
    sessionId: 'sess-2',
    projectId: 'proj-tidehand',
  });
  assert.equal(projBotPath, 'sessions/project/proj-tidehand/bot/bot-1/sess-2');
  assert.deepEqual(parseSessionsRoute(projBotPath.split('/')), {
    kind: 'bot',
    projectId: 'proj-tidehand',
    botId: 'bot-1',
    sessionId: 'sess-2',
  });

  // Legacy fallback rows without real session IDs open the entity route cleanly
  assert.equal(
    buildSessionsRoute({
      kind: 'bot',
      entityId: 'bot-1',
      sessionId: LEGACY_DEFAULT_SESSION_SENTINEL,
      isLegacyEntityFallback: true,
    }),
    'bots/bot-1',
  );

  // Context-aware session route stays inside `#/sessions/...` when currently in Sessions tab
  assert.equal(
    resolveContextAwareSessionRoute('bot', 'bot-1', 'sess-9', '#/sessions/bot/bot-1/sess-1'),
    'sessions/bot/bot-1/sess-9',
  );
  assert.equal(
    resolveContextAwareSessionRoute('bot', 'bot-1', 'sess-9', '#/sessions/project/proj-1/bot/bot-1/sess-1'),
    'sessions/project/proj-1/bot/bot-1/sess-9',
  );
  assert.equal(resolveContextAwareSessionRoute('bot', 'bot-1', 'sess-9', '#/bots/bot-1/sess-1'), 'bots/bot-1/sess-9');

  assert.deepEqual(parseSessionsRoute(['sessions']), { kind: 'empty' });
  assert.deepEqual(parseSessionsRoute(['bots', 'bot-1']), { kind: 'empty' });
});
