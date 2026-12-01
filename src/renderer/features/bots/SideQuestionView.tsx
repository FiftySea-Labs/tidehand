import { createEffect, createSignal, For, Show } from 'solid-js';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { IconButton } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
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
  const { i18nT } = usePreferences();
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
    <div class="side-q-root" aria-label={i18nT('desktop.bots.sideQuestion')}>
      <div class="side-q-head">
        <div class="side-q-title">
          <Icon name="help" />
          <strong>{i18nT('desktop.bots.sideQuestion')}</strong>
          <span class="side-q-pill">{i18nT('desktop.bots.ephemeralNoTools')}</span>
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
              {i18nT('common.action.clear')}
            </button>
          </Show>
          <button type="button" class="side-q-text-btn" onClick={props.onBackToInspector}>
            {i18nT('desktop.bots.details2')}
          </button>
        </div>
      </div>

      <div ref={listRef} class="side-q-list">
        <Show
          when={props.entries.length > 0 || asking()}
          fallback={
            <div class="side-q-empty">
              <p class="muted">
                {i18nT('desktop.bots.askQuickQuestionsAboutThis')}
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
                      <span>{copiedId() === entry.id ? i18nT('common.action.copied') : i18nT('common.action.copy')}</span>
                    </button>
                    <button type="button" class="side-q-action-btn" onClick={() => props.onQuoteToMain(entry.answer)}>
                      <Icon name="chat" />
                      <span>{i18nT('desktop.bots.quoteToMainChat')}</span>
                    </button>
                  </div>
                </div>
              </div>
            )}
          </For>
          <Show when={asking()}>
            <div class="side-q-loading muted">
              <span class="streaming-dots">…</span>
              <span>{i18nT('desktop.bots.thinkingPrivately')}</span>
            </div>
          </Show>
        </Show>
      </div>

      <ErrorNotice error={error()} />

      <Show when={props.quote}>
        {(q) => (
          <div class="side-q-staged-quote">
            <span class="side-q-staged-quote-text">{q().slice(0, 140)}</span>
            <IconButton icon="close" label={i18nT('desktop.bots.removeQuote')} onClick={props.onClearQuote} />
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
          placeholder={i18nT('desktop.bots.askASideQuestion')}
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
          aria-label={i18nT('desktop.bots.askSideQuestion')}
          disabled={!draft().trim() || asking() || props.bot.archived}
        >
          <Icon name="send" />
        </button>
      </form>
    </div>
  );
}
