import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js';
import type { ProjectMemoryFileEntry, ProjectMemoryProposalRecord } from '../../../../../shared/projects';
import { createHostQuery, invoke, refreshHostViews } from '../../../../app/host';
import { usePreferences } from '../../../../i18n/preferences';
import { Action, Modal } from '../../../../ui/components';
import { Icon } from '../../../../ui/icons';
import { SwitchField } from '../../../../ui/live';
import { toast } from '../../../../ui/toast';
import type { Bot } from '../../../bots/live-types';
import { ProjectMarkdownEditor } from '../../editor/ProjectMarkdownEditor';
import type { ProjectDetailResponse, ProjectRecord } from '../../live-types';
import type { ProjectSettingsAccess } from '../project-settings-access';
import type { DirtySectionState } from '../ProjectSettingsModal';

export function ProjectMemorySection(props: {
  project: ProjectRecord;
  detail?: ProjectDetailResponse;
  bots: readonly Bot[];
  access: ProjectSettingsAccess;
  onDirtyChange: (state: DirtySectionState | null) => void;
}) {
  const { t } = usePreferences();
  const [activeFile, setActiveFile] = createSignal('MEMORY.md');
  const [memoryDraft, setMemoryDraft] = createSignal('');
  const [memoryDirty, setMemoryDirty] = createSignal(false);
  const [savingMem, setSavingMem] = createSignal(false);
  const [savingRollover, setSavingRollover] = createSignal(false);
  const [creatingTopic, setCreatingTopic] = createSignal(false);
  const [newTopicName, setNewTopicName] = createSignal('');
  const [pendingSwitchFile, setPendingSwitchFile] = createSignal<string | null>(null);
  const [pendingDeleteTopic, setPendingDeleteTopic] = createSignal<string | null>(null);
  const [busyProposalId, setBusyProposalId] = createSignal<string | null>(null);
  const [conflictProposalIds, setConflictProposalIds] = createSignal<ReadonlySet<string>>(new Set());

  const filesQuery = createHostQuery<{ files: ProjectMemoryFileEntry[] }>(
    'projects.memory.list',
    () => ({ projectId: props.project.id }),
    false,
  );

  const memoryQuery = createHostQuery<{ content: string; sha256: string; bytes: number }>(
    'projects.memory.get',
    () => ({ projectId: props.project.id, fileName: activeFile() }),
    false,
  );

  const proposalsQuery = createHostQuery<{ proposals: ProjectMemoryProposalRecord[] }>(
    'projects.memory.proposals.list',
    () => (props.access.canEditMemory ? { projectId: props.project.id, status: 'pending', limit: 30 } : undefined),
    true,
  );

  const pendingProposals = createMemo(() => proposalsQuery.data()?.proposals ?? []);
  const memoryFiles = createMemo(() => {
    const list = filesQuery.data()?.files ?? [];
    if (list.some((f) => f.fileName === 'MEMORY.md')) return list;
    return [
      {
        fileName: 'MEMORY.md',
        relPath: '.tidehand/memory/MEMORY.md',
        isIndex: true,
        bytes: 0,
        sha256: '',
        updatedAt: 0,
        preview: '',
      },
      ...list,
    ];
  });

  const botNameMap = createMemo(() => {
    const map = new Map<string, string>();
    for (const bot of props.bots) map.set(bot.id, bot.name);
    return map;
  });

  createEffect(
    () => ({ file: activeFile(), content: memoryQuery.data()?.content }),
    ({ content }) => {
      if (typeof content === 'string' && !untrack(memoryDirty)) {
        setMemoryDraft(content);
      }
    },
  );

  const isMainMemory = () => activeFile() === 'MEMORY.md';
  const memoryBytes = () => new TextEncoder().encode(memoryDraft()).byteLength;
  const memoryPct = () => Math.min(100, Math.round((memoryBytes() / 6144) * 100));
  const overHardCap = () => isMainMemory() && memoryBytes() > 6144;
  const autoRolloverEnabled = () => props.detail?.manifest?.autoRolloverEnabled !== false;

  async function saveMemory() {
    if (!props.access.canEditMemory || savingMem() || overHardCap()) return;
    setSavingMem(true);
    try {
      await invoke('projects.memory.put', {
        projectId: props.project.id,
        fileName: activeFile(),
        content: memoryDraft(),
        expectedSha256: memoryQuery.data()?.sha256,
      });
      setMemoryDirty(false);
      memoryQuery.refresh();
      filesQuery.refresh();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMem(false);
    }
  }

  function switchFile(fileName: string) {
    if (fileName === activeFile()) return;
    if (memoryDirty()) {
      setPendingSwitchFile(fileName);
      return;
    }
    setActiveFile(fileName);
  }

  function confirmSwitchFile() {
    const next = pendingSwitchFile();
    setPendingSwitchFile(null);
    if (!next) return;
    setMemoryDirty(false);
    setActiveFile(next);
  }

  async function createTopicFile(e: Event) {
    e.preventDefault();
    const raw = newTopicName().trim().replace(/\.md$/i, '');
    const clean = raw.replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, '-').replace(/^-+|-+$/g, '');
    if (!clean) return;
    const fileName = `${clean}.md`;
    const lower = fileName.toLowerCase();
    const existing = memoryFiles().find((f) => f.fileName.toLowerCase() === lower);
    if (lower === 'memory.md' || existing) {
      toast.warning(t('desktop.projects.memoryTopicExistsToast', { file: existing?.fileName ?? 'MEMORY.md' }));
      setCreatingTopic(false);
      setNewTopicName('');
      if (existing) switchFile(existing.fileName);
      else switchFile('MEMORY.md');
      return;
    }
    try {
      await invoke('projects.memory.put', {
        projectId: props.project.id,
        fileName,
        content: `# ${raw}\n\n`,
        expectedSha256: '',
      });
      setCreatingTopic(false);
      setNewTopicName('');
      setMemoryDirty(false);
      setActiveFile(fileName);
      filesQuery.refresh();
      memoryQuery.refresh();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function confirmDeleteTopicFile() {
    const fileName = pendingDeleteTopic();
    setPendingDeleteTopic(null);
    if (!fileName || fileName === 'MEMORY.md' || !props.access.canEditMemory) return;
    try {
      await invoke('projects.memory.delete', { projectId: props.project.id, fileName });
      if (activeFile() === fileName) {
        setMemoryDirty(false);
        setActiveFile('MEMORY.md');
      }
      filesQuery.refresh();
      memoryQuery.refresh();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function applyProposal(prop: ProjectMemoryProposalRecord, forceOverwrite = false) {
    setBusyProposalId(prop.id);
    try {
      await invoke('projects.memory.proposals.apply', {
        projectId: props.project.id,
        proposalId: prop.id,
        ...(forceOverwrite ? { forceOverwrite: true } : {}),
      });
      setConflictProposalIds((prev) => {
        const next = new Set(prev);
        next.delete(prop.id);
        return next;
      });
      proposalsQuery.refresh();
      memoryQuery.refresh();
      filesQuery.refresh();
      refreshHostViews();
      toast.success(t('desktop.projects.memoryProposalAppliedToast', { file: prop.targetFileName }));
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'FILE_CONFLICT') {
        setConflictProposalIds((prev) => new Set([...prev, prop.id]));
        toast.warning(t('desktop.projects.memoryProposalConflictHint'));
      } else {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusyProposalId(null);
    }
  }

  async function rejectProposal(prop: ProjectMemoryProposalRecord) {
    setBusyProposalId(prop.id);
    try {
      const res = await invoke<{ undoToken?: string }>('projects.memory.proposals.reject', {
        projectId: props.project.id,
        proposalId: prop.id,
      });
      proposalsQuery.refresh();
      refreshHostViews();
      toast.info(t('desktop.projects.memoryProposalRejectedToast'), {
        ...(res?.undoToken
          ? {
              action: {
                label: t('desktop.flows.undo'),
                onClick: () => {
                  void invoke('inbox.undo', { undoToken: res.undoToken }).then(() => {
                    proposalsQuery.refresh();
                    refreshHostViews();
                  });
                },
              },
            }
          : {}),
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyProposalId(null);
    }
  }

  async function toggleAutoRollover(next: boolean) {
    if (!props.access.canEditMemory || savingRollover()) return;
    setSavingRollover(true);
    try {
      await invoke('projects.update', {
        projectId: props.project.id,
        expectedVersion: props.project.version,
        autoRolloverEnabled: next,
      });
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingRollover(false);
    }
  }

  createEffect(
    () => ({
      canEdit: props.access.canEditMemory,
      dirty: memoryDirty(),
      saving: savingMem(),
      over: overHardCap(),
    }),
    ({ canEdit, dirty, saving, over }) => {
      if (canEdit && dirty) {
        props.onDirtyChange({
          dirty: true,
          saving,
          disabled: over,
          saveLabel: t('desktop.projects.saveMemory'),
          onSave: saveMemory,
          onDiscard: () => {
            setMemoryDirty(false);
            setMemoryDraft(memoryQuery.data()?.content ?? '');
          },
        });
      } else {
        props.onDirtyChange(null);
      }
    },
  );

  return (
    <>
      <Show when={props.access.canEditMemory && pendingProposals().length > 0}>
        <section class="ps-group">
          <div class="ps-group-head">
            <h3 class="ps-group-title">
              {t('desktop.projects.memoryProposalsTitle', { count: pendingProposals().length })}
            </h3>
          </div>
          <div class="project-proposals-list">
            <For each={pendingProposals()}>
              {(prop) => {
                const hasConflict = () => conflictProposalIds().has(prop.id);
                const isBusy = () => busyProposalId() === prop.id;
                return (
                  <div class="project-proposal-card">
                    <div class="project-proposal-meta">
                      <span class="project-proposal-target">{prop.targetFileName}</span>
                      <span class="project-conv-meta">
                        {' · '}
                        {botNameMap().get(prop.proposerBotId) ?? prop.proposerBotId}
                        <Show when={prop.operation}>
                          {' · '}
                          {prop.operation}
                        </Show>
                        {prop.sectionHeading ? ` (${prop.sectionHeading})` : ''}
                      </span>
                    </div>
                    <p class="project-proposal-rationale">{prop.rationale}</p>
                    <pre class="project-proposal-diff">{prop.proposedContent}</pre>
                    <Show when={hasConflict()}>
                      <p class="project-proposal-conflict">{t('desktop.projects.memoryProposalConflictHint')}</p>
                    </Show>
                    <div class="project-proposal-actions">
                      <button
                        type="button"
                        class="project-ghost-btn"
                        disabled={isBusy()}
                        onClick={() => void rejectProposal(prop)}
                      >
                        {t('desktop.projects.memoryProposalReject')}
                      </button>
                      <button
                        type="button"
                        class="project-neutral-cta"
                        disabled={isBusy()}
                        onClick={() => void applyProposal(prop, hasConflict())}
                      >
                        {t(
                          hasConflict()
                            ? 'desktop.projects.memoryProposalOverwriteApply'
                            : 'desktop.projects.memoryProposalApply',
                        )}
                      </button>
                    </div>
                  </div>
                );
              }}
            </For>
          </div>
        </section>
      </Show>

      <section class="ps-group" style={{ gap: '10px' }}>
        <div class="ps-memory-files-bar">
          <div class="ps-memory-file-pills">
            <For each={memoryFiles()}>
              {(f) => (
                <span class={['ps-memory-pill', { 'is-active': activeFile() === f.fileName }]}>
                  <button type="button" class="ps-memory-pill-btn" onClick={() => switchFile(f.fileName)}>
                    {f.fileName}
                  </button>
                  <Show when={props.access.canEditMemory && f.fileName !== 'MEMORY.md'}>
                    <button
                      type="button"
                      class="ps-memory-pill-del"
                      aria-label={t('common.action.delete')}
                      onClick={() => setPendingDeleteTopic(f.fileName)}
                    >
                      <Icon name="close" size="xs" />
                    </button>
                  </Show>
                </span>
              )}
            </For>
            <Show when={props.access.canEditMemory && !creatingTopic()}>
              <button type="button" class="project-ghost-btn" onClick={() => setCreatingTopic(true)}>
                <Icon name="plus" size="xs" />
                <span>{t('desktop.projects.memoryNewTopicBtn')}</span>
              </button>
            </Show>
          </div>
        </div>

        <Show when={creatingTopic()}>
          <form class="ps-memory-new-topic" onSubmit={(e) => void createTopicFile(e)}>
            <input
              type="text"
              class="project-settings-input"
              placeholder={t('desktop.projects.memoryNewTopicPlaceholder')}
              value={newTopicName()}
              onInput={(e) => setNewTopicName(e.currentTarget.value)}
              style={{ flex: 1 }}
            />
            <button type="submit" class="project-neutral-cta" disabled={!newTopicName().trim()}>
              {t('common.action.create')}
            </button>
            <button type="button" class="project-ghost-btn" onClick={() => setCreatingTopic(false)}>
              {t('common.action.cancel')}
            </button>
          </form>
        </Show>

        <Show when={isMainMemory()}>
          <div class="ps-memory-meter-head">
            <span>{t('desktop.projects.settingsMemoryHint')}</span>
            <span>{memoryBytes()} / 6144 B</span>
          </div>
          <div class="project-memory-meter">
            <div
              class={[
                'project-memory-meter-fill',
                { 'is-warn': memoryBytes() > 4096 && memoryBytes() <= 5800, 'is-full': memoryBytes() > 5800 },
              ]}
              style={{ width: `${memoryPct()}%` }}
            />
          </div>
        </Show>

        <div class="project-memory-editor-box">
          <ProjectMarkdownEditor
            projectId={props.project.id}
            relPath={`.tidehand/memory/${activeFile()}`}
            value={memoryDraft()}
            mode="live_preview"
            isMarkdown={true}
            readOnly={!props.access.canEditMemory}
            compact={false}
            onChange={(next) => {
              setMemoryDirty(true);
              setMemoryDraft(next);
            }}
            onSave={() => {
              if (props.access.canEditMemory && memoryDirty()) void saveMemory();
            }}
          />
        </div>
      </section>

      <Show when={props.access.canEditMemory}>
        <section class="ps-group">
          <div class="ps-row">
            <SwitchField
              label={t('desktop.projects.settingsAutoRollover')}
              description={t('desktop.projects.settingsAutoRolloverHint')}
              checked={autoRolloverEnabled()}
              disabled={savingRollover()}
              onChange={(checked) => void toggleAutoRollover(checked)}
            />
          </div>
        </section>
      </Show>

      <Show when={pendingSwitchFile()}>
        <Modal title={t('desktop.projects.settingsUnsavedChanges')} onClose={() => setPendingSwitchFile(null)}>
          <p class="ps-confirm-desc">{t('desktop.projects.settingsUnsavedConfirm')}</p>
          <div class="project-modal-actions">
            <Action onClick={() => setPendingSwitchFile(null)}>{t('common.action.cancel')}</Action>
            <button type="button" class="project-neutral-cta" onClick={confirmSwitchFile}>
              {t('desktop.projects.settingsDiscardChanges')}
            </button>
          </div>
        </Modal>
      </Show>

      <Show when={pendingDeleteTopic()}>
        {(target) => (
          <Modal title={t('common.action.delete')} onClose={() => setPendingDeleteTopic(null)}>
            <p class="ps-confirm-desc">{t('desktop.projects.memoryDeleteTopicConfirm', { file: target() })}</p>
            <div class="project-modal-actions">
              <Action onClick={() => setPendingDeleteTopic(null)}>{t('common.action.cancel')}</Action>
              <button
                type="button"
                class="project-neutral-cta is-danger-cta"
                onClick={() => void confirmDeleteTopicFile()}
              >
                {t('common.action.delete')}
              </button>
            </div>
          </Modal>
        )}
      </Show>
    </>
  );
}
