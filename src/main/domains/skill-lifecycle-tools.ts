/**
 * Built-in local Skill lifecycle & cross-executor binding tools (`domain: 'settings'`, deferred exposure).
 *
 * Implements Skill lifecycle tools (`create_skill`, `update_skill`, `read_skill`, `bind_skill`).
 *
 * Security invariants:
 * - Managed directory isolation: writes are strictly confined to `<dataRoot>/skills/<safe-slug>/`.
 *   External/user-managed Skill directories are read-only via AI (`SKILL_EXTERNAL_READONLY`).
 * - Pure-text companion allowlist: companion reference files allow only non-executable text formats
 *   (`.md`, `.txt`, `.json`, `.yaml`, `.yml`, `.toml`, `.csv`, `.xml`, `.sql`, `.graphql`, `.html`, `.css`)
 *   with strict path-traversal and symlink-escape rejection (`SKILL_FILE_FORBIDDEN`).
 * - Owner 1:1 interactive provenance (`assertOwnerSettingsWrite`) + secret-key rejection (`assertNoSecretFields`).
 * - Tier 2 F10 confirmation for creating/updating Skills and expanding bindings (`bound: true`);
 *   Tier 1 Direct-Apply + Undo for tightening (`bound: false`).
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import {
  HostError,
  type ControlActionKind,
  type ControlActionRecord,
  type Data,
  type Execution,
  type Item,
  type ObjectRef,
  type Store,
} from '../../shared/host';
import { assertNoSecretFields, assertOwnerSettingsWrite } from './settings-tools';
import { checkExecutor, readBoundedFile, within, type createSkills } from './skills';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { isSensitiveWorkspacePath } from './turn-changes';

const MAX_SKILL_MD_BYTES = 24_000;
const MAX_COMPANION_FILE_BYTES = 32_768;
const MAX_COMPANION_FILES = 8;

const SAFE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ALLOWED_COMPANION_EXTENSIONS = new Set([
  '.md',
  '.txt',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.csv',
  '.xml',
  '.sql',
  '.graphql',
  '.html',
  '.css',
]);

const executorTargetSchema = z.strictObject({
  kind: z.enum(['bot', 'flow']),
  id: z.string().trim().min(1).max(200),
  required: z.boolean().optional(),
});

const companionFileSchema = z.strictObject({
  path: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('Relative path within the skill folder (e.g. "references/rules.md").'),
  content: z.string().max(MAX_COMPANION_FILE_BYTES).describe('UTF-8 text content of the companion reference file.'),
});

export const createSkillSchema = z.strictObject({
  slug: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .describe('Lowercase ASCII slug (a-z, 0-9, hyphens) for the managed skill folder under <dataRoot>/skills/<slug>.'),
  name: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe('Optional friendly display name (defaults to SKILL.md heading or slug).'),
  content: z
    .string()
    .min(1)
    .max(MAX_SKILL_MD_BYTES)
    .refine((v) => v.trim().length > 0, 'Content cannot be empty.')
    .describe('Complete SKILL.md Markdown instructions (<= 24 KB UTF-8).'),
  files: z
    .array(companionFileSchema)
    .max(MAX_COMPANION_FILES)
    .optional()
    .describe('Optional non-executable text reference files stored alongside SKILL.md.'),
  bindTo: z
    .array(executorTargetSchema)
    .max(10)
    .optional()
    .describe('Optional BOTs or Flows to bind this new skill to immediately.'),
});

export const updateSkillSchema = z.strictObject({
  skillId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('Existing managed Skill ID from app_settings_discover(section="skills") or read_skill.'),
  content: z
    .string()
    .min(1)
    .max(MAX_SKILL_MD_BYTES)
    .refine((v) => v.trim().length > 0, 'Content cannot be empty.')
    .describe('Updated complete SKILL.md Markdown content (<= 24 KB UTF-8).'),
  name: z.string().trim().min(1).max(120).optional().describe('Optional updated display name.'),
});

export const readSkillSchema = z.strictObject({
  skillId: z.string().trim().min(1).max(200).describe('Existing Skill ID to inspect.'),
});

export const bindSkillSchema = z.strictObject({
  skillId: z.string().trim().min(1).max(200).describe('Existing Skill ID.'),
  target: z
    .strictObject({
      kind: z.enum(['bot', 'flow']),
      id: z.string().trim().min(1).max(200),
    })
    .describe('Target BOT or Flow to bind or unbind.'),
  bound: z.boolean().describe('true to bind the skill to the target; false to unbind.'),
  required: z.boolean().optional().describe('Optional required flag when binding (default false).'),
});

export const CREATE_SKILL_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'create_skill',
  domain: 'settings',
  description:
    'Create and register a reusable local Skill (SKILL.md + optional text reference files) in TideHand managed skill storage, optionally binding it to one or more BOTs or Flows immediately (owner 1:1 with confirmation + Undo).',
  guidance:
    'Use create_skill when migrating a skill or codifying a reusable SOP for a BOT or Flow. Never write executable scripts; keep SKILL.md under 24 KB UTF-8.',
  searchAlias: 'create_skill install_skill save_skill new skill SKILL.md 创建技能 安装技能 迁移技能 学会本事',
  schema: createSkillSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const UPDATE_SKILL_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'update_skill',
  domain: 'settings',
  description:
    'Update the SKILL.md content of an existing TideHand-managed local Skill with confirmation and one-click Undo (external directories are read-only).',
  guidance: 'Call read_skill first before revising a managed Skill.',
  searchAlias: 'update_skill edit_skill revise_skill 修改技能 更新技能',
  schema: updateSkillSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const READ_SKILL_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'read_skill',
  domain: 'settings',
  description: 'Read metadata, current bindings, and full SKILL.md text of an existing local Skill (read-only).',
  searchAlias: 'read_skill get_skill inspect_skill 查看技能 读取技能',
  schema: readSkillSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const BIND_SKILL_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'bind_skill',
  domain: 'settings',
  description:
    'Bind or unbind an existing local Skill on any active BOT or Flow (expanding requires confirmation; unbinding applies directly with Undo in Standard/Trusted mode).',
  guidance: 'Use bind_skill to attach an existing Skill to a newly created BOT or a Flow.',
  searchAlias: 'bind_skill unbind_skill attach_skill 绑定技能 解绑技能 给bot装技能 给flow装技能',
  schema: bindSkillSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const SKILL_LIFECYCLE_TOOL_SPECS: readonly BuiltinToolSpec[] = [
  CREATE_SKILL_SPEC,
  UPDATE_SKILL_SPEC,
  READ_SKILL_SPEC,
  BIND_SKILL_SPEC,
];

export const SKILL_LIFECYCLE_TOOL_NAMES = new Set(SKILL_LIFECYCLE_TOOL_SPECS.map((spec) => spec.name));

type StoredSkill = Item & {
  version: number;
  name: string;
  path: string;
  root: string;
  enabled: boolean;
  status: string;
  contentDigest?: string;
  sourceUrl?: string;
  updatedAt?: number;
};

type StoredBinding = Item & {
  skillId: string;
  executor: ObjectRef;
  required: boolean;
};

function managedSkillsRoot(dataRoot?: string): string {
  if (!dataRoot) throw new HostError('STORAGE_UNAVAILABLE', { reason: 'Managed skills directory is unavailable.' });
  const root = join(dataRoot, 'skills');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return realpathSync(root);
}

function isManagedSkillPath(skillPath: string, dataRoot?: string): boolean {
  if (!dataRoot) return false;
  try {
    const base = join(dataRoot, 'skills');
    if (!existsSync(base)) return false;
    const realBase = realpathSync(base);
    const realSkill = realpathSync(skillPath);
    return within(realBase, realSkill);
  } catch {
    return false;
  }
}

function validateCompanionRelativePath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').trim();
  if (!normalized || isAbsolute(normalized) || normalized.startsWith('/') || normalized.includes('\0')) {
    throw new HostError('SKILL_FILE_FORBIDDEN', {
      path: rawPath,
      reason: 'Path must be a safe relative path inside the skill directory.',
    });
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) {
      throw new HostError('SKILL_FILE_FORBIDDEN', {
        path: rawPath,
        reason: 'Hidden segments and path traversal are forbidden.',
      });
    }
  }
  if (normalized.toLowerCase() === 'skill.md') {
    throw new HostError('SKILL_FILE_FORBIDDEN', {
      path: rawPath,
      reason: 'Pass SKILL.md via the top-level content field.',
    });
  }
  if (isSensitiveWorkspacePath(normalized)) {
    throw new HostError('SKILL_FILE_FORBIDDEN', { path: rawPath, reason: 'Sensitive file names are forbidden.' });
  }
  const ext = extname(normalized).toLowerCase();
  if (!ALLOWED_COMPANION_EXTENSIONS.has(ext)) {
    throw new HostError('SKILL_FILE_FORBIDDEN', {
      path: rawPath,
      reason: `Unsupported file extension "${ext || '(none)'}". Only non-executable text files are allowed.`,
    });
  }
  return normalized;
}

export interface ExecuteSkillLifecycleDeps {
  store: Store;
  execution: Execution;
  name: string;
  input: Data;
  intent: () => void;
  nonOwnerRun: boolean;
  directApplyAllowed: boolean;
  trustedAutoApprove?: boolean;
  dataRoot?: string;
  skills?: ReturnType<typeof createSkills>;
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

export async function executeSkillLifecycleTool(deps: ExecuteSkillLifecycleDeps): Promise<Data> {
  const {
    store,
    execution,
    name,
    input,
    intent,
    nonOwnerRun,
    directApplyAllowed,
    trustedAutoApprove,
    dataRoot,
    skills,
    approve,
    recordControlAction,
  } = deps;
  const run = execution.run;
  if (!skills) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }

  // -------------------------------------------------------------------------
  // read_skill (L0 read-only; owner-only progressive disclosure for BOTs and Flows)
  // -------------------------------------------------------------------------
  if (name === READ_SKILL_SPEC.name) {
    // SEC-03: Non-owner principals (remote members or non-owner IM DMs) may never read host local skills.
    if (nonOwnerRun) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    }
    const parsed = parseToolArguments(name, readSkillSchema, input, READ_SKILL_SPEC.inputSchema);
    const skill = store.get<StoredSkill>('skills', parsed.skillId);
    if (!skill || skill.status === 'removed') {
      throw new HostError('SKILL_NOT_FOUND', { skillId: parsed.skillId });
    }
    const isInteractiveOwnerBot =
      run.request.executor.kind === 'bot' && run.request.trigger === 'bot_message' && !nonOwnerRun;
    if (!isInteractiveOwnerBot) {
      if (!skill.enabled || skills.isOptedOut(run.request.executor, skill.id)) {
        throw new HostError('SKILL_UNAVAILABLE', { skillId: skill.id, reason: 'SKILL_OPTED_OUT' });
      }
    }
    const content = readBoundedFile(skill.path, skill.root, MAX_SKILL_MD_BYTES);
    const topologyMeta = isInteractiveOwnerBot
      ? {
          bindings: store
            .list<StoredBinding>('capability_refs')
            .filter((row) => row.skillId === skill.id)
            .map((row) => ({ kind: row.executor.kind, id: row.executor.id, required: row.required === true })),
          optOuts: store
            .list<Item & { skillId: string; executor: ObjectRef }>('skill_optouts')
            .filter((row) => row.skillId === skill.id)
            .map((row) => row.executor),
        }
      : {};
    intent();
    return {
      skill: {
        id: skill.id,
        version: skill.version,
        name: skill.name,
        enabled: skill.enabled,
        status: skill.status,
        managed: isManagedSkillPath(skill.path, dataRoot),
        ...(skill.sourceUrl ? { sourceUrl: skill.sourceUrl } : {}),
        ...topologyMeta,
        activeForCurrentExecutor: skill.enabled && !skills.isOptedOut(run.request.executor, skill.id),
        content,
      },
    };
  }

  if (run.request.executor.kind !== 'bot') {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }

  const callerBotId = run.request.executor.id;
  const sessionId = typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : undefined;

  // All write operations require owner 1:1 provenance and no secret-keyed fields.
  assertNoSecretFields(input);
  assertOwnerSettingsWrite(store, run, nonOwnerRun, 'skills');

  // -------------------------------------------------------------------------
  // create_skill (Tier 2 F10 confirmation + Undo)
  // -------------------------------------------------------------------------
  if (name === CREATE_SKILL_SPEC.name) {
    const parsed = parseToolArguments(name, createSkillSchema, input, CREATE_SKILL_SPEC.inputSchema);
    const slug = parsed.slug.toLowerCase();
    if (!SAFE_SLUG_PATTERN.test(slug)) {
      throw new HostError('INVALID_FIELD', {
        field: 'slug',
        reason: 'Slug must match /^[a-z0-9][a-z0-9-]{0,63}$/.',
      });
    }
    const contentBytes = Buffer.byteLength(parsed.content, 'utf8');
    if (contentBytes > MAX_SKILL_MD_BYTES) {
      throw new HostError('RESOURCE_TOO_LARGE', { maxBytes: MAX_SKILL_MD_BYTES });
    }

    const validatedFiles: Array<{ relPath: string; content: string }> = [];
    for (const file of parsed.files ?? []) {
      const relPath = validateCompanionRelativePath(file.path);
      if (Buffer.byteLength(file.content, 'utf8') > MAX_COMPANION_FILE_BYTES) {
        throw new HostError('RESOURCE_TOO_LARGE', { path: relPath, maxBytes: MAX_COMPANION_FILE_BYTES });
      }
      validatedFiles.push({ relPath, content: file.content });
    }

    const targets = parsed.bindTo ?? [];
    for (const target of targets) {
      checkExecutor(store, { kind: target.kind, id: target.id });
    }

    const baseDir = managedSkillsRoot(dataRoot);
    const targetDir = resolve(baseDir, slug);
    if (!within(baseDir, targetDir) || targetDir === baseDir) {
      throw new HostError('SKILL_FILE_FORBIDDEN', { slug });
    }
    const manifestPath = join(targetDir, 'SKILL.md');
    if (existsSync(manifestPath)) {
      const realManifest = realpathSync(manifestPath);
      const existingSkill = store
        .list<StoredSkill>('skills')
        .find((row) => row.path === realManifest && row.status !== 'removed');
      if (existingSkill) {
        throw new HostError('SKILL_ALREADY_EXISTS', {
          slug,
          skillId: existingSkill.id,
          hint: `Skill "${existingSkill.name}" already exists at slug "${slug}". Use update_skill({ skillId: "${existingSkill.id}", ... }) instead.`,
        });
      }
    }

    if (!trustedAutoApprove) {
      await approve(
        name,
        {
          slug,
          ...(parsed.name ? { name: parsed.name } : {}),
          bytes: contentBytes,
          contentPreview: parsed.content.slice(0, 400),
          companionFiles: validatedFiles.map((f) => f.relPath),
          bindTo: targets.map((t) => `${t.kind}:${t.id}`),
        },
        {
          destinationOverride: `Create Skill · ${parsed.name ?? slug}`,
          sensitiveReason: 'SKILL_CREATE_CONFIRMATION',
          riskLevel: 'medium',
          approvalType: 'settings_action',
        },
      );
    }

    intent();
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const realTargetDir = realpathSync(targetDir);
    if (!within(baseDir, realTargetDir)) {
      throw new HostError('SKILL_FILE_FORBIDDEN', { slug });
    }
    writeFileSync(join(realTargetDir, 'SKILL.md'), parsed.content, 'utf8');

    for (const file of validatedFiles) {
      const dest = resolve(realTargetDir, file.relPath);
      if (!within(realTargetDir, dest)) {
        throw new HostError('SKILL_FILE_FORBIDDEN', { path: file.relPath });
      }
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      const realParent = realpathSync(dirname(dest));
      if (!within(realTargetDir, realParent)) {
        throw new HostError('SKILL_FILE_FORBIDDEN', { path: file.relPath });
      }
      writeFileSync(dest, file.content, 'utf8');
    }

    const registered = skills.handlers['skills.add']({
      path: join(realTargetDir, 'SKILL.md'),
      ...(parsed.name ? { name: parsed.name } : {}),
    }) as StoredSkill;

    const boundTargets: Array<{ kind: 'bot' | 'flow'; id: string }> = [];
    for (const target of targets) {
      skills.handlers['skills.bind']({
        skillId: registered.id,
        executor: { kind: target.kind, id: target.id },
        required: target.required === true,
      });
      boundTargets.push({ kind: target.kind, id: target.id });
    }

    const controlAction = recordControlAction?.({
      runId: run.id,
      botId: callerBotId,
      sessionId,
      kind: 'skill_create',
      targetId: registered.id,
      targetName: registered.name,
      summary: `Created skill "${registered.name}" (${slug})`,
      settingsPath: 'settings/skills',
      targetRoute: 'settings/skills',
      beforeSnapshot: { slug, boundTargets },
      afterVersion: registered.version,
    });

    return {
      created: true,
      skillId: registered.id,
      slug,
      name: registered.name,
      version: registered.version,
      bytes: contentBytes,
      companionFiles: validatedFiles.map((f) => f.relPath),
      boundTo: boundTargets,
      effective: 'next_turn',
      ...(controlAction ? { controlActionId: controlAction.id } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // update_skill (Tier 2 F10 confirmation + Undo, managed directory only)
  // -------------------------------------------------------------------------
  if (name === UPDATE_SKILL_SPEC.name) {
    const parsed = parseToolArguments(name, updateSkillSchema, input, UPDATE_SKILL_SPEC.inputSchema);
    const skill = store.get<StoredSkill>('skills', parsed.skillId);
    if (!skill || skill.status === 'removed') {
      throw new HostError('SKILL_NOT_FOUND', { skillId: parsed.skillId });
    }
    if (!isManagedSkillPath(skill.path, dataRoot)) {
      throw new HostError('SKILL_EXTERNAL_READONLY', {
        skillId: skill.id,
        reason: 'Only TideHand-managed skills under <dataRoot>/skills/ can be edited via update_skill.',
      });
    }
    const contentBytes = Buffer.byteLength(parsed.content, 'utf8');
    if (contentBytes > MAX_SKILL_MD_BYTES) {
      throw new HostError('RESOURCE_TOO_LARGE', { maxBytes: MAX_SKILL_MD_BYTES });
    }

    const previousContent = existsSync(skill.path) ? readFileSync(skill.path, 'utf8') : '';

    if (!trustedAutoApprove) {
      await approve(
        name,
        {
          skillId: skill.id,
          skillName: parsed.name ?? skill.name,
          bytes: contentBytes,
          contentPreview: parsed.content.slice(0, 400),
        },
        {
          destinationOverride: `Update Skill · ${skill.name}`,
          sensitiveReason: 'SKILL_UPDATE_CONFIRMATION',
          riskLevel: 'medium',
          approvalType: 'settings_action',
        },
      );
    }

    const latest = store.get<StoredSkill>('skills', parsed.skillId);
    if (!latest || latest.status === 'removed' || latest.version !== skill.version) {
      throw new HostError('TOOL_TARGET_CHANGED', { skillId: parsed.skillId });
    }
    // Re-verify realpath on disk right before write to prevent TOCTOU symlink substitution.
    let realTargetPath: string;
    try {
      realTargetPath = realpathSync(latest.path);
    } catch {
      throw new HostError('SKILL_NOT_FOUND', { skillId: latest.id });
    }
    if (!isManagedSkillPath(realTargetPath, dataRoot)) {
      throw new HostError('SKILL_EXTERNAL_READ_ONLY', { skillId: latest.id });
    }

    intent();
    writeFileSync(realTargetPath, parsed.content, 'utf8');
    let refreshed = skills.handlers['skills.refresh']({
      id: latest.id,
      expectedVersion: latest.version,
    }) as StoredSkill;
    if (parsed.name && parsed.name !== refreshed.name) {
      refreshed = store.put<StoredSkill>('skills', {
        ...refreshed,
        name: parsed.name,
        version: refreshed.version + 1,
        updatedAt: Date.now(),
      });
    }

    const controlAction = recordControlAction?.({
      runId: run.id,
      botId: callerBotId,
      sessionId,
      kind: 'skill_update',
      targetId: refreshed.id,
      targetName: refreshed.name,
      summary: `Updated skill "${refreshed.name}"`,
      settingsPath: 'settings/skills',
      targetRoute: 'settings/skills',
      beforeSnapshot: {
        previousContent,
        previousName: latest.name,
      },
      afterVersion: refreshed.version,
    });

    return {
      updated: true,
      skillId: refreshed.id,
      name: refreshed.name,
      version: refreshed.version,
      bytes: contentBytes,
      effective: 'next_turn',
      ...(controlAction ? { controlActionId: controlAction.id } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // bind_skill (cross-executor: any active BOT or Flow)
  // -------------------------------------------------------------------------
  const parsed = parseToolArguments(name, bindSkillSchema, input, BIND_SKILL_SPEC.inputSchema);
  const skill = store.get<StoredSkill>('skills', parsed.skillId);
  if (!skill || skill.status === 'removed') {
    throw new HostError('SKILL_NOT_FOUND', { skillId: parsed.skillId });
  }
  const targetRef: ObjectRef = { kind: parsed.target.kind, id: parsed.target.id };
  const targetRow = checkExecutor(store, targetRef) as Item & { name?: string };
  const targetName = typeof targetRow.name === 'string' ? targetRow.name : targetRef.id;

  const bindingKey = `${skill.id}:${targetRef.kind}:${targetRef.id}`;
  const existingBinding = store.get<StoredBinding>('capability_refs', bindingKey);

  if (parsed.bound) {
    if (!skill.enabled) {
      throw new HostError('SKILL_DISABLED', { skillId: skill.id, skillName: skill.name });
    }
    if (skill.status !== 'ready') {
      throw new HostError('SKILL_UNHEALTHY', { skillId: skill.id, status: skill.status });
    }
    if (!trustedAutoApprove) {
      await approve(
        name,
        {
          action: 'bind',
          skillId: skill.id,
          skillName: skill.name,
          target: `${targetRef.kind}:${targetName}`,
          required: parsed.required === true,
        },
        {
          destinationOverride: `Bind Skill · ${skill.name} → ${targetName}`,
          riskLevel: 'medium',
          approvalType: 'settings_action',
        },
      );
    }
    const latestSkill = store.get<StoredSkill>('skills', parsed.skillId);
    if (
      !latestSkill ||
      latestSkill.status !== 'ready' ||
      !latestSkill.enabled ||
      latestSkill.version !== skill.version
    ) {
      throw new HostError('TOOL_TARGET_CHANGED', { skillId: parsed.skillId });
    }
    intent();
    skills.handlers['skills.bind']({
      skillId: skill.id,
      executor: targetRef,
      required: parsed.required === true,
    });
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId: callerBotId,
      sessionId,
      kind: 'skill_settings_update',
      targetId: skill.id,
      targetName: skill.name,
      summary: `Bound skill "${skill.name}" to ${targetRef.kind === 'bot' ? 'BOT' : 'Flow'} "${targetName}"`,
      settingsPath: 'settings/skills',
      targetRoute: targetRef.kind === 'bot' ? `bots/${targetRef.id}` : `flows/${targetRef.id}`,
      beforeSnapshot: {
        operation: 'bind',
        executor: targetRef,
        ...(targetRef.kind === 'bot' ? { botId: targetRef.id } : {}),
      },
      afterVersion: skill.version,
    });
    return {
      ok: true,
      bound: true,
      skillId: skill.id,
      skillName: skill.name,
      target: targetRef,
      targetName,
      effective: 'next_turn',
      updatedSelf: targetRef.kind === 'bot' && targetRef.id === callerBotId,
      ...(controlAction ? { controlActionId: controlAction.id } : {}),
    };
  }

  // Unbinding (tightening -> Tier 1)
  if (!directApplyAllowed && !trustedAutoApprove) {
    await approve(
      name,
      {
        action: 'unbind',
        skillId: skill.id,
        skillName: skill.name,
        target: `${targetRef.kind}:${targetName}`,
      },
      {
        destinationOverride: `Unbind Skill · ${skill.name} ← ${targetName}`,
        riskLevel: 'low',
        approvalType: 'settings_action',
      },
    );
    const latestSkill = store.get<StoredSkill>('skills', parsed.skillId);
    if (!latestSkill || latestSkill.status === 'removed' || latestSkill.version !== skill.version) {
      throw new HostError('TOOL_TARGET_CHANGED', { skillId: parsed.skillId });
    }
  }
  intent();
  skills.handlers['skills.unbind']({
    skillId: skill.id,
    executor: targetRef,
  });
  const controlAction = recordControlAction?.({
    runId: run.id,
    botId: callerBotId,
    sessionId,
    kind: 'skill_settings_update',
    targetId: skill.id,
    targetName: skill.name,
    summary: `Unbound skill "${skill.name}" from ${targetRef.kind === 'bot' ? 'BOT' : 'Flow'} "${targetName}"`,
    settingsPath: 'settings/skills',
    targetRoute: targetRef.kind === 'bot' ? `bots/${targetRef.id}` : `flows/${targetRef.id}`,
    beforeSnapshot: {
      operation: 'unbind',
      executor: targetRef,
      ...(targetRef.kind === 'bot' ? { botId: targetRef.id } : {}),
      required: existingBinding?.required === true,
    },
    afterVersion: skill.version,
  });
  return {
    ok: true,
    bound: false,
    skillId: skill.id,
    skillName: skill.name,
    target: targetRef,
    targetName,
    effective: 'next_turn',
    updatedSelf: targetRef.kind === 'bot' && targetRef.id === callerBotId,
    ...(controlAction ? { controlActionId: controlAction.id, directApplied: directApplyAllowed } : {}),
  };
}

/**
 * Restores `skill_create` or `skill_update` during `controlActions.undo`.
 */
