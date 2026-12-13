import assert from 'node:assert/strict';
import test from 'node:test';
import { type EntityAvatarConfig, presetAvatar, resolveBotAvatar } from '@tidehand/avatar-kit';
import type { MobileBotSummary } from '../../features/bots/botChatStore';
import { defaultMobileBotFallbackRole } from '../../features/onboarding/onboardingTypes';
import {
  areAvatarConfigsEqual,
  buildBotCreatePayload,
  buildBotUpdatePatch,
  buildInitialBotEditorDraft,
  isBotEditorDirty,
  isBotPermissionElevation,
  isBotPermissionOptionBlocked,
  MAX_BOT_STARTER_PROMPTS,
  normalizeStarterPrompts,
} from './botEditorHelpers';

function makeBot(overrides: Partial<MobileBotSummary> = {}): MobileBotSummary {
  return {
    id: 'bot_alpha',
    version: 3,
    name: 'Alpha Assistant',
    role: 'Help with daily briefs and project reviews.',
    summary: 'Daily assistant',
    groupId: 'grp_work',
    starterPrompts: ['Summarize today', 'Check open tasks'],
    permissionPolicy: 'workspace_auto',
    avatar: presetAvatar('breaker'),
    ...overrides,
  };
}

test('normalizeStarterPrompts trims blanks and caps at MAX_BOT_STARTER_PROMPTS', () => {
  assert.deepEqual(normalizeStarterPrompts(undefined), []);
  assert.deepEqual(normalizeStarterPrompts(['  First ', '', '   ', 'Second', 'Third', 'Fourth', 'Fifth']), [
    'First',
    'Second',
    'Third',
    'Fourth',
  ]);
  assert.equal(MAX_BOT_STARTER_PROMPTS, 4);
});

test('areAvatarConfigsEqual matches preset, emoji, image, and initials semantically', () => {
  const breaker = presetAvatar('breaker');
  assert.equal(areAvatarConfigsEqual(breaker, presetAvatar('breaker')), true);
  assert.equal(areAvatarConfigsEqual(breaker, presetAvatar('fox')), false);

  const emojiA: EntityAvatarConfig = { kind: 'emoji', version: 2, emoji: '🦊', tone: 'coral' };
  const emojiB: EntityAvatarConfig = { kind: 'emoji', version: 2, emoji: '🦊', tone: 'coral' };
  const emojiC: EntityAvatarConfig = { kind: 'emoji', version: 2, emoji: '🦉', tone: 'coral' };
  assert.equal(areAvatarConfigsEqual(emojiA, emojiB), true);
  assert.equal(areAvatarConfigsEqual(emojiA, emojiC), false);

  const imgA: EntityAvatarConfig = {
    kind: 'image',
    version: 2,
    assetId: 'asset-1',
    mimeType: 'image/webp',
    tone: 'cobalt',
  };
  const imgB: EntityAvatarConfig = {
    kind: 'image',
    version: 2,
    assetId: 'asset-1',
    mimeType: 'image/webp',
    tone: 'cobalt',
  };
  assert.equal(areAvatarConfigsEqual(imgA, imgB), true);
  assert.equal(areAvatarConfigsEqual(imgA, { ...imgB, assetId: 'asset-2' }), false);
});

test('buildInitialBotEditorDraft hydrates edit baselines and create defaults', () => {
  const bot = makeBot();
  const editDraft = buildInitialBotEditorDraft({ isEdit: true, bot, ownerAccess: true });
  assert.equal(editDraft.name, 'Alpha Assistant');
  assert.equal(editDraft.summary, 'Daily assistant');
  assert.equal(editDraft.groupId, 'grp_work');
  assert.equal(editDraft.permissionPolicy, 'workspace_auto');
  assert.deepEqual(editDraft.starterPrompts, ['Summarize today', 'Check open tasks']);
  assert.equal(editDraft.avatarChoice, undefined);

  const ownerCreate = buildInitialBotEditorDraft({ isEdit: false, ownerAccess: true });
  assert.equal(ownerCreate.permissionPolicy, 'workspace_auto');
  assert.deepEqual(ownerCreate.starterPrompts, []);

  const memberCreate = buildInitialBotEditorDraft({ isEdit: false, ownerAccess: false });
  assert.equal(memberCreate.permissionPolicy, 'ask');
});

test('isBotEditorDirty detects real edits and ignores whitespace-only edits, blank trailing starters, or reverted avatars', () => {
  const bot = makeBot();
  const base = buildInitialBotEditorDraft({ isEdit: true, bot, ownerAccess: true });
  assert.equal(isBotEditorDirty(base, { isEdit: true, bot, ownerAccess: true }), false);

  // Leading/trailing whitespace edits do not falsely mark the form dirty.
  assert.equal(
    isBotEditorDirty(
      { ...base, name: `  ${bot.name}  `, summary: `  ${bot.summary}  `, role: `  ${bot.role}  ` },
      { isEdit: true, bot, ownerAccess: true },
    ),
    false,
  );

  // Adding an empty starter input row before typing is not dirty.
  assert.equal(
    isBotEditorDirty(
      { ...base, starterPrompts: [...base.starterPrompts, '   '] },
      { isEdit: true, bot, ownerAccess: true },
    ),
    false,
  );

  // Changing avatar marks dirty; reverting back to baseline avatar clears dirty.
  const fox = presetAvatar('fox');
  assert.equal(isBotEditorDirty({ ...base, avatarChoice: fox }, { isEdit: true, bot, ownerAccess: true }), true);
  assert.equal(
    isBotEditorDirty({ ...base, avatarChoice: resolveBotAvatar(bot) }, { isEdit: true, bot, ownerAccess: true }),
    false,
  );

  // Create mode starts clean and becomes dirty on any field change.
  const createBase = buildInitialBotEditorDraft({ isEdit: false, ownerAccess: true });
  assert.equal(isBotEditorDirty(createBase, { isEdit: false, ownerAccess: true }), false);
  assert.equal(isBotEditorDirty({ ...createBase, name: 'Writer' }, { isEdit: false, ownerAccess: true }), true);
});

