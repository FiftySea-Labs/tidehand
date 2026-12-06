/**
 * Built-in BOT & BOT Group lifecycle control-plane tools (`domain: 'flow_bot'`, deferred exposure).
 *
 * Implements BOT lifecycle tools (`create_bot`, `get_bot`, `update_bot`, `archive_bot`, `manage_bot_group`).
 *
 * Design invariants:
 * - Single source of truth: delegates all mutations to `bots.save`, `botGroups.*`,
 *   `skills.bind`, and `tools.unbindServer` so storage, default sandbox workspace
 *   provisioning, and version increments stay identical to the UI.
 * - Defense-in-depth: enforces owner-only interactive 1:1 provenance (`assertOwnerSettingsWrite`),
 *   secret-field rejection (`assertNoSecretFields`), safe defaults (`workspace_auto`,
 *   `allowShell: false`), mandatory Tier 2/3 F10 confirmation for BOT creation/mutation/archiving,
 *   and persistent `control_actions` Undo with optimistic version conflict checks.
 */

import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import {
  AVATAR_TONE_IDS,
  FLOW_SYMBOL_IDS,
  normalizeEntityAvatarConfig,
  PIXEL_SHAPE_IDS,
  resolveBotAvatar,
  TIDEKIN_SHAPE_IDS,
  type AvatarToneId,
  type EntityAvatarConfig,
} from '@tidehand/avatar-kit';
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { evaluateToolApprovalPolicy } from '../tools/approval-middleware';
import {
  HostError,
  type ControlActionKind,
  type ControlActionRecord,
  type Data,
  type Execution,
  type ExecutorPermissionPolicy,
  type Item,
  type ModelSelection,
  type ObjectRef,
  type Run,
  type Store,
} from '../../shared/host';
import { getBotGrantMode, isBotReadable, type PrincipalAclPolicy } from '../remote/acl';
import { nextPoint, type Timing } from '../schedules/calendar';
import { MAX_AVATAR_BYTES, sniffAvatarImage, type AvatarUploadResult, type createAvatars } from './avatars';
import { BOT_GROUPS_TABLE, type BotGroup, type createBotGroups } from './bot-groups';
import type { Bot, Bots } from './bots';
import { terminal } from './common';
import type { createMcp, McpServerRecord } from './mcp';
import { isShellAllowed } from './shell-tool';
import {
  assertNoSecretFields,
  assertOwnerSettingsWrite,
  type RedactedModelSummary,
  type SettingsBridge,
} from './settings-tools';
import { within, type createSkills } from './skills';
import {
  defineBuiltinTool,
  MAX_LIFECYCLE_INPUT_CHARS,
  parseToolArguments,
  type BuiltinToolSpec,
} from './tool-registry';

const MAX_AGENTS_MD_BYTES = 64_000;
const MAX_ROLE_CHARS = 40_000;
const MAX_SOURCE_AVATAR_IMAGE_BYTES = 8 * 1024 * 1024;
const AVATAR_RESIZE_DIMENSION = 256;

const SHALLOW_SELF_PROFILE_FIELDS = new Set<string>([
  'name',
  'summary',
  'avatar',
  'avatarImagePath',
  'avatarColor',
  'starterPrompts',
]);

// Non-widening self-tuning fields that can direct-apply with one-click Undo under
// `workspace_auto` and `trusted` (matching the former `app_settings_update(section="bot")` tier).
const SELF_DIRECT_TUNING_FIELDS = new Set<string>([
  ...SHALLOW_SELF_PROFILE_FIELDS,
  'permissionPolicy',
  'allowShell',
  'autoCompactThreshold',
  'memoryReviewEnabled',
  'memoryReviewCadence',
]);

const memoryReviewCadenceSchema = z.enum(['daily', 'weekly', 'biweekly', 'monthly', 'off']);

const POLICY_RANK: Record<ExecutorPermissionPolicy, number> = {
  ask: 0,
  workspace_auto: 1,
  trusted: 2,
};

const avatarColorSchema = z.enum([
  'coral',
  'cobalt',
  'sage',
  'amber',
  'violet',
  'teal',
  'rose',
  'ink',
  'slate',
  'forest',
  'graphite',
]);
const avatarToneSchema = z.enum(AVATAR_TONE_IDS as unknown as [AvatarToneId, ...AvatarToneId[]]);
const tidekinShapeSchema = z.enum(TIDEKIN_SHAPE_IDS as unknown as [string, ...string[]]);
const pixelShapeSchema = z.enum(PIXEL_SHAPE_IDS as unknown as [string, ...string[]]);
const flowSymbolSchema = z.enum(FLOW_SYMBOL_IDS as unknown as [string, ...string[]]);

const botAvatarConfigSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('tidekin'),
    shape: tidekinShapeSchema,
    tone: avatarToneSchema,
    expression: z.enum(['calm', 'happy', 'curious']).optional(),
  }),
  z.strictObject({
    kind: z.literal('pixel'),
    shape: pixelShapeSchema,
    tone: avatarToneSchema,
  }),
  z.strictObject({
    kind: z.literal('symbol'),
    symbol: flowSymbolSchema,
    tone: avatarToneSchema,
  }),
  z.strictObject({
    kind: z.literal('emoji'),
    emoji: z.string().trim().min(1).max(16),
    tone: avatarToneSchema,
  }),
  z.strictObject({
    kind: z.literal('initials'),
    tone: avatarToneSchema,
  }),
  z.strictObject({
    kind: z.literal('image'),
    assetId: z.string().regex(/^[0-9a-f]{64}$/),
    mimeType: z.enum(['image/webp', 'image/png', 'image/jpeg']),
    tone: avatarToneSchema,
  }),
]);

const permissionPolicySchema = z.enum(['ask', 'workspace_auto', 'trusted']);

const browserProfileSchema = z.strictObject({
  mode: z.enum(['default', 'own', 'named', 'disabled']),
  profileId: z.string().trim().min(1).max(200).optional(),
});

const modelSelectionSchema = z.strictObject({
  kind: z.enum(['direct', 'modelRoute', 'providerRoute']),
  connectionId: z.string().trim().min(1).max(200).optional(),
  modelId: z.string().trim().min(1).max(200).optional(),
  routeId: z.string().trim().min(1).max(200).optional(),
  modelKey: z.string().trim().min(1).max(200).optional(),
  effort: z.string().trim().min(1).max(60).optional(),
  fast: z.boolean().optional(),
});

export const createBotSchema = z.strictObject({
  name: z.string().trim().min(1).max(120).describe('Display name of the new BOT.'),
  role: z
    .string()
    .trim()
    .min(1)
    .max(MAX_ROLE_CHARS)
    .describe('System instructions / persona defining what this BOT does and its rules.'),
  summary: z
    .string()
    .trim()
    .max(240)
    .optional()
    .describe('Concise one-line public responsibility summary shown in workspace rosters.'),
  avatarColor: avatarColorSchema
    .optional()
    .describe('Legacy avatar color tone (coral, cobalt, sage, amber, violet, teal, rose, ink).'),
  avatar: botAvatarConfigSchema
    .optional()
    .describe('Structured BOT avatar config (tidekin, pixel, symbol, emoji, initials, or image).'),
  groupId: z.string().trim().min(1).max(200).optional().describe('Optional existing BOT group ID from list_bots.'),
  selection: modelSelectionSchema
    .nullable()
    .optional()
    .describe('Optional model/route selection (validated against configured models; null inherits workspace default).'),
  permissionPolicy: permissionPolicySchema
    .optional()
    .describe('Permission tier (default "workspace_auto"; "trusted" is flagged high-risk in confirmation).'),
  allowShell: z
    .boolean()
    .optional()
    .describe('Whether to enable workspace shell commands (default false; true is flagged high-risk in confirmation).'),
  browserProfile: browserProfileSchema
    .optional()
    .describe('Built-in browser profile binding (default inherits workspace default profile).'),
  starterPrompts: z
    .array(z.string().trim().min(1).max(120))
    .max(4)
    .optional()
    .describe('Up to 4 quick starter prompts shown in empty chats.'),
  workspaceAgentsMd: z
    .string()
    .max(MAX_AGENTS_MD_BYTES)
    .optional()
    .describe('Optional AGENTS.md instruction file written into the new BOT sandbox workspace.'),
  skillIds: z
    .array(z.string().trim().min(1).max(200))
    .max(20)
    .optional()
    .describe('Optional list of existing enabled Skill IDs to bind immediately.'),
  optOutMcpServerIds: z
    .array(z.string().trim().min(1).max(200))
    .max(20)
    .optional()
    .describe('Optional MCP server IDs to opt out for this BOT.'),
});

export const getBotSchema = z.strictObject({
  botId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Target BOT ID from list_bots; omit to inspect the current BOT.'),
});

