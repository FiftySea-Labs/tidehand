import { createMemo, createSignal, For, Show, untrack } from 'solid-js';
import { invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Field } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';
import type { Bot } from '../bots/live-types';
import type { ProjectRecord } from './live-types';
import {
  PROJECT_ICON_CHOICES,
  PROJECT_TONES,
  projectToneCssVars,
  type ProjectIconName,
  type ProjectTone,
} from './project-identity';
import { ProjectIdentityBadge } from './ProjectIdentityBadge';

export function ProjectCreateModal(props: {
  bots: readonly Bot[];
  onCancel: () => void;
  onCreated: (project: ProjectRecord) => void;
}) {
  const { t } = usePreferences();
  const activeBots = createMemo(() => props.bots.filter((b) => !b.archived));
  const [rootPath, setRootPath] = createSignal('');
  const [name, setName] = createSignal('');
  const [leadBotId, setLeadBotId] = createSignal(untrack(() => activeBots()[0]?.id ?? ''));
  const [starter, setStarter] = createSignal<'blank' | 'investing'>('blank');
  const [tone, setTone] = createSignal<ProjectTone>('coral');
  const [icon, setIcon] = createSignal<ProjectIconName>('folder');
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string>();

  const botOptions = createMemo(() => activeBots().map((b) => ({ value: b.id, label: b.name })));

  function chooseStarter(next: 'blank' | 'investing') {
    setStarter(next);
    if (next === 'investing' && icon() === 'folder') {
      setIcon('chart');
      setTone('sage');
    } else if (next === 'blank' && icon() === 'chart') {
      setIcon('folder');
    }
  }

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
      setError(t('desktop.projects.createValidationError'));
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
        icon: icon(),
        color: tone(),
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
      <div class="project-create-folder-row">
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

      <div style={{ display: 'flex', 'align-items': 'flex-end', gap: '12px' }}>
        <ProjectIdentityBadge projectId="new" icon={icon()} color={tone()} size="lg" />
        <div style={{ flex: 1, 'min-width': 0 }}>
          <Field
            label={t('desktop.projects.createNameLabel')}
            value={name()}
            placeholder={t('desktop.projects.createNameLabel')}
            onInput={setName}
            required
          />
        </div>
      </div>

      <div class="field" style={projectToneCssVars(tone())}>
        <span class="field-label">{t('desktop.projects.identitySection')}</span>
        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
          <div class="project-tone-row">
            <For each={PROJECT_TONES}>
              {(item) => (
                <button
                  type="button"
                  aria-label={item}
                  class={['project-tone-swatch', { 'is-selected': tone() === item }]}
                  style={{ '--swatch-color': `var(--tone-${item}-swatch)` }}
                  onClick={() => setTone(item)}
                />
              )}
            </For>
          </div>
          <div class="project-icon-grid">
            <For each={PROJECT_ICON_CHOICES.slice(0, 6)}>
              {(iconName) => (
                <button
                  type="button"
                  aria-label={iconName}
                  class={['project-icon-choice', { 'is-selected': icon() === iconName }]}
                  onClick={() => setIcon(iconName)}
                >
                  <Icon name={iconName} size="sm" />
                </button>
              )}
            </For>
          </div>
        </div>
      </div>

      <div class="field">
        <span class="field-label">{t('desktop.projects.createLeadBotLabel')}</span>
        <SelectMenu
          value={leadBotId() || activeBots()[0]?.id || ''}
          options={botOptions()}
          onChange={setLeadBotId}
          ariaLabel={t('desktop.projects.createLeadBotLabel')}
        />
      </div>

      <div class="field">
        <span class="field-label">{t('desktop.projects.createStarterLabel')}</span>
        <div class="project-starter-grid" role="radiogroup" aria-label={t('desktop.projects.createStarterLabel')}>
          <button
            type="button"
            role="radio"
            aria-checked={starter() === 'blank' ? 'true' : 'false'}
            class={['project-starter-card', { 'is-selected': starter() === 'blank' }]}
            onClick={() => chooseStarter('blank')}
          >
            <span class="project-starter-head">
              <Icon name="folder" size="sm" />
              <span>{t('desktop.projects.createStarterBlank')}</span>
            </span>
            <span class="project-starter-desc">{t('desktop.projects.createStarterBlankDesc')}</span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={starter() === 'investing' ? 'true' : 'false'}
            class={['project-starter-card', { 'is-selected': starter() === 'investing' }]}
            onClick={() => chooseStarter('investing')}
          >
            <span class="project-starter-head">
              <Icon name="chart" size="sm" />
              <span>{t('desktop.projects.createStarterInvesting')}</span>
            </span>
            <span class="project-starter-desc">{t('desktop.projects.createStarterInvestingDesc')}</span>
          </button>
        </div>
      </div>

      <Show when={error()}>
        <p class="form-error">{error()}</p>
      </Show>

      <div class="project-modal-actions">
        <Action onClick={props.onCancel}>{t('desktop.projects.cancelEdit')}</Action>
        <button type="submit" class="project-neutral-cta" disabled={saving()}>
          {saving() ? t('desktop.projects.saving') : t('desktop.projects.createSubmit')}
        </button>
      </div>
    </form>
  );
}
