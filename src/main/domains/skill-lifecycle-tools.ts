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

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { access, chmod, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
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
import { isSensitivePath } from '../policy/sensitive-paths';
import { redactInlineSecrets } from '../policy/redact';
import type { PrincipalAclPolicy } from '../remote/acl';
import { evaluateToolApprovalPolicy } from '../tools/approval-middleware';
import { DEFAULT_FS_READ_TIMEOUT_MS, withFsTimeout } from './fs-async-guard';
import { assertNoSecretFields, assertOwnerSettingsWrite } from './settings-tools';
import { isBotMemoryTainted } from './settings-tools/guards';
import {
  collectSkillDirectory,
  inspectSkillPackage,
  isZipMagic,
  MAX_SKILL_ARCHIVE_BYTES,
  readSkillArchive,
  type SkillPackageContent,
} from './skill-package';
import { readBoundedFile, within } from '../platform/safe-fs';
import { ALLOWED_SKILL_COMPANION_EXTENSIONS } from '../skills/frontmatter';
import { isWorkspaceSkillId, listSkillCompanionFiles, readBoundedSkillCompanionFile } from './skill-files';
import { checkExecutor, type createSkills } from './skills';
import { isSystemSkillId } from './system-skills';
import {
  defineBuiltinTool,
  MAX_LIFECYCLE_INPUT_CHARS,
  parseToolArguments,
  type BuiltinToolSpec,
} from './tool-registry';
import { isSensitiveWorkspacePath } from './turn-changes';
import {
  getRunReadFilePaths,
  resolveAuthorizedReadRoots,
  resolveExecutorWorkspace,
  resolveRunReadFileTarget,
  resolveTrustedExternalReadTarget,
  type ReadGrantRow,
} from './workspace-tools';

const MAX_SKILL_MD_BYTES = 24_000;
const MAX_COMPANION_FILE_BYTES = 32_768;
const MAX_COMPANION_FILES = 8;

const SAFE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ALLOWED_COMPANION_EXTENSIONS = ALLOWED_SKILL_COMPANION_EXTENSIONS;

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
    .optional()
    .describe(
      'Lowercase ASCII slug (a-z, 0-9, hyphens) for the managed skill folder under <dataRoot>/skills/<slug>. Required for inline content; optional when installing from sourcePath.',
    ),
  name: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe('Optional friendly display name (defaults to SKILL.md frontmatter/heading or slug).'),
  sourcePath: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .optional()
    .describe(
      'Optional path to an authorized .zip skill archive (including a session attachment) or extracted workspace skill folder containing SKILL.md. Mutually exclusive with inline content/files.',
    ),
  content: z
    .string()
    .min(1)
    .max(MAX_SKILL_MD_BYTES)
    .refine((v) => v.trim().length > 0, 'Content cannot be empty.')
    .optional()
    .describe('Complete SKILL.md Markdown instructions (<= 24 KB UTF-8). Required when sourcePath is omitted.'),
  files: z
    .array(companionFileSchema)
    .max(MAX_COMPANION_FILES)
    .optional()
    .describe('Optional non-executable text reference files stored alongside inline SKILL.md.'),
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
    .describe('Existing managed Skill ID from app_capabilities(scope="control", section="skills") or read_skill.'),
  content: z
    .string()
    .min(1)
    .max(MAX_SKILL_MD_BYTES)
    .refine((v) => v.trim().length > 0, 'Content cannot be empty.')
    .describe('Updated complete SKILL.md Markdown content (<= 24 KB UTF-8).'),
  name: z.string().trim().min(1).max(120).optional().describe('Optional updated display name.'),
  expectedRevision: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Optional optimistic concurrency revision (skill.version from read_skill) to prevent lost updates.'),
  forceReplace: z
    .boolean()
    .optional()
    .describe('Explicitly allow a major rewrite that shrinks SKILL.md content by more than 60%.'),
});

