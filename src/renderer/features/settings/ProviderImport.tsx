import { createSignal, For, onCleanup, Show } from 'solid-js';
import { createHostAction, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Modal } from '../../ui/components';
import { CheckField, ErrorNotice } from '../../ui/live';

type ImportRow = {
  id: number;
  name?: string;
  endpoint?: string;
  protocol?: string;
  modelCount: number;
  error?: string;
};
type FileDraft = { id: string; rows: ImportRow[] };
type LocalSourceSummary = { source: string; count: number; issue?: string };
type LocalImportRow = {
  id: number;
  source: string;
  ref: string;
  name: string;
  endpoint?: string;
  protocol?: string;
  models: Array<{ modelId: string; name: string }>;
  modelCount: number;
  hasApiKey: boolean;
  keyHint?: string;
  conflict?: { connectionId: string; connectionName: string; kind: 'endpoint' | 'name' };
  disabled?: boolean;
  issue?: string;
};
type LocalDraft = { id: string; sources: LocalSourceSummary[]; rows: LocalImportRow[] };
type Result = { id: number; ok: boolean; error?: string };

const SOURCE_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  alma: 'Alma',
  'cc-switch': 'CC Switch',
};

/**
 * Unified provider import dialog supporting both read-only local configuration
 * scanning (Claude Code / Codex / OpenCode / Alma / CC Switch) and JSON file import.
 * Keeps zero writes and fully redacted secrets until the user confirms selected rows.
 */
