/**
 * Built-in structured clarification tools (`ask_user` and `withdraw_ask_user`).
 *
 * By default, `ask_user` pauses the active interactive 1:1 BOT turn via
 * `execution.ask('input', ...)` to collect 1-3 concise structured answers
 * (`single_select`, `multi_select`, or `text`) and resumes execution within
 * the same turn.
 *
 * Extensions:
 * - `isSecret: true` (text questions only): renders masked input on Desktop & Mobile,
 *   excludes the card from direct chat-box reply, and redacts persisted responses so
 *   one-time codes/PINs never reach SQLite or chat history. Durable credentials
 *   (`api_key`, `access_token`, `private_key`, etc.) remain forbidden and must use
 *   `request_secret_handoff`.
 * - `nonBlocking: true`: posts a pending `ask_user` card without parking the run
 *   in `waiting_input` (mutually exclusive with `isSecret`), returning immediately
 *   with `{ status: 'pending', nonBlocking: true, attentionId, questionIds }`.
 * - `withdraw_ask_user`: cancels an unanswered pending `nonBlocking` `ask_user` card
 *   owned by the current BOT/session.
 */

import { z } from 'zod';
import { HostError, type Data, type Execution, type Run } from '../../shared/host';
import { isUnattendedFailClosedRun } from '../policy/trusted-policy';
import { resolveRunPrincipalId } from '../remote/acl/grants';
import { advertisedJsonSchema, defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';

export const REDACTED_SECRET_INPUT_PLACEHOLDER = '[redacted secret input]';

const SECRET_PROMPT_RE =
  /\b(?:password|passwd|api[\s_-]?key|access[\s_-]?token|secret[\s_-]?key|private[\s_-]?key|otp|verification\s+code)\b|密码|密钥|令牌|验证码/i;

const DURABLE_CREDENTIAL_PROMPT_RE =
  /\b(?:api[\s_-]?key|access[\s_-]?token|refresh[\s_-]?token|secret[\s_-]?key|private[\s_-]?key|ssh[\s_-]?key|client[\s_-]?secret|bearer[\s_-]?token|(?:database|db|smtp|redis|postgres(?:ql)?|mysql|ssh)[\s_-]?password)\b|API\s*密钥|私钥|访问令牌|刷新令牌/i;

const askOptionSchema = z.strictObject({
  value: z.string().trim().min(1).max(120),
  label: z.string().trim().min(1).max(120),
  description: z.string().trim().max(200).optional(),
});

const askQuestionSchema = z.strictObject({
  id: z.string().trim().min(1).max(64).optional(),
  header: z.string().trim().min(1).max(60).optional(),
  question: z.string().trim().min(1).max(400),
  type: z.enum(['single_select', 'multi_select', 'text']).optional(),
  options: z.array(askOptionSchema).min(2).max(8).optional(),
  required: z.boolean().optional(),
  allowOther: z.boolean().optional(),
  isSecret: z.boolean().optional(),
});

export const askUserSchema = z.strictObject({
  title: z.string().trim().min(1).max(120).optional(),
  questions: z.array(askQuestionSchema).min(1).max(3),
  nonBlocking: z.boolean().optional(),
});

const eagerAskOptionSchema = z.strictObject({
  value: z.string().trim().min(1).max(120),
  label: z.string().trim().min(1).max(120),
});

const eagerAskQuestionSchema = z.strictObject({
  question: z.string().trim().min(1).max(400),
  type: z.enum(['single_select', 'multi_select', 'text']).optional(),
  options: z.array(eagerAskOptionSchema).min(2).max(8).optional(),
  isSecret: z.boolean().optional(),
});

const eagerAskUserSchema = z.strictObject({
  title: z.string().trim().min(1).max(120).optional(),
  questions: z.array(eagerAskQuestionSchema).min(1).max(3),
  nonBlocking: z.boolean().optional(),
});

const FULL_ASK_USER_JSON_SCHEMA = advertisedJsonSchema(askUserSchema);

export const ASK_USER_SPEC: BuiltinToolSpec = {
  ...defineBuiltinTool({
    name: 'ask_user',
    domain: 'presentation',
    description: 'Ask 1-3 questions.',
    guidance:
      'Use ask_user when missing 1-3 key choices blocks creating a BOT/Flow or completing a multi-step task. Optional per-question fields: id, header, required, allowOther, options[].description. Use isSecret: true only for one-time codes/PINs; never ask for durable credentials — use request_secret_handoff.',
    searchAlias: 'ask_user clarify question prompt choice options 追问 澄清 确认选项 询问用户',
    schema: askUserSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    approvalTier: 'L0_auto',
    exposure: 'direct',
  }),
  inputSchema: advertisedJsonSchema(eagerAskUserSchema),
};

/**
 * Returns true when an unwrapped `ask_user` invocation contains any `isSecret: true` question.
 */
export function hasSecretAskUserInput(toolName: string, input: unknown): boolean {
  if (toolName !== ASK_USER_SPEC.name || !input || typeof input !== 'object' || Array.isArray(input)) {
    return false;
  }
  const questions = (input as { questions?: unknown }).questions;
  return (
    Array.isArray(questions) &&
    questions.some((q) => Boolean(q && typeof q === 'object' && (q as { isSecret?: unknown }).isSecret === true))
  );
}

/**
 * Formats an answered non-blocking `ask_user` payload into clean human-readable lines
 * referencing each question prompt rather than raw JSON.
 */
export function formatNonBlockingAskUserAnswer(details: Data | undefined, rawAnswer: unknown): string {
  const rawStr = typeof rawAnswer === 'string' ? rawAnswer.trim() : '';
  const questionsRaw = Array.isArray(details?.questions) ? details.questions : [];
  const questions = questionsRaw
    .filter((q): q is Data => Boolean(q && typeof q === 'object' && !Array.isArray(q)))
    .map((q, index) => ({
      id: typeof q.id === 'string' && q.id.trim() ? q.id.trim() : `q${index + 1}`,
      prompt: typeof q.question === 'string' && q.question.trim() ? q.question.trim() : `Question ${index + 1}`,
      options: Array.isArray(q.options)
        ? q.options.filter((opt): opt is { value: string; label: string } =>
            Boolean(opt && typeof opt === 'object' && typeof (opt as Data).value === 'string'),
          )
        : undefined,
    }));

  const formatAnswerValue = (value: unknown, options?: Array<{ value: string; label: string }>): string => {
    const labelFor = (item: unknown): string => {
      const text = typeof item === 'string' ? item : String(item ?? '');
      const matched = options?.find((opt) => opt.value === text && typeof opt.label === 'string' && opt.label.trim());
      return matched ? matched.label.trim() : text;
    };
    if (Array.isArray(value)) {
      return value.map(labelFor).filter(Boolean).join(', ');
    }
    return labelFor(value);
  };

  let answersMap: Record<string, unknown> | undefined;
  if (rawAnswer && typeof rawAnswer === 'object' && !Array.isArray(rawAnswer)) {
    const obj = rawAnswer as Record<string, unknown>;
    answersMap =
      obj.answers && typeof obj.answers === 'object' && !Array.isArray(obj.answers) && Object.keys(obj).length === 1
        ? (obj.answers as Record<string, unknown>)
        : obj;
  } else if (rawStr.startsWith('{')) {
    try {
      const decoded = JSON.parse(rawStr) as unknown;
      if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
        const obj = decoded as Record<string, unknown>;
        answersMap =
          obj.answers && typeof obj.answers === 'object' && !Array.isArray(obj.answers) && Object.keys(obj).length === 1
            ? (obj.answers as Record<string, unknown>)
            : obj;
      }
    } catch {
      // Non-JSON free-text reply; handled below.
    }
  }

  if (answersMap) {
    const lines: string[] = [];
    const seen = new Set<string>();
    for (const q of questions) {
      if (!Object.hasOwn(answersMap, q.id)) continue;
      seen.add(q.id);
      const formatted = formatAnswerValue(answersMap[q.id], q.options);
      if (formatted) lines.push(`Answer to "${q.prompt}": ${formatted}`);
    }
    for (const [key, val] of Object.entries(answersMap)) {
      if (seen.has(key)) continue;
      const formatted = formatAnswerValue(val);
      if (formatted) lines.push(`Answer to "${key}": ${formatted}`);
    }
    if (lines.length > 0) return lines.join('\n');
  }

  if (rawStr) {
    if (questions.length === 1) {
      return `Answer to "${questions[0]!.prompt}": ${rawStr}`;
    }
    const summaryPrompt = typeof details?.question === 'string' ? details.question.trim() : '';
    if (summaryPrompt) {
      return `Answer to "${summaryPrompt}": ${rawStr}`;
    }
    return rawStr;
  }

  return typeof rawAnswer === 'string' ? rawAnswer : JSON.stringify(rawAnswer);
}

