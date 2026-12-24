import {
  HostError,
  type Data,
  type Execution,
  type Handlers,
  type Item,
  type ModelSelection,
  type Models,
  type PromptMessage,
  type Store,
} from '../../shared/host';
import { redactInlineSecrets } from '../policy/redact';
import { isNonOwnerChannelOrigin } from '../policy/trusted-policy';
import { createRemoteAclStore, isOwnerPolicy, OWNER_PRINCIPAL_ID, type RemoteAclStore } from '../remote/acl';
import { id, optionalText, text } from './common';
import { readWorkspaceInstructions } from './context';
import { STORE_TABLES } from '../../shared/store-tables';

const MAX_CONTEXT_MESSAGES = 50;
const MAX_CONTEXT_BYTES = 48 * 1024;
const MAX_EARLIER_BYTES = 24 * 1024;
const MAX_QUESTION_CHARS = 8_000;
const MAX_QUOTE_CHARS = 4_000;
const MAX_WORKSPACE_INSTRUCTIONS_CHARS = 4_000;

type BotRecord = Item & {
  name: string;
  role: string;
  archived?: boolean;
  selection?: ModelSelection;
  workspacePath?: string;
};

type SessionRecord = Item & {
  botId: string;
  title: string;
  archived?: boolean;
};

type MessageRecord = Item & {
  botId: string;
  sessionId: string;
  seq: number;
  role: 'user' | 'assistant' | 'system';
  kind?: 'message' | 'compaction';
  text: string;
  deleted?: boolean;
};

export type SideQuestionTurn = {
  question: string;
  answer: string;
};

export type SideQuestionResult = {
  answer: string;
  modelId?: string;
  durationMs: number;
};

function trimToBytes(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
  let end = Math.min(input.length, maxBytes);
  while (end > 0 && Buffer.byteLength(input.slice(0, end), 'utf8') > maxBytes) {
    end -= Math.max(1, Math.floor((Buffer.byteLength(input.slice(0, end), 'utf8') - maxBytes) / 2));
  }
  return input.slice(0, Math.max(0, end));
}

function sanitizeEarlier(raw: unknown): SideQuestionTurn[] {
  if (!Array.isArray(raw)) return [];
  const turns: SideQuestionTurn[] = [];
  let usedBytes = 0;
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Data;
    const q = typeof obj.question === 'string' ? obj.question.trim().slice(0, 4000) : '';
    const a = typeof obj.answer === 'string' ? obj.answer.trim().slice(0, 8000) : '';
    if (!q || !a) continue;
    const bytes = Buffer.byteLength(q, 'utf8') + Buffer.byteLength(a, 'utf8');
    if (usedBytes + bytes > MAX_EARLIER_BYTES) break;
    usedBytes += bytes;
    turns.push({ question: q, answer: a });
  }
  return turns;
}

/**
 * Stateless Side Question domain.
 * Answers ad-hoc questions alongside an active BOT conversation using read-only context
 * (up to 50 plain messages / 48 KB + ephemeral side history / 24 KB) with ZERO tools,
 * ZERO database persistence, ZERO native handle mutation, and ZERO memory/compaction side effects.
 */
