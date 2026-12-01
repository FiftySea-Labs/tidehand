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
  const { t, tr } = usePreferences();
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
    <Modal title={tr('Import providers', '导入供应商配置')} onClose={props.onClose} class="provider-import-modal">
      <div class="live-stack">
        <ChoiceGroup
          label={tr('Import source', '导入方式')}
          value={mode()}
          items={[
            { value: 'local', label: tr('Scan this Mac', '扫描本机配置') },
            { value: 'file', label: tr('JSON file', 'JSON 文件') },
          ]}
          onChange={switchMode}
        />

        <Show when={mode() === 'local'}>
          <div class="import-file-bar">
            <span class="muted">
              {tr(
                'Read-only scan of Claude Code, Codex, OpenCode, Alma, and CC Switch. Secrets stay redacted and nothing is saved until you confirm.',
                '只读扫描本机 Claude Code、Codex、OpenCode、Alma 与 CC Switch 配置；密钥脱敏显示，确认前不会写入任何数据。',
              )}
            </span>
            <Action icon="search" disabled={draftAction.pending() || saveAction.pending()} onClick={scanLocal}>
              {draftAction.pending() ? tr('Scanning…', '正在扫描…') : tr('Scan local configs', '扫描本机配置')}
            </Action>
          </div>

          <ErrorNotice error={draftAction.error()} />

          <Show when={localDraft()}>
            {(current) => (
              <>
                <div class="import-source-pills" aria-label={tr('Scanned sources', '已扫描来源')}>
                  <For each={current().sources}>
                    {(item) => (
                      <span class={`status-chip ${item.count > 0 ? 'passed' : 'muted'}`}>
                        {SOURCE_LABELS[item.source] ?? item.source}
                        {' · '}
                        {item.count > 0
                          ? `${item.count}`
                          : item.issue === 'missing'
                            ? tr('None', '未找到')
                            : tr('Skipped', '跳过')}
                      </span>
                    )}
                  </For>
                </div>

                <Show
                  when={current().rows.length > 0}
                  fallback={
                    <p class="muted">
                      {tr(
                        'No importable API provider entries were found on this Mac.',
                        '本机未发现可导入的 API 供应商配置。',
                      )}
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
                                    {tr('Key', '密钥')} {row.keyHint ?? '••••'}
                                  </span>
                                </Show>
                                <Show when={row.conflict}>
                                  <span class="status-chip warn">
                                    {tr('Conflict:', '冲突：')} {row.conflict?.connectionName}
                                  </span>
                                </Show>
                                <Show when={row.issue}>
                                  <span class="status-chip warn">{row.issue}</span>
                                </Show>
                                <Show when={result()?.ok}>
                                  <span class="status-chip passed" role="status">
                                    {tr('Imported', '已导入')}
                                  </span>
                                </Show>
                              </div>
                            </div>
                            <span class="muted live-wrap">
                              {[row.endpoint, row.protocol, `${row.modelCount} ${tr('models', '个模型')}`]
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
                      {tr('Import selected providers', '导入所选供应商')}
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
              {tr(
                'Preview UTF-8 JSON provider definitions before saving.',
                '导入前先预览 UTF-8 JSON 供应商配置，确认后才会保存。',
              )}
            </span>
            <Action icon="upload" disabled={draftAction.pending() || saveAction.pending()} onClick={pickJsonFile}>
              {tr('Choose JSON file', '选择 JSON 文件')}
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
                              label={row.name ?? tr('Entry', '条目') + ' ' + (row.id + 1)}
                              checked={selected().includes(row.id)}
                              disabled={!!row.error || result()?.ok}
                              onChange={(checked) =>
                                setSelected((ids) => (checked ? [...ids, row.id] : ids.filter((id) => id !== row.id)))
                              }
                            />
                            <Show when={result()?.ok}>
                              <span class="status-chip passed" role="status">
                                {tr('Imported', '已导入')}
                              </span>
                            </Show>
                          </div>
                          <span class="muted live-wrap">
                            {[
                              row.endpoint,
                              row.protocol,
                              row.name ? row.modelCount + ' ' + tr('models', '个模型') : undefined,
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
                    {tr('Import selected providers', '导入所选供应商')}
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
