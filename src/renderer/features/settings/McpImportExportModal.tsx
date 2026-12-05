import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import { createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Field, Modal } from '../../ui/components';
import { ErrorNotice, Loading } from '../../ui/live';
import type { McpImportPreviewItem } from './capability-types';

type ImportMode = 'json' | 'local';

interface ImportResultSummary {
  imported: Array<{ id: string; name: string }>;
  skipped: Array<{ key: string; name: string; reason: string }>;
  errors: Array<{ key: string; name: string; code: string }>;
}

function sourceLabel(item: McpImportPreviewItem): string {
  if (item.source === 'claude') return 'Claude Code';
  if (item.source === 'claude_desktop') return 'Claude Desktop';
  if (item.source === 'cursor') return 'Cursor';
  if (item.source === 'codex') return 'Codex';
  if (item.source === 'opencode') return 'OpenCode';
  if (item.source === 'gemini') return 'Gemini';
  if (item.source === 'workspace') {
    const parts = (item.sourcePath ?? '').replace(/\\/g, '/').split('/').filter(Boolean);
    const folder = parts.length >= 2 ? parts[parts.length - 2] : undefined;
    return folder ? `${folder}/.mcp.json` : '.mcp.json';
  }
  return 'JSON';
}

function selectionIdOf(item: McpImportPreviewItem): string {
  return `${item.source}:${item.sourcePath ?? ''}:${item.key}`;
}

/**
 * Guided MCP importer supporting both standard `mcpServers` JSON paste
 * (Claude Desktop, Cursor, VS Code) and read-only local CLI config discovery.
 */
