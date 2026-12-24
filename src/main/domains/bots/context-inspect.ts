import type { Data, Store } from '../../../shared/host';
import type { MemorySnapshot } from '../../context/memory-helpers';
import { canAccessBotMemory, isOwnerPolicy, type RemoteAclStore } from '../../remote/acl';
import { optionalText, text } from '../common';
import { inspectSessionContext } from '../context';
import { resolveSessionProjectForCaller } from '../projects/rollover';
import { resolveCallerOriginAndPolicy } from './conversation-ops';
import type { Bot, Message, Session } from './types';

export function inspectBotConversationContext(params: {
  store: Store;
  input: Data;
  aclStore?: RemoteAclStore;
  getBot: (botId: string) => Bot;
  getSession: (botId: string, sessionId: string) => Session;
  sessionMessages: (botId: string, sessionId: string) => Message[];
  memory: (botId: string) => MemorySnapshot;
  latestSessionReportedContext: (
    botId: string,
    sessionId: string,
    opts: { restrictedNonOwner: boolean; principalId: string },
  ) => { tokens: number; live?: boolean } | undefined;
  hasPreparedPreCompaction?: (bot: Bot, session: Session) => boolean;
}) {
  const {
    store,
    input,
    aclStore,
    getBot,
    getSession,
    sessionMessages,
    memory,
    latestSessionReportedContext,
    hasPreparedPreCompaction,
  } = params;
  const botId = text(input.botId, 'botId', 200);
  const bot = getBot(botId);
  const sessionId = optionalText(input.sessionId, 'sessionId', 200);
  const session = sessionId ? getSession(botId, sessionId) : undefined;
  const messages = sessionId ? sessionMessages(botId, sessionId) : [];
  const { principalId: callerPrincipalId, policy: callerPolicy } = resolveCallerOriginAndPolicy(input, aclStore);
  const nonOwner = Boolean(callerPolicy && !isOwnerPolicy(callerPolicy));
  const memoryAllowed = !nonOwner || (callerPolicy ? canAccessBotMemory(callerPolicy, botId) : false);
  const workspaceAllowed = !nonOwner || callerPolicy?.capabilities.workspaceBrowseAndDiff === true;
  const allowHostMcpAndCua = !nonOwner || callerPolicy?.capabilities.allowHostMcpAndCua === true;
  const remembered = memoryAllowed ? memory(botId) : { items: [], essentialItems: [], searchableCount: 0 };
  const restrictedNonOwner = nonOwner && !(memoryAllowed && workspaceAllowed && allowHostMcpAndCua);
  const reportedContext = sessionId
    ? latestSessionReportedContext(botId, sessionId, {
        restrictedNonOwner,
        principalId: callerPrincipalId,
      })
    : undefined;
  const sessionProject = session?.projectId
    ? resolveSessionProjectForCaller(store, 'bot', botId, session.projectId, callerPolicy)
    : undefined;
  const breakdown = inspectSessionContext(store, {
    botId,
    sessionId,
    botName: bot.name,
    botRole: bot.role,
    workspacePath: workspaceAllowed ? (sessionProject?.rootPath ?? bot.workspacePath) : undefined,
    selection: session?.modelOverride ?? bot.selection,
    memories: memoryAllowed ? (remembered.essentialItems ?? remembered.items) : [],
    messages,
    lastReportedContextTokens: reportedContext?.tokens,
    liveReported: reportedContext?.live === true,
    planMode: session?.planMode === true,
    searchableMemoryCount: memoryAllowed ? (remembered.searchableCount ?? 0) : 0,
    nonOwner,
    memoryAllowed,
    allowHostMcpAndCua,
  });
  return session && !nonOwner && hasPreparedPreCompaction?.(bot, session)
    ? { ...breakdown, preCompactionReady: true }
    : breakdown;
}