test('buildBotCreatePayload enforces ACL boundaries and trusted elevation confirmation', () => {
  const ownerPayload = buildBotCreatePayload(
    {
      name: '  Release Bot  ',
      role: '',
      summary: '  Handles releases ',
      groupId: 'grp_ops',
      starterPrompts: ['  Draft notes ', ''],
      permissionPolicy: 'trusted',
      avatarChoice: presetAvatar('fox'),
    },
    { language: 'en', ownerAccess: true },
  );
  assert.equal(ownerPayload.name, 'Release Bot');
  assert.equal(ownerPayload.role, defaultMobileBotFallbackRole('en'));
  assert.equal(ownerPayload.summary, 'Handles releases');
  assert.equal(ownerPayload.groupId, 'grp_ops');
  assert.deepEqual(ownerPayload.starterPrompts, ['Draft notes']);
  assert.equal(ownerPayload.permissionPolicy, 'trusted');
  assert.equal(ownerPayload.confirmedHighRisk, true);
  assert.deepEqual(ownerPayload.avatar, presetAvatar('fox'));

  const nonOwnerPayload = buildBotCreatePayload(
    {
      name: 'Personal Bot',
      role: 'Help me read notes.',
      summary: '',
      groupId: 'grp_ops',
      starterPrompts: [],
      permissionPolicy: 'trusted',
    },
    { language: 'zh-CN', ownerAccess: false },
  );
  assert.equal(nonOwnerPayload.permissionPolicy, 'ask');
  assert.equal(nonOwnerPayload.confirmedHighRisk, undefined);
  assert.equal(nonOwnerPayload.groupId, undefined);
});

test('buildBotUpdatePatch preserves cleared summary over JSON-RPC, falls back blank role, and handles elevation/ACL', () => {
  const bot = makeBot({ permissionPolicy: 'workspace_auto', summary: 'Existing summary' });
  const base = buildInitialBotEditorDraft({ isEdit: true, bot, ownerAccess: true });

  // Clearing summary must emit an explicit empty string so JSON-RPC serialization retains the `summary` key.
  const clearedSummaryPatch = buildBotUpdatePatch({ ...base, summary: '   ', role: '   ' }, bot, {
    language: 'zh-CN',
    ownerAccess: true,
  });
  const wirePayload = JSON.parse(JSON.stringify(clearedSummaryPatch)) as Record<string, unknown>;
  assert.equal(Object.hasOwn(wirePayload, 'summary'), true);
  assert.equal(wirePayload.summary, '');
  assert.equal(clearedSummaryPatch.role, defaultMobileBotFallbackRole('zh-CN'));

  // Owner elevating to trusted sets confirmedHighRisk and omits unchanged avatar.
  const elevated = buildBotUpdatePatch(
    { ...base, permissionPolicy: 'trusted', groupId: '', avatarChoice: resolveBotAvatar(bot) },
    bot,
    { language: 'en', ownerAccess: true },
  );
  assert.equal(elevated.permissionPolicy, 'trusted');
  assert.equal(elevated.confirmedHighRisk, true);
  assert.equal(elevated.groupId, null);
  assert.equal(elevated.avatar, undefined);

  // Non-owner can monotonically tighten to ask without altering groupId.
  const tightened = buildBotUpdatePatch({ ...base, permissionPolicy: 'ask' }, bot, {
    language: 'en',
    ownerAccess: false,
  });
  assert.equal(tightened.permissionPolicy, 'ask');
  assert.equal(tightened.confirmedHighRisk, undefined);
  assert.equal('groupId' in tightened, false);

  // Avatar change is emitted in patch.
  const withNewAvatar = buildBotUpdatePatch({ ...base, avatarChoice: presetAvatar('fox') }, bot, {
    language: 'en',
    ownerAccess: true,
  });
  assert.deepEqual(withNewAvatar.avatar, presetAvatar('fox'));
});

test('permission policy helpers allow reverting to baseline before save and do not falsely block already-trusted BOTs', () => {
  // Already-trusted BOT on a legacy host (canElevate=false) must NOT treat `trusted` as blocked elevation.
  assert.equal(isBotPermissionElevation('trusted', 'trusted'), false);
  assert.equal(
    isBotPermissionOptionBlocked({
      candidate: 'trusted',
      baselinePolicy: 'trusted',
      ownerAccess: true,
      canElevate: false,
    }),
    false,
  );

  // Escalating from workspace_auto to trusted IS blocked when canElevate=false.
  assert.equal(isBotPermissionElevation('trusted', 'workspace_auto'), true);
  assert.equal(
    isBotPermissionOptionBlocked({
      candidate: 'trusted',
      baselinePolicy: 'workspace_auto',
      ownerAccess: true,
      canElevate: false,
    }),
    true,
  );

  // Non-owner can toggle between `ask` and their current `workspace_auto` baseline before saving,
  // while higher tiers remain blocked.
  assert.equal(
    isBotPermissionOptionBlocked({
      candidate: 'workspace_auto',
      baselinePolicy: 'workspace_auto',
      ownerAccess: false,
      canElevate: false,
    }),
    false,
  );
  assert.equal(
    isBotPermissionOptionBlocked({
      candidate: 'trusted',
      baselinePolicy: 'workspace_auto',
      ownerAccess: false,
      canElevate: false,
    }),
    true,
  );
});
