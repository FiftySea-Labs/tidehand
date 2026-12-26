import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { HostError, type Data, type Execution, type Item, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { listManagedSkillsBaseDirs } from '../policy/storage-layout';
import { evaluateToolApprovalPolicy } from '../tools/approval-middleware';
import type { ToolApprovalOptions } from '../tools/types';
import { digest } from './common';
import type { ControlActions } from './control-actions';
import { isBotMemoryTainted } from './settings-tools/guards';
import { assertCreateSkillNoSecrets } from './skill-learning-tools';
import { searchSkillRegistry } from './skill-registry';
import { fetchRemoteSkillPackage } from './skill-remote-package';
import type { createSkills } from './skills';
import {
  defineBuiltinTool,
  MAX_LIFECYCLE_INPUT_CHARS,
  parseToolArguments,
  type BuiltinToolSpec,
} from './tool-registry';
import { isExternalGroupChannel, isInteractiveBotMessage } from './trusted-policy';

const searchSkillRegistrySchema = z
  .object({
    query: z.string().trim().min(1).max(120),
    source: z.enum(['all', 'skills.sh', 'clawhub', 'curated']).optional(),
    limit: z.number().int().min(1).max(20).optional(),
  })
  .strict();

const installSkillSchema = z
  .object({
    sourceKind: z.enum(['github', 'skills.sh', 'clawhub', 'curated']),
    source: z.string().trim().min(1).max(500),
    skillId: z.string().trim().min(1).max(120).optional(),
    slug: z.string().trim().min(1).max(120).optional(),
    name: z.string().trim().min(1).max(120).optional(),
    bindToCurrentBot: z.boolean().optional(),
    overwrite: z.boolean().optional(),
  })
  .strict();

export const SEARCH_SKILL_REGISTRY_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'search_skill_registry',
  domain: 'settings',
  description:
    'Search remote Skill registries (skills.sh, ClawHub, and curated catalog) by keyword before proposing an install.',
  guidance: 'Call search_skill_registry first to discover candidate remote Skills, then call install_skill.',
  searchAlias: 'search_skill_registry find_skill skill_market remote_skill_catalog',
  schema: searchSkillRegistrySchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const INSTALL_SKILL_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'install_skill',
  domain: 'settings',
  description:
    'Install a complete remote Skill package (SKILL.md plus scripts, references, and assets) from GitHub or a Skill registry (skills.sh / ClawHub / curated) with pre-flight inspection, mandatory owner confirmation, and one-click Undo.',
  guidance:
    'Prefer search_skill_registry first for registry slugs, or pass sourceKind="github" with an owner/repo or GitHub URL. Pass overwrite=true only when explicitly upgrading or replacing an existing managed Skill.',
  searchAlias: 'install_skill install_remote_skill github_skill registry_skill',
  schema: installSkillSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
  maxInputChars: MAX_LIFECYCLE_INPUT_CHARS,
});

export const SKILL_REMOTE_TOOL_SPECS: readonly BuiltinToolSpec[] = [SEARCH_SKILL_REGISTRY_SPEC, INSTALL_SKILL_SPEC];

export const SKILL_REMOTE_TOOL_NAMES = new Set(SKILL_REMOTE_TOOL_SPECS.map((spec) => spec.name));

export interface ExecuteSkillRemoteToolDeps {
  store?: Store;
  dataRoot?: string;
  execution: Execution;
  name: string;
  input: Data;
  intent: () => void;
  nonOwnerRun: boolean;
  directApplyAllowed: boolean;
  trustedAutoApprove: boolean;
  redactSecret?: (text: string) => string;
  skills?: ReturnType<typeof createSkills>;
  fetchImpl?: typeof fetch;
  approve: (toolName: string, previewPayload: Data, options?: ToolApprovalOptions) => Promise<void>;
  recordControlAction?: (entry: Parameters<ControlActions['record']>[0]) => ReturnType<ControlActions['record']>;
}

function assertInteractiveOwnerBot(execution: Execution, nonOwnerRun: boolean, toolName: string): string {
  const isGroupChannel = isExternalGroupChannel(execution.run);
  const isNativeGroupChat =
    execution.run.request.trigger === 'group_message' || execution.run.request.origin?.isGroupChat === true;
  if (
    nonOwnerRun ||
    isGroupChannel ||
    isNativeGroupChat ||
    execution.run.request.executor.kind !== 'bot' ||
    !isInteractiveBotMessage(execution.run)
  ) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName });
  }
  return execution.run.request.executor.id;
}

function findExistingManagedSkill(
  store: Store | undefined,
  dataRoot: string | undefined,
  slug: string,
): (Item & { name?: string; path?: string; status?: string }) | undefined {
  if (!store || !slug) return undefined;
  const rows = store
    .list<Item & { name?: string; path?: string; status?: string }>(STORE_TABLES.skills)
    .filter((row) => row.status !== 'removed');
  if (dataRoot) {
    for (const skillsBase of listManagedSkillsBaseDirs(dataRoot)) {
      const expectedManifest = join(skillsBase, slug, 'SKILL.md');
      const resolvedTarget = existsSync(expectedManifest) ? realpathSync(expectedManifest) : expectedManifest;
      const hit = rows.find((row) => row.path === resolvedTarget || row.path === expectedManifest);
      if (hit) return hit;
    }
  }
  const suffix = `/skills/${slug}/SKILL.md`;
  return rows.find((row) => typeof row.path === 'string' && row.path.replace(/\\/g, '/').endsWith(suffix));
}

