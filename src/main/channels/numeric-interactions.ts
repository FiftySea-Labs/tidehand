import type { Data } from '../../shared/host';

export interface PendingNumericApproval {
  kind: 'approval';
  attentionId: string;
  channelId: string;
  chatId: string;
  threadId?: string;
  title: string;
  sessionApprovalEligible: boolean;
  groupOrigin: boolean;
  expiresAt?: number;
}

export interface NumericInputOption {
  label: string;
  value: string;
  description?: string;
}

export interface PendingNumericInput {
  kind: 'input';
  attentionId: string;
  channelId: string;
  chatId: string;
  threadId?: string;
  title: string;
  questionId?: string;
  options: NumericInputOption[];
  multiSelect?: boolean;
  allowFreeform: boolean;
  expiresAt?: number;
}

export type NumericInputSpec =
  | {
      supportedInIm: false;
      reason: 'multi_question';
      questionCount: number;
    }
  | {
      supportedInIm: true;
      questionId?: string;
      question: string;
      options: NumericInputOption[];
      multiSelect: boolean;
      allowFreeform: boolean;
    };

export type PendingNumericInteraction = PendingNumericApproval | PendingNumericInput;

export type ParsedNumericReply =
  | { matched: false }
  | {
      matched: true;
      kind: 'approval';
      attentionId: string;
      decision: 'allow' | 'deny';
      rememberForSession?: boolean;
      groupOrigin: boolean;
    }
  | {
      matched: true;
      kind: 'input';
      attentionId: string;
      decision: 'allow' | 'deny';
      answer?: string;
    };

// Support both numeric shortcuts, English keywords, and common Chinese reply words (escaped for i18n linter hygiene).
const ALLOW_WORDS = new Set([
  '1',
  '\u5141\u8bb8',
  '\u540c\u610f',
  '\u6279\u51c6',
  '\u53ef\u4ee5',
  '\u597d',
  'allow',
  'approve',
  'yes',
  'y',
]);
const DENY_WORDS = new Set([
  '2',
  '\u62d2\u7edd',
  '\u4e0d\u540c\u610f',
  '\u53d6\u6d88',
  '\u4e0d',
  'deny',
  'decline',
  'no',
  'n',
  'cancel',
]);
const SESSION_ALLOW_WORDS = new Set([
  '3',
  '\u672c\u4f1a\u8bdd\u5141\u8bb8',
  '\u4f1a\u8bdd\u5141\u8bb8',
  'allow_session',
]);
const CANCEL_INPUT_WORDS = new Set(['\u53d6\u6d88', '\u8df3\u8fc7', 'cancel', 'skip']);

/**
 * Checks whether an attention record carries sensitive credential handoff or
 * ephemeral privacy input that must NEVER be collected over external IM.
 */
export function isSensitiveAttentionForIm(details: Data): boolean {
  return details.secretHandoff === true || details.ephemeralPrivacy === true;
}

export function formatSensitiveAttentionNotice(executorName: string): string {
  return `[Security Notice] ${executorName} requires sensitive credentials or private authorization. Please open TideHand Desktop or Mobile to complete this step.`;
}

export function formatMultiQuestionNotice(executorName: string, questionCount: number): string {
  return `[Input Required] ${executorName} has ${questionCount} questions to answer. Please open TideHand Desktop or Mobile to complete this form.`;
}

function parseOptionList(raw: unknown): NumericInputOption[] {
  if (!Array.isArray(raw)) return [];
  const out: NumericInputOption[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ label: item.trim(), value: item.trim() });
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      const label = typeof obj.label === 'string' ? obj.label.trim() : '';
      const value = typeof obj.value === 'string' && obj.value.trim() ? obj.value.trim() : label;
      const description =
        typeof obj.description === 'string' && obj.description.trim() ? obj.description.trim() : undefined;
      if (label || value) {
        out.push({
          label: label || value,
          value: value || label,
          ...(description ? { description } : {}),
        });
      }
    }
  }
  return out.slice(0, 12);
}

export function extractInputOptions(details: Data): NumericInputOption[] {
  if (details.type === 'ask_user' && Array.isArray(details.questions) && details.questions.length === 1) {
    const first = details.questions[0];
    if (first && typeof first === 'object' && !Array.isArray(first)) {
      return parseOptionList((first as Record<string, unknown>).options);
    }
  }
  const raw = Array.isArray(details.options) ? details.options : Array.isArray(details.choices) ? details.choices : [];
  return parseOptionList(raw);
}

/**
 * Extracts structured input prompt metadata from both standard `ask_user`
 * attentions (`details.questions[]`) and legacy flat-option input records.
 * Multi-question `ask_user` forms cannot be safely answered in a single IM
 * turn and are redirected to TideHand Desktop / Mobile.
 */