export const updateBotSchema = z.strictObject({
  botId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Target BOT ID from list_bots; omit to update the current BOT.'),
  name: z.string().trim().min(1).max(120).optional(),
  role: z.string().trim().min(1).max(MAX_ROLE_CHARS).optional().describe('Updated full system instructions / persona.'),
  summary: z
    .string()
    .trim()
    .max(240)
    .nullable()
    .optional()
    .describe('Updated one-line public summary, or null to clear.'),
  avatarColor: avatarColorSchema
    .optional()
    .describe('Legacy avatar color tone shorthand (coral, cobalt, sage, amber, violet, teal, rose, ink).'),
  avatar: botAvatarConfigSchema
    .optional()
    .describe(
      'Structured BOT avatar config (tidekin shape/tone/expression, pixel, symbol, emoji, initials, or existing image assetId). Mutually exclusive with avatarImagePath.',
    ),
  avatarImagePath: z
    .string()
    .trim()
    .min(1)
    .max(1024)
    .optional()
    .describe(
      'Relative path inside this BOT workspace to a PNG/JPEG/WebP image to set as custom avatar (auto center-cropped and compressed to <= 128 KB). Mutually exclusive with avatar.',
    ),
  groupId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .nullable()
    .optional()
    .describe('Assign to an existing group ID, or null to ungroup.'),
  selection: modelSelectionSchema
    .nullable()
    .optional()
    .describe('Updated model/route selection, or null to inherit workspace default.'),
  permissionPolicy: permissionPolicySchema.optional(),
  allowShell: z.boolean().optional(),
  autoCompactThreshold: z
    .number()
    .min(0.6)
    .max(0.9)
    .nullable()
    .optional()
    .describe('Context auto-compact threshold (0.60..0.90), or null to reset to default 0.80.'),
  memoryReviewEnabled: z.boolean().optional().describe('Enable or disable periodic memory review for this BOT.'),
  memoryReviewCadence: memoryReviewCadenceSchema
    .optional()
    .describe('Memory review cadence: daily, weekly, biweekly, monthly, or off.'),
  browserProfile: browserProfileSchema.nullable().optional(),
  starterPrompts: z.array(z.string().trim().min(1).max(120)).max(4).nullable().optional(),
  workspaceAgentsMd: z
    .string()
    .max(MAX_AGENTS_MD_BYTES)
    .nullable()
    .optional()
    .describe('Overwrite the BOT workspace AGENTS.md file (null removes AGENTS.md).'),
});

export const archiveBotSchema = z.strictObject({
  botId: z.string().trim().min(1).max(200).describe('Active BOT ID to archive (cannot be the current BOT).'),
  reason: z.string().trim().max(240).optional().describe('Brief reason shown on the confirmation card.'),
});

export const manageBotGroupSchema = z.strictObject({
  action: z.enum(['create', 'rename', 'assign', 'delete']).describe('Group operation to perform.'),
  name: z.string().trim().min(1).max(40).optional().describe('Group name (required for create and rename).'),
  groupId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .nullable()
    .optional()
    .describe('Target group ID (required for rename/delete; optional or null for assign to ungroup).'),
  botId: z.string().trim().min(1).max(200).optional().describe('BOT ID to assign or ungroup (for action="assign").'),
  groupChatId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Group chat ID to assign or ungroup (for action="assign").'),
});

export const CREATE_BOT_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'create_bot',
  domain: 'flow_bot',
  description:
    'Create a new persistent TideHand BOT with its persona/role, optional AGENTS.md workspace instructions, model selection, Skill bindings, and group assignment (owner 1:1 with user confirmation + Undo).',
  guidance:
    'Use create_bot directly when the user asks to create or migrate a BOT instead of telling them to create it manually. Call list_bots first to avoid duplicates and inspect existing groupIds; call create_skill + bind_skill (or pass existing skillIds) when the reference includes custom skills.',
  searchAlias: 'create_bot new bot create agent assistant profile AGENTS.md 新建 bot 创建助手 迁移 建一个bot',
  schema: createBotSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
  maxInputChars: MAX_LIFECYCLE_INPUT_CHARS,
});

export const GET_BOT_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'get_bot',
  domain: 'flow_bot',
  description:
    'Inspect detailed configuration of a BOT (name, structured avatar, role/profile, summary, starter prompts, model, permissions, workspace AGENTS.md presence, bound Skills, opted-out MCP servers, and schedule count; read-only).',
  guidance:
    'Call get_bot (omit botId for self) before update_bot or archive_bot so you see the exact current avatar, persona, model, and bindings.',
  searchAlias: 'get_bot read_bot inspect_bot bot profile config avatar 查看bot 助手配置 详情 头像',
  schema: getBotSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const UPDATE_BOT_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'update_bot',
  domain: 'flow_bot',
  description:
    'Update an existing BOT (omit botId to update self): name, structured avatar (tidekin/pixel/symbol/emoji/initials or workspace avatarImagePath), summary, starter prompts, role/persona, model selection, group, browser profile, permissions, autoCompactThreshold, memoryReviewEnabled, memoryReviewCadence, or workspace AGENTS.md (with one-click Undo).',
  guidance:
    'Call get_bot first to inspect current values and only pass fields that should change. Self avatar/name/summary/starterPrompts/compaction/memory-review edits and one-way permission tightening apply immediately with one-click Undo under workspace_auto/trusted; role edits, cross-bot edits, and permission widening require user confirmation.',
  searchAlias:
    'update_bot edit_bot modify bot profile avatar icon name summary role model autoCompactThreshold memoryReviewEnabled memoryReviewCadence AGENTS.md 修改bot 更新助手 换头像 改名字 简介 人设 提示词 自动压缩 记忆回顾',
  schema: updateBotSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
  maxInputChars: MAX_LIFECYCLE_INPUT_CHARS,
});

export const ARCHIVE_BOT_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'archive_bot',
  domain: 'flow_bot',
  description:
    'Archive (soft-delete) another active BOT and pause its attached schedules with mandatory confirmation and one-click Undo (owner 1:1 only; cannot archive self or a busy BOT).',
  guidance: 'Call list_bots or get_bot first to verify the exact botId before archiving.',
  searchAlias: 'archive_bot delete_bot remove_bot 归档bot 删除助手 移除bot',
  schema: archiveBotSchema,
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L3_destructive',
  exposure: 'deferred',
});

export const MANAGE_BOT_GROUP_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'manage_bot_group',
  domain: 'flow_bot',
  description:
    'Create, rename, or delete a sidebar BOT group, or assign/ungroup a BOT or group chat (deleting a group never deletes its members).',
  guidance: 'Call list_bots first to see existing groups and IDs before creating a duplicate group.',
  searchAlias: 'manage_bot_group create_group assign_group rename_group delete_group 分组 管理分组 归类',
  schema: manageBotGroupSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L1_policy',
  exposure: 'deferred',
});

export const BOT_LIFECYCLE_TOOL_SPECS: readonly BuiltinToolSpec[] = [
  CREATE_BOT_SPEC,
  GET_BOT_SPEC,
  UPDATE_BOT_SPEC,
  ARCHIVE_BOT_SPEC,
  MANAGE_BOT_GROUP_SPEC,
];

export const BOT_LIFECYCLE_TOOL_NAMES = new Set(BOT_LIFECYCLE_TOOL_SPECS.map((spec) => spec.name));

type SkillRecord = Item & {
  version: number;
  name: string;
  enabled: boolean;
  status: string;
};

type SkillBindingRecord = Item & {
  skillId: string;
  executor: ObjectRef;
  required: boolean;
};

type ScheduleRuleLike = Item & {
  version: number;
  mode?: string;
  targetId?: string;
  enabled?: boolean;
  deleted?: boolean;
  point?: unknown;
  nextAt?: number;
};

function validateOptionalSelection(
  raw: z.infer<typeof modelSelectionSchema> | null | undefined,
  models: RedactedModelSummary | undefined,
): ModelSelection | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const common = {
    ...(raw.effort ? { effort: raw.effort } : {}),
    ...(raw.fast !== undefined ? { fast: raw.fast } : {}),
  };
  if (raw.kind === 'direct') {
    if (!raw.connectionId || !raw.modelId) {
      throw new HostError('INVALID_FIELD', {
        field: 'selection',
        reason: 'direct selection requires connectionId and modelId.',
      });
    }
    if (models) {
      const conn = models.connections.find((c) => c.id === raw.connectionId);
      if (!conn) throw new HostError('MODEL_CONNECTION_NOT_FOUND', { connectionId: raw.connectionId });
      if (!conn.enabled) throw new HostError('MODEL_CONNECTION_DISABLED', { connectionId: raw.connectionId });
    }
    return { kind: 'direct', connectionId: raw.connectionId, modelId: raw.modelId, ...common };
  }
  if (raw.kind === 'modelRoute') {
    if (!raw.routeId) {
      throw new HostError('INVALID_FIELD', { field: 'selection', reason: 'modelRoute selection requires routeId.' });
    }
    if (models && !models.routes.some((r) => r.id === raw.routeId)) {
      throw new HostError('MODEL_ROUTE_NOT_FOUND', { routeId: raw.routeId });
    }
    return { kind: 'modelRoute', routeId: raw.routeId, ...common };
  }
  if (!raw.routeId || !raw.modelKey) {
    throw new HostError('INVALID_FIELD', {
      field: 'selection',
      reason: 'providerRoute selection requires routeId and modelKey.',
    });
  }
  if (models && !models.routes.some((r) => r.id === raw.routeId)) {
    throw new HostError('MODEL_ROUTE_NOT_FOUND', { routeId: raw.routeId });
  }
  return { kind: 'providerRoute', routeId: raw.routeId, modelKey: raw.modelKey, ...common };
}