export const withdrawAskUserSchema = z.strictObject({
  attentionId: z.string().trim().min(1).max(200).describe('Attention ID of the pending non-blocking ask_user card.'),
  reason: z.string().trim().max(200).optional().describe('Optional brief reason for withdrawing the question.'),
});

export const WITHDRAW_ASK_USER_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'withdraw_ask_user',
  domain: 'presentation',
  description: 'Withdraw an unanswered non-blocking ask_user question.',
  guidance:
    'Use withdraw_ask_user to cancel a pending non-blocking ask_user card when the question is no longer needed.',
  searchAlias: 'withdraw_ask_user cancel dismiss question ask_user 撤回 取消 提问',
  schema: withdrawAskUserSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export interface AskUserDeps {
  execution: Execution;
  input: Data;
  intent: () => void;
  createNonBlockingAskUser?: (params: { run: Run; summary: string; details: Data }) => { id: string };
}

export interface WithdrawAskUserDeps {
  execution: Execution;
  input: Data;
  intent: () => void;
  withdrawNonBlockingAskUser?: (
    attentionId: string,
    scope: { botId: string; sessionId?: string; principalId?: string },
    reason?: string,
  ) => { attentionId: string; withdrawn: boolean; status: string; version?: number };
}

const DIRECT_CHAT_REPLY_NOTE =
  'The user answered directly in the chat message box. Treat their reply as the answer to your question(s) and continue without reopening the same ask_user card.';

