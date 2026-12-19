import { createEffect, createSignal, For, Show } from 'solid-js';
import type { ProjectFileEntry } from '../../../shared/projects';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import type { ProjectActiveSelection } from './live-types';

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp', '.heic']);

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

  createEffect(
    () => ({
      projectId: props.projectId,
      imageRelPaths: props.entries
        .filter((e) => e.kind === 'file' && IMAGE_EXTS.has(e.ext.toLowerCase()))
        .map((e) => e.relPath),
    }),
    ({ projectId, imageRelPaths }) => {
      if (imageRelPaths.length === 0) return;
      let cancelled = false;
      const missing = imageRelPaths.filter((rel) => !thumbs()[rel]);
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

  async function runVisionOcr(entry: ProjectFileEntry, e: MouseEvent) {
    e.stopPropagation();
    if (analyzingPath()) return;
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

  return (
    <div class="project-folder-gallery">
      <For each={props.entries}>
        {(entry) => {
          const isImage = () => entry.kind === 'file' && IMAGE_EXTS.has(entry.ext.toLowerCase());
          const thumbSrc = () => thumbs()[entry.relPath];
          const isBusy = () => analyzingPath() === entry.relPath;
          return (
            <div
              class="project-gallery-card"
              role="button"
              tabindex={0}
              onClick={() => props.onSelectEntry({ kind: entry.kind, relPath: entry.relPath })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  props.onSelectEntry({ kind: entry.kind, relPath: entry.relPath });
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
                <Show when={isImage() && props.canWrite}>
                  <button
                    type="button"
                    class="project-gallery-ocr-btn"
                    disabled={Boolean(analyzingPath())}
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
  );
}
