import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import {
  PROJECT_PDF_HIGHLIGHT_COLORS,
  type ProjectPdfAnnotation,
  type ProjectPdfAnnotationsListResult,
  type ProjectPdfHighlightColor,
  type ProjectPdfHighlightRect,
} from '../../../shared/projects';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';

const MAX_EXTRACTED_RECTS = 64;
const SAME_LINE_DY = 0.004;

function round4(v: number): number {
  return Math.round(Math.max(0, Math.min(1, v)) * 10_000) / 10_000;
}

/**
 * Extracts normalized `[0..1]` highlight rects from a DOM selection `Range`, strictly
 * filtered to `anchorPageEl`'s bounding box and line-merged (`dy <= 0.004`).
 */
export function extractNormalizedSelectionRects(range: Range, anchorPageEl: HTMLElement): ProjectPdfHighlightRect[] {
  const pageBox = anchorPageEl.getBoundingClientRect();
  if (pageBox.width <= 1 || pageBox.height <= 1) return [];

  const rawRects = Array.from(range.getClientRects());
  const normalized: ProjectPdfHighlightRect[] = [];

  for (const r of rawRects) {
    if (r.width < 1 || r.height < 1) continue;
    // Ignore rects belonging to other pages during cross-page selection.
    const centerY = r.top + r.height / 2;
    const centerX = r.left + r.width / 2;
    if (
      centerY < pageBox.top - 2 ||
      centerY > pageBox.bottom + 2 ||
      centerX < pageBox.left - 2 ||
      centerX > pageBox.right + 2
    ) {
      continue;
    }
    const left = Math.max(pageBox.left, r.left);
    const right = Math.min(pageBox.right, r.right);
    const top = Math.max(pageBox.top, r.top);
    const bottom = Math.min(pageBox.bottom, r.bottom);
    if (right <= left || bottom <= top) continue;

    const x = round4((left - pageBox.left) / pageBox.width);
    const y = round4((top - pageBox.top) / pageBox.height);
    const w = round4((right - left) / pageBox.width);
    const h = round4((bottom - top) / pageBox.height);
    if (w > 0 && h > 0) normalized.push({ x, y, w, h });
  }

  if (normalized.length <= 1) return normalized;

  normalized.sort((a, b) => (Math.abs(a.y - b.y) <= SAME_LINE_DY ? a.x - b.x : a.y - b.y));

  const merged: ProjectPdfHighlightRect[] = [];
  for (const cur of normalized) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      Math.abs(prev.y - cur.y) <= SAME_LINE_DY &&
      Math.abs(prev.h - cur.h) <= 0.008 &&
      cur.x <= prev.x + prev.w + 0.008
    ) {
      const nextRight = Math.max(prev.x + prev.w, cur.x + cur.w);
      const nextBottom = Math.max(prev.y + prev.h, cur.y + cur.h);
      prev.x = Math.min(prev.x, cur.x);
      prev.y = Math.min(prev.y, cur.y);
      prev.w = round4(nextRight - prev.x);
      prev.h = round4(nextBottom - prev.y);
    } else {
      merged.push({ ...cur });
    }
    if (merged.length >= MAX_EXTRACTED_RECTS) break;
  }

  return merged;
}

