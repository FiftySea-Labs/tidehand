import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty, Field, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CheckField, CommandButton, ErrorNotice, LiveForm, Loading, Status, timestamp } from '../../ui/live';
import type {
  Bot,
  Conversation,
  Memory,
  MemoryBudget,
  MemoryCurationSettingsView,
  MemorySuggestion,
  MemoryTier,
} from './live-types';
import { CurationHistoryModal } from './memory/CurationHistoryModal';
import { MemoryCurationBanner } from './memory/MemoryCurationBanner';
import { MemoryEditorModal } from './memory/MemoryEditorModal';

type Revision = { id: string; version: number; text: string; updatedAt: number };
type MemoryFilter = 'active' | 'essential' | 'searchable' | 'retired';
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

function localTodayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function MemoryPanel(props: { bot: Bot }) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const lifecycleSupported = () =>
    !remote.isRemote() || Boolean(remote.activeHost()?.capabilities?.includes('memory-lifecycle-v1'));
  const [query, setQuery] = createSignal('');
  const [debouncedQuery, setDebouncedQuery] = createSignal('');
  const [filter, setFilter] = createSignal<MemoryFilter>('active');
  const [editor, setEditor] = createSignal<Memory | 'new'>();
  const [history, setHistory] = createSignal<Memory>();
  const [candidate, setCandidate] = createSignal<MemorySuggestion>();
  const [review, setReview] = createSignal(false);
  const [curationHistory, setCurationHistory] = createSignal(false);
  const [actionError, setActionError] = createSignal<unknown>();
  const [curating, setCurating] = createSignal(false);
  const [curateNotice, setCurateNotice] = createSignal<string>();
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;

  onCleanup(() => {
    if (noticeTimer) clearTimeout(noticeTimer);
  });

  function showNotice(msg: string) {
    setCurateNotice(msg);
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      noticeTimer = undefined;
      setCurateNotice(undefined);
    }, 4_000);
  }

  createEffect(
    () => query(),
    (raw) => {
      const timer = setTimeout(() => setDebouncedQuery(raw), 220);
      onCleanup(() => clearTimeout(timer));
    },
  );

  const list = createHostQuery<Memory[]>(
    'memory.list',
    () => ({
      botId: props.bot.id,
      query: debouncedQuery(),
      includeInactive: filter() !== 'retired',
      statusFilter: filter() === 'retired' ? 'retired' : undefined,
    }),
    true,
  );
  const budget = createHostQuery<MemoryBudget>('memory.budget', () => ({ botId: props.bot.id }), true);
  const suggestions = createHostQuery<MemorySuggestion[]>('memory.candidates', () => ({ botId: props.bot.id }), true);

  const filteredItems = createMemo(() => {
    const rows = list.data() ?? [];
    const currentFilter = filter();
    if (currentFilter === 'essential') return rows.filter((row) => (row.tier ?? 'essential') === 'essential');
    if (currentFilter === 'searchable') return rows.filter((row) => row.tier === 'searchable');
    return rows;
  });

  const pinnedPct = () => {
    const data = budget.data();
    if (!data || data.essentialLimit <= 0) return 0;
    return Math.min(100, Math.round(((data.pinnedBytes ?? 0) / data.essentialLimit) * 100));
  };

  const unpinnedEssentialPct = () => {
    const data = budget.data();
    if (!data || data.essentialLimit <= 0) return 0;
    const unpinnedBytes = Math.max(0, data.essentialBytes - (data.pinnedBytes ?? 0));
    return Math.min(100 - pinnedPct(), Math.round((unpinnedBytes / data.essentialLimit) * 100));
  };

  async function togglePin(memory: Memory) {
    setActionError(undefined);
    try {
      await invoke('memory.setPinned', {
        botId: props.bot.id,
        id: memory.id,
        expectedVersion: memory.version,
        pinned: !memory.pinned,
      });
      refreshHostViews();
    } catch (err) {
      setActionError(err);
    }
  }

  async function runCurateNow() {
    if (curating() || !lifecycleSupported()) return;
    setCurating(true);
    setActionError(undefined);
    try {
      const res = await invoke<{
        queued?: boolean;
        alreadyQueued?: boolean;
        expiryOnly?: boolean;
        batch?: { counts?: { expired?: number } };
      }>('memory.curateNow', { botId: props.bot.id });
      refreshHostViews();
      if (res?.queued) {
        showNotice(t('desktop.bots.memoryCurateQueued'));
      } else if (res?.alreadyQueued) {
        showNotice(t('desktop.bots.memoryCurateAlreadyQueued'));
      } else if (res?.expiryOnly && (res.batch?.counts?.expired ?? 0) > 0) {
        showNotice(t('desktop.bots.memoryCurateExpiredSwept', { count: res.batch?.counts?.expired ?? 0 }));
      } else {
        showNotice(t('desktop.bots.memoryCurateNothingToDo'));
      }
    } catch (err) {
      setActionError(err);
    } finally {
      setCurating(false);
    }
  }

  function retiredReasonLabel(reason?: Memory['retiredReason']): string {
    if (reason === 'expired') return t('desktop.bots.memoryRetiredReasonExpired');
    if (reason === 'merged') return t('desktop.bots.memoryRetiredReasonMerged');
    if (reason === 'contradicted') return t('desktop.bots.memoryRetiredReasonContradicted');
    return t('desktop.bots.memoryRetiredReasonObsolete');
  }

  const today = localTodayIso();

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
                <span class="muted">
                  <Show when={info().searchableCount > 0}>
                    {t('desktop.bots.onDemand', { searchableCount: info().searchableCount })}
                  </Show>
                  <Show when={(info().retiredCount ?? 0) > 0}>
                    {info().searchableCount > 0 ? ' · ' : ''}
                    {t('desktop.bots.memoryRetiredCount', { retiredCount: info().retiredCount ?? 0 })}
                  </Show>
                </span>
              </div>
              <div class="memory-budget-track">
                <div class="memory-budget-pinned" style={{ width: `${pinnedPct()}%` }} />
                <div class="memory-budget-fill" style={{ width: `${unpinnedEssentialPct()}%` }} />
              </div>
              <Show when={(info().pinnedBytes ?? 0) > 0}>
                <div class="memory-budget-subline muted">
                  {t('desktop.bots.memoryPinnedBudget', {
                    pinnedBytes: formatKb(info().pinnedBytes ?? 0),
                    pinnedLimit: formatKb(info().pinnedLimit ?? 6_144),
                  })}
                </div>
              </Show>
            </div>
          )}
        </Show>

        <div class="memory-filter-strip" role="tablist" aria-label={t('desktop.base.memory')}>
          {(
            [
              ['active', t('desktop.bots.memoryFilterActive')],
              ['essential', t('desktop.bots.memoryFilterEssential')],
              ['searchable', t('desktop.bots.memoryFilterSearchable')],
              ...(lifecycleSupported() ? ([['retired', t('desktop.bots.memoryFilterRetired')]] as const) : []),
            ] as ReadonlyArray<readonly [MemoryFilter, string]>
          ).map(([value, label]) => (
            <button
              type="button"
              role="tab"
              aria-selected={filter() === value ? 'true' : 'false'}
              class={`memory-filter-chip${filter() === value ? ' is-active' : ''}`}
              onClick={() => setFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>

        <Show when={lifecycleSupported() && budget.data()?.latestUndoableBatch} keyed>
          {(batch) => <MemoryCurationBanner botId={props.bot.id} batch={batch} />}
        </Show>

        <Field label={t('desktop.base.search')} type="search" value={query()} onInput={setQuery} />
        <div class="live-actions memory-toolbar-actions">
          <Action icon="plus" onClick={() => setEditor('new')}>
            {t('desktop.base.addMemory')}
          </Action>
          <Show when={lifecycleSupported()}>
            <Action disabled={curating()} onClick={() => void runCurateNow()}>
              {t('desktop.bots.memoryCurateNow')}
            </Action>
            <Action onClick={() => setCurationHistory(true)}>{t('desktop.bots.memoryCurationHistory')}</Action>
          </Show>
          <RemoteLockBox inline>
            <Action onClick={() => setReview(true)}>{t('desktop.bots.reviewSettings')}</Action>
          </RemoteLockBox>
        </div>
        <Show when={curateNotice()}>
          {(msg) => (
            <p class="muted" role="status" aria-live="polite">
              {msg()}
            </p>
          )}
        </Show>
        <Loading active={list.loading()} />
        <ErrorNotice error={list.error() ?? actionError()} onRetry={list.refresh} />
        <Show
          when={filteredItems().length}
          fallback={
            <Show when={!list.loading()}>
              <Empty icon="layers" compact label={t('desktop.base.noMemory')} />
            </Show>
          }
        >
          <ul class="live-rows">
            <For each={filteredItems()}>
              {(memory) => {
                const tier = (): MemoryTier => (memory.tier === 'searchable' ? 'searchable' : 'essential');
                const nextTier = (): MemoryTier => (tier() === 'essential' ? 'searchable' : 'essential');
                const isRetired = () => memory.status === 'retired';
                const isExpired = () => Boolean(memory.until && today > memory.until);
                return (
                  <li class="live-row">
                    <div class="memory-row-head">
                      <p>{memory.text}</p>
                      <Show when={!isRetired() && lifecycleSupported()}>
                        <button
                          type="button"
                          class={`memory-pin-toggle${memory.pinned ? ' is-pinned' : ''}`}
                          title={memory.pinned ? t('desktop.bots.memoryUnpin') : t('desktop.bots.memoryPin')}
                          aria-label={memory.pinned ? t('desktop.bots.memoryUnpin') : t('desktop.bots.memoryPin')}
                          onClick={() => void togglePin(memory)}
                        >
                          <Icon name="pin" filled={Boolean(memory.pinned)} size="sm" />
                        </button>
                      </Show>
                    </div>
                    <div class="memory-row-meta">
                      <Show
                        when={!isRetired()}
                        fallback={<span class="memory-meta-pill">{retiredReasonLabel(memory.retiredReason)}</span>}
                      >
                        <span class={`memory-tier-pill is-${tier()}`}>
                          {tier() === 'essential' ? t('desktop.bots.alwaysOn2') : t('desktop.bots.onDemand2')}
                        </span>
                      </Show>
                      <Show when={memory.pinned && !isExpired()}>
                        <span class="memory-meta-pill">{t('desktop.bots.memoryPinned')}</span>
                      </Show>
                      <Show when={isExpired() && memory.pinned}>
                        <span class="memory-meta-pill is-expired">{t('desktop.bots.memoryExpiredPinned')}</span>
                      </Show>
                      <Show when={!isRetired() && memory.until && (!isExpired() || !memory.pinned)}>
                        <span class={`memory-meta-pill${isExpired() ? ' is-expired' : ''}`}>
                          {isExpired()
                            ? t('desktop.bots.memoryExpiredTag')
                            : t('desktop.bots.memoryUntilTag', { date: memory.until ?? '' })}
                        </span>
                      </Show>
                      <span class="muted">
                        <Show when={!isRetired()}>
                          {t(memory.enabled ? 'desktop.base.active' : 'desktop.base.paused')} ·{' '}
                        </Show>
                        {timestamp(memory.retiredAt ?? memory.updatedAt, language())}
                      </span>
                    </div>
                    <Show when={memory.retiredNote}>
                      <small class="muted">{memory.retiredNote}</small>
                    </Show>
                    <Show when={memory.sourceRefs?.length}>
                      <small class="muted live-wrap">{memory.sourceRefs?.join(', ')}</small>
                    </Show>
                    <div class="live-actions row-secondary">
                      <Show
                        when={!isRetired()}
                        fallback={
                          <>
                            <CommandButton
                              action="memory.restoreRetired"
                              label={t('desktop.bots.memoryRestore')}
                              input={() => ({ botId: props.bot.id, id: memory.id, expectedVersion: memory.version })}
                            />
                            <CommandButton
                              action="memory.delete"
                              label={t('common.action.delete')}
                              confirm={t('desktop.bots.deleteThisMemory')}
                              input={() => ({ botId: props.bot.id, id: memory.id, expectedVersion: memory.version })}
                            />
                          </>
                        }
                      >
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
                      </Show>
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
          <MemoryEditorModal
            botId={props.bot.id}
            memory={item === 'new' ? undefined : item}
            lifecycleSupported={lifecycleSupported()}
            onClose={() => setEditor(undefined)}
          />
        )}
      </Show>
      <Show when={history()} keyed>
        {(item) => <MemoryHistory botId={props.bot.id} memory={item} onClose={() => setHistory(undefined)} />}
      </Show>
      <Show when={candidate()} keyed>
        {(item) => (
          <MemoryEditorModal
            botId={props.bot.id}
            candidate={item}
            lifecycleSupported={lifecycleSupported()}
            onClose={() => setCandidate(undefined)}
          />
        )}
      </Show>
      <Show when={review()}>
        <ReviewEditor botId={props.bot.id} onClose={() => setReview(false)} />
      </Show>
      <Show when={curationHistory()}>
        <CurationHistoryModal botId={props.bot.id} onClose={() => setCurationHistory(false)} />
      </Show>
    </>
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
  const curation = createHostQuery<MemoryCurationSettingsView>('memory.curationSettings', () => ({
    botId: props.botId,
  }));
  const sessions = createHostQuery<Conversation[]>('conversations.list', () => ({ botId: props.botId }));
  return (
    <Modal title={t('desktop.bots.experienceReview')} onClose={props.onClose}>
      <Loading active={settings.loading() || sessions.loading() || curation.loading()} />
      <ErrorNotice
        error={settings.error() ?? sessions.error() ?? curation.error()}
        onRetry={() => {
          settings.refresh();
          curation.refresh();
          sessions.refresh();
        }}
      />
      <Show when={settings.data() && sessions.data() && curation.data()}>
        <ReviewFields
          botId={props.botId}
          settings={settings.data() ?? {}}
          curation={curation.data()!}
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
  curation: MemoryCurationSettingsView;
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
  const [curationCadence, setCurationCadence] = createSignal<'daily' | 'weekly' | 'off'>(props.curation.cadence);
  const [savedCurationVersion, setSavedCurationVersion] = createSignal(props.curation.version);
  const [savedCurationCadence, setSavedCurationCadence] = createSignal(props.curation.cadence);

  return (
    <LiveForm
      onSubmit={async () => {
        const [hour, minute] = time().split(':').map(Number);
        if (curationCadence() !== savedCurationCadence()) {
          const updatedCuration = await invoke<MemoryCurationSettingsView>('memory.saveCurationSettings', {
            botId: props.botId,
            expectedVersion: savedCurationVersion(),
            enabled: curationCadence() !== 'off',
            cadence: curationCadence(),
          });
          setSavedCurationVersion(updatedCuration.version);
          setSavedCurationCadence(updatedCuration.cadence);
        }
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
      <div class="field">
        <span>{t('desktop.bots.memoryCurationCadence')}</span>
        <ChoiceGroup<'daily' | 'weekly' | 'off'>
          label={t('desktop.bots.memoryCurationCadence')}
          value={curationCadence()}
          items={[
            { value: 'daily', label: t('desktop.bots.memoryCurationDaily') },
            { value: 'weekly', label: t('desktop.bots.memoryCurationWeekly') },
            { value: 'off', label: t('desktop.bots.memoryCurationOff') },
          ]}
          onChange={setCurationCadence}
        />
      </div>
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
