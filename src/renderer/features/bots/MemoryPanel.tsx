import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import { createHostQuery, invoke } from '../../app/host';
import { RemoteLockBox } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty, Field, Modal } from '../../ui/components';
import { CheckField, CommandButton, ErrorNotice, LiveForm, Loading, Status, timestamp } from '../../ui/live';
import type { Bot, Conversation, Memory, MemoryBudget, MemorySuggestion, MemoryTier } from './live-types';

type Revision = { id: string; version: number; text: string; updatedAt: number };
type ReviewSettings = {
  version?: number;
  enabled?: boolean;
  hour?: number;
  minute?: number;
  timezone?: string;
  sessionIds?: string[];
};

function formatKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function MemoryPanel(props: { bot: Bot }) {
  const { t, language } = usePreferences();
  const [query, setQuery] = createSignal('');
  const [debouncedQuery, setDebouncedQuery] = createSignal('');
  const [editor, setEditor] = createSignal<Memory | 'new'>();
  const [history, setHistory] = createSignal<Memory>();
  const [candidate, setCandidate] = createSignal<MemorySuggestion>();
  const [review, setReview] = createSignal(false);

  createEffect(
    () => query(),
    (raw) => {
      const timer = setTimeout(() => setDebouncedQuery(raw), 220);
      onCleanup(() => clearTimeout(timer));
    },
  );

  const list = createHostQuery<Memory[]>(
    'memory.list',
    () => ({ botId: props.bot.id, query: debouncedQuery(), includeInactive: true }),
    true,
  );
  const budget = createHostQuery<MemoryBudget>('memory.budget', () => ({ botId: props.bot.id }), true);
  const suggestions = createHostQuery<MemorySuggestion[]>('memory.candidates', () => ({ botId: props.bot.id }), true);

  const budgetPct = () => {
    const data = budget.data();
    if (!data || data.essentialLimit <= 0) return 0;
    return Math.min(100, Math.round((data.essentialBytes / data.essentialLimit) * 100));
  };

  return (
    <>
      <section class="detail-section">
        <h3>{t('desktop.base.memory')}</h3>
        <Show when={budget.data()}>
          {(info) => (
            <div class="memory-budget-bar" aria-label={t('desktop.bots.essentialMemoryBudget')}>
              <div class="memory-budget-row">
                <span class="muted">
                  {t('desktop.bots.alwaysOn', {
                    essentialBytes: formatKb(info().essentialBytes),
                    essentialLimit: formatKb(info().essentialLimit),
                  })}
                </span>
                <Show when={info().searchableCount > 0}>
                  <span class="muted">{t('desktop.bots.onDemand', { searchableCount: info().searchableCount })}</span>
                </Show>
              </div>
              <div class="memory-budget-track">
                <div class="memory-budget-fill" style={{ width: `${budgetPct()}%` }} />
              </div>
            </div>
          )}
        </Show>
        <Field label={t('desktop.base.search')} type="search" value={query()} onInput={setQuery} />
        <div class="live-actions">
          <Action icon="plus" onClick={() => setEditor('new')}>
            {t('desktop.base.addMemory')}
          </Action>
          <RemoteLockBox inline>
            <Action onClick={() => setReview(true)}>{t('desktop.bots.reviewSettings')}</Action>
          </RemoteLockBox>
        </div>
        <Loading active={list.loading()} />
        <ErrorNotice error={list.error()} onRetry={list.refresh} />
        <Show
          when={list.data()?.length}
          fallback={
            <Show when={!list.loading()}>
              <Empty icon="layers" compact label={t('desktop.base.noMemory')} />
            </Show>
          }
        >
          <ul class="live-rows">
            <For each={list.data()}>
              {(memory) => {
                const tier = (): MemoryTier => (memory.tier === 'searchable' ? 'searchable' : 'essential');
                const nextTier = (): MemoryTier => (tier() === 'essential' ? 'searchable' : 'essential');
                return (
                  <li class="live-row">
                    <p>{memory.text}</p>
                    <div class="memory-row-meta">
                      <span class={`memory-tier-pill is-${tier()}`}>
                        {tier() === 'essential' ? t('desktop.bots.alwaysOn2') : t('desktop.bots.onDemand2')}
                      </span>
                      <span class="muted">
                        {t(memory.enabled ? 'desktop.base.active' : 'desktop.base.paused')} ·{' '}
                        {timestamp(memory.updatedAt, language())}
                      </span>
                    </div>
                    <Show when={memory.sourceRefs?.length}>
                      <small class="muted live-wrap">{memory.sourceRefs?.join(', ')}</small>
                    </Show>
                    <div class="live-actions row-secondary">
                      <Action onClick={() => setEditor(memory)}>{t('desktop.base.edit')}</Action>
                      <CommandButton
                        action="memory.setTier"
                        label={
                          tier() === 'essential' ? t('desktop.bots.moveToOnDemand') : t('desktop.bots.pinAlwaysOn')
                        }
                        input={() => ({
                          botId: props.bot.id,
                          id: memory.id,
                          expectedVersion: memory.version,
                          tier: nextTier(),
                        })}
                      />
                      <Action onClick={() => setHistory(memory)}>{t('desktop.bots.versions')}</Action>
                      <CommandButton
                        action="memory.setEnabled"
                        label={memory.enabled ? t('desktop.bots.pause') : t('common.action.enable')}
                        input={() => ({
                          botId: props.bot.id,
                          id: memory.id,
                          expectedVersion: memory.version,
                          enabled: !memory.enabled,
                        })}
                      />
                      <CommandButton
                        action="memory.delete"
                        label={t('common.action.delete')}
                        confirm={t('desktop.bots.deleteThisMemory')}
                        input={() => ({ botId: props.bot.id, id: memory.id, expectedVersion: memory.version })}
                      />
                    </div>
                  </li>
                );
              }}
            </For>
          </ul>
        </Show>
      </section>
      <section class="detail-section">
        <h3>{t('desktop.base.memoryCandidates')}</h3>
        <Loading active={suggestions.loading()} />
        <ErrorNotice error={suggestions.error()} onRetry={suggestions.refresh} />
        <Show when={suggestions.data()?.length} fallback={<p class="muted">{t('desktop.base.noSuggestions')}</p>}>
          <ul class="live-rows">
            <For each={suggestions.data()}>
              {(item) => (
                <li class="live-row">
                  <p>{item.text}</p>
                  <Status value={item.status} />
                  <Show when={item.sourceRefs?.length}>
                    <small class="muted live-wrap">{item.sourceRefs?.join(', ')}</small>
                  </Show>
                  <Show when={item.status === 'pending'}>
                    <div class="live-actions row-secondary">
                      <Action onClick={() => setCandidate(item)}>{t('desktop.bots.reviewSuggestion')}</Action>
                      <CommandButton
                        action="memory.rejectCandidate"
                        label={t('desktop.base.deny')}
                        input={() => ({ botId: props.bot.id, candidateId: item.id, expectedVersion: item.version })}
                      />
                    </div>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </section>
      <Show when={editor()} keyed>
        {(item) => (
          <MemoryEditor
            botId={props.bot.id}
            memory={item === 'new' ? undefined : item}
            onClose={() => setEditor(undefined)}
          />
        )}
      </Show>
      <Show when={history()} keyed>
        {(item) => <MemoryHistory botId={props.bot.id} memory={item} onClose={() => setHistory(undefined)} />}
      </Show>
      <Show when={candidate()} keyed>
        {(item) => <MemoryEditor botId={props.bot.id} candidate={item} onClose={() => setCandidate(undefined)} />}
      </Show>
      <Show when={review()}>
        <ReviewEditor botId={props.bot.id} onClose={() => setReview(false)} />
      </Show>
    </>
  );
}

function MemoryEditor(props: { botId: string; memory?: Memory; candidate?: MemorySuggestion; onClose: () => void }) {
  const { t } = usePreferences();
  const [body, setBody] = createSignal(props.memory?.text ?? props.candidate?.text ?? '');
  const [tier, setTier] = createSignal<MemoryTier>(props.memory?.tier === 'searchable' ? 'searchable' : 'essential');
  return (
    <Modal
      title={
        props.candidate
          ? t('desktop.bots.reviewSuggestion')
          : t(props.memory ? 'desktop.base.memory' : 'desktop.base.newMemory')
      }
      onClose={props.onClose}
    >
      <LiveForm
        disabled={!body().trim()}
        label={props.candidate ? t('desktop.bots.applySuggestion') : undefined}
        onSubmit={() => {
          if (props.candidate)
            return invoke('memory.applyCandidate', {
              botId: props.botId,
              candidateId: props.candidate.id,
              expectedVersion: props.candidate.version,
              text: body(),
              tier: tier(),
            });
          return invoke('memory.save', {
            botId: props.botId,
            id: props.memory?.id,
            expectedVersion: props.memory?.version,
            text: body(),
            tier: tier(),
          });
        }}
        onSuccess={props.onClose}
      >
        <Field label={t('desktop.base.memory')} required multiline value={body()} onInput={setBody} />
        <div class="field">
          <span>{t('desktop.bots.injectionMode')}</span>
          <ChoiceGroup<MemoryTier>
            label={t('desktop.bots.injectionMode')}
            value={tier()}
            items={[
              { value: 'essential', label: t('desktop.bots.alwaysOn8Kb') },
              { value: 'searchable', label: t('desktop.bots.onDemandSearch') },
            ]}
            onChange={setTier}
          />
        </div>
      </LiveForm>
    </Modal>
  );
}

function MemoryHistory(props: { botId: string; memory: Memory; onClose: () => void }) {
  const { language, t } = usePreferences();
  const revisions = createHostQuery<Revision[]>('memory.revisions', () => ({
    botId: props.botId,
    id: props.memory.id,
  }));
  return (
    <Modal title={t('desktop.bots.memoryVersions')} onClose={props.onClose}>
      <Loading active={revisions.loading()} />
      <ErrorNotice error={revisions.error()} onRetry={revisions.refresh} />
      <ul class="live-rows">
        <For each={revisions.data()}>
          {(item) => (
            <li class="live-row">
              <p>{item.text}</p>
              <span class="muted">{timestamp(item.updatedAt, language())}</span>
              <CommandButton
                action="memory.revert"
                label={t('desktop.bots.restoreThisVersion')}
                input={() => ({
                  botId: props.botId,
                  id: props.memory.id,
                  expectedVersion: props.memory.version,
                  revision: item.version,
                })}
                disabled={item.version === props.memory.version}
                onSuccess={props.onClose}
              />
            </li>
          )}
        </For>
      </ul>
    </Modal>
  );
}

function ReviewEditor(props: { botId: string; onClose: () => void }) {
  const { t } = usePreferences();
  const settings = createHostQuery<ReviewSettings>('memory.reviewSettings', () => ({ botId: props.botId }));
  const sessions = createHostQuery<Conversation[]>('conversations.list', () => ({ botId: props.botId }));
  return (
    <Modal title={t('desktop.bots.experienceReview')} onClose={props.onClose}>
      <Loading active={settings.loading() || sessions.loading()} />
      <ErrorNotice
        error={settings.error() ?? sessions.error()}
        onRetry={() => {
          settings.refresh();
          sessions.refresh();
        }}
      />
      <Show when={settings.data() && sessions.data()}>
        <ReviewFields
          botId={props.botId}
          settings={settings.data() ?? {}}
          sessions={sessions.data() ?? []}
          onClose={props.onClose}
        />
      </Show>
    </Modal>
  );
}

function ReviewFields(props: {
  botId: string;
  settings: ReviewSettings;
  sessions: Conversation[];
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const [enabled, setEnabled] = createSignal(props.settings.enabled ?? false);
  const [time, setTime] = createSignal(
    `${String(props.settings.hour ?? 18).padStart(2, '0')}:${String(props.settings.minute ?? 0).padStart(2, '0')}`,
  );
  const [timezone, setTimezone] = createSignal(
    props.settings.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const [selected, setSelected] = createSignal(props.settings.sessionIds ?? []);
  return (
    <LiveForm
      onSubmit={() => {
        const [hour, minute] = time().split(':').map(Number);
        return invoke('memory.saveReviewSettings', {
          botId: props.botId,
          expectedVersion: props.settings.version,
          enabled: enabled(),
          hour,
          minute,
          timezone: timezone().trim(),
          sessionIds: selected(),
        });
      }}
      disabled={enabled() && (!selected().length || !time() || !timezone().trim())}
      onSuccess={props.onClose}
    >
      <CheckField label={t('desktop.bots.enableExperienceReview')} checked={enabled()} onChange={setEnabled} />
      <div class="field-grid">
        <Field label={t('desktop.base.time')} type="time" required value={time()} onInput={setTime} />
        <Field label={t('desktop.base.timezone')} required value={timezone()} onInput={setTimezone} />
      </div>
      <fieldset class="live-fieldset">
        <legend>{t('desktop.base.conversations')}</legend>
        <For each={props.sessions}>
          {(session) => (
            <CheckField
              label={session.title}
              checked={selected().includes(session.id)}
              onChange={(checked) =>
                setSelected((items) => (checked ? [...items, session.id] : items.filter((id) => id !== session.id)))
              }
            />
          )}
        </For>
      </fieldset>
    </LiveForm>
  );
}
