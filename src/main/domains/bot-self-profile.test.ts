import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HostError, type ControlActionRecord, type Data, type Execution } from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createAvatars } from './avatars';
import { executeBotLifecycleTool, restoreBotLifecycleControlAction } from './bot-lifecycle-tools';
import { type Bot, createBots } from './bots';

// Minimal valid 1x1 transparent PNG (67 bytes)
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function makeExecution(botId: string, workspacePath: string): Execution {
  return {
    run: {
      id: 'run-self-edit-1',
      version: 1,
      status: 'running',
      request: {
        trigger: 'bot_message',
        executor: { kind: 'bot', id: botId },
        target: { kind: 'conversation', id: 'sess-1', sessionId: 'sess-1' },
      },
    },
    workspacePath,
    signal: new AbortController().signal,
  } as unknown as Execution;
}

describe('Bot self-profile editing (avatar, tiered direct-apply, undo, security)', () => {
  it('returns structured avatar from get_bot, direct-applies shallow self profile edits with Undo, and guards role/cross-bot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-bot-self-'));
    try {
      const store = openWorkspace(dir);
      const runtime = createRuntime(store);
      const bots = createBots(
        store,
        runtime.runs,
        () => ({ epoch: 0, items: [] }),
        () => {},
      );
      const avatars = createAvatars(dir);

      const selfBot = bots.handlers['bots.save']({
        name: 'Tide Assistant',
        role: 'Helpful specialist',
        summary: 'Original summary',
        permissionPolicy: 'workspace_auto',
        workspacePath: dir,
        avatar: { kind: 'preset', id: 'tide-cat', tone: 'cobalt' },
      }) as Bot;
      const otherBot = bots.handlers['bots.save']({
        name: 'Other Bot',
        role: 'Peer',
      }) as Bot;

      const execution = makeExecution(selfBot.id, dir);
      let approveCalls = 0;
      const recordedActions: ControlActionRecord[] = [];
      const recordControlAction = (entry: {
        runId: string;
        botId: string;
        sessionId?: string;
        kind: ControlActionRecord['kind'];
        targetId: string;
        targetName: string;
        summary: string;
        settingsPath?: string;
        targetRoute?: string;
        beforeSnapshot?: Data;
        afterSnapshot?: Data;
        afterVersion: number;
      }): ControlActionRecord => {
        const rec: ControlActionRecord = {
          id: `ca-${recordedActions.length + 1}`,
          version: 1,
          createdAt: Date.now(),
          undone: false,
          ...entry,
        };
        store.put('control_actions', rec);
        recordedActions.push(rec);
        return rec;
      };

      const baseDeps = {
        store,
        execution,
        intent: () => {},
        nonOwnerRun: false,
        directApplyAllowed: true,
        approve: async () => {
          approveCalls += 1;
        },
        bots: () => bots,
        avatars,
        recordControlAction,
      };

      // 1. get_bot exposes structured avatar
      const fetched = await executeBotLifecycleTool({
        ...baseDeps,
        name: 'get_bot',
        input: { botId: selfBot.id },
      });
      assert.deepEqual((fetched.bot as Data).avatar, { kind: 'preset', id: 'tide-cat', tone: 'cobalt' });

      // 2. Self shallow profile update (avatar + summary) direct-applies WITHOUT calling approve()
      const selfRes = await executeBotLifecycleTool({
        ...baseDeps,
        name: 'update_bot',
        input: {
          botId: selfBot.id,
          summary: 'Updated concise bio',
          avatar: { kind: 'emoji', version: 2, emoji: '🧭', tone: 'amber' },
        },
      });
      assert.equal(approveCalls, 0);
      assert.equal(selfRes.updated, true);
      const afterSelf = bots.get(selfBot.id);
      assert.equal(afterSelf.summary, 'Updated concise bio');
      assert.deepEqual(afterSelf.avatar, { kind: 'emoji', version: 2, emoji: '🧭', tone: 'amber' });

      // 3. One-click Undo restores previous avatar & summary losslessly
      const lastAction = recordedActions[recordedActions.length - 1]!;
      restoreBotLifecycleControlAction({
        store,
        bots,
        kind: lastAction.kind as 'bot_update',
        targetId: lastAction.targetId,
        beforeSnapshot: lastAction.beforeSnapshot,
        afterVersion: lastAction.afterVersion,
      });
      const restored = bots.get(selfBot.id);
      assert.equal(restored.summary, 'Original summary');
      assert.deepEqual(restored.avatar, { kind: 'preset', id: 'tide-cat', tone: 'cobalt' });

      // 4. Editing own `role` still requires approval even when directApplyAllowed is true
      await executeBotLifecycleTool({
        ...baseDeps,
        name: 'update_bot',
        input: {
          botId: selfBot.id,
          role: 'Updated deeper system instructions',
        },
      });
      assert.equal(approveCalls, 1);

      // 5. Editing another BOT's shallow profile still requires approval
      await executeBotLifecycleTool({
        ...baseDeps,
        name: 'update_bot',
        input: {
          botId: otherBot.id,
          summary: 'Cross-bot edit',
        },
      });
      assert.equal(approveCalls, 2);

      // 6. Self-escalation remains forbidden
      await assert.rejects(
        () =>
          executeBotLifecycleTool({
            ...baseDeps,
            name: 'update_bot',
            input: {
              botId: selfBot.id,
              permissionPolicy: 'trusted',
            },
          }),
        (err: unknown) => err instanceof HostError && err.code === 'SETTINGS_PERMISSION_WIDEN_FORBIDDEN',
      );

      // 7. avatarImagePath ingests valid workspace PNG and rejects SVG, symlink, and workspace escape
      const pngPath = join(dir, 'avatar.png');
      writeFileSync(pngPath, Buffer.from(TINY_PNG_BASE64, 'base64'));
      const imgRes = await executeBotLifecycleTool({
        ...baseDeps,
        name: 'update_bot',
        input: {
          botId: selfBot.id,
          avatarImagePath: 'avatar.png',
        },
      });
      assert.equal(approveCalls, 2); // still direct-applied!
      assert.equal(imgRes.updated, true);
      const updatedAvatar = bots.get(selfBot.id).avatar as Data;
      assert.equal(updatedAvatar.kind, 'image');
      assert.equal(updatedAvatar.version, 2);
      assert.equal(typeof updatedAvatar.assetId, 'string');

      const svgPath = join(dir, 'bad.svg');
      writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
      await assert.rejects(
        () =>
          executeBotLifecycleTool({
            ...baseDeps,
            name: 'update_bot',
            input: { botId: selfBot.id, avatarImagePath: 'bad.svg' },
          }),
        (err: unknown) => err instanceof HostError && err.code === 'INVALID_AVATAR_FORMAT',
      );

      const linkPath = join(dir, 'link.png');
      symlinkSync(pngPath, linkPath);
      await assert.rejects(
        () =>
          executeBotLifecycleTool({
            ...baseDeps,
            name: 'update_bot',
            input: { botId: selfBot.id, avatarImagePath: 'link.png' },
          }),
        (err: unknown) => err instanceof HostError,
      );

      await assert.rejects(
        () =>
          executeBotLifecycleTool({
            ...baseDeps,
            name: 'update_bot',
            input: { botId: selfBot.id, avatarImagePath: '../outside.png' },
          }),
        (err: unknown) => err instanceof HostError,
      );

      // 8. Under trustedAutoApprove: true, non-privilege-widening role and cross-bot profile edits auto-apply
      const approvalsBeforeTrusted = approveCalls;
      await executeBotLifecycleTool({
        ...baseDeps,
        trustedAutoApprove: true,
        name: 'update_bot',
        input: { botId: selfBot.id, role: 'Deep instruction edit under trusted' },
      });
      await executeBotLifecycleTool({
        ...baseDeps,
        trustedAutoApprove: true,
        name: 'update_bot',
        input: { botId: otherBot.id, summary: 'Cross-bot edit under trusted' },
      });
      assert.equal(approveCalls, approvalsBeforeTrusted);

      // 9. Undo restores the automatically assigned avatar.
      const defaultAvatarBot = bots.handlers['bots.save']({
        name: 'Default Avatar Bot',
        role: 'Fresh helper',
        permissionPolicy: 'workspace_auto',
      }) as Bot;
      assert.equal(defaultAvatarBot.avatar?.kind, 'preset');
      assert.equal(defaultAvatarBot.avatarColor, defaultAvatarBot.avatar?.tone);

      await executeBotLifecycleTool({
        ...baseDeps,
        execution: makeExecution(defaultAvatarBot.id, dir),
        name: 'update_bot',
        input: {
          botId: defaultAvatarBot.id,
          avatar: { kind: 'emoji', version: 2, emoji: '🦊', tone: 'coral' },
        },
      });
      assert.deepEqual(bots.get(defaultAvatarBot.id).avatar, { kind: 'emoji', version: 2, emoji: '🦊', tone: 'coral' });
      const defaultAvatarUndo = recordedActions[recordedActions.length - 1]!;
      restoreBotLifecycleControlAction({
        store,
        bots,
        kind: defaultAvatarUndo.kind as 'bot_update',
        targetId: defaultAvatarUndo.targetId,
        beforeSnapshot: defaultAvatarUndo.beforeSnapshot,
        afterVersion: defaultAvatarUndo.afterVersion,
      });
      assert.deepEqual(bots.get(defaultAvatarBot.id).avatar, defaultAvatarBot.avatar);
      assert.equal(bots.get(defaultAvatarBot.id).avatarColor, defaultAvatarBot.avatarColor);

      // 10. P1-5: Missing workspace directory on disk throws semantic WORKSPACE_NOT_BOUND (not raw ENOENT)
      const ghostWorkspace = join(dir, 'deleted-workspace-dir');
      mkdirSync(ghostWorkspace, { recursive: true });
      const ghostBot = bots.handlers['bots.save']({
        name: 'Ghost WS Bot',
        role: 'Helper',
        workspacePath: ghostWorkspace,
        permissionPolicy: 'workspace_auto',
      }) as Bot;
      rmSync(ghostWorkspace, { recursive: true, force: true });
      await assert.rejects(
        () =>
          executeBotLifecycleTool({
            ...baseDeps,
            execution: makeExecution(ghostBot.id, ghostWorkspace),
            name: 'update_bot',
            input: { botId: ghostBot.id, avatarImagePath: 'avatar.png' },
          }),
        (err: unknown) => err instanceof HostError && err.code === 'WORKSPACE_NOT_BOUND',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
