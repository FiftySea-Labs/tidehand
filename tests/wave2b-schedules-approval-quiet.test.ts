import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  APPROVAL_RUN_SCOPE_CAPABILITY,
  groupConsecutiveAutomatedMessages,
  isQuietNoUpdateText,
  SCHEDULE_END_TIME_CAPABILITY,
  shouldHoldQuietStreamingStart,
} from '@tidehand/remote-protocol';
import { executeScheduleComplete } from '../src/main/domains/schedule-complete-tool';
import {
  deleteOwnerFileHistory,
  deleteSessionFileHistory,
  recordSessionFileHistory,
  resolveSessionFilePath,
} from '../src/main/domains/session-file-history';
import {
  cleanupExpiredSchedules,
  collectUnrecoveredBadScheduleOccurrences,
  resolveValidatedScheduleEndAt,
} from '../src/main/schedules/end-time-and-cleanup';
import { createScheduler } from '../src/main/schedules/index';
import { openWorkspace } from '../src/main/storage/sqlite';
import { createApprovalService } from '../src/main/tools/approval-service';
import { HostError, type Data, type Execution, type Run } from '../src/shared/host';

describe('Wave 2B: temporary schedule endAt, schedule_complete, 7d cleanup & recovery alert clearing', () => {
  it('enforces endAt human-vs-agent ratchet, auto-deactivates at endAt with idempotent zero-LLM notice, and supports schedule_complete', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-wave2b-sched-'));
    try {
      const store = openWorkspace(dir);
      try {
        let clock = Date.UTC(2026, 11, 21, 10, 0, 0);
        store.put('bots', { id: 'bot-1', name: 'Monitor', version: 1 });
        store.put('bot_sessions', { id: 'sess-1', botId: 'bot-1', title: 'Watch', version: 1 });

        const invalidated: string[] = [];
        const fakeRuntime = {
          runs: { start: () => ({ id: 'run-x', status: 'queued' }) },
          permitsReadOnlyCatchUp: () => true,
          isBusy: () => false,
          invalidateSchedule: (id: string) => invalidated.push(id),
          expire: () => {},
        } as never;
        const fakeDomains = {
          ensureSession: () => 'sess-1',
        } as never;

        const scheduler = createScheduler(store, fakeRuntime, fakeDomains, () => clock);

        // 1. Past endAt is rejected.
        assert.throws(
          () =>
            scheduler.handlers['schedules.save']!({
              name: 'Short check',
              mode: 'bot',
              targetId: 'bot-1',
              sessionId: 'sess-1',
              instruction: 'Check metrics',
              frequency: 'interval',
              intervalMinutes: 30,
              timeZone: 'UTC',
              endAt: clock - 1_000,
            }),
          (err: unknown) => err instanceof HostError && err.code === 'SCHEDULE_END_TIME_PAST',
        );

        // 2. Valid future endAt succeeds.
        const endAt = clock + 45 * 60_000;
        const saved = scheduler.handlers['schedules.save']!({
          name: 'Deploy watch',
          mode: 'bot',
          targetId: 'bot-1',
          sessionId: 'sess-1',
          instruction: 'Check deploy health',
          frequency: 'interval',
          intervalMinutes: 30,
          timeZone: 'UTC',
          endAt,
        }) as { id: string; endAt: number; enabled: boolean; version: number };
        assert.equal(saved.endAt, endAt);
        assert.equal(saved.enabled, true);

        // 2b. schedules.preview respects endAt and omits slots at or after endAt.
        const previewLimited = scheduler.handlers['schedules.preview']!({
          frequency: 'interval',
          intervalMinutes: 30,
          timeZone: 'UTC',
          endAt,
        }) as { nextAt?: number; next: number[] };
        assert.equal(previewLimited.next.length, 1);
        assert.ok(previewLimited.next[0]! < endAt);
        const previewExhausted = scheduler.handlers['schedules.preview']!({
          frequency: 'interval',
          intervalMinutes: 30,
          timeZone: 'UTC',
          endAt: clock + 10 * 60_000,
        }) as { nextAt?: number; next: number[] };
        assert.equal(previewExhausted.next.length, 0);
        assert.equal(previewExhausted.nextAt, undefined);

        // 3. Agent ratchet: may shorten, may NOT extend or remove or convert to once.
        assert.equal(
          resolveValidatedScheduleEndAt({
            rawEndAt: endAt - 5 * 60_000,
            frequency: 'interval',
            previous: { endAt, frequency: 'interval' },
            isAgentCaller: true,
            nowMs: clock,
          }),
          endAt - 5 * 60_000,
        );
        assert.throws(
          () =>
            resolveValidatedScheduleEndAt({
              rawEndAt: endAt + 60_000,
              frequency: 'interval',
              previous: { endAt, frequency: 'interval' },
              isAgentCaller: true,
              nowMs: clock,
            }),
          (err: unknown) => err instanceof HostError && err.code === 'FORBIDDEN',
        );
        assert.throws(
          () =>
            resolveValidatedScheduleEndAt({
              rawEndAt: null,
              frequency: 'interval',
              previous: { endAt, frequency: 'interval' },
              isAgentCaller: true,
              nowMs: clock,
            }),
          (err: unknown) => err instanceof HostError && err.code === 'FORBIDDEN',
        );

        // 4. Advance clock past endAt -> reconcile deactivates rule and posts exactly 1 zero-LLM closure notice.
        clock = endAt + 60_000;
        scheduler.reconcile(false);
        const afterEnd = store.get<{
          enabled: boolean;
          endedAt?: number;
          endedReason?: string;
          endNoticePostedAt?: number;
        }>('schedules', saved.id)!;
        assert.equal(afterEnd.enabled, false);
        assert.equal(afterEnd.endedReason, 'end_time_reached');
        assert.ok(afterEnd.endedAt);
        assert.ok(afterEnd.endNoticePostedAt);
        assert.ok(invalidated.includes(saved.id));

        const notices = store
          .list<{ sessionId?: string; text?: string }>('messages')
          .filter((m) => m.sessionId === 'sess-1');
        assert.equal(notices.length, 1);
        assert.ok(notices[0]?.text?.includes('Deploy watch'));

        // Reconcile again -> strictly idempotent (still 1 notice, no missed slots recorded after endAt).
        scheduler.reconcile(true);
        assert.equal(store.list('messages').length, 1);
        assert.equal(store.list('schedule_occurrences').length, 0);

        // 5. schedule_complete stops a second active schedule cleanly.
        const saved2 = scheduler.handlers['schedules.save']!({
          name: 'Release watcher',
          mode: 'bot',
          targetId: 'bot-1',
          sessionId: 'sess-1',
          instruction: 'Watch release tag',
          frequency: 'interval',
          intervalMinutes: 15,
          timeZone: 'UTC',
        }) as { id: string };
        const fakeRun = {
          id: 'run-comp',
          request: {
            executor: { kind: 'bot', id: 'bot-1' },
            trigger: 'schedule',
            target: { sessionId: 'sess-1' },
            origin: { scheduleId: saved2.id },
          },
        } as unknown as Run;
        const compRes = executeScheduleComplete({
          store,
          run: fakeRun,
          scheduleId: saved2.id,
          summary: 'Release v1.2 is live; watcher stopped.',
          nowMs: clock + 1000,
        });
        assert.equal(compRes.completed, true);
        assert.equal(compRes.endedReason, 'completed_by_agent');
        assert.equal(store.get<{ enabled: boolean }>('schedules', saved2.id)?.enabled, false);

        // 6. Archived schedule rules and their conversations/messages are preserved permanently (never auto-deleted after 7d).
        const eightDaysLater = clock + 8 * 24 * 60 * 60_000;
        const cleanRes = cleanupExpiredSchedules(store, { nowMs: eightDaysLater });
        assert.equal(cleanRes.deletedSchedules, 0);
        const archivedRule = store.get<{ archived?: boolean; deleted?: boolean }>('schedules', saved.id);
        assert.equal(archivedRule?.archived, true);
        assert.equal(archivedRule?.deleted, undefined);
        assert.ok(store.get('bot_sessions', 'sess-1'), 'Bound session must be preserved');
        assert.equal(store.list('messages').length, 2, 'Messages must never be deleted by schedule cleanup');
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-clears 24h schedule failure alerts after a strictly newer healthy run or successful schedule_trial', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-wave2b-recover-'));
    try {
      const store = openWorkspace(dir);
      try {
        const now = Date.UTC(2026, 11, 21, 14, 0, 0);
        const cutoff = now - 24 * 60 * 60_000;
        store.put('runs', { id: 'run-trial-ok', status: 'succeeded', request: { trigger: 'schedule_trial' } });
        store.put('schedule_occurrences', {
          id: 'occ-bad',
          scheduleId: 'sched-a',
          status: 'blocked',
          reason: 'MODEL_AUTH_FAILED',
          scheduledForUtc: now - 3_600_000,
        });

        // Before recovery: alert is active.
        assert.equal(collectUnrecoveredBadScheduleOccurrences(store, cutoff).has('sched-a'), true);

        // Contention skip (`PREVIOUS_RUN_ACTIVE`) must NOT clear the alert.
        store.put('schedule_occurrences', {
          id: 'occ-skip-busy',
          scheduleId: 'sched-a',
          status: 'skipped',
          reason: 'PREVIOUS_RUN_ACTIVE',
          scheduledForUtc: now - 1_800_000,
        });
        assert.equal(collectUnrecoveredBadScheduleOccurrences(store, cutoff).has('sched-a'), true);

        // Strictly newer successful manual trial clears the alert!
        store.put('schedule_occurrences', {
          id: 'occ-trial-ok',
          scheduleId: 'sched-a',
          trigger: 'schedule_trial',
          status: 'claimed',
          runId: 'run-trial-ok',
          actualStartedAt: now - 60_000,
          scheduledForUtc: now - 60_000,
        });
        assert.equal(collectUnrecoveredBadScheduleOccurrences(store, cutoff).has('sched-a'), false);
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Wave 2B: run-scoped approval (allow_for_run / rememberForRun)', () => {
  it('caches host-issued scope keys for the current run only, clears on run settle, and excludes high-risk/destructive calls', async () => {
    assert.equal(SCHEDULE_END_TIME_CAPABILITY, 'schedule-end-time-v1');
    assert.equal(APPROVAL_RUN_SCOPE_CAPABILITY, 'approval-run-scope-v1');
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-wave2b-run-approval-'));
    try {
      const store = openWorkspace(dir);
      try {
        store.put('bots', { id: 'bot-1', name: 'Helper', permissionPolicy: 'ask', version: 1 });
        const service = createApprovalService({
          store,
          mcp: { find: () => undefined },
          resolveRunPolicy: () => undefined,
          enforceLive: () => {},
        });

        let askCount = 0;
        let lastPayload: Data | undefined;
        const makeExec = (runId: string): Execution =>
          ({
            run: {
              id: runId,
              status: 'running',
              request: {
                executor: { kind: 'bot', id: 'bot-1' },
                target: { sessionId: 'sess-1' },
                trigger: 'bot_message',
              },
            },
            signal: new AbortController().signal,
            ask: async (_kind: string, payload: Data) => {
              askCount += 1;
              lastPayload = payload;
              return { decision: 'allow', rememberForRun: true };
            },
          }) as unknown as Execution;

        const exec1 = makeExec('run-1');
        // 1. First medium-risk call with a host-issued scoped key prompts with runApprovalEligible=true.
        await service.approve(exec1, 'http_request', { url: 'https://example.com' }, undefined, {
          riskLevel: 'medium',
          sessionScopeKey: 'http:example.com',
        });
        assert.equal(askCount, 1);
        assert.equal(lastPayload?.runApprovalEligible, true);
        assert.equal(lastPayload?.runScopeKey, 'http:example.com');

        // 2. Second identical scoped call in SAME run hits run cache (no prompt!).
        await service.approve(exec1, 'http_request', { url: 'https://example.com/2' }, undefined, {
          riskLevel: 'medium',
          sessionScopeKey: 'http:example.com',
        });
        assert.equal(askCount, 1);

        // 3. Different run does NOT inherit run-1's cache.
        const exec2 = makeExec('run-2');
        await service.approve(exec2, 'http_request', { url: 'https://example.com' }, undefined, {
          riskLevel: 'medium',
          sessionScopeKey: 'http:example.com',
        });
        assert.equal(askCount, 2);

        // 4. Clearing run-1 removes its cache cleanly.
        assert.equal(service.clearRunApprovals('run-1').cleared, 1);
        await service.approve(exec1, 'http_request', { url: 'https://example.com' }, undefined, {
          riskLevel: 'medium',
          sessionScopeKey: 'http:example.com',
        });
        assert.equal(askCount, 3);

        // 5. Destructive / high-risk calls MUST NOT expose runApprovalEligible and MUST NEVER cache.
        await service.approve(exec1, 'delete_thing', { id: 'x' }, undefined, { destructive: true, riskLevel: 'high' });
        assert.equal(askCount, 4);
        assert.equal(lastPayload?.runApprovalEligible, undefined);
        await service.approve(exec1, 'delete_thing', { id: 'y' }, undefined, { destructive: true, riskLevel: 'high' });
        assert.equal(askCount, 5);
      } finally {
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Wave 2B: quiet-run variant detection, L1 automated grouping & persistent session_file_history', () => {
  it('recognizes bracketed/comment quiet markers without false-matching prose and collapses consecutive automated replies', () => {
    assert.equal(isQuietNoUpdateText('[[no-update]]', false), true);
    assert.equal(isQuietNoUpdateText('[NO_UPDATE]', false), false);
    assert.equal(isQuietNoUpdateText('[NO_UPDATE]', true), true);
    assert.equal(isQuietNoUpdateText('(silent)', true), true);
    assert.equal(isQuietNoUpdateText('<!-- routine_no_update -->', true), true);
    assert.equal(isQuietNoUpdateText('No reply.', true), false);
    assert.equal(isQuietNoUpdateText('Nothing to report today.', true), false);
    assert.equal(shouldHoldQuietStreamingStart('[NO_'), true);
    assert.equal(shouldHoldQuietStreamingStart('Normal response starts immediately'), false);

    const grouped = groupConsecutiveAutomatedMessages([
      { id: 'u1', role: 'user', createdAt: 1 },
      { id: 'a1', role: 'assistant', trigger: { kind: 'schedule', label: 'Digest' }, createdAt: 10 },
      { id: 'a2', role: 'assistant', trigger: { kind: 'schedule', label: 'Digest' }, createdAt: 20 },
      { id: 'a3', role: 'assistant', trigger: { kind: 'schedule', label: 'Digest' }, createdAt: 30 },
    ]);
    assert.equal(grouped.length, 3);
    assert.equal(grouped[0]?.kind, 'message');
    assert.equal(grouped[1]?.kind, 'automated_collapsed_group');
    if (grouped[1]?.kind === 'automated_collapsed_group') {
      assert.deepEqual(
        grouped[1].messages.map((m) => m.id),
        ['a1', 'a2'],
      );
    }
    assert.equal(grouped[2]?.kind, 'message');
    if (grouped[2]?.kind === 'message') {
      assert.equal(grouped[2].message.id, 'a3');
    }
  });

  it('persists session_file_history across restarts, enforces excludedSubdirs, and cascades deletes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-wave2b-filehist-'));
    const ws = join(dir, 'workspace');
    mkdirSync(join(ws, 'docs', 'nested'), { recursive: true });
    mkdirSync(join(ws, 'private'), { recursive: true });
    writeFileSync(join(ws, 'docs', 'nested', 'roadmap.md'), '# Roadmap');
    writeFileSync(join(ws, 'private', 'secret.md'), '# Secret');

    try {
      const store = openWorkspace(dir);
      try {
        recordSessionFileHistory(store, {
          sessionId: 'sess-1',
          ownerKind: 'bot',
          ownerId: 'bot-1',
          filePaths: ['docs/nested/roadmap.md', 'private/secret.md'],
          folderPaths: ['docs/nested'],
        });
      } finally {
        store.close();
      }

      // Reopen DB -> resolves bare filename from persisted session history and blocks excludedSubdirs.
      const reopened = openWorkspace(dir);
      try {
        const hit = resolveSessionFilePath(reopened, {
          workspaceRoot: ws,
          ownerKind: 'bot',
          ownerId: 'bot-1',
          sessionId: 'sess-1',
          query: 'roadmap.md',
        });
        assert.deepEqual(hit, { resolvedPath: 'docs/nested/roadmap.md', source: 'session_history' });

        const blocked = resolveSessionFilePath(reopened, {
          workspaceRoot: ws,
          ownerKind: 'bot',
          ownerId: 'bot-1',
          sessionId: 'sess-1',
          query: 'secret.md',
          excludedSubdirs: ['private'],
        });
        assert.equal(blocked, null);

        // Cross-session fallback for same owner works.
        const ownerHit = resolveSessionFilePath(reopened, {
          workspaceRoot: ws,
          ownerKind: 'bot',
          ownerId: 'bot-1',
          sessionId: 'sess-new',
          query: 'roadmap.md',
        });
        assert.deepEqual(ownerHit, { resolvedPath: 'docs/nested/roadmap.md', source: 'owner_history' });

        deleteSessionFileHistory(reopened, 'sess-1');
        assert.equal(
          resolveSessionFilePath(reopened, {
            workspaceRoot: ws,
            ownerKind: 'bot',
            ownerId: 'bot-1',
            sessionId: 'sess-1',
            query: 'roadmap.md',
          }),
          null,
        );
        deleteOwnerFileHistory(reopened, 'bot', 'bot-1');
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
