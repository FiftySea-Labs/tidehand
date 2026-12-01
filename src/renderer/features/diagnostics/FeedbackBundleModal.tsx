import { createEffect, createSignal, For, Show } from 'solid-js';
import { getInjectedAppVersion, getInjectedGitCommit, UNKNOWN_GIT_COMMIT } from '../../../shared/build-info';
import type {
  BundleMode,
  BundlePreview,
  CopySummaryResult,
  ExportBundleResult,
  FeedbackCategory,
} from '../../../shared/diagnostics';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Field, Modal } from '../../ui/components';
import { CheckField, ErrorNotice, Loading } from '../../ui/live';
import './diagnostics.css';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function FeedbackBundleModal(props: {
  mode: BundleMode;
  runId?: string;
  errorRef?: string;
  desktop?: boolean;
  onClose: () => void;
}) {
  const { i18nT } = usePreferences();
  const [category, setCategory] = createSignal<FeedbackCategory>(props.mode === 'run' ? 'model_or_tool' : 'bug');
  const [note, setNote] = createSignal('');
  const [includeCrashDumps, setIncludeCrashDumps] = createSignal(false);
  const [preview, setPreview] = createSignal<BundlePreview>();
  const [selectedFile, setSelectedFile] = createSignal<string>('manifest.json');
  const [loading, setLoading] = createSignal(false);
  const [working, setWorking] = createSignal<'export' | 'copy' | 'issue' | undefined>();
  const [error, setError] = createSignal<unknown>();
  const [statusMessage, setStatusMessage] = createSignal('');

  const categories = () => [
    { value: 'bug' as const, label: i18nT('desktop.usage.bug') },
    { value: 'model_or_tool' as const, label: i18nT('desktop.usage.modelTool') },
    { value: 'crash_or_freeze' as const, label: i18nT('desktop.usage.crashFreeze') },
    { value: 'suggestion' as const, label: i18nT('desktop.usage.suggestion') },
  ];

  async function loadPreview() {
    if (!props.desktop) {
      setPreview({
        code: 'TH-7K4M-9P2Q',
        mode: props.mode,
        runId: props.runId,
        generatedAt: new Date().toISOString(),
        totalBytes: 18_420,
        crashDumpsAvailable: 0,
        excludedItems: [
          'Conversation messages and assistant replies',
          'User workspace source files and attachments',
          'BOT confirmed memories and memory review drafts',
          'API keys, OAuth tokens, channel secrets, and keychain material',
          'Raw SQLite database files and local-only protocol wire dumps',
        ],
        files: [
          {
            path: 'manifest.json',
            bytes: 612,
            summary: 'Diagnostic metadata, privacy scope, and collection counts',
            previewText: JSON.stringify(
              { diagnosticCode: 'TH-7K4M-9P2Q', mode: props.mode, privacyNotice: 'Sanitized preview' },
              null,
              2,
            ),
          },
          {
            path: 'system-summary.json',
            bytes: 540,
            summary: 'App/OS/Electron versions, memory, exit autopsy, and crash dump index',
            previewText: JSON.stringify(
              {
                app: {
                  name: 'TideHand',
                  version: getInjectedAppVersion() ?? '0.1.0',
                  commit: getInjectedGitCommit() ?? UNKNOWN_GIT_COMMIT,
                },
                os: { platform: 'darwin', arch: 'arm64' },
              },
              null,
              2,
            ),
          },
          {
            path: 'logs/runtime.ndjson',
            bytes: 17_268,
            summary: 'Allowlisted model/MCP/tool/stderr log records',
            previewText:
              '{"iso":"2026-11-27T23:10:00.000+08:00","level":"info","stream":"runtime","scope":"models:codex","msg":"Preview sample log"}',
          },
        ],
      });
      setSelectedFile('manifest.json');
      return;
    }
    setLoading(true);
    setError(undefined);
    try {
      const next = await invoke<BundlePreview>('diagnostics.previewBundle', {
        mode: props.mode,
        ...(props.runId ? { runId: props.runId } : {}),
        includeCrashDumps: includeCrashDumps(),
      });
      setPreview(next);
      if (!next.files.some((f) => f.path === selectedFile())) {
        setSelectedFile(next.files[0]?.path ?? 'manifest.json');
      }
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }

  createEffect(
    () => includeCrashDumps(),
    () => {
      void loadPreview();
    },
  );

  const activeFile = () => preview()?.files.find((f) => f.path === selectedFile()) ?? preview()?.files[0];

  async function handleExportZip() {
    if (!props.desktop) {
      setStatusMessage(i18nT('desktop.usage.availableInTheDesktopApp'));
      return;
    }
    setWorking('export');
    setError(undefined);
    setStatusMessage('');
    try {
      const res = await invoke<ExportBundleResult>('diagnostics.exportBundle', {
        mode: props.mode,
        ...(props.runId ? { runId: props.runId } : {}),
        includeCrashDumps: includeCrashDumps(),
        note: note(),
        ...(preview()?.code ? { code: preview()!.code } : {}),
      });
      if (res.saved) {
        setStatusMessage(
          i18nT('desktop.usage.savedBundleAndRevealedIn', { code: res.code ?? '', totalBytes0: formatBytes(res.totalBytes ?? 0) }),
        );
      }
    } catch (err) {
      setError(err);
    } finally {
      setWorking(undefined);
    }
  }

  async function handleCopySummary() {
    if (!props.desktop) {
      setStatusMessage(i18nT('desktop.usage.previewSummaryCopied'));
      return;
    }
    setWorking('copy');
    setError(undefined);
    setStatusMessage('');
    try {
      const res = await invoke<CopySummaryResult>('diagnostics.copySummary', {
        category: category(),
        note: note(),
        ...(props.runId ? { runId: props.runId } : {}),
        ...(props.errorRef ? { errorRef: props.errorRef } : {}),
        ...(preview()?.code ? { bundleCode: preview()!.code } : {}),
      });
      if (res.copied) {
        setStatusMessage(i18nT('desktop.usage.copiedSanitizedDiagnosticSummaryTo'));
      }
    } catch (err) {
      setError(err);
    } finally {
      setWorking(undefined);
    }
  }

  async function handleOpenIssue() {
    if (!props.desktop) return;
    setWorking('issue');
    setError(undefined);
    setStatusMessage('');
    try {
      await invoke('diagnostics.openFeedbackIssue', {
        category: category(),
        note: note(),
        ...(props.runId ? { runId: props.runId } : {}),
        ...(props.errorRef ? { errorRef: props.errorRef } : {}),
        ...(preview()?.code ? { bundleCode: preview()!.code } : {}),
      });
      setStatusMessage(
        i18nT('desktop.usage.openedPrefilledGithubIssueIn'),
      );
    } catch (err) {
      setError(err);
    } finally {
      setWorking(undefined);
    }
  }

  return (
    <Modal
      title={
        props.mode === 'run'
          ? i18nT('desktop.usage.exportRunDiagnostics')
          : i18nT('desktop.usage.reportIssueExportDiagnostics')
      }
      class="diag-modal"
      onClose={props.onClose}
    >
      <div class="diag-modal-stack">
        <div class="diag-toolbar">
          <ChoiceGroup
            label={i18nT('desktop.usage.issueCategory')}
            items={categories()}
            value={category()}
            onChange={setCategory}
          />
          <Show when={preview()}>
            {(item) => (
              <span class="diag-badge info">
                {item().code} · {formatBytes(item().totalBytes)}
              </span>
            )}
          </Show>
        </div>

        <Field
          label={i18nT('desktop.usage.optionalNoteRedactedBeforeExport')}
          multiline
          rows={2}
          value={note()}
          placeholder={i18nT('desktop.usage.whatHappenedAndWhatDid')}
          onInput={setNote}
        />

        <Loading active={loading()} />
        <ErrorNotice error={error()} onRetry={() => void loadPreview()} />

        <Show when={preview()}>
          {(item) => (
            <>
              <div class="diag-preview-grid">
                <div class="diag-file-list" role="listbox" aria-label={i18nT('desktop.usage.bundleContents')}>
                  <For each={item().files}>
                    {(file) => (
                      <button
                        type="button"
                        class="diag-file-item"
                        aria-current={activeFile()?.path === file.path ? 'true' : undefined}
                        onClick={() => setSelectedFile(file.path)}
                      >
                        <span class="diag-file-item-head">
                          <span>{file.path}</span>
                          <span class="diag-file-size">{formatBytes(file.bytes)}</span>
                        </span>
                        <span class="diag-file-desc">{file.summary}</span>
                      </button>
                    )}
                  </For>
                </div>

                <div class="diag-preview-pane">
                  <Show when={activeFile()}>
                    {(file) => (
                      <>
                        <div class="diag-log-detail-head">
                          <strong>{file().path}</strong>
                          <span>{formatBytes(file().bytes)}</span>
                        </div>
                        <Show
                          when={!file().binary}
                          fallback={
                            <p class="muted">
                              {i18nT('desktop.usage.binaryCrashpadMinidumpDmpInspecting')}
                            </p>
                          }
                        >
                          <pre class="diag-preview-code">{file().previewText || i18nT('desktop.usage.empty')}</pre>
                        </Show>
                      </>
                    )}
                  </Show>
                </div>
              </div>

              <Show when={item().crashDumpsAvailable > 0}>
                <CheckField
                  label={i18nT('desktop.usage.includeNativeCrashDumpsAvailable', { crashDumpsAvailable: item().crashDumpsAvailable })}
                  checked={includeCrashDumps()}
                  onChange={setIncludeCrashDumps}
                />
              </Show>

              <div>
                <p class="muted" style={{ margin: '0 0 4px', 'font-size': '12.5px' }}>
                  {i18nT('desktop.usage.automaticallyExcludedForYourPrivacy')}
                </p>
                <ul class="diag-exclusions">
                  <li>
                    {i18nT('desktop.usage.conversationMessagesAssistantRepliesAnd')}
                  </li>
                  <li>
                    {i18nT('desktop.usage.workspaceSourceFilesAttachmentsAnd')}
                  </li>
                  <li>
                    {i18nT('desktop.usage.apiKeysOauthTokensChannel')}
                  </li>
                </ul>
              </div>
            </>
          )}
        </Show>

        <div class="diag-modal-footer">
          <div class="diag-status-note" role="status">
            {statusMessage()}
          </div>
          <div class="diag-modal-actions">
            <Action icon="copy" disabled={Boolean(working())} onClick={() => void handleCopySummary()}>
              {working() === 'copy' ? i18nT('desktop.usage.copying') : i18nT('desktop.usage.copySummary')}
            </Action>
            <Action icon="globe" disabled={Boolean(working()) || !props.desktop} onClick={() => void handleOpenIssue()}>
              {working() === 'issue' ? i18nT('desktop.usage.opening') : i18nT('desktop.usage.reportOnGithub')}
            </Action>
            <Action icon="upload" primary disabled={Boolean(working())} onClick={() => void handleExportZip()}>
              {working() === 'export' ? i18nT('desktop.bots.saving') : i18nT('desktop.usage.saveDiagnosticZip')}
            </Action>
          </div>
        </div>
      </div>
    </Modal>
  );
}