export async function executeSkillRemoteTool(deps: ExecuteSkillRemoteToolDeps): Promise<Data> {
  const { execution, name, input, intent, nonOwnerRun, directApplyAllowed, trustedAutoApprove, skills, approve } = deps;
  if (!skills) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  const callerBotId = assertInteractiveOwnerBot(execution, nonOwnerRun, name);

  if (name === SEARCH_SKILL_REGISTRY_SPEC.name) {
    const parsed = parseToolArguments(name, searchSkillRegistrySchema, input, SEARCH_SKILL_REGISTRY_SPEC.inputSchema);
    intent();
    const res = await searchSkillRegistry({
      query: parsed.query,
      ...(parsed.source ? { source: parsed.source } : {}),
      limit: parsed.limit ?? 8,
      fetchImpl: deps.fetchImpl,
    });
    const rawItems = Array.isArray(res?.entries) ? res.entries : [];
    return {
      query: parsed.query,
      registryStatus: res.source,
      total: rawItems.length,
      items: rawItems.slice(0, parsed.limit ?? 8).map((item) => ({
        sourceKind: item.sourceKind,
        source: item.source,
        ...(item.skillId ? { skillId: item.skillId } : {}),
        slug: item.slug,
        name: item.name,
        description: typeof item.description === 'string' ? item.description.slice(0, 240) : '',
        ...(typeof item.installCount === 'number' ? { installCount: item.installCount } : {}),
      })),
    };
  }

  if (name === INSTALL_SKILL_SPEC.name) {
    const parsed = parseToolArguments(name, installSkillSchema, input, INSTALL_SKILL_SPEC.inputSchema);
    if (deps.store && isBotMemoryTainted(deps.store, callerBotId)) {
      throw new HostError('SETTINGS_MEMORY_TAINTED', {
        toolName: name,
        botId: callerBotId,
        reason:
          'Remote Skill installation is paused for this BOT until unreviewed non-owner memory items are reviewed by the owner.',
      });
    }

    // Pre-flight the complete remote Skill package (SKILL.md + scripts + references + assets)
    // before prompting the owner, pinning `bundleDigest` to eliminate preview-to-install TOCTOU.
    const fetched = await fetchRemoteSkillPackage({
      sourceKind: parsed.sourceKind,
      source: parsed.source,
      ...(parsed.skillId ? { skillId: parsed.skillId } : {}),
      ...(parsed.slug ? { slug: parsed.slug } : {}),
      fetchImpl: deps.fetchImpl,
    });
    const targetSlug = fetched.slug;
    const existing = findExistingManagedSkill(deps.store, deps.dataRoot, targetSlug);
    if (existing && parsed.overwrite !== true) {
      throw new HostError('SKILL_ALREADY_EXISTS', {
        slug: targetSlug,
        skillId: existing.id,
        name: existing.name ?? targetSlug,
        hint: `Skill "${existing.name ?? targetSlug}" already exists at slug "${targetSlug}". Use update_skill({ skillId: "${existing.id}", ... }) or pass overwrite: true to replace it with the remote package.`,
      });
    }

    const contentDigest = digest(fetched.inspected.skillMd);
    const previewName = parsed.name ?? fetched.inspected.name ?? targetSlug;
    assertCreateSkillNoSecrets({
      name: previewName,
      content: fetched.inspected.skillMd,
      contentField: 'sourcePath',
      contentPath: 'SKILL.md',
      binaryFiles: fetched.pkg.files,
      redactSecret: deps.redactSecret,
    });
    const previewUrl = fetched.resolvedUrl;
    const previewExcerpt = fetched.inspected.skillMd.slice(0, 600);
    const companionFilePaths = fetched.inspected.fileNames.filter((file) => file !== 'SKILL.md');
    const scriptFiles = fetched.inspected.scriptFiles;
    const hasScripts = scriptFiles.length > 0;
    const bindToCurrentBot = parsed.bindToCurrentBot !== false;

    const approvalDecision = evaluateToolApprovalPolicy({
      approvalTier: hasScripts ? 'L3_destructive' : INSTALL_SKILL_SPEC.approvalTier,
      ctx: {
        trustedAutoApprove,
        directApplyAllowed,
        nonOwnerRun,
        isGroupChannel: isExternalGroupChannel(execution.run),
      },
      destructive: true,
    });
    // Public remote packages containing executable scripts always require explicit owner confirmation,
    // even under `trusted` mode, matching TideHand's remote supply-chain safety floor.
    const requiresApproval = approvalDecision.requiresApproval || hasScripts;
    if (requiresApproval) {
      await approve(
        name,
        {
          sourceKind: parsed.sourceKind,
          source: parsed.source,
          resolvedUrl: previewUrl,
          slug: targetSlug,
          name: previewName,
          packageKind: fetched.packageKind,
          ...(fetched.sourceVersion ? { sourceVersion: fetched.sourceVersion } : {}),
          fileCount: fetched.inspected.fileNames.length,
          totalBytes: fetched.inspected.totalBytes,
          bundleDigest: fetched.bundleDigest,
          contentDigest,
          ...(previewExcerpt ? { previewExcerpt } : {}),
          ...(companionFilePaths.length > 0 ? { companionFiles: companionFilePaths.slice(0, 30) } : {}),
          ...(hasScripts ? { scriptFiles: scriptFiles.slice(0, 20), scriptCount: scriptFiles.length } : {}),
          ...(fetched.inspected.dependencyHints.length > 0
            ? { dependencyHints: fetched.inspected.dependencyHints }
            : {}),
          ...(parsed.overwrite ? { overwrite: true } : {}),
          bindToCurrentBot,
        },
        {
          destinationOverride: `Install Remote Skill · ${previewName}`,
          sensitiveReason: hasScripts ? 'SKILL_PACKAGE_CONTAINS_SCRIPTS' : 'EXTERNAL_SKILL_INSTALL_REVIEW',
          destructive: approvalDecision.destructive || hasScripts,
          riskLevel: hasScripts ? 'high' : approvalDecision.riskLevel,
          approvalType: 'skill_lifecycle',
          ...(hasScripts ? { nonBypassableOnTrustedUpgrade: true } : {}),
        },
      );
    }

    intent();
    const installed = (
      parsed.sourceKind === 'github'
        ? await skills.handlers['skills.installFromGitHub']!({
            source: parsed.source,
            ...(parsed.name ? { name: parsed.name } : {}),
            expectedBundleDigest: fetched.bundleDigest,
            expectedContentDigest: contentDigest,
            confirmScripts: true,
            overwrite: parsed.overwrite === true,
          })
        : await skills.handlers['skills.installFromRegistry']!({
            sourceKind: parsed.sourceKind,
            source: parsed.source,
            ...(parsed.skillId ? { skillId: parsed.skillId } : {}),
            ...(parsed.slug ? { slug: parsed.slug } : {}),
            ...(parsed.name ? { name: parsed.name } : {}),
            expectedBundleDigest: fetched.bundleDigest,
            expectedContentDigest: contentDigest,
            confirmScripts: true,
            overwrite: parsed.overwrite === true,
          })
    ) as Item & { name: string; version: number; sourceUrl?: string };

    if (bindToCurrentBot) {
      await skills.handlers['skills.bind']?.({
        skillId: installed.id,
        executor: { kind: 'bot', id: callerBotId },
      });
    } else {
      // Skills use opt-out semantics (newly installed skills default to globally enabled),
      // so `bindToCurrentBot: false` explicitly opts out the caller BOT.
      await skills.handlers['skills.unbind']?.({
        skillId: installed.id,
        executor: { kind: 'bot', id: callerBotId },
      });
    }

    // Only record `skill_create` Undo when a brand-new Skill (version 1) was created so
    // Undo can never delete a pre-existing managed Skill.
    const controlAction =
      installed.version === 1
        ? deps.recordControlAction?.({
            runId: execution.run.id,
            botId: callerBotId,
            sessionId:
              typeof execution.run.request.target.sessionId === 'string'
                ? execution.run.request.target.sessionId
                : undefined,
            kind: 'skill_create',
            targetId: installed.id,
            targetName: installed.name,
            summary: `Installed remote Skill "${installed.name}" (${parsed.sourceKind}, ${fetched.inspected.fileNames.length} files)`,
            settingsPath: 'settings/skills',
            targetRoute: 'settings/skills',
            beforeSnapshot: { existed: false },
            afterSnapshot: { existed: true, skillId: installed.id, version: installed.version },
            afterVersion: installed.version,
          })
        : undefined;

    return {
      installed: true,
      updatedSelf: bindToCurrentBot,
      skillId: installed.id,
      name: installed.name,
      slug: targetSlug,
      sourceKind: parsed.sourceKind,
      packageKind: fetched.packageKind,
      ...(fetched.sourceVersion ? { sourceVersion: fetched.sourceVersion } : {}),
      fileCount: fetched.inspected.fileNames.length,
      totalBytes: fetched.inspected.totalBytes,
      contentDigest,
      bundleDigest: fetched.bundleDigest,
      ...(companionFilePaths.length > 0 ? { companionFiles: companionFilePaths.slice(0, 60) } : {}),
      ...(hasScripts ? { scriptFiles: scriptFiles.slice(0, 40) } : {}),
      ...(fetched.inspected.dependencyHints.length > 0 ? { dependencyHints: fetched.inspected.dependencyHints } : {}),
      ...(installed.sourceUrl ? { sourceUrl: installed.sourceUrl } : {}),
      ...(controlAction ? { controlActionId: controlAction.id } : {}),
    };
  }

  throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
}
