import { resolveLocalizedText, type AskUserQuestion, type LocalizedText } from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../../i18n';

/**
 * Dynamic key lookup wrapper for attention i18n keys that are produced from
 * `@tidehand/remote-protocol` presentation descriptors at runtime.
 */
export function translateAttentionKey(
  language: MobileLanguage,
  key: string,
  params?: Record<string, string | number>,
): string {
  return (tMobile as (lang: MobileLanguage, k: string, p?: Record<string, string | number>) => string)(
    language,
    key,
    params,
  );
}

/**
 * Resolves a protocol `LocalizedText` value using the mobile translator.
 */
export function resolveAttentionLocalizedText(language: MobileLanguage, text: LocalizedText | undefined): string {
  return resolveLocalizedText(text, (key, params) => translateAttentionKey(language, key, params));
}

export interface StructuredInputEvaluationParams {
  isSecretHandoff: boolean;
  isMcpSetup: boolean;
  isAskUser: boolean;
  allowEmptyAnswer: boolean;
  askQuestions: readonly AskUserQuestion[];
  answerDraft: string;
  selectedOptions: readonly string[];
  askSingles: Readonly<Record<string, string>>;
  askMultis: Readonly<Record<string, readonly string[]>>;
  askTexts: Readonly<Record<string, string>>;
  askOthers: Readonly<Record<string, string>>;
}

export interface StructuredInputEvaluationResult {
  answer: string;
  canSubmit: boolean;
}

/**
 * Computes the serialized answer payload and submit eligibility for mobile
 * structured input cards (`secret_handoff`, `mcp_setup`, `ask_user`, and legacy options).
 */
export function computeStructuredInputResult(params: StructuredInputEvaluationParams): StructuredInputEvaluationResult {
  const {
    isSecretHandoff,
    isMcpSetup,
    isAskUser,
    allowEmptyAnswer,
    askQuestions,
    answerDraft,
    selectedOptions,
    askSingles,
    askMultis,
    askTexts,
    askOthers,
  } = params;

  if (isSecretHandoff) {
    const val = answerDraft.trim();
    return { answer: val, canSubmit: val.length > 0 };
  }
  if (isMcpSetup) {
    const token = answerDraft.trim();
    return { answer: JSON.stringify({ token }), canSubmit: allowEmptyAnswer || token.length > 0 };
  }
  if (isAskUser) {
    const answers: Record<string, string | string[]> = {};
    let valid = askQuestions.length > 0;
    for (const q of askQuestions) {
      if (q.type === 'single_select') {
        const picked = askSingles[q.id] ?? '';
        const finalVal = picked === '__other__' ? (askOthers[q.id] ?? '').trim() : picked;
        if (finalVal) answers[q.id] = finalVal;
        else if (q.required) valid = false;
      } else if (q.type === 'multi_select') {
        const picked = askMultis[q.id] ?? [];
        const extra = (askOthers[q.id] ?? '').trim();
        const list = picked.filter((v) => v !== '__other__');
        if (picked.includes('__other__') && extra) list.push(extra);
        if (list.length > 0) answers[q.id] = list;
        else if (q.required) valid = false;
      } else {
        const val = (askTexts[q.id] ?? '').trim();
        if (val) answers[q.id] = val;
        else if (q.required) valid = false;
      }
    }
    return { answer: JSON.stringify({ answers }), canSubmit: valid };
  }
  const composed = [selectedOptions.join(', '), answerDraft.trim()].filter(Boolean).join('\n').trim();
  return { answer: composed, canSubmit: composed.length > 0 || allowEmptyAnswer };
}