export const proposeSkillLearningSchema = z.strictObject({
  skillId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('Existing managed Skill ID to refine with verified lessons learned from this session.'),
  expectedRevision: z
    .number()
    .int()
    .min(1)
    .describe('Required optimistic concurrency revision (skill.version from read_skill) to prevent concurrent clobbering.'),
  summary: z
    .string()
    .trim()
    .min(5)
    .max(300)
    .describe('Short summary of what was learned and why this Skill revision improves future runs.'),
  content: z
    .string()
    .min(1)
    .max(MAX_SKILL_MD_BYTES)
    .refine((v) => v.trim().length > 0, 'Content cannot be empty.')
    .describe('Complete revised SKILL.md content preserving prior rules while integrating the learned improvement.'),
});

export const readSkillSchema = z.strictObject({
  skillId: z.string().trim().min(1).max(200),
});

export const readSkillFileSchema = z.strictObject({
  skillId: z.string().trim().min(1).max(200).describe('Skill ID returned in the skill catalog or read_skill.'),
  path: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .describe('Relative path to a companion file inside the skill directory (e.g. "references/api.md").'),
  startLine: z.number().int().min(1).optional().describe('Optional 1-based start line for reading a slice.'),
  endLine: z.number().int().min(1).optional().describe('Optional 1-based inclusive end line for reading a slice.'),
});

export const bindSkillSchema = z.strictObject({
  skillId: z.string().trim().min(1).max(200).describe('Existing Skill ID.'),
  target: z
    .strictObject({
      kind: z.enum(['bot', 'flow']),
      id: z.string().trim().min(1).max(200),
    })
    .optional()
    .describe('Target BOT or Flow to bind or unbind (omit to target the current BOT).'),
  bound: z.boolean().describe('true to bind the skill to the target; false to unbind.'),
  required: z.boolean().optional().describe('Optional required flag when binding (default false).'),
});

export const CREATE_SKILL_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'create_skill',
  domain: 'settings',
  description:
    'Create or install a reusable local Skill in TideHand managed skill storage from either inline SKILL.md content or an authorized .zip skill archive / workspace skill folder (sourcePath), optionally binding it to BOTs or Flows immediately (owner 1:1 with confirmation + Undo).',
  guidance:
    'When the user uploads a .zip skill archive or provides a skill folder in the workspace, pass sourcePath directly to install the complete validated skill package (SKILL.md plus companion files). Use inline slug + content when authoring a new SOP directly.',
  searchAlias:
    'create_skill install_skill save_skill import_skill zip skill SKILL.md 创建技能 安装技能 导入技能 迁移技能 学会本事',
  schema: createSkillSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
  maxInputChars: MAX_LIFECYCLE_INPUT_CHARS,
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
  maxInputChars: MAX_LIFECYCLE_INPUT_CHARS,
});

export const READ_SKILL_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'read_skill',
  domain: 'settings',
  description: 'Read full SKILL.md and file list of an active Skill.',
  searchAlias: 'read_skill get_skill inspect_skill 查看技能 读取技能',
  schema: readSkillSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const READ_SKILL_FILE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'read_skill_file',
  domain: 'settings',
  description:
    'Read a UTF-8 companion reference/template/script file inside an active local or workspace Skill directory (read-only, bounded to 64 KB).',
  guidance: 'Call read_skill first to see the available relative companion file paths in `files`.',
  searchAlias: 'read_skill_file skill_file skill_reference 读取技能文件 技能参考文档',
  schema: readSkillFileSchema,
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

export const PROPOSE_SKILL_LEARNING_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'propose_skill_learning',
  domain: 'settings',
  description:
    'Propose a guarded, non-degrading revision to an existing managed local Skill from verified session learnings (owner 1:1 only, optimistic revision lock, secret & truncation guards, explicit confirmation + Undo).',
  guidance:
    'Always call read_skill first to obtain the current version for expectedRevision. Preserve existing constraints and edge cases while adding the new lesson.',
  searchAlias: 'propose_skill_learning learn_skill refine_skill evolve_skill 沉淀技能 改进技能 技能学习',
  schema: proposeSkillLearningSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
  maxInputChars: MAX_LIFECYCLE_INPUT_CHARS,
});

export const SKILL_LIFECYCLE_TOOL_SPECS: readonly BuiltinToolSpec[] = [
  CREATE_SKILL_SPEC,
  UPDATE_SKILL_SPEC,
  PROPOSE_SKILL_LEARNING_SPEC,
  READ_SKILL_SPEC,
  READ_SKILL_FILE_SPEC,
  BIND_SKILL_SPEC,
];

