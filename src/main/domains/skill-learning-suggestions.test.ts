import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import type { Models, Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createHostSkillLearningSynthesizer } from '../core/host/skill-learning-synthesizer';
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

  // Short CJK skill (60-159 total chars, >=40 non-ASCII chars) must also reject >25% non-ASCII loss.
  const shortCjk =
    '发布前必须核对环境变量、数据库迁移脚本、依赖版本锁定、灰度流量比例、监控告警阈值与回滚开关以及最终冒烟验收步骤。';
  assert.ok(shortCjk.length < 160 && shortCjk.length >= 40);
  const shortDegraded =
    'Release checklist: check env vars, db migrations, canary ratio, alerts, and rollback switches.';
  const shortRes = validateSkillRevisionQuality(shortCjk, shortDegraded);
  assert.equal(shortRes.ok, false);
  if (!shortRes.ok) {
    assert.equal(shortRes.code, 'SKILL_REVISION_DEGRADATION');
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

    // Add tool failure -> recovery loop using real Run.steps schema (>= 2 failures followed by confirmed)
    const ownerRun: Run = {
      id: 'run_1',
      status: 'succeeded',
      lastSeq: 3,
      text: 'Build succeeded after clearing cache.',
      createdAt: nowMs - 5_000,
      updatedAt: nowMs - 1_000,
      request: {
        requestId: 'req_1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: botId },
        target: { sessionId },
        input: { text: 'Deploy build' },
        origin: { kind: 'desktop', principalId: 'owner' },
      },
      steps: [
        {
          id: 's1',
          kind: 'tool',
          name: 'run_shell',
          label: 'build',
          status: 'failed',
          startedAt: nowMs - 4_000,
          error: 'ENOENT',
        },
        {
          id: 's2',
          kind: 'tool',
          name: 'run_shell',
          label: 'build',
          status: 'failed',
          startedAt: nowMs - 3_000,
          error: 'EACCES',
        },
        { id: 's3', kind: 'tool', name: 'run_shell', label: 'build', status: 'confirmed', startedAt: nowMs - 2_000 },
      ],
    };
    store.put(STORE_TABLES.runs, ownerRun);

    const eligible = evaluateSkillLearningTrigger({ store, botId, sessionId, nowMs });
    assert.equal(eligible.eligible, true);
    assert.equal(eligible.reason, 'eligible');
    assert.equal(eligible.signals.toolFailureRecoveryCount, 2);

    // Non-owner remote mobile run in the same session MUST disqualify synthesis even when session.ownerPrincipalId === 'owner'
    const nonOwnerRun: Run = {
      id: 'run_non_owner',
      status: 'succeeded',
      lastSeq: 1,
      text: 'ok',
      createdAt: nowMs - 500,
      updatedAt: nowMs - 400,
      request: {
        requestId: 'req_non_owner',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: botId },
        target: { sessionId },
        input: { text: 'Guest prompt' },
        origin: { kind: 'remote_mobile', principalId: 'member_guest' },
      },
    };
    store.put(STORE_TABLES.runs, nonOwnerRun);
    const rejectedRemote = evaluateSkillLearningTrigger({ store, botId, sessionId, nowMs });
    assert.equal(rejectedRemote.eligible, false);
    assert.equal(rejectedRemote.reason, 'not_owner_1on1');
    store.remove(STORE_TABLES.runs, nonOwnerRun.id);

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

    // Even if caller passes the newer version in expectedRevision, stale suggestion MUST still be rejected!
    assert.throws(
      () => suggestions.applySuggestion({ id: enq2.suggestion!.id, expectedRevision: currentSkill.version + 1 }),
      /SKILL_VERSION_CONFLICT/,
    );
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

