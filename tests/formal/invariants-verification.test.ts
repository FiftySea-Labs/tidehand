import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createSessionUnreadEntryTracker, parseLocalFileTarget } from '@tidehand/composer-kit';
import { expandRedactedHomePath } from '../../src/main/policy/preview-path-policy';
import {
  buildPresetPrincipalPolicy,
  canApproveAttention,
  getBotGrantMode,
  getProjectGrantMode,
  isBotReadable,
  isBotWritable,
  isOwnerPolicy,
  isProjectCollaborator,
  isProjectReadable,
  type BotGrantMode,
  type PrincipalAclPolicy,
} from '../../src/main/remote/acl';
import { rewriteProjectLinksInMarkdown } from '../../src/main/remote/project-link-rewrite';
import { projectRemoteResult } from '../../src/main/remote/projector';
import type { ProjectGrantMode } from '../../src/shared/projects';
import { type Transition, verifyModel } from './model-checker';

describe('Formal Verification: Protocol State-Machine Proofs (M1, M2, M4, M5) & Direct Production Verification (M3, M6)', () => {
  /* ── M1: Protocol Abstract Model — Run Lifecycle + Steer + Cancel + Crash Recovery ── */
  it('M1 (PROTOCOL MODEL PROVED): Run / Steer / Cancel / Crash-Recovery state machine satisfies single-active, no-double-settle, and no-false-error invariants across 100% of reachable states', () => {
    type RunStatus =
      | 'empty'
      | 'queued'
      | 'running'
      | 'cancelling'
      | 'succeeded'
      | 'failed'
      | 'cancelled'
      | 'interrupted'
      | 'restore_paused';
    interface SessionRunState {
      r1: RunStatus;
      r2: RunStatus;
      r1SteeredSuperseded: boolean;
      r2SteeredSuperseded: boolean;
      r1Settlements: number;
      r2Settlements: number;
    }

    const isTerminal = (s: RunStatus) =>
      s === 'succeeded' || s === 'failed' || s === 'cancelled' || s === 'interrupted';

    const result = verifyModel<SessionRunState>({
      name: 'RunSteerCancelRecovery',
      initialStates: [
        {
          r1: 'empty',
          r2: 'empty',
          r1SteeredSuperseded: false,
          r2SteeredSuperseded: false,
          r1Settlements: 0,
          r2Settlements: 0,
        },
      ],
      encode: (s) =>
        `${s.r1}|${s.r2}|${s.r1SteeredSuperseded ? 1 : 0}|${s.r2SteeredSuperseded ? 1 : 0}|${s.r1Settlements}|${s.r2Settlements}`,
      transitions(s) {
        const out: Transition<SessionRunState>[] = [];
        const hasActive = s.r1 === 'running' || s.r1 === 'cancelling' || s.r2 === 'running' || s.r2 === 'cancelling';

        if (s.r1 === 'empty') {
          out.push({ action: 'enqueue_r1', next: { ...s, r1: hasActive ? 'queued' : 'running' } });
        }
        if (s.r2 === 'empty' && s.r1 !== 'empty') {
          out.push({ action: 'enqueue_r2', next: { ...s, r2: hasActive ? 'queued' : 'running' } });
        }
        // Promote queued run only when no active run exists in the same session
        if (!hasActive && s.r1 === 'queued') {
          out.push({ action: 'promote_r1', next: { ...s, r1: 'running' } });
        }
        if (!hasActive && s.r2 === 'queued') {
          out.push({ action: 'promote_r2', next: { ...s, r2: 'running' } });
        }
        // Inline steer: queued r2 folds into active running r1 as superseded (cancelled, NOT failed error card)
        if (s.r1 === 'running' && s.r2 === 'queued') {
          out.push({
            action: 'steer_r2_into_r1',
            next: {
              ...s,
              r2: 'cancelled',
              r2SteeredSuperseded: true,
              r2Settlements: s.r2Settlements + 1,
            },
          });
        }
        // Cancel transitions
        if (s.r1 === 'running') out.push({ action: 'cancel_r1', next: { ...s, r1: 'cancelling' } });
        if (s.r1 === 'queued') {
          out.push({ action: 'cancel_queued_r1', next: { ...s, r1: 'cancelled', r1Settlements: s.r1Settlements + 1 } });
        }
        if (s.r2 === 'running') out.push({ action: 'cancel_r2', next: { ...s, r2: 'cancelling' } });
        if (s.r2 === 'queued') {
          out.push({ action: 'cancel_queued_r2', next: { ...s, r2: 'cancelled', r2Settlements: s.r2Settlements + 1 } });
        }
        // Settlements (guarded by !isTerminal)
        if (s.r1 === 'running') {
          out.push({ action: 'settle_r1_ok', next: { ...s, r1: 'succeeded', r1Settlements: s.r1Settlements + 1 } });
          out.push({ action: 'settle_r1_fail', next: { ...s, r1: 'failed', r1Settlements: s.r1Settlements + 1 } });
        }
        if (s.r1 === 'cancelling') {
          out.push({
            action: 'settle_r1_cancelled',
            next: { ...s, r1: 'cancelled', r1Settlements: s.r1Settlements + 1 },
          });
        }
        if (s.r2 === 'running') {
          out.push({ action: 'settle_r2_ok', next: { ...s, r2: 'succeeded', r2Settlements: s.r2Settlements + 1 } });
          out.push({ action: 'settle_r2_fail', next: { ...s, r2: 'failed', r2Settlements: s.r2Settlements + 1 } });
        }
        if (s.r2 === 'cancelling') {
          out.push({
            action: 'settle_r2_cancelled',
            next: { ...s, r2: 'cancelled', r2Settlements: s.r2Settlements + 1 },
          });
        }
        // Crash recovery: active runs become interrupted, queued user runs behind interrupted predecessor become restore_paused
        if (hasActive) {
          const r1WasActive = s.r1 === 'running' || s.r1 === 'cancelling';
          const r2WasActive = s.r2 === 'running' || s.r2 === 'cancelling';
          out.push({
            action: 'host_crash_recover',
            next: {
              ...s,
              r1: r1WasActive ? 'interrupted' : s.r1 === 'queued' ? 'restore_paused' : s.r1,
              r2: r2WasActive ? 'interrupted' : s.r2 === 'queued' ? 'restore_paused' : s.r2,
              r1Settlements: s.r1Settlements + (r1WasActive ? 1 : 0),
              r2Settlements: s.r2Settlements + (r2WasActive ? 1 : 0),
            },
          });
        }
        // Resume restore_paused
        if (!hasActive && s.r2 === 'restore_paused') {
          out.push({ action: 'resume_r2', next: { ...s, r2: 'queued' } });
        }
        if (!hasActive && s.r1 === 'restore_paused') {
          out.push({ action: 'resume_r1', next: { ...s, r1: 'queued' } });
        }
        return out;
      },
      invariants: [
        {
          id: 'INV-01-MUTUAL-EXCLUSION',
          description: 'At most one run per session may be actively running/cancelling simultaneously',
          check: (s) =>
            !((s.r1 === 'running' || s.r1 === 'cancelling') && (s.r2 === 'running' || s.r2 === 'cancelling')),
        },
        {
          id: 'INV-02-SINGLE-SETTLEMENT',
          description: 'No run may settle more than once',
          check: (s) => s.r1Settlements <= 1 && s.r2Settlements <= 1,
        },
        {
          id: 'INV-03-TERMINAL-CONSISTENCY',
          description: 'A run is terminal iff it has settled exactly once',
          check: (s) =>
            (isTerminal(s.r1) ? s.r1Settlements === 1 : s.r1Settlements === 0) &&
            (isTerminal(s.r2) ? s.r2Settlements === 1 : s.r2Settlements === 0),
        },
        {
          id: 'INV-04-NO-FALSE-STEER-ERROR',
          description: 'Steer-superseded runs never produce a failed status',
          check: (s) => (!s.r1SteeredSuperseded || s.r1 !== 'failed') && (!s.r2SteeredSuperseded || s.r2 !== 'failed'),
        },
      ],
    });

    assert.equal(result.verified, true, `M1 failed: ${JSON.stringify(result.violatedInvariant)}`);
    assert.equal(result.exhaustedSpace, true);
    assert.ok(result.statesExplored >= 30);
  });

  /* ── M2: Two-Phase Backup Move Crash Consistency (Proved vs Naive Disproved) ── */
  it('M2 (PROVED + DISPROVED NAIVE): Two-phase backup move preserves verified data under arbitrary crashes; naive delete-before-pointer fails with counterexample', () => {
    interface BackupMoveState {
      phase: 'idle' | 'copying' | 'copied_verified' | 'pointer_switched' | 'done' | 'crashed';
      srcIntact: boolean;
      dstState: 'empty' | 'partial' | 'verified';
      pointer: 'src' | 'dst';
    }

    const twoPhaseResult = verifyModel<BackupMoveState>({
      name: 'BackupTwoPhaseMove',
      initialStates: [{ phase: 'idle', srcIntact: true, dstState: 'empty', pointer: 'src' }],
      encode: (s) => `${s.phase}|${s.srcIntact ? 1 : 0}|${s.dstState}|${s.pointer}`,
      transitions(s) {
        const out: Transition<BackupMoveState>[] = [];
        if (s.phase === 'idle') {
          out.push({ action: 'start_copy', next: { ...s, phase: 'copying', dstState: 'partial' } });
        } else if (s.phase === 'copying') {
          out.push({
            action: 'finish_copy_and_verify',
            next: { ...s, phase: 'copied_verified', dstState: 'verified' },
          });
          out.push({ action: 'crash_during_copy', next: { ...s, phase: 'crashed' } });
        } else if (s.phase === 'copied_verified') {
          out.push({ action: 'atomic_write_pointer', next: { ...s, phase: 'pointer_switched', pointer: 'dst' } });
          out.push({ action: 'crash_before_pointer', next: { ...s, phase: 'crashed' } });
        } else if (s.phase === 'pointer_switched') {
          out.push({ action: 'cleanup_src_after_verify', next: { ...s, phase: 'done', srcIntact: false } });
          out.push({ action: 'crash_after_pointer', next: { ...s, phase: 'crashed' } });
        }
        return out;
      },
      invariants: [
        {
          id: 'INV-05-ACTIVE-POINTER-INTACT',
          description: 'The location referenced by backup-location.json ALWAYS holds a complete verified snapshot copy',
          check: (s) => (s.pointer === 'src' ? s.srcIntact : s.dstState === 'verified'),
        },
        {
          id: 'INV-06-NO-DATA-LOSS',
          description: 'At least one complete verified copy exists at every step including arbitrary crashes',
          check: (s) => s.srcIntact || s.dstState === 'verified',
        },
      ],
    });
    assert.equal(twoPhaseResult.verified, true);
    assert.equal(twoPhaseResult.exhaustedSpace, true);

    // Contrast: naive protocol that cleans up source BEFORE writing backup-location.json MUST yield a counterexample
    const naiveResult = verifyModel<BackupMoveState>({
      name: 'NaiveBackupMove',
      initialStates: [{ phase: 'idle', srcIntact: true, dstState: 'empty', pointer: 'src' }],
      encode: (s) => `${s.phase}|${s.srcIntact ? 1 : 0}|${s.dstState}|${s.pointer}`,
      transitions(s) {
        const out: Transition<BackupMoveState>[] = [];
        if (s.phase === 'idle')
          out.push({ action: 'copy_verify', next: { ...s, phase: 'copied_verified', dstState: 'verified' } });
        if (s.phase === 'copied_verified') {
          out.push({ action: 'delete_src_early', next: { ...s, phase: 'pointer_switched', srcIntact: false } });
        }
        if (s.phase === 'pointer_switched') {
          out.push({ action: 'crash_before_pointer_write', next: { ...s, phase: 'crashed' } });
          out.push({ action: 'write_pointer', next: { ...s, phase: 'done', pointer: 'dst' } });
        }
        return out;
      },
      invariants: [
        {
          id: 'INV-05-ACTIVE-POINTER-INTACT',
          description: 'Active pointer must always point to intact data',
          check: (s) => (s.pointer === 'src' ? s.srcIntact : s.dstState === 'verified'),
        },
      ],
    });
    assert.equal(naiveResult.verified, false);
    assert.equal(naiveResult.violatedInvariant?.id, 'INV-05-ACTIVE-POINTER-INTACT');
    assert.ok((naiveResult.counterexampleTrace?.length ?? 0) >= 3);
  });

  /* ── M3: Direct Production Remote ACL Lattice & Fail-Closed Monotonicity ── */
  it('M3 (PRODUCTION CODE PROVED): Exhaustive Remote ACL lattice over real src/main/remote/acl/grants.ts proves grant monotonicity and non-owner approval safety floor', () => {
    type Principal = 'owner' | 'member';
    const BOT_ORDER: readonly BotGrantMode[] = ['none', 'read_only', 'chat_isolated', 'chat_shared'];
    const PRJ_ORDER: readonly ProjectGrantMode[] = ['none', 'view_only', 'collaborate', 'manage'];

    const buildRealPolicy = (
      principal: Principal,
      bot: BotGrantMode,
      project: ProjectGrantMode,
      allowProjectManage = true,
    ): PrincipalAclPolicy => {
      const base = buildPresetPrincipalPolicy(
        principal === 'owner' ? 'owner' : 'family_standard',
        principal === 'owner' ? 'owner' : 'member-1',
        principal === 'owner' ? 'Owner' : 'Member',
        1_760_000_000_000,
      );
      if (principal === 'owner') return base;
      return {
        ...base,
        capabilities: {
          ...base.capabilities,
          entityManagement: { ...base.capabilities.entityManagement, projects: allowProjectManage },
        },
        bots: { defaultMode: 'none', grants: { 'bot-1': bot } },
        projects: { defaultMode: 'none', grants: { 'prj-1': project } },
      };
    };

    const evaluateRealCaps = (principal: Principal, bot: BotGrantMode, project: ProjectGrantMode) => {
      const policy = buildRealPolicy(principal, bot, project);
      const owner = isOwnerPolicy(policy);
      const botMode = getBotGrantMode(policy, 'bot-1');
      const projectMode = getProjectGrantMode(policy, 'prj-1');
      return {
        canReadBot: owner || isBotReadable(botMode),
        canWriteBot: owner || isBotWritable(botMode),
        canReadProject: owner || isProjectReadable(projectMode),
        canEditProject: owner || isProjectCollaborator(projectMode),
        canApproveHostTool: canApproveAttention(policy, { kind: 'approval', details: { toolName: 'shell' } }),
      };
    };

    const isSubset = (a: ReturnType<typeof evaluateRealCaps>, b: ReturnType<typeof evaluateRealCaps>) =>
      (!a.canReadBot || b.canReadBot) &&
      (!a.canWriteBot || b.canWriteBot) &&
      (!a.canReadProject || b.canReadProject) &&
      (!a.canEditProject || b.canEditProject) &&
      (!a.canApproveHostTool || b.canApproveHostTool);

    let pairsChecked = 0;
    for (const p1 of ['member', 'owner'] as const) {
      for (const p2 of ['member', 'owner'] as const) {
        if (p1 === 'owner' && p2 === 'member') continue;
        for (let b1 = 0; b1 < BOT_ORDER.length; b1 += 1) {
          for (let b2 = b1; b2 < BOT_ORDER.length; b2 += 1) {
            for (let pr1 = 0; pr1 < PRJ_ORDER.length; pr1 += 1) {
              for (let pr2 = pr1; pr2 < PRJ_ORDER.length; pr2 += 1) {
                pairsChecked += 1;
                const c1 = evaluateRealCaps(p1, BOT_ORDER[b1]!, PRJ_ORDER[pr1]!);
                const c2 = evaluateRealCaps(p2, BOT_ORDER[b2]!, PRJ_ORDER[pr2]!);
                assert.equal(
                  isSubset(c1, c2),
                  true,
                  `Monotonicity violated for (${p1},${BOT_ORDER[b1]},${PRJ_ORDER[pr1]}) <= (${p2},${BOT_ORDER[b2]},${PRJ_ORDER[pr2]})`,
                );
                if (p1 === 'member') {
                  assert.equal(c1.canApproveHostTool, false, 'Real canApproveAttention must fail closed for non-owner');
                  if (PRJ_ORDER[pr1] === 'none') {
                    assert.equal(c1.canReadProject, false, 'Non-owner with project=none must never read project');
                  }
                }
              }
            }
          }
        }
      }
    }
    assert.equal(pairsChecked, 300);
    // Also verify fail-closed capability gating: `manage` without `entityManagement.projects` drops to `none`
    const unprivilegedManage = buildRealPolicy('member', 'none', 'manage', false);
    assert.equal(getProjectGrantMode(unprivilegedManage, 'prj-1'), 'none');
  });

  /* ── M4: Conversation Title CAS Lifecycle (L0 -> L1 -> L2 vs Manual) ───── */
  it('M4 (PROVED): Exhaustive Title CAS state machine proves manual renames are never overwritten by async L1/L2 refinements', () => {
    type TitleSource = 'default' | 'auto_first_message' | 'auto_ai' | 'manual';
    interface TitleState {
      source: TitleSource;
      version: number;
      l2InFlightSnapshotVersion: number | null;
      manualEverOverwritten: boolean;
    }

    const result = verifyModel<TitleState>({
      name: 'TitleLifecycleCAS',
      initialStates: [{ source: 'default', version: 0, l2InFlightSnapshotVersion: null, manualEverOverwritten: false }],
      encode: (s) =>
        `${s.source}|${s.version}|${s.l2InFlightSnapshotVersion ?? 'n'}|${s.manualEverOverwritten ? 1 : 0}`,
      transitions(s) {
        const out: Transition<TitleState>[] = [];
        const capVersion = (v: number) => Math.min(v, 4);

        // L1 sync heading on first user message (only applies when source === 'default')
        if (s.source === 'default') {
          out.push({
            action: 'apply_L1_sync',
            next: { ...s, source: 'auto_first_message', version: capVersion(s.version + 1) },
          });
        }
        // Start async L2 refinement snapshot
        if ((s.source === 'default' || s.source === 'auto_first_message') && s.l2InFlightSnapshotVersion === null) {
          out.push({
            action: 'start_L2_async',
            next: { ...s, l2InFlightSnapshotVersion: s.version },
          });
        }
        // User manual rename at any time
        if (s.version < 4) {
          out.push({
            action: 'user_manual_rename',
            next: { ...s, source: 'manual', version: capVersion(s.version + 1) },
          });
        }
        // Async L2 commit with CAS + titleSource guard
        if (s.l2InFlightSnapshotVersion !== null) {
          const casMatches = s.l2InFlightSnapshotVersion === s.version && s.source !== 'manual';
          out.push({
            action: 'commit_L2_CAS',
            next: casMatches
              ? {
                  source: 'auto_ai',
                  version: capVersion(s.version + 1),
                  l2InFlightSnapshotVersion: null,
                  manualEverOverwritten: s.manualEverOverwritten || s.source === 'manual',
                }
              : {
                  ...s,
                  l2InFlightSnapshotVersion: null,
                },
          });
        }
        return out;
      },
      invariants: [
        {
          id: 'INV-11-MANUAL-TITLE-IMMUTABLE',
          description: 'Once titleSource is manual, no L1/L2 async commit may overwrite it',
          check: (s) => !s.manualEverOverwritten,
        },
      ],
    });

    assert.equal(result.verified, true);
    assert.equal(result.exhaustedSpace, true);
  });

  /* ── M5: Unread Anchor State Machine (Pre-Fix Counterexample vs Post-Fix Proof) ── */
  it('M5 (PROVED POST-FIX + REPRODUCED PRE-FIX CE): Unread Anchor state machine proves post-markRead live arrivals never falsely pop unread divider', () => {
    interface AnchorModelState {
      cursor: 'none' | 't1' | 't2';
      hadUnread: boolean;
      locked: boolean;
      markReadHappened: boolean;
      falseLiveDivider: boolean;
    }

    const buildModel = (buggyUndefinedCheck: boolean) =>
      verifyModel<AnchorModelState>({
        name: buggyUndefinedCheck ? 'UnreadAnchorBuggy' : 'UnreadAnchorFixed',
        initialStates: [
          { cursor: 'none', hadUnread: false, locked: false, markReadHappened: false, falseLiveDivider: false },
        ],
        encode: (s) =>
          `${s.cursor}|${s.hadUnread ? 1 : 0}|${s.locked ? 1 : 0}|${s.markReadHappened ? 1 : 0}|${s.falseLiveDivider ? 1 : 0}`,
        transitions(s) {
          const out: Transition<AnchorModelState>[] = [];
          // Foreground markRead advances cursor from none -> t1 or t1 -> t2
          if (s.cursor === 'none') {
            const cursorAdvanced = !buggyUndefinedCheck;
            out.push({
              action: 'markRead_none_to_t1',
              next: { ...s, cursor: 't1', locked: s.locked || cursorAdvanced, markReadHappened: true },
            });
          } else if (s.cursor === 't1') {
            out.push({
              action: 'markRead_t1_to_t2',
              next: { ...s, cursor: 't2', locked: true, markReadHappened: true },
            });
          }
          // Live arrival after markRead
          if (s.markReadHappened && !s.hadUnread) {
            const promotes = !s.locked;
            out.push({
              action: 'live_message_arrives',
              next: {
                ...s,
                hadUnread: promotes ? true : s.hadUnread,
                falseLiveDivider: s.falseLiveDivider || promotes,
              },
            });
          }
          return out;
        },
        invariants: [
          {
            id: 'INV-13-NO-LIVE-DIVIDER-AFTER-MARKREAD',
            description: 'Live messages arriving after foreground markRead must never pop an unread divider',
            check: (s) => !s.falseLiveDivider,
          },
        ],
      });

    // Buggy model (pre-fix CE-05) yields exact 2-step counterexample trace
    const buggy = buildModel(true);
    assert.equal(buggy.verified, false);
    assert.deepEqual(
      buggy.counterexampleTrace?.map((step) => step.action),
      ['<init>', 'markRead_none_to_t1', 'live_message_arrives'],
    );

    // Fixed model is exhaustively proved
    const fixed = buildModel(false);
    assert.equal(fixed.verified, true);
    assert.equal(fixed.exhaustedSpace, true);
  });

  /* ── M6: Executable Verification of All 5 Real Production Counterexamples (CE-01..CE-05) ── */
  it('M6 (ALL 5 PRODUCTION COUNTEREXAMPLES CLOSED): CE-01 through CE-05 are verified fixed against real production functions', () => {
    // CE-01: projector depth > 20 fail-closed
    let deep: Record<string, unknown> = { apiKey: 'sk-ce01', password: 'pw', filePath: '/Users/x/.ssh/id_rsa' };
    for (let i = 0; i < 24; i += 1) deep = { wrap: deep };
    const serialized = JSON.stringify(projectRemoteResult('test.op', deep)) ?? '';
    assert.equal(serialized.includes('sk-ce01'), false);
    assert.equal(serialized.includes('/Users/x/.ssh/id_rsa'), false);

    // CE-02: expandRedactedHomePath backslash '..' traversal blocked
    const ce02 = 'C:/Users/<user>/docs\\..\\..\\Windows\\win.ini';
    assert.equal(expandRedactedHomePath(ce02, 'C:\\Users\\alice'), ce02);

    // CE-03: remote relative sentinel cannot elevate to absolute Windows drive
    assert.equal(parseLocalFileTarget('/__tidehand_workspace__/C:/Windows/win.ini'), null);
    assert.equal(parseLocalFileTarget('/__tidehand_project__/~/secret.txt'), null);

    // CE-04 (+ CR P0-2): rewriteProjectLinksInMarkdown blocks .env, escaping symlinks, AND symlinks into .git/*
    const dir = mkdtempSync(join(tmpdir(), 'formal-ce04-'));
    try {
      writeFileSync(join(dir, '.env'), 'K=V\n');
      mkdirSync(join(dir, '.git'), { recursive: true });
      writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      symlinkSync('/etc/hosts', join(dir, 'escape.md'));
      symlinkSync(join(dir, '.git', 'HEAD'), join(dir, 'git-alias.md'));
      const md = `[env](file://${dir}/.env) [sym](file://${dir}/escape.md) [git](file://${dir}/git-alias.md)`;
      assert.equal(rewriteProjectLinksInMarkdown(md, { projectRootPath: dir, excludedSubdirs: [] }), md);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // CE-05 (+ CR P0-1): unread-anchor locks on markRead from undefined -> defined,
    // while still allowing cold-cache SWR hydration to promote when unread replies arrive.
    let clock = 1000;
    const tracker = createSessionUnreadEntryTracker({ now: () => clock, promotionWindowMs: 2500 });
    tracker.observe('sess-ce05', { lastReadAt: undefined }, undefined);
    clock = 1100;
    tracker.observe('sess-ce05', { lastReadAt: 5000 }, 4000);
    clock = 1300;
    const afterLive = tracker.observe('sess-ce05', { lastReadAt: 5000 }, 6000);
    assert.equal(afterLive.hadUnread, false);

    clock = 1000;
    const swrTracker = createSessionUnreadEntryTracker({ now: () => clock, promotionWindowMs: 2500 });
    swrTracker.observe('sess-swr', { lastReadAt: undefined, runtimeSummary: { hasUnreadMessage: false } }, undefined);
    clock = 1150;
    const hydrated = swrTracker.observe(
      'sess-swr',
      { lastReadAt: 5000, runtimeSummary: { hasUnreadMessage: true, readCursorAt: 5000 } },
      9000,
    );
    assert.equal(hydrated.hadUnread, true);
    assert.equal(hydrated.readCursor, 5000);
  });
});
