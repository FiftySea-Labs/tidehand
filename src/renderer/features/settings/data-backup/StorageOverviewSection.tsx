import { formatCompactBytes } from '@tidehand/i18n';
import { createSignal, For, Show } from 'solid-js';
import type {
  ReclaimDatabaseResult,
  StorageSegmentKey,
  WorkspaceStorageOverview,
} from '../../../../shared/diagnostics';
import { createHostAction, invoke } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { Action } from '../../../ui/components';
import { ErrorNotice } from '../../../ui/live';

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 4) return `${(bytes / 1024 ** 4).toFixed(2)} TB`;
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  return formatCompactBytes(bytes, { mbDecimals: 2 });
}

const SEGMENT_LABEL_KEYS = {
  database: 'desktop.usage.storageSegmentDatabase',
  attachments: 'desktop.usage.storageSegmentAttachments',
  backups: 'desktop.usage.storageSegmentBackups',
  runtimes: 'desktop.usage.storageSegmentRuntimes',
  botWorkspaces: 'desktop.usage.storageSegmentBotWorkspaces',
} as const satisfies Record<StorageSegmentKey, string>;

export function StorageOverviewSection(props: {
  overview: WorkspaceStorageOverview | undefined;
  loading: boolean;
  onRefresh: () => void;
}) {
  const { t } = usePreferences();
  const reclaimAction = createHostAction();
  const [reclaimNotice, setReclaimNotice] = createSignal('');

  function handleReclaim() {
    setReclaimNotice('');
    void reclaimAction.execute(
      () => invoke<ReclaimDatabaseResult>('diagnostics.reclaimDatabaseSpace', {}),
      (res) => {
        if (res.reclaimedBytes > 0) {
          setReclaimNotice(
            t('desktop.usage.reclaimSpaceDone', {
              reclaimed: formatBytes(res.reclaimedBytes),
              after: formatBytes(res.afterBytes),
            }),
          );
        } else {
          setReclaimNotice(t('desktop.usage.reclaimSpaceNoChange', { after: formatBytes(res.afterBytes) }));
        }
        props.onRefresh();
      },
    );
  }

  const activeSegments = () => {
    const ov = props.overview;
    if (!ov || ov.totalBytes <= 0) return [];
    return ov.segments.filter((seg) => seg.bytes > 0);
  };

  return (
    <section class="storage-overview" data-setting-target="data.storageOverview">
      <header class="settings-section-head settings-subsection-head">
        <div>
          <h3>{t('desktop.usage.storageOverview')}</h3>
          <Show when={props.overview}>
            {(ov) => (
              <p class="muted storage-overview-meta">
                <span>{t('desktop.usage.storageTotal', { size: formatBytes(ov().totalBytes) })}</span>
                <Show when={ov().freeBytes !== null}>
                  <span> · {t('desktop.usage.storageFreeSpace', { size: formatBytes(ov().freeBytes!) })}</span>
                </Show>
              </p>
            )}
          </Show>
        </div>
        <div class="live-actions">
          <Action disabled={props.loading} onClick={props.onRefresh}>
            {t('desktop.usage.storageRefresh')}
          </Action>
          <Action disabled={reclaimAction.pending()} onClick={handleReclaim}>
            {reclaimAction.pending() ? t('desktop.usage.reclaimingSpace') : t('desktop.usage.reclaimSpace')}
          </Action>
        </div>
      </header>

      <ErrorNotice error={reclaimAction.error()} />
      <Show when={reclaimNotice()}>
        {(msg) => (
          <p class="muted storage-overview-notice" role="status">
            {msg()}
          </p>
        )}
      </Show>

      <Show when={props.overview}>
        {(ov) => (
          <>
            <div class="storage-bar" role="img" aria-label={t('desktop.usage.storageOverview')}>
              <For each={activeSegments()}>
                {(seg) => (
                  <span
                    class={`storage-bar-seg storage-seg-${seg.key}`}
                    style={{ 'flex-grow': String(seg.bytes) }}
                    title={`${t(SEGMENT_LABEL_KEYS[seg.key])} · ${formatBytes(seg.bytes)}`}
                  />
                )}
              </For>
            </div>
            <div class="storage-legend">
              <For each={ov().segments}>
                {(seg) => (
                  <span class="storage-legend-item">
                    <span class={`storage-legend-dot storage-seg-${seg.key}`} aria-hidden="true" />
                    <span class="muted">{t(SEGMENT_LABEL_KEYS[seg.key])}</span>
                    <span class="storage-legend-size">{formatBytes(seg.bytes)}</span>
                  </span>
                )}
              </For>
            </div>
          </>
        )}
      </Show>
    </section>
  );
}