export function McpImportModal(props: { initialMode?: ImportMode; onImported: () => void; onClose: () => void }) {
  const { t } = usePreferences();
  const [mode, setMode] = createSignal<ImportMode>(props.initialMode ?? 'json');
  const [rawJson, setRawJson] = createSignal('');
  const [jsonPreview, setJsonPreview] = createSignal<McpImportPreviewItem[]>();
  const [selectedIds, setSelectedIds] = createSignal<Set<string>>(new Set());
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>();
  const [summary, setSummary] = createSignal<ImportResultSummary>();

  const localQuery = createHostQuery<{ sourcesScanned: string[]; entries: McpImportPreviewItem[] }>(
    'tools.discoverLocalConfigs',
    () => (mode() === 'local' ? {} : undefined),
    false,
  );

  const activeItems = createMemo<McpImportPreviewItem[]>(() =>
    mode() === 'local' ? (localQuery.data()?.entries ?? []) : (jsonPreview() ?? []),
  );

  createEffect(
    () => ({ mode: mode(), entries: localQuery.data()?.entries }),
    ({ mode: currentMode, entries }) => {
      if (currentMode !== 'local' || !entries) return;
      const defaults = new Set<string>();
      for (const item of entries) {
        if (item.valid && !item.duplicateOf) defaults.add(selectionIdOf(item));
      }
      setSelectedIds(defaults);
    },
  );

  function toggleSelected(item: McpImportPreviewItem) {
    const id = selectionIdOf(item);
    const next = new Set(selectedIds());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelectedIds(next);
  }

  const selectedCount = createMemo(
    () => activeItems().filter((item) => item.valid && selectedIds().has(selectionIdOf(item))).length,
  );

  async function previewJson() {
    setError(undefined);
    setSummary(undefined);
    setBusy(true);
    try {
      const res = await invoke<{ entries: McpImportPreviewItem[] }>('tools.previewImport', {
        rawJson: rawJson().trim(),
      });
      setJsonPreview(res.entries);
      const defaults = new Set<string>();
      for (const item of res.entries) {
        if (item.valid && !item.duplicateOf) defaults.add(selectionIdOf(item));
      }
      setSelectedIds(defaults);
    } catch (err) {
      setJsonPreview(undefined);
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function commitImport() {
    setError(undefined);
    setBusy(true);
    try {
      const chosen = activeItems().filter((item) => item.valid && selectedIds().has(selectionIdOf(item)));
      const res =
        mode() === 'local'
          ? await invoke<ImportResultSummary>('tools.importConfig', {
              fromLocalCli: chosen.map((item) => ({
                source: item.source,
                key: item.key,
                ...(item.sourcePath ? { sourcePath: item.sourcePath } : {}),
              })),
              skipDuplicates: false,
            })
          : await invoke<ImportResultSummary>('tools.importConfig', {
              rawJson: rawJson().trim(),
              selectedKeys: chosen.map((item) => item.key),
              skipDuplicates: false,
            });
      setSummary(res);
      if (res.imported.length > 0) {
        props.onImported();
      }
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={t('desktop.settingsCapabilities.importMcpServers')} class="modal-wide" onClose={props.onClose}>
      <div class="app-connect-body">
        <ChoiceGroup
          label={t('desktop.settingsCapabilities.source')}
          value={mode()}
          onChange={(next) => {
            setMode(next as ImportMode);
            setError(undefined);
            setSummary(undefined);
          }}
          items={[
            { value: 'json', label: t('desktop.settingsCapabilities.pasteMcpJson') },
            { value: 'local', label: t('desktop.settingsCapabilities.fromLocalCli') },
          ]}
        />

        <ErrorNotice error={localQuery.error() ?? error()} />

        <Show
          when={!summary()}
          fallback={
            <div class="app-connect-note">
              <strong>
                {t('desktop.settingsCapabilities.importedSummary', {
                  imported: summary()!.imported.length,
                  skipped: summary()!.skipped.length,
                })}
              </strong>
              <Show when={summary()!.errors.length > 0}>
                <p class="muted">
                  {summary()!
                    .errors.map((err) => `${err.name}: ${err.code}`)
                    .join(' · ')}
                </p>
              </Show>
              <div class="dialog-footer-actions">
                <Action primary onClick={props.onClose}>
                  {t('common.action.done')}
                </Action>
              </div>
            </div>
          }
        >
          <Show when={mode() === 'json'}>
            <Field
              label={t('desktop.settingsCapabilities.pasteMcpJson')}
              multiline
              value={rawJson()}
              onInput={(val) => {
                setRawJson(val);
                setJsonPreview(undefined);
              }}
              placeholder={t('desktop.settingsCapabilities.mcpJsonPlaceholder')}
            />
            <div class="live-actions">
              <Action disabled={busy() || !rawJson().trim()} onClick={() => void previewJson()}>
                {t('desktop.settingsCapabilities.parsePreview')}
              </Action>
            </div>
          </Show>

          <Show when={mode() === 'local'}>
            <Loading active={localQuery.loading()} />
            <Show when={!localQuery.loading() && activeItems().length === 0}>
              <p class="muted">{t('desktop.settingsCapabilities.noLocalCliMcpFound')}</p>
            </Show>
          </Show>

          <Show when={activeItems().length > 0}>
            <ul class="mcp-import-list">
              <For each={activeItems()}>
                {(item) => {
                  const secretCount = () => item.secretEnvKeys.length + item.secretHeaderKeys.length;
                  const checked = () => selectedIds().has(selectionIdOf(item));
                  return (
                    <li class="mcp-import-row">
                      <input
                        type="checkbox"
                        checked={checked()}
                        disabled={!item.valid}
                        aria-label={item.name}
                        onChange={() => toggleSelected(item)}
                      />
                      <div class="mcp-import-row-body">
                        <div class="apps-catalog-title">
                          <strong>{item.name}</strong>
                          <span class="status-chip">{item.transport === 'http' ? 'HTTP' : 'stdio'}</span>
                          <Show when={mode() === 'local'}>
                            <span class="status-chip">{sourceLabel(item)}</span>
                          </Show>
                          <Show when={secretCount() > 0}>
                            <span class="status-chip">
                              {t('desktop.settingsCapabilities.secretKeysCount', { count: secretCount() })}
                            </span>
                          </Show>
                          <Show when={item.duplicateOf}>
                            <span class="status-chip warn">
                              {t('desktop.settingsCapabilities.alreadyConnectedAs', {
                                name: item.duplicateOf!.name,
                              })}
                            </span>
                          </Show>
                        </div>
                        <p class="muted">
                          {item.transport === 'http'
                            ? item.url
                            : `${item.command ?? ''} ${(item.args ?? []).join(' ')}`.trim()}
                        </p>
                        <Show when={item.warnings.length > 0}>
                          <p class="muted">{item.warnings.join(' ')}</p>
                        </Show>
                      </div>
                    </li>
                  );
                }}
              </For>
            </ul>
          </Show>

          <div class="dialog-footer-actions">
            <Action onClick={props.onClose}>{t('common.action.cancel')}</Action>
            <Action primary disabled={busy() || selectedCount() === 0} onClick={() => void commitImport()}>
              {busy()
                ? t('desktop.settingsCapabilities.importing')
                : t('desktop.settingsCapabilities.importSelected', { count: selectedCount() })}
            </Action>
          </div>
        </Show>
      </div>
    </Modal>
  );
}

/**
 * Redacted MCP JSON export modal. Replaces all secret env vars and headers with
 * empty placeholders so exported configs can be shared safely.
 */
export function McpExportModal(props: { onClose: () => void }) {
  const { t } = usePreferences();
  const [copied, setCopied] = createSignal(false);
  const exported = createHostQuery<{ count: number; json: string }>('tools.exportConfig', () => ({}), false);

  function copyJson() {
    const content = exported.data()?.json;
    if (!content) return;
    void navigator.clipboard?.writeText(content).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <Modal title={t('desktop.settingsCapabilities.exportMcpConfig')} class="modal-wide" onClose={props.onClose}>
      <div class="app-connect-body">
        <p class="muted">{t('desktop.settingsCapabilities.exportRedactedNote')}</p>
        <Loading active={exported.loading()} />
        <ErrorNotice error={exported.error()} onRetry={exported.refresh} />
        <Show when={exported.data()?.json}>
          <pre class="mcp-export-pre">{exported.data()!.json}</pre>
        </Show>
        <div class="dialog-footer-actions">
          <Action onClick={props.onClose}>{t('common.action.done')}</Action>
          <Action primary disabled={!exported.data()?.json} onClick={copyJson}>
            {copied() ? t('common.action.copied') : t('desktop.settingsCapabilities.copyJson')}
          </Action>
        </div>
      </div>
    </Modal>
  );
}
