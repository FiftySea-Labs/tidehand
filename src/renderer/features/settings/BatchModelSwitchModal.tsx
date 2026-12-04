import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { ModelSelection } from '../../../shared/host';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { Loading } from '../../ui/live';
import type { Bot } from '../bots/live-types';
import {
  type BatchSwitchExecutionResult,
  type BatchSwitchSummary,
  planBatchModelSwitch,
  runBatchModelSwitch,
  summarizeBatchModelSwitch,
  undoBatchModelSwitch,
} from './batch-model-switch';
import { ModelPicker, modelLabel } from './ModelPicker';
import type { ModelDirectory } from './model-types';

export function BatchModelSwitchModal(props: { initialTarget?: ModelSelection; onClose: () => void }) {
  const { t } = usePreferences();
  const directory = createHostQuery<ModelDirectory>('models.list', () => ({}), true);
  const bots = createHostQuery<Bot[]>('bots.list', () => ({}), true);

  const [target, setTarget] = createSignal<ModelSelection | undefined>(props.initialTarget);
  const [selectedIds, setSelectedIds] = createSignal<Set<string>>(new Set());
  const [running, setRunning] = createSignal(false);
  const [results, setResults] = createSignal<BatchSwitchExecutionResult[] | null>(null);
  const [undoSummary, setUndoSummary] = createSignal<BatchSwitchSummary | null>(null);

  const activeBots = createMemo(() => (bots.data() ?? []).filter((bot) => !bot.archived));
  const plan = createMemo(() => planBatchModelSwitch(activeBots(), target(), directory.data()));
  const eligiblePlan = createMemo(() => plan().filter((item) => item.status === 'will_change'));

  // Only auto-select eligible BOTs before execution; never clear an active receipt
  // when `bots.refresh()` resolves after `applySwitch()`.
  createEffect(
    () => ({
      hasResults: results() !== null,
      eligible: eligiblePlan()
        .map((item) => item.bot.id)
        .join(','),
    }),
    ({ hasResults }) => {
      if (hasResults) return;
      setSelectedIds(new Set(eligiblePlan().map((item) => item.bot.id)));
    },
  );

  const toggleBot = (botId: string) => {
    const next = new Set(selectedIds());
    if (next.has(botId)) next.delete(botId);
    else next.add(botId);
    setSelectedIds(next);
  };

  const selectAll = () => {
    setSelectedIds(new Set(eligiblePlan().map((item) => item.bot.id)));
  };

  const clearAll = () => {
    setSelectedIds(new Set<string>());
  };

  async function saveBotSelection(params: { bot: Bot; selection: ModelSelection | null }) {
    return invoke<Bot>('bots.save', {
      id: params.bot.id,
      expectedVersion: params.bot.version,
      name: params.bot.name,
      role: params.bot.role,
      selection: params.selection,
    });
  }

  async function applySwitch() {
    const currentTarget = target();
    if (!currentTarget || running() || selectedIds().size === 0) return;
    setRunning(true);
    try {
      const outcome = await runBatchModelSwitch({
        bots: activeBots(),
        selectedBotIds: selectedIds(),
        target: currentTarget,
        directory: directory.data(),
        saveBot: saveBotSelection,
      });
      setResults(outcome);
      refreshHostViews();
      bots.refresh();
    } finally {
      setRunning(false);
    }
  }

  async function handleUndo() {
    const prevResults = results();
    if (!prevResults || running()) return;
    setRunning(true);
    try {
      const botsById = new Map(activeBots().map((bot) => [bot.id, bot]));
      const undoOutcome = await undoBatchModelSwitch({
        results: prevResults,
        botsById,
        saveBot: saveBotSelection,
      });
      setUndoSummary(summarizeBatchModelSwitch(undoOutcome));
      refreshHostViews();
      bots.refresh();
    } finally {
      setRunning(false);
    }
  }

  const summary = createMemo(() => (results() ? summarizeBatchModelSwitch(results()!) : null));
  const selectedCount = () => selectedIds().size;

  return (
    <Modal title={t('desktop.batchSwitch.title')} onClose={props.onClose}>
      <div class="batch-switch-body">
        <Loading active={directory.loading() || bots.loading()} />

        <div class="setting-row batch-switch-target-row">
          <div class="setting-label">
            <span>{t('desktop.batchSwitch.targetLabel')}</span>
          </div>
          <ModelPicker
            label={t('desktop.batchSwitch.targetLabel')}
            emptyLabel={t('desktop.batchSwitch.selectTarget')}
            selection={target()}
            onChange={(next) => {
              setTarget(next);
              setResults(null);
              setUndoSummary(null);
            }}
          />
        </div>

        <Show when={eligiblePlan().length > 0 && !results()}>
          <div class="batch-switch-toolbar">
            <button type="button" class="text-link-button" onClick={selectAll} disabled={running()}>
              {t('desktop.batchSwitch.selectAll')}
            </button>
            <button type="button" class="text-link-button" onClick={clearAll} disabled={running()}>
              {t('desktop.batchSwitch.clearSelection')}
            </button>
          </div>
        </Show>

        <Show when={activeBots().length > 0} fallback={<p class="muted">{t('desktop.base.noBots')}</p>}>
          <div class="batch-switch-list" role="group" aria-label={t('desktop.batchSwitch.title')}>
            <For each={plan()}>
              {(item) => {
                const checked = () => selectedIds().has(item.bot.id);
                const disabled = () => running() || item.status !== 'will_change' || Boolean(results());
                const currentLabel = () =>
                  item.bot.selection
                    ? modelLabel(directory.data(), item.bot.selection)
                    : t('desktop.batchSwitch.inheritsDefault');
                const execRow = () => results()?.find((r) => r.botId === item.bot.id);

                return (
                  <label class={['batch-switch-row', { 'is-muted': item.status !== 'will_change' }]}>
                    <input
                      type="checkbox"
                      checked={checked()}
                      disabled={disabled()}
                      onChange={() => toggleBot(item.bot.id)}
                    />
                    <span class="batch-switch-bot-copy">
                      <strong>{item.bot.name}</strong>
                      <small class="muted">
                        {item.status === 'unchanged'
                          ? t('desktop.batchSwitch.alreadyOnTarget')
                          : t('desktop.batchSwitch.willChange', { current: currentLabel() })}
                      </small>
                    </span>
                    <Show when={execRow()}>
                      {(row) => (
                        <span
                          class="status-chip"
                          data-tone={
                            row().status === 'updated' ? 'success' : row().status === 'failed' ? 'danger' : undefined
                          }
                        >
                          {row().status === 'updated'
                            ? t('desktop.batchSwitch.statusUpdated')
                            : row().status === 'failed'
                              ? t('desktop.batchSwitch.statusFailed')
                              : row().status === 'skipped'
                                ? t('desktop.batchSwitch.statusSkipped')
                                : t('desktop.batchSwitch.statusUnchanged')}
                        </span>
                      )}
                    </Show>
                  </label>
                );
              }}
            </For>
          </div>
        </Show>

        <Show when={target() && eligiblePlan().length === 0 && activeBots().length > 0 && !results()}>
          <p class="muted batch-switch-empty-note">{t('desktop.batchSwitch.noEligible')}</p>
        </Show>

        <Show when={summary()}>
          {(stats) => (
            <div class="batch-switch-receipt" role="status">
              <div class="batch-switch-receipt-copy">
                <Icon name={undoSummary()?.failed ? 'alertCircle' : 'check'} size="sm" />
                <span>
                  {undoSummary()
                    ? undoSummary()!.failed > 0
                      ? t('desktop.batchSwitch.undoPartial', {
                          restored: undoSummary()!.updated,
                          failed: undoSummary()!.failed,
                        })
                      : t('desktop.batchSwitch.undone')
                    : t('desktop.batchSwitch.summary', {
                        updated: stats().updated,
                        unchanged: stats().unchanged,
                        failed: stats().failed,
                      })}
                </span>
              </div>
              <Show when={!undoSummary() && stats().updated > 0}>
                <Action onClick={() => void handleUndo()} disabled={running()}>
                  {t('desktop.batchSwitch.undo')}
                </Action>
              </Show>
            </div>
          )}
        </Show>

        <div class="batch-switch-footer">
          <Action onClick={props.onClose}>{t('common.action.close')}</Action>
          <Show when={!results()}>
            <Action
              primary
              disabled={!target() || selectedCount() === 0 || running()}
              onClick={() => void applySwitch()}
            >
              {running()
                ? t('desktop.batchSwitch.switching')
                : t('desktop.batchSwitch.apply', { count: selectedCount() })}
            </Action>
          </Show>
        </div>
      </div>
    </Modal>
  );
}
