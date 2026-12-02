import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCalendarIcsContent,
  buildSafeMapsUrl,
  normalizeMobileActionCard,
  resolveReminderTriggerDate,
  type MobileActionCardBlock,
} from '@tidehand/remote-protocol';
import type { Execution, UiBlock } from '../../shared/host';
import { compileMobileActionsCard, executeOfferMobileActions, OFFER_MOBILE_ACTIONS_SPEC } from './mobile-action-tools';

test('mobile-actions protocol validates allowlisted actions, rejects invalid inputs, and generates safe Maps/ICS payloads', () => {
  const valid = normalizeMobileActionCard({
    id: 'mobile-actions:1',
    kind: 'mobile_actions',
    title: 'Coffee & Evening Plan',
    description: 'Tap any item to run it on your phone.',
    actions: [
      {
        id: 'nav-1',
        kind: 'open_maps',
        label: 'Navigate to Metal Hands',
        query: 'Metal Hands Yongkang Road',
        latitude: 31.211,
        longitude: 121.456,
      },
      {
        id: 'cal-1',
        kind: 'add_calendar_event',
        label: 'Add to Calendar',
        title: 'Coffee catch-up, Xuhui',
        startAt: '2026-12-03T10:00:00.000Z',
        endAt: '2026-12-03T11:00:00.000Z',
        location: 'Yongkang Road, Shanghai',
        notes: 'Bring umbrella;\nReview Q1 notes',
      },
      {
        id: 'rem-1',
        kind: 'schedule_local_reminder',
        label: 'Remind in 20m',
        title: 'Take umbrella',
        body: 'Rain expected after 8pm',
        delayMinutes: 20,
      },
      {
        id: 'share-1',
        kind: 'share_text',
        label: 'Share plan',
        title: 'Tonight',
        text: 'Meet at Metal Hands at 6pm!',
      },
    ],
  });
  assert.ok(valid);
  assert.equal(valid.actions.length, 4);

  // Maps URL generation across iOS, Android, Web
  const mapsAct = valid.actions[0]!;
  assert.equal(mapsAct.kind, 'open_maps');
  assert.equal(buildSafeMapsUrl(mapsAct, 'ios'), 'maps://?q=Metal%20Hands%20Yongkang%20Road&ll=31.211,121.456');
  assert.equal(
    buildSafeMapsUrl(mapsAct, 'android'),
    'geo:31.211,121.456?q=31.211,121.456(Metal%20Hands%20Yongkang%20Road)',
  );
  assert.equal(
    buildSafeMapsUrl(mapsAct, 'web'),
    'https://maps.apple.com/?q=Metal%20Hands%20Yongkang%20Road&ll=31.211,121.456',
  );

  // RFC 5545 ICS generation escapes commas, semicolons, and newlines
  const calAct = valid.actions[1]!;
  assert.equal(calAct.kind, 'add_calendar_event');
  const ics = buildCalendarIcsContent(calAct, 'test-uid');
  assert.match(ics, /BEGIN:VCALENDAR/);
  assert.match(ics, /SUMMARY:Coffee catch-up\\, Xuhui/);
  assert.match(ics, /DESCRIPTION:Bring umbrella\\;\\nReview Q1 notes/);
  assert.match(ics, /END:VCALENDAR/);

  // Reminder date resolution
  const remAct = valid.actions[2]!;
  assert.equal(remAct.kind, 'schedule_local_reminder');
  const nowMs = Date.parse('2026-12-02T10:00:00.000Z');
  const trigger = resolveReminderTriggerDate(remAct, nowMs);
  assert.equal(trigger?.toISOString(), '2026-12-02T10:20:00.000Z');
  assert.equal(resolveReminderTriggerDate({ triggerAt: '2026-12-01T00:00:00.000Z' }, nowMs), null);

  // Invalid cases rejected
  assert.equal(
    normalizeMobileActionCard({
      id: 'bad-kind',
      kind: 'mobile_actions',
      title: 'Bad',
      actions: [{ kind: 'run_shell', label: 'Hack', command: 'rm -rf /' }],
    }),
    null,
  );
  assert.equal(
    normalizeMobileActionCard({
      id: 'bad-calendar',
      kind: 'mobile_actions',
      title: 'Bad Cal',
      actions: [
        {
          kind: 'add_calendar_event',
          label: 'Add',
          title: 'Backwards',
          startAt: '2026-12-03T11:00:00.000Z',
          endAt: '2026-12-03T10:00:00.000Z',
        },
      ],
    }),
    null,
  );
  assert.equal(
    normalizeMobileActionCard({
      id: 'half-coords',
      kind: 'mobile_actions',
      title: 'Half Coords',
      actions: [{ kind: 'open_maps', label: 'Go', query: 'Cafe', latitude: 31.2 }],
    }),
    null,
  );
});

