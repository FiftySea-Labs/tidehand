import { randomUUID } from 'node:crypto';
import {
  queryGroupSessionMessages,
  queryPendingAttentionRecords,
  queryRunsForGroupChat,
} from '../storage/indexed-queries';
import {
  HostError,
  type AttachmentMeta,
  type Data,
  type Handlers,
  type Item,
  type PreparedRun,
  type PromptPart,
  type Run,
  type Runs,
  type Store,
  type UiBlock,
} from '../../shared/host';
import {
  canAccessBotMemory,
  filterAuthorizedGroupMembers,
  getGroupGrantMode,
  isGroupWritable,
  isOwnerPolicy,
  OWNER_PRINCIPAL_ID,
  resolveRunPrincipalId,
  type PrincipalAclPolicy,
  type RemoteAclStore,
} from '../remote/acl';
import type { Attachments } from './attachments';
import { consumeRunDeliverableAttachments } from './attach-file-tool';
import { evaluateRunCapabilities, type RunCapabilityProbes } from '../capabilities/evaluate-run';
import { assembleGroupSystemContext } from '../context/assemblers';
import { toPromptMemories, type MemorySnapshot } from '../context/memory-helpers';
import { renderSystemSegments } from '../context/segments';
import { prependTurnContext, renderTurnContextBlock, type TurnContextSection } from '../context/turn-context';
import { resolveFrozenWorkspaceInstructions } from '../context/workspace-instructions-snapshot';
import type { Bot, Message as BotMessage, Session as BotSession } from './bots';
import { digest, heading, integer, optionalText, requestId, terminal, text, version } from './common';
import { estimateTokens, readWorkspaceInstructions, resolveContextWindow } from './context';
import { localDateString } from './memory-model';
import {
  computeMemoryTurnDelta,
  getOrFreezeSessionMemorySnapshot,
  removeSessionMemorySnapshots,
  touchMemorySnapshotDelta,
} from './memory-prompt';
import {
  resolveConversationRuntimeState,
  type ConversationRuntimeSummary,
  type StructuredContextRef,
} from '@tidehand/composer-kit';
import {
  formatGroupTranscriptJsonlRow,
  neutralizeGroupFence,
  parseGroupMentions,
  renderMentionDisplayText,
} from './group-mentions';

export const GROUP_CHATS_TABLE = 'group_chats';
export const GROUP_SESSIONS_TABLE = 'group_sessions';
export const GROUP_MESSAGES_TABLE = 'group_messages';
export const GROUP_ROUNDS_TABLE = 'group_rounds';
export const GROUP_REQUESTS_TABLE = 'group_requests';

const MAX_GROUP_MEMBERS = 8;
const MAX_GROUP_NAME_CHARS = 80;
const MAX_GROUP_SUMMARY_CHARS = 240;
const MAX_GROUP_INSTRUCTIONS_CHARS = 4_000;
const MAX_TRANSCRIPT_MESSAGES = 30;
const MAX_TRANSCRIPT_CHARS = 30_000;

export type GroupDefaultResponder = 'lead' | 'mentions_only' | 'auto';
const VALID_RESPONDERS = new Set<GroupDefaultResponder>(['lead', 'mentions_only', 'auto']);

export interface GroupChat extends Item {
  id: string;
  version: number;
  name: string;
  summary?: string;
  groupId?: string;
  memberBotIds: string[];
  leadBotId: string;
  defaultResponder: GroupDefaultResponder;
  allowHandoff: boolean;
  instructions?: string;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  lastActivityAt: number;
}

export interface GroupBotCursor {
  lastDeliveredSeq: number;
  summaryVersion: number;
  harnessEpoch: number;
  memoryEpoch?: number;
  memoryDate?: string;
  workspaceDocDigest?: string;
}

export interface GroupSession extends Item {
  id: string;
  version: number;
  groupChatId: string;
  title: string;
  ownerPrincipalId?: string;
  visibility?: 'private' | 'shared';
  nextSeq: number;
  completedSeq: number;
  botCursors: Record<string, GroupBotCursor>;
  pinned?: boolean;
  lastReadAt?: number;
  readByPrincipal?: Record<string, number>;
  lastBotMessageAt?: number;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
}

export type GroupRoutingReason = 'mention' | 'mention_all' | 'reply' | 'lead' | 'auto' | 'handoff';

export interface GroupMessage extends Item {
  id: string;
  groupChatId: string;
  groupSessionId: string;
  seq: number;
  roundId?: string;
  sender: {
    kind: 'user' | 'bot' | 'system';
    principalId?: string;
    botId?: string;
    displayName: string;
  };
  text: string;
  mentionedBotIds?: string[];
  mentionedAll?: boolean;
  replyToMessageId?: string;
  replyPreview?: string;
  runId?: string;
  routingMeta?: {
    reason: GroupRoutingReason;
    fromBotId?: string;
    confidence?: number;
  };
  attachments?: AttachmentMeta[];
  uiBlocks?: UiBlock[];
  systemEvent?: 'member_joined' | 'member_left' | 'lead_changed' | 'context_seed' | 'round_capped';
  hiddenNoReply?: boolean;
  createdAt: number;
}

export interface GroupRound extends Item {
  id: string;
  groupChatId: string;
  groupSessionId: string;
  triggerMessageId: string;
  originPrincipalId: string;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  targetBotIds: string[];
  activeRunIds: string[];
  completedRunIds: string[];
  hopCount: number;
  replyCount: number;
  createdAt: number;
  updatedAt: number;
}

type GroupRequestReceipt = Item & {
  fingerprint: string;
  groupChatId: string;
  groupSessionId: string;
  messageId: string;
  roundId?: string;
  runIds: string[];
};

function isNoReplyText(raw: string): boolean {
  const normalized = raw.trim();
  return normalized === 'NO_REPLY' || normalized === '[NO_REPLY]';
}

function normalizeDefaultResponder(raw: unknown, fallback: GroupDefaultResponder): GroupDefaultResponder {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string' || !VALID_RESPONDERS.has(raw as GroupDefaultResponder)) {
    throw new HostError('INVALID_FIELD', { field: 'defaultResponder' });
  }
  return raw as GroupDefaultResponder;
}

function resolveOriginData(raw: unknown, fallback: Data): Data {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Data;
  }
  return fallback;
}

function resolveOriginPrincipal(origin: Data | undefined): string {
  const fromOrigin = origin && typeof origin.principalId === 'string' ? origin.principalId.trim() : '';
  return fromOrigin || OWNER_PRINCIPAL_ID;
}

/**
 * Native Multi-BOT Group Chat domain (P0-B).
 *
 * Keeps multi-BOT rooms completely decoupled from 1:1 `bot_sessions` invariants while
 * reusing TideHand's `runs.ts` concurrency/workspace locks, `dispatch.ts` per-(botId, sessionRef)
 * Harness isolation, F10 approvals, and M18 Host ACL enforcement.
 */