export function useProjectPdfAnnotations(params: {
  projectId: () => string;
  relPath: () => string;
  onMutated?: () => void;
}) {
  const { t } = usePreferences();
  const [annotations, setAnnotations] = createSignal<ProjectPdfAnnotation[]>([]);
  const [activeId, setActiveId] = createSignal<string>();

  createEffect(
    () => `${params.projectId()}:${params.relPath()}`,
    () => {
      const projectId = params.projectId();
      const relPath = params.relPath();
      if (!projectId || !relPath) return;
      let cancelled = false;
      setAnnotations([]);
      setActiveId(undefined);
      void invoke<ProjectPdfAnnotationsListResult>('projects.files.pdfAnnotations.list', { projectId, relPath })
        .then((res) => {
          if (!cancelled && Array.isArray(res?.annotations)) setAnnotations(res.annotations);
        })
        .catch(() => {
          // Graceful no-op on older remote hosts without projects-v8.
        });
      return () => {
        cancelled = true;
      };
    },
  );

  const byPage = createMemo(() => {
    const map = new Map<number, ProjectPdfAnnotation[]>();
    for (const ann of annotations()) {
      const list = map.get(ann.page) ?? [];
      list.push(ann);
      map.set(ann.page, list);
    }
    return map;
  });

  async function createHighlight(input: {
    page: number;
    color: ProjectPdfHighlightColor;
    rects: ProjectPdfHighlightRect[];
    quote: string;
    note?: string;
    syncToCompanionNotes?: boolean;
  }) {
    if (input.rects.length === 0) return;
    try {
      const res = await invoke<{ annotation: ProjectPdfAnnotation; annotations: ProjectPdfAnnotation[] }>(
        'projects.files.pdfAnnotations.upsert',
        {
          projectId: params.projectId(),
          relPath: params.relPath(),
          annotation: {
            page: input.page,
            color: input.color,
            rects: input.rects,
            quote: input.quote,
            ...(input.note ? { note: input.note } : {}),
          },
          ...(input.syncToCompanionNotes ? { syncToCompanionNotes: true } : {}),
        },
      );
      if (Array.isArray(res?.annotations)) setAnnotations(res.annotations);
      if (res?.annotation?.id) setActiveId(res.annotation.id);
      params.onMutated?.();
      toast.success(t('desktop.projects.pdfHighlightSaved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function updateHighlight(
    ann: ProjectPdfAnnotation,
    patch: { color?: ProjectPdfHighlightColor; note?: string; syncToCompanionNotes?: boolean },
  ) {
    try {
      const res = await invoke<{ annotations: ProjectPdfAnnotation[]; syncedCompanionRelPath?: string }>(
        'projects.files.pdfAnnotations.upsert',
        {
          projectId: params.projectId(),
          relPath: params.relPath(),
          annotation: {
            id: ann.id,
            page: ann.page,
            color: patch.color ?? ann.color,
            rects: ann.rects,
            quote: ann.quote,
            note: patch.note !== undefined ? patch.note : ann.note,
          },
          ...(patch.syncToCompanionNotes ? { syncToCompanionNotes: true } : {}),
        },
      );
      if (Array.isArray(res?.annotations)) setAnnotations(res.annotations);
      params.onMutated?.();
      if (res?.syncedCompanionRelPath) {
        toast.success(t('desktop.projects.pdfAnnotationSyncedToast'));
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function deleteHighlight(ann: ProjectPdfAnnotation) {
    try {
      const res = await invoke<{ annotations: ProjectPdfAnnotation[] }>('projects.files.pdfAnnotations.delete', {
        projectId: params.projectId(),
        relPath: params.relPath(),
        annotationId: ann.id,
      });
      if (Array.isArray(res?.annotations)) setAnnotations(res.annotations);
      if (activeId() === ann.id) setActiveId(undefined);
      params.onMutated?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  return {
    annotations,
    byPage,
    activeId,
    setActiveId,
    createHighlight,
    updateHighlight,
    deleteHighlight,
  };
}

/**
 * Percentage-positioned highlight overlay rendered beneath the PDF text layer (`mix-blend-mode: multiply`,
 * `pointer-events: none` so text selection works smoothly; clicks are hit-tested on `.project-pdf-page`).
 */
export function ProjectPdfHighlightLayer(props: { annotations: readonly ProjectPdfAnnotation[]; activeId?: string }) {
  return (
    <div class="project-pdf-highlight-layer" aria-hidden="true">
      <For each={props.annotations}>
        {(ann) => (
          <For each={ann.rects}>
            {(rect) => (
              <div
                class={['project-pdf-hl-rect', `is-color-${ann.color}`, { 'is-active': props.activeId === ann.id }]}
                style={{
                  left: `${rect.x * 100}%`,
                  top: `${rect.y * 100}%`,
                  width: `${rect.w * 100}%`,
                  height: `${rect.h * 100}%`,
                }}
              />
            )}
          </For>
        )}
      </For>
    </div>
  );
}

/**
 * Compact 5-color Editorial swatch row placed inside the PDF selection bar.
 */
export function ProjectPdfColorSwatches(props: {
  onPick: (color: ProjectPdfHighlightColor) => void;
  activeColor?: ProjectPdfHighlightColor;
}) {
  const { t } = usePreferences();
  return (
    <div class="project-pdf-hl-swatches" role="group" aria-label={t('desktop.projects.pdfHighlightAction')}>
      <For each={PROJECT_PDF_HIGHLIGHT_COLORS}>
        {(color) => (
          <button
            type="button"
            class={['project-pdf-hl-swatch', `is-color-${color}`, { 'is-active': props.activeColor === color }]}
            title={t('desktop.projects.pdfHighlightAction')}
            aria-label={color}
            onClick={() => props.onPick(color)}
          />
        )}
      </For>
    </div>
  );
}

/**
 * Flat L1-rail annotations drawer panel for Desktop PDF Reader:
 * jump to page, recolor, edit note, 1-click sync to `<pdf>.notes.md`, or delete.
 */
export function ProjectPdfAnnotationsPanel(props: {
  annotations: readonly ProjectPdfAnnotation[];
  activeId?: string;
  canWrite: boolean;
  onJump: (ann: ProjectPdfAnnotation) => void;
  onUpdate: (
    ann: ProjectPdfAnnotation,
    patch: { color?: ProjectPdfHighlightColor; note?: string; syncToCompanionNotes?: boolean },
  ) => Promise<void>;
  onDelete: (ann: ProjectPdfAnnotation) => Promise<void>;
}) {
  const { t } = usePreferences();
  const [editingId, setEditingId] = createSignal<string>();
  const [noteDraft, setNoteDraft] = createSignal('');
  const [busyId, setBusyId] = createSignal<string>();

  async function saveNote(ann: ProjectPdfAnnotation, syncToCompanionNotes = false) {
    setBusyId(ann.id);
    try {
      await props.onUpdate(ann, { note: noteDraft(), syncToCompanionNotes });
      setEditingId(undefined);
    } finally {
      setBusyId(undefined);
    }
  }

  return (
    <Show
      when={props.annotations.length > 0}
      fallback={<p class="sidebar-empty">{t('desktop.projects.pdfAnnotationsEmpty')}</p>}
    >
      <div class="project-pdf-ann-list">
        <For each={props.annotations}>
          {(ann) => {
            const isEditing = () => editingId() === ann.id;
            const isBusy = () => busyId() === ann.id;
            return (
              <div
                class={['project-pdf-ann-item', `is-color-${ann.color}`, { 'is-active': props.activeId === ann.id }]}
              >
                <div class="project-pdf-ann-head">
                  <button type="button" class="project-pdf-ann-page-btn" onClick={() => props.onJump(ann)}>
                    p.{ann.page}
                  </button>
                  <Show when={props.canWrite}>
                    <div class="project-pdf-ann-head-right">
                      <ProjectPdfColorSwatches
                        activeColor={ann.color}
                        onPick={(color) => {
                          if (color === ann.color) return;
                          void props.onUpdate(ann, { color });
                        }}
                      />
                      <button
                        type="button"
                        class="icon-button"
                        disabled={isBusy()}
                        title={t('common.action.delete')}
                        onClick={() => {
                          setBusyId(ann.id);
                          void props.onDelete(ann).finally(() => setBusyId(undefined));
                        }}
                      >
                        <Icon name="trash" size="xs" />
                      </button>
                    </div>
                  </Show>
                </div>

                <button type="button" class="project-pdf-ann-quote" onClick={() => props.onJump(ann)}>
                  {ann.quote}
                </button>

                <Show when={isEditing()}>
                  <div class="project-pdf-ann-editor">
                    <textarea
                      class="project-pdf-ann-textarea"
                      rows={3}
                      value={noteDraft()}
                      placeholder={t('desktop.projects.pdfAnnotationNotePlaceholder')}
                      onInput={(e) => setNoteDraft(e.currentTarget.value)}
                    />
                    <div class="project-pdf-ann-actions">
                      <button type="button" class="project-ghost-btn" onClick={() => setEditingId(undefined)}>
                        {t('common.action.cancel')}
                      </button>
                      <button
                        type="button"
                        class="project-neutral-cta"
                        disabled={isBusy()}
                        onClick={() => void saveNote(ann, false)}
                      >
                        {t('desktop.projects.saveFile')}
                      </button>
                    </div>
                  </div>
                </Show>

                <Show when={!isEditing() && ann.note}>
                  <div class="project-pdf-ann-note">{ann.note}</div>
                </Show>

                <Show when={props.canWrite && !isEditing()}>
                  <div class="project-pdf-ann-actions">
                    <button
                      type="button"
                      class="project-ghost-btn"
                      onClick={() => {
                        setEditingId(ann.id);
                        setNoteDraft(ann.note ?? '');
                      }}
                    >
                      <Icon name="edit" size="xs" />
                      <span>{t('desktop.projects.pdfAnnotationEditNote')}</span>
                    </button>
                    <button
                      type="button"
                      class="project-ghost-btn"
                      disabled={isBusy()}
                      title={t('desktop.projects.pdfAnnotationSyncNotes')}
                      onClick={() => {
                        setBusyId(ann.id);
                        void props.onUpdate(ann, { syncToCompanionNotes: true }).finally(() => setBusyId(undefined));
                      }}
                    >
                      <Icon name="arrowUpRight" size="xs" />
                      <span>{t('desktop.projects.pdfAnnotationSyncNotes')}</span>
                    </button>
                  </div>
                </Show>
              </div>
            );
          }}
        </For>
      </div>
    </Show>
  );
}
