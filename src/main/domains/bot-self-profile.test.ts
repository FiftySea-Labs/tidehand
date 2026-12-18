import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { avatarPresets } from '@tidehand/avatar-kit';
import { findProductHelp } from '../capabilities/product-catalog';
import { botAvatarConfigSchema } from './bots/avatar-tool-input';
import { HostError, type ControlActionRecord, type Data, type Execution } from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createAvatars } from './avatars';
import {
  CREATE_BOT_SPEC,
  executeBotLifecycleTool,
  restoreBotLifecycleControlAction,
  UPDATE_BOT_SPEC,
} from './bot-lifecycle-tools';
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

  it('lists the complete BOT preset directory on demand and rejects Flow or unknown IDs', () => {
    const guide = findProductHelp('entity-avatars');
    assert.ok(guide);
    const listed = new Set(guide.content.split(/[\s,]+/));
    for (const { id } of avatarPresets('bot')) {
      assert.ok(listed.has(id), id);
      assert.ok(botAvatarConfigSchema.safeParse({ kind: 'preset', id }).success, id);
    }
    for (const id of ['unknown-preset', ...avatarPresets('flow').map((preset) => preset.id)]) {
      assert.equal(botAvatarConfigSchema.safeParse({ kind: 'preset', id }).success, false, id);
    }
  });

  it('accepts version-free avatar inputs in create_bot/update_bot, strips legacy version:2, normalizes tone aliases, and preserves oneOf schemas', async () => {
    // 1. Advertised schemas omit internal `version` / `const: 2` and preserve lossless `oneOf` branches.
    for (const spec of [CREATE_BOT_SPEC, UPDATE_BOT_SPEC]) {
      const avatarSchema = (spec.inputSchema.properties as Data).avatar as Data;
      assert.ok(Array.isArray(avatarSchema.oneOf), `${spec.name} avatar schema must preserve oneOf branches`);
      const serialized = JSON.stringify(avatarSchema);
      assert.ok(!serialized.includes('"version"'), `${spec.name} avatar schema must not advertise internal version`);
      assert.ok(!serialized.includes('"const":2'), `${spec.name} avatar schema must not advertise const:2`);
      const emojiBranch = (avatarSchema.oneOf as Data[]).find(
        (b) => ((b.properties as Data)?.kind as Data)?.const === 'emoji',
      );
      assert.deepEqual(emojiBranch?.required, ['kind', 'emoji']);
      const presetBranch = (avatarSchema.oneOf as Data[]).find(
        (b) => ((b.properties as Data)?.kind as Data)?.const === 'preset',
      );
      assert.ok(presetBranch);
      assert.deepEqual(presetBranch.required, ['kind', 'id']);
      const idSchema = (presetBranch.properties as Data).id as Data;
      assert.equal(idSchema.type, 'string');
      assert.equal(idSchema.enum, undefined);
      assert.match(String(idSchema.description), /entity-avatars/);
    }

    const dir = mkdtempSync(join(tmpdir(), 'tidehand-bot-avatar-contract-'));
    try {
      const store = openWorkspace(dir);
      const runtime = createRuntime(store);
      const bots = createBots(
        store,
        runtime.runs,
        () => ({ epoch: 0, items: [] }),
        () => {},
      );
      const caller = bots.handlers['bots.save']({
        name: 'Lead Bot',
        role: 'Coordinator',
        workspacePath: dir,
        permissionPolicy: 'trusted',
      }) as Bot;
      const baseDeps = {
        store,
        execution: makeExecution(caller.id, dir),
        bots: () => bots,
        approve: async () => undefined,
        intent: () => undefined,
        nonOwnerRun: false,
        trustedAutoApprove: true,
        directApplyAllowed: true,
      };

      // 2. create_bot with emoji omitting `version` succeeds and persists canonical version: 2
      const createdEmoji = (await executeBotLifecycleTool({
        ...baseDeps,
        name: 'create_bot',
        input: {
          name: '程序猿',
          role: 'Coding specialist',
          avatar: { kind: 'emoji', emoji: '💻', tone: 'cobalt' },
        },
      })) as { botId: string };
      assert.deepEqual(bots.get(createdEmoji.botId).avatar, {
        kind: 'emoji',
        version: 2,
        emoji: '💻',
        tone: 'cobalt',
      });

      // 3. create_bot with preset omitting `tone` (or passing legacy `tone`), and initials omitting both `version` & `tone` with legacy avatarColor alias
      const createdPreset = (await executeBotLifecycleTool({
        ...baseDeps,
        name: 'create_bot',
        input: {
          name: '运维狮',
          role: 'Ops specialist',
          avatar: { kind: 'preset', id: 'fox' },
        },
      })) as { botId: string };
      assert.equal(bots.get(createdPreset.botId).avatar?.kind, 'preset');
      assert.equal((bots.get(createdPreset.botId).avatar as Data).id, 'fox');

      const createdAliasTone = (await executeBotLifecycleTool({
        ...baseDeps,
        name: 'create_bot',
        input: {
          name: '洛托姆',
          role: 'Device specialist',
          avatarColor: 'forest',
          avatar: { kind: 'initials' },
        },
      })) as { botId: string };
      assert.deepEqual(bots.get(createdAliasTone.botId).avatar, {
        kind: 'initials',
        version: 2,
        tone: 'sage',
      });

      // 4. Backward compatibility: stringified JSON with version: 2 + legacy tone alias still succeeds, and preset with tone still succeeds
      const updatedCompat = (await executeBotLifecycleTool({
        ...baseDeps,
        name: 'update_bot',
        input: {
          botId: createdEmoji.botId,
          avatar: JSON.stringify({ kind: 'emoji', version: 2, emoji: '🦊', tone: 'slate' }),
        },
      })) as { botId: string };
      assert.deepEqual(bots.get(updatedCompat.botId).avatar, {
        kind: 'emoji',
        version: 2,
        emoji: '🦊',
        tone: 'cobalt',
      });

      await executeBotLifecycleTool({
        ...baseDeps,
        name: 'update_bot',
        input: {
          botId: createdEmoji.botId,
          avatar: { kind: 'preset', id: 'breaker', tone: 'coral' },
        },
      });
      assert.equal((bots.get(createdEmoji.botId).avatar as Data).id, 'breaker');

      // 4b. Additional contract paths: default 'coral' fallback when both tone & avatarColor omitted,
      //     update_bot inheriting existing BOT tone, string version "2", image branch without version/tone,
      //     and top-level stringified JSON payload with legacy version + tone aliases.
      const createdDefaultTone = (await executeBotLifecycleTool({
        ...baseDeps,
        name: 'create_bot',
        input: {
          name: 'Default Tone Bot',
          role: 'Fallback tone specialist',
          avatar: { kind: 'emoji', emoji: '🧭' },
        },
      })) as { botId: string };
      assert.deepEqual(bots.get(createdDefaultTone.botId).avatar, {
        kind: 'emoji',
        version: 2,
        emoji: '🧭',
        tone: 'coral',
      });

      const createdImageAsset = 'a'.repeat(64);
      const createdImage = (await executeBotLifecycleTool({
        ...baseDeps,
        name: 'create_bot',
        input: {
          name: 'Image Bot',
          role: 'Image specialist',
          avatarColor: 'teal',
          avatar: { kind: 'image', assetId: createdImageAsset, mimeType: 'image/webp' },
        },
      })) as { botId: string };
      assert.deepEqual(bots.get(createdImage.botId).avatar, {
        kind: 'image',
        version: 2,
        assetId: createdImageAsset,
        mimeType: 'image/webp',
        tone: 'teal',
      });

      // update_bot omitting tone inherits existing BOT tone ('teal') and accepts string version "2"
      await executeBotLifecycleTool({
        ...baseDeps,
        name: 'update_bot',
        input: {
          botId: createdImage.botId,
          avatar: { kind: 'emoji', version: '2', emoji: '🧪' },
        },
      });
      assert.deepEqual(bots.get(createdImage.botId).avatar, {
        kind: 'emoji',
        version: 2,
        emoji: '🧪',
        tone: 'teal',
      });

      // Top-level stringified JSON input (e.g. Codex/MCP bridge) still runs prepareBotAvatarToolArgs
      const createdFromTopLevelJson = (await executeBotLifecycleTool({
        ...baseDeps,
        name: 'create_bot',
        input: JSON.stringify({
          name: 'Stringified Root Bot',
          role: 'Bridge specialist',
          avatarColor: 'forest',
          avatar: { kind: 'emoji', version: 2, emoji: '🦊', tone: 'slate' },
        }) as unknown as Data,
      })) as { botId: string };
      assert.deepEqual(bots.get(createdFromTopLevelJson.botId).avatar, {
        kind: 'emoji',
        version: 2,
        emoji: '🦊',
        tone: 'cobalt',
      });

      // 5. Unsupported explicit version and multi-grapheme emoji throw structured INVALID_TOOL_ARGUMENTS
      await assert.rejects(
        () =>
          executeBotLifecycleTool({
            ...baseDeps,
            name: 'create_bot',
            input: {
              name: 'Bad Version Bot',
              role: 'Test',
              avatar: { kind: 'emoji', version: 1, emoji: '💻', tone: 'cobalt' },
            },
          }),
        (err: unknown) =>
          err instanceof HostError &&
          err.code === 'INVALID_TOOL_ARGUMENTS' &&
          err.details?.field === 'avatar.version' &&
          String(err.details?.reason).includes('Omit avatar.version'),
      );

      await assert.rejects(
        () =>
          executeBotLifecycleTool({
            ...baseDeps,
            name: 'create_bot',
            input: {
              name: 'Bad Emoji Bot',
              role: 'Test',
              avatar: { kind: 'emoji', emoji: '💻🔥', tone: 'cobalt' },
            },
          }),
        (err: unknown) =>
          err instanceof HostError && err.code === 'INVALID_TOOL_ARGUMENTS' && err.details?.field === 'avatar.emoji',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
