import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import type { Models, Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createHostSkillLearningSynthesizer } from '../core/host/skill-learning-synthesizer';
import { projectRemoteResult } from '../remote/projector';
import { openWorkspace } from '../storage/sqlite';
import { createControlActions } from './control-actions';
import { createUnifiedInbox } from './inbox';
import {
  createSkillLearningSuggestions,
  evaluateSkillLearningTrigger,
  SKILL_LEARNING_COOLDOWN_MS,
} from './skill-learning-suggestions';
import { executeSkillUpdateOrLearning, UPDATE_SKILL_SPEC, validateSkillRevisionQuality } from './skill-learning-tools';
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
        baseRevision: addedSkill.version,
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
    const skillAfterUndo = store.get<{ id: string; version: number }>(STORE_TABLES.skills, addedSkill.id)!;
    const secondDraft = `${initialContent}\n3. Verify checksums after bundle generation.\n`;
    const enq2 = suggestions.enqueueDraft({
      botId,
      sessionId,
      proposal: {
        action: 'update',
        targetSkillId: addedSkill.id,
        targetSkillName: addedSkill.name,
        baseRevision: skillAfterUndo.version,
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
    const skillAfterManualEdit = store.get<{ id: string; version: number }>(STORE_TABLES.skills, addedSkill.id)!;
    const thirdDraft = `${initialContent}\n3. Always tag releases with annotated tags.\n`;
    const enq3 = suggestions.enqueueDraft({
      botId,
      sessionId,
      proposal: {
        action: 'update',
        targetSkillId: addedSkill.id,
        targetSkillName: addedSkill.name,
        baseRevision: skillAfterManualEdit.version,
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
        baseRevision: skillAfterManualEdit.version,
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
        baseRevision: added.version,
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

test('Round 2 regressions: default-model synthesis, transactional apply rollback, UTF-8 projection, retention pruning, Handled rollback, and 5s Dismiss Undo', async () => {
  const root = makeTempRoot();
  const store = openWorkspace(root);
  const skills = createSkills(store, {} as never);
  try {
    const nowMs = 1_750_000_000_000;
    const botId = 'bot_default_model';
    const sessionId = 'sess_default_model';

    // 1. P0-1: BOT with no explicit `bot.selection` uses `defaultSelection(store, 'bot')` from `model_settings`
    store.put(STORE_TABLES.model_settings, {
      id: 'default',
      selection: { kind: 'direct', connectionId: 'conn_default', modelId: 'model_default' },
    });
    store.put(STORE_TABLES.bots, {
      id: botId,
      version: 1,
      name: 'Default Model Bot',
      role: 'engineer',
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
      id: 'dm1',
      botId,
      sessionId,
      seq: 1,
      role: 'user',
      text: 'Actually never run git push --force on shared branches.',
    });
    store.put(STORE_TABLES.messages, {
      id: 'dm2',
      botId,
      sessionId,
      seq: 2,
      role: 'user',
      text: 'Wrong again, always use --force-with-lease instead.',
    });

    let capturedSelection: unknown;
    let executeCalls = 0;
    const fakeModels = {
      execute: async (ctx: { prepared?: { selection?: unknown } }) => {
        executeCalls += 1;
        capturedSelection = ctx.prepared?.selection;
        return {
          text: JSON.stringify({
            action: 'create',
            targetSlug: 'safe-git-push',
            targetSkillName: 'Safe Git Push',
            summary: 'Use --force-with-lease instead of --force',
            rationale: 'Owner corrected force-push behavior twice.',
            draftContent: '---\nname: Safe Git Push\n---\n# Safe Git Push\nAlways use --force-with-lease.\n',
          }),
        };
      },
    } as unknown as Models;

    let injectControlActionThrow = false;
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
      recordControlAction: (entry) => {
        if (injectControlActionThrow) throw new Error('INJECTED_DB_FAILURE');
        return controlActions.record(entry);
      },
      synthesizeDraft: synthesizer,
      now: () => nowMs,
    });

    const synthRes = await suggestions.evaluateAndMaybeEnqueue({ botId, sessionId, nowMs });
    assert.equal(executeCalls, 1, 'default-model BOT must invoke synthesizer instead of silently skipping');
    assert.deepEqual(capturedSelection, {
      kind: 'direct',
      connectionId: 'conn_default',
      modelId: 'model_default',
    });
    assert.equal(synthRes.enqueued, true);
    assert.ok(synthRes.suggestion);

    // 2. P1-3: Dismiss via inbox.dismiss returns undoToken and inbox.undo restores status dismissed -> pending
    const inbox = createUnifiedInbox({
      store,
      now: () => nowMs,
      adapters: {
        invokeAction: (action, input) => {
          const handler = suggestions.handlers[action];
          if (!handler) throw new Error(`Missing handler: ${action}`);
          return handler(input);
        },
      },
    });
    const inboxItemId = `skill_learning_suggestion:${synthRes.suggestion.id}`;
    const dismissRes = (await inbox.handlers['inbox.dismiss']({ itemIds: [inboxItemId] })) as {
      dismissedIds: string[];
      undoToken?: string;
    };
    assert.deepEqual(dismissRes.dismissedIds, [inboxItemId]);
    assert.ok(dismissRes.undoToken, 'inbox.dismiss must return an undoToken for skill learning suggestions');
    assert.equal(
      store.get<{ id: string; status: string }>(STORE_TABLES.skill_learning_suggestions, synthRes.suggestion.id)
        ?.status,
      'dismissed',
    );

    const undoRes = (await inbox.handlers['inbox.undo']({ undoToken: dismissRes.undoToken })) as {
      restoredCount: number;
      kind: string;
    };
    assert.equal(undoRes.restoredCount, 1);
    assert.equal(undoRes.kind, 'dismiss');
    assert.equal(
      store.get<{ id: string; status: string }>(STORE_TABLES.skill_learning_suggestions, synthRes.suggestion.id)
        ?.status,
      'pending',
    );

    // 3. P1-1: Transactional apply rolls back BOTH SQLite and disk on failure (create branch)
    const createTargetDir = join(root, 'skills', 'safe-git-push');
    injectControlActionThrow = true;
    assert.throws(() => suggestions.applySuggestion({ id: synthRes.suggestion!.id }), /INJECTED_DB_FAILURE/);
    injectControlActionThrow = false;
    assert.equal(existsSync(createTargetDir), false, 'failed create must clean up skill dir on disk');
    assert.equal(
      store.list(STORE_TABLES.skills).length,
      0,
      'failed create must roll back SQLite skills row inside transaction',
    );
    assert.equal(
      store.get<{ id: string; status: string }>(STORE_TABLES.skill_learning_suggestions, synthRes.suggestion.id)
        ?.status,
      'pending',
    );

    // Apply cleanly now & verify P0-2 Handled tab rollbackActionId + post-undo status flip
    const appliedCreate = suggestions.applySuggestion({ id: synthRes.suggestion.id });
    assert.equal(appliedCreate.applied, true);
    assert.ok(appliedCreate.controlActionId);
    const snapAfterApply = inbox.collectSnapshot({ includeResolved: true });
    const resolvedBeforeUndo = snapAfterApply.resolved.find((r) => r.ref === synthRes.suggestion!.id);
    assert.equal(resolvedBeforeUndo?.status, 'applied');
    assert.equal(resolvedBeforeUndo?.rollbackActionId, appliedCreate.controlActionId);

    // Also verify P1-1 transactional rollback on UPDATE branch
    const createdSkill = store.get<{ id: string; path: string; version: number }>(
      STORE_TABLES.skills,
      appliedCreate.skillId,
    )!;
    const origSkillContent = readFileSync(createdSkill.path, 'utf8');
    const updEnq = suggestions.enqueueDraft({
      botId,
      sessionId,
      proposal: {
        action: 'update',
        targetSkillId: createdSkill.id,
        targetSkillName: 'Safe Git Push',
        baseRevision: createdSkill.version,
        summary: 'Add rebase note',
        rationale: 'Extra clarification.',
        draftContent: `${origSkillContent}\nAlso check git status before pushing.\n`,
      },
    });
    assert.equal(updEnq.enqueued, true);
    injectControlActionThrow = true;
    assert.throws(() => suggestions.applySuggestion({ id: updEnq.suggestion!.id }), /INJECTED_DB_FAILURE/);
    injectControlActionThrow = false;
    assert.equal(readFileSync(createdSkill.path, 'utf8'), origSkillContent, 'failed update must restore SKILL.md');
    assert.equal(
      store.get<{ id: string; version: number }>(STORE_TABLES.skills, createdSkill.id)?.version,
      createdSkill.version,
      'failed update must roll back SQLite skill version inside transaction',
    );

    // Undo the created skill via controlActions.undo and verify Handled item flips to rolled_back with no rollbackActionId
    controlActions.handlers['controlActions.undo']({ actionId: appliedCreate.controlActionId });
    const snapAfterUndo = inbox.collectSnapshot({ includeResolved: true });
    const resolvedAfterUndo = snapAfterUndo.resolved.find((r) => r.ref === synthRes.suggestion!.id);
    assert.equal(resolvedAfterUndo?.status, 'rolled_back');
    assert.equal(resolvedAfterUndo?.rollbackActionId, undefined);

    // 4. P1-2a: UTF-8 byte-safe projection stays well below 700 KiB Relay frame cap even for 20 CJK items
    const cjkSuggestions = Array.from({ length: 20 }, (_, i) => ({
      id: `sug_cjk_${i}`,
      version: 1,
      botId,
      sessionId,
      action: 'create',
      targetSkillName: `中文技能_${i}`,
      summary: '总结说明'.repeat(10),
      rationale: '原因分析'.repeat(10),
      draftContent: `${'中文指令内容测试'.repeat(1024)}🚀`,
      diffPreview: `+ ${'中文差异预览内容'.repeat(512)}🚀`,
      status: 'pending',
      createdAt: nowMs,
      updatedAt: nowMs,
    }));
    const projected = projectRemoteResult('skills.suggestions.list', cjkSuggestions) as Array<{
      draftContent: string;
      diffPreview: string;
    }>;
    assert.equal(projected.length, 20);
    const totalUtf8Bytes = Buffer.byteLength(JSON.stringify(projected), 'utf8');
    assert.ok(totalUtf8Bytes < 300 * 1024, `expected projected payload < 300 KiB, got ${totalUtf8Bytes} B`);
    for (const item of projected) {
      assert.ok(Buffer.byteLength(item.draftContent, 'utf8') <= 8_192);
      assert.ok(Buffer.byteLength(item.diffPreview, 'utf8') <= 2_048);
    }

    // 5. P1-2b: Retention pruner deletes old resolved suggestions while preserving pending suggestions
    const oldTs = nowMs - 45 * 24 * 60 * 60 * 1000;
    store.put(STORE_TABLES.skill_learning_suggestions, {
      id: 'sug_old_dismissed',
      version: 2,
      botId,
      sessionId,
      action: 'create',
      targetSkillName: 'Old Dismissed',
      summary: 'Old dismissed',
      rationale: 'Old',
      draftContent: '# Old\n',
      diffPreview: '+ # Old',
      status: 'dismissed',
      createdAt: oldTs,
      updatedAt: oldTs,
    });
    store.put(STORE_TABLES.skill_learning_suggestions, {
      id: 'sug_old_pending',
      version: 1,
      botId,
      sessionId,
      action: 'create',
      targetSkillName: 'Old Pending',
      summary: 'Old pending',
      rationale: 'Old',
      draftContent: '# Pending\n',
      diffPreview: '+ # Pending',
      status: 'pending',
      createdAt: oldTs,
      updatedAt: oldTs,
    });
    const pruneRes = store.pruneRetention?.({ now: nowMs, retentionMs: 30 * 24 * 60 * 60 * 1000 });
    assert.equal(pruneRes?.prunedSuggestions, 1);
    assert.equal(store.get(STORE_TABLES.skill_learning_suggestions, 'sug_old_dismissed'), undefined);
    assert.ok(store.get(STORE_TABLES.skill_learning_suggestions, 'sug_old_pending'));
  } finally {
    skills.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Async skill learning synthesis captures baseRevision before LLM call to block TOCTOU overwrites, and name-only updates + Undo stale pending suggestions', async () => {
  const root = makeTempRoot();
  const store = openWorkspace(root);
  const skills = createSkills(store, {} as never, { dataRoot: root });
  try {
    const nowMs = 1_750_000_000_000;
    const botId = 'bot_toctou';
    const sessionId = 'sess_toctou';
    store.put(STORE_TABLES.bots, {
      id: botId,
      version: 1,
      name: 'Synthesis Bot',
      selection: { kind: 'direct', connectionId: 'conn-1', modelId: 'model-1' },
    });
    store.put(STORE_TABLES.bot_sessions, {
      id: sessionId,
      version: 1,
      botId,
      visibility: 'private',
      ownerPrincipalId: 'owner',
    });
    store.put(STORE_TABLES.messages, {
      id: 'm1',
      version: 1,
      botId,
      sessionId,
      seq: 1,
      role: 'user',
      text: 'No, always run pnpm typecheck before bundling.',
    });
    store.put(STORE_TABLES.messages, {
      id: 'm2',
      version: 1,
      botId,
      sessionId,
      seq: 2,
      role: 'user',
      text: 'Actually also run pnpm lint before bundling.',
    });

    const skillDir = join(root, 'skills', 'deploy-sop');
    mkdirSync(skillDir, { recursive: true });
    const skillPath = join(skillDir, 'SKILL.md');
    const initialContent = '# Deploy SOP\n1. Build the bundle.\n2. Verify artifacts.\n';
    writeFileSync(skillPath, initialContent, 'utf8');
    const added = skills.handlers['skills.add']({ path: skillPath, name: 'Deploy SOP' }) as {
      id: string;
      version: number;
    };
    skills.handlers['skills.bind']({ skillId: added.id, executor: { kind: 'bot', id: botId }, required: true });

    // 1. Missing baseRevision on action:'update' is rejected directly.
    const suggestions = createSkillLearningSuggestions(store, { skills, dataRoot: root, now: () => nowMs });
    const missingBase = suggestions.enqueueDraft({
      botId,
      sessionId,
      proposal: {
        action: 'update',
        targetSkillId: added.id,
        targetSkillName: 'Deploy SOP',
        summary: 'Missing baseRevision draft',
        rationale: 'Should be rejected cleanly.',
        draftContent: `${initialContent}3. Extra step.\n`,
      },
    });
    assert.equal(missingBase.enqueued, false);
    assert.equal(missingBase.reason, 'stale_base_revision');

    // 2. Simulate concurrent edit during async LLM synthesis -> synthesizer attaches pre-edit baseRevision,
    //    and enqueueDraft drops the stale draft instead of stamping the newer version.
    const models = {
      async execute() {
        // Concurrent user edit happens while synthesis is awaiting the LLM.
        const latestBeforeEdit = store.get<{ id: string; version: number }>(STORE_TABLES.skills, added.id)!;
        writeFileSync(skillPath, `${initialContent}3. User edited manually mid-synthesis.\n`, 'utf8');
        skills.handlers['skills.refresh']({ id: added.id, expectedVersion: latestBeforeEdit.version });
        return {
          text: JSON.stringify({
            action: 'update',
            targetSkillId: added.id,
            targetSkillName: 'Deploy SOP',
            summary: 'Add typecheck step from pre-edit snapshot',
            rationale: 'Observed repeated user correction.',
            draftContent: `${initialContent}3. Run pnpm typecheck before bundling.\n`,
          }),
        };
      },
    } as unknown as Models;
    const synthesizer = createHostSkillLearningSynthesizer({ store, models, dataRoot: root });
    const suggestionsWithSynth = createSkillLearningSuggestions(store, {
      skills,
      dataRoot: root,
      synthesizeDraft: synthesizer,
      now: () => nowMs,
    });
    const evalRes = await suggestionsWithSynth.evaluateAndMaybeEnqueue({ botId, sessionId, nowMs });
    assert.equal(evalRes.enqueued, false);
    assert.equal(evalRes.reason, 'stale_base_revision');

    // 3. Name-only update_skill AND Undo both stale pending suggestions for that skill.
    const currentSkill = store.get<{ id: string; version: number; name: string }>(STORE_TABLES.skills, added.id)!;
    const currentBody = readFileSync(skillPath, 'utf8');
    const enqNameTest = suggestions.enqueueDraft({
      botId,
      sessionId,
      proposal: {
        action: 'update',
        targetSkillId: added.id,
        targetSkillName: currentSkill.name,
        baseRevision: currentSkill.version,
        summary: 'Pending draft before name-only update',
        rationale: 'Should become stale on name-only rename.',
        draftContent: `${currentBody}4. Check logs.\n`,
      },
    });
    assert.equal(enqNameTest.enqueued, true);

    const fakeRun: Run = {
      id: 'run_name_only',
      request: {
        requestId: 'req_name_only',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: botId },
        target: { sessionId },
        input: {},
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    await executeSkillUpdateOrLearning({
      store,
      skills,
      run: fakeRun,
      callerBotId: botId,
      sessionId,
      name: UPDATE_SKILL_SPEC.name,
      input: { skillId: added.id, name: 'Deploy SOP Renamed', content: currentBody },
      dataRoot: root,
      intent: () => {},
      approve: async () => {},
    });
    const afterNameOnly = store.get<{ id: string; status: string }>(
      STORE_TABLES.skill_learning_suggestions,
      enqNameTest.suggestion!.id,
    );
    assert.equal(afterNameOnly?.status, 'stale', 'name-only update_skill must stale pending suggestions');

    // Enqueue another suggestion after rename, then Undo the rename -> must also stale!
    const renamedSkill = store.get<{ id: string; version: number; name: string }>(STORE_TABLES.skills, added.id)!;
    const enqUndoTest = suggestions.enqueueDraft({
      botId,
      sessionId,
      proposal: {
        action: 'update',
        targetSkillId: added.id,
        targetSkillName: renamedSkill.name,
        baseRevision: renamedSkill.version,
        summary: 'Pending draft before Undo',
        rationale: 'Should become stale on skill Undo.',
        draftContent: `${currentBody}4. Check metrics.\n`,
      },
    });
    assert.equal(enqUndoTest.enqueued, true);

    restoreSkillLifecycleControlAction({
      store,
      skills,
      dataRoot: root,
      kind: 'skill_update',
      targetId: added.id,
      afterVersion: renamedSkill.version,
      beforeSnapshot: {
        previousContent: currentBody,
        previousName: 'Deploy SOP',
      },
    });
    const afterUndo = store.get<{ id: string; status: string }>(
      STORE_TABLES.skill_learning_suggestions,
      enqUndoTest.suggestion!.id,
    );
    assert.equal(afterUndo?.status, 'stale', 'Undo on skill_update must stale pending suggestions');
  } finally {
    skills.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
