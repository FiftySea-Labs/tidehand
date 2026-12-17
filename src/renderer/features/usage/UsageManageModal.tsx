import { createEffect, createSignal } from 'solid-js';
import type {
  UsageDisplayCurrency,
  UsagePreferences,
  UsagePricingStatus,
  UsageRetentionDays,
} from '../../../shared/usage';
import { RemoteLockBox } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Modal } from '../../ui/components';
import { CommandButton } from '../../ui/live';
import { currencySymbol, displayCurrencyToUsd, usdToDisplayCurrency } from './usage-format';

function formatBudgetInput(usdValue: number | null, currency: UsageDisplayCurrency): string {
  if (!usdValue || !Number.isFinite(usdValue) || usdValue <= 0) return '';
  const display = usdToDisplayCurrency(usdValue, currency);
  const rounded = Math.round(display * 100) / 100;
  return String(rounded);
}

export function UsageManageModal(props: {
  preferences: UsagePreferences;
  pricingStatus: UsagePricingStatus;
  pricingSyncing: boolean;
  exporting: boolean;
  onClose: () => void;
  onUpdatePreferences: (patch: Record<string, unknown>, toastMsg?: string) => Promise<void>;
  onSyncPricing: () => Promise<void>;
  onExport: (format: 'csv' | 'json') => Promise<void>;
  onLedgerCleared: () => void;
}) {
  const { t } = usePreferences();
  const [dailyInput, setDailyInput] = createSignal('');
  const [monthlyInput, setMonthlyInput] = createSignal('');

  const currency = () => props.preferences.currency;
  const symbol = () => currencySymbol(currency());

  createEffect(
    () => [props.preferences.dailyBudgetUsd, props.preferences.monthlyBudgetUsd, currency()] as const,
    ([daily, monthly, cur]) => {
      setDailyInput(formatBudgetInput(daily, cur));
      setMonthlyInput(formatBudgetInput(monthly, cur));
    },
  );

  function handleSaveBudgets() {
    const parseInput = (raw: string): number | null => {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const num = Number(trimmed);
      if (!Number.isFinite(num) || num <= 0) return null;
      return Math.round(displayCurrencyToUsd(num, currency()) * 10_000) / 10_000;
    };
    void props.onUpdatePreferences(
      {
        dailyBudgetUsd: parseInput(dailyInput()),
        monthlyBudgetUsd: parseInput(monthlyInput()),
      },
      t('desktop.usage.budgetAlertsSaved'),
    );
  }

  return (
    <Modal title={t('desktop.usage.pricingBudgetsData')} onClose={props.onClose} class="usage-manage-modal">
      <RemoteLockBox>
        <div class="settings-rows compact-rows">
          <div class="setting-row">
            <span>{t('desktop.usage.displayCurrency')}</span>
            <ChoiceGroup<UsageDisplayCurrency>
              label={t('desktop.usage.displayCurrency')}
              value={currency()}
              onChange={(next) => void props.onUpdatePreferences({ currency: next })}
              items={[
                { value: 'USD', label: 'USD $' },
                { value: 'CNY', label: 'CNY ¥' },
              ]}
            />
          </div>

          <div class="setting-row">
            <span>
              {props.pricingStatus.source === 'cached'
                ? t('desktop.usage.modelsDevCatalogModels', { modelCount: props.pricingStatus.modelCount })
                : t('desktop.usage.bundledOfflinePricingBaseline')}
            </span>
            <Action disabled={props.pricingSyncing} onClick={() => void props.onSyncPricing()}>
              {props.pricingSyncing ? t('desktop.usage.syncing') : t('desktop.usage.syncModelsDev')}
            </Action>
          </div>

          <div class="setting-row">
            <span>{t('desktop.usage.retentionPeriod2')}</span>
            <ChoiceGroup
              label={t('desktop.usage.retentionPeriod2')}
              value={String(props.preferences.retentionDays)}
              onChange={(val) =>
                void props.onUpdatePreferences(
                  { retentionDays: Number(val) as UsageRetentionDays },
                  t('desktop.usage.usageRetentionUpdated'),
                )
              }
              items={[
                { value: '30', label: t('desktop.usage.30d') },
                { value: '90', label: t('desktop.usage.90d') },
                { value: '365', label: t('desktop.usage.1y') },
                { value: '0', label: t('desktop.usage.forever') },
              ]}
            />
          </div>

          <div class="setting-row usage-budget-setting-row">
            <span>{t('desktop.usage.softApiBudgetAlertsCurrency', { currency: currency() })}</span>
            <div class="usage-budget-inputs">
              <input
                type="number"
                min="0"
                step="1"
                aria-label={t('desktop.usage.dailyBudgetLabel', { symbol: symbol() })}
                placeholder={t('desktop.usage.dailyBudgetLabel', { symbol: symbol() })}
                value={dailyInput()}
                onInput={(e) => setDailyInput(e.currentTarget.value)}
              />
              <input
                type="number"
                min="0"
                step="5"
                aria-label={t('desktop.usage.monthlyBudgetLabel', { symbol: symbol() })}
                placeholder={t('desktop.usage.monthlyBudgetLabel', { symbol: symbol() })}
                value={monthlyInput()}
                onInput={(e) => setMonthlyInput(e.currentTarget.value)}
              />
              <Action neutral onClick={handleSaveBudgets}>
                {t('common.action.save')}
              </Action>
            </div>
          </div>

          <div class="setting-row">
            <span>{t('desktop.usage.exportResetLocalLedger')}</span>
            <div class="usage-gov-actions">
              <Action disabled={props.exporting} onClick={() => void props.onExport('csv')}>
                {t('desktop.usage.exportCsv')}
              </Action>
              <Action disabled={props.exporting} onClick={() => void props.onExport('json')}>
                {t('desktop.usage.exportJson')}
              </Action>
              <CommandButton
                action="usage.clear"
                label={t('desktop.usage.clearLedger')}
                confirm={t('desktop.usage.clearLocalUsageStatisticsYour')}
                onSuccess={props.onLedgerCleared}
                input={() => ({})}
              />
            </div>
          </div>
        </div>
      </RemoteLockBox>
    </Modal>
  );
}
