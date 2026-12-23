import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type {
  ProjectCompileExportFormat,
  ProjectCompileExportResult,
  ProjectTimelineListResult,
} from '../../../shared/projects';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';
import type { ProjectFileEntry } from './live-types';

interface ChapterItem {
  relPath: string;
  title: string;
  wordCount?: number;
  selected: boolean;
}

const COMPILABLE_EXTS = new Set(['.md', '.markdown', '.txt']);

function base64ToUint8Array(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function sha256HexBrowser(bytes: Uint8Array): Promise<string | undefined> {
  if (!globalThis.crypto?.subtle) return undefined;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function pullRemoteCompiledBytes(res: ProjectCompileExportResult): Promise<Uint8Array> {
  const transferId = res.transferId!;
  const totalBytes = res.totalBytes ?? res.bytes;
  const chunkSize = res.chunkSize && res.chunkSize > 0 ? res.chunkSize : 256 * 1024;
  const totalChunks = res.totalChunks ?? Math.max(1, Math.ceil(totalBytes / chunkSize));
  const chunks: Array<Uint8Array | undefined> = new Array(totalChunks);
  let nextIdx = 0;
  let totalLen = 0;
  const concurrency = Math.min(2, Math.max(1, totalChunks));

  const cancelOnHost = () => {
    void invoke('remote.transferCancel', { transferId }).catch(() => {});
  };

  try {
    const worker = async () => {
      while (nextIdx < totalChunks) {
        const index = nextIdx++;
        const part = await invoke<{ dataB64: string; sha256?: string }>('remote.transferPullChunk', {
          transferId,
          index,
        });
        const data = base64ToUint8Array(part.dataB64);
        if (part.sha256) {
          const actualHash = await sha256HexBrowser(data);
          if (actualHash && actualHash !== part.sha256.toLowerCase()) {
            throw new Error('Compiled download chunk checksum mismatch.');
          }
        }
        chunks[index] = data;
        totalLen += data.byteLength;
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } catch (err) {
    cancelOnHost();
    throw err;
  }

  const combined = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    if (!chunk) continue;
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (totalBytes > 0 && combined.byteLength !== totalBytes) {
    throw new Error('Compiled download size mismatch.');
  }
  if (res.sha256) {
    const fullHash = await sha256HexBrowser(combined);
    if (fullHash && fullHash !== res.sha256.toLowerCase()) {
      throw new Error('Compiled download checksum mismatch.');
    }
  }
  return combined;
}

function triggerBrowserDownload(
  fileName: string,
  mimeType: string,
  payload: { bytes?: Uint8Array; contentBase64?: string; textContent?: string },
): void {
  let blob: Blob;
  if (payload.bytes) {
    const copy = new Uint8Array(payload.bytes.byteLength);
    copy.set(payload.bytes);
    blob = new Blob([copy], { type: mimeType });
  } else if (payload.contentBase64) {
    const raw = base64ToUint8Array(payload.contentBase64);
    const copy = new Uint8Array(raw.byteLength);
    copy.set(raw);
    blob = new Blob([copy], { type: mimeType });
  } else {
    blob = new Blob([payload.textContent ?? ''], { type: mimeType });
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function ProjectCompileExportModal(props: {
  projectId: string;
  relDir: string;
  fallbackEntries?: readonly ProjectFileEntry[];
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const defaultTitle = () => props.relDir.split('/').filter(Boolean).pop() || t('desktop.projects.compileDefaultTitle');

  const [docTitle, setDocTitle] = createSignal(defaultTitle());
  const [format, setFormat] = createSignal<ProjectCompileExportFormat>('docx');
  const [includeToc, setIncludeToc] = createSignal(true);
  const [pageBreaks, setPageBreaks] = createSignal(true);
  const [stripFrontmatter, setStripFrontmatter] = createSignal(true);
  const [chapters, setChapters] = createSignal<ChapterItem[]>([]);
  const [initialized, setInitialized] = createSignal(false);
  const [exporting, setExporting] = createSignal(false);

  const timelineQuery = createHostQuery<ProjectTimelineListResult>(
    'projects.files.listTimeline',
    () => ({ projectId: props.projectId, relDir: props.relDir, limit: 200 }),
    false,
  );

  createEffect(
    () => ({ data: timelineQuery.data(), loading: timelineQuery.loading() }),
    ({ data, loading }) => {
      if (initialized()) return;
      if (data && data.items.length > 0) {
        setChapters(
          data.items.map((item) => ({
            relPath: item.relPath,
            title: item.title || item.name,
            wordCount: item.wordCount,
            selected: true,
          })),
        );
        setInitialized(true);
        return;
      }
      if (!loading && (props.fallbackEntries?.length ?? 0) > 0) {
        const list = (props.fallbackEntries ?? [])
          .filter((e) => e.kind === 'file' && COMPILABLE_EXTS.has(e.ext.toLowerCase()))
          .map((e) => ({
            relPath: e.relPath,
            title: e.title || e.name.replace(/\.(md|markdown|txt)$/i, ''),
            wordCount: e.wordCount,
            selected: true,
          }));
        setChapters(list);
        setInitialized(true);
      }
    },
  );

  const selectedChapters = createMemo(() => chapters().filter((c) => c.selected));

  const formatOptions = createMemo(() => [
    { value: 'docx', label: t('desktop.projects.compileExportFormatDocx') },
    { value: 'epub', label: t('desktop.projects.compileExportFormatEpub') },
    { value: 'pdf', label: t('desktop.projects.compileExportFormatPdf'), disabled: remote.isRemote() },
    { value: 'html', label: t('desktop.projects.compileExportFormatHtml') },
    { value: 'md', label: t('desktop.projects.compileExportFormatMd') },
  ]);

  function toggleChapter(relPath: string) {
    setChapters((list) => list.map((c) => (c.relPath === relPath ? { ...c, selected: !c.selected } : c)));
  }

  function moveChapter(index: number, delta: -1 | 1) {
    const nextIdx = index + delta;
    setChapters((list) => {
      if (nextIdx < 0 || nextIdx >= list.length) return list;
      const copy = [...list];
      const [item] = copy.splice(index, 1);
      if (!item) return list;
      copy.splice(nextIdx, 0, item);
      return copy;
    });
  }

  async function handleExport() {
    const picked = selectedChapters();
    if (picked.length === 0 || exporting()) return;
    setExporting(true);
    try {
      const payload = {
        projectId: props.projectId,
        relDir: props.relDir,
        relPaths: picked.map((c) => c.relPath),
        format: format(),
        title: docTitle().trim() || defaultTitle(),
        includeToc: includeToc(),
        pageBreakBetweenChapters: pageBreaks(),
        stripFrontmatter: stripFrontmatter(),
      };
      if (!remote.isRemote()) {
        const res = await invoke<{ saved: boolean; chapterCount?: number; format?: string }>(
          'projects.files.compileExportSave',
          payload,
        );
        if (res?.saved) {
          toast.success(
            t('desktop.projects.compileExportSuccess', {
              count: res.chapterCount ?? picked.length,
              format: (res.format ?? format()).toUpperCase(),
            }),
          );
          props.onClose();
        }
      } else {
        const res = await invoke<ProjectCompileExportResult>('projects.files.compileExport', payload);
        if (res.transferId) {
          const bytes = await pullRemoteCompiledBytes(res);
          triggerBrowserDownload(res.fileName, res.mimeType, { bytes });
        } else {
          triggerBrowserDownload(res.fileName, res.mimeType, {
            contentBase64: res.contentBase64,
            textContent: res.textContent,
          });
        }
        toast.success(
          t('desktop.projects.compileExportSuccess', {
            count: res.chapterCount,
            format: res.format.toUpperCase(),
          }),
        );
        props.onClose();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  }

  return (
    <Modal title={t('desktop.projects.compileExportTitle')} onClose={props.onClose}>
      <div class="project-compile-form">
        <div class="project-compile-row">
          <label class="project-compile-field">
            <span class="project-compile-label">{t('desktop.projects.compileExportDocTitle')}</span>
            <input
              type="text"
              class="project-csv-filter-input"
              value={docTitle()}
              onInput={(e) => setDocTitle(e.currentTarget.value)}
            />
          </label>
          <div class="project-compile-field">
            <span class="project-compile-label">{t('desktop.projects.compileExportFormat')}</span>
            <SelectMenu
              value={format()}
              options={formatOptions()}
              onChange={(val) => setFormat(val as ProjectCompileExportFormat)}
              ariaLabel={t('desktop.projects.compileExportFormat')}
            />
          </div>
        </div>

        <div class="project-compile-toggles">
          <label class="project-compile-check">
            <input type="checkbox" checked={includeToc()} onChange={(e) => setIncludeToc(e.currentTarget.checked)} />
            <span>{t('desktop.projects.compileExportIncludeToc')}</span>
          </label>
          <label class="project-compile-check">
            <input type="checkbox" checked={pageBreaks()} onChange={(e) => setPageBreaks(e.currentTarget.checked)} />
            <span>{t('desktop.projects.compileExportPageBreaks')}</span>
          </label>
          <label class="project-compile-check">
            <input
              type="checkbox"
              checked={stripFrontmatter()}
              onChange={(e) => setStripFrontmatter(e.currentTarget.checked)}
            />
            <span>{t('desktop.projects.compileExportStripFrontmatter')}</span>
          </label>
        </div>

        <div class="project-compile-chapters-head">
          <span class="project-compile-label">
            {t('desktop.projects.compileExportChaptersLabel', { count: selectedChapters().length })}
          </span>
          <div class="project-compile-head-actions">
            <button
              type="button"
              class="project-ghost-btn"
              onClick={() => setChapters((list) => list.map((c) => ({ ...c, selected: true })))}
            >
              {t('desktop.projects.compileExportSelectAll')}
            </button>
            <button
              type="button"
              class="project-ghost-btn"
              onClick={() => setChapters((list) => list.map((c) => ({ ...c, selected: false })))}
            >
              {t('desktop.projects.compileExportClearAll')}
            </button>
          </div>
        </div>

        <Show
          when={chapters().length > 0}
          fallback={<p class="sidebar-empty">{t('desktop.projects.compileExportEmpty')}</p>}
        >
          <div class="project-compile-list">
            <For each={chapters()}>
              {(item, idx) => (
                <div class={['project-compile-item', { 'is-muted': !item.selected }]}>
                  <input type="checkbox" checked={item.selected} onChange={() => toggleChapter(item.relPath)} />
                  <span class="project-compile-item-title" title={item.relPath}>
                    {item.title}
                  </span>
                  <Show when={typeof item.wordCount === 'number'}>
                    <span class="project-word-num">
                      {t('desktop.projects.wordCountCompact', { words: item.wordCount!.toLocaleString() })}
                    </span>
                  </Show>
                  <button
                    type="button"
                    class="icon-button"
                    disabled={idx() === 0}
                    title={t('desktop.projects.compileExportMoveUp')}
                    onClick={() => moveChapter(idx(), -1)}
                  >
                    <Icon name="up" size="xs" />
                  </button>
                  <button
                    type="button"
                    class="icon-button"
                    disabled={idx() === chapters().length - 1}
                    title={t('desktop.projects.compileExportMoveDown')}
                    onClick={() => moveChapter(idx(), 1)}
                  >
                    <Icon name="down" size="xs" />
                  </button>
                </div>
              )}
            </For>
          </div>
        </Show>

        <div class="project-modal-actions">
          <Action onClick={props.onClose}>{t('common.action.cancel')}</Action>
          <button
            type="button"
            class="project-neutral-cta"
            disabled={exporting() || selectedChapters().length === 0}
            onClick={() => void handleExport()}
          >
            {exporting() ? t('desktop.projects.compileExportExporting') : t('desktop.projects.compileExportSubmit')}
          </button>
        </div>
      </div>
    </Modal>
  );
}
