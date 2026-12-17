import { createSignal, For, Show } from 'solid-js';
import type { UsageDisplayCurrency, UsageMetric, UsageRange } from '../../../shared/usage';
import { usePreferences } from '../../i18n/preferences';
import { ChoiceGroup } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import { harnessLabel } from './usage-format';

export type PresetRange = 'today' | '7d' | '30d' | 'all';

export interface ActiveDrillFilterChip {
  id: string;
  label: string;
  onRemove: () => void;
}

/**
 * Page-level top header housing only global controls (Manage modal & page refresh)
 * so real-time account quotas are visually decoupled from historical filter scopes.
 */
export function UsageHeader(props: {
  desktop?: boolean;
  loading: boolean;
  canManage: boolean;
  onOpenManage: () => void;
  onRefresh: () => void;
}) {
  const { t } = usePreferences();

  return (
    <header class="usage-header">
      <div class="usage-header-top">
        <h2>{t('desktop.usage.usageAnalytics')}</h2>
        <div class="usage-header-controls">
          <Show when={props.desktop}>
            <button
              type="button"
              class="usage-manage-btn"
              disabled={!props.canManage}
              onClick={props.onOpenManage}
              aria-label={t('desktop.usage.pricingBudgetsData')}
              title={t('desktop.usage.pricingBudgetsData')}
            >
              <Icon name="sliders" size="sm" />
              <span>{t('desktop.usage.manage')}</span>
            </button>
          </Show>
          <button
            type="button"
            class="icon-button outlined"
            disabled={props.loading}
            aria-label={t('desktop.usage.refreshUsage')}
            title={t('desktop.usage.refreshUsage')}
            onClick={props.onRefresh}
          >
            <Icon name="refresh" size="sm" />
          </button>
        </div>
      </div>
    </header>
  );
}

/**
 * Scoped header and filter bar placed directly above historical analytics
 * (Hero KPI, Stacked Bar Chart, Activity Heatmap, Breakdown table, Recent Runs).
 */
export function UsageHistoryControls(props: {
  desktop?: boolean;
  range: UsageRange;
  todayKey?: string;
  metric: UsageMetric;
  currency: UsageDisplayCurrency;
  executorKind: 'all' | 'bot' | 'flow';
  harness: string;
  availableHarnesses: readonly string[];
  drillChips: readonly ActiveDrillFilterChip[];
  onMetricChange: (next: UsageMetric) => void;
  onCurrencyChange: (next: UsageDisplayCurrency) => void;
  onRangeChange: (next: UsageRange) => void;
  onExecutorKindChange: (next: 'all' | 'bot' | 'flow') => void;
  onHarnessChange: (next: string) => void;
  onClearAllFilters: () => void;
}) {
  const { t } = usePreferences();
  const [dateOpen, setDateOpen] = createSignal(false);

  const selectedDay = () => (props.range.startsWith('day:') ? props.range.slice(4) : null);
  const presetValue = (): PresetRange => (props.range.startsWith('day:') ? '30d' : (props.range as PresetRange));

  return (
    <div class="usage-history-controls">
      <header class="usage-section-head usage-history-head">
        <div class="usage-section-title">
          <h3>{t('desktop.usage.usageHistory')}</h3>
        </div>
        <div class="usage-header-controls">
          <ChoiceGroup
            label={t('desktop.usage.primaryMetric')}
            value={props.metric}
            onChange={props.onMetricChange}
            items={[
              { value: 'tokens', label: t('desktop.usage.tokens') },
              { value: 'cost', label: t('desktop.usage.estCost') },
            ]}
          />
          <Show when={props.desktop && props.metric === 'cost'}>
            <ChoiceGroup<UsageDisplayCurrency>
              label={t('desktop.usage.displayCurrency')}
              value={props.currency}
              onChange={props.onCurrencyChange}
              items={[
                { value: 'USD', label: 'USD $' },
                { value: 'CNY', label: 'CNY ¥' },
              ]}
            />
          </Show>
        </div>
      </header>

      <div class="usage-filter-bar">
        <div class="usage-filter-group">
          <ChoiceGroup
            label={t('desktop.usage.timeRange')}
            value={presetValue()}
            onChange={(next) => {
              setDateOpen(false);
              props.onRangeChange(next);
            }}
            items={[
              { value: 'today', label: t('common.time.today') },
              { value: '7d', label: t('desktop.usage.7d') },
              { value: '30d', label: t('desktop.usage.30d') },
              { value: 'all', label: t('desktop.settingsRemote.all') },
            ]}
          />

          <Show
            when={selectedDay()}
            fallback={
              <Show
                when={dateOpen()}
                fallback={
                  <button
                    type="button"
                    class="usage-date-trigger"
                    aria-label={t('desktop.usage.exactDate')}
                    title={t('desktop.usage.pickDate')}
                    onClick={() => setDateOpen(true)}
                  >
                    <Icon name="calendar" size="sm" />
                  </button>
                }
              >
                <label class="usage-date-picker">
                  <span class="sr-only">{t('desktop.usage.exactDate')}</span>
                  <input
                    type="date"
                    autofocus
                    value=""
                    max={props.todayKey}
                    onBlur={(e) => {
                      if (!e.currentTarget.value) setDateOpen(false);
                    }}
                    onInput={(e) => {
                      const value = e.currentTarget.value;
                      if (!value) {
                        setDateOpen(false);
                        props.onRangeChange('30d');
                      } else if (!props.todayKey || value <= props.todayKey) {
                        setDateOpen(false);
                        props.onRangeChange(`day:${value}`);
                      }
                    }}
                  />
                </label>
              </Show>
            }
          >
            {(day) => (
              <button
                type="button"
                class="usage-clear-day"
                title={t('desktop.usage.exactDate')}
                onClick={() => props.onRangeChange('30d')}
              >
                <Icon name="calendar" size="xs" />
                <span>{day()}</span>
                <Icon name="close" size="xs" />
              </button>
            )}
          </Show>
        </div>

        <div class="usage-filter-group">
          <ChoiceGroup
            label={t('desktop.usage.executorScope')}
            value={props.executorKind}
            onChange={props.onExecutorKindChange}
            items={[
              { value: 'all', label: t('desktop.settingsRemote.all') },
              { value: 'bot', label: 'BOT' },
              { value: 'flow', label: t('desktop.nav.flow') },
            ]}
          />
          <Show when={props.availableHarnesses.length > 1 || Boolean(props.harness)}>
            <SelectMenu
              variant="compact"
              align="end"
              class="usage-select"
              ariaLabel={t('desktop.usage.engineFilter')}
              value={props.harness}
              options={[
                { value: '', label: t('desktop.usage.allEngines') },
                ...Array.from(new Set([...props.availableHarnesses, ...(props.harness ? [props.harness] : [])]))
                  .sort()
                  .map((item) => ({
                    value: item,
                    label: harnessLabel(item, t),
                  })),
              ]}
              onChange={props.onHarnessChange}
            />
          </Show>
        </div>
      </div>

      {/* Active drill-down filter chips */}
      <Show when={props.drillChips.length > 0}>
        <div class="usage-drill-bar" role="region" aria-label={t('desktop.usage.filterByItem')}>
          <For each={props.drillChips}>
            {(chip) => (
              <button type="button" class="usage-drill-chip" onClick={chip.onRemove}>
                <span>{chip.label}</span>
                <Icon name="close" size="xs" />
              </button>
            )}
          </For>
          <button type="button" class="text-link usage-drill-clear" onClick={props.onClearAllFilters}>
            {t('desktop.usage.clearFilters')}
          </button>
        </div>
      </Show>
    </div>
  );
}
