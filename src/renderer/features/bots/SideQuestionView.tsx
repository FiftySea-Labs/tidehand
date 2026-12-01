import { createEffect, createSignal, For, Show } from 'solid-js';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { IconButton } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import { StreamingIndicator } from '../../ui/StreamingIndicator';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import type { Bot } from './live-types';

export type SideQuestionEntry = {
  id: string;
  question: string;
  quote?: string;
  answer: string;
  modelId?: string;
  durationMs: number;
};

/**
 * Ephemeral stateless side-question panel reusing the right rail (never adding a 4th column).
 * Reads up to 50 recent messages of the active conversation with zero tools and zero persistence;
 * switching sessions or closing clears all ephemeral state.
 */
export function SideQuestionView(props: {
  bot: Bot;
  sessionId?: string;
  entries: SideQuestionEntry[];
  setEntries: (updater: (prev: SideQuestionEntry[]) => SideQuestionEntry[]) => void;
  quote?: string;
  onClearQuote: () => void;
  pendingQuestion?: string;
  onConsumePendingQuestion: () => void;
  onQuoteToMain: (answerText: string) => void;
  onBackToInspector: () => void;
}) {
  const { tr } = usePreferences();
  const [draft, setDraft] = createSignal('');
  const [asking, setAsking] = createSignal(false);
  const [error, setError] = createSignal<unknown>();
  const [copiedId, setCopiedId] = createSignal<string>();
  let listRef: HTMLDivElement | undefined;
  let inputRef: HTMLTextAreaElement | undefined;

  async function submitQuestion(rawText: string) {
    const clean = rawText.trim();
    if (!clean || asking()) return;
    setError(undefined);
    setAsking(true);
    const activeQuote = props.quote;
    setDraft('');
    props.onClearQuote();
    try {
      const earlier = props.entries.map((item) => ({ question: item.question, answer: item.answer }));
      const res = await invoke<{ answer: string; modelId?: string; durationMs: number }>(
        'conversations.askSideQuestion',
        {
          botId: props.bot.id,
          ...(props.sessionId ? { sessionId: props.sessionId } : {}),
          question: clean,
          ...(activeQuote ? { quote: activeQuote } : {}),
          ...(earlier.length ? { earlier } : {}),
        },
      );
      props.setEntries((prev) => [
        ...prev,
        {
          id: `sq-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          question: clean,
          ...(activeQuote ? { quote: activeQuote } : {}),
          answer: res.answer,
          modelId: res.modelId,
          durationMs: res.durationMs,
        },
      ]);
      requestAnimationFrame(() => {
        if (listRef) listRef.scrollTop = listRef.scrollHeight;
      });
    } catch (err) {
      setError(err);
      setDraft(clean);
    } finally {
      setAsking(false);
    }
  }

  // Handle `/side <question>` command handoff from main composer.
  createEffect(
    () => props.pendingQuestion,
    (pending) => {
      if (!pending?.trim()) return;
      props.onConsumePendingQuestion();
      void submitQuestion(pending);
    },
  );

  createEffect(
    () => props.quote,
    (q) => {
      if (q) queueMicrotask(() => inputRef?.focus());
    },
  );

  async function copyAnswer(entry: SideQuestionEntry) {
    try {
      await navigator.clipboard.writeText(entry.answer);
      setCopiedId(entry.id);
      setTimeout(() => {
        if (copiedId() === entry.id) setCopiedId(undefined);
      }, 1500);
    } catch {
      // Ignore clipboard failures.
    }
  }

  return (
    <div class="side-q-root" aria-label={tr('Side question', '无状态侧问')}>
      <div class="side-q-head">
        <div class="side-q-title">
          <Icon name="help" />
          <strong>{tr('Side question', '无状态侧问')}</strong>
          <span class="side-q-pill">{tr('Ephemeral · No tools', '不污染主对话 · 无工具')}</span>
        </div>
        <div class="side-q-head-actions">
          <Show when={props.entries.length > 0}>
            <button
              type="button"
              class="side-q-text-btn"
              onClick={() => {
                props.setEntries(() => []);
                setError(undefined);
              }}
            >
              {tr('Clear', '清空')}
            </button>
          </Show>
          <button type="button" class="side-q-text-btn" onClick={props.onBackToInspector}>
            {tr('Details', '返回详情')}
          </button>
        </div>
      </div>

      <div ref={listRef} class="side-q-list">
        <Show
          when={props.entries.length > 0 || asking()}
          fallback={
            <div class="side-q-empty">
              <p class="muted">
                {tr(
                  'Ask quick questions about this conversation without adding to main context or invoking tools.',
                  '针对当前对话随时旁问，不写入主历史、不消耗主上下文、不调用工具；关闭即清空。',
                )}
              </p>
            </div>
          }
        >
          <For each={props.entries}>
            {(entry) => (
              <div class="side-q-turn">
                <div class="side-q-user">
                  <Show when={entry.quote}>
                    {(q) => <blockquote class="side-q-quote">{q().slice(0, 180)}</blockquote>}
                  </Show>
                  <p class="live-wrap">{entry.question}</p>
                </div>
                <div class="side-q-answer">
                  <MarkdownContent text={entry.answer} />
                  <div class="side-q-answer-actions">
                    <button type="button" class="side-q-action-btn" onClick={() => void copyAnswer(entry)}>
                      <Icon name={copiedId() === entry.id ? 'check' : 'copy'} />
                      <span>{copiedId() === entry.id ? tr('Copied', '已复制') : tr('Copy', '复制')}</span>
                    </button>
                    <button type="button" class="side-q-action-btn" onClick={() => props.onQuoteToMain(entry.answer)}>
                      <Icon name="chat" />
                      <span>{tr('Quote to main chat', '引用到主对话')}</span>
                    </button>
                  </div>
                </div>
              </div>
            )}
          </For>
          <Show when={asking()}>
            <div class="side-q-loading muted">
              <StreamingIndicator label={tr('Thinking privately…', '临时旁问思考中…')} />
            </div>
          </Show>
        </Show>
      </div>

      <ErrorNotice error={error()} />

      <Show when={props.quote}>
        {(q) => (
          <div class="side-q-staged-quote">
            <span class="side-q-staged-quote-text">{q().slice(0, 140)}</span>
            <IconButton icon="close" label={tr('Remove quote', '移除引文')} onClick={props.onClearQuote} />
          </div>
        )}
      </Show>

      <form
        class="side-q-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submitQuestion(draft());
        }}
      >
        <textarea
          ref={inputRef}
          rows={2}
          disabled={asking() || props.bot.archived}
          placeholder={tr('Ask a side question…', '输入临时侧问…')}
          value={draft()}
          onInput={(e) => setDraft(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
              e.preventDefault();
              void submitQuestion(draft());
            }
          }}
        />
        <button
          type="submit"
          class="icon-button send-button side-q-send"
          aria-label={tr('Ask side question', '发送侧问')}
          disabled={!draft().trim() || asking() || props.bot.archived}
        >
          <Icon name="send" />
        </button>
      </form>
    </div>
  );
}