export function extractInputPromptSpec(details: Data): NumericInputSpec {
  if (details.type === 'ask_user' && Array.isArray(details.questions)) {
    const valid = details.questions.filter(
      (item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item),
    );
    if (valid.length > 1) {
      return {
        supportedInIm: false,
        reason: 'multi_question',
        questionCount: valid.length,
      };
    }
    if (valid.length === 1) {
      const q = valid[0]!;
      const questionId = typeof q.id === 'string' && q.id.trim() ? q.id.trim() : undefined;
      const header = typeof q.header === 'string' ? q.header.trim() : '';
      const body = typeof q.question === 'string' ? q.question.trim() : '';
      const question = header && body ? `${header}: ${body}` : body || header || 'Please reply to continue.';
      const options = parseOptionList(q.options);
      const qType = typeof q.type === 'string' ? q.type : options.length > 0 ? 'single_select' : 'text';
      const multiSelect = qType === 'multi_select';
      const allowFreeform = qType === 'text' || q.allowOther === true;
      return {
        supportedInIm: true,
        questionId,
        question,
        options,
        multiSelect,
        allowFreeform,
      };
    }
  }

  const question =
    typeof details.question === 'string'
      ? details.question
      : typeof details.prompt === 'string'
        ? details.prompt
        : typeof details.summary === 'string'
          ? details.summary
          : 'Please reply to continue.';
  const options = extractInputOptions(details);
  const allowFreeform = details.allowFreeform !== false;
  return {
    supportedInIm: true,
    question,
    options,
    multiSelect: false,
    allowFreeform,
  };
}

export function formatNumericInputPrompt(params: {
  executorName: string;
  question: string;
  options: NumericInputOption[];
  multiSelect?: boolean;
  allowFreeform: boolean;
}): string {
  const lines = [`[Input Required] ${params.executorName}`, params.question];
  if (params.options.length > 0) {
    lines.push(
      '',
      params.multiSelect ? 'Reply with numbers separated by spaces or commas (e.g. 1 2):' : 'Reply with a number:',
    );
    params.options.forEach((opt, index) => {
      lines.push(`${index + 1} - ${opt.label}${opt.description ? ` (${opt.description})` : ''}`);
    });
    if (params.allowFreeform) {
      lines.push('(Or reply with text directly, or "cancel" to skip.)');
    } else {
      lines.push('(Reply "cancel" to skip.)');
    }
  } else {
    lines.push('', 'Reply with your answer (or "cancel" to skip).');
  }
  return lines.join('\n');
}

/**
 * Manages active numeric text-reply interaction slots for buttonless IM
 * channels (such as personal WeChat, DingTalk, and WeCom), keeping at most one
 * active slot per `(channelId, chatId)` and settling cleanly with Desktop/Mobile.
 */
export class NumericInteractionRouter {
  private readonly byChat = new Map<string, PendingNumericInteraction>();
  private readonly byAttention = new Map<string, string>();

  private chatKey(channelId: string, chatId: string, threadId?: string): string {
    const normalizedThread = typeof threadId === 'string' && threadId.trim() ? threadId.trim() : '';
    return `${channelId}\0${chatId}\0${normalizedThread}`;
  }

  register(entry: PendingNumericInteraction): void {
    const key = this.chatKey(entry.channelId, entry.chatId, entry.threadId);
    const prev = this.byChat.get(key);
    if (prev) {
      this.byAttention.delete(prev.attentionId);
    }
    this.byChat.set(key, entry);
    this.byAttention.set(entry.attentionId, key);
  }

  getByAttention(attentionId: string): PendingNumericInteraction | undefined {
    const key = this.byAttention.get(attentionId);
    if (!key) return undefined;
    return this.byChat.get(key);
  }

  removeByAttention(attentionId: string): PendingNumericInteraction | undefined {
    const key = this.byAttention.get(attentionId);
    if (!key) return undefined;
    const entry = this.byChat.get(key);
    this.byAttention.delete(attentionId);
    if (entry?.attentionId === attentionId) {
      this.byChat.delete(key);
    }
    return entry;
  }

  clearChannel(channelId: string): string[] {
    const prefix = `${channelId}\0`;
    const clearedAttentionIds: string[] = [];
    for (const [key, entry] of this.byChat.entries()) {
      if (key.startsWith(prefix)) {
        this.byChat.delete(key);
        this.byAttention.delete(entry.attentionId);
        clearedAttentionIds.push(entry.attentionId);
      }
    }
    return clearedAttentionIds;
  }