function extractDirectChatReply(response: Data): { text: string; rawText?: string; messageId?: string } | undefined {
  const answerObj =
    response.answer && typeof response.answer === 'object' && !Array.isArray(response.answer)
      ? (response.answer as Data)
      : undefined;
  if (answerObj?.answeredViaChatMessage === true) {
    const text = typeof answerObj.text === 'string' ? answerObj.text.trim() : '';
    if (!text) return undefined;
    const rawText = typeof answerObj.rawText === 'string' ? answerObj.rawText.trim() : undefined;
    const messageId =
      typeof answerObj.messageId === 'string' && answerObj.messageId.trim() ? answerObj.messageId.trim() : undefined;
    return { text, ...(rawText ? { rawText } : {}), ...(messageId ? { messageId } : {}) };
  }
  if (response.answeredViaChatMessage === true) {
    const textCandidate =
      typeof response.text === 'string' ? response.text : typeof response.answer === 'string' ? response.answer : '';
    const text = textCandidate.trim();
    if (!text) return undefined;
    const rawText = typeof response.rawText === 'string' ? response.rawText.trim() : undefined;
    const messageId =
      typeof response.messageId === 'string' && response.messageId.trim() ? response.messageId.trim() : undefined;
    return { text, ...(rawText ? { rawText } : {}), ...(messageId ? { messageId } : {}) };
  }
  return undefined;
}

