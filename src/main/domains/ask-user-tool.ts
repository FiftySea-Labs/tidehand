/**
 * Built-in blocking structured clarification tool (`ask_user`, P2-4).
 *
 * Unlike the non-blocking `render_interactive_card`, `ask_user` pauses the active
 * interactive 1:1 BOT turn via `execution.ask('input', ...)` to collect 1-3 concise
 * structured answers (single_select, multi_select, or text) and resumes execution
 * within the same turn.
 *
 * Security invariant: rejects secret/credential prompts so models must use
 * `request_secret_handoff` for passwords, API keys, or tokens.
 */

import { z } from 'zod';
import { HostError, type Data, type Execution } from '../../shared/host';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';

const SECRET_PROMPT_RE =
  /\b(?:password|passwd|api[\s_-]?key|access[\s_-]?token|secret[\s_-]?key|private[\s_-]?key|otp|verification\s+code)\b|密码|密钥|令牌|验证码/i;

const askOptionSchema = z.strictObject({
  value: z.string().trim().min(1).max(120),
  label: z.string().trim().min(1).max(120),
  description: z.string().trim().max(200).optional(),
});

const askQuestionSchema = z.strictObject({
  id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe('Stable identifier for this question (defaults to q1, q2, q3).'),
  header: z.string().trim().min(1).max(60).optional().describe('Optional short category label.'),
  question: z.string().trim().min(1).max(400).describe('Concise question shown to the user.'),
  type: z
    .enum(['single_select', 'multi_select', 'text'])
    .optional()
    .describe('Input type (default: single_select when options are provided, otherwise text).'),
  options: z.array(askOptionSchema).min(2).max(8).optional().describe('Choices for single_select or multi_select.'),
  required: z.boolean().optional().describe('Whether an answer is required (default true).'),
  allowOther: z.boolean().optional().describe('Allow freeform "Other" input alongside options.'),
});

export const askUserSchema = z.strictObject({
  title: z.string().trim().min(1).max(120).optional().describe('Optional heading for the clarification prompt.'),
  questions: z.array(askQuestionSchema).min(1).max(3).describe('1 to 3 concise structured questions.'),
});

export const ASK_USER_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'ask_user',
  domain: 'presentation',
  description: 'Ask 1-3 structured clarifying questions (never secrets).',
  guidance:
    'Use ask_user when missing 1-3 key choices blocks creating a BOT/Flow or completing a multi-step task. Never ask for passwords, API keys, or tokens with ask_user — use request_secret_handoff instead.',
  searchAlias: 'ask_user clarify question prompt choice options 追问 澄清 确认选项 询问用户',
  schema: askUserSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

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

export async function executeAskUser(deps: { execution: Execution; input: Data; intent: () => void }): Promise<Data> {
  const { execution, input, intent } = deps;
  const run = execution.run;
  const isGroupChannel = run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
  const isNativeGroupChat = run.request.trigger === 'group_message' || run.request.origin?.isGroupChat === true;
  if (
    run.request.executor.kind !== 'bot' ||
    run.request.trigger !== 'bot_message' ||
    isGroupChannel ||
    isNativeGroupChat
  ) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: ASK_USER_SPEC.name,
      reason: 'ask_user is only available in interactive 1:1 BOT conversations.',
    });
  }

  const parsed = parseToolArguments(ASK_USER_SPEC.name, askUserSchema, input, ASK_USER_SPEC.inputSchema);
  const normalizedQuestions = parsed.questions.map((q, index) => {
    const combinedText = `${q.header ?? ''} ${q.question}`;
    if (SECRET_PROMPT_RE.test(combinedText)) {
      throw new HostError('SETTINGS_SECRET_FIELD_FORBIDDEN', {
        field: `questions[${index}]`,
        reason: 'Never collect secrets, passwords, or API keys with ask_user. Use request_secret_handoff instead.',
      });
    }
    const inferredType = q.type ?? (q.options && q.options.length > 0 ? 'single_select' : 'text');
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
    };
  });

  intent();
  const response = await execution.ask('input', {
    type: 'ask_user',
    toolName: ASK_USER_SPEC.name,
    toolLabel: 'Clarification needed',
    ...(parsed.title ? { title: parsed.title } : {}),
    question: normalizedQuestions.map((q) => q.question).join(' / '),
    questions: normalizedQuestions,
  });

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