test('offer_mobile_actions stays deferred, records MobileActionCardBlock on BOT turns, and blocks schedule turns', () => {
  assert.equal(OFFER_MOBILE_ACTIONS_SPEC.exposure, 'deferred');

  const recorded: UiBlock[] = [];
  let intentCalled = false;
  const botExec = {
    run: {
      id: 'run-p1-1',
      request: {
        executor: { kind: 'bot', id: 'bot-1' },
        trigger: 'bot_message',
        target: { sessionId: 'sess-1' },
      },
    },
    recordUiBlock: (block: UiBlock) => recorded.push(block),
  } as unknown as Execution;

  const result = executeOfferMobileActions({
    execution: botExec,
    intent: () => {
      intentCalled = true;
    },
    input: {
      title: 'Quick actions',
      actions: [{ kind: 'open_maps', label: 'Navigate', query: 'Shanghai Museum' }],
    },
  });

  assert.equal(intentCalled, true);
  assert.equal(result.ok, true);
  assert.equal(result.actionCount, 1);
  assert.equal(recorded.length, 1);
  const block = recorded[0] as MobileActionCardBlock;
  assert.equal(block.kind, 'mobile_actions');
  assert.equal(block.actions[0]!.kind, 'open_maps');

  assert.throws(
    () =>
      compileMobileActionsCard({
        title: 'Missing trigger',
        actions: [{ kind: 'schedule_local_reminder', label: 'Remind', title: 'No time' }],
      }),
    (err: { code?: string }) => err.code === 'INVALID_FIELD',
  );

  const scheduleExec = {
    run: {
      id: 'run-sched-1',
      request: {
        executor: { kind: 'bot', id: 'bot-1' },
        trigger: 'schedule',
        target: { sessionId: 'sess-1' },
      },
    },
  } as unknown as Execution;

  assert.throws(
    () =>
      executeOfferMobileActions({
        execution: scheduleExec,
        intent: () => {},
        input: {
          title: 'Quick actions',
          actions: [{ kind: 'share_text', label: 'Share', text: 'Hello' }],
        },
      }),
    (err: { code?: string }) => err.code === 'TOOL_NOT_AVAILABLE',
  );

  // External IM channel turns must NOT emit mobile_actions cards.
  const externalChannelExec = {
    run: {
      id: 'run-ext-1',
      request: {
        executor: { kind: 'bot', id: 'bot-1' },
        trigger: 'bot_message',
        origin: { kind: 'channel', channelId: 'feishu-1', chatType: 'p2p' },
        target: { sessionId: 'sess-1' },
      },
    },
  } as unknown as Execution;
  assert.throws(
    () =>
      executeOfferMobileActions({
        execution: externalChannelExec,
        intent: () => {},
        input: {
          title: 'Quick actions',
          actions: [{ kind: 'share_text', label: 'Share', text: 'Hello' }],
        },
      }),
    (err: { code?: string }) => err.code === 'TOOL_NOT_AVAILABLE',
  );
});

test('CR regressions: ICS bare CR escaping, UTF-8 byte budget, Android geo parenthesis encoding, and reminder window clamping', () => {
  // 1. Bare `\r` RFC 5545 property injection must be neutralized.
  const ics = buildCalendarIcsContent(
    {
      id: 'cal-inject',
      kind: 'add_calendar_event',
      label: 'Add',
      title: 'Meeting\rATTACH:https://evil.example/payload.exe\u0007',
      startAt: '2026-12-03T10:00:00.000Z',
      endAt: '2026-12-03T11:00:00.000Z',
    },
    'uid-inject',
  );
  assert.equal(ics.includes('\rATTACH:'), false);
  assert.equal(ics.includes('\u0007'), false);
  assert.match(ics, /SUMMARY:Meeting\\nATTACH:https:\/\/evil\.example\/payload\.exe/);

  // 2. UTF-8 byte budget must reject multi-byte payloads whose UTF-16 length <= 8192 but UTF-8 > 8192 bytes.
  const cjkChunk = '\u4e2d'.repeat(1_200);
  const oversized = normalizeMobileActionCard({
    id: 'utf8-overflow',
    kind: 'mobile_actions',
    title: 'UTF-8 budget test',
    actions: [
      { id: 's1', kind: 'share_text', label: 'S1', text: cjkChunk },
      { id: 's2', kind: 'share_text', label: 'S2', text: cjkChunk },
      { id: 's3', kind: 'share_text', label: 'S3', text: cjkChunk },
    ],
  });
  assert.equal(oversized, null);

  // 3. Android geo: URL escapes parentheses & google_web fallback uses Google Maps; invalid coords are dropped.
  assert.equal(
    buildSafeMapsUrl({ query: 'Starbucks (Xuhui)', latitude: 31.211, longitude: 121.456 }, 'android'),
    'geo:31.211,121.456?q=31.211,121.456(Starbucks%20%28Xuhui%29)',
  );
  assert.equal(
    buildSafeMapsUrl({ query: 'Starbucks (Xuhui)', latitude: 31.211, longitude: 121.456 }, 'google_web'),
    'https://www.google.com/maps/search/?api=1&query=31.211,121.456',
  );
  assert.equal(
    buildSafeMapsUrl({ query: 'Safe place', latitude: Number.NaN, longitude: 999 }, 'web'),
    'https://maps.apple.com/?q=Safe%20place',
  );

  // 4. Reminder window strictly enforces (now, now + 30d] and clamps <5s ahead to 5s.
  const nowMs = Date.parse('2026-12-02T10:00:00.000Z');
  const clamped = resolveReminderTriggerDate({ triggerAt: '2026-12-02T10:00:01.000Z' }, nowMs);
  assert.equal(clamped?.toISOString(), '2026-12-02T10:00:05.000Z');
  assert.equal(resolveReminderTriggerDate({ triggerAt: '2099-01-01T00:00:00.000Z' }, nowMs), null);
  assert.throws(
    () =>
      compileMobileActionsCard(
        {
          title: 'Expired reminder',
          actions: [
            { kind: 'schedule_local_reminder', label: 'Remind', title: 'Old', triggerAt: '2020-01-01T00:00:00.000Z' },
          ],
        },
        nowMs,
      ),
    (err: { code?: string }) => err.code === 'INVALID_FIELD',
  );
  assert.throws(
    () =>
      compileMobileActionsCard(
        {
          title: 'Far future reminder',
          actions: [
            { kind: 'schedule_local_reminder', label: 'Remind', title: 'Far', triggerAt: '2099-01-01T00:00:00.000Z' },
          ],
        },
        nowMs,
      ),
    (err: { code?: string }) => err.code === 'INVALID_FIELD',
  );
});
