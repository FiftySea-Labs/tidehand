import { z } from 'zod';
import { HostError, type Data, type Execution, type Item } from '../../shared/host';
import { evaluateToolApprovalPolicy } from '../tools/approval-middleware';
import type { ToolApprovalOptions } from '../tools/types';
import type { ControlActions } from './control-actions';
import { fetchRemoteSkillPreview, searchSkillRegistry } from './skill-registry';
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
    source: z.enum(['all', 'skills.sh', 'clawhub']).optional(),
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
    'Install a remote Skill from GitHub or a Skill registry (skills.sh / ClawHub / curated) with pre-flight preview, mandatory owner confirmation, and one-click Undo.',
  guidance:
    'Prefer search_skill_registry first for registry slugs, or pass sourceKind="github" with an owner/repo or GitHub URL.',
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
  execution: Execution;
  name: string;
  input: Data;
  intent: () => void;
  nonOwnerRun: boolean;
  directApplyAllowed: boolean;
  trustedAutoApprove: boolean;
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
    let previewName = parsed.name ?? parsed.slug ?? parsed.skillId ?? parsed.source;
    let previewUrl: string | undefined;
    let previewExcerpt = '';

    // Pre-flight remote preview when available so the owner inspects the actual manifest before approval.
    if (parsed.sourceKind !== 'github') {
      const preview = await fetchRemoteSkillPreview({
        sourceKind: parsed.sourceKind,
        source: parsed.source,
        ...(parsed.skillId ? { skillId: parsed.skillId } : {}),
        ...(parsed.slug ? { slug: parsed.slug } : {}),
        fetchImpl: deps.fetchImpl,
      });
      if (preview?.slug && !parsed.name) previewName = preview.slug;
      previewUrl = preview?.resolvedUrl;
      previewExcerpt = typeof preview?.content === 'string' ? preview.content.slice(0, 600) : '';
    }

    // All external remote Skill installs belong to the narrow safety floor and ALWAYS require
    // explicit owner confirmation, even under `trusted` mode.
    const approvalDecision = evaluateToolApprovalPolicy({
      approvalTier: INSTALL_SKILL_SPEC.approvalTier,
      ctx: {
        trustedAutoApprove,
        directApplyAllowed,
        nonOwnerRun,
        isGroupChannel: isExternalGroupChannel(execution.run),
      },
      safetyFloorCategory: 'executable_skill',
    });
    if (approvalDecision.requiresApproval) {
      await approve(
        name,
        {
          sourceKind: parsed.sourceKind,
          source: parsed.source,
          ...(previewUrl ? { resolvedUrl: previewUrl } : {}),
          name: previewName,
          ...(previewExcerpt ? { previewExcerpt } : {}),
          bindToCurrentBot: parsed.bindToCurrentBot !== false,
        },
        {
          destinationOverride: `Install Remote Skill · ${previewName}`,
          sensitiveReason: 'EXTERNAL_SKILL_INSTALL_REVIEW',
          destructive: approvalDecision.destructive,
          riskLevel: approvalDecision.riskLevel,
          approvalType: 'skill_lifecycle',
        },
      );
    }

    intent();
    const installed = (
      parsed.sourceKind === 'github'
        ? await skills.handlers['skills.installFromGitHub']!({
            source: parsed.source,
            ...(parsed.name ? { name: parsed.name } : {}),
          })
        : await skills.handlers['skills.installFromRegistry']!({
            sourceKind: parsed.sourceKind,
            source: parsed.source,
            ...(parsed.skillId ? { skillId: parsed.skillId } : {}),
            ...(parsed.slug ? { slug: parsed.slug } : {}),
            ...(parsed.name ? { name: parsed.name } : {}),
          })
    ) as Item & { name: string; version: number; sourceUrl?: string };

    if (parsed.bindToCurrentBot !== false) {
      skills.handlers['skills.bind']?.({
        skillId: installed.id,
        executor: { kind: 'bot', id: callerBotId },
      });
    }

    const controlAction = deps.recordControlAction?.({
      runId: execution.run.id,
      botId: callerBotId,
      sessionId:
        typeof execution.run.request.target.sessionId === 'string' ? execution.run.request.target.sessionId : undefined,
      kind: 'skill_create',
      targetId: installed.id,
      targetName: installed.name,
      summary: `Installed remote Skill "${installed.name}" (${parsed.sourceKind})`,
      settingsPath: 'settings/skills',
      targetRoute: 'settings/skills',
      beforeSnapshot: { existed: false },
      afterSnapshot: { existed: true, skillId: installed.id, version: installed.version },
      afterVersion: installed.version,
    });

    return {
      installed: true,
      updatedSelf: true,
      skillId: installed.id,
      name: installed.name,
      sourceKind: parsed.sourceKind,
      ...(installed.sourceUrl ? { sourceUrl: installed.sourceUrl } : {}),
      ...(controlAction ? { controlActionId: controlAction.id } : {}),
    };
  }

  throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
}