export function ProviderImport(props: { onClose: () => void; initialMode?: 'local' | 'file' }) {
  const { t, i18nT } = usePreferences();
  const [mode, setMode] = createSignal<'local' | 'file'>(props.initialMode ?? 'local');
  const draftAction = createHostAction();
  const saveAction = createHostAction();
  const [fileDraft, setFileDraft] = createSignal<FileDraft | null>();
  const [localDraft, setLocalDraft] = createSignal<LocalDraft | null>();
  const [selected, setSelected] = createSignal<number[]>([]);
  const [results, setResults] = createSignal<Result[]>([]);
  let active = true;

  onCleanup(() => {
    active = false;
    if (fileDraft()?.id) void invoke('models.cancelProviderImport', { id: fileDraft()?.id }).catch(() => {});
    if (localDraft()?.id) void invoke('models.cancelLocalImport', { id: localDraft()?.id }).catch(() => {});
  });

  function switchMode(next: 'local' | 'file') {
    setMode(next);
    setSelected([]);
    setResults([]);
    draftAction.clearError();
    saveAction.clearError();
  }

  function scanLocal() {
    void draftAction.execute(
      () => invoke<LocalDraft>('models.previewLocalImport'),
      (next) => {
        if (!active && next) {
          void invoke('models.cancelLocalImport', { id: next.id }).catch(() => {});
          return;
        }
        setLocalDraft(next);
        setSelected(next.rows.filter((row) => !row.issue && !row.conflict && !row.disabled).map((row) => row.id));
        setResults([]);
      },
    );
  }

  function pickJsonFile() {
    void draftAction.execute(
      () => invoke<FileDraft | null>('models.previewProviderImport'),
      (next) => {
        if (!active && next) {
          void invoke('models.cancelProviderImport', { id: next.id }).catch(() => {});
          return;
        }
        setFileDraft(next);
        setSelected(next?.rows.filter((row) => !row.error).map((row) => row.id) ?? []);
        setResults([]);
      },
    );
  }

  return (
    <Modal title={i18nT('desktop.settingsModels.importProviders')} onClose={props.onClose} class="provider-import-modal">
      <div class="live-stack">
        <ChoiceGroup
          label={i18nT('desktop.settingsModels.importSource')}
          value={mode()}
          items={[
            { value: 'local', label: i18nT('desktop.settingsModels.scanThisMac') },
            { value: 'file', label: i18nT('desktop.settingsModels.jsonFile') },
          ]}
          onChange={switchMode}
        />

        <Show when={mode() === 'local'}>
          <div class="import-file-bar">
            <span class="muted">
              {i18nT('desktop.settingsModels.readOnlyScanOfClaude')}
            </span>
            <Action icon="search" disabled={draftAction.pending() || saveAction.pending()} onClick={scanLocal}>
              {draftAction.pending() ? i18nT('desktop.settingsModels.scanning') : i18nT('desktop.settingsModels.scanLocalConfigs')}
            </Action>
          </div>

          <ErrorNotice error={draftAction.error()} />

          <Show when={localDraft()}>
            {(current) => (
              <>
                <div class="import-source-pills" aria-label={i18nT('desktop.settingsModels.scannedSources')}>
                  <For each={current().sources}>
                    {(item) => (
                      <span class={`status-chip ${item.count > 0 ? 'passed' : 'muted'}`}>
                        {SOURCE_LABELS[item.source] ?? item.source}
                        {' · '}
                        {item.count > 0
                          ? `${item.count}`
                          : item.issue === 'missing'
                            ? i18nT('desktop.settingsModels.none')
                            : i18nT('desktop.flows.skipped')}
                      </span>
                    )}
                  </For>
                </div>

                <Show
                  when={current().rows.length > 0}
                  fallback={
                    <p class="muted">
                      {i18nT('desktop.settingsModels.noImportableApiProviderEntries')}
                    </p>
                  }
                >
                  <ul class="live-rows">
                    <For each={current().rows}>
                      {(row) => {
                        const result = () => results().find((item) => item.id === row.id);
                        const previewModels = () =>
                          row.models
                            .slice(0, 4)
                            .map((m) => m.modelId)
                            .join(', ') + (row.models.length > 4 ? ` +${row.models.length - 4}` : '');
                        return (
                          <li class="live-row import-preview-row">
                            <div class="import-preview-head">
                              <CheckField
                                label={row.name}
                                checked={selected().includes(row.id)}
                                disabled={!!row.issue || result()?.ok}
                                onChange={(checked) =>
                                  setSelected((ids) => (checked ? [...ids, row.id] : ids.filter((id) => id !== row.id)))
                                }
                              />
                              <div class="import-preview-badges">
                                <span class="status-chip">{SOURCE_LABELS[row.source] ?? row.source}</span>
                                <Show when={row.hasApiKey}>
                                  <span class="status-chip">
                                    {i18nT('desktop.settingsModels.key')} {row.keyHint ?? '••••'}
                                  </span>
                                </Show>
                                <Show when={row.conflict}>
                                  <span class="status-chip warn">
                                    {i18nT('desktop.settingsModels.conflict')} {row.conflict?.connectionName}
                                  </span>
                                </Show>
                                <Show when={row.issue}>
                                  <span class="status-chip warn">{row.issue}</span>
                                </Show>
                                <Show when={result()?.ok}>
                                  <span class="status-chip passed" role="status">
                                    {i18nT('desktop.settingsModels.imported')}
                                  </span>
                                </Show>
                              </div>
                            </div>
                            <span class="muted live-wrap">
                              {[row.endpoint, row.protocol, `${row.modelCount} ${i18nT('desktop.settingsModels.models2')}`]
                                .filter(Boolean)
                                .join(' · ')}
                            </span>
                            <Show when={previewModels()}>
                              <small class="muted live-wrap">{previewModels()}</small>
                            </Show>
                            <ErrorNotice error={result()?.error} showCode={false} />
                          </li>
                        );
                      }}
                    </For>
                  </ul>

                  <ErrorNotice error={saveAction.error()} />

                  <div class="dialog-footer-actions">
                    <Action onClick={props.onClose}>{t('cancel')}</Action>
                    <Action
                      primary
                      disabled={!selected().length || saveAction.pending()}
                      onClick={() =>
                        void saveAction.execute(
                          () => invoke<Result[]>('models.commitLocalImport', { id: current().id, rows: selected() }),
                          (items) => {
                            setResults((previous) => [
                              ...previous.filter((row) => !items.some((item) => item.id === row.id)),
                              ...items,
                            ]);
                            setSelected((ids) => ids.filter((id) => !items.some((item) => item.id === id && item.ok)));
                          },
                        )
                      }
                    >
                      {i18nT('desktop.settingsModels.importSelectedProviders')}
                    </Action>
                  </div>
                </Show>
              </>
            )}
          </Show>
        </Show>

        <Show when={mode() === 'file'}>
          <div class="import-file-bar">
            <span class="muted">
              {i18nT('desktop.settingsModels.previewUtf8JsonProvider')}
            </span>
            <Action icon="upload" disabled={draftAction.pending() || saveAction.pending()} onClick={pickJsonFile}>
              {i18nT('desktop.settingsModels.chooseJsonFile')}
            </Action>
          </div>

          <ErrorNotice error={draftAction.error()} />

          <Show when={fileDraft()}>
            {(current) => (
              <>
                <ul class="live-rows">
                  <For each={current().rows}>
                    {(row) => {
                      const result = () => results().find((item) => item.id === row.id);
                      return (
                        <li class="live-row import-preview-row">
                          <div class="import-preview-head">
                            <CheckField
                              label={row.name ?? i18nT('desktop.settingsModels.entry') + ' ' + (row.id + 1)}
                              checked={selected().includes(row.id)}
                              disabled={!!row.error || result()?.ok}
                              onChange={(checked) =>
                                setSelected((ids) => (checked ? [...ids, row.id] : ids.filter((id) => id !== row.id)))
                              }
                            />
                            <Show when={result()?.ok}>
                              <span class="status-chip passed" role="status">
                                {i18nT('desktop.settingsModels.imported')}
                              </span>
                            </Show>
                          </div>
                          <span class="muted live-wrap">
                            {[
                              row.endpoint,
                              row.protocol,
                              row.name ? row.modelCount + ' ' + i18nT('desktop.settingsModels.models2') : undefined,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                          <ErrorNotice error={row.error ?? result()?.error} showCode={false} />
                        </li>
                      );
                    }}
                  </For>
                </ul>

                <ErrorNotice error={saveAction.error()} />

                <div class="dialog-footer-actions">
                  <Action onClick={props.onClose}>{t('cancel')}</Action>
                  <Action
                    primary
                    disabled={!selected().length || saveAction.pending()}
                    onClick={() =>
                      void saveAction.execute(
                        () => invoke<Result[]>('models.commitProviderImport', { id: current().id, rows: selected() }),
                        (items) => {
                          setResults((previous) => [
                            ...previous.filter((row) => !items.some((item) => item.id === row.id)),
                            ...items,
                          ]);
                          setSelected((ids) => ids.filter((id) => !items.some((item) => item.id === id && item.ok)));
                        },
                      )
                    }
                  >
                    {i18nT('desktop.settingsModels.importSelectedProviders')}
                  </Action>
                </div>
              </>
            )}
          </Show>
        </Show>
      </div>
    </Modal>
  );
}
