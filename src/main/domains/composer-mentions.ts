/**
 * Unified `@` composer mention catalog and prompt context resolver (Batch 1).
 *
 * Powers both Desktop and Mobile over the exact same RPC (`composer.mentionCatalog`)
 * and resolves all 7 mention kinds (`bot`, `all`, `file`, `dir`, `skill`, `flow`, `session`)
 * under M18 Host ACL policies and workspace sandbox boundaries without ever exposing
 * raw host filesystem paths to remote clients.
 */

import {
  collectUniqueContextRefs,
  renderMentionDisplayText,
  type MentionCandidate,
  type StructuredContextRef,
} from '@tidehand/composer-kit';
import type { Data, Handlers, Item, ObjectRef, Run, Store } from '../../shared/host';
import type { ProjectRecord } from '../../shared/projects';
import { STORE_TABLES } from '../../shared/store-tables';
import { isSessionVisibleForActiveProject } from '../policy/project-privacy';
import { findProjectForExecutor, isPathInExcludedSubdir, isProjectMetadataRelPath } from '../policy/project-scope';
import {
  canAccessSession,
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getFlowGrantMode,
  getGroupGrantMode,
  getProjectExcludedSubdirs,
  getProjectGrantMode,
  isBotReadable,
  isGroupReadable,
  isOwnerPolicy,
  isProjectReadable,
  OWNER_PRINCIPAL_ID,
  type RemoteAclStore,
} from '../remote/acl';
import { sanitizeSkillMetadataText } from '../skills/frontmatter';
import { MAX_MENTIONED_SKILL_INLINE_CHARS } from '../skills/limits';
import { integer, optionalText } from './common';
import { escapeXmlText, frameUntrustedWorkspaceSkill } from './skills';

const MAX_CONTEXT_BUDGET_CHARS = 28_000;
const MAX_SESSION_EXCERPT_CHARS = 3_600;

/**
 * Strips newlines, collapses whitespace, and bounds length for public BOT
 * summaries (F14 prompt isolation: never fall back to private `bot.role`).
 */