  tryParseReply(
    channelId: string,
    chatId: string,
    rawText: string,
    now = Date.now(),
    threadId?: string,
  ): ParsedNumericReply {
    const key = this.chatKey(channelId, chatId, threadId);
    const entry = this.byChat.get(key);
    if (!entry) return { matched: false };

    if (entry.expiresAt !== undefined && now >= entry.expiresAt) {
      this.removeByAttention(entry.attentionId);
      return { matched: false };
    }

    const trimmed = rawText.trim();
    const normalized = trimmed.toLowerCase();
    if (!normalized) return { matched: false };

    if (entry.kind === 'approval') {
      if (ALLOW_WORDS.has(normalized)) {
        return {
          matched: true,
          kind: 'approval',
          attentionId: entry.attentionId,
          decision: 'allow',
          groupOrigin: entry.groupOrigin,
        };
      }
      if (DENY_WORDS.has(normalized)) {
        return {
          matched: true,
          kind: 'approval',
          attentionId: entry.attentionId,
          decision: 'deny',
          groupOrigin: entry.groupOrigin,
        };
      }
      if (entry.sessionApprovalEligible && SESSION_ALLOW_WORDS.has(normalized)) {
        return {
          matched: true,
          kind: 'approval',
          attentionId: entry.attentionId,
          decision: 'allow',
          rememberForSession: true,
          groupOrigin: entry.groupOrigin,
        };
      }
      return { matched: false };
    }

    // Input prompt
    if (CANCEL_INPUT_WORDS.has(normalized)) {
      return {
        matched: true,
        kind: 'input',
        attentionId: entry.attentionId,
        decision: 'deny',
      };
    }

    if (entry.options.length > 0) {
      if (entry.multiSelect) {
        const keyId = entry.questionId ?? 'q1';
        if (/^\d+(?:[\s,\uff0c\u3001]+\d+)*$/.test(trimmed)) {
          const parts = trimmed.split(/[\s,\uff0c\u3001]+/).filter(Boolean);
          const selected: string[] = [];
          for (const part of parts) {
            const idx = Number.parseInt(part, 10) - 1;
            if (idx < 0 || idx >= entry.options.length) return { matched: false };
            const val = entry.options[idx]!.value;
            if (!selected.includes(val)) selected.push(val);
          }
          return {
            matched: true,
            kind: 'input',
            attentionId: entry.attentionId,
            decision: 'allow',
            answer: JSON.stringify({ [keyId]: selected }),
          };
        }
        const exactTokens = trimmed
          .split(/[,\uff0c\u3001]+/)
          .map((token) => token.trim())
          .filter(Boolean);
        const exactValues: string[] = [];
        let allExact = exactTokens.length > 0;
        for (const token of exactTokens) {
          const lower = token.toLowerCase();
          const matchOpt = entry.options.find(
            (opt) => opt.label.toLowerCase() === lower || opt.value.toLowerCase() === lower,
          );
          if (!matchOpt) {
            allExact = false;
            break;
          }
          if (!exactValues.includes(matchOpt.value)) exactValues.push(matchOpt.value);
        }
        if (allExact) {
          return {
            matched: true,
            kind: 'input',
            attentionId: entry.attentionId,
            decision: 'allow',
            answer: JSON.stringify({ [keyId]: exactValues }),
          };
        }
        if (!entry.allowFreeform) return { matched: false };
        return {
          matched: true,
          kind: 'input',
          attentionId: entry.attentionId,
          decision: 'allow',
          answer: JSON.stringify({ [keyId]: [trimmed] }),
        };
      }

      if (/^\d+$/.test(trimmed)) {
        const idx = Number.parseInt(trimmed, 10) - 1;
        if (idx >= 0 && idx < entry.options.length) {
          const val = entry.options[idx]!.value;
          return {
            matched: true,
            kind: 'input',
            attentionId: entry.attentionId,
            decision: 'allow',
            answer: entry.questionId && val.startsWith('{') ? JSON.stringify({ [entry.questionId]: val }) : val,
          };
        }
        return { matched: false };
      }
      const exact = entry.options.find(
        (opt) => opt.label.toLowerCase() === normalized || opt.value.toLowerCase() === normalized,
      );
      if (exact) {
        return {
          matched: true,
          kind: 'input',
          attentionId: entry.attentionId,
          decision: 'allow',
          answer:
            entry.questionId && exact.value.startsWith('{')
              ? JSON.stringify({ [entry.questionId]: exact.value })
              : exact.value,
        };
      }
      if (!entry.allowFreeform) {
        return { matched: false };
      }
    }

    return {
      matched: true,
      kind: 'input',
      attentionId: entry.attentionId,
      decision: 'allow',
      answer: entry.questionId && trimmed.startsWith('{') ? JSON.stringify({ [entry.questionId]: trimmed }) : trimmed,
    };
  }
}
