import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { STORE_TABLES } from '../../shared/store-tables';
import { openWorkspace } from '../storage/sqlite';
import { createControlActions } from './control-actions';
import { createUnifiedInbox } from './inbox';
import {
  createSkillLearningSuggestions,
  evaluateSkillLearningTrigger,
  SKILL_LEARNING_COOLDOWN_MS,
} from './skill-learning-suggestions';
import { validateSkillRevisionQuality } from './skill-learning-tools';
import { restoreSkillLifecycleControlAction } from './skill-lifecycle-tools';
import { createSkills } from './skills';

function makeTempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'tidehand-skill-learning-sug-'));
}

test('validateSkillRevisionQuality blocks secrets, >60% shrinkage, and >25% non-ASCII character loss', () => {
  const prevChinese =
    '---\nname: 发布排查手册\n---\n' +
    '发布前必须核对环境变量、数据库迁移脚本、依赖版本锁定、灰度流量比例、监控告警阈值与回滚开关。\n'.repeat(4);

  const shrunkChinese =
    '---\nname: 发布排查手册\n---\nRelease checklist: check env vars, migrations, and rollback.\n'.repeat(4);
  const nonAsciiCheck = validateSkillRevisionQuality(prevChinese, shrunkChinese);
  assert.equal(nonAsciiCheck.ok, false);
  if (!nonAsciiCheck.ok) {
    assert.equal(nonAsciiCheck.code, 'SKILL_REVISION_DEGRADATION');
  }

  const preservedChinese = `${prevChinese}\n新增经验：若构建缓存异常先执行清理再重试。\n`;
  assert.deepEqual(validateSkillRevisionQuality(prevChinese, preservedChinese), { ok: true });

  const secretCheck = validateSkillRevisionQuality(
    prevChinese,
    `${preservedChinese}\nAPI_KEY=sk-proj-1234567890abcdef1234567890abcdef\n`,
  );
  assert.equal(secretCheck.ok, false);
  if (!secretCheck.ok) {
    assert.equal(secretCheck.code, 'SKILL_SECRET_REDACTED');
  }
});