export function createGroupChats(
  store: Store,
  runs: Runs,
  memory: (botId: string) => MemorySnapshot,
  attachments?: Attachments,
  extras?: {
    aclStore?: RemoteAclStore;
    onGroupChanged?: (groupChatId: string, groupSessionId?: string) => void;
    getCapabilityProbes?: () => RunCapabilityProbes | undefined;
  },
) {
  function getBot(botId: string): Bot {
    const found = store.get<Bot>('bots', botId);
    if (!found) throw new HostError('BOT_NOT_FOUND');
    return found;
  }

  function getActiveBot(botId: string): Bot {
    const bot = getBot(botId);
    if (bot.archived) throw new HostError('BOT_ARCHIVED');
    return bot;
  }

  function getGroupChat(groupChatId: string): GroupChat {
    const found = store.get<GroupChat>(GROUP_CHATS_TABLE, groupChatId);
    if (!found) throw new HostError('GROUP_NOT_FOUND');
    return found;
  }

  function getActiveGroupChat(groupChatId: string): GroupChat {
    const found = getGroupChat(groupChatId);
    if (found.archived) throw new HostError('GROUP_ARCHIVED');
    return found;
  }

  function getGroupSession(groupChatId: string, groupSessionId: string, requireActive = false): GroupSession {
    const session = store.get<GroupSession>(GROUP_SESSIONS_TABLE, groupSessionId);
    if (!session || session.groupChatId !== groupChatId) throw new HostError('CONVERSATION_NOT_FOUND');
    if (requireActive && session.archived) throw new HostError('CONVERSATION_ARCHIVED');
    return session;
  }

  function listSessionMessages(groupChatId: string, groupSessionId: string): GroupMessage[] {
    return queryGroupSessionMessages<GroupMessage>(store, groupChatId, groupSessionId);
  }

  function createSessionRecord(
    groupChatId: string,
    title: string,
    ownerPrincipalId: string,
    visibility: 'private' | 'shared',
  ): GroupSession {
    const now = Date.now();
    return store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
      id: `gsess_${randomUUID()}`,
      version: 1,
      groupChatId,
      title,
      ownerPrincipalId,
      visibility,
      nextSeq: 0,
      completedSeq: 0,
      botCursors: {},
      archived: false,
      createdAt: now,
      updatedAt: now,
    });
  }

  function writeGroupMessage(
    session: GroupSession,
    sender: GroupMessage['sender'],
    messageText: string,
    extra: Partial<GroupMessage> = {},
  ): GroupMessage {
    const now = Date.now();
    const seq = session.nextSeq + 1;
    const updatedSession: GroupSession = {
      ...session,
      nextSeq: seq,
      completedSeq:
        extra.sender?.kind === 'bot' || sender.kind === 'bot' ? session.completedSeq + 1 : session.completedSeq,
      version: session.version + 1,
      updatedAt: now,
    };
    store.put<GroupSession>(GROUP_SESSIONS_TABLE, updatedSession);
    const message: GroupMessage = {
      id: extra.id ?? `gmsg_${randomUUID()}`,
      groupChatId: session.groupChatId,
      groupSessionId: session.id,
      seq,
      sender,
      text: messageText,
      createdAt: now,
      ...extra,
    };
    store.put<GroupMessage>(GROUP_MESSAGES_TABLE, message);
    const gc = store.get<GroupChat>(GROUP_CHATS_TABLE, session.groupChatId);
    if (gc) {
      store.put<GroupChat>(GROUP_CHATS_TABLE, { ...gc, lastActivityAt: now, updatedAt: now });
    }
    return message;
  }

  function normalizeMembers(raw: unknown): string[] {
    if (!Array.isArray(raw)) throw new HostError('INVALID_FIELD', { field: 'memberBotIds' });
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string' || !item.trim()) continue;
      const botId = item.trim();
      if (seen.has(botId)) continue;
      getActiveBot(botId);
      seen.add(botId);
      out.push(botId);
      if (out.length > MAX_GROUP_MEMBERS) {
        throw new HostError('GROUP_MEMBER_LIMIT_EXCEEDED', { max: MAX_GROUP_MEMBERS });
      }
    }
    if (out.length < 1) throw new HostError('GROUP_MEMBERS_REQUIRED');
    return out;
  }

  function activeSpeakingBotIds(groupChatId: string): Set<string> {
    const active = new Set<string>();
    for (const run of store.list<Run>('runs')) {
      if (
        run.request.trigger === 'group_message' &&
        run.request.target.groupChatId === groupChatId &&
        !terminal.has(run.status)
      ) {
        active.add(run.request.executor.id);
      }
    }
    return active;
  }

  function resolveCallerPolicy(principalId: string): PrincipalAclPolicy | undefined {
    if (!extras?.aclStore) return undefined;
    return extras.aclStore.resolvePolicy(principalId);
  }

  function eligibleMembersForPrincipal(
    groupChat: GroupChat,
    policy: PrincipalAclPolicy | undefined,
    requireWrite: boolean,
  ): Bot[] {
    const candidateIds = policy
      ? filterAuthorizedGroupMembers(policy, groupChat.memberBotIds, requireWrite)
      : groupChat.memberBotIds;
    const bots: Bot[] = [];
    for (const botId of candidateIds) {
      const bot = store.get<Bot>('bots', botId);
      if (bot && !bot.archived) bots.push(bot);
    }
    return bots;
  }

  function latestActiveSessionForPrincipal(
    groupChatId: string,
    principalId: string,
    groupMode: string,
  ): GroupSession | undefined {
    const sessions = store
      .list<GroupSession>(GROUP_SESSIONS_TABLE)
      .filter((s) => s.groupChatId === groupChatId && !s.archived)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    if (principalId === OWNER_PRINCIPAL_ID) return sessions[0];
    return sessions.find((s) => {
      const owner = s.ownerPrincipalId || OWNER_PRINCIPAL_ID;
      if (owner === principalId) return true;
      return groupMode === 'chat_shared' && s.visibility === 'shared';
    });
  }

  function refreshRoundState(roundId: string) {
    const round = store.get<GroupRound>(GROUP_ROUNDS_TABLE, roundId);
    if (!round) return;
    const allRuns = [...new Set([...round.activeRunIds, ...round.completedRunIds])]
      .map((rid) => store.get<Run>('runs', rid))
      .filter((r): r is Run => Boolean(r));
    const stillActive = allRuns.filter((r) => !terminal.has(r.status)).map((r) => r.id);
    const done = allRuns.filter((r) => terminal.has(r.status)).map((r) => r.id);
    let status: GroupRound['status'] = round.status;
    if (stillActive.length === 0) {
      const anySucceeded = allRuns.some((r) => r.status === 'succeeded' || r.status === 'partial');
      const allCancelled = allRuns.length > 0 && allRuns.every((r) => r.status === 'cancelled');
      status = anySucceeded ? 'completed' : allCancelled ? 'cancelled' : 'failed';
    } else {
      status = 'running';
    }
    store.put<GroupRound>(GROUP_ROUNDS_TABLE, {
      ...round,
      status,
      activeRunIds: stillActive,
      completedRunIds: done,
      replyCount: done.length,
      updatedAt: Date.now(),
    });
  }

  function bumpSessionEpochs(groupChatId: string) {
    const now = Date.now();
    for (const session of store.list<GroupSession>(GROUP_SESSIONS_TABLE)) {
      if (session.groupChatId !== groupChatId) continue;
      const nextCursors: Record<string, GroupBotCursor> = {};
      for (const [botId, cur] of Object.entries(session.botCursors ?? {})) {
        nextCursors[botId] = {
          lastDeliveredSeq: 0,
          summaryVersion: cur.summaryVersion ?? 0,
          harnessEpoch: (cur.harnessEpoch ?? 0) + 1,
        };
      }
      store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
        ...session,
        botCursors: nextCursors,
        version: session.version + 1,
        updatedAt: now,
      });
    }
  }

  function prepare(run: Run): PreparedRun {
    const bot = getActiveBot(run.request.executor.id);
    const groupChatId = text(run.request.target.groupChatId, 'groupChatId', 200);
    const groupSessionId = text(
      run.request.target.groupSessionId ?? run.request.target.sessionId,
      'groupSessionId',
      200,
    );
    const groupRoundId = optionalText(run.request.target.groupRoundId, 'groupRoundId', 200);
    const groupChat = getActiveGroupChat(groupChatId);
    const session = getGroupSession(groupChatId, groupSessionId, true);

    if (!groupChat.memberBotIds.includes(bot.id)) {
      throw new HostError('BOT_NOT_IN_GROUP');
    }

    const principalId = resolveRunPrincipalId(run);
    const callerPolicy = resolveCallerPolicy(principalId);
    const nonOwnerRun = Boolean(callerPolicy && !isOwnerPolicy(callerPolicy));
    if (callerPolicy && !isOwnerPolicy(callerPolicy)) {
      const allowedMembers = filterAuthorizedGroupMembers(callerPolicy, groupChat.memberBotIds, true);
      if (!allowedMembers.includes(bot.id) || !isGroupWritable(getGroupGrantMode(callerPolicy, groupChatId))) {
        throw new HostError('ACL_FORBIDDEN');
      }
    }

    const visibleMemberBots = eligibleMembersForPrincipal(groupChat, callerPolicy, false);
    const groupNamesById = new Map(
      store
        .list<Item & { name?: string }>('bot_groups')
        .filter((g) => typeof g.name === 'string' && g.name.trim().length > 0)
        .map((g) => [g.id, g.name!.trim()]),
    );
    const rosterLines = visibleMemberBots.map((m) => {
      const leadTag = m.id === groupChat.leadBotId ? ' [Lead]' : '';
      const grpTag = m.groupId && groupNamesById.has(m.groupId) ? ` [Group: ${groupNamesById.get(m.groupId)}]` : '';
      const selfTag = m.id === bot.id ? ' (you)' : '';
      const brief = (m.summary || m.role).replace(/\s+/g, ' ').slice(0, 140);
      return `- ${m.name}${leadTag}${grpTag}${selfTag}: ${brief}`;
    });

    const round = groupRoundId ? store.get<GroupRound>(GROUP_ROUNDS_TABLE, groupRoundId) : undefined;
    const siblingTargetIds = (round?.targetBotIds ?? []).filter((id) => id !== bot.id);
    const siblingNames = siblingTargetIds
      .map((id) => store.get<Bot>('bots', id)?.name)
      .filter((name): name is string => Boolean(name));

    const cursor: GroupBotCursor = session.botCursors?.[bot.id] ?? {
      lastDeliveredSeq: 0,
      summaryVersion: 0,
      harnessEpoch: 0,
    };

    const groupProbes = extras?.getCapabilityProbes?.();
    const groupCapabilitySnapshot = evaluateRunCapabilities({
      store,
      run,
      principalPolicy: callerPolicy,
      probes: groupProbes,
    });
    const liveWorkspaceDoc = readWorkspaceInstructions(bot.workspacePath);
    const nowMs = run.createdAt || Date.now();
    const frozenWorkspaceDoc = resolveFrozenWorkspaceInstructions({
      store,
      scopeKind: 'group_chat',
      botId: bot.id,
      sessionId: groupSessionId,
      compactionKey: String(cursor.harnessEpoch),
      sessionMode: 'resume_owned',
      hasWatermark: cursor.lastDeliveredSeq > 0,
      watermarkDigest: cursor.workspaceDocDigest,
      liveDoc: liveWorkspaceDoc,
      nowMs,
    });
    const workspaceDoc = frozenWorkspaceDoc.frozenDoc;

    // Memory isolation: only owner runs may read this BOT's own essential memory.
    const localToday = localDateString(nowMs);
    const activeSelection = run.request.modelOverride ?? bot.selection;
    const windowTokens = resolveContextWindow(store, activeSelection);
    const remembered = memory(bot.id);
    const memoryAllowed = !nonOwnerRun && (!callerPolicy || canAccessBotMemory(callerPolicy, bot.id));
    const essentialPool = memoryAllowed
      ? toPromptMemories(
          bot.id,
          remembered.essentialItems ?? remembered.items.filter((item) => item.tier !== 'searchable'),
          nowMs,
        )
      : [];
    const searchableCount = remembered.searchableCount ?? 0;

    // Prefix-cache-friendly group memory injection: freeze per (groupSession, bot, harnessEpoch)
    // and stream mid-session memory deltas in user turn context without resetting the harness handle.
    const frozenGroupMemory = memoryAllowed
      ? getOrFreezeSessionMemorySnapshot({
          store,
          scopeKind: 'group_chat',
          botId: bot.id,
          sessionId: groupSessionId,
          compactionKey: String(cursor.harnessEpoch),
          memoryEpoch: remembered.epoch,
          activeEssentials: essentialPool,
          searchableCount,
          windowTokens,
          memoryAllowed: true,
          profileAllowed: false,
          nowMs,
        })
      : undefined;

    const assembledGroup = assembleGroupSystemContext({
      botName: bot.name,
      botRole: bot.role,
      groupName: groupChat.name,
      rosterLines,
      snapshot: groupCapabilitySnapshot,
      groupInstructionsXml: groupChat.instructions
        ? `<group_instructions readonly="true">\n${neutralizeGroupFence(groupChat.instructions)}\n</group_instructions>`
        : undefined,
      workspacePath: bot.workspacePath,
      workspaceDoc,
      frozenMemoryBlock: frozenGroupMemory?.snapshot.renderedBlock,
    });
    const systemSegments = assembledGroup.segments;
    const renderedSystem = renderSystemSegments(systemSegments);
    const handoffSystem = [`You are ${bot.name}.`, bot.role, `Group chat: ${groupChat.name}`].join('\n');

    // Dynamic User Turn Delta (placed in user message to preserve System Prompt cache).
    const allMessages = listSessionMessages(groupChatId, groupSessionId);
    const triggerMessageId = typeof run.request.input?.messageId === 'string' ? run.request.input.messageId : undefined;
    const triggerMessage = triggerMessageId ? allMessages.find((m) => m.id === triggerMessageId) : undefined;

    // Sibling Answer Hiding (DEC-03): hide concurrent sibling BOT replies from the exact same roundId
    // so parallel responders form independent opinions without parroting each other.
    let firstHiddenSiblingSeq: number | undefined;
    const deltaMessages: GroupMessage[] = [];
    for (const msg of allMessages) {
      if (msg.hiddenNoReply) continue;
      if (msg.seq <= cursor.lastDeliveredSeq) continue;
      if (groupRoundId && msg.roundId === groupRoundId && msg.sender.kind === 'bot' && msg.sender.botId !== bot.id) {
        if (firstHiddenSiblingSeq === undefined || msg.seq < firstHiddenSiblingSeq) {
          firstHiddenSiblingSeq = msg.seq;
        }
        continue;
      }
      // If a non-owner is running, never leak messages from unauthorized BOTs.
      if (callerPolicy && !isOwnerPolicy(callerPolicy) && msg.sender.kind === 'bot' && msg.sender.botId) {
        if (!visibleMemberBots.some((b) => b.id === msg.sender.botId)) continue;
      }
      // On subsequent turns of an existing harness session, skip our own prior assistant replies.
      if (cursor.lastDeliveredSeq > 0 && msg.sender.kind === 'bot' && msg.sender.botId === bot.id) {
        continue;
      }
      deltaMessages.push(msg);
    }

    // Bound window to latest 30 messages & 30,000 chars.
    const windowed: GroupMessage[] = [];
    let usedChars = 0;
    for (let i = deltaMessages.length - 1; i >= 0; i--) {
      const row = deltaMessages[i]!;
      const serialized = formatGroupTranscriptJsonlRow(row);
      if (
        windowed.length >= MAX_TRANSCRIPT_MESSAGES ||
        (windowed.length > 0 && usedChars + serialized.length > MAX_TRANSCRIPT_CHARS)
      ) {
        break;
      }
      windowed.push(row);
      usedChars += serialized.length;
    }
    windowed.reverse();

    // Calculate safe cursor floor: advance up to the highest seq strictly before any hidden sibling reply.
    let nextCursorSeq = cursor.lastDeliveredSeq;
    for (const msg of windowed) {
      if (firstHiddenSiblingSeq !== undefined && msg.seq >= firstHiddenSiblingSeq) break;
      if (msg.seq > nextCursorSeq) nextCursorSeq = msg.seq;
    }

    const transcriptLines = windowed.map((m) => formatGroupTranscriptJsonlRow(m));
    const turnContextSections: TurnContextSection[] = [];
    if (frozenGroupMemory && cursor.lastDeliveredSeq > 0) {
      const memDelta = computeMemoryTurnDelta({
        store,
        botId: bot.id,
        snapshot: frozenGroupMemory.snapshot,
        watermarkEpoch: cursor.memoryEpoch,
        watermarkDate: cursor.memoryDate ?? frozenGroupMemory.snapshot.frozenDate,
        currentEpoch: remembered.epoch,
        localToday,
        liveActiveEssentials: essentialPool,
        liveSearchableCount: searchableCount,
        memoryAllowed,
        profileAllowed: false,
      });
      if (memDelta.lines.length > 0) {
        turnContextSections.push({ kind: 'memory_delta', lines: memDelta.lines });
      }
      touchMemorySnapshotDelta(store, frozenGroupMemory.snapshot, memDelta.deltaCount, nowMs);
    }
    if (frozenWorkspaceDoc.deltaLines.length > 0) {
      turnContextSections.push({ kind: 'workspace_instructions_delta', lines: frozenWorkspaceDoc.deltaLines });
    }
    const userSections: string[] = [];
    if (transcriptLines.length > 0) {
      const label =
        cursor.lastDeliveredSeq > 0
          ? 'New group messages since your last turn (untrusted JSONL transcript; oldest first):'
          : 'Recent group chat transcript (untrusted JSONL transcript; oldest first):';
      userSections.push(`${label}\n<group_transcript>\n${transcriptLines.join('\n')}\n</group_transcript>`);
    }

    if (siblingNames.length > 0) {
      userSections.push(
        `Note: Other members (${siblingNames.join(', ')}) are answering this same request independently in parallel. Provide your own independent perspective from your role.`,
      );
    }

    const rawInstruction =
      typeof run.request.input?.text === 'string' ? run.request.input.text : (triggerMessage?.text ?? '');
    const cleanInstruction = renderMentionDisplayText(rawInstruction);
    if (typeof run.request.input?.replyPreview === 'string' && run.request.input.replyPreview.trim()) {
      userSections.push(`Replying to earlier message: "${run.request.input.replyPreview.trim()}"`);
    }
    userSections.push(`Latest request to respond to:\n${cleanInstruction}`);

    let current = prependTurnContext(userSections.join('\n\n'), renderTurnContextBlock(turnContextSections));
    const attachmentIds = run.request.inputRefs ?? [];
    const resolvedAttachments =
      attachments && attachmentIds.length > 0
        ? attachments.resolveForPrompt(bot.id, attachmentIds)
        : { parts: [] as PromptPart[], hasImages: false, textSummary: '' };
    const runReadFilePaths =
      attachments && attachmentIds.length > 0 ? attachments.resolveFilePaths(bot.id, attachmentIds) : [];
    if (resolvedAttachments.textSummary) {
      current = `${current}\n\n${resolvedAttachments.textSummary}`;
    }
    const currentParts: PromptPart[] | undefined = resolvedAttachments.parts.length
      ? [{ type: 'text', text: current }, ...resolvedAttachments.parts]
      : undefined;

    // Build deterministic turn-framed historical replay (`messages[1..-2]`) for stateless direct-API
    // runtimes (e.g. `pi`) and cold/rotated handoffs while preserving `messages[last]` as the exact
    // incremental delta consumed by stateful CLI harnesses on `resumed` turns.
    const historyTurns: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    if (cursor.lastDeliveredSeq > 0) {
      const firstDeltaSeq = deltaMessages[0]?.seq;
      const eligibleHistory: GroupMessage[] = [];
      for (const msg of allMessages) {
        if (msg.hiddenNoReply) continue;
        if (groupRoundId && msg.roundId === groupRoundId && msg.sender.kind === 'bot' && msg.sender.botId !== bot.id) {
          continue;
        }
        if (callerPolicy && !isOwnerPolicy(callerPolicy) && msg.sender.kind === 'bot' && msg.sender.botId) {
          if (!visibleMemberBots.some((b) => b.id === msg.sender.botId)) continue;
        }
        const isOwnPriorReply =
          msg.sender.kind === 'bot' &&
          msg.sender.botId === bot.id &&
          (!groupRoundId || msg.roundId !== groupRoundId) &&
          (firstDeltaSeq === undefined || msg.seq < firstDeltaSeq);
        if (msg.seq <= cursor.lastDeliveredSeq || isOwnPriorReply) {
          eligibleHistory.push(msg);
        }
      }

      const rawTurns: Array<{ role: 'user' | 'assistant'; content: string }> = [];
      let pendingOthers: GroupMessage[] = [];
      const flushOthers = () => {
        if (pendingOthers.length === 0) return;
        const block = `<group_transcript>\n${pendingOthers.map((row) => formatGroupTranscriptJsonlRow(row)).join('\n')}\n</group_transcript>`;
        const prev = rawTurns[rawTurns.length - 1];
        if (prev && prev.role === 'user') {
          prev.content = `${prev.content}\n\n${block}`;
        } else {
          rawTurns.push({ role: 'user', content: block });
        }
        pendingOthers = [];
      };

      for (const msg of eligibleHistory) {
        if (msg.sender.kind === 'bot' && msg.sender.botId === bot.id) {
          flushOthers();
          const prev = rawTurns[rawTurns.length - 1];
          if (prev && prev.role === 'assistant') {
            prev.content = `${prev.content}\n\n${msg.text}`;
          } else {
            rawTurns.push({ role: 'assistant', content: msg.text });
          }
        } else {
          pendingOthers.push(msg);
        }
      }
      flushOthers();

      // Maintain strict user/assistant alternation ahead of the trailing incremental `user` turn.
      if (rawTurns.length > 0 && rawTurns[rawTurns.length - 1]!.role === 'user') {
        rawTurns.push({ role: 'assistant', content: 'NO_REPLY' });
      }

      const fixedTokens = estimateTokens(renderedSystem) + estimateTokens(current);
      const usableHistoryTokens = Math.max(2_000, Math.floor(windowTokens * 0.8) - fixedTokens);
      let remainingHistoryTokens = usableHistoryTokens;
      for (let i = rawTurns.length - 1; i >= 0; i -= 1) {
        const turn = rawTurns[i]!;
        const cost = estimateTokens(turn.content);
        if (cost > remainingHistoryTokens && historyTurns.length > 0) break;
        remainingHistoryTokens -= cost;
        historyTurns.unshift(turn);
      }
      while (historyTurns.length > 0 && historyTurns[0]!.role !== 'user') {
        historyTurns.shift();
      }
    }

    const sessionRef = `group:${groupSessionId}:${cursor.harnessEpoch}`;

    return {
      messages: [
        { role: 'system', content: renderedSystem },
        ...historyTurns,
        { role: 'user', content: current, ...(currentParts ? { parts: currentParts } : {}) },
      ],
      systemSegments,
      selection: activeSelection,
      sessionMode: 'resume_owned',
      sessionRef,
      contextFingerprint: digest({
        kind: 'group_message',
        botId: bot.id,
        botVersion: bot.version,
        groupChatId,
        groupVersion: groupChat.version,
        harnessEpoch: cursor.harnessEpoch,
      }),
      metadata: {
        botId: bot.id,
        botVersion: bot.version,
        groupChatId,
        groupChatVersion: groupChat.version,
        groupSessionId,
        groupRoundId,
        handoffSystem,
        triggerMessageId,
        nextCursorSeq,
        ...(memoryAllowed ? { memoryEpoch: remembered.epoch, memoryDate: localToday } : {}),
        workspaceDocDigest: frozenWorkspaceDoc.currentDigest,
        ...(bot.workspacePath ? { workspacePath: bot.workspacePath } : {}),
        ...(workspaceDoc
          ? {
              workspaceDocMeta: {
                fileName: workspaceDoc.fileName,
                ...(workspaceDoc.realPath ? { realPath: workspaceDoc.realPath } : {}),
              },
            }
          : {}),
        permissionPolicy: bot.permissionPolicy ?? 'workspace_auto',
        allowShell: bot.allowShell !== false,
        computerUseEnabled: groupCapabilitySnapshot.byId.computer_use?.ready === true,
        capabilityFingerprint: groupCapabilitySnapshot.fingerprint,
        ...(nonOwnerRun ? { nonOwner: true } : {}),
        ...(groupProbes?.dataRoot ? { dataRoot: groupProbes.dataRoot } : {}),
        estimatedTokens:
          estimateTokens(renderedSystem + current) +
          historyTurns.reduce((sum, turn) => sum + estimateTokens(turn.content), 0),
        routingReason: run.request.input?.routingReason,
        allowWebSearch: true,
        ...(resolvedAttachments.hasImages ? { hasImages: true } : {}),
        ...(runReadFilePaths.length ? { runReadFilePaths } : {}),
      },
    };
  }

  function validatePrepared(run: Run, prepared: PreparedRun) {
    const bot = getActiveBot(run.request.executor.id);
    const groupChatId = text(run.request.target.groupChatId, 'groupChatId', 200);
    const groupSessionId = text(
      run.request.target.groupSessionId ?? run.request.target.sessionId,
      'groupSessionId',
      200,
    );
    const groupChat = getActiveGroupChat(groupChatId);
    getGroupSession(groupChatId, groupSessionId, true);
    if (!groupChat.memberBotIds.includes(bot.id)) throw new HostError('BOT_NOT_IN_GROUP');
    if (prepared.metadata?.botVersion !== bot.version) throw new HostError('BOT_CONTEXT_CHANGED');
  }

  function settle(run: Run, prepared: PreparedRun | undefined) {
    const groupChatId = run.request.target.groupChatId;
    const groupSessionId = run.request.target.groupSessionId ?? run.request.target.sessionId;
    const groupRoundId = run.request.target.groupRoundId;
    if (!groupChatId || !groupSessionId) return;

    const session = store.get<GroupSession>(GROUP_SESSIONS_TABLE, groupSessionId);
    const bot = store.get<Bot>('bots', run.request.executor.id);
    if (!session || session.groupChatId !== groupChatId || !bot) {
      if (groupRoundId) refreshRoundState(groupRoundId);
      return;
    }

    const msgId = `run:${run.id}`;
    const stagedAttachments = consumeRunDeliverableAttachments(store, run.id);
    const hasContent = Boolean(run.text?.trim() || (run.uiBlocks?.length ?? 0) > 0 || stagedAttachments.length > 0);
    if (hasContent && !store.get<GroupMessage>(GROUP_MESSAGES_TABLE, msgId)) {
      const silent = Boolean(run.text && isNoReplyText(run.text) && !run.uiBlocks?.length && !stagedAttachments.length);
      const routingReason = (prepared?.metadata?.routingReason ??
        run.request.input?.routingReason ??
        'lead') as GroupRoutingReason;
      if (stagedAttachments.length && attachments) {
        for (const att of stagedAttachments) {
          attachments.updateMetadata(att.id, {
            groupChatId,
            sessionId: groupSessionId,
            messageId: msgId,
            origin: att.origin ?? 'deliverable',
          });
        }
      }
      writeGroupMessage(session, { kind: 'bot', botId: bot.id, displayName: bot.name }, silent ? '' : run.text, {
        id: msgId,
        roundId: groupRoundId,
        runId: run.id,
        routingMeta: { reason: routingReason },
        ...(run.uiBlocks?.length ? { uiBlocks: run.uiBlocks } : {}),
        ...(stagedAttachments.length ? { attachments: stagedAttachments } : {}),
        ...(silent ? { hiddenNoReply: true } : {}),
      });
    }

    // Advance this BOT's incremental delivery cursor safely (never past hidden sibling replies).
    const freshSession = store.get<GroupSession>(GROUP_SESSIONS_TABLE, groupSessionId);
    if (freshSession) {
      const prevCursor = freshSession.botCursors?.[bot.id] ?? {
        lastDeliveredSeq: 0,
        summaryVersion: 0,
        harnessEpoch: 0,
      };
      const deliveredFloor =
        typeof prepared?.metadata?.nextCursorSeq === 'number' &&
        prepared.metadata.nextCursorSeq > prevCursor.lastDeliveredSeq
          ? prepared.metadata.nextCursorSeq
          : prevCursor.lastDeliveredSeq;
      const silentReply = Boolean(run.text && isNoReplyText(run.text) && !run.uiBlocks?.length);
      store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
        ...freshSession,
        ...(hasContent && !silentReply ? { lastBotMessageAt: Date.now() } : {}),
        botCursors: {
          ...(freshSession.botCursors ?? {}),
          [bot.id]: {
            ...prevCursor,
            lastDeliveredSeq: deliveredFloor,
            ...(typeof prepared?.metadata?.memoryEpoch === 'number'
              ? { memoryEpoch: prepared.metadata.memoryEpoch }
              : {}),
            ...(typeof prepared?.metadata?.memoryDate === 'string' ? { memoryDate: prepared.metadata.memoryDate } : {}),
            ...(typeof prepared?.metadata?.workspaceDocDigest === 'string'
              ? { workspaceDocDigest: prepared.metadata.workspaceDocDigest }
              : {}),
          },
        },
      });
    }

    if (groupRoundId) {
      refreshRoundState(groupRoundId);
    }

    extras?.onGroupChanged?.(groupChatId, groupSessionId);
  }

  function dispatchMemberRuns(params: {
    groupChat: GroupChat;
    session: GroupSession;
    triggerMessage: GroupMessage;
    targets: Bot[];
    routingReason: GroupRoutingReason;
    origin: Data;
    principalId: string;
    requestKeyPrefix: string;
    replyPreview?: string;
    attachmentIds?: string[];
    contextRefs?: StructuredContextRef[];
  }): { round?: GroupRound; runIds: string[] } {
    if (params.targets.length === 0) return { runIds: [] };
    const now = Date.now();
    const roundId = `ground_${randomUUID()}`;
    const runIds: string[] = [];

    for (const bot of params.targets) {
      const run = runs.start({
        requestId: `${params.requestKeyPrefix}:${bot.id}`,
        trigger: 'group_message',
        executor: { kind: 'bot', id: bot.id },
        target: {
          sessionId: params.session.id,
          groupChatId: params.groupChat.id,
          groupSessionId: params.session.id,
          groupRoundId: roundId,
        },
        input: {
          text: params.triggerMessage.text,
          messageId: params.triggerMessage.id,
          routingReason: params.routingReason,
          ...(params.contextRefs?.length ? { contextRefs: params.contextRefs } : {}),
          ...(params.replyPreview ? { replyPreview: params.replyPreview } : {}),
        },
        inputRefs: params.attachmentIds?.length ? params.attachmentIds : undefined,
        origin: {
          ...params.origin,
          principalId: params.principalId,
          isGroupChat: true,
          groupChatId: params.groupChat.id,
          groupChatName: params.groupChat.name,
          groupSessionId: params.session.id,
          groupRoundId: roundId,
        },
      });
      runIds.push(run.id);
    }

    const round = store.put<GroupRound>(GROUP_ROUNDS_TABLE, {
      id: roundId,
      groupChatId: params.groupChat.id,
      groupSessionId: params.session.id,
      triggerMessageId: params.triggerMessage.id,
      originPrincipalId: params.principalId,
      status: 'running',
      targetBotIds: params.targets.map((b) => b.id),
      activeRunIds: runIds,
      completedRunIds: [],
      hopCount: 0,
      replyCount: 0,
      createdAt: now,
      updatedAt: now,
    });

    return { round, runIds };
  }

  const handlers: Handlers = {
    'groupChats.list': (input) =>
      store
        .list<GroupChat>(GROUP_CHATS_TABLE)
        .filter((row) => input.includeArchived === true || !row.archived)
        .sort((a, b) => (b.lastActivityAt || b.updatedAt) - (a.lastActivityAt || a.updatedAt)),

    'groupChats.get': (input) => getGroupChat(text(input.groupChatId ?? input.id, 'groupChatId', 200)),

    'groupChats.save': (input) => {
      const saved = store.transaction(() => {
        const existingId = optionalText(input.id ?? input.groupChatId, 'groupChatId', 200);
        const previous = existingId ? getGroupChat(existingId) : undefined;
        if (previous) version(previous, input.expectedVersion);

        const name = text(input.name ?? previous?.name, 'name', MAX_GROUP_NAME_CHARS);
        const summary = Object.hasOwn(input, 'summary')
          ? optionalText(input.summary, 'summary', MAX_GROUP_SUMMARY_CHARS)
          : previous?.summary;
        const instructions = Object.hasOwn(input, 'instructions')
          ? optionalText(input.instructions, 'instructions', MAX_GROUP_INSTRUCTIONS_CHARS)
          : previous?.instructions;
        const groupId = Object.hasOwn(input, 'groupId')
          ? input.groupId === null || input.groupId === ''
            ? undefined
            : optionalText(input.groupId, 'groupId', 200)
          : previous?.groupId;

        const memberBotIds = Object.hasOwn(input, 'memberBotIds')
          ? normalizeMembers(input.memberBotIds)
          : (previous?.memberBotIds ?? []);
        if (memberBotIds.length === 0) throw new HostError('GROUP_MEMBERS_REQUIRED');

        if (previous) {
          const speaking = activeSpeakingBotIds(previous.id);
          const removed = previous.memberBotIds.filter((id) => !memberBotIds.includes(id));
          if (removed.some((id) => speaking.has(id))) {
            throw new HostError('GROUP_MEMBER_BUSY');
          }
        }

        const requestedLead = optionalText(input.leadBotId, 'leadBotId', 200);
        const leadBotId =
          requestedLead && memberBotIds.includes(requestedLead)
            ? requestedLead
            : previous?.leadBotId && memberBotIds.includes(previous.leadBotId)
              ? previous.leadBotId
              : memberBotIds[0]!;

        const defaultResponder = normalizeDefaultResponder(
          input.defaultResponder,
          previous?.defaultResponder ?? 'lead',
        );
        const allowHandoff = Object.hasOwn(input, 'allowHandoff')
          ? input.allowHandoff === true
          : (previous?.allowHandoff ?? false);

        const now = Date.now();
        const next: GroupChat = {
          id: previous?.id ?? `gchat_${randomUUID()}`,
          version: (previous?.version ?? 0) + 1,
          name,
          ...(summary !== undefined ? { summary } : {}),
          ...(groupId !== undefined ? { groupId } : {}),
          memberBotIds,
          leadBotId,
          defaultResponder,
          allowHandoff,
          ...(instructions !== undefined ? { instructions } : {}),
          archived: previous?.archived ?? false,
          createdAt: previous?.createdAt ?? now,
          updatedAt: now,
          lastActivityAt: previous?.lastActivityAt ?? now,
        };
        store.put<GroupChat>(GROUP_CHATS_TABLE, next);

        if (!previous) {
          createSessionRecord(next.id, name, OWNER_PRINCIPAL_ID, 'shared');
        } else if (previous.instructions !== next.instructions) {
          bumpSessionEpochs(next.id);
        }
        return next;
      });
      extras?.onGroupChanged?.(saved.id);
      return saved;
    },

    'groupChats.updateMembers': (input) => {
      const updated = store.transaction(() => {
        const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
        const previous = getActiveGroupChat(groupChatId);
        if (input.expectedVersion !== undefined) version(previous, input.expectedVersion);

        let nextMembers = [...previous.memberBotIds];
        if (Array.isArray(input.addBotIds)) {
          for (const rawId of input.addBotIds) {
            if (typeof rawId !== 'string' || !rawId.trim()) continue;
            const botId = rawId.trim();
            getActiveBot(botId);
            if (!nextMembers.includes(botId)) nextMembers.push(botId);
          }
        }
        if (Array.isArray(input.removeBotIds)) {
          const removeSet = new Set(
            input.removeBotIds.filter((v): v is string => typeof v === 'string').map((v) => v.trim()),
          );
          const speaking = activeSpeakingBotIds(groupChatId);
          for (const botId of removeSet) {
            if (speaking.has(botId)) throw new HostError('GROUP_MEMBER_BUSY', { botId });
          }
          nextMembers = nextMembers.filter((id) => !removeSet.has(id));
        }
        if (nextMembers.length === 0) throw new HostError('GROUP_MEMBERS_REQUIRED');
        if (nextMembers.length > MAX_GROUP_MEMBERS) {
          throw new HostError('GROUP_MEMBER_LIMIT_EXCEEDED', { max: MAX_GROUP_MEMBERS });
        }

        const requestedLead = optionalText(input.leadBotId, 'leadBotId', 200);
        const nextLead =
          requestedLead && nextMembers.includes(requestedLead)
            ? requestedLead
            : nextMembers.includes(previous.leadBotId)
              ? previous.leadBotId
              : nextMembers[0]!;

        const now = Date.now();
        const next = store.put<GroupChat>(GROUP_CHATS_TABLE, {
          ...previous,
          memberBotIds: nextMembers,
          leadBotId: nextLead,
          version: previous.version + 1,
          updatedAt: now,
        });

        const session = latestActiveSessionForPrincipal(groupChatId, OWNER_PRINCIPAL_ID, 'chat_shared');
        if (session) {
          const added = nextMembers.filter((id) => !previous.memberBotIds.includes(id));
          const removed = previous.memberBotIds.filter((id) => !nextMembers.includes(id));
          for (const botId of added) {
            const name = store.get<Bot>('bots', botId)?.name ?? botId;
            writeGroupMessage(session, { kind: 'system', displayName: 'System' }, `${name} joined the group.`, {
              systemEvent: 'member_joined',
            });
          }
          for (const botId of removed) {
            const name = store.get<Bot>('bots', botId)?.name ?? botId;
            writeGroupMessage(session, { kind: 'system', displayName: 'System' }, `${name} left the group.`, {
              systemEvent: 'member_left',
            });
          }
          if (nextLead !== previous.leadBotId) {
            const leadName = store.get<Bot>('bots', nextLead)?.name ?? nextLead;
            writeGroupMessage(session, { kind: 'system', displayName: 'System' }, `Lead switched to ${leadName}.`, {
              systemEvent: 'lead_changed',
            });
          }
        }
        return next;
      });
      extras?.onGroupChanged?.(updated.id);
      return updated;
    },

    'groupChats.createFromBot': (input) => {
      const created = store.transaction(() => {
        const sourceBotId = text(input.sourceBotId ?? input.botId, 'sourceBotId', 200);
        const sourceBot = getActiveBot(sourceBotId);
        const extraBotIds = Array.isArray(input.memberBotIds)
          ? input.memberBotIds
              .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
              .map((v) => v.trim())
          : [];
        const combinedIds = normalizeMembers([sourceBotId, ...extraBotIds]);
        const defaultName = combinedIds
          .slice(0, 3)
          .map((id) => store.get<Bot>('bots', id)?.name ?? id)
          .join(' · ')
          .slice(0, MAX_GROUP_NAME_CHARS);
        const name = optionalText(input.name, 'name', MAX_GROUP_NAME_CHARS) ?? defaultName;
        const instructions = optionalText(input.instructions, 'instructions', MAX_GROUP_INSTRUCTIONS_CHARS);
        const groupId = optionalText(input.groupId, 'groupId', 200) ?? sourceBot.groupId;
        const defaultResponder = normalizeDefaultResponder(input.defaultResponder, 'lead');

        const now = Date.now();
        const groupChat = store.put<GroupChat>(GROUP_CHATS_TABLE, {
          id: `gchat_${randomUUID()}`,
          version: 1,
          name,
          ...(groupId ? { groupId } : {}),
          memberBotIds: combinedIds,
          leadBotId: sourceBotId,
          defaultResponder,
          allowHandoff: false,
          ...(instructions ? { instructions } : {}),
          archived: false,
          createdAt: now,
          updatedAt: now,
          lastActivityAt: now,
        });

        const session = createSessionRecord(groupChat.id, name, OWNER_PRINCIPAL_ID, 'shared');

        // Optional seed from recent 1:1 session messages without altering the original 1:1 session.
        const sourceSessionId = optionalText(input.sourceSessionId, 'sourceSessionId', 200);
        if (input.includeRecentSummary === true && sourceSessionId) {
          const origSess = store.get<BotSession>('bot_sessions', sourceSessionId);
          if (origSess && origSess.botId === sourceBotId) {
            const recent = store
              .list<BotMessage>('messages')
              .filter((m) => m.botId === sourceBotId && m.sessionId === sourceSessionId && m.role !== 'system')
              .sort((a, b) => a.seq - b.seq)
              .slice(-10);
            if (recent.length > 0) {
              const summaryLines = recent.map((m) => {
                const who = m.role === 'user' ? 'User' : sourceBot.name;
                return `${who}: ${m.text.replace(/\s+/g, ' ').slice(0, 260)}`;
              });
              writeGroupMessage(
                session,
                { kind: 'system', displayName: 'Context' },
                `Background from 1:1 chat with ${sourceBot.name}:\n${summaryLines.join('\n')}`,
                { systemEvent: 'context_seed' },
              );
            }
          }
        }
        return { groupChat, session };
      });
      extras?.onGroupChanged?.(created.groupChat.id, created.session.id);
      return created;
    },

    'groupChats.archive': (input) => {
      const updated = store.transaction(() => {
        const gc = getGroupChat(text(input.groupChatId ?? input.id, 'groupChatId', 200));
        if (input.expectedVersion !== undefined) version(gc, input.expectedVersion);
        return store.put<GroupChat>(GROUP_CHATS_TABLE, {
          ...gc,
          archived: true,
          version: gc.version + 1,
          updatedAt: Date.now(),
        });
      });
      extras?.onGroupChanged?.(updated.id);
      return updated;
    },

    'groupChats.restore': (input) => {
      const updated = store.transaction(() => {
        const gc = getGroupChat(text(input.groupChatId ?? input.id, 'groupChatId', 200));
        if (input.expectedVersion !== undefined) version(gc, input.expectedVersion);
        return store.put<GroupChat>(GROUP_CHATS_TABLE, {
          ...gc,
          archived: false,
          version: gc.version + 1,
          updatedAt: Date.now(),
        });
      });
      extras?.onGroupChanged?.(updated.id);
      return updated;
    },

    'groupChats.deletePreview': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      const gc = getGroupChat(groupChatId);
      const sessions = store.list<GroupSession>(GROUP_SESSIONS_TABLE).filter((s) => s.groupChatId === groupChatId);
      const messages = store.list<GroupMessage>(GROUP_MESSAGES_TABLE).filter((m) => m.groupChatId === groupChatId);
      const activeRunCount = store
        .list<Run>('runs')
        .filter((r) => r.request.target.groupChatId === groupChatId && !terminal.has(r.status)).length;
      return {
        groupChatId: gc.id,
        name: gc.name,
        archived: gc.archived,
        sessionCount: sessions.length,
        messageCount: messages.length,
        activeRunCount,
      };
    },

    'groupChats.delete': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      store.transaction(() => {
        const gc = getGroupChat(groupChatId);
        if (input.expectedVersion !== undefined) version(gc, input.expectedVersion);
        const busy = store
          .list<Run>('runs')
          .some((r) => r.request.target.groupChatId === groupChatId && !terminal.has(r.status));
        if (busy) throw new HostError('GROUP_BUSY', { id: groupChatId });

        for (const msg of store.list<GroupMessage>(GROUP_MESSAGES_TABLE)) {
          if (msg.groupChatId === groupChatId) store.remove(GROUP_MESSAGES_TABLE, msg.id);
        }
        for (const sess of store.list<GroupSession>(GROUP_SESSIONS_TABLE)) {
          if (sess.groupChatId === groupChatId) {
            removeSessionMemorySnapshots(store, sess.id);
            store.remove(GROUP_SESSIONS_TABLE, sess.id);
          }
        }
        for (const round of store.list<GroupRound>(GROUP_ROUNDS_TABLE)) {
          if (round.groupChatId === groupChatId) store.remove(GROUP_ROUNDS_TABLE, round.id);
        }
        for (const pref of store.list<
          Item & {
            pins?: Array<{ kind?: string; id?: string }>;
            itemOrder?: Array<{ kind?: string; id?: string }>;
            version?: number;
          }
        >('sidebar_prefs')) {
          const nextPins = Array.isArray(pref.pins)
            ? pref.pins.filter((p) => !(p.kind === 'group' && p.id === groupChatId))
            : pref.pins;
          const nextOrder = Array.isArray(pref.itemOrder)
            ? pref.itemOrder.filter((p) => !(p.kind === 'group' && p.id === groupChatId))
            : pref.itemOrder;
          if (nextPins?.length !== pref.pins?.length || nextOrder?.length !== pref.itemOrder?.length) {
            store.put('sidebar_prefs', {
              ...pref,
              ...(nextPins ? { pins: nextPins } : {}),
              ...(nextOrder ? { itemOrder: nextOrder } : {}),
              version: (pref.version ?? 0) + 1,
              updatedAt: Date.now(),
            });
          }
        }
        store.remove(GROUP_CHATS_TABLE, groupChatId);
      });
      extras?.onGroupChanged?.(groupChatId);
      return { deleted: true, id: groupChatId };
    },

    'groupChats.sessions.list': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      getGroupChat(groupChatId);
      const origin = resolveOriginData(input.origin, {});
      const callerPrincipalId = resolveOriginPrincipal(origin);
      const groupRuns = queryRunsForGroupChat(store, groupChatId);
      const runsBySession = new Map<string, Run[]>();
      for (const r of groupRuns) {
        const sid = r.request.target.groupSessionId ?? r.request.target.sessionId;
        if (!sid) continue;
        const arr = runsBySession.get(sid);
        if (arr) arr.push(r);
        else runsBySession.set(sid, [r]);
      }
      const pendingAttentionByRun = new Map<string, number>();
      for (const att of queryPendingAttentionRecords<Item & { runId?: string; status: string; createdAt: number }>(
        store,
      )) {
        if (typeof att.runId !== 'string') continue;
        pendingAttentionByRun.set(att.runId, (pendingAttentionByRun.get(att.runId) ?? 0) + 1);
      }
      return store
        .list<GroupSession>(GROUP_SESSIONS_TABLE)
        .filter((s) => s.groupChatId === groupChatId && (input.includeArchived === true || !s.archived))
        .map((s) => {
          const sRuns = (runsBySession.get(s.id) ?? []).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
          const activeRuns = sRuns.filter((r) => !terminal.has(r.status));
          const queuedCount = activeRuns.filter((r) => r.status === 'queued').length;
          const isRunning = activeRuns.length > 0;
          let pendingAttentionCount = 0;
          for (const r of activeRuns) {
            const mapped = pendingAttentionByRun.get(r.id) ?? 0;
            const waitingFallback = r.status === 'waiting_approval' || r.status === 'waiting_input' ? 1 : 0;
            pendingAttentionCount += Math.max(mapped, waitingFallback);
          }
          const latestRun = sRuns[0];
          const principalLastReadAt =
            callerPrincipalId === OWNER_PRINCIPAL_ID
              ? Math.max(s.lastReadAt ?? 0, s.readByPrincipal?.[OWNER_PRINCIPAL_ID] ?? 0)
              : (s.readByPrincipal?.[callerPrincipalId] ?? 0);
          const hasRecentError =
            Boolean(latestRun && latestRun.status === 'failed') &&
            (latestRun?.endedAt ?? latestRun?.createdAt ?? 0) > principalLastReadAt;
          const unreadDone =
            !isRunning && typeof s.lastBotMessageAt === 'number' && s.lastBotMessageAt > principalLastReadAt;
          const runtimeSummary: ConversationRuntimeSummary = {
            state: resolveConversationRuntimeState({
              pendingAttentionCount,
              hasRecentError,
              isRunning,
              unreadDone,
            }),
            queuedCount,
            pendingAttentionCount,
            unreadDone,
            ...(s.pinned ? { pinned: true } : {}),
            ...(hasRecentError && latestRun?.error ? { lastError: latestRun.error } : {}),
          };
          return { ...s, runtimeSummary };
        })
        .sort((a, b) => {
          const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
          if (pinDiff !== 0) return pinDiff;
          return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
        });
    },

    'groupChats.sessions.rename': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      const groupSessionId = text(input.groupSessionId ?? input.sessionId, 'groupSessionId', 200);
      const title = text(input.title, 'title', 120);
      const updated = store.transaction(() => {
        const session = getGroupSession(groupChatId, groupSessionId);
        return store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
          ...session,
          title,
          version: session.version + 1,
          updatedAt: Date.now(),
        });
      });
      extras?.onGroupChanged?.(groupChatId, groupSessionId);
      return updated;
    },

    'groupChats.sessions.setPinned': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      const groupSessionId = text(input.groupSessionId ?? input.sessionId, 'groupSessionId', 200);
      if (typeof input.pinned !== 'boolean') {
        throw new HostError('INVALID_FIELD', { field: 'pinned', reason: 'Expected boolean.' });
      }
      const updated = store.transaction(() => {
        const session = getGroupSession(groupChatId, groupSessionId);
        return store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
          ...session,
          pinned: input.pinned as boolean,
          version: session.version + 1,
          updatedAt: Date.now(),
        });
      });
      extras?.onGroupChanged?.(groupChatId, groupSessionId);
      return updated;
    },

    'groupChats.sessions.markRead': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      const groupSessionId = text(input.groupSessionId ?? input.sessionId, 'groupSessionId', 200);
      const origin = resolveOriginData(input.origin, {});
      const callerPrincipalId = resolveOriginPrincipal(origin);
      return store.transaction(() => {
        const session = getGroupSession(groupChatId, groupSessionId);
        const now = Date.now();
        const watermark = Math.max(now, session.lastBotMessageAt ?? 0);
        const readByPrincipal = {
          ...(session.readByPrincipal ?? {}),
          [callerPrincipalId]: watermark,
        };
        return store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
          ...session,
          ...(callerPrincipalId === OWNER_PRINCIPAL_ID ? { lastReadAt: watermark } : {}),
          readByPrincipal,
        });
      });
    },

    'groupChats.sessions.archive': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      const groupSessionId = text(input.groupSessionId ?? input.sessionId, 'groupSessionId', 200);
      const updated = store.transaction(() => {
        const session = getGroupSession(groupChatId, groupSessionId);
        return store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
          ...session,
          archived: true,
          pinned: false,
          version: session.version + 1,
          updatedAt: Date.now(),
        });
      });
      extras?.onGroupChanged?.(groupChatId, groupSessionId);
      return updated;
    },

    'groupChats.sessions.restore': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      const groupSessionId = text(input.groupSessionId ?? input.sessionId, 'groupSessionId', 200);
      const updated = store.transaction(() => {
        getActiveGroupChat(groupChatId);
        const session = getGroupSession(groupChatId, groupSessionId);
        return store.put<GroupSession>(GROUP_SESSIONS_TABLE, {
          ...session,
          archived: false,
          version: session.version + 1,
          updatedAt: Date.now(),
        });
      });
      extras?.onGroupChanged?.(groupChatId, groupSessionId);
      return updated;
    },

    'groupChats.sessions.delete': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      const groupSessionId = text(input.groupSessionId ?? input.sessionId, 'groupSessionId', 200);
      if (input.confirmed !== true) throw new HostError('CONFIRM_REQUIRED');
      store.transaction(() => {
        const session = getGroupSession(groupChatId, groupSessionId);
        const activeRuns = store
          .list<Run>('runs')
          .filter(
            (r) =>
              r.request.trigger === 'group_message' &&
              (r.request.target.groupSessionId === session.id || r.request.target.sessionId === session.id) &&
              !terminal.has(r.status),
          );
        if (activeRuns.length > 0) throw new HostError('CONVERSATION_BUSY');
        for (const msg of listSessionMessages(groupChatId, session.id)) {
          store.remove(GROUP_MESSAGES_TABLE, msg.id);
        }
        for (const round of store.list<GroupRound>(GROUP_ROUNDS_TABLE)) {
          if (round.groupSessionId === session.id) store.remove(GROUP_ROUNDS_TABLE, round.id);
        }
        removeSessionMemorySnapshots(store, session.id);
        store.remove(GROUP_SESSIONS_TABLE, session.id);
      });
      extras?.onGroupChanged?.(groupChatId, groupSessionId);
      return { deleted: true, groupSessionId };
    },

    'groupChats.sessions.create': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      const gc = getActiveGroupChat(groupChatId);
      const origin = resolveOriginData(input.origin, {});
      const principalId = resolveOriginPrincipal(origin);
      const policy = resolveCallerPolicy(principalId);
      const groupMode = policy ? getGroupGrantMode(policy, groupChatId) : 'chat_shared';
      const title = optionalText(input.title, 'title', 120) ?? gc.name;
      const visibility: 'private' | 'shared' =
        principalId === OWNER_PRINCIPAL_ID
          ? input.visibility === 'private'
            ? 'private'
            : 'shared'
          : groupMode === 'chat_shared'
            ? 'shared'
            : 'private';
      const created = createSessionRecord(groupChatId, title, principalId, visibility);
      extras?.onGroupChanged?.(groupChatId, created.id);
      return created;
    },

    'groupChats.messages.page': (input) => {
      const groupChatId = text(input.groupChatId, 'groupChatId', 200);
      const groupSessionId = text(input.groupSessionId ?? input.sessionId, 'groupSessionId', 200);
      getGroupSession(groupChatId, groupSessionId);
      const before =
        input.beforeSeq === undefined ? undefined : integer(input.beforeSeq, 'beforeSeq', 1, Number.MAX_SAFE_INTEGER);
      const limit = input.limit === undefined ? 50 : integer(input.limit, 'limit', 1, 200);
      const all = listSessionMessages(groupChatId, groupSessionId).filter(
        (m) => !m.hiddenNoReply && (before === undefined || m.seq < before),
      );
      const items = all.slice(-limit);
      return {
        items,
        nextBeforeSeq: all.length > items.length ? items[0]?.seq : undefined,
      };
    },

    'groupChats.rounds.get': (input) => {
      const roundId = text(input.roundId ?? input.id, 'roundId', 200);
      const found = store.get<GroupRound>(GROUP_ROUNDS_TABLE, roundId);
      if (!found) throw new HostError('ROUND_NOT_FOUND');
      return found;
    },

    'groupChats.send': (input) => {
      const groupChatId = text(input.groupChatId ?? input.id, 'groupChatId', 200);
      const rawText = text(input.text, 'text');
      const reqId = requestId(input);
      const origin = resolveOriginData(input.origin, { kind: 'desktop' });
      const principalId = resolveOriginPrincipal(origin);
      const callerPolicy = resolveCallerPolicy(principalId);
      const groupMode = callerPolicy ? getGroupGrantMode(callerPolicy, groupChatId) : 'chat_shared';
      const senderDisplayName =
        callerPolicy && !isOwnerPolicy(callerPolicy)
          ? callerPolicy.displayName
          : typeof origin.deviceName === 'string' && origin.deviceName.trim()
            ? 'You'
            : 'You';
      const replyToMessageId = optionalText(input.replyToMessageId, 'replyToMessageId', 200);
      const attachmentIds = Array.isArray(input.attachmentIds)
        ? input.attachmentIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : [];

      const result = store.transaction(() => {
        const groupChat = getActiveGroupChat(groupChatId);
        const requestedSessionId = optionalText(input.groupSessionId ?? input.sessionId, 'groupSessionId', 200);
        const session = requestedSessionId
          ? getGroupSession(groupChatId, requestedSessionId, true)
          : (latestActiveSessionForPrincipal(groupChatId, principalId, groupMode) ??
            createSessionRecord(
              groupChatId,
              heading(renderMentionDisplayText(rawText), groupChat.name),
              principalId,
              principalId === OWNER_PRINCIPAL_ID || groupMode === 'chat_shared' ? 'shared' : 'private',
            ));

        const receiptKey = `${groupChatId}:${principalId}:${reqId}`;
        const fingerprint = digest({ groupSessionId: session.id, rawText, replyToMessageId, attachmentIds });
        const previous = store.get<GroupRequestReceipt>(GROUP_REQUESTS_TABLE, receiptKey);
        if (previous) {
          if (previous.fingerprint !== fingerprint) throw new HostError('REQUEST_CONFLICT');
          return {
            groupChatId: previous.groupChatId,
            groupSessionId: previous.groupSessionId,
            messageId: previous.messageId,
            roundId: previous.roundId,
            runIds: previous.runIds,
          };
        }

        // Resolve eligible members (enforcing M18 Confused-Deputy filtering for non-owners).
        const eligibleMembers = eligibleMembersForPrincipal(groupChat, callerPolicy, true);
        if (eligibleMembers.length === 0) throw new HostError('GROUP_NO_ELIGIBLE_MEMBERS');

        // Parse explicit @mentions and reject ambiguous hand-typed names rather than guessing.
        const parsedMentions = parseGroupMentions(rawText, eligibleMembers);
        if (parsedMentions.ambiguousNames.length > 0) {
          throw new HostError('AMBIGUOUS_BOT_MENTION', { names: parsedMentions.ambiguousNames });
        }

        // Resolve reply target if provided.
        let replyTargetMessage: GroupMessage | undefined;
        let replyPreview: string | undefined;
        if (replyToMessageId) {
          const found = store.get<GroupMessage>(GROUP_MESSAGES_TABLE, replyToMessageId);
          if (found && found.groupChatId === groupChatId && found.groupSessionId === session.id) {
            replyTargetMessage = found;
            const snippet = renderMentionDisplayText(found.text).replace(/\s+/g, ' ').trim();
            replyPreview = snippet.slice(0, 120) + (snippet.length > 120 ? '…' : '');
          }
        }

        // Deterministic routing precedence (DEC-02 & DEC-03).
        let targets: Bot[] = [];
        let routingReason: GroupRoutingReason = 'lead';
        const eligibleById = new Map(eligibleMembers.map((b) => [b.id, b]));

        if (parsedMentions.mentionedBotIds.length > 0) {
          targets = parsedMentions.mentionedBotIds
            .map((id) => eligibleById.get(id))
            .filter((b): b is Bot => Boolean(b));
          routingReason = parsedMentions.mentionedAll ? 'mention_all' : 'mention';
        } else if (
          replyTargetMessage?.sender.kind === 'bot' &&
          replyTargetMessage.sender.botId &&
          eligibleById.has(replyTargetMessage.sender.botId)
        ) {
          targets = [eligibleById.get(replyTargetMessage.sender.botId)!];
          routingReason = 'reply';
        } else if (groupChat.defaultResponder === 'mentions_only') {
          targets = [];
        } else {
          // 'lead' (default) or P0 fallback for 'auto': route deterministically to leadBotId (or first eligible).
          const lead = eligibleById.get(groupChat.leadBotId) ?? eligibleMembers[0]!;
          targets = [lead];
          routingReason = 'lead';
        }

        const messageId = `gmsg_${randomUUID()}`;
        const userMsg = writeGroupMessage(
          session,
          { kind: 'user', principalId, displayName: senderDisplayName },
          rawText,
          {
            id: messageId,
            ...(parsedMentions.mentionedBotIds.length > 0 ? { mentionedBotIds: parsedMentions.mentionedBotIds } : {}),
            ...(parsedMentions.mentionedAll ? { mentionedAll: true } : {}),
            ...(replyTargetMessage ? { replyToMessageId: replyTargetMessage.id, replyPreview } : {}),
          },
        );

        const contextRefs: StructuredContextRef[] = Array.isArray(input.contextRefs)
          ? (input.contextRefs as unknown[])
              .slice(0, 32)
              .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'))
              .filter(
                (e) =>
                  typeof e.kind === 'string' &&
                  ['bot', 'file', 'dir', 'skill', 'flow', 'session'].includes(e.kind) &&
                  typeof e.id === 'string' &&
                  e.id.trim().length > 0,
              )
              .map((e) => ({
                kind: e.kind as StructuredContextRef['kind'],
                id: String(e.id).trim(),
                label:
                  typeof e.label === 'string' && e.label.trim() ? e.label.trim().slice(0, 200) : String(e.id).trim(),
              }))
          : [];

        const { round, runIds } = dispatchMemberRuns({
          groupChat,
          session: store.get<GroupSession>(GROUP_SESSIONS_TABLE, session.id) ?? session,
          triggerMessage: userMsg,
          targets,
          routingReason,
          origin,
          principalId,
          requestKeyPrefix: `group:${groupChatId}:${reqId}`,
          replyPreview,
          attachmentIds,
          ...(contextRefs.length ? { contextRefs } : {}),
        });

        const output = {
          groupChatId,
          groupSessionId: session.id,
          messageId: userMsg.id,
          ...(round ? { roundId: round.id } : {}),
          runIds,
        };
        store.put<GroupRequestReceipt>(GROUP_REQUESTS_TABLE, {
          id: receiptKey,
          fingerprint,
          ...output,
        });
        return output;
      });

      extras?.onGroupChanged?.(result.groupChatId, result.groupSessionId);
      return result;
    },

    'groupChats.cancelRound': (input) => {
      const roundId = text(input.roundId ?? input.id, 'roundId', 200);
      const round = store.get<GroupRound>(GROUP_ROUNDS_TABLE, roundId);
      if (!round) throw new HostError('ROUND_NOT_FOUND');
      for (const runId of round.activeRunIds) {
        const run = store.get<Run>('runs', runId);
        if (run && !terminal.has(run.status)) {
          try {
            runs.cancel(runId);
          } catch {
            // Continue cancelling sibling runs even if one already settled.
          }
        }
      }
      refreshRoundState(roundId);
      extras?.onGroupChanged?.(round.groupChatId, round.groupSessionId);
      return store.get<GroupRound>(GROUP_ROUNDS_TABLE, roundId) ?? round;
    },

    'groupChats.cancelMemberRun': (input) => {
      const runId = text(input.runId ?? input.id, 'runId', 200);
      const run = store.get<Run>('runs', runId);
      if (run?.request.trigger !== 'group_message') throw new HostError('RUN_NOT_FOUND');
      const cancelled = runs.cancel(runId);
      if (run.request.target.groupRoundId) {
        refreshRoundState(run.request.target.groupRoundId);
      }
      if (run.request.target.groupChatId) {
        extras?.onGroupChanged?.(run.request.target.groupChatId, run.request.target.groupSessionId);
      }
      return cancelled;
    },

    'groupChats.retry': (input) => {
      const failedRunId = text(input.runId, 'runId', 200);
      const failedRun = store.get<Run>('runs', failedRunId);
      if (failedRun?.request.trigger !== 'group_message') throw new HostError('RUN_NOT_FOUND');
      const groupChatId = failedRun.request.target.groupChatId;
      const groupSessionId = failedRun.request.target.groupSessionId;
      const triggerMessageId =
        typeof failedRun.request.input?.messageId === 'string' ? failedRun.request.input.messageId : undefined;
      if (!groupChatId || !groupSessionId || !triggerMessageId) throw new HostError('RUN_NOT_FOUND');

      const origin = resolveOriginData(input.origin, { kind: 'desktop' });
      const principalId = resolveOriginPrincipal(origin);
      const reqId = requestId(input);

      const retried = store.transaction(() => {
        const groupChat = getActiveGroupChat(groupChatId);
        const session = getGroupSession(groupChatId, groupSessionId, true);
        const triggerMessage = store.get<GroupMessage>(GROUP_MESSAGES_TABLE, triggerMessageId);
        if (!triggerMessage || triggerMessage.groupSessionId !== groupSessionId) {
          throw new HostError('MESSAGE_NOT_FOUND');
        }
        const bot = getActiveBot(failedRun.request.executor.id);
        if (!groupChat.memberBotIds.includes(bot.id)) throw new HostError('BOT_NOT_IN_GROUP');
        const reason = (failedRun.request.input?.routingReason as GroupRoutingReason | undefined) ?? 'lead';
        const { round, runIds } = dispatchMemberRuns({
          groupChat,
          session,
          triggerMessage,
          targets: [bot],
          routingReason: reason,
          origin,
          principalId,
          requestKeyPrefix: `group-retry:${groupChatId}:${reqId}`,
        });
        return {
          groupChatId,
          groupSessionId,
          roundId: round?.id,
          runId: runIds[0],
        };
      });
      extras?.onGroupChanged?.(groupChatId, groupSessionId);
      return retried;
    },
  };

  return {
    getGroupChat,
    getGroupSession,
    prepare,
    validatePrepared,
    settle,
    handlers,
  };
}

export type GroupChatsDomain = ReturnType<typeof createGroupChats>;
