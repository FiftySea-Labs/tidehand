import type { Data } from '../../shared/host';

export interface PendingNumericApproval {
  kind: 'approval';
  attentionId: string;
  channelId: string;
  chatId: string;
  title: string;
  sessionApprovalEligible: boolean;
  groupOrigin: boolean;
  expiresAt?: number;
}

export interface PendingNumericInput {
  kind: 'input';
  attentionId: string;
  channelId: string;
  chatId: string;
  title: string;
  options: Array<{ label: string; value: string }>;
  allowFreeform: boolean;
  expiresAt?: number;
}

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

export function extractInputOptions(details: Data): Array<{ label: string; value: string }> {
  const raw = Array.isArray(details.options) ? details.options : Array.isArray(details.choices) ? details.choices : [];
  const out: Array<{ label: string; value: string }> = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ label: item.trim(), value: item.trim() });
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      const label = typeof obj.label === 'string' ? obj.label.trim() : '';
      const value = typeof obj.value === 'string' ? obj.value.trim() : label;
      if (label || value) out.push({ label: label || value, value: value || label });
    }
  }
  return out.slice(0, 12);
}

export function formatNumericInputPrompt(params: {
  executorName: string;
  question: string;
  options: Array<{ label: string; value: string }>;
  allowFreeform: boolean;
}): string {
  const lines = [`[Input Required] ${params.executorName}`, params.question];
  if (params.options.length > 0) {
    lines.push('', 'Reply with a number:');
    params.options.forEach((opt, index) => {
      lines.push(`${index + 1} - ${opt.label}`);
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

  private chatKey(channelId: string, chatId: string): string {
    return `${channelId}\0${chatId}`;
  }

  register(entry: PendingNumericInteraction): void {
    const key = this.chatKey(entry.channelId, entry.chatId);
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

  clearChannel(channelId: string): void {
    const prefix = `${channelId}\0`;
    for (const [key, entry] of this.byChat.entries()) {
      if (key.startsWith(prefix)) {
        this.byChat.delete(key);
        this.byAttention.delete(entry.attentionId);
      }
    }
  }

  tryParseReply(channelId: string, chatId: string, rawText: string, now = Date.now()): ParsedNumericReply {
    const key = this.chatKey(channelId, chatId);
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
      if (/^\d+$/.test(trimmed)) {
        const idx = Number.parseInt(trimmed, 10) - 1;
        if (idx >= 0 && idx < entry.options.length) {
          return {
            matched: true,
            kind: 'input',
            attentionId: entry.attentionId,
            decision: 'allow',
            answer: entry.options[idx]!.value,
          };
        }
        return { matched: false };
      }
      if (!entry.allowFreeform) {
        const exact = entry.options.find(
          (opt) => opt.label.toLowerCase() === normalized || opt.value.toLowerCase() === normalized,
        );
        if (exact) {
          return {
            matched: true,
            kind: 'input',
            attentionId: entry.attentionId,
            decision: 'allow',
            answer: exact.value,
          };
        }
        return { matched: false };
      }
    }

    return {
      matched: true,
      kind: 'input',
      attentionId: entry.attentionId,
      decision: 'allow',
      answer: trimmed,
    };
  }
}
