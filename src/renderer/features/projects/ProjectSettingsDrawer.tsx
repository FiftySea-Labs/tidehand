import { createEffect, createSignal, For, Show, untrack } from 'solid-js';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import type { Bot } from '../bots/live-types';
import type { GroupChat } from '../groups/live-types';
import type { ProjectDetailResponse, ProjectRecord } from './live-types';

export function ProjectSettingsDrawer(props: {
  project: ProjectRecord;
  detail?: ProjectDetailResponse;
  bots: readonly Bot[];
  groupChats: readonly GroupChat[];
  canManage: boolean;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const [memoryDraft, setMemoryDraft] = createSignal('');
  const [memoryDirty, setMemoryDirty] = createSignal(false);
  const [savingMem, setSavingMem] = createSignal(false);
  const [nameDraft, setNameDraft] = createSignal(untrack(() => props.project.name));
  const [savingName, setSavingName] = createSignal(false);

  const memoryQuery = createHostQuery<{ content: string; sha256: string; bytes: number }>(
    'projects.memory.get',
    () => ({ projectId: props.project.id }),
    false,
  );

  createEffect(
    () => memoryQuery.data()?.content,
    (val) => {
      if (typeof val === 'string' && !memoryDirty()) setMemoryDraft(val);
    },
  );

  async function saveMemory() {
    setSavingMem(true);
    try {
      await invoke('projects.memory.put', {
        projectId: props.project.id,
        content: memoryDraft(),
        expectedSha256: memoryQuery.data()?.sha256,
      });
      setMemoryDirty(false);
      memoryQuery.refresh();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMem(false);
    }
  }

  async function saveProjectName() {
    const trimmed = nameDraft().trim();
    if (!trimmed || trimmed === props.project.name) return;
    setSavingName(true);
    try {
      await invoke('projects.update', {
        projectId: props.project.id,
        expectedVersion: props.project.version,
        name: trimmed,
      });
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingName(false);
    }
  }

  async function archiveProject() {
    try {
      await invoke('projects.archive', { projectId: props.project.id, archived: true });
      refreshHostViews();
      props.onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function exportSnapshot() {
    try {
      const res = await invoke<{ bundle: unknown }>('projects.config.exportBundle', {
        projectId: props.project.id,
      });
      await navigator.clipboard?.writeText(JSON.stringify(res.bundle, null, 2));
      toast.success(t('common.action.copied'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function toggleLink(kind: 'bot' | 'group', entityId: string, linked: boolean) {
    try {
      await invoke(linked ? 'projects.unlinkEntity' : 'projects.linkEntity', {
        projectId: props.project.id,
        entityKind: kind,
        entityId,
      });
      refreshHostViews();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  const immutableDirs = () => props.detail?.manifest?.immutableDirs ?? [];
  const memberBotSet = () => new Set([props.project.leadBotId, ...(props.project.memberBotIds ?? [])]);
  const memberGroupSet = () => new Set(props.project.groupChatIds ?? []);

  return (
    <Modal title={t('desktop.projects.settingsTitle')} onClose={props.onClose}>
      <div style={{ display: 'flex', 'flex-direction': 'column', gap: '16px' }}>
        <div class="project-l2-card">
          <div style={{ 'font-size': '12px', color: 'var(--muted)', 'margin-bottom': '4px' }}>
            {t('desktop.projects.settingsFolder')}
          </div>
          <div style={{ 'font-weight': 600, 'font-size': '13.5px' }}>
            {props.detail?.folderLabel ?? props.project.name}
          </div>
          <Show when={immutableDirs().length > 0}>
            <div style={{ 'margin-top': '8px', 'font-size': '12px', color: 'var(--muted)' }}>
              {t('desktop.projects.settingsImmutableDirs')}: {immutableDirs().join(', ')}
            </div>
          </Show>
          <Show when={props.canManage}>
            <div style={{ display: 'flex', gap: '8px', 'margin-top': '10px', 'align-items': 'center' }}>
              <input
                type="text"
                value={nameDraft()}
                onInput={(e) => setNameDraft(e.currentTarget.value)}
                style={{ flex: 1, height: '30px', padding: '0 10px', 'border-radius': '8px' }}
              />
              <button
                type="button"
                class="project-ghost-btn"
                disabled={savingName() || !nameDraft().trim() || nameDraft().trim() === props.project.name}
                onClick={() => void saveProjectName()}
              >
                {t('desktop.projects.renameProject')}
              </button>
              <button type="button" class="project-ghost-btn" onClick={() => void archiveProject()}>
                {t('desktop.projects.archiveProject')}
              </button>
            </div>
          </Show>
        </div>

        <div>
          <div style={{ 'font-weight': 600, 'font-size': '13.5px', 'margin-bottom': '8px' }}>
            {t('desktop.projects.settingsMembers')}
          </div>
          <div style={{ display: 'flex', 'flex-wrap': 'wrap', gap: '6px' }}>
            <For each={props.bots.filter((b) => !b.archived)}>
              {(bot) => {
                const isLead = () => bot.id === props.project.leadBotId;
                const linked = () => memberBotSet().has(bot.id);
                return (
                  <button
                    type="button"
                    class={['project-ghost-btn', { 'is-active': linked() }]}
                    disabled={!props.canManage || isLead()}
                    onClick={() => void toggleLink('bot', bot.id, linked())}
                  >
                    <Icon name={linked() ? 'check' : 'plus'} size="xs" />
                    <span>
                      {bot.name}
                      {isLead() ? ` · ${t('desktop.projects.leadRoleBadge')}` : ''}
                    </span>
                  </button>
                );
              }}
            </For>
            <For each={props.groupChats.filter((g) => !g.archived)}>
              {(gc) => {
                const linked = () => memberGroupSet().has(gc.id);
                return (
                  <button
                    type="button"
                    class={['project-ghost-btn', { 'is-active': linked() }]}
                    disabled={!props.canManage}
                    onClick={() => void toggleLink('group', gc.id, linked())}
                  >
                    <Icon name={linked() ? 'check' : 'plus'} size="xs" />
                    <span>{gc.name}</span>
                  </button>
                );
              }}
            </For>
          </div>
        </div>

        <div>
          <div
            style={{
              display: 'flex',
              'justify-content': 'space-between',
              'align-items': 'center',
              'margin-bottom': '4px',
            }}
          >
            <strong style={{ 'font-size': '13.5px' }}>{t('desktop.projects.settingsMemory')}</strong>
            <span class="project-conv-meta">{memoryQuery.data()?.bytes ?? 0} / 6144 B</span>
          </div>
          <p class="project-conv-meta" style={{ 'white-space': 'normal', 'margin-bottom': '8px' }}>
            {t('desktop.projects.settingsMemoryHint')}
          </p>
          <textarea
            class="project-editor-textarea"
            style={{ 'min-height': '160px' }}
            value={memoryDraft()}
            readonly={!props.canManage}
            onInput={(e) => {
              setMemoryDirty(true);
              setMemoryDraft(e.currentTarget.value);
            }}
          />
          <Show when={props.canManage}>
            <div style={{ display: 'flex', 'justify-content': 'space-between', 'margin-top': '10px' }}>
              <button type="button" class="project-ghost-btn" onClick={() => void exportSnapshot()}>
                <Icon name="copy" size="xs" />
                <span>{t('desktop.projects.settingsExportBundle')}</span>
              </button>
              <button
                type="button"
                class="project-neutral-cta"
                disabled={savingMem()}
                onClick={() => void saveMemory()}
              >
                {savingMem() ? t('desktop.projects.saving') : t('desktop.projects.saveFile')}
              </button>
            </div>
          </Show>
        </div>
      </div>
    </Modal>
  );
}