function readWorkspaceAgentsMd(workspacePath?: string): { exists: boolean; content?: string } {
  if (!workspacePath) return { exists: false };
  try {
    const realWs = realpathSync(workspacePath);
    const target = resolve(realWs, 'AGENTS.md');
    if (!within(realWs, target) || !existsSync(target)) return { exists: false };
    const realTarget = realpathSync(target);
    if (!within(realWs, realTarget)) return { exists: false };
    return { exists: true, content: readFileSync(realTarget, 'utf8') };
  } catch {
    return { exists: false };
  }
}

function writeWorkspaceAgentsMd(workspacePath: string, content: string | null): void {
  const realWs = realpathSync(workspacePath);
  const target = resolve(realWs, 'AGENTS.md');
  if (!within(realWs, target)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
  if (content === null) {
    if (existsSync(target)) {
      const realTarget = realpathSync(target);
      if (!within(realWs, realTarget)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
      rmSync(realTarget, { force: true });
    }
    return;
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_AGENTS_MD_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_AGENTS_MD_BYTES });
  }
  writeFileSync(target, content, 'utf8');
}

function isBotBusy(store: Store, botId: string): boolean {
  return store
    .list<Run>('runs')
    .some(
      (row) => row.request.executor.kind === 'bot' && row.request.executor.id === botId && !terminal.has(row.status),
    );
}

function compressAvatarBytesIfNeeded(raw: Buffer): Buffer {
  if (raw.byteLength <= MAX_AVATAR_BYTES) return raw;
  if (!process.versions.electron) return raw;
  try {
    // Non-literal specifier keeps headless Node server builds free of any static `require("electron")` edge.
    const anchor =
      typeof __filename === 'string' && __filename
        ? __filename
        : pathToFileURL(process.argv[1] || `${process.cwd()}/index.js`).href;
    const runtimeRequire = createRequire(anchor);
    const electron = runtimeRequire(['elec', 'tron'].join('')) as {
      nativeImage?: {
        createFromBuffer(buf: Buffer): {
          isEmpty(): boolean;
          getSize(): { width: number; height: number };
          crop(rect: { x: number; y: number; width: number; height: number }): {
            resize(opts: { width: number; height: number; quality?: 'good' | 'better' | 'best' }): {
              toJPEG(quality: number): Buffer;
              toPNG(): Buffer;
            };
          };
        };
      };
    };
    const img = electron?.nativeImage?.createFromBuffer(raw);
    if (img && !img.isEmpty()) {
      const { width, height } = img.getSize();
      const side = Math.max(1, Math.min(width, height));
      const x = Math.floor((width - side) / 2);
      const y = Math.floor((height - side) / 2);
      const square = img.crop({ x, y, width: side, height: side }).resize({
        width: AVATAR_RESIZE_DIMENSION,
        height: AVATAR_RESIZE_DIMENSION,
        quality: 'best',
      });
      for (const quality of [86, 74, 60]) {
        const jpeg = square.toJPEG(quality);
        if (jpeg.byteLength > 0 && jpeg.byteLength <= MAX_AVATAR_BYTES) {
          return jpeg;
        }
      }
      const png = square.toPNG();
      if (png.byteLength > 0 && png.byteLength <= MAX_AVATAR_BYTES) {
        return png;
      }
    }
  } catch {
    // Headless runtime without Electron nativeImage; fall through to size guard.
  }
  throw new HostError('AVATAR_TOO_LARGE', {
    maxBytes: MAX_AVATAR_BYTES,
    actualBytes: raw.byteLength,
    reason: 'Avatar image exceeds 128 KB and could not be resized in this runtime.',
  });
}

function importAvatarImageFromWorkspace(
  workspacePath: string | undefined,
  imagePath: string,
  tone: AvatarToneId,
  avatars: ReturnType<typeof createAvatars> | undefined,
): EntityAvatarConfig {
  if (!avatars) {
    throw new HostError('TOOL_NOT_AVAILABLE', { field: 'avatarImagePath', reason: 'Avatar storage is unavailable.' });
  }
  if (!workspacePath) {
    throw new HostError('WORKSPACE_NOT_BOUND', { field: 'avatarImagePath' });
  }
  let rootReal: string;
  try {
    rootReal = realpathSync(workspacePath);
  } catch {
    throw new HostError('WORKSPACE_NOT_BOUND', { field: 'avatarImagePath' });
  }
  const candidate = isAbsolute(imagePath) ? resolve(imagePath) : resolve(rootReal, imagePath);
  if (!within(rootReal, candidate)) {
    throw new HostError('PATH_OUTSIDE_WORKSPACE', { field: 'avatarImagePath', path: imagePath });
  }
  const baseName = candidate.split(/[/\\]/).pop()?.toLowerCase() ?? '';
  if (baseName.startsWith('.env') || baseName.endsWith('.pem') || baseName.endsWith('.key')) {
    throw new HostError('INVALID_FIELD', { field: 'avatarImagePath', reason: 'Blocked sensitive filename.' });
  }
  if (!existsSync(candidate)) {
    throw new HostError('FILE_NOT_FOUND', { field: 'avatarImagePath', path: imagePath });
  }
  const stat = lstatSync(candidate);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1) {
    throw new HostError('INVALID_FIELD', {
      field: 'avatarImagePath',
      reason: 'Avatar image must be a regular file inside the workspace (no symlinks or hard links).',
    });
  }
  if (stat.size <= 0 || stat.size > MAX_SOURCE_AVATAR_IMAGE_BYTES) {
    throw new HostError('AVATAR_TOO_LARGE', {
      field: 'avatarImagePath',
      maxBytes: MAX_SOURCE_AVATAR_IMAGE_BYTES,
      actualBytes: stat.size,
    });
  }
  let realTarget: string;
  try {
    realTarget = realpathSync(candidate);
  } catch {
    throw new HostError('FILE_NOT_FOUND', { field: 'avatarImagePath', path: imagePath });
  }
  if (!within(rootReal, realTarget)) {
    throw new HostError('PATH_OUTSIDE_WORKSPACE', { field: 'avatarImagePath', path: imagePath });
  }
  const raw = readFileSync(realTarget);
  if (raw.byteLength <= 0 || raw.byteLength > MAX_SOURCE_AVATAR_IMAGE_BYTES) {
    throw new HostError('AVATAR_TOO_LARGE', {
      field: 'avatarImagePath',
      maxBytes: MAX_SOURCE_AVATAR_IMAGE_BYTES,
      actualBytes: raw.byteLength,
    });
  }
  if (!sniffAvatarImage(raw)) {
    throw new HostError('INVALID_AVATAR_FORMAT', {
      field: 'avatarImagePath',
      reason: 'Only static PNG, JPEG, and WebP images are supported for BOT avatars.',
    });
  }
  const finalBytes = compressAvatarBytesIfNeeded(raw);
  const uploaded = avatars.handlers['avatars.upload']({
    dataBase64: finalBytes.toString('base64'),
  }) as AvatarUploadResult;
  return (
    normalizeEntityAvatarConfig(
      {
        kind: 'image',
        assetId: uploaded.assetId,
        mimeType: uploaded.mimeType,
        tone,
      },
      'bot',
    ) ?? {
      kind: 'image',
      assetId: uploaded.assetId,
      mimeType: uploaded.mimeType,
      tone,
    }
  );
}

export interface ExecuteBotLifecycleDeps {
  store: Store;
  execution: Execution;
  name: string;
  input: Data;
  intent: () => void;
  principalPolicy?: PrincipalAclPolicy;
  nonOwnerRun: boolean;
  directApplyAllowed: boolean;
  trustedAutoApprove?: boolean;
  approve: (
    toolName: string,
    previewPayload: Data,
    options?: {
      destinationOverride?: string;
      sensitiveReason?: string;
      destructive?: boolean;
      riskLevel?: 'low' | 'medium' | 'high';
      approvalType?: string;
    },
  ) => Promise<void>;
  bots: () => Bots;
  avatars?: ReturnType<typeof createAvatars>;
  botGroups?: ReturnType<typeof createBotGroups>;
  skills?: ReturnType<typeof createSkills>;
  mcp?: ReturnType<typeof createMcp>;
  unbindMcpServer?: (input: { executor: ObjectRef; serverId: string }) => Data;
  bridge?: SettingsBridge;
  onScheduleChanged?: (scheduleId: string) => void;
  recordControlAction?: (entry: {
    runId: string;
    botId: string;
    sessionId?: string;
    kind: ControlActionKind;
    targetId: string;
    targetName: string;
    summary: string;
    settingsPath?: string;
    targetRoute?: string;
    beforeSnapshot?: Data;
    afterSnapshot?: Data;
    afterVersion: number;
  }) => ControlActionRecord;
}