/**
 * Guards Skill revisions against accidental truncation/degradation or inline secret leakage.
 */
export function validateSkillRevisionQuality(
  previousContent: string,
  nextContent: string,
  options?: { forceReplace?: boolean },
): { ok: true } | { ok: false; code: 'SKILL_REVISION_DEGRADATION' | 'SKILL_SECRET_REDACTED'; reason: string } {
  const prevTrimmed = previousContent.trim();
  const nextTrimmed = nextContent.trim();
  if (redactInlineSecrets(nextTrimmed, '[REDACTED]') !== nextTrimmed) {
    return {
      ok: false,
      code: 'SKILL_SECRET_REDACTED',
      reason: 'Skill content must not contain inline API keys, tokens, or secrets.',
    };
  }
  if (!options?.forceReplace && prevTrimmed.length >= 160 && nextTrimmed.length < Math.floor(prevTrimmed.length * 0.4)) {
    return {
      ok: false,
      code: 'SKILL_REVISION_DEGRADATION',
      reason: `Proposed revision shrinks SKILL.md from ${prevTrimmed.length} to ${nextTrimmed.length} chars (>60% drop). Preserve prior instructions or pass forceReplace: true explicitly.`,
    };
  }
  return { ok: true };
}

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
  activeGrants?: readonly ReadGrantRow[];
  principalPolicy?: PrincipalAclPolicy;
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
    activeGrants = [],
    principalPolicy,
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
    const isInteractiveOwnerBot =
      run.request.executor.kind === 'bot' && run.request.trigger === 'bot_message' && !nonOwnerRun;

    if (isSystemSkillId(parsed.skillId) || isWorkspaceSkillId(parsed.skillId)) {
      const isSystem = isSystemSkillId(parsed.skillId);
      const target = skills.resolveSkillTarget(parsed.skillId, run.request.executor);
      if (!target) {
        throw new HostError('SKILL_NOT_FOUND', { skillId: parsed.skillId });
      }
      const optedOut = skills.isOptedOut(run.request.executor, target.id);
      if (!isInteractiveOwnerBot && optedOut) {
        throw new HostError('SKILL_UNAVAILABLE', { skillId: target.id, reason: 'SKILL_OPTED_OUT' });
      }
      const resolved = skills.resolveSkillForExecutor(parsed.skillId, run.request.executor, {
        includeOptedOut: true,
      });
      if (!resolved) {
        throw new HostError(optedOut ? 'SKILL_UNAVAILABLE' : 'SKILL_NOT_FOUND', {
          skillId: parsed.skillId,
          ...(optedOut ? { reason: 'SKILL_OPTED_OUT' } : {}),
        });
      }
      intent();
      return {
        skill: {
          id: resolved.id,
          version: resolved.version,
          name: resolved.name,
          origin: resolved.origin,
          sourceLabel: resolved.sourceLabel,
          enabled: true,
          status: 'ready',
          managed: false,
          ...(isSystem ? { readOnly: true } : {}),
          activeForCurrentExecutor: !optedOut,
          files: resolved.files,
          ...(resolved.files.length > 0
            ? { companionHint: 'Use read_skill_file({ skillId, path }) to inspect companion files listed in `files`.' }
            : {}),
          content: resolved.content,
        },
      };
    }

    const skill = store.get<StoredSkill>('skills', parsed.skillId);
    if (!skill || skill.status === 'removed') {
      throw new HostError('SKILL_NOT_FOUND', { skillId: parsed.skillId });
    }
    if (!isInteractiveOwnerBot) {
      if (!skill.enabled || skills.isOptedOut(run.request.executor, skill.id)) {
        throw new HostError('SKILL_UNAVAILABLE', { skillId: skill.id, reason: 'SKILL_OPTED_OUT' });
      }
    }
    const content = readBoundedFile(skill.path, skill.root, MAX_SKILL_MD_BYTES);
    const companionFiles = listSkillCompanionFiles(skill.root);
    const managed = isManagedSkillPath(skill.path, dataRoot);
    const origin = (skill as StoredSkill & { origin?: string }).origin ?? (managed ? 'managed' : 'linked');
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
        origin,
        enabled: skill.enabled,
        status: skill.status,
        managed,
        ...(skill.sourceUrl ? { sourceUrl: skill.sourceUrl } : {}),
        ...topologyMeta,
        activeForCurrentExecutor: skill.enabled && !skills.isOptedOut(run.request.executor, skill.id),
        files: companionFiles,
        ...(companionFiles.length > 0
          ? { companionHint: 'Use read_skill_file({ skillId, path }) to inspect companion files listed in `files`.' }
          : {}),
        content,
      },
    };
  }

  // -------------------------------------------------------------------------
  // read_skill_file (L0 read-only; bounded companion file reader inside skill.root)
  // -------------------------------------------------------------------------
  if (name === READ_SKILL_FILE_SPEC.name) {
    // SEC-03: Non-owner principals may never read host or workspace skill companion files.
    if (nonOwnerRun) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    }
    const parsed = parseToolArguments(name, readSkillFileSchema, input, READ_SKILL_FILE_SPEC.inputSchema);
    const isInteractiveOwnerBot =
      run.request.executor.kind === 'bot' && run.request.trigger === 'bot_message' && !nonOwnerRun;
    const resolved = skills.resolveSkillForExecutor(parsed.skillId, run.request.executor, {
      includeOptedOut: true,
    });
    if (!resolved) {
      throw new HostError('SKILL_NOT_FOUND', { skillId: parsed.skillId });
    }
    if (!isInteractiveOwnerBot && (!resolved.enabled || skills.isOptedOut(run.request.executor, resolved.id))) {
      throw new HostError('SKILL_UNAVAILABLE', { skillId: resolved.id, reason: 'SKILL_OPTED_OUT' });
    }
    const readResult = readBoundedSkillCompanionFile(resolved.root, parsed.path, {
      ...(parsed.startLine !== undefined ? { startLine: parsed.startLine } : {}),
      ...(parsed.endLine !== undefined ? { endLine: parsed.endLine } : {}),
    });
    intent();
    return {
      skillId: resolved.id,
      skillName: resolved.name,
      origin: resolved.origin,
      ...readResult,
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
  // create_skill (Tier 2 F10 confirmation + Undo; supports inline OR sourcePath .zip/folder)
  // -------------------------------------------------------------------------
  if (name === CREATE_SKILL_SPEC.name) {
    const parsed = parseToolArguments(name, createSkillSchema, input, CREATE_SKILL_SPEC.inputSchema);
    const hasSourcePath = typeof parsed.sourcePath === 'string' && parsed.sourcePath.length > 0;
    const hasInlineContent = typeof parsed.content === 'string' && parsed.content.length > 0;

    if (hasSourcePath && (hasInlineContent || (parsed.files && parsed.files.length > 0))) {
      throw new HostError('INVALID_TOOL_ARGUMENTS', {
        toolName: name,
        field: 'sourcePath',
        reason: 'Provide either sourcePath (for .zip archive or skill folder) or inline content, not both.',
      });
    }
    if (!hasSourcePath && !hasInlineContent) {
      throw new HostError('INVALID_TOOL_ARGUMENTS', {
        toolName: name,
        field: 'content',
        reason: 'Provide either sourcePath or inline slug + content.',
      });
    }

    const targets = parsed.bindTo ?? [];
    for (const target of targets) {
      checkExecutor(store, { kind: target.kind, id: target.id });
    }

    const baseDir = managedSkillsRoot(dataRoot);

    if (hasSourcePath) {
      const requestedSource = parsed.sourcePath!;
      const runOutputDir =
        typeof execution.prepared.metadata?.runOutputDir === 'string'
          ? execution.prepared.metadata.runOutputDir
          : undefined;
      const ws = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot, runOutputDir);
      const runDirs = Array.isArray(execution.prepared.metadata?.runDirectoryPaths)
        ? (execution.prepared.metadata.runDirectoryPaths as string[])
        : [];
      const runReadFilePaths = getRunReadFilePaths(execution);
      const roots = await resolveAuthorizedReadRoots(execution.run, ws, activeGrants, runDirs, execution.signal);

      let candidate: string;
      if (isAbsolute(requestedSource)) {
        candidate = resolve(requestedSource);
      } else {
        if (!ws.workspacePath) throw new HostError('RESOURCE_OUT_OF_SCOPE');
        const realWs = await withFsTimeout(() => realpath(ws.workspacePath!), {
          targetPath: ws.workspacePath,
          timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
          signal: execution.signal,
        });
        candidate = resolve(realWs, requestedSource);
        if (!within(realWs, candidate)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
      }

      let realSource: string;
      try {
        realSource = await withFsTimeout(() => realpath(candidate), {
          targetPath: candidate,
          timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
          signal: execution.signal,
        });
      } catch (err) {
        if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
          throw err;
        }
        throw new HostError('RESOURCE_UNREADABLE', { field: 'sourcePath' });
      }

      let matchedRoot = roots.find((entry) => within(entry.root, realSource));
      let isAttachmentSource = false;
      let externalUnboundSource = false;
      if (!matchedRoot && isAbsolute(requestedSource)) {
        const attachmentTarget = await resolveRunReadFileTarget(requestedSource, runReadFilePaths, execution.signal);
        if (attachmentTarget) {
          matchedRoot = attachmentTarget.matchedRoot;
          isAttachmentSource = true;
        } else {
          const trustedTarget = await resolveTrustedExternalReadTarget(
            requestedSource,
            ws,
            execution.run,
            principalPolicy,
            dataRoot,
            runReadFilePaths,
            execution.signal,
          );
          if (trustedTarget) {
            matchedRoot = trustedTarget.matchedRoot;
          } else {
            // Non-trusted owner 1:1 local Skill install: allow safe read-only pre-inspection
            // of non-sensitive paths so an explicit F10 confirmation card can approve installation
            // directly without forcing the user to switch to Trusted mode.
            if (isSensitivePath(realSource, dataRoot, ws.workspacePath, runReadFilePaths)) {
              throw new HostError('SENSITIVE_PATH_BLOCKED', { field: 'sourcePath' });
            }
            externalUnboundSource = true;
          }
        }
      }
      if (!matchedRoot && !externalUnboundSource) {
        throw new HostError('RESOURCE_OUT_OF_SCOPE', { field: 'sourcePath' });
      }
      if (!isAttachmentSource && matchedRoot) {
        const relSource = relative(matchedRoot.root, realSource).replace(/\\/g, '/');
        if (relSource.startsWith('..') || (relSource && isSensitiveWorkspacePath(relSource))) {
          throw new HostError('SENSITIVE_PATH_BLOCKED', { field: 'sourcePath' });
        }
      }

      const sourceInfo = await withFsTimeout(() => stat(realSource), {
        targetPath: realSource,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal: execution.signal,
      });

      let pkg: SkillPackageContent;
      let fallbackName: string;
      if (sourceInfo.isDirectory()) {
        pkg = await collectSkillDirectory(realSource, execution.signal);
        fallbackName = basename(realSource);
      } else if (sourceInfo.isFile()) {
        if (sourceInfo.size === 0) {
          throw new HostError('SKILL_ARCHIVE_INVALID', { field: 'sourcePath', reason: 'Archive file is empty.' });
        }
        if (sourceInfo.size > MAX_SKILL_ARCHIVE_BYTES) {
          throw new HostError('RESOURCE_TOO_LARGE', {
            maxBytes: MAX_SKILL_ARCHIVE_BYTES,
            reason: 'Skill archive exceeds maximum allowed size (10 MB).',
          });
        }
        const rawBytes = new Uint8Array(
          await withFsTimeout(() => readFile(realSource), {
            targetPath: realSource,
            timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
            signal: execution.signal,
          }),
        );
        if (!isZipMagic(rawBytes)) {
          throw new HostError('SKILL_ARCHIVE_INVALID', {
            field: 'sourcePath',
            reason: 'sourcePath must be a .zip skill archive or a directory containing SKILL.md.',
          });
        }
        pkg = readSkillArchive(rawBytes);
        fallbackName = basename(realSource, extname(realSource));
      } else {
        throw new HostError('RESOURCE_UNREADABLE', { field: 'sourcePath' });
      }

      if (externalUnboundSource) {
        for (const relFile of Object.keys(pkg.files)) {
          if (isSensitiveWorkspacePath(relFile)) {
            throw new HostError('SENSITIVE_PATH_BLOCKED', {
              field: 'sourcePath',
              reason: `Skill package contains a protected file (${relFile}).`,
            });
          }
        }
      }

      const inspected = inspectSkillPackage(pkg.files, pkg.executable, fallbackName);
      const slug = (parsed.slug ?? inspected.slug).toLowerCase();
      if (!SAFE_SLUG_PATTERN.test(slug)) {
        throw new HostError('INVALID_FIELD', {
          field: 'slug',
          reason: 'Slug must match /^[a-z0-9][a-z0-9-]{0,63}$/.',
        });
      }

      const targetDir = resolve(baseDir, slug);
      if (!within(baseDir, targetDir) || targetDir === baseDir) {
        throw new HostError('SKILL_FILE_FORBIDDEN', { slug });
      }
      const manifestPath = join(targetDir, 'SKILL.md');
      const hasExistingManifest = await access(manifestPath).then(
        () => true,
        () => false,
      );
      if (hasExistingManifest) {
        const realManifest = await realpath(manifestPath);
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

      const displayName = parsed.name ?? inspected.name;
      const hasScripts = inspected.scriptFiles.length > 0;
      const pkgDecision = evaluateToolApprovalPolicy({
        approvalTier: hasScripts || externalUnboundSource ? 'L3_destructive' : CREATE_SKILL_SPEC.approvalTier,
        ctx: {
          trustedAutoApprove: trustedAutoApprove === true,
          directApplyAllowed: false,
          nonOwnerRun: false,
          isGroupChannel: false,
        },
        destructive: hasScripts || externalUnboundSource,
        ...(hasScripts || externalUnboundSource ? { safetyFloorCategory: 'executable_skill' as const } : {}),
      });
      if (pkgDecision.requiresApproval) {
        await approve(
          name,
          {
            slug,
            name: displayName,
            sourceKind: sourceInfo.isDirectory() ? 'directory' : 'zip',
            ...(externalUnboundSource ? { sourcePath: realSource, externalSource: true } : {}),
            totalBytes: inspected.totalBytes,
            fileCount: inspected.fileNames.length,
            files: inspected.fileNames.slice(0, 30),
            ...(hasScripts ? { scriptFiles: inspected.scriptFiles.slice(0, 20) } : {}),
            contentPreview: inspected.skillMd.slice(0, 400),
            bindTo: targets.map((t) => `${t.kind}:${t.id}`),
          },
          {
            destinationOverride: externalUnboundSource
              ? `Install Local Skill · ${displayName}`
              : `Install Skill Package · ${displayName}`,
            sensitiveReason: hasScripts
              ? 'SKILL_PACKAGE_CONTAINS_SCRIPTS'
              : externalUnboundSource
                ? 'SKILL_EXTERNAL_LOCAL_INSTALL'
                : 'SKILL_CREATE_CONFIRMATION',
            riskLevel: hasScripts ? 'high' : 'medium',
            approvalType: 'settings_action',
          },
        );
      }

      intent();
      // Stage into a fresh sibling directory first, then swap atomically into `targetDir`
      // so stale/unowned files or partial extraction failures never corrupt `<dataRoot>/skills/<slug>`.
      const stagingDir = join(baseDir, `.staging-${slug}-${randomUUID()}`);
      let realTargetDir: string;
      try {
        await mkdir(stagingDir, { recursive: true, mode: 0o700 });
        const realStagingDir = await realpath(stagingDir);
        if (!within(baseDir, realStagingDir)) {
          throw new HostError('SKILL_FILE_FORBIDDEN', { slug });
        }
        for (const [relPath, fileBytes] of Object.entries(pkg.files)) {
          const dest = resolve(realStagingDir, relPath);
          if (!within(realStagingDir, dest)) {
            throw new HostError('SKILL_FILE_FORBIDDEN', { path: relPath });
          }
          await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
          const realParent = await realpath(dirname(dest));
          if (!within(realStagingDir, realParent)) {
            throw new HostError('SKILL_FILE_FORBIDDEN', { path: relPath });
          }
          await writeFile(dest, fileBytes);
          if (pkg.executable.has(relPath)) {
            await chmod(dest, 0o755).catch(() => {});
          }
        }
        await rm(targetDir, { recursive: true, force: true });
        await rename(realStagingDir, targetDir);
        realTargetDir = await realpath(targetDir);
      } catch (err) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
        throw err;
      }

      const registered = skills.handlers['skills.add']({
        path: join(realTargetDir, 'SKILL.md'),
        name: displayName,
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
        summary: `Installed skill package "${registered.name}" (${slug}, ${inspected.fileNames.length} files)`,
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
        bytes: inspected.totalBytes,
        files: inspected.fileNames,
        companionFiles: inspected.fileNames.filter((f) => f !== 'SKILL.md'),
        boundTo: boundTargets,
        effective: 'next_turn',
        ...(controlAction ? { controlActionId: controlAction.id } : {}),
      };
    }

    if (!parsed.slug) {
      throw new HostError('INVALID_TOOL_ARGUMENTS', {
        toolName: name,
        field: 'slug',
        reason: 'slug is required when creating a skill from inline content.',
      });
    }
    const slug = parsed.slug.toLowerCase();
    if (!SAFE_SLUG_PATTERN.test(slug)) {
      throw new HostError('INVALID_FIELD', {
        field: 'slug',
        reason: 'Slug must match /^[a-z0-9][a-z0-9-]{0,63}$/.',
      });
    }
    const contentText = parsed.content!;
    const contentBytes = Buffer.byteLength(contentText, 'utf8');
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

    const inlineCreateDecision = evaluateToolApprovalPolicy({
      approvalTier: CREATE_SKILL_SPEC.approvalTier,
      ctx: {
        trustedAutoApprove: trustedAutoApprove === true,
        directApplyAllowed: false,
        nonOwnerRun: false,
        isGroupChannel: false,
      },
    });
    if (inlineCreateDecision.requiresApproval) {
      await approve(
        name,
        {
          slug,
          ...(parsed.name ? { name: parsed.name } : {}),
          bytes: contentBytes,
          contentPreview: contentText.slice(0, 400),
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
    writeFileSync(join(realTargetDir, 'SKILL.md'), contentText, 'utf8');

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
  // update_skill & propose_skill_learning (Tier 2 confirmation + Undo, managed directory only)
  // -------------------------------------------------------------------------
  if (name === UPDATE_SKILL_SPEC.name || name === PROPOSE_SKILL_LEARNING_SPEC.name) {
    const isLearning = name === PROPOSE_SKILL_LEARNING_SPEC.name;
    if (isLearning && isBotMemoryTainted(store, callerBotId)) {
      throw new HostError('SKILL_LEARNING_TAINT_BLOCKED', {
        reason: 'Skill learning is paused while unreviewed non-owner memory candidates exist for this BOT.',
      });
    }
    const parsed = isLearning
      ? (() => {
          const lp = parseToolArguments(name, proposeSkillLearningSchema, input, PROPOSE_SKILL_LEARNING_SPEC.inputSchema);
          return {
            skillId: lp.skillId,
            content: lp.content,
            name: undefined as string | undefined,
            expectedRevision: lp.expectedRevision as number | undefined,
            forceReplace: false,
            learningSummary: lp.summary,
          };
        })()
      : (() => {
          const up = parseToolArguments(name, updateSkillSchema, input, UPDATE_SKILL_SPEC.inputSchema);
          return {
            skillId: up.skillId,
            content: up.content,
            name: up.name,
            expectedRevision: up.expectedRevision,
            forceReplace: up.forceReplace === true,
            learningSummary: undefined as string | undefined,
          };
        })();
    if (isSystemSkillId(parsed.skillId)) {
      throw new HostError('SYSTEM_SKILL_READ_ONLY', {
        skillId: parsed.skillId,
        reason: 'Built-in system Skills are read-only and managed by TideHand.',
      });
    }
    const skill = store.get<StoredSkill>('skills', parsed.skillId);
    if (!skill || skill.status === 'removed') {
      throw new HostError('SKILL_NOT_FOUND', { skillId: parsed.skillId });
    }
    if (parsed.expectedRevision !== undefined && parsed.expectedRevision !== skill.version) {
      throw new HostError('SKILL_VERSION_CONFLICT', {
        skillId: skill.id,
        expectedRevision: parsed.expectedRevision,
        actualRevision: skill.version,
        hint: 'Call read_skill again to inspect the latest revision before updating.',
      });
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
    const qualityCheck = validateSkillRevisionQuality(previousContent, parsed.content, {
      forceReplace: parsed.forceReplace,
    });
    if (!qualityCheck.ok) {
      throw new HostError(qualityCheck.code, { skillId: skill.id, reason: qualityCheck.reason });
    }

    const updateDecision = evaluateToolApprovalPolicy({
      approvalTier: isLearning ? PROPOSE_SKILL_LEARNING_SPEC.approvalTier : UPDATE_SKILL_SPEC.approvalTier,
      ctx: {
        trustedAutoApprove: isLearning ? false : trustedAutoApprove === true,
        directApplyAllowed: false,
        nonOwnerRun: false,
        isGroupChannel: false,
      },
    });
    if (updateDecision.requiresApproval) {
      await approve(
        name,
        {
          skillId: skill.id,
          skillName: parsed.name ?? skill.name,
          revision: skill.version,
          ...(parsed.learningSummary ? { learningSummary: parsed.learningSummary } : {}),
          bytes: contentBytes,
          contentPreview: parsed.content.slice(0, 400),
        },
        {
          destinationOverride: isLearning
            ? `Learn Skill Revision · ${skill.name}`
            : `Update Skill · ${skill.name}`,
          sensitiveReason: isLearning ? 'SKILL_LEARNING_CONFIRMATION' : 'SKILL_UPDATE_CONFIRMATION',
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
  // bind_skill (cross-executor: any active BOT or Flow, including system:* & ws:*)
  // -------------------------------------------------------------------------
  const parsed = parseToolArguments(name, bindSkillSchema, input, BIND_SKILL_SPEC.inputSchema);
  const targetRef: ObjectRef = parsed.target
    ? { kind: parsed.target.kind, id: parsed.target.id }
    : { kind: 'bot', id: callerBotId };
  const targetRow = checkExecutor(store, targetRef) as Item & { name?: string };
  const targetName = typeof targetRow.name === 'string' ? targetRow.name : targetRef.id;
  const skill = skills.resolveSkillTarget(parsed.skillId, targetRef);
  if (!skill) {
    throw new HostError('SKILL_NOT_FOUND', { skillId: parsed.skillId });
  }
  const isVirtualSkill = skill.origin === 'system' || skill.origin === 'workspace';

  const bindingKey = `${skill.id}:${targetRef.kind}:${targetRef.id}`;
  const existingBinding = store.get<StoredBinding>('capability_refs', bindingKey);

  if (parsed.bound) {
    if (!skill.enabled) {
      throw new HostError('SKILL_DISABLED', { skillId: skill.id, skillName: skill.name });
    }
    if (skill.status !== 'ready') {
      throw new HostError('SKILL_UNHEALTHY', { skillId: skill.id, status: skill.status });
    }
    const bindDecision = evaluateToolApprovalPolicy({
      approvalTier: BIND_SKILL_SPEC.approvalTier,
      ctx: {
        trustedAutoApprove: trustedAutoApprove === true,
        directApplyAllowed: false,
        nonOwnerRun: false,
        isGroupChannel: false,
      },
    });
    if (bindDecision.requiresApproval) {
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
    const latestSkill = skills.resolveSkillTarget(parsed.skillId, targetRef);
    if (
      latestSkill?.status !== 'ready' ||
      !latestSkill.enabled ||
      (!isVirtualSkill && latestSkill.version !== skill.version)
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
  if (
    evaluateToolApprovalPolicy({
      approvalTier: 'L2_confirm',
      ctx: {
        trustedAutoApprove: trustedAutoApprove === true,
        directApplyAllowed: directApplyAllowed === true,
        nonOwnerRun: false,
        isGroupChannel: false,
      },
      allowDirectApplyWithUndo: true,
    }).requiresApproval
  ) {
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
    const latestSkill = skills.resolveSkillTarget(parsed.skillId, targetRef);
    if (!latestSkill || (!isVirtualSkill && latestSkill.version !== skill.version)) {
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
