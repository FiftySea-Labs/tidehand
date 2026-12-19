import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from 'solid-js';
import { createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { Icon } from '../../ui/icons';
import { createKeyedEffect } from '../../ui/reactivity';
import { toast } from '../../ui/toast';
import type {
  ProjectActiveSelection,
  ProjectConversationSummary,
  ProjectFileReadResult,
  ProjectFolderViewMode,
  ProjectListDirResponse,
  ProjectRecord,
} from './live-types';

function stripMarkdownFrontmatter(content: string): string {
  if (!content.startsWith('---\n') && !content.startsWith('---\r\n')) return content;
  const endMatch = content.slice(3).match(/\r?\n---(?:\r?\n|$)/);
  if (!endMatch || endMatch.index === undefined) return content;
  return content.slice(3 + endMatch.index + endMatch[0].length);
}

function serializeCsv(headers: string[], rows: string[][]): string {
  const escapeCell = (cell: string) => (/[",\n\r]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell);
  return `${[headers.map(escapeCell).join(','), ...rows.map((r) => r.map(escapeCell).join(','))].join('\n')}\n`;
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function ProjectFileStage(props: {
  project: ProjectRecord;
  selection: ProjectActiveSelection;
  isFullWidth: boolean;
  canWrite: boolean;
  canManage?: boolean;
  onSelectEntry: (sel: ProjectActiveSelection | undefined) => void;
  onOpenConversation: (conv: ProjectConversationSummary) => void;
  onFileMutated: () => void;
}) {
  const { t } = usePreferences();
  const [folderMode, setFolderMode] = createSignal<ProjectFolderViewMode>('list');
  const [editing, setEditing] = createSignal(false);
  const [editDraft, setEditDraft] = createSignal('');
  const [saving, setSaving] = createSignal(false);
  const [csvHeaders, setCsvHeaders] = createSignal<string[]>([]);
  const [csvRows, setCsvRows] = createSignal<string[][]>([]);
  const [csvDirty, setCsvDirty] = createSignal(false);
  const [folderModePickedFor, setFolderModePickedFor] = createSignal<string>();
  const [pdfView, setPdfView] = createSignal<'source' | 'split' | 'notes'>('split');
  const [pdfPageAnchor, setPdfPageAnchor] = createSignal<number>(1);
  const [notesDraft, setNotesDraft] = createSignal('');
  const [notesEditing, setNotesEditing] = createSignal(false);
  const [relatedOpen, setRelatedOpen] = createSignal(false);

  createEffect(
    () => relatedOpen(),
    (isOpen) => {
      if (!isOpen) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') setRelatedOpen(false);
      };
      const onPointerDown = (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest('.project-anchored-popover') || target?.closest('.project-ghost-btn')) return;
        setRelatedOpen(false);
      };
      window.addEventListener('keydown', onKey);
      window.addEventListener('pointerdown', onPointerDown);
      return () => {
        window.removeEventListener('keydown', onKey);
        window.removeEventListener('pointerdown', onPointerDown);
      };
    },
  );

  const dirQuery = createHostQuery<ProjectListDirResponse>(
    'projects.files.listDir',
    () =>
      props.selection.kind === 'dir'
        ? {
            projectId: props.project.id,
            relDir: props.selection.relPath,
            includeFrontmatter: true,
          }
        : undefined,
    true,
  );

  const fileQuery = createHostQuery<ProjectFileReadResult>(
    'projects.files.read',
    () =>
      props.selection.kind === 'file'
        ? {
            projectId: props.project.id,
            relPath: props.selection.relPath,
          }
        : undefined,
    true,
  );

  const companionNotesRelPath = createMemo(() => {
    const f = fileQuery.data();
    if (f?.ext !== '.pdf') return undefined;
    return f.capability.companionNotesRelPath ?? `${f.relPath.replace(/\.pdf$/i, '')}.notes.md`;
  });

  const companionNotesQuery = createHostQuery<ProjectFileReadResult>(
    'projects.files.read',
    () => {
      const f = fileQuery.data();
      const rel = companionNotesRelPath();
      if (f?.ext !== '.pdf' || !f.capability.companionNotesRelPath || !rel) return undefined;
      return { projectId: props.project.id, relPath: rel };
    },
    false,
  );

  const relatedConvs = createHostQuery<{ conversations: ProjectConversationSummary[] }>(
    'projects.conversations.forFile',
    () =>
      props.selection.kind === 'file' ? { projectId: props.project.id, relPath: props.selection.relPath } : undefined,
    false,
  );

  // Reset editor state cleanly only when switching to a different file or folder.
  createKeyedEffect(
    () => `${props.selection.kind}:${props.selection.relPath}`,
    () => {
      setEditing(false);
      setCsvDirty(false);
      setNotesEditing(false);
      setRelatedOpen(false);
      setPdfPageAnchor(1);
    },
  );

  // Pick smart default folder view once per opened directory (never overriding user toggles on refresh).
  createEffect(
    () => dirQuery.data(),
    (data) => {
      if (!data || props.selection.kind !== 'dir') return;
      if (folderModePickedFor() === props.selection.relPath) return;
      setFolderModePickedFor(props.selection.relPath);
      const files = data.entries.filter((e) => e.kind === 'file');
      if (files.length === 0) {
        setFolderMode('list');
        return;
      }
      const mediaCount = files.filter((e) => ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(e.ext)).length;
      const fmCount = files.filter((e) => e.frontmatter && Object.keys(e.frontmatter).length > 0).length;
      if (mediaCount / files.length >= 0.6) setFolderMode('gallery');
      else if (fmCount >= 2) setFolderMode('table');
      else setFolderMode('list');
    },
  );

  // Sync CSV editable buffer when a CSV file loads (without clobbering dirty edits).
  createEffect(
    () => fileQuery.data()?.csvPreview,
    (preview) => {
      if (!preview || csvDirty()) return;
      setCsvHeaders([...preview.headers]);
      setCsvRows(preview.rows.map((r) => [...r]));
    },
  );

  function startEdit() {
    const f = fileQuery.data();
    if (!f) return;
    setEditDraft(f.content ?? '');
    setEditing(true);
  }

  async function saveTextEdit() {
    const f = fileQuery.data();
    if (!f) return;
    setSaving(true);
    try {
      await invoke('projects.files.write', {
        projectId: props.project.id,
        relPath: f.relPath,
        content: editDraft(),
        expectedSha256: f.sha256,
      });
      setEditing(false);
      fileQuery.refresh();
      props.onFileMutated();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      const code = (err as { code?: string })?.code;
      toast.error(code === 'FILE_CONFLICT' ? t('desktop.projects.fileConflict') : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function saveCsvEdit() {
    const f = fileQuery.data();
    if (!f || f.csvPreview?.truncated) return;
    setSaving(true);
    try {
      const content = serializeCsv(csvHeaders(), csvRows());
      await invoke('projects.files.write', {
        projectId: props.project.id,
        relPath: f.relPath,
        content,
        expectedSha256: f.sha256,
      });
      setCsvDirty(false);
      fileQuery.refresh();
      props.onFileMutated();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      const code = (err as { code?: string })?.code;
      toast.error(code === 'FILE_CONFLICT' ? t('desktop.projects.fileConflict') : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function saveCompanionNotes() {
    const rel = companionNotesRelPath();
    if (!rel) return;
    setSaving(true);
    try {
      await invoke('projects.files.write', {
        projectId: props.project.id,
        relPath: rel,
        content: notesDraft(),
        expectedSha256: companionNotesQuery.data()?.sha256 ?? '',
      });
      setNotesEditing(false);
      fileQuery.refresh();
      companionNotesQuery.refresh();
      props.onFileMutated();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  const frontmatterColumns = createMemo(() => {
    const entries = dirQuery.data()?.entries ?? [];
    const keys = new Set<string>();
    for (const entry of entries) {
      if (!entry.frontmatter) continue;
      for (const k of Object.keys(entry.frontmatter)) {
        if (k !== 'title') keys.add(k);
      }
    }
    return [...keys].slice(0, 5);
  });

  const relatedList = () => relatedConvs.data()?.conversations ?? [];

  return (
    <section class={['project-file-stage', { 'is-full': props.isFullWidth }]}>
      <div class="project-file-toolbar">
        <div class="project-file-crumb">
          <Icon name={props.selection.kind === 'dir' ? 'folder' : 'file'} size="sm" />
          <span class="project-file-path">{props.selection.relPath}</span>
          <Show when={props.selection.kind === 'file' && fileQuery.data()}>
            {(f) => (
              <span class="project-tier-meta">
                {'· '}
                {t(
                  f().capability.tier === 'editable'
                    ? 'desktop.projects.tierEditable'
                    : f().capability.tier === 'view_only'
                      ? 'desktop.projects.tierViewOnly'
                      : 'desktop.projects.tierExternalOnly',
                )}
                <Show when={f().capability.aiReadOnly}>
                  {' · '}
                  <Icon name="shield" size="xs" />
                  {t('desktop.projects.aiReadOnlyBadge')}
                </Show>
              </span>
            )}
          </Show>
        </div>

        <div class="project-file-actions">
          <Show when={props.selection.kind === 'dir'}>
            <div class="project-tabs">
              {(
                [
                  ['list', 'list', 'desktop.projects.viewList'],
                  ['table', 'fileSheet', 'desktop.projects.viewTable'],
                  ['gallery', 'grid', 'desktop.projects.viewGallery'],
                ] as const
              ).map(([mode, icon, labelKey]) => (
                <button
                  type="button"
                  class={['project-tab-btn', { 'is-active': folderMode() === mode }]}
                  onClick={() => setFolderMode(mode)}
                >
                  <Icon name={icon} size="xs" />
                  <span>{t(labelKey)}</span>
                </button>
              ))}
            </div>
          </Show>

          <Show when={props.selection.kind === 'file'}>
            <button type="button" class="project-ghost-btn" onClick={() => setRelatedOpen((v) => !v)}>
              <Icon name="history" size="xs" />
              <span>{t('desktop.projects.relatedConversations', { count: relatedList().length })}</span>
              <Icon name="down" size="xs" />
            </button>
            <Show when={relatedOpen()}>
              <div class="project-anchored-popover is-right">
                <Show
                  when={relatedList().length > 0}
                  fallback={<p class="sidebar-empty">{t('desktop.projects.noRelatedConversations')}</p>}
                >
                  <For each={relatedList()}>
                    {(conv) => (
                      <button
                        type="button"
                        class="project-popover-item"
                        onClick={() => {
                          setRelatedOpen(false);
                          props.onOpenConversation(conv);
                        }}
                      >
                        <Icon name="chat" size="sm" />
                        <span>
                          {conv.title} · {conv.entityName}
                        </span>
                      </button>
                    )}
                  </For>
                </Show>
              </div>
            </Show>

            <Show
              when={
                fileQuery.data()?.capability.editable &&
                !fileQuery.data()?.csvPreview &&
                props.canWrite &&
                (props.canManage !== false || !fileQuery.data()?.capability.aiReadOnly)
              }
            >
              <Show
                when={editing()}
                fallback={
                  <button type="button" class="project-ghost-btn" onClick={startEdit}>
                    <Icon name="edit" size="xs" />
                    <span>{t('desktop.projects.editFile')}</span>
                  </button>
                }
              >
                <button type="button" class="project-ghost-btn" onClick={() => setEditing(false)}>
                  {t('desktop.projects.cancelEdit')}
                </button>
                <button
                  type="button"
                  class="project-neutral-cta"
                  disabled={saving()}
                  onClick={() => void saveTextEdit()}
                >
                  {saving() ? t('desktop.projects.saving') : t('desktop.projects.saveFile')}
                </button>
              </Show>
            </Show>

            <Show
              when={
                fileQuery.data()?.csvPreview &&
                !fileQuery.data()?.csvPreview?.truncated &&
                fileQuery.data()?.capability.editable &&
                props.canWrite &&
                (props.canManage !== false || !fileQuery.data()?.capability.aiReadOnly)
              }
            >
              <button
                type="button"
                class="project-ghost-btn"
                onClick={() => {
                  setCsvDirty(true);
                  setCsvRows((rows) => [...rows, csvHeaders().map(() => '')]);
                }}
              >
                <Icon name="plus" size="xs" />
                <span>{t('desktop.projects.addRow')}</span>
              </button>
              <button type="button" class="project-neutral-cta" disabled={saving()} onClick={() => void saveCsvEdit()}>
                {saving() ? t('desktop.projects.saving') : t('desktop.projects.saveFile')}
              </button>
            </Show>
          </Show>

          <button
            type="button"
            class="icon-button"
            title={t('desktop.projects.backToChat')}
            onClick={() => props.onSelectEntry(undefined)}
          >
            <Icon name="close" size="sm" />
          </button>
        </div>
      </div>

      <div class="project-file-body">
        <Show
          when={props.selection.kind === 'file'}
          fallback={
            <div class="project-doc-measure">
              <Switch>
                <Match when={folderMode() === 'gallery'}>
                  <div class="project-folder-gallery">
                    <For each={dirQuery.data()?.entries ?? []}>
                      {(entry) => (
                        <button
                          type="button"
                          class="project-gallery-card"
                          onClick={() => props.onSelectEntry({ kind: entry.kind, relPath: entry.relPath })}
                        >
                          <div class="project-gallery-thumb">
                            <Icon
                              name={entry.kind === 'dir' ? 'folder' : entry.ext === '.pdf' ? 'filePdf' : 'image'}
                              size="lg"
                            />
                          </div>
                          <span class="project-tree-name">{entry.name}</span>
                          <span class="project-conv-meta">
                            {entry.kind === 'dir' ? `${entry.childCount ?? 0}` : formatBytes(entry.size)}
                          </span>
                        </button>
                      )}
                    </For>
                  </div>
                </Match>
                <Match when={folderMode() === 'table'}>
                  <div class="project-csv-wrap">
                    <table class="project-csv-table">
                      <thead>
                        <tr>
                          <th>{t('desktop.projects.colName')}</th>
                          <For each={frontmatterColumns()}>{(col) => <th>{col}</th>}</For>
                          <th>{t('desktop.projects.colSize')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={dirQuery.data()?.entries ?? []}>
                          {(entry) => (
                            <tr
                              style={{ cursor: 'pointer' }}
                              onClick={() => props.onSelectEntry({ kind: entry.kind, relPath: entry.relPath })}
                            >
                              <td>{entry.title ?? entry.name}</td>
                              <For each={frontmatterColumns()}>
                                {(col) => {
                                  const val = entry.frontmatter?.[col];
                                  return <td>{Array.isArray(val) ? val.join(', ') : String(val ?? '—')}</td>;
                                }}
                              </For>
                              <td>{entry.kind === 'dir' ? '—' : formatBytes(entry.size)}</td>
                            </tr>
                          )}
                        </For>
                      </tbody>
                    </table>
                  </div>
                </Match>
                <Match when={true}>
                  <Show
                    when={(dirQuery.data()?.entries?.length ?? 0) > 0}
                    fallback={<p class="sidebar-empty">{t('desktop.projects.emptyFolder')}</p>}
                  >
                    <For each={dirQuery.data()?.entries ?? []}>
                      {(entry) => (
                        <div
                          class="project-tree-row"
                          onClick={() => props.onSelectEntry({ kind: entry.kind, relPath: entry.relPath })}
                        >
                          <Icon
                            name={entry.kind === 'dir' ? 'folder' : entry.ext === '.pdf' ? 'filePdf' : 'file'}
                            size="sm"
                          />
                          <span class="project-tree-name">{entry.name}</span>
                          <Show when={entry.hasCompanionNotes}>
                            <span class="project-tree-tag">{t('desktop.projects.hasNotesBadge')}</span>
                          </Show>
                          <span class="project-conv-time">
                            {entry.kind === 'dir' ? `${entry.childCount ?? 0}` : formatBytes(entry.size)}
                          </span>
                        </div>
                      )}
                    </For>
                  </Show>
                </Match>
              </Switch>
            </div>
          }
        >
          <Show when={fileQuery.data()}>
            {(f) => (
              <div class="project-doc-measure">
                <Switch>
                  {/* L1 Editable CSV */}
                  <Match when={f().csvPreview}>
                    <Show when={f().csvPreview?.truncated}>
                      <div class="project-rollover-rail" style={{ 'margin-bottom': '10px' }}>
                        {t('desktop.projects.csvTruncatedNotice')}
                      </div>
                    </Show>
                    <div class="project-csv-wrap">
                      <table class="project-csv-table">
                        <thead>
                          <tr>
                            <For each={csvHeaders()}>{(h) => <th>{h}</th>}</For>
                          </tr>
                        </thead>
                        <tbody>
                          <For each={csvRows()}>
                            {(row, rIdx) => (
                              <tr>
                                <For each={row}>
                                  {(cell, cIdx) => (
                                    <td>
                                      <input
                                        class="project-csv-cell-input"
                                        size={12}
                                        value={cell}
                                        readonly={
                                          !props.canWrite ||
                                          !f().capability.editable ||
                                          Boolean(f().csvPreview?.truncated)
                                        }
                                        onInput={(e) => {
                                          const val = e.currentTarget.value;
                                          setCsvDirty(true);
                                          setCsvRows((prev) =>
                                            prev.map((r, i) =>
                                              i === rIdx() ? r.map((c, j) => (j === cIdx() ? val : c)) : r,
                                            ),
                                          );
                                        }}
                                      />
                                    </td>
                                  )}
                                </For>
                              </tr>
                            )}
                          </For>
                        </tbody>
                      </table>
                    </div>
                  </Match>

                  {/* L1 Editable Markdown / Code / Text */}
                  <Match when={f().capability.tier === 'editable'}>
                    <Show when={editing()}>
                      <textarea
                        class="project-editor-textarea"
                        value={editDraft()}
                        onInput={(e) => setEditDraft(e.currentTarget.value)}
                      />
                    </Show>
                    <Show when={!editing()}>
                      <Show when={f().frontmatter}>
                        {(fm) => (
                          <div class="project-frontmatter-rail">
                            <For each={Object.entries(fm())}>
                              {([k, v]) => (
                                <span class="project-frontmatter-item">
                                  <strong>{k}:</strong>
                                  {Array.isArray(v) ? v.join(', ') : String(v)}
                                </span>
                              )}
                            </For>
                          </div>
                        )}
                      </Show>
                      <Show
                        when={f().ext === '.md' || f().ext === '.markdown'}
                        fallback={<pre class="project-l2-card">{f().content ?? ''}</pre>}
                      >
                        <MarkdownContent
                          text={stripMarkdownFrontmatter(f().content ?? '')}
                          scopeKey={`${props.project.id}:${f().relPath}`}
                          onNotice={(msg) => toast.info(msg)}
                        />
                      </Show>
                    </Show>
                  </Match>

                  {/* L2 View-only PDF + Companion Notes */}
                  <Match when={f().ext === '.pdf'}>
                    <div
                      style={{
                        'margin-bottom': '14px',
                        display: 'flex',
                        'justify-content': 'space-between',
                        'align-items': 'center',
                        gap: '8px',
                      }}
                    >
                      <div class="project-tabs">
                        {(
                          [
                            ['source', 'desktop.projects.pdfSource'],
                            ['split', 'desktop.projects.pdfSplit'],
                            ['notes', 'desktop.projects.pdfNotes'],
                          ] as const
                        ).map(([mode, labelKey]) => (
                          <button
                            type="button"
                            class={['project-tab-btn', { 'is-active': pdfView() === mode }]}
                            onClick={() => setPdfView(mode)}
                          >
                            {t(labelKey)}
                          </button>
                        ))}
                      </div>
                      <span class="project-tier-meta">
                        p.{pdfPageAnchor()} · {formatBytes(f().size)}
                      </span>
                    </div>

                    <div class={pdfView() === 'split' ? 'project-pdf-split' : ''}>
                      <Show when={pdfView() !== 'notes'}>
                        <div class="project-l2-card">
                          <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'margin-bottom': '8px' }}>
                            <Icon name="filePdf" size="md" />
                            <strong>{f().name}</strong>
                          </div>
                          <p class="project-conv-meta" style={{ 'white-space': 'normal', 'margin-bottom': '12px' }}>
                            {t('desktop.projects.pdfExternalHint')}
                          </p>
                          <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap' }}>
                            <For each={[1, 5, 10, 14]}>
                              {(pg) => (
                                <button
                                  type="button"
                                  class={['project-ghost-btn', { 'is-active': pdfPageAnchor() === pg }]}
                                  onClick={() => setPdfPageAnchor(pg)}
                                >
                                  p.{pg}
                                </button>
                              )}
                            </For>
                          </div>
                        </div>
                      </Show>

                      <Show when={pdfView() !== 'source'}>
                        <div class="project-l2-card">
                          <div
                            style={{
                              display: 'flex',
                              'justify-content': 'space-between',
                              'align-items': 'center',
                              'margin-bottom': '10px',
                            }}
                          >
                            <strong>{companionNotesRelPath()?.split('/').pop()}</strong>
                            <Show when={props.canWrite}>
                              <Show
                                when={notesEditing()}
                                fallback={
                                  <button
                                    type="button"
                                    class="project-ghost-btn"
                                    onClick={() => {
                                      setNotesDraft(
                                        companionNotesQuery.data()?.content ??
                                          `# ${f().name} Notes\n\n- [p.${pdfPageAnchor()}] Key takeaway\n`,
                                      );
                                      setNotesEditing(true);
                                    }}
                                  >
                                    <Icon name="edit" size="xs" />
                                    <span>
                                      {t(
                                        companionNotesQuery.data()
                                          ? 'desktop.projects.editFile'
                                          : 'desktop.projects.createCompanionNotes',
                                      )}
                                    </span>
                                  </button>
                                }
                              >
                                <div style={{ display: 'flex', gap: '6px' }}>
                                  <button
                                    type="button"
                                    class="project-ghost-btn"
                                    onClick={() => setNotesEditing(false)}
                                  >
                                    {t('desktop.projects.cancelEdit')}
                                  </button>
                                  <button
                                    type="button"
                                    class="project-neutral-cta"
                                    disabled={saving()}
                                    onClick={() => void saveCompanionNotes()}
                                  >
                                    {t('desktop.projects.saveFile')}
                                  </button>
                                </div>
                              </Show>
                            </Show>
                          </div>
                          <Show
                            when={notesEditing()}
                            fallback={
                              <Show
                                when={companionNotesQuery.data()?.content}
                                fallback={
                                  <p class="project-conv-meta" style={{ 'white-space': 'normal' }}>
                                    {t('desktop.projects.createCompanionNotes')}
                                  </p>
                                }
                              >
                                {(content) => (
                                  <MarkdownContent
                                    text={content()}
                                    scopeKey={`${props.project.id}:${companionNotesRelPath()}`}
                                  />
                                )}
                              </Show>
                            }
                          >
                            <textarea
                              class="project-editor-textarea"
                              style={{ 'min-height': '280px' }}
                              value={notesDraft()}
                              onInput={(e) => setNotesDraft(e.currentTarget.value)}
                            />
                          </Show>
                        </div>
                      </Show>
                    </div>
                  </Match>

                  {/* L2 View-only Image */}
                  <Match when={f().dataUrl}>
                    <div class="project-l2-card" style={{ 'text-align': 'center' }}>
                      <img
                        src={f().dataUrl}
                        alt={f().name}
                        style={{ 'max-width': '100%', 'max-height': '540px', 'border-radius': '10px' }}
                      />
                    </div>
                  </Match>

                  {/* L4 External-only */}
                  <Match when={true}>
                    <div class="project-l2-card">
                      <div style={{ display: 'flex', 'align-items': 'center', gap: '10px', 'margin-bottom': '8px' }}>
                        <Icon name="fileArchive" size="lg" />
                        <div>
                          <strong>{f().name}</strong>
                          <div class="project-conv-meta">
                            {f().ext || 'binary'} · {formatBytes(f().size)}
                          </div>
                        </div>
                      </div>
                      <p class="project-conv-meta" style={{ 'white-space': 'normal' }}>
                        {t('desktop.projects.externalFileHint')}
                      </p>
                    </div>
                  </Match>
                </Switch>
              </div>
            )}
          </Show>
        </Show>
      </div>
    </section>
  );
}