function assertInteractiveBotConversation(run: Run, toolName: string): void {
  const isGroupChannel = run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
  const isNativeGroupChat = run.request.trigger === 'group_message' || run.request.origin?.isGroupChat === true;
  if (
    run.request.executor.kind !== 'bot' ||
    run.request.trigger !== 'bot_message' ||
    isGroupChannel ||
    isNativeGroupChat ||
    isUnattendedFailClosedRun(run)
  ) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName,
      reason: `${toolName} is only available in interactive 1:1 BOT conversations.`,
    });
  }
}

export async function executeAskUser(deps: AskUserDeps): Promise<Data> {
  const { execution, input, intent } = deps;
  const run = execution.run;
  assertInteractiveBotConversation(run, ASK_USER_SPEC.name);

  const parsed = parseToolArguments(ASK_USER_SPEC.name, askUserSchema, input, FULL_ASK_USER_JSON_SCHEMA);
  const normalizedQuestions = parsed.questions.map((q, index) => {
    const inferredType = q.type ?? (q.options && q.options.length > 0 ? 'single_select' : 'text');
    if (q.isSecret === true && inferredType !== 'text') {
      throw new HostError('INVALID_FIELD', {
        field: `questions[${index}].isSecret`,
        reason: 'isSecret is only supported when question type is "text".',
      });
    }
    const combinedText = `${q.header ?? ''} ${q.question}`;
    if (q.isSecret === true) {
      if (DURABLE_CREDENTIAL_PROMPT_RE.test(combinedText)) {
        throw new HostError('SETTINGS_SECRET_FIELD_FORBIDDEN', {
          field: `questions[${index}]`,
          reason:
            'Durable credentials (API keys, access tokens, private keys, client secrets) cannot be collected via ask_user. Use request_secret_handoff instead.',
        });
      }
    } else if (SECRET_PROMPT_RE.test(combinedText) || DURABLE_CREDENTIAL_PROMPT_RE.test(combinedText)) {
      throw new HostError('SETTINGS_SECRET_FIELD_FORBIDDEN', {
        field: `questions[${index}]`,
        reason: 'Never collect secrets, passwords, or API keys with ask_user. Use request_secret_handoff instead.',
      });
    }
    if ((inferredType === 'single_select' || inferredType === 'multi_select') && (!q.options || q.options.length < 2)) {
      throw new HostError('INVALID_FIELD', {
        field: `questions[${index}].options`,
        reason: `${inferredType} requires at least 2 options.`,
      });
    }
    return {
      id: q.id ?? `q${index + 1}`,
      ...(q.header ? { header: q.header } : {}),
      question: q.question,
      type: inferredType,
      ...(q.options ? { options: q.options } : {}),
      required: q.required !== false,
      ...(q.allowOther ? { allowOther: true } : {}),
      ...(q.isSecret ? { isSecret: true } : {}),
    };
  });

  const hasSecretQuestion = normalizedQuestions.some((q) => q.isSecret === true);
  const nonBlocking = parsed.nonBlocking === true;
  if (nonBlocking && hasSecretQuestion) {
    throw new HostError('INVALID_FIELD', {
      field: 'nonBlocking',
      reason: 'nonBlocking cannot be combined with isSecret questions.',
    });
  }

  const questionSummary = normalizedQuestions.map((q) => q.question).join(' / ');
  const details: Data = {
    type: 'ask_user',
    toolName: ASK_USER_SPEC.name,
    toolLabel: 'Clarification needed',
    ...(parsed.title ? { title: parsed.title } : {}),
    question: questionSummary,
    questions: normalizedQuestions,
    ...(hasSecretQuestion ? { hasSecretQuestion: true, ephemeralPrivacy: true } : {}),
    ...(nonBlocking ? { nonBlocking: true } : {}),
  };

  if (nonBlocking) {
    if (!deps.createNonBlockingAskUser) {
      throw new HostError('TOOL_NOT_AVAILABLE', {
        toolName: ASK_USER_SPEC.name,
        reason: 'Non-blocking ask_user is not available in this runtime.',
      });
    }
    intent();
    const created = deps.createNonBlockingAskUser({
      run,
      summary: parsed.title ?? questionSummary,
      details,
    });
    return {
      status: 'pending',
      nonBlocking: true,
      attentionId: created.id,
      questionIds: normalizedQuestions.map((q) => q.id),
    };
  }

  intent();
  const response = await execution.ask('input', details);

  if (response.decision !== 'allow') {
    return { status: 'cancelled', answers: {} };
  }

  const directReply = extractDirectChatReply(response);
  if (directReply) {
    const answers: Record<string, unknown> =
      normalizedQuestions.length === 1
        ? { [normalizedQuestions[0]!.id]: directReply.text }
        : {
            directReply: directReply.text,
            questionIds: normalizedQuestions.map((q) => q.id),
          };
    return {
      status: 'answered',
      answered: true,
      answeredViaChatMessage: true,
      replyText: directReply.text,
      ...(directReply.rawText && directReply.rawText !== directReply.text ? { rawReplyText: directReply.rawText } : {}),
      ...(directReply.messageId ? { messageId: directReply.messageId } : {}),
      answers,
      ...(normalizedQuestions.length > 1
        ? {
            questions: normalizedQuestions.map((q) => ({
              id: q.id,
              ...(q.header ? { header: q.header } : {}),
              question: q.question,
            })),
          }
        : {}),
      note: DIRECT_CHAT_REPLY_NOTE,
    };
  }

  const rawAnswer = typeof response.answer === 'string' ? response.answer.trim() : '';
  let answers: Record<string, unknown> = {};
  if (rawAnswer.startsWith('{')) {
    try {
      const decoded = JSON.parse(rawAnswer) as unknown;
      if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
        const obj = decoded as Record<string, unknown>;
        if (
          obj.answers &&
          typeof obj.answers === 'object' &&
          !Array.isArray(obj.answers) &&
          Object.keys(obj).length === 1
        ) {
          answers = obj.answers as Record<string, unknown>;
        } else {
          answers = obj;
        }
      } else {
        answers[normalizedQuestions[0]!.id] = rawAnswer;
      }
    } catch {
      answers[normalizedQuestions[0]!.id] = rawAnswer;
    }
  } else {
    answers[normalizedQuestions[0]!.id] = rawAnswer;
  }

  return {
    status: 'answered',
    answers,
  };
}

export async function executeWithdrawAskUser(deps: WithdrawAskUserDeps): Promise<Data> {
  const { execution, input, intent } = deps;
  const run = execution.run;
  assertInteractiveBotConversation(run, WITHDRAW_ASK_USER_SPEC.name);

  const sessionId = typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId.trim() : '';
  if (!sessionId) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: WITHDRAW_ASK_USER_SPEC.name,
      reason: 'withdraw_ask_user requires an active 1:1 BOT session.',
    });
  }

  const parsed = parseToolArguments(
    WITHDRAW_ASK_USER_SPEC.name,
    withdrawAskUserSchema,
    input,
    WITHDRAW_ASK_USER_SPEC.inputSchema,
  );
  if (!deps.withdrawNonBlockingAskUser) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: WITHDRAW_ASK_USER_SPEC.name,
      reason: 'withdraw_ask_user is not available in this runtime.',
    });
  }

  intent();
  const result = deps.withdrawNonBlockingAskUser(
    parsed.attentionId,
    {
      botId: run.request.executor.id,
      sessionId,
      principalId: resolveRunPrincipalId(run),
    },
    parsed.reason,
  );
  return {
    ok: true,
    ...result,
  };
}
