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
  const { tr } = usePreferences();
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
    { value: 'bug' as const, label: tr('Bug', '功能异常') },
    { value: 'model_or_tool' as const, label: tr('Model / Tool', '模型或工具') },
    { value: 'crash_or_freeze' as const, label: tr('Crash / Freeze', '崩溃或卡顿') },
    { value: 'suggestion' as const, label: tr('Suggestion', '体验建议') },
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
      setStatusMessage(tr('Available in the desktop app.', '仅桌面端支持导出压缩包。'));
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
          tr(
            `Saved bundle ${res.code ?? ''} (${formatBytes(res.totalBytes ?? 0)}) and revealed in Finder.`,
            `已保存诊断包 ${res.code ?? ''}（${formatBytes(res.totalBytes ?? 0)}）并在 Finder 中定位。`,
          ),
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
      setStatusMessage(tr('Preview summary copied.', '已复制示例摘要。'));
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
        setStatusMessage(tr('Copied sanitized diagnostic summary to clipboard.', '已将脱敏诊断摘要复制到剪贴板。'));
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
        tr('Opened prefilled GitHub Issue in your browser.', '已在浏览器中打开预填的 GitHub 反馈页面。'),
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
          ? tr('Export run diagnostics', '导出本次运行诊断包')
          : tr('Report issue & export diagnostics', '反馈问题与导出诊断包')
      }
      class="diag-modal"
      onClose={props.onClose}
    >
      <div class="diag-modal-stack">
        <div class="diag-toolbar">
          <ChoiceGroup
            label={tr('Issue category', '问题类别')}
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
          label={tr('Optional note (redacted before export)', '补充说明（可选，导出前自动脱敏）')}
          multiline
          rows={2}
          value={note()}
          placeholder={tr('What happened and what did you expect?', '简述现象或触发步骤，便于定位问题…')}
          onInput={setNote}
        />

        <Loading active={loading()} />
        <ErrorNotice error={error()} onRetry={() => void loadPreview()} />

        <Show when={preview()}>
          {(item) => (
            <>
              <div class="diag-preview-grid">
                <div class="diag-file-list" role="listbox" aria-label={tr('Bundle contents', '诊断包文件清单')}>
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
                              {tr(
                                'Binary Crashpad minidump (.dmp). Inspecting binary contents is not shown inline.',
                                '原生 Crashpad 二进制崩溃转储（.dmp），不支持纯文本预览。',
                              )}
                            </p>
                          }
                        >
                          <pre class="diag-preview-code">{file().previewText || tr('(empty)', '（空）')}</pre>
                        </Show>
                      </>
                    )}
                  </Show>
                </div>
              </div>

              <Show when={item().crashDumpsAvailable > 0}>
                <CheckField
                  label={tr(
                    `Include native crash dumps (${item().crashDumpsAvailable} available — off by default; binary .dmp files may contain memory fragments)`,
                    `附带原生崩溃转储（检测到 ${item().crashDumpsAvailable} 份；默认不勾选，二进制 .dmp 可能含进程内存片段）`,
                  )}
                  checked={includeCrashDumps()}
                  onChange={setIncludeCrashDumps}
                />
              </Show>

              <div>
                <p class="muted" style={{ margin: '0 0 4px', 'font-size': '12.5px' }}>
                  {tr('Automatically excluded for your privacy:', '以下隐私内容永不包含在诊断包中：')}
                </p>
                <ul class="diag-exclusions">
                  <li>
                    {tr('Conversation messages, assistant replies, and BOT memories', '对话正文、助手回复与 BOT 记忆')}
                  </li>
                  <li>
                    {tr(
                      'Workspace source files, attachments, and raw SQLite databases',
                      '工作区源码文件、附件与原始 SQLite 数据库',
                    )}
                  </li>
                  <li>
                    {tr(
                      'API keys, OAuth tokens, channel secrets, and local-only traces',
                      'API Key、OAuth 令牌、渠道密钥及本地临时抓包',
                    )}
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
              {working() === 'copy' ? tr('Copying…', '复制中…') : tr('Copy summary', '复制摘要')}
            </Action>
            <Action icon="globe" disabled={Boolean(working()) || !props.desktop} onClick={() => void handleOpenIssue()}>
              {working() === 'issue' ? tr('Opening…', '打开中…') : tr('Report on GitHub', '打开 GitHub 反馈')}
            </Action>
            <Action icon="upload" primary disabled={Boolean(working())} onClick={() => void handleExportZip()}>
              {working() === 'export' ? tr('Saving…', '保存中…') : tr('Save diagnostic ZIP', '保存诊断包 (.zip)')}
            </Action>
          </div>
        </div>
      </div>
    </Modal>
  );
}
