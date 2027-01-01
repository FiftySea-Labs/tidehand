import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js';
import type { ProjectFileEntry } from '../../../shared/projects';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import type { ProjectActiveSelection } from './live-types';

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp', '.heic']);
const BATCH_CHUNK_SIZE = 6;

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function ProjectGalleryView(props: {
  projectId: string;
  entries: readonly ProjectFileEntry[];
  canWrite: boolean;
  onSelectEntry: (sel: ProjectActiveSelection) => void;
  onMutated: () => void;
}) {
  const { t, language } = usePreferences();
  const [thumbs, setThumbs] = createSignal<Record<string, string>>({});
  const [analyzingPath, setAnalyzingPath] = createSignal<string>();
  const [selectMode, setSelectMode] = createSignal(false);
  const [mediaFilter, setMediaFilter] = createSignal<'images' | 'all'>('images');
  const [selectedPaths, setSelectedPaths] = createSignal<string[]>([]);
  const [batchProgress, setBatchProgress] = createSignal<{ done: number; total: number }>();
  let batchCancelRequested = false;

  onCleanup(() => {
    batchCancelRequested = true;
  });

  const imageEntries = createMemo(() =>
    props.entries.filter((e) => e.kind === 'file' && IMAGE_EXTS.has(e.ext.toLowerCase())),
  );

  const hasMixedEntries = createMemo(() => imageEntries().length > 0 && imageEntries().length < props.entries.length);

  const displayedEntries = createMemo(() => {
    if (selectMode()) return imageEntries();
    if (hasMixedEntries() && mediaFilter() === 'images') return imageEntries();
    return props.entries;
  });

  createEffect(
    () => ({
      projectId: props.projectId,
      imageRelPaths: imageEntries().map((e) => e.relPath),
    }),
    ({ projectId, imageRelPaths }) => {
      const validSet = new Set(imageRelPaths);
      setSelectedPaths((prev) => prev.filter((p) => validSet.has(p)));
      if (imageRelPaths.length === 0) {
        setSelectMode(false);
        return;
      }
      let cancelled = false;
      const currentThumbs = untrack(thumbs);
      const missing = imageRelPaths.filter((rel) => !currentThumbs[rel]);
      if (missing.length === 0) return;

      void Promise.all(
        missing.slice(0, 60).map(async (relPath) => {
          try {
            const localRes = await invoke<{ url?: string }>('previewProtocol.registerProjectThumb', {
              projectId,
              relPath,
            });
            if (localRes?.url) return [relPath, localRes.url] as const;
          } catch {
            // Fall back to bounded remote RPC data URL when viewing a remote host.
          }
          try {
            const remoteRes = await invoke<{ dataUrl?: string }>('projects.files.thumb', {
              projectId,
              relPath,
            });
            if (remoteRes?.dataUrl) return [relPath, remoteRes.dataUrl] as const;
          } catch {
            // Leave fallback icon cleanly when thumbnail generation fails.
          }
          return undefined;
        }),
      ).then((results) => {
        if (cancelled) return;
        const updates: Record<string, string> = {};
        for (const pair of results) {
          if (pair) updates[pair[0]] = pair[1];
        }
        if (Object.keys(updates).length > 0) {
          setThumbs((prev) => ({ ...prev, ...updates }));
        }
      });

      return () => {
        cancelled = true;
      };
    },
  );

  function togglePathSelection(relPath: string) {
    setSelectedPaths((prev) => (prev.includes(relPath) ? prev.filter((p) => p !== relPath) : [...prev, relPath]));
  }

  async function runVisionOcr(entry: ProjectFileEntry, e: MouseEvent) {
    e.stopPropagation();
    if (analyzingPath() || batchProgress()) return;
    setAnalyzingPath(entry.relPath);
    try {
      const res = await invoke<{ companionNotesRelPath: string }>('projects.files.analyzeImage', {
        projectId: props.projectId,
        relPath: entry.relPath,
        language: language(),
      });
      toast.success(
        t('desktop.projects.ocrDoneToast', {
          file: res.companionNotesRelPath.split('/').pop() ?? res.companionNotesRelPath,
        }),
      );
      props.onMutated();
      props.onSelectEntry({ kind: 'file', relPath: entry.relPath });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setAnalyzingPath(undefined);
    }
  }

  async function runBatchOcr(outputMode: 'per_image' | 'merged_note') {
    const targets = selectedPaths();
    if (targets.length === 0 || batchProgress() || analyzingPath()) return;
    batchCancelRequested = false;
    setBatchProgress({ done: 0, total: targets.length });
    let totalDone = 0;
    let totalFailed = 0;
    let mergedNoteRelPath: string | undefined;

    try {
      for (let i = 0; i < targets.length; i += BATCH_CHUNK_SIZE) {
        if (batchCancelRequested) break;
        const chunk = targets.slice(i, i + BATCH_CHUNK_SIZE);
        const res = await invoke<{
          succeededCount: number;
          failedCount: number;
          createdNoteRelPath?: string;
        }>('projects.files.analyzeImagesBatch', {
          projectId: props.projectId,
          relPaths: chunk,
          outputMode,
          ...(mergedNoteRelPath ? { mergedNoteRelPath } : {}),
          ...(outputMode === 'merged_note'
            ? {
                mergeStrategy: i === 0 ? 'replace_block' : 'append_block',
                startIndex: i + 1,
              }
            : {}),
          language: language(),
        });
        totalDone += res.succeededCount ?? 0;
        totalFailed += res.failedCount ?? 0;
        if (res.createdNoteRelPath) mergedNoteRelPath = res.createdNoteRelPath;
        setBatchProgress({ done: Math.min(targets.length, i + chunk.length), total: targets.length });
      }
      props.onMutated();
      if (batchCancelRequested) {
        toast.info(t('desktop.projects.galleryBatchOcrCancelledToast'));
      } else if (totalFailed > 0) {
        toast.warning(t('desktop.projects.galleryBatchOcrPartialToast', { done: totalDone, failed: totalFailed }));
      } else if (outputMode === 'merged_note' && mergedNoteRelPath) {
        toast.success(
          t('desktop.projects.galleryBatchOcrMergedToast', {
            file: mergedNoteRelPath.split('/').pop() ?? mergedNoteRelPath,
          }),
        );
        setSelectMode(false);
        setSelectedPaths([]);
        props.onSelectEntry({ kind: 'file', relPath: mergedNoteRelPath });
      } else {
        toast.success(t('desktop.projects.galleryBatchOcrDoneToast', { count: totalDone }));
        setSelectMode(false);
        setSelectedPaths([]);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBatchProgress(undefined);
    }
  }

  return (
    <div class="project-folder-gallery-wrap">
      <Show when={selectMode() || hasMixedEntries() || (props.canWrite && imageEntries().length > 0)}>
        <div class="project-gallery-batch-bar">
          <Show when={hasMixedEntries() && !selectMode()}>
            <div class="project-filter-pills">
              <button
                type="button"
                class={['project-filter-pill', { 'is-active': mediaFilter() === 'images' }]}
                onClick={() => setMediaFilter('images')}
              >
                {t('desktop.projects.galleryFilterImages', { count: imageEntries().length })}
              </button>
              <button
                type="button"
                class={['project-filter-pill', { 'is-active': mediaFilter() === 'all' }]}
                onClick={() => setMediaFilter('all')}
              >
                {t('desktop.projects.galleryFilterAll', { count: props.entries.length })}
              </button>
            </div>
          </Show>

          <Show when={props.canWrite && imageEntries().length > 0}>
            <button
              type="button"
              class={['project-ghost-btn', { 'is-active': selectMode() }]}
              disabled={Boolean(batchProgress())}
              onClick={() => {
                const next = !selectMode();
                setSelectMode(next);
                if (!next) setSelectedPaths([]);
              }}
            >
              <Icon name={selectMode() ? 'check' : 'layers'} size="xs" />
              <span>
                {t(selectMode() ? 'desktop.projects.gallerySelectDone' : 'desktop.projects.gallerySelectToggle')}
              </span>
            </button>
          </Show>

          <Show when={selectMode()}>
            <span class="project-gallery-batch-count">
              {batchProgress()
                ? t('desktop.projects.galleryBatchOcrProgress', {
                    done: batchProgress()!.done,
                    total: batchProgress()!.total,
                  })
                : t('desktop.projects.gallerySelectedCount', { count: selectedPaths().length })}
            </span>
            <Show
              when={batchProgress()}
              fallback={
                <div class="project-gallery-batch-actions">
                  <button
                    type="button"
                    class="project-ghost-btn"
                    disabled={selectedPaths().length === 0}
                    onClick={() => void runBatchOcr('per_image')}
                  >
                    <Icon name="sparkles" size="xs" />
                    <span>{t('desktop.projects.galleryBatchOcrPerImage')}</span>
                  </button>
                  <button
                    type="button"
                    class="project-ghost-btn"
                    disabled={selectedPaths().length === 0}
                    onClick={() => void runBatchOcr('merged_note')}
                  >
                    <Icon name="file" size="xs" />
                    <span>{t('desktop.projects.galleryBatchOcrMerged')}</span>
                  </button>
                </div>
              }
            >
              <button
                type="button"
                class="project-ghost-btn"
                onClick={() => {
                  batchCancelRequested = true;
                }}
              >
                {t('common.action.cancel')}
              </button>
            </Show>
          </Show>
        </div>
      </Show>

      <div class="project-folder-gallery">
        <For each={displayedEntries()}>
          {(entry) => {
            const isImage = () => entry.kind === 'file' && IMAGE_EXTS.has(entry.ext.toLowerCase());
            const thumbSrc = () => thumbs()[entry.relPath];
            const isBusy = () => analyzingPath() === entry.relPath;
            const isSelected = () => selectedPaths().includes(entry.relPath);
            return (
              <div
                class={['project-gallery-card', { 'is-selected': isSelected() }]}
                role="button"
                tabindex={0}
                onClick={() => {
                  if (selectMode() && isImage()) {
                    togglePathSelection(entry.relPath);
                    return;
                  }
                  props.onSelectEntry({ kind: entry.kind, relPath: entry.relPath });
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    if (selectMode() && isImage()) {
                      togglePathSelection(entry.relPath);
                    } else {
                      props.onSelectEntry({ kind: entry.kind, relPath: entry.relPath });
                    }
                  }
                }}
              >
                <div class="project-gallery-thumb">
                  <Show
                    when={thumbSrc()}
                    fallback={
                      <Icon
                        name={
                          entry.kind === 'dir'
                            ? 'folder'
                            : entry.ext === '.pdf'
                              ? 'filePdf'
                              : isImage()
                                ? 'image'
                                : 'file'
                        }
                        size="lg"
                      />
                    }
                  >
                    {(src) => <img class="project-gallery-img" src={src()} alt={entry.name} loading="lazy" />}
                  </Show>
                  <Show when={selectMode() && isImage()}>
                    <span class={['project-gallery-select-dot', { 'is-checked': isSelected() }]} aria-hidden="true">
                      <Show when={isSelected()}>
                        <Icon name="check" size="xs" />
                      </Show>
                    </span>
                  </Show>
                  <Show when={!selectMode() && isImage() && props.canWrite}>
                    <button
                      type="button"
                      class="project-gallery-ocr-btn"
                      disabled={Boolean(analyzingPath() || batchProgress())}
                      onClick={(e) => void runVisionOcr(entry, e)}
                    >
                      <Icon name="sparkles" size="xs" />
                      <span>
                        {t(isBusy() ? 'desktop.projects.extractingImageOcr' : 'desktop.projects.extractImageOcr')}
                      </span>
                    </button>
                  </Show>
                </div>
                <div class="project-gallery-meta">
                  <span class="project-tree-name">{entry.name}</span>
                  <div class="project-gallery-meta-row">
                    <span class="project-conv-meta">
                      {entry.kind === 'dir' ? `${entry.childCount ?? 0}` : formatBytes(entry.size)}
                    </span>
                    <Show when={entry.hasCompanionNotes}>
                      <span class="project-tree-tag">{t('desktop.projects.hasNotesBadge')}</span>
                    </Show>
                  </div>
                </div>
              </div>
            );
          }}
        </For>
      </div>
    </div>
  );
}