test('Skill learning create blocks symlink escape, assigns unique CJK slug, cleans up directory on Undo, and skills.remove stales pending suggestions', () => {
  const root = makeTempRoot();
  const outsideDir = mkdtempSync(join(tmpdir(), 'tidehand-outside-target-'));
  const store = openWorkspace(root);
  const skills = createSkills(store, {} as never);
  try {
    const nowMs = 1_750_000_000_000;
    const botId = 'bot_sec';
    const sessionId = 'sess_sec';
    store.put(STORE_TABLES.bots, { id: botId, version: 1, name: 'Sec Bot', role: 'ops', archived: false });
    store.put(STORE_TABLES.bot_sessions, {
      id: sessionId,
      version: 1,
      botId,
      purpose: 'chat',
      visibility: 'private',
      ownerPrincipalId: 'owner',
      updatedAt: nowMs,
    });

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

    // 1. Symlink escape PoC: pre-plant symlink at <dataRoot>/skills/escape-slug -> outsideDir
    mkdirSync(join(root, 'skills'), { recursive: true });
    const symlinkTarget = join(root, 'skills', 'escape-slug');
    symlinkSync(outsideDir, symlinkTarget);
    const poisoned = store.put(STORE_TABLES.skill_learning_suggestions, {
      id: 'sklsug_symlink',
      version: 1,
      botId,
      sessionId,
      action: 'create',
      targetSlug: 'escape-slug',
      targetSkillName: 'Escape Slug',
      summary: 'Attempt write through symlink',
      rationale: 'Security regression test',
      draftContent: '# Escape\nDo not write outside managed skills.',
      diffPreview: '+ # Escape',
      dedupeFingerprint: 'fp_symlink',
      status: 'pending',
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    assert.throws(() => suggestions.applySuggestion({ id: poisoned.id }), /SKILL_FILE_FORBIDDEN/);
    assert.equal(existsSync(join(outsideDir, 'SKILL.md')), false, 'symlink escape must never write outside dataRoot');
    store.remove(STORE_TABLES.skill_learning_suggestions, poisoned.id);

    // 2. CJK create suggestion gets unique hash-suffixed targetSlug, applies cleanly, and Undo deletes managed directory
    const cjkEnq = suggestions.enqueueDraft({
      botId,
      sessionId,
      proposal: {
        action: 'create',
        targetSkillName: '\u53d1\u5e03\u68c0\u67e5\u6e05\u5355',
        summary: 'Create CJK release checklist skill',
        rationale: 'Observed repeated release corrections.',
        draftContent: '---\nname: Release Checklist\n---\n# Checklist\n1. Run build and tests.\n',
      },
    });
    assert.equal(cjkEnq.enqueued, true);
    assert.match(cjkEnq.suggestion?.targetSlug ?? '', /^learned-skill-[0-9a-f]{6}$/);

    const created = suggestions.applySuggestion({ id: cjkEnq.suggestion!.id });
    assert.equal(created.applied, true);
    assert.ok(created.controlActionId);
    const storedSkill = store.get<{ id: string; path: string; version: number }>(STORE_TABLES.skills, created.skillId)!;
    const skillDir = dirname(storedSkill.path);
    assert.equal(existsSync(storedSkill.path), true);

    // Undo must remove skill from registry AND delete managed skill directory on disk
    controlActions.handlers['controlActions.undo']({ actionId: created.controlActionId });
    assert.equal(existsSync(skillDir), false, 'skill_create Undo must remove managed skill directory from disk');

    // 3. skills.remove marks pending update suggestions targeting that skill as stale
    const managedDir = join(root, 'skills', 'to-remove');
    mkdirSync(managedDir, { recursive: true });
    const removePath = join(managedDir, 'SKILL.md');
    writeFileSync(removePath, '# Temp Skill\nStep 1.\n', 'utf8');
    const added = skills.handlers['skills.add']({ path: removePath, name: 'Temp Skill' }) as {
      id: string;
      version: number;
    };
    const pendingUpd = suggestions.enqueueDraft({
      botId,
      sessionId,
      proposal: {
        action: 'update',
        targetSkillId: added.id,
        targetSkillName: 'Temp Skill',
        summary: 'Add step 2 to temp skill',
        rationale: 'Repeated correction.',
        draftContent: '# Temp Skill\nStep 1.\nStep 2.\n',
      },
    });
    assert.equal(pendingUpd.enqueued, true);
    skills.handlers['skills.remove']({ id: added.id, expectedVersion: added.version });
    const afterRemove = store.get<{ id: string; status: string }>(
      STORE_TABLES.skill_learning_suggestions,
      pendingUpd.suggestion!.id,
    );
    assert.equal(afterRemove?.status, 'stale');
  } finally {
    skills.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('Production createHostSkillLearningSynthesizer runs end-to-end from memory review settlement into Inbox and Undo', async () => {
  const root = makeTempRoot();
  const store = openWorkspace(root);
  const skills = createSkills(store, {} as never);
  try {
    const nowMs = 1_750_000_000_000;
    const botId = 'bot_synth';
    const sessionId = 'sess_synth';
    store.put(STORE_TABLES.bots, {
      id: botId,
      version: 1,
      name: 'Synth Bot',
      role: 'engineer',
      selection: { kind: 'direct', connectionId: 'conn_1', modelId: 'model_1' },
      archived: false,
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: sessionId,
      version: 1,
      botId,
      purpose: 'chat',
      visibility: 'private',
      ownerPrincipalId: 'owner',
      updatedAt: nowMs,
    });
    store.put(STORE_TABLES.messages, {
      id: 'm1',
      botId,
      sessionId,
      seq: 1,
      role: 'user',
      text: 'Actually do not run npm install, use pnpm instead.',
    });
    store.put(STORE_TABLES.messages, {
      id: 'm2',
      botId,
      sessionId,
      seq: 2,
      role: 'user',
      text: 'Wrong again, never use yarn in this repo.',
    });

    let executeCalls = 0;
    const fakeModels = {
      execute: async () => {
        executeCalls += 1;
        return {
          text: JSON.stringify({
            action: 'create',
            targetSlug: 'pnpm-repo-rules',
            targetSkillName: 'PNPM Repo Rules',
            summary: 'Always use pnpm instead of npm or yarn',
            rationale: 'Owner corrected package manager usage twice in this session.',
            draftContent: '---\nname: PNPM Repo Rules\n---\n# PNPM Repo Rules\nAlways run pnpm commands.\n',
          }),
        };
      },
    } as unknown as Models;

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

    const synthesizer = createHostSkillLearningSynthesizer({ store, models: fakeModels, dataRoot: root });
    const suggestions = createSkillLearningSuggestions(store, {
      skills,
      dataRoot: root,
      recordControlAction: (entry) => controlActions.record(entry),
      synthesizeDraft: synthesizer,
      now: () => nowMs,
    });

    const res = await suggestions.evaluateAndMaybeEnqueue({ botId, sessionId, nowMs });
    assert.equal(executeCalls, 1);
    assert.equal(res.enqueued, true);
    assert.ok(res.suggestion);
    assert.equal(res.suggestion.targetSlug, 'pnpm-repo-rules');

    const applied = suggestions.applySuggestion({ id: res.suggestion.id });
    assert.equal(applied.applied, true);
    assert.ok(applied.controlActionId);
    const undo = controlActions.handlers['controlActions.undo']({ actionId: applied.controlActionId }) as {
      ok: boolean;
    };
    assert.equal(undo.ok, true);
  } finally {
    skills.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