function sanitizePublicBotSummary(raw: string | undefined, maxChars: number): string {
  if (typeof raw !== 'string') return '';
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars - 1)}…` : collapsed;
}

type WorkspaceFilesBridge = {
  listMentionEntries(
    botId: string,
    query?: string,
    maxEntries?: number,
    principalId?: string,
    overrideProjectRoot?: { projectId: string; rootPath: string },
  ): Promise<{
    hasWorkspace: boolean;
    truncated: boolean;
    items: Array<{ kind: 'file' | 'dir'; relPath: string; name: string; size?: number }>;
  }>;
  readMentionTarget(
    botId: string,
    kind: 'file' | 'dir',
    relPath: string,
    maxInlineBytes?: number,
    principalId?: string,
    overrideProjectRoot?: { projectId: string; rootPath: string },
  ): Promise<
    | { kind: 'file'; displayPath: string; bytes: number; excerpt?: string; truncated?: boolean; binary?: boolean }
    | { kind: 'dir'; displayPath: string; entries: string[]; truncated: boolean }
    | undefined
  >;
};

type SkillsBridge = {
  readActiveSkillContent(
    skillId: string,
    executor?: ObjectRef,
  ): { id: string; name: string; content: string; files?: string[]; origin?: string } | undefined;
  activeWorkspaceSkillsFor?(
    executor: ObjectRef,
  ): Array<{ id: string; name: string; description?: string; sourceLabel: string; updatedAt: number }>;
  isOptedOut?(executor: ObjectRef, skillId: string): boolean;
};

type BotRow = Item & {
  name: string;
  role?: string;
  summary?: string;
  workspacePath?: string;
  archived?: boolean;
  updatedAt?: number;
};

type FlowRow = Item & {
  name: string;
  goal?: string;
  inputs?: Array<{ name?: string; label?: string; required?: boolean }>;
  archived?: boolean;
  updatedAt?: number;
};

type SkillRow = Item & {
  name: string;
  enabled?: boolean;
  status?: string;
  updatedAt?: number;
};

type SkillBindingRow = Item & {
  skillId: string;
  executor?: { kind?: string; id?: string };
};

type BotSessionRow = Item & {
  botId: string;
  projectId?: string;
  title: string;
  purpose?: string;
  archived?: boolean;
  updatedAt?: number;
  ownerPrincipalId?: string;
  visibility?: 'private' | 'shared';
};

type MessageRow = Item & {
  botId: string;
  sessionId: string;
  seq: number;
  role: 'user' | 'assistant' | 'system';
  text: string;
  kind?: string;
};

type GroupChatRow = Item & {
  name: string;
  memberBotIds: string[];
  leadBotId: string;
  archived?: boolean;
};

function neutralizeContextFence(raw: string): string {
  return raw.replace(
    /<\/(referenced-context|mentioned-skill|mentioned-file|mentioned-dir|mentioned-flow|mentioned-session|mentioned-bots)>/gi,
    '</\u200B$1>',
  );
}

function resolvePrincipalId(input: Data): string {
  const origin =
    input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
      ? (input.origin as Data)
      : undefined;
  const fromOrigin = typeof origin?.principalId === 'string' ? origin.principalId.trim() : '';
  if (fromOrigin) return fromOrigin;
  const explicit = optionalText(input.principalId, 'principalId', 128);
  return explicit || OWNER_PRINCIPAL_ID;
}

export function createComposerMentions(
  store: Store,
  deps: {
    workspaceFiles: WorkspaceFilesBridge;
    skills: SkillsBridge;
    aclStore?: RemoteAclStore;
  },
) {
  function resolvePolicy(principalId: string) {
    if (!principalId || principalId === OWNER_PRINCIPAL_ID || !deps.aclStore) return undefined;
    const policy = deps.aclStore.resolvePolicy(principalId);
    return isOwnerPolicy(policy) ? undefined : policy;
  }

  function resolveAuthorizedProject(
    projectId: string | undefined,
    policy: ReturnType<typeof resolvePolicy>,
    botId?: string,
    groupChatId?: string,
  ): ProjectRecord | undefined {
    if (!projectId) return undefined;
    const project = store.get<ProjectRecord>(STORE_TABLES.projects, projectId);
    if (!project || project.archived) return undefined;
    if (policy && !isProjectReadable(getProjectGrantMode(policy, project.id))) return undefined;
    const boundToBot = Boolean(botId) && (project.leadBotId === botId || (project.memberBotIds ?? []).includes(botId!));
    const boundToGroup = Boolean(groupChatId) && (project.groupChatIds ?? []).includes(groupChatId!);
    if (!boundToBot && !boundToGroup) return undefined;
    return project;
  }

  const handlers: Handlers = {
    'composer.mentionCatalog': async (input) => {
      const botId = optionalText(input.botId, 'botId', 200);
      const groupChatId = optionalText(input.groupChatId, 'groupChatId', 200);
      const projectId = optionalText(input.projectId, 'projectId', 200);
      const query = optionalText(input.query, 'query', 120) ?? '';
      const fileLimit = input.fileLimit === undefined ? 500 : integer(input.fileLimit, 'fileLimit', 20, 1200);
      const principalId = resolvePrincipalId(input);
      const policy = resolvePolicy(principalId);

      const items: MentionCandidate[] = [];
      let workspaceBotId = botId;
      let hasWorkspace = false;
      let truncatedFiles = false;

      // 1. Group Chat members & @all (when in group context).
      let groupMemberSet = new Set<string>();
      let groupLeadBotId: string | undefined;
      if (groupChatId) {
        const gc = store.get<GroupChatRow>(STORE_TABLES.group_chats, groupChatId);
        if (gc && !gc.archived) {
          if (!policy || isGroupReadable(getGroupGrantMode(policy, groupChatId))) {
            const authorizedMemberIds = policy
              ? filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false)
              : (gc.memberBotIds ?? []);
            groupMemberSet = new Set(authorizedMemberIds);
            groupLeadBotId = gc.leadBotId;
            if (!workspaceBotId) {
              workspaceBotId = gc.leadBotId && groupMemberSet.has(gc.leadBotId) ? gc.leadBotId : authorizedMemberIds[0];
            }
            if (authorizedMemberIds.length > 0) {
              items.push({
                kind: 'all',
                id: '__all__',
                label: 'all',
                subtitle: String(authorizedMemberIds.length),
                groupMember: true,
              });
            }
          }
        }
      }

      // 2. Workspace files & directories (sandboxed relative paths only).
      // Authorized project-scoped chats may browse their project root even when global workspaceBrowseAndDiff is false.
      const allowGlobalWorkspace = !policy || policy.capabilities.workspaceBrowseAndDiff;
      if (workspaceBotId) {
        const canReadBot = !policy || isBotReadable(getBotGrantMode(policy, workspaceBotId));
        const explicitProject = projectId
          ? resolveAuthorizedProject(projectId, policy, workspaceBotId, groupChatId)
          : undefined;
        if (canReadBot && (explicitProject || (!projectId && allowGlobalWorkspace))) {
          const linkedProject =
            explicitProject ??
            (groupChatId ? findProjectForExecutor(store, 'group', groupChatId) : undefined) ??
            findProjectForExecutor(store, 'bot', workspaceBotId);
          const excludedSubdirs = policy && linkedProject ? getProjectExcludedSubdirs(policy, linkedProject.id) : [];
          const ws = await deps.workspaceFiles.listMentionEntries(
            workspaceBotId,
            query,
            fileLimit,
            principalId,
            explicitProject ? { projectId: explicitProject.id, rootPath: explicitProject.rootPath } : undefined,
          );
          hasWorkspace = ws.hasWorkspace;
          truncatedFiles = ws.truncated;
          for (const entry of ws.items) {
            if (explicitProject && isProjectMetadataRelPath(entry.relPath)) continue;
            if (
              linkedProject &&
              excludedSubdirs.length > 0 &&
              isPathInExcludedSubdir(linkedProject.rootPath, entry.relPath, excludedSubdirs)
            ) {
              continue;
            }
            items.push({
              kind: entry.kind,
              id: entry.relPath,
              label: entry.kind === 'dir' ? `${entry.name}/` : entry.name,
              subtitle: entry.relPath,
              relPath: entry.relPath,
              ...(entry.size !== undefined ? { size: entry.size } : {}),
            });
          }
        }
      }

      // 3. Active readable BOTs (excluding current 1:1 BOT; highlighting group members in group chat).
      for (const bot of store.list<BotRow>(STORE_TABLES.bots)) {
        if (bot.archived) continue;
        if (botId && bot.id === botId) continue;
        if (policy && !isBotReadable(getBotGrantMode(policy, bot.id))) continue;
        const isMember = groupMemberSet.has(bot.id);
        if (groupChatId && !isMember) continue;
        items.push({
          kind: 'bot',
          id: bot.id,
          label: bot.name,
          subtitle: sanitizePublicBotSummary(bot.summary, 200),
          updatedAt: bot.updatedAt,
          ...(isMember ? { groupMember: true } : {}),
          ...(groupLeadBotId && bot.id === groupLeadBotId ? { lead: true } : {}),
        });
      }

      // 4. Ready enabled local & workspace Skills (SEC-03: strictly hidden from non-owner principals).
      if (!policy) {
        const boundSkillIds = new Set<string>();
        const skillScopeBotIds = new Set<string>();
        if (botId) {
          skillScopeBotIds.add(botId);
        } else if (groupChatId) {
          for (const memberId of groupMemberSet) {
            skillScopeBotIds.add(memberId);
          }
        }
        if (skillScopeBotIds.size > 0) {
          for (const binding of store.list<SkillBindingRow>(STORE_TABLES.capability_refs)) {
            if (binding.executor?.kind === 'bot' && binding.executor?.id && skillScopeBotIds.has(binding.executor.id)) {
              boundSkillIds.add(binding.skillId);
            }
          }
        }
        if (botId && deps.skills.activeWorkspaceSkillsFor) {
          const wsSkills = deps.skills.activeWorkspaceSkillsFor({ kind: 'bot', id: botId });
          for (const wsSkill of wsSkills) {
            items.push({
              kind: 'skill',
              id: wsSkill.id,
              label: wsSkill.name,
              subtitle: wsSkill.description ? `workspace · ${wsSkill.description}` : 'workspace',
              bound: true,
              updatedAt: wsSkill.updatedAt,
            });
          }
        }
        const primaryBotRef: ObjectRef | undefined = botId ? { kind: 'bot', id: botId } : undefined;
        for (const skill of store.list<SkillRow>(STORE_TABLES.skills)) {
          if (!skill.enabled || skill.status !== 'ready') continue;
          if (primaryBotRef && deps.skills.isOptedOut?.(primaryBotRef, skill.id)) continue;
          const skillDesc = (skill as SkillRow & { description?: string }).description;
          items.push({
            kind: 'skill',
            id: skill.id,
            label: skill.name,
            subtitle: skillDesc || (boundSkillIds.has(skill.id) ? 'bound' : 'on-demand'),
            bound: boundSkillIds.has(skill.id),
            updatedAt: skill.updatedAt,
          });
        }
      }

      // 5. Active readable Flows with latest run status.
      const latestRunByFlow = new Map<string, Run>();
      for (const run of store.list<Run>(STORE_TABLES.runs)) {
        if (run.request.executor.kind !== 'flow') continue;
        const fid = run.request.executor.id;
        const prev = latestRunByFlow.get(fid);
        if (!prev || (run.createdAt ?? 0) > (prev.createdAt ?? 0)) {
          latestRunByFlow.set(fid, run);
        }
      }
      for (const flow of store.list<FlowRow>(STORE_TABLES.flows)) {
        if (flow.archived) continue;
        if (policy && getFlowGrantMode(policy, flow.id) === 'none') continue;
        const latest = latestRunByFlow.get(flow.id);
        items.push({
          kind: 'flow',
          id: flow.id,
          label: flow.name,
          subtitle: flow.goal || '',
          statusLabel: latest?.status,
          updatedAt: flow.updatedAt,
        });
      }

      // 6. Recent active sibling chat sessions (1:1 BOT context only).
      if (botId) {
        const botMode = policy ? getBotGrantMode(policy, botId) : 'chat_shared';
        const recentSessions = store
          .list<BotSessionRow>(STORE_TABLES.bot_sessions)
          .filter((s) => {
            if (s.botId !== botId || s.archived) return false;
            if (s.purpose && s.purpose !== 'chat') return false;
            if (!isSessionVisibleForActiveProject(store, s, projectId)) return false;
            if (policy && !canAccessSession(policy, botMode, s, { store, botId })) return false;
            return true;
          })
          .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
          .slice(0, 20);
        for (const sess of recentSessions) {
          items.push({
            kind: 'session',
            id: sess.id,
            label: sess.title || sess.id,
            updatedAt: sess.updatedAt,
          });
        }
      }

      return {
        hasWorkspace,
        truncatedFiles,
        items,
      };
    },
  };

  /**
   * Resolves all `@[Label](kind:id)` mentions + explicit tray `contextRefs` on a user turn
   * into a bounded, injection-safe `<referenced-context>` prompt block for LLM consumption.
   */
  async function resolveContextMentions(params: {
    botId: string;
    groupChatId?: string;
    projectId?: string;
    isGroupChat?: boolean;
    rawText: string;
    contextRefs?: readonly StructuredContextRef[];
    principalId?: string;
    nonOwnerRun?: boolean;
    nonOwnerChannelDm?: boolean;
    isExternalGroupChannel?: boolean;
    alreadyBoundSkillIds?: ReadonlySet<string>;
  }): Promise<string> {
    const refs = collectUniqueContextRefs(params.rawText, params.contextRefs ?? []);
    if (refs.length === 0) return '';

    const policy = resolvePolicy(params.principalId ?? OWNER_PRINCIPAL_ID);
    const isNonOwner = Boolean(params.nonOwnerRun || params.nonOwnerChannelDm || policy);
    const blockAllHostPrivateContext = Boolean(params.nonOwnerChannelDm || (params.nonOwnerRun && !policy));
    const allowWorkspace =
      !blockAllHostPrivateContext &&
      !params.isExternalGroupChannel &&
      (!policy || policy.capabilities.workspaceBrowseAndDiff);

    // For group chats, resolve workspace files from the same authorized catalog source bot
    // (lead BOT when authorized, else first authorized member) so every member reads the exact file picked.
    let fileSourceBotId = params.botId;
    if (params.isGroupChat && params.groupChatId) {
      const gc = store.get<GroupChatRow>(STORE_TABLES.group_chats, params.groupChatId);
      if (gc && !gc.archived && (!policy || isGroupReadable(getGroupGrantMode(policy, params.groupChatId)))) {
        const authorizedMemberIds = policy
          ? filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false)
          : (gc.memberBotIds ?? []);
        const authSet = new Set(authorizedMemberIds);
        const resolved =
          gc.leadBotId && authSet.has(gc.leadBotId) ? gc.leadBotId : (authorizedMemberIds[0] ?? params.botId);
        if (resolved) fileSourceBotId = resolved;
      }
    }
    const canReadFileSourceBot = !policy || isBotReadable(getBotGrantMode(policy, fileSourceBotId));

    const blocks: string[] = [];
    let remainingBudget = MAX_CONTEXT_BUDGET_CHARS;
    let remainingSkillBudget = MAX_MENTIONED_SKILL_INLINE_CHARS;

    const pushBlock = (block: string) => {
      if (!block || remainingBudget <= 200) return;
      const safe = neutralizeContextFence(block);
      const clipped = safe.length > remainingBudget ? `${safe.slice(0, remainingBudget)}\n... [truncated]` : safe;
      blocks.push(clipped);
      remainingBudget -= clipped.length;
    };

    const peerBots: BotRow[] = [];

    for (const ref of refs) {
      if (remainingBudget <= 200) break;

      if (ref.kind === 'file' || ref.kind === 'dir') {
        if (blockAllHostPrivateContext || params.isExternalGroupChannel || !canReadFileSourceBot) continue;
        const explicitProject = params.projectId
          ? resolveAuthorizedProject(params.projectId, policy, fileSourceBotId, params.groupChatId)
          : undefined;
        if (params.projectId && !explicitProject) continue;
        if (!explicitProject && !allowWorkspace) continue;
        const linkedProject =
          explicitProject ??
          (params.groupChatId ? findProjectForExecutor(store, 'group', params.groupChatId) : undefined) ??
          findProjectForExecutor(store, 'bot', fileSourceBotId);
        if (explicitProject && isProjectMetadataRelPath(ref.id)) continue;
        if (policy && linkedProject) {
          const excludedSubdirs = getProjectExcludedSubdirs(policy, linkedProject.id);
          if (excludedSubdirs.length > 0 && isPathInExcludedSubdir(linkedProject.rootPath, ref.id, excludedSubdirs)) {
            continue;
          }
        }
        const target = await deps.workspaceFiles.readMentionTarget(
          fileSourceBotId,
          ref.kind,
          ref.id,
          Math.min(10_000, remainingBudget - 256),
          params.principalId ?? OWNER_PRINCIPAL_ID,
          explicitProject ? { projectId: explicitProject.id, rootPath: explicitProject.rootPath } : undefined,
        );
        if (!target) continue;
        if (target.kind === 'file') {
          if (target.binary) {
            pushBlock(
              `<mentioned-file path="${target.displayPath}" bytes="${target.bytes}" binary="true">Binary workspace file referenced by the user; inspect with workspace tools if needed.</mentioned-file>`,
            );
          } else if (target.excerpt !== undefined) {
            pushBlock(
              `<mentioned-file path="${target.displayPath}" bytes="${target.bytes}"${target.truncated ? ' truncated="true"' : ''}>\n${target.excerpt}\n</mentioned-file>`,
            );
          } else {
            pushBlock(
              `<mentioned-file path="${target.displayPath}" bytes="${target.bytes}" truncated="true">Large workspace file referenced by the user; use read_file("${target.displayPath}") to inspect specific sections.</mentioned-file>`,
            );
          }
        } else {
          const tree = target.entries.length ? target.entries.join('\n') : '(empty directory)';
          pushBlock(
            `<mentioned-dir path="${target.displayPath}"${target.truncated ? ' truncated="true"' : ''}>\n${tree}\n</mentioned-dir>`,
          );
        }
        continue;
      }

      if (ref.kind === 'skill') {
        // SEC-03: Host, system, and workspace Skills are strictly hidden from non-owner
        // principals and external IM channels/groups (never inline content or hint `read_skill`).
        if (isNonOwner || blockAllHostPrivateContext || params.isExternalGroupChannel) continue;
        if (params.alreadyBoundSkillIds?.has(ref.id)) {
          const safeLabel = escapeXmlText(sanitizeSkillMetadataText(ref.label));
          pushBlock(
            `<mentioned-skill name="${safeLabel}">The user explicitly invoked bound Skill "${safeLabel}". Prioritize following its instructions for this turn.</mentioned-skill>`,
          );
          continue;
        }
        const botRef: ObjectRef = { kind: 'bot', id: params.botId };
        const loaded = deps.skills.readActiveSkillContent(ref.id, botRef);
        if (!loaded) continue;
        const safeName = escapeXmlText(sanitizeSkillMetadataText(loaded.name));
        const safeId = escapeXmlText(sanitizeSkillMetadataText(loaded.id));
        const companionNote =
          loaded.files && loaded.files.length > 0
            ? `\nCompanion files available via read_skill_file({ skillId: "${safeId}", path }): ${loaded.files.slice(0, 30).map(escapeXmlText).join(', ')}\n`
            : '\n';
        const isWorkspace = loaded.origin === 'workspace';
        const originLabel = isWorkspace ? 'workspace Skill' : 'Skill';
        const bodyContent = isWorkspace
          ? frameUntrustedWorkspaceSkill({ id: loaded.id, name: loaded.name, content: loaded.content })
          : loaded.content;
        const fullBlock = `<mentioned-skill name="${safeName}">\nThe user explicitly invoked ${originLabel} "${safeName}" (id: ${safeId}) for this turn. Follow its instructions where applicable (tool access still requires current authorization):${companionNote}${bodyContent}\n</mentioned-skill>`;
        // Enforce the dedicated 16 KB explicit-skill budget; degrade gracefully to `read_skill` instead of truncating mid-instructions.
        if (fullBlock.length <= remainingSkillBudget && fullBlock.length <= remainingBudget) {
          pushBlock(fullBlock);
          remainingSkillBudget -= fullBlock.length;
        } else {
          pushBlock(
            `<mentioned-skill name="${safeName}">The user explicitly invoked ${originLabel} "${safeName}" (id: ${safeId}) for this turn. Call read_skill({ skillId: "${safeId}" }) to load its full instructions before proceeding.</mentioned-skill>`,
          );
        }
        continue;
      }

      if (ref.kind === 'flow') {
        if (blockAllHostPrivateContext || params.isExternalGroupChannel) continue;
        const flow = store.get<FlowRow>(STORE_TABLES.flows, ref.id);
        if (!flow || flow.archived) continue;
        if (policy && getFlowGrantMode(policy, flow.id) === 'none') continue;
        const latestRun = store
          .list<Run>(STORE_TABLES.runs)
          .filter((r) => r.request.executor.kind === 'flow' && r.request.executor.id === flow.id)
          .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
        const inputsSummary =
          Array.isArray(flow.inputs) && flow.inputs.length
            ? flow.inputs
                .map((inp) => inp.name || inp.label)
                .filter(Boolean)
                .join(', ')
            : 'none';
        pushBlock(
          `<mentioned-flow id="${flow.id}" name="${flow.name}">\nGoal: ${flow.goal || '(none)'}\nInputs: ${inputsSummary}\nLatest run: ${latestRun ? `${latestRun.status} (${latestRun.id})` : 'never run'}\nUse get_flow / update_flow / run tools if the user asks to inspect, modify, or execute this Flow.\n</mentioned-flow>`,
        );
        continue;
      }

      if (ref.kind === 'session' && !params.isGroupChat) {
        if (blockAllHostPrivateContext || params.isExternalGroupChannel) continue;
        const sess = store.get<BotSessionRow>(STORE_TABLES.bot_sessions, ref.id);
        if (!sess || sess.botId !== params.botId || sess.archived) continue;
        if (!isSessionVisibleForActiveProject(store, sess, params.projectId)) continue;
        const botMode = policy ? getBotGrantMode(policy, params.botId) : 'chat_shared';
        if (policy && !canAccessSession(policy, botMode, sess, { store, botId: params.botId })) continue;
        const msgs = store
          .list<MessageRow>(STORE_TABLES.messages)
          .filter((m) => m.botId === params.botId && m.sessionId === sess.id && m.kind !== 'compaction')
          .sort((a, b) => a.seq - b.seq);
        const tail = msgs
          .slice(-6)
          .map((m) => `[${m.role}]: ${renderMentionDisplayText(m.text).slice(0, 600)}`)
          .join('\n');
        pushBlock(
          `<mentioned-session id="${sess.id}" title="${sess.title}">\n${tail.slice(0, MAX_SESSION_EXCERPT_CHARS) || '(no messages yet)'}\n</mentioned-session>`,
        );
        continue;
      }

      if (ref.kind === 'bot' && !params.isGroupChat && ref.id !== params.botId) {
        if (blockAllHostPrivateContext || params.isExternalGroupChannel) continue;
        const peer = store.get<BotRow>(STORE_TABLES.bots, ref.id);
        if (!peer || peer.archived) continue;
        if (policy && !isBotReadable(getBotGrantMode(policy, peer.id))) continue;
        peerBots.push(peer);
      }
    }

    if (peerBots.length > 0) {
      const lines = peerBots.map((b) => {
        const summary = sanitizePublicBotSummary(b.summary, 180);
        return `- ${b.name} (botId: ${b.id})${summary ? `: ${summary}` : ''}`;
      });
      pushBlock(
        `<mentioned-bots>\nThe user explicitly referenced these peer BOTs in this 1:1 chat:\n${lines.join('\n')}\nOnly you received this message. If the user wants a referenced BOT to perform work or give input, use delegate_to_bot or start_bot_task with its exact botId.\n</mentioned-bots>`,
      );
    }

    if (blocks.length === 0) return '';
    return `<referenced-context>\n${blocks.join('\n\n')}\n</referenced-context>`;
  }

  return { handlers, resolveContextMentions };
}
