import { createSignal, For, Show } from 'solid-js';
import { invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Field } from '../../ui/components';
import { toast } from '../../ui/toast';
import type { Bot } from '../bots/live-types';
import type { ProjectRecord } from './live-types';

export function ProjectCreateModal(props: {
  bots: readonly Bot[];
  onCancel: () => void;
  onCreated: (project: ProjectRecord) => void;
}) {
  const { t } = usePreferences();
  const activeBots = () => props.bots.filter((b) => !b.archived);
  const [rootPath, setRootPath] = createSignal('');
  const [name, setName] = createSignal('');
  const [leadBotId, setLeadBotId] = createSignal(activeBots()[0]?.id ?? '');
  const [starter, setStarter] = createSignal<'blank' | 'investing'>('blank');
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string>();

  async function pickFolder() {
    try {
      const picked = await invoke<string | undefined>('files.select', { kind: 'directory' });
      if (!picked) return;
      setRootPath(picked);
      if (!name().trim()) {
        const leaf = picked.replace(/\\/g, '/').split('/').filter(Boolean).pop();
        if (leaf) setName(leaf);
      }
      setError(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSubmit(e: Event) {
    e.preventDefault();
    const folder = rootPath().trim();
    const projectName = name().trim();
    const botId = leadBotId() || activeBots()[0]?.id;
    if (!folder || !projectName || !botId) {
      setError('Please choose a folder, name, and lead BOT.');
      return;
    }
    setSaving(true);
    setError(undefined);
    try {
      const immutableDirs = starter() === 'investing' ? ['04-Research'] : undefined;
      const res = await invoke<{ project: ProjectRecord }>('projects.create', {
        name: projectName,
        rootPath: folder,
        leadBotId: botId,
        templateId: starter() === 'investing' ? 'investing-v1' : undefined,
        immutableDirs,
      });
      refreshHostViews();
      toast.success(projectName);
      props.onCreated(res.project);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form class="form" onSubmit={(e) => void handleSubmit(e)}>
      <div class="field-row">
        <Field
          label={t('desktop.projects.createFolderLabel')}
          value={rootPath()}
          placeholder="/Users/you/Documents/Investing"
          onInput={setRootPath}
          required
        />
        <Action icon="folder" onClick={() => void pickFolder()}>
          {t('desktop.projects.createChooseFolder')}
        </Action>
      </div>

      <Field
        label={t('desktop.projects.createNameLabel')}
        value={name()}
        placeholder="Investment Research"
        onInput={setName}
        required
      />

      <label class="field">
        <span class="field-label">{t('desktop.projects.createLeadBotLabel')}</span>
        <select value={leadBotId()} onChange={(e) => setLeadBotId(e.currentTarget.value)}>
          <For each={activeBots()}>{(bot) => <option value={bot.id}>{bot.name}</option>}</For>
        </select>
      </label>

      <label class="field">
        <span class="field-label">{t('desktop.projects.createStarterLabel')}</span>
        <select
          value={starter()}
          onChange={(e) => setStarter(e.currentTarget.value === 'investing' ? 'investing' : 'blank')}
        >
          <option value="blank">{t('desktop.projects.createStarterBlank')}</option>
          <option value="investing">{t('desktop.projects.createStarterInvesting')}</option>
        </select>
      </label>

      <Show when={error()}>
        <p class="form-error">{error()}</p>
      </Show>

      <div class="form-actions">
        <Action onClick={props.onCancel}>{t('desktop.projects.cancelEdit')}</Action>
        <button type="submit" class="project-neutral-cta" disabled={saving()}>
          {saving() ? t('desktop.projects.saving') : t('desktop.projects.createSubmit')}
        </button>
      </div>
    </form>
  );
}