export async function executeBotLifecycleTool(deps: ExecuteBotLifecycleDeps): Promise<Data> {
  const {
    store,
    execution,
    name,
    input,
    intent,
    principalPolicy,
    nonOwnerRun,
    directApplyAllowed,
    trustedAutoApprove,
    approve,
    bots,
    avatars,
    botGroups,
    skills,
    mcp,
    unbindMcpServer,
    bridge,
    onScheduleChanged,
    recordControlAction,
  } = deps;
  const run = execution.run;
  const callerBotId = run.request.executor.id;
  const sessionId = typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : undefined;

  if (run.request.executor.kind !== 'bot') {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }

  // -------------------------------------------------------------------------
  // get_bot (L0 read-only)
  // -------------------------------------------------------------------------
  if (name === GET_BOT_SPEC.name) {
    const parsed = parseToolArguments(name, getBotSchema, input, GET_BOT_SPEC.inputSchema);
    const targetId = parsed.botId ?? callerBotId;
    const bot = bots().active(targetId);

    if (nonOwnerRun && principalPolicy) {
      if (!isBotReadable(getBotGrantMode(principalPolicy, bot.id))) {
        throw new HostError('BOT_NOT_FOUND', { botId: targetId });
      }
      const group = bot.groupId ? store.get<BotGroup>(BOT_GROUPS_TABLE, bot.groupId) : undefined;
      intent();
      return {
        bot: {
          id: bot.id,
          name: bot.name,
          ...(bot.summary ? { summary: bot.summary } : {}),
          ...(group ? { groupId: group.id, groupName: group.name } : {}),
        },
        redacted: true,
      };
    }

    const group = bot.groupId ? store.get<BotGroup>(BOT_GROUPS_TABLE, bot.groupId) : undefined;
    const agentsDoc = readWorkspaceAgentsMd(bot.workspacePath);
    const boundSkills = store
      .list<SkillBindingRecord>('capability_refs')
      .filter((ref) => ref.executor.kind === 'bot' && ref.executor.id === bot.id)
      .map((ref) => {
        const row = store.get<SkillRecord>('skills', ref.skillId);
        return row && row.status !== 'removed'
          ? { id: row.id, name: row.name, enabled: row.enabled, status: row.status, required: ref.required }
          : null;
      })
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
    const optedOutMcpServerIds = store
      .list<Item & { executor?: ObjectRef; serverId?: string }>('mcp_server_optouts')
      .filter((row) => row.executor?.kind === 'bot' && row.executor?.id === bot.id && typeof row.serverId === 'string')
      .map((row) => row.serverId!);
    const scheduleCount = store
      .list<ScheduleRuleLike>('schedules')
      .filter((row) => !row.deleted && row.mode === 'bot' && row.targetId === bot.id).length;
    const reviewSettings = store.get<Item & { enabled?: boolean; cadence?: string }>('memory_review_settings', bot.id);

    intent();
    return {
      bot: {
        id: bot.id,
        version: bot.version,
        name: bot.name,
        role: bot.role,
        summary: bot.summary ?? null,
        avatarColor: bot.avatarColor ?? null,
        avatar: resolveBotAvatar(bot),
        groupId: group?.id ?? null,
        groupName: group?.name ?? null,
        workspacePath: bot.workspacePath ?? null,
        permissionPolicy: bot.permissionPolicy ?? 'workspace_auto',
        allowShell: isShellAllowed('bot', bot),
        autoCompactThreshold: bot.autoCompactThreshold ?? null,
        memoryReviewEnabled: reviewSettings?.enabled ?? false,
        memoryReviewCadence: reviewSettings?.cadence ?? 'daily',
        browserProfile: bot.browserProfile ?? { mode: 'default' },
        selection: bot.selection ?? null,
        starterPrompts: bot.starterPrompts ?? [],
        hasAgentsMd: agentsDoc.exists,
        ...(agentsDoc.content
          ? {
              agentsMdExcerpt: agentsDoc.content.slice(0, 1200),
              agentsMdBytes: Buffer.byteLength(agentsDoc.content, 'utf8'),
            }
          : {}),
        boundSkills,
        optedOutMcpServerIds,
        scheduleCount,
      },
    };
  }

  // All mutating BOT/Group tools require owner 1:1 interactive provenance and no secret keys.
  assertNoSecretFields(input);
  assertOwnerSettingsWrite(
    store,
    run,
    nonOwnerRun,
    name === UPDATE_BOT_SPEC.name ? 'bot_self_tighten' : 'bot_lifecycle',
  );

  // -------------------------------------------------------------------------
  // create_bot (Tier 2 F10 confirmation + Undo)
  // -------------------------------------------------------------------------
  if (name === CREATE_BOT_SPEC.name) {
    const parsed = parseToolArguments(name, createBotSchema, input, CREATE_BOT_SPEC.inputSchema);
    const validatedSelection = validateOptionalSelection(parsed.selection, bridge?.listModelsRedacted?.());

    if (parsed.groupId) {
      const group = store.get<BotGroup>(BOT_GROUPS_TABLE, parsed.groupId);
      if (!group) throw new HostError('BOT_GROUP_NOT_FOUND', { groupId: parsed.groupId });
    }

    const uniqueSkillIds = [...new Set(parsed.skillIds ?? [])];
    for (const skillId of uniqueSkillIds) {
      const row = store.get<SkillRecord>('skills', skillId);
      if (!row || row.status === 'removed') throw new HostError('SKILL_NOT_FOUND', { skillId });
      if (!row.enabled) throw new HostError('SKILL_DISABLED', { skillId });
    }

    const uniqueOptOutIds = [...new Set(parsed.optOutMcpServerIds ?? [])];
    for (const serverId of uniqueOptOutIds) {
      const server = store.get<McpServerRecord>('mcp_servers', serverId);
      if (!server || server.status === 'removed') throw new HostError('MCP_SERVER_NOT_FOUND', { serverId });
    }

    const permissionPolicy: ExecutorPermissionPolicy = parsed.permissionPolicy ?? 'workspace_auto';
    const allowShell = parsed.allowShell === true;
    const highRisk = permissionPolicy === 'trusted' || allowShell;

    // Even under `trusted` owner mode, creating a high-privilege BOT (`trusted` policy
    // or `allowShell: true`) requires explicit owner confirmation so a BOT cannot
    // silently mint a shell-enabled or trusted proxy to bypass its own capability limits.
    if (!trustedAutoApprove || highRisk) {
      await approve(
        name,
        {
          name: parsed.name,
          ...(parsed.summary ? { summary: parsed.summary } : {}),
          rolePreview: parsed.role.slice(0, 400),
          permissionPolicy,
          allowShell,
          ...(parsed.groupId ? { groupId: parsed.groupId } : {}),
          ...(validatedSelection ? { selection: validatedSelection } : {}),
          ...(parsed.workspaceAgentsMd !== undefined
            ? { writesAgentsMd: true, agentsMdChars: parsed.workspaceAgentsMd.length }
            : {}),
          ...(uniqueSkillIds.length > 0 ? { skillCount: uniqueSkillIds.length } : {}),
          ...(highRisk ? { warning: 'High-privilege configuration requested (trusted policy or shell access).' } : {}),
        },
        {
          destinationOverride: `Create BOT · ${parsed.name}`,
          sensitiveReason: highRisk ? 'BOT_CREATE_HIGH_PRIVILEGE' : 'BOT_CREATE_CONFIRMATION',
          destructive: highRisk,
          riskLevel: highRisk ? 'high' : 'medium',
          approvalType: 'bot_lifecycle',
        },
      );
    }

    intent();
    const savePayload: Data = {
      name: parsed.name,
      role: parsed.role,
      permissionPolicy,
      allowShell,
      ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
      ...(parsed.avatar !== undefined ? { avatar: normalizeEntityAvatarConfig(parsed.avatar, 'bot') } : {}),
      ...(parsed.avatarColor !== undefined ? { avatarColor: parsed.avatarColor } : {}),
      ...(parsed.groupId !== undefined ? { groupId: parsed.groupId } : {}),
      ...(validatedSelection !== undefined ? { selection: validatedSelection ?? undefined } : {}),
      ...(parsed.browserProfile !== undefined ? { browserProfile: parsed.browserProfile } : {}),
      ...(parsed.starterPrompts !== undefined ? { starterPrompts: parsed.starterPrompts } : {}),
    };
    const created = bots().handlers['bots.save'](savePayload) as Bot;

    let wroteAgentsMd = false;
    const boundSkillIds: string[] = [];
    const optedOutMcpIds: string[] = [];
    try {
      if (
        parsed.workspaceAgentsMd !== undefined &&
        parsed.workspaceAgentsMd.trim().length > 0 &&
        created.workspacePath
      ) {
        writeWorkspaceAgentsMd(created.workspacePath, parsed.workspaceAgentsMd);
        wroteAgentsMd = true;
      }

      if (skills && uniqueSkillIds.length > 0) {
        for (const skillId of uniqueSkillIds) {
          skills.handlers['skills.bind']({
            skillId,
            executor: { kind: 'bot', id: created.id },
            required: false,
          });
          boundSkillIds.push(skillId);
        }
      }

      if (unbindMcpServer && mcp && uniqueOptOutIds.length > 0) {
        for (const serverId of uniqueOptOutIds) {
          unbindMcpServer({ executor: { kind: 'bot', id: created.id }, serverId });
          optedOutMcpIds.push(serverId);
        }
      }
    } catch (err) {
      // Compensate partial creation by archiving the newly created BOT so no orphan active state remains.
      try {
        const orphan = store.get<Bot>('bots', created.id);
        if (orphan && !orphan.archived) {
          store.put<Bot>('bots', { ...orphan, archived: true, version: orphan.version + 1, updatedAt: Date.now() });
        }
      } catch {
        // Ignore secondary cleanup error and surface original failure.
      }
      throw err;
    }

    const controlAction = recordControlAction?.({
      runId: run.id,
      botId: callerBotId,
      sessionId,
      kind: 'bot_create',
      targetId: created.id,
      targetName: created.name,
      summary: `Created BOT "${created.name}"`,
      targetRoute: `bots/${created.id}`,
      beforeSnapshot: {
        createdByBotId: callerBotId,
        wroteAgentsMd,
        boundSkillIds,
      },
      afterVersion: created.version,
    });

    return {
      created: true,
      botId: created.id,
      version: created.version,
      name: created.name,
      workspacePath: created.workspacePath ?? null,
      permissionPolicy: created.permissionPolicy ?? 'workspace_auto',
      allowShell: isShellAllowed('bot', created),
      wroteAgentsMd,
      boundSkillIds,
      optedOutMcpIds,
      route: `bots/${created.id}`,
      ...(controlAction ? { controlActionId: controlAction.id } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // update_bot (Tier 2 F10 confirmation + Undo)
  // -------------------------------------------------------------------------
  if (name === UPDATE_BOT_SPEC.name) {
    const parsed = parseToolArguments(name, updateBotSchema, input, UPDATE_BOT_SPEC.inputSchema);
    const targetId = parsed.botId ?? callerBotId;
    const existing = bots().active(targetId);

    const changedFields: string[] = [];
    for (const key of [
      'name',
      'role',
      'summary',
      'avatarColor',
      'avatar',
      'avatarImagePath',
      'groupId',
      'selection',
      'permissionPolicy',
      'allowShell',
      'autoCompactThreshold',
      'memoryReviewEnabled',
      'memoryReviewCadence',
      'browserProfile',
      'starterPrompts',
      'workspaceAgentsMd',
    ] as const) {
      if (Object.hasOwn(parsed, key) && parsed[key] !== undefined) {
        changedFields.push(key);
      }
    }
    if (changedFields.length === 0) {
      throw new HostError('INVALID_FIELD', {
        field: 'arguments',
        reason: 'Provide at least one BOT field to update.',
      });
    }
    if (parsed.avatar !== undefined && parsed.avatarImagePath !== undefined) {
      throw new HostError('INVALID_FIELD', {
        field: 'avatarImagePath',
        reason: 'Pass either structured avatar or avatarImagePath, not both.',
      });
    }

    const normalizedAvatar =
      parsed.avatar !== undefined ? normalizeEntityAvatarConfig(parsed.avatar, 'bot') : undefined;
    const resolvedFallbackTone: AvatarToneId = resolveBotAvatar(existing).tone;

    const validatedSelection = validateOptionalSelection(parsed.selection, bridge?.listModelsRedacted?.());
    if (typeof parsed.groupId === 'string') {
      const group = store.get<BotGroup>(BOT_GROUPS_TABLE, parsed.groupId);
      if (!group) throw new HostError('BOT_GROUP_NOT_FOUND', { groupId: parsed.groupId });
    }
    if (parsed.workspaceAgentsMd !== undefined && !existing.workspacePath) {
      throw new HostError('WORKSPACE_NOT_BOUND', { botId: existing.id });
    }

    const currentPolicy: ExecutorPermissionPolicy = existing.permissionPolicy ?? 'workspace_auto';
    const nextPolicy: ExecutorPermissionPolicy = parsed.permissionPolicy ?? currentPolicy;
    const currentAllowShell = isShellAllowed('bot', existing);
    const nextAllowShell = parsed.allowShell !== undefined ? parsed.allowShell : currentAllowShell;
    const permissionWidened =
      POLICY_RANK[nextPolicy] > POLICY_RANK[currentPolicy] || (nextAllowShell === true && !currentAllowShell);

    // One-way anti-self-escalation ratchet:
    // a BOT may never widen its own permissionPolicy or enable allowShell for itself.
    if (existing.id === callerBotId && permissionWidened) {
      const widenedPolicy = POLICY_RANK[nextPolicy] > POLICY_RANK[currentPolicy];
      const section = widenedPolicy ? 'permissions' : 'shell';
      throw new HostError('SETTINGS_PERMISSION_WIDEN_FORBIDDEN', {
        botId: existing.id,
        currentPolicy,
        requestedPolicy: nextPolicy,
        currentAllowShell,
        requestedAllowShell: nextAllowShell,
        currentState: widenedPolicy ? { permissionPolicy: currentPolicy } : { allowShell: currentAllowShell },
        requiredState: widenedPolicy ? { permissionPolicy: nextPolicy } : { allowShell: nextAllowShell },
        reason: widenedPolicy
          ? 'A BOT cannot widen its own permission policy. Ask the user to change permissions in the BOT inspector.'
          : 'A BOT cannot enable shell execution for itself. Ask the user to enable Shell Execution in the BOT inspector.',
        next: `Call open_settings_link({ scope: "executor_inspector", section: "${section}" }) so the user can update this BOT setting.`,
        suggestedLink: {
          scope: 'executor_inspector',
          section,
          reason: widenedPolicy
            ? `Switch permission policy to ${nextPolicy} in BOT Inspector.`
            : 'Enable Shell Execution in BOT Inspector.',
        },
      });
    }

    // Memory-tainted BOTs may only perform one-way self permission tightening until reviewed.
    const isSelfPermissionTightenOnly =
      existing.id === callerBotId &&
      !permissionWidened &&
      changedFields.every((field) => field === 'permissionPolicy' || field === 'allowShell');
    if (!isSelfPermissionTightenOnly) {
      assertOwnerSettingsWrite(store, run, nonOwnerRun, 'bot_lifecycle');
    }

    // D1 Tiered self-profile & one-way tuning policy:
    // - Updating own shallow profile fields, tightening own permissions, or tuning compaction/memory review
    //   applies directly with one-click Undo under `workspace_auto` and `trusted` (`ask` still confirms).
    // - Updating `role`, `selection`, another BOT, workspace AGENTS.md, or widening permissions requires confirmation.
    const isShallowSelfProfileUpdate =
      existing.id === callerBotId && changedFields.every((field) => SHALLOW_SELF_PROFILE_FIELDS.has(field));
    const isSelfDirectTuningUpdate =
      existing.id === callerBotId && changedFields.every((field) => SELF_DIRECT_TUNING_FIELDS.has(field));
    const isTrustedSelfModelSwitch =
      existing.id === callerBotId &&
      trustedAutoApprove === true &&
      changedFields.every((field) => field === 'selection' || SELF_DIRECT_TUNING_FIELDS.has(field));
    const canAutoApply =
      !permissionWidened && ((isSelfDirectTuningUpdate && directApplyAllowed) || isTrustedSelfModelSwitch);

    if (!canAutoApply) {
      await approve(
        name,
        {
          botId: existing.id,
          botName: existing.name,
          fields: changedFields,
          ...(parsed.name !== undefined ? { nextName: parsed.name } : {}),
          ...(parsed.summary !== undefined ? { nextSummary: parsed.summary } : {}),
          ...(normalizedAvatar ? { nextAvatar: normalizedAvatar } : {}),
          ...(parsed.avatarImagePath ? { avatarImagePath: parsed.avatarImagePath } : {}),
          ...(parsed.role !== undefined ? { rolePreview: parsed.role.slice(0, 360) } : {}),
          ...(Object.hasOwn(parsed, 'selection') ? { selection: validatedSelection ?? null } : {}),
          ...(Object.hasOwn(parsed, 'groupId') ? { groupId: parsed.groupId ?? null } : {}),
          ...(Object.hasOwn(parsed, 'browserProfile') ? { browserProfile: parsed.browserProfile ?? null } : {}),
          ...(Object.hasOwn(parsed, 'starterPrompts') ? { starterPrompts: parsed.starterPrompts ?? [] } : {}),
          ...(parsed.permissionPolicy !== undefined ? { permissionPolicy: nextPolicy } : {}),
          ...(parsed.allowShell !== undefined ? { allowShell: nextAllowShell } : {}),
          ...(Object.hasOwn(parsed, 'autoCompactThreshold')
            ? { autoCompactThreshold: parsed.autoCompactThreshold }
            : {}),
          ...(parsed.memoryReviewEnabled !== undefined ? { memoryReviewEnabled: parsed.memoryReviewEnabled } : {}),
          ...(parsed.memoryReviewCadence !== undefined ? { memoryReviewCadence: parsed.memoryReviewCadence } : {}),
          ...(parsed.workspaceAgentsMd !== undefined ? { updatesAgentsMd: parsed.workspaceAgentsMd !== null } : {}),
          ...(permissionWidened ? { warning: 'Permission widening requested.' } : {}),
        },
        {
          destinationOverride: `Update BOT · ${existing.name}`,
          sensitiveReason: permissionWidened ? 'BOT_PERMISSION_WIDEN_CONFIRMATION' : 'BOT_UPDATE_CONFIRMATION',
          destructive: permissionWidened,
          riskLevel: permissionWidened ? 'high' : isSelfDirectTuningUpdate ? 'low' : 'medium',
          approvalType: 'bot_lifecycle',
        },
      );
    }

    const latest = bots().active(targetId);
    if (latest.version !== existing.version) {
      throw new HostError('TOOL_TARGET_CHANGED', { botId: latest.id });
    }

    const finalAvatar: EntityAvatarConfig | undefined = parsed.avatarImagePath
      ? importAvatarImageFromWorkspace(latest.workspacePath, parsed.avatarImagePath, resolvedFallbackTone, avatars)
      : normalizedAvatar;

    const hasReviewPatch = Object.hasOwn(parsed, 'memoryReviewEnabled') || Object.hasOwn(parsed, 'memoryReviewCadence');
    const existingReviewSettings = hasReviewPatch
      ? store.get<
          Item & {
            botId?: string;
            enabled?: boolean;
            version?: number;
            hour?: number;
            minute?: number;
            timezone?: string;
            sessionIds?: string[];
            autoAllChatSessions?: boolean;
            eventDriven?: boolean;
            cadence?: string;
            useBacklogGate?: boolean;
          }
        >('memory_review_settings', latest.id)
      : undefined;
    const nextAutoCompactThreshold =
      parsed.autoCompactThreshold === null
        ? null
        : typeof parsed.autoCompactThreshold === 'number'
          ? Math.round(parsed.autoCompactThreshold * 100) / 100
          : undefined;

    const priorAgents =
      parsed.workspaceAgentsMd !== undefined ? readWorkspaceAgentsMd(latest.workspacePath) : undefined;
    const nextReviewVersion = hasReviewPatch ? (existingReviewSettings?.version ?? 0) + 1 : undefined;
    const beforeSnapshot: Data = {
      name: latest.name,
      role: latest.role,
      summary: latest.summary ?? null,
      avatarColor: latest.avatarColor ?? null,
      avatar: latest.avatar ?? null,
      groupId: latest.groupId ?? null,
      permissionPolicy: latest.permissionPolicy ?? 'workspace_auto',
      allowShell: isShellAllowed('bot', latest),
      autoCompactThreshold: latest.autoCompactThreshold ?? null,
      browserProfile: latest.browserProfile ?? null,
      selection: latest.selection ?? null,
      starterPrompts: latest.starterPrompts ?? null,
      ...(hasReviewPatch
        ? {
            memoryReviewExisted: Boolean(existingReviewSettings),
            memoryReviewAfterVersion: nextReviewVersion,
            memoryReviewEnabled: existingReviewSettings?.enabled ?? false,
            memoryReviewCadence: existingReviewSettings?.cadence ?? 'daily',
          }
        : {}),
      ...(priorAgents !== undefined
        ? {
            agentsMdChanged: true,
            previousAgentsMd: priorAgents.exists ? (priorAgents.content ?? '') : null,
          }
        : {}),
    };

    intent();
    const savePayload: Data = {
      id: latest.id,
      expectedVersion: latest.version,
      name: parsed.name ?? latest.name,
      role: parsed.role ?? latest.role,
      ...(Object.hasOwn(parsed, 'summary') ? { summary: parsed.summary ?? '' } : {}),
      ...(finalAvatar !== undefined ? { avatar: finalAvatar, avatarColor: finalAvatar.tone } : {}),
      ...(finalAvatar === undefined && Object.hasOwn(parsed, 'avatarColor') ? { avatarColor: parsed.avatarColor } : {}),
      ...(Object.hasOwn(parsed, 'groupId') ? { groupId: parsed.groupId ?? '' } : {}),
      ...(Object.hasOwn(parsed, 'selection') ? { selection: validatedSelection ?? undefined } : {}),
      ...(Object.hasOwn(parsed, 'permissionPolicy') ? { permissionPolicy: nextPolicy } : {}),
      ...(Object.hasOwn(parsed, 'allowShell') ? { allowShell: nextAllowShell } : {}),
      ...(Object.hasOwn(parsed, 'autoCompactThreshold') ? { autoCompactThreshold: nextAutoCompactThreshold } : {}),
      ...(Object.hasOwn(parsed, 'browserProfile') ? { browserProfile: parsed.browserProfile } : {}),
      ...(Object.hasOwn(parsed, 'starterPrompts') ? { starterPrompts: parsed.starterPrompts ?? [] } : {}),
    };
    const saved = bots().handlers['bots.save'](savePayload) as Bot;

    if (hasReviewPatch) {
      store.put('memory_review_settings', {
        id: latest.id,
        botId: latest.id,
        version: (existingReviewSettings?.version ?? 0) + 1,
        enabled: parsed.memoryReviewEnabled ?? existingReviewSettings?.enabled ?? false,
        hour: existingReviewSettings?.hour ?? 2,
        minute: existingReviewSettings?.minute ?? 0,
        timezone: existingReviewSettings?.timezone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'),
        sessionIds: existingReviewSettings?.sessionIds ?? [],
        autoAllChatSessions: existingReviewSettings?.autoAllChatSessions ?? true,
        eventDriven: existingReviewSettings?.eventDriven ?? true,
        cadence: parsed.memoryReviewCadence ?? existingReviewSettings?.cadence ?? 'daily',
        useBacklogGate: existingReviewSettings?.useBacklogGate ?? true,
      });
    }

    if (parsed.workspaceAgentsMd !== undefined && saved.workspacePath) {
      try {
        writeWorkspaceAgentsMd(saved.workspacePath, parsed.workspaceAgentsMd);
      } catch (err) {
        // Compensate by reverting BOT record and memory review settings if AGENTS.md write fails.
        try {
          bots().handlers['bots.save']({
            id: saved.id,
            expectedVersion: saved.version,
            name: latest.name,
            role: latest.role,
            summary: latest.summary ?? '',
            avatar: latest.avatar ?? null,
            avatarColor: latest.avatarColor ?? null,
            groupId: latest.groupId ?? '',
            selection: latest.selection ?? undefined,
            permissionPolicy: latest.permissionPolicy,
            allowShell: isShellAllowed('bot', latest),
            autoCompactThreshold: latest.autoCompactThreshold ?? null,
            browserProfile: latest.browserProfile,
            starterPrompts: latest.starterPrompts ?? [],
          });
          if (hasReviewPatch) {
            if (existingReviewSettings) {
              store.put('memory_review_settings', {
                ...existingReviewSettings,
                version: (nextReviewVersion ?? existingReviewSettings.version ?? 0) + 1,
              });
            } else {
              store.remove('memory_review_settings', latest.id);
            }
          }
        } catch {
          // Ignore compensation error and propagate original error.
        }
        throw err;
      }
    }

    const controlAction = recordControlAction?.({
      runId: run.id,
      botId: callerBotId,
      sessionId,
      kind: 'bot_update',
      targetId: saved.id,
      targetName: saved.name,
      summary: `Updated BOT "${saved.name}" (${changedFields.join(', ')})`,
      targetRoute: `bots/${saved.id}`,
      beforeSnapshot,
      afterSnapshot: {
        name: saved.name,
        summary: saved.summary ?? null,
        avatar: saved.avatar ?? resolveBotAvatar(saved),
      },
      afterVersion: saved.version,
    });

    return {
      updated: true,
      botId: saved.id,
      version: saved.version,
      name: saved.name,
      avatar: saved.avatar ?? resolveBotAvatar(saved),
      updatedFields: changedFields,
      updatedSelf: saved.id === callerBotId,
      directApplied: canAutoApply,
      effective: isShallowSelfProfileUpdate ? 'immediate' : 'next_turn',
      ...(Object.hasOwn(parsed, 'selection') ? { deferredUntilTurnEnd: true } : {}),
      ...(Object.hasOwn(parsed, 'autoCompactThreshold')
        ? { autoCompactThreshold: saved.autoCompactThreshold ?? 0.8 }
        : {}),
      ...(hasReviewPatch
        ? {
            memoryReviewEnabled: parsed.memoryReviewEnabled ?? existingReviewSettings?.enabled ?? false,
            memoryReviewCadence: parsed.memoryReviewCadence ?? existingReviewSettings?.cadence ?? 'daily',
          }
        : {}),
      route: `bots/${saved.id}`,
      ...(controlAction ? { controlActionId: controlAction.id } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // archive_bot (Tier 3 destructive confirmation + Undo)
  // -------------------------------------------------------------------------
  if (name === ARCHIVE_BOT_SPEC.name) {
    const parsed = parseToolArguments(name, archiveBotSchema, input, ARCHIVE_BOT_SPEC.inputSchema);
    if (parsed.botId === callerBotId) {
      throw new HostError('BOT_SELF_ARCHIVE_FORBIDDEN', {
        reason: 'A BOT cannot archive itself. Ask the user to archive it or use another BOT.',
      });
    }
    const existing = bots().active(parsed.botId);
    if (isBotBusy(store, existing.id)) {
      throw new HostError('BOT_BUSY', { botId: existing.id });
    }

    const archiveDecision = evaluateToolApprovalPolicy({
      approvalTier: ARCHIVE_BOT_SPEC.approvalTier,
      ctx: {
        trustedAutoApprove: trustedAutoApprove === true,
        directApplyAllowed: false,
        nonOwnerRun: false,
        isGroupChannel: false,
      },
      destructive: true,
      safetyFloorCategory: 'archive_bot',
    });
    if (archiveDecision.requiresApproval) {
      await approve(
        name,
        {
          botId: existing.id,
          name: existing.name,
          ...(existing.summary ? { summary: existing.summary } : {}),
          ...(parsed.reason ? { reason: parsed.reason } : {}),
          destructive: true,
        },
        {
          destinationOverride: `Archive BOT · ${existing.name}`,
          sensitiveReason: 'BOT_ARCHIVE_CONFIRMATION',
          destructive: true,
          riskLevel: 'high',
          approvalType: 'bot_lifecycle',
        },
      );
    }

    const latest = bots().active(parsed.botId);
    if (latest.version !== existing.version) {
      throw new HostError('TOOL_TARGET_CHANGED', { botId: latest.id });
    }
    if (isBotBusy(store, latest.id)) {
      throw new HostError('BOT_BUSY', { botId: latest.id });
    }

    intent();
    const disabledScheduleIds: string[] = [];
    const archived = store.transaction(() => {
      const nextBot: Bot = {
        ...latest,
        archived: true,
        version: latest.version + 1,
        updatedAt: Date.now(),
      };
      store.put<Bot>('bots', nextBot);
      for (const rule of store.list<ScheduleRuleLike>('schedules')) {
        if (rule.mode === 'bot' && rule.targetId === nextBot.id && rule.enabled === true && !rule.deleted) {
          store.put<ScheduleRuleLike>('schedules', {
            ...rule,
            enabled: false,
            version: rule.version + 1,
            point: undefined,
            nextAt: undefined,
          });
          disabledScheduleIds.push(rule.id);
        }
      }
      return nextBot;
    });

    for (const sid of disabledScheduleIds) {
      onScheduleChanged?.(sid);
    }

    const controlAction = recordControlAction?.({
      runId: run.id,
      botId: callerBotId,
      sessionId,
      kind: 'bot_archive',
      targetId: archived.id,
      targetName: archived.name,
      summary: `Archived BOT "${archived.name}"`,
      beforeSnapshot: { disabledScheduleIds },
      afterVersion: archived.version,
    });

    return {
      archived: true,
      botId: archived.id,
      name: archived.name,
      version: archived.version,
      disabledScheduleCount: disabledScheduleIds.length,
      ...(controlAction ? { controlActionId: controlAction.id } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // manage_bot_group (P1: create / rename / assign / delete)
  // -------------------------------------------------------------------------
  if (!botGroups) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }
  const parsed = parseToolArguments(name, manageBotGroupSchema, input, MANAGE_BOT_GROUP_SPEC.inputSchema);

  if (parsed.action === 'create') {
    if (!parsed.name) throw new HostError('INVALID_FIELD', { field: 'name', reason: 'Required for create.' });
    if (!directApplyAllowed) {
      await approve(
        name,
        { action: 'create', name: parsed.name },
        {
          destinationOverride: `BOT Group · ${parsed.name}`,
          riskLevel: 'low',
          approvalType: 'bot_lifecycle',
        },
      );
    }
    intent();
    const created = botGroups.handlers['botGroups.create']({ name: parsed.name }) as BotGroup;
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId: callerBotId,
      sessionId,
      kind: 'bot_group_manage',
      targetId: created.id,
      targetName: created.name,
      summary: `Created BOT group "${created.name}"`,
      beforeSnapshot: { operation: 'create' },
      afterVersion: created.version,
    });
    return {
      ok: true,
      action: 'create',
      group: created,
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
    };
  }

  if (parsed.action === 'rename') {
    if (!parsed.groupId) throw new HostError('INVALID_FIELD', { field: 'groupId', reason: 'Required for rename.' });
    if (!parsed.name) throw new HostError('INVALID_FIELD', { field: 'name', reason: 'Required for rename.' });
    const existing = store.get<BotGroup>(BOT_GROUPS_TABLE, parsed.groupId);
    if (!existing) throw new HostError('BOT_GROUP_NOT_FOUND', { groupId: parsed.groupId });
    if (!directApplyAllowed) {
      await approve(
        name,
        { action: 'rename', groupId: existing.id, from: existing.name, to: parsed.name },
        {
          destinationOverride: `BOT Group · ${existing.name}`,
          riskLevel: 'low',
          approvalType: 'bot_lifecycle',
        },
      );
    }
    intent();
    const updated = botGroups.handlers['botGroups.rename']({
      groupId: existing.id,
      name: parsed.name,
      expectedVersion: existing.version,
    }) as BotGroup;
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId: callerBotId,
      sessionId,
      kind: 'bot_group_manage',
      targetId: updated.id,
      targetName: updated.name,
      summary: `Renamed BOT group "${existing.name}" to "${updated.name}"`,
      beforeSnapshot: { operation: 'rename', previousName: existing.name },
      afterVersion: updated.version,
    });
    return {
      ok: true,
      action: 'rename',
      group: updated,
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
    };
  }

  if (parsed.action === 'assign') {
    const refKind = parsed.groupChatId ? 'group' : 'bot';
    const entityId = parsed.groupChatId ?? parsed.botId;
    if (!entityId) {
      throw new HostError('INVALID_FIELD', { field: 'botId', reason: 'Provide botId or groupChatId for assign.' });
    }
    const targetGroupId = parsed.groupId ?? null;
    if (targetGroupId && !store.get<BotGroup>(BOT_GROUPS_TABLE, targetGroupId)) {
      throw new HostError('BOT_GROUP_NOT_FOUND', { groupId: targetGroupId });
    }
    const memberRow = store.get<Item & { name?: string; version?: number; groupId?: string }>(
      refKind === 'bot' ? 'bots' : 'group_chats',
      entityId,
    );
    if (!memberRow) throw new HostError(refKind === 'bot' ? 'BOT_NOT_FOUND' : 'GROUP_NOT_FOUND');
    const previousGroupId = memberRow.groupId ?? null;

    if (!directApplyAllowed) {
      await approve(
        name,
        { action: 'assign', kind: refKind, entityId, groupId: targetGroupId },
        {
          destinationOverride: `Assign to Group`,
          riskLevel: 'low',
          approvalType: 'bot_lifecycle',
        },
      );
    }
    intent();
    botGroups.handlers['botGroups.assign']({
      ref: { kind: refKind, id: entityId },
      groupId: targetGroupId,
    });
    const refreshed = store.get<Item & { name?: string; version?: number }>(
      refKind === 'bot' ? 'bots' : 'group_chats',
      entityId,
    );
    const targetGroupName = targetGroupId
      ? (store.get<BotGroup>(BOT_GROUPS_TABLE, targetGroupId)?.name ?? targetGroupId)
      : 'Ungrouped';
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId: callerBotId,
      sessionId,
      kind: 'bot_group_manage',
      targetId: entityId,
      targetName: refreshed?.name ?? entityId,
      summary: targetGroupId
        ? `Moved "${refreshed?.name ?? entityId}" to group "${targetGroupName}"`
        : `Ungrouped "${refreshed?.name ?? entityId}"`,
      beforeSnapshot: { operation: 'assign', kind: refKind, entityId, previousGroupId },
      afterVersion: refreshed?.version ?? 1,
    });
    return {
      ok: true,
      action: 'assign',
      ref: { kind: refKind, id: entityId },
      groupId: targetGroupId,
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
    };
  }

  // action === 'delete'
  if (!parsed.groupId) throw new HostError('INVALID_FIELD', { field: 'groupId', reason: 'Required for delete.' });
  const existing = store.get<BotGroup>(BOT_GROUPS_TABLE, parsed.groupId);
  if (!existing) throw new HostError('BOT_GROUP_NOT_FOUND', { groupId: parsed.groupId });
  if (!trustedAutoApprove) {
    await approve(
      name,
      { action: 'delete', groupId: existing.id, name: existing.name, note: 'Members are ungrouped, never deleted.' },
      {
        destinationOverride: `Delete BOT Group · ${existing.name}`,
        riskLevel: 'medium',
        approvalType: 'bot_lifecycle',
      },
    );
  }
  const latest = store.get<BotGroup>(BOT_GROUPS_TABLE, parsed.groupId);
  if (!latest || latest.version !== existing.version) {
    throw new HostError('TOOL_TARGET_CHANGED', { groupId: parsed.groupId });
  }
  const memberBotIds = store
    .list<Bot>('bots')
    .filter((b) => b.groupId === latest.id)
    .map((b) => b.id);
  const memberGroupChatIds = store
    .list<Item & { groupId?: string }>('group_chats')
    .filter((c) => c.groupId === latest.id)
    .map((c) => c.id);

  intent();
  botGroups.handlers['botGroups.delete']({ groupId: latest.id, expectedVersion: latest.version });
  const controlAction = recordControlAction?.({
    runId: run.id,
    botId: callerBotId,
    sessionId,
    kind: 'bot_group_manage',
    targetId: latest.id,
    targetName: latest.name,
    summary: `Deleted BOT group "${latest.name}"`,
    beforeSnapshot: {
      operation: 'delete',
      group: latest,
      memberBotIds,
      memberGroupChatIds,
    },
    afterVersion: latest.version,
  });
  return {
    ok: true,
    action: 'delete',
    deleted: true,
    groupId: latest.id,
    ungroupedCount: memberBotIds.length + memberGroupChatIds.length,
    ...(controlAction ? { controlActionId: controlAction.id } : {}),
  };
}

/**
 * Restores a BOT or BOT group control action during `controlActions.undo`.
 */
export function restoreBotLifecycleControlAction(deps: {
  store: Store;
  bots: Bots;
  botGroups?: ReturnType<typeof createBotGroups>;
  kind: 'bot_create' | 'bot_update' | 'bot_archive' | 'bot_group_manage';
  targetId: string;
  beforeSnapshot?: Data;
  afterVersion: number;
  onScheduleChanged?: (scheduleId: string) => void;
}): void {
  const { store, bots, botGroups, kind, targetId, beforeSnapshot, afterVersion, onScheduleChanged } = deps;

  if (kind === 'bot_create') {
    const current = store.get<Bot>('bots', targetId);
    if (!current || current.archived || current.version !== afterVersion) {
      throw new HostError('CONTROL_ACTION_STALE', {
        reason: 'This BOT was modified after creation and cannot be undone here.',
      });
    }
    if (isBotBusy(store, current.id)) {
      throw new HostError('CONTROL_ACTION_STALE', {
        reason: 'This BOT currently has an active run and cannot be undone here.',
      });
    }
    store.put<Bot>('bots', {
      ...current,
      archived: true,
      version: current.version + 1,
      updatedAt: Date.now(),
    });
    return;
  }

  if (kind === 'bot_update') {
    const current = store.get<Bot>('bots', targetId);
    if (!current || current.archived || current.version !== afterVersion || !beforeSnapshot) {
      throw new HostError('CONTROL_ACTION_STALE', {
        reason: 'This BOT was modified again and cannot be undone here.',
      });
    }
    const savePayload: Data = {
      id: current.id,
      expectedVersion: current.version,
      name: typeof beforeSnapshot.name === 'string' ? beforeSnapshot.name : current.name,
      role: typeof beforeSnapshot.role === 'string' ? beforeSnapshot.role : current.role,
      summary: typeof beforeSnapshot.summary === 'string' ? beforeSnapshot.summary : '',
      avatar: beforeSnapshot.avatar ?? null,
      avatarColor: typeof beforeSnapshot.avatarColor === 'string' ? beforeSnapshot.avatarColor : null,
      groupId: typeof beforeSnapshot.groupId === 'string' ? beforeSnapshot.groupId : '',
      permissionPolicy: beforeSnapshot.permissionPolicy ?? 'workspace_auto',
      allowShell: isShellAllowed('bot', {
        allowShell: typeof beforeSnapshot.allowShell === 'boolean' ? beforeSnapshot.allowShell : undefined,
      }),
      ...(Object.hasOwn(beforeSnapshot, 'autoCompactThreshold')
        ? {
            autoCompactThreshold:
              typeof beforeSnapshot.autoCompactThreshold === 'number' ? beforeSnapshot.autoCompactThreshold : null,
          }
        : {}),
      browserProfile: beforeSnapshot.browserProfile ?? null,
      selection: beforeSnapshot.selection ?? undefined,
      starterPrompts: Array.isArray(beforeSnapshot.starterPrompts) ? beforeSnapshot.starterPrompts : [],
    };
    const hasReviewUndo =
      Object.hasOwn(beforeSnapshot, 'memoryReviewEnabled') || Object.hasOwn(beforeSnapshot, 'memoryReviewCadence');
    const currentReview = hasReviewUndo
      ? store.get<Item & { version?: number; enabled?: boolean; cadence?: string }>(
          'memory_review_settings',
          current.id,
        )
      : undefined;
    if (
      hasReviewUndo &&
      typeof beforeSnapshot.memoryReviewAfterVersion === 'number' &&
      (currentReview?.version ?? 0) !== beforeSnapshot.memoryReviewAfterVersion
    ) {
      throw new HostError('CONTROL_ACTION_STALE', {
        reason: 'Memory review settings were modified after this BOT update and cannot be undone here.',
      });
    }
    bots.handlers['bots.save'](savePayload);
    if (hasReviewUndo && currentReview) {
      store.put('memory_review_settings', {
        ...currentReview,
        version: (currentReview.version ?? 0) + 1,
        ...(typeof beforeSnapshot.memoryReviewEnabled === 'boolean'
          ? { enabled: beforeSnapshot.memoryReviewEnabled }
          : {}),
        ...(typeof beforeSnapshot.memoryReviewCadence === 'string'
          ? { cadence: beforeSnapshot.memoryReviewCadence }
          : {}),
      });
    }
    if (beforeSnapshot.agentsMdChanged === true && current.workspacePath) {
      const prevContent = typeof beforeSnapshot.previousAgentsMd === 'string' ? beforeSnapshot.previousAgentsMd : null;
      writeWorkspaceAgentsMd(current.workspacePath, prevContent);
    }
    return;
  }

  if (kind === 'bot_archive') {
    const current = store.get<Bot>('bots', targetId);
    if (!current?.archived || current.version !== afterVersion) {
      throw new HostError('CONTROL_ACTION_STALE', {
        reason: 'This BOT was modified after archiving and cannot be restored here.',
      });
    }
    store.put<Bot>('bots', {
      ...current,
      archived: false,
      version: current.version + 1,
      updatedAt: Date.now(),
    });
    const disabledIds = Array.isArray(beforeSnapshot?.disabledScheduleIds)
      ? (beforeSnapshot.disabledScheduleIds as unknown[]).filter((v): v is string => typeof v === 'string')
      : [];
    for (const sid of disabledIds) {
      const rule = store.get<ScheduleRuleLike & Partial<Timing>>('schedules', sid);
      if (!rule || rule.deleted || rule.enabled) continue;
      const point =
        typeof rule.kind === 'string' && typeof rule.timezone === 'string'
          ? nextPoint(rule as ScheduleRuleLike & Timing, Date.now())
          : undefined;
      store.put<ScheduleRuleLike>('schedules', {
        ...rule,
        enabled: true,
        version: rule.version + 1,
        point,
        nextAt: point?.at,
      });
      onScheduleChanged?.(rule.id);
    }
    return;
  }

  // kind === 'bot_group_manage'
  if (!botGroups || !beforeSnapshot) {
    throw new HostError('CONTROL_ACTION_UNSUPPORTED');
  }
  const op = beforeSnapshot.operation;
  if (op === 'create') {
    const group = store.get<BotGroup>(BOT_GROUPS_TABLE, targetId);
    if (!group || group.version !== afterVersion) {
      throw new HostError('CONTROL_ACTION_STALE');
    }
    botGroups.handlers['botGroups.delete']({ groupId: group.id, expectedVersion: group.version });
    return;
  }
  if (op === 'rename') {
    const group = store.get<BotGroup>(BOT_GROUPS_TABLE, targetId);
    if (!group || group.version !== afterVersion || typeof beforeSnapshot.previousName !== 'string') {
      throw new HostError('CONTROL_ACTION_STALE');
    }
    botGroups.handlers['botGroups.rename']({
      groupId: group.id,
      name: beforeSnapshot.previousName,
      expectedVersion: group.version,
    });
    return;
  }
  if (op === 'assign') {
    const refKind = beforeSnapshot.kind === 'group' ? 'group' : 'bot';
    const entityId = typeof beforeSnapshot.entityId === 'string' ? beforeSnapshot.entityId : targetId;
    const prevGroupId = typeof beforeSnapshot.previousGroupId === 'string' ? beforeSnapshot.previousGroupId : null;
    const tableName = refKind === 'bot' ? 'bots' : 'group_chats';
    const currentEntity = store.get<Item & { version?: number }>(tableName, entityId);
    if (!currentEntity || (typeof afterVersion === 'number' && currentEntity.version !== afterVersion)) {
      throw new HostError('CONTROL_ACTION_STALE', {
        reason: 'This item was modified after group assignment and cannot be undone here.',
      });
    }
    if (prevGroupId && !store.get<BotGroup>(BOT_GROUPS_TABLE, prevGroupId)) {
      throw new HostError('CONTROL_ACTION_STALE');
    }
    botGroups.handlers['botGroups.assign']({
      ref: { kind: refKind, id: entityId },
      groupId: prevGroupId,
    });
    return;
  }
  if (op === 'delete') {
    const savedGroup = beforeSnapshot.group as BotGroup | undefined;
    if (!savedGroup || store.get<BotGroup>(BOT_GROUPS_TABLE, savedGroup.id)) {
      throw new HostError('CONTROL_ACTION_STALE');
    }
    store.put<BotGroup>(BOT_GROUPS_TABLE, { ...savedGroup, updatedAt: Date.now() });
    const memberBotIds = Array.isArray(beforeSnapshot.memberBotIds) ? (beforeSnapshot.memberBotIds as string[]) : [];
    const memberChatIds = Array.isArray(beforeSnapshot.memberGroupChatIds)
      ? (beforeSnapshot.memberGroupChatIds as string[])
      : [];
    for (const id of memberBotIds) {
      const bot = store.get<Bot>('bots', id);
      if (bot && !bot.groupId) {
        botGroups.handlers['botGroups.assign']({ ref: { kind: 'bot', id }, groupId: savedGroup.id });
      }
    }
    for (const id of memberChatIds) {
      const chat = store.get<Item & { groupId?: string }>('group_chats', id);
      if (chat && !chat.groupId) {
        botGroups.handlers['botGroups.assign']({ ref: { kind: 'group', id }, groupId: savedGroup.id });
      }
    }
    return;
  }
  throw new HostError('CONTROL_ACTION_UNSUPPORTED');
}