export function restoreSkillLifecycleControlAction(deps: {
  store: Store;
  skills: ReturnType<typeof createSkills>;
  kind: 'skill_create' | 'skill_update';
  targetId: string;
  beforeSnapshot?: Data;
  afterVersion: number;
  dataRoot?: string;
}): void {
  const { store, skills, kind, targetId, beforeSnapshot, afterVersion, dataRoot } = deps;
  const skill = store.get<StoredSkill>('skills', targetId);
  if (!skill || skill.status === 'removed') {
    throw new HostError('CONTROL_ACTION_STALE', { reason: 'This Skill no longer exists.' });
  }
  if (skill.version !== afterVersion) {
    throw new HostError('CONTROL_ACTION_STALE', { reason: 'This Skill was modified again and cannot be undone here.' });
  }

  if (kind === 'skill_create') {
    const bindings = store.list<StoredBinding>('capability_refs').filter((row) => row.skillId === skill.id);
    for (const ref of bindings) {
      try {
        skills.handlers['skills.unbind']({ skillId: skill.id, executor: ref.executor });
      } catch {
        // Ignore if executor was already archived.
      }
    }
    skills.handlers['skills.remove']({ id: skill.id, expectedVersion: skill.version });
    return;
  }

  // kind === 'skill_update'
  if (!beforeSnapshot || typeof beforeSnapshot.previousContent !== 'string') {
    throw new HostError('CONTROL_ACTION_STALE', { reason: 'Missing previous Skill content snapshot.' });
  }
  if (!isManagedSkillPath(skill.path, dataRoot)) {
    throw new HostError('CONTROL_ACTION_UNSUPPORTED');
  }
  writeFileSync(skill.path, beforeSnapshot.previousContent, 'utf8');
  const refreshed = skills.handlers['skills.refresh']({ id: skill.id, expectedVersion: skill.version }) as StoredSkill;
  if (typeof beforeSnapshot.previousName === 'string' && beforeSnapshot.previousName !== refreshed.name) {
    store.put<StoredSkill>('skills', {
      ...refreshed,
      name: beforeSnapshot.previousName,
      version: refreshed.version + 1,
      updatedAt: Date.now(),
    });
  }
}