test('evaluateSkillLearningTrigger enforces owner 1:1 provenance, taint guard, cooldown, cap, and deterministic signals', () => {
  const root = makeTempRoot();
  const store = openWorkspace(root);
  try {
    const botId = 'bot_1';
    const sessionId = 'sess_owner_1';
    const nowMs = 1_750_000_000_000;

    store.put(STORE_TABLES.bots, { id: botId, version: 1, name: 'Helper', role: 'assistant', archived: false });
    store.put(STORE_TABLES.bot_sessions, {
      id: sessionId,
      version: 1,
      botId,
      purpose: 'chat',
      visibility: 'private',
      ownerPrincipalId: 'owner',
      updatedAt: nowMs,
    });

    // No signals yet
    const noSignal = evaluateSkillLearningTrigger({ store, botId, sessionId, nowMs });
    assert.equal(noSignal.eligible, false);
    assert.equal(noSignal.reason, 'no_signal');

    // Add tool failure -> recovery loop (>= 2 failures followed by success)
    store.put(STORE_TABLES.runs, {
      id: 'run_1',
      version: 1,
      status: 'succeeded',
      createdAt: nowMs - 5_000,
      request: {
        id: 'req_1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: botId },
        target: { sessionId },
        input: { text: 'Deploy build' },
      },
      workSteps: [
        { kind: 'tool', status: 'failed', error: 'ENOENT' },
        { kind: 'tool', status: 'failed', error: 'EACCES' },
        { kind: 'tool', status: 'done' },
      ],
    } as never);

    const eligible = evaluateSkillLearningTrigger({ store, botId, sessionId, nowMs });
    assert.equal(eligible.eligible, true);
    assert.equal(eligible.reason, 'eligible');
    assert.equal(eligible.signals.toolFailureRecoveryCount, 2);

    // Non-owner taint blocks trigger
    store.put(STORE_TABLES.memory_candidates, {
      id: 'cand_non_owner',
      version: 1,
      botId,
      status: 'pending',
      text: 'Untrusted note',
      nonOwnerOrigin: true,
      createdAt: nowMs - 1_000,
    } as never);
    const tainted = evaluateSkillLearningTrigger({ store, botId, sessionId, nowMs });
    assert.equal(tainted.eligible, false);
    assert.equal(tainted.reason, 'memory_tainted');
    store.remove(STORE_TABLES.memory_candidates, 'cand_non_owner');

    // Shared session blocks trigger
    store.put(STORE_TABLES.bot_sessions, {
      id: 'sess_shared',
      version: 1,
      botId,
      purpose: 'chat',
      visibility: 'shared',
      updatedAt: nowMs,
    });
    const sharedRes = evaluateSkillLearningTrigger({ store, botId, sessionId: 'sess_shared', nowMs });
    assert.equal(sharedRes.eligible, false);
    assert.equal(sharedRes.reason, 'not_owner_1on1');

    // Cooldown blocks re-trigger within 24h
    store.put(STORE_TABLES.skill_learning_suggestions, {
      id: 'sklsug_prev',
      version: 1,
      botId,
      sessionId,
      action: 'create',
      targetSkillName: 'Deploy helper',
      summary: 'Previous suggestion',
      rationale: 'Previous rationale',
      draftContent: '# Skill',
      diffPreview: '+ # Skill',
      dedupeFingerprint: 'abc',
      status: 'dismissed',
      createdAt: nowMs - SKILL_LEARNING_COOLDOWN_MS + 60_000,
      updatedAt: nowMs - SKILL_LEARNING_COOLDOWN_MS + 60_000,
    } as never);
    const cooled = evaluateSkillLearningTrigger({ store, botId, sessionId, nowMs });
    assert.equal(cooled.eligible, false);
    assert.equal(cooled.reason, 'cooldown_active');
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Skill learning suggestions flow into Unified Inbox, enforce optimistic locking, support Undo, and dedupe on dismiss', async () => {
  const root = makeTempRoot();
  const store = openWorkspace(root);
  const skills = createSkills(store, {} as never);
  try {
    const nowMs = 1_750_000_000_000;
    const botId = 'bot_ops';
    const sessionId = 'sess_ops';

    store.put(STORE_TABLES.bots, { id: botId, version: 1, name: 'Ops Bot', role: 'ops', archived: false });
    store.put(STORE_TABLES.bot_sessions, {
      id: sessionId,
      version: 1,
      botId,
      purpose: 'chat',
      visibility: 'private',
      ownerPrincipalId: 'owner',
      updatedAt: nowMs,
    });

    const managedDir = join(root, 'skills', 'release-check');
    mkdirSync(managedDir, { recursive: true });
    const skillPath = join(managedDir, 'SKILL.md');
    const initialContent = [
      '---',
      'name: Release Check',
      'description: Verify release artifacts before tagging.',
      '---',
      '# Release Check',
      '',
      '1. Run pnpm check:all before creating a tag.',
      '2. Verify version numbers match across workspace manifests.',
    ].join('\n');
    writeFileSync(skillPath, initialContent, 'utf8');

    const addedSkill = skills.handlers['skills.add']({ path: skillPath, name: 'Release Check' }) as {
      id: string;
      version: number;
      name: string;
    };

    const controlActions = createControlActions(store, {
      restoreSkillLifecycle: (kind, targetId, beforeSnapshot, afterVersion) => {
        restoreSkillLifecycleControlAction({
          store,
          skills,
          kind,
          targetId,
          beforeSnapshot,
          afterVersion,
          dataRoot: root,
        });
      },
    });

    const suggestions = createSkillLearningSuggestions(store, {
      skills,
      dataRoot: root,
      recordControlAction: (entry) => controlActions.record(entry),
      now: () => nowMs,
    });

    const revisedContent = `${initialContent}\n3. Clear stale build cache before running server bundle verification.\n`;
    const enq = suggestions.enqueueDraft({
      botId,
      sessionId,
      proposal: {
        action: 'update',
        targetSkillId: addedSkill.id,
        targetSkillName: addedSkill.name,
        summary: 'Add build-cache cleanup step before server bundle verification',
        rationale: 'Recovered from 2 build failures by clearing stale cache first.',
        draftContent: revisedContent,
      },
    });
    assert.equal(enq.enqueued, true);
    assert.ok(enq.suggestion);

    // Unified Inbox surfaces pending suggestion under `suggest`, non-blocking, excluded from actionable count
    const inbox = createUnifiedInbox({
      store,
      now: () => nowMs,
      adapters: {
        invokeAction: (action, input) => {
          const handler = suggestions.handlers[action];
          if (!handler) throw new Error(`Unexpected action ${action}`);
          return handler(input);
        },
      },
    });
    const snap = inbox.handlers['inbox.snapshot']({ origin: { principalId: 'owner' } }) as {
      counts: { actionable: number; suggest: number };
      items: Array<{ id: string; kind: string; group: string; blocking: boolean; batchActions: string[] }>;
    };
    assert.equal(snap.counts.actionable, 0);
    assert.equal(snap.counts.suggest, 1);
    const inboxItem = snap.items.find((i) => i.kind === 'skill_learning_suggestion');
    assert.ok(inboxItem);
    assert.equal(inboxItem.group, 'suggest');
    assert.equal(inboxItem.blocking, false);
    assert.deepEqual(inboxItem.batchActions, ['dismiss']);

    // Apply writes SKILL.md, bumps version, and records ControlAction supporting 1-click Undo
    const applied = suggestions.applySuggestion({ id: enq.suggestion.id });
    assert.equal(applied.applied, true);
    assert.ok(applied.controlActionId);
    assert.equal(readFileSync(skillPath, 'utf8'), revisedContent);

    // Undo restores original SKILL.md verbatim
    const undoRes = controlActions.handlers['controlActions.undo']({ actionId: applied.controlActionId }) as {
      ok: boolean;
    };
    assert.equal(undoRes.ok, true);
    assert.equal(readFileSync(skillPath, 'utf8'), initialContent);

    // Enqueue another suggestion, then simulate concurrent edit -> SKILL_VERSION_CONFLICT marks suggestion stale
    const secondDraft = `${initialContent}\n3. Verify checksums after bundle generation.\n`;
    const enq2 = suggestions.enqueueDraft({
      botId,
      sessionId,
      proposal: {
        action: 'update',
        targetSkillId: addedSkill.id,
        targetSkillName: addedSkill.name,
        summary: 'Verify checksums after bundle generation',
        rationale: 'User corrected checksum verification twice.',
        draftContent: secondDraft,
      },
    });
    assert.equal(enq2.enqueued, true);
    const currentSkill = store.get<{ id: string; version: number }>(STORE_TABLES.skills, addedSkill.id)!;
    writeFileSync(skillPath, `${initialContent}\n<!-- manual concurrent edit -->\n`, 'utf8');
    skills.handlers['skills.refresh']({ id: addedSkill.id, expectedVersion: currentSkill.version });

    assert.throws(() => suggestions.applySuggestion({ id: enq2.suggestion!.id }), /SKILL_VERSION_CONFLICT/);
    const staleRow = store.get<{ id: string; status: string }>(
      STORE_TABLES.skill_learning_suggestions,
      enq2.suggestion!.id,
    );
    assert.equal(staleRow?.status, 'stale');

    // Dismiss via Unified Inbox suppresses duplicate re-proposal
    const thirdDraft = `${initialContent}\n3. Always tag releases with annotated tags.\n`;
    const enq3 = suggestions.enqueueDraft({
      botId,
      sessionId,
      proposal: {
        action: 'update',
        targetSkillId: addedSkill.id,
        targetSkillName: addedSkill.name,
        summary: 'Use annotated tags for releases',
        rationale: 'Repeated user preference.',
        draftContent: thirdDraft,
      },
    });
    assert.equal(enq3.enqueued, true);

    await inbox.handlers['inbox.dismiss']({
      itemIds: [`skill_learning_suggestion:${enq3.suggestion!.id}`],
      origin: { principalId: 'owner' },
    });
    const dismissedRow = store.get<{ id: string; status: string }>(
      STORE_TABLES.skill_learning_suggestions,
      enq3.suggestion!.id,
    );
    assert.equal(dismissedRow?.status, 'dismissed');

    const dupEnq = suggestions.enqueueDraft({
      botId,
      sessionId,
      proposal: {
        action: 'update',
        targetSkillId: addedSkill.id,
        targetSkillName: addedSkill.name,
        summary: 'Use annotated tags for releases',
        rationale: 'Repeated user preference.',
        draftContent: thirdDraft,
      },
    });
    assert.equal(dupEnq.enqueued, false);
    assert.equal(dupEnq.reason, 'duplicate_or_dismissed');
  } finally {
    skills.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
