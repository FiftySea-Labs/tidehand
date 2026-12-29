import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSessionsRoute, parseSessionsRoute } from './sessions-routing';

test('sessions-routing builds and parses bot, group, and project-scoped session routes', () => {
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

  assert.deepEqual(parseSessionsRoute(['sessions']), { kind: 'empty' });
  assert.deepEqual(parseSessionsRoute(['bots', 'bot-1']), { kind: 'empty' });
});