export function createSideQuestion(store: Store, models: Models, extras?: { aclStore?: RemoteAclStore }) {
  const aclStore = extras?.aclStore ?? createRemoteAclStore(store);

  async function ask(input: Data): Promise<SideQuestionResult> {
    const botId = text(input.botId, 'botId', 200);
    const sessionId = optionalText(input.sessionId, 'sessionId', 200);
    const question = text(input.question, 'question', MAX_QUESTION_CHARS);
    const quote = optionalText(input.quote, 'quote', MAX_QUOTE_CHARS);
    const earlier = sanitizeEarlier(input.earlier);
    const origin =
      input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
        ? (input.origin as Data)
        : undefined;
    const isExternalGroup = origin?.kind === 'channel' && origin.chatType === 'group';
    const isNonOwnerChannel = isNonOwnerChannelOrigin(origin);
    const principalId =
      typeof origin?.principalId === 'string' && origin.principalId.trim()
        ? origin.principalId.trim()
        : OWNER_PRINCIPAL_ID;
    const callerPolicy = principalId !== OWNER_PRINCIPAL_ID ? aclStore.resolvePolicy(principalId) : undefined;
    const isNonOwnerPrincipal = Boolean(callerPolicy && !isOwnerPolicy(callerPolicy));
    const isNonOwner = isNonOwnerPrincipal || isNonOwnerChannel;
    const workspaceAllowed =
      !isExternalGroup &&
      !isNonOwnerChannel &&
      (!isNonOwnerPrincipal || callerPolicy?.capabilities.workspaceBrowseAndDiff === true);

    const bot = store.get<BotRecord>(STORE_TABLES.bots, botId);
    if (!bot || bot.archived) throw new HostError('BOT_NOT_FOUND');

    let sessionTitle = '';
    const transcriptLines: string[] = [];
    if (sessionId) {
      const session = store.get<SessionRecord>(STORE_TABLES.bot_sessions, sessionId);
      if (!session || session.botId !== botId) throw new HostError('SESSION_NOT_FOUND');
      sessionTitle = session.title;
      const messages = store
        .list<MessageRecord>(STORE_TABLES.messages)
        .filter(
          (m) =>
            m.botId === botId &&
            m.sessionId === sessionId &&
            !m.deleted &&
            m.kind !== 'compaction' &&
            (m.role === 'user' || m.role === 'assistant'),
        )
        .sort((a, b) => a.seq - b.seq)
        .slice(-MAX_CONTEXT_MESSAGES);

      let usedBytes = 0;
      const kept: string[] = [];
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]!;
        const speaker = msg.role === 'user' ? 'User' : bot.name;
        const redactedText = redactInlineSecrets(msg.text.trim(), '[REDACTED]');
        const line = `${speaker}: ${redactedText}`;
        const bytes = Buffer.byteLength(line, 'utf8') + 1;
        if (usedBytes + bytes > MAX_CONTEXT_BYTES) {
          if (!kept.length) kept.unshift(trimToBytes(line, MAX_CONTEXT_BYTES));
          break;
        }
        usedBytes += bytes;
        kept.unshift(line);
      }
      transcriptLines.push(...kept);
    }

    const systemParts = [
      `You are answering an ephemeral, stateless side question alongside a conversation with BOT "${bot.name}".`,
      `BOT role (read-only background): ${redactInlineSecrets(bot.role.slice(0, 1200), '[REDACTED]')}`,
      'Rules: Answer directly and concisely. You have NO tools and cannot modify files, memories, or conversation state. Do not pretend to execute commands or edits.',
    ];
    const workspaceDoc =
      workspaceAllowed && bot.workspacePath ? readWorkspaceInstructions(bot.workspacePath) : undefined;
    if (workspaceDoc?.content) {
      const safeInstructions = redactInlineSecrets(workspaceDoc.content, '[REDACTED]').slice(
        0,
        MAX_WORKSPACE_INSTRUCTIONS_CHARS,
      );
      systemParts.push(
        `Read-only workspace instructions (${workspaceDoc.fileName}):\n<workspace_instructions readonly="true">\n${safeInstructions}\n</workspace_instructions>`,
      );
    }
    if (transcriptLines.length) {
      systemParts.push(
        `Read-only excerpt of the current main conversation${sessionTitle ? ` ("${sessionTitle}")` : ''}:\n---\n${transcriptLines.join('\n')}\n---`,
      );
    }

    const promptMessages: PromptMessage[] = [{ role: 'system', content: systemParts.join('\n\n') }];
    for (const turn of earlier) {
      promptMessages.push({ role: 'user', content: redactInlineSecrets(turn.question, '[REDACTED]') });
      promptMessages.push({ role: 'assistant', content: redactInlineSecrets(turn.answer, '[REDACTED]') });
    }
    const safeQuote = quote ? redactInlineSecrets(quote, '[REDACTED]') : undefined;
    const finalQuestion = safeQuote
      ? `Quoted passage from main conversation:\n> ${safeQuote.replace(/\n/g, '\n> ')}\n\nQuestion: ${question}`
      : question;
    promptMessages.push({ role: 'user', content: finalQuestion });

    const startedAt = Date.now();
    const controller = new AbortController();
    let streamed = '';
    const ephemeralRunId = `side-q:${id()}`;

    const execution: Execution = {
      run: {
        id: ephemeralRunId,
        request: {
          requestId: ephemeralRunId,
          trigger: 'bot_message',
          executor: { kind: 'bot', id: botId },
          target: {},
          input: { text: finalQuestion },
          ...(origin ? { origin } : {}),
        },
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: startedAt,
        updatedAt: startedAt,
      },
      prepared: {
        selection: bot.selection,
        messages: promptMessages,
        tools: [],
        sessionMode: 'new_ephemeral',
        metadata: { statelessSideQuestion: true, ...(isNonOwner ? { nonOwner: true } : {}) },
      },
      signal: controller.signal,
      attempt: () => `attempt:${ephemeralRunId}`,
      delta: (chunk) => {
        streamed += chunk;
      },
      phase: () => {},
      callTool: async () => {
        throw new HostError('SIDE_QUESTION_TOOLS_DISABLED');
      },
      ask: async () => {
        throw new HostError('SIDE_QUESTION_INTERACTION_DISABLED');
      },
    };

    const result = await models.execute(execution);
    const answer = (result.text ?? streamed).trim();
    if (!answer) throw new HostError('SIDE_QUESTION_EMPTY');
    return {
      answer,
      modelId: typeof result.data?.modelId === 'string' ? result.data.modelId : undefined,
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  }

  const handlers: Handlers = {
    'conversations.askSideQuestion': (input) => ask(input),
  };

  return { handlers, ask };
}
