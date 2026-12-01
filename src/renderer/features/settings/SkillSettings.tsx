import { createSignal, For, Show } from 'solid-js';
import { createHostQuery, invoke, refreshHostViews, requestId } from '../../app/host';
import { RemoteLockBox } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { LocalPathField } from '../../ui/LocalPathField';
import { Action, ChoiceGroup, Empty, Field, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CheckField, CommandButton, ErrorNotice, LiveForm, Loading } from '../../ui/live';
import { CapabilityTarget, createExecutorDirectory, parseRef } from './CapabilityTarget';
import type { DiscoveredSkill, Skill } from './capability-types';

type SkillRegistrySource = 'skills.sh' | 'clawhub' | 'curated';
type SkillSearchSourceFilter = 'all' | 'skills.sh' | 'clawhub';

interface RegistrySkillItem {
  id: string;
  name: string;
  description: string;
  sourceKind: SkillRegistrySource;
  source: string;
  skillId?: string;
  slug?: string;
  installCount?: number;
  category?: string;
  url?: string;
  verified?: boolean;
}

interface RemoteSkillPreviewData {
  name: string;
  description: string;
  content: string;
  resolvedUrl: string;
  slug: string;
  sourceKind: SkillRegistrySource;
  source: string;
}

export function SkillSettings() {
  const { t, i18nT } = usePreferences();
  const skills = createHostQuery<Skill[]>('skills.list');
  const executors = createExecutorDirectory();
  const [adding, setAdding] = createSignal(false);
  const [discovering, setDiscovering] = createSignal(false);
  const [installingGh, setInstallingGh] = createSignal(false);
  const [registryOpen, setRegistryOpen] = createSignal(false);
  const [binding, setBinding] = createSignal<Skill>();
  return (
    <>
      <header class="settings-section-head">
        <h2>{t('skills')}</h2>
        <RemoteLockBox inline class="live-actions">
          <Action icon="compass" onClick={() => setRegistryOpen(true)}>
            {i18nT('desktop.settingsCapabilities.onlineRegistry')}
          </Action>
          <Action icon="search" onClick={() => setDiscovering(true)}>
            {i18nT('desktop.settingsCapabilities.discoverLocal')}
          </Action>
          <Action icon="cloud" onClick={() => setInstallingGh(true)}>
            {i18nT('desktop.settingsCapabilities.installFromGithub')}
          </Action>
          <Action primary icon="plus" onClick={() => setAdding(true)}>
            {t('addSkill')}
          </Action>
        </RemoteLockBox>
      </header>
      <Loading active={skills.loading()} />
      <ErrorNotice error={skills.error()} onRetry={skills.refresh} />
      <Show
        when={skills.data()?.length}
        fallback={
          <Show when={!skills.loading()}>
            <Empty icon="sparkles" compact label={t('noSkills')} />
          </Show>
        }
      >
        <ul class="live-rows">
          <For each={skills.data()}>
            {(skill) => (
              <li class="live-row">
                <div class="live-step-head">
                  <strong>{skill.name}</strong>
                  <span class="muted">{t(skill.enabled ? 'enabled' : 'paused')}</span>
                </div>
                <p class="muted">{skill.path}</p>
                <p class="muted">{skill.status}</p>
                <div class="live-actions row-secondary">
                  <Action onClick={() => setBinding(skill)}>{i18nT('desktop.settingsCapabilities.bindToAnObject')}</Action>
                  <RemoteLockBox inline>
                    <CommandButton
                      action="skills.refresh"
                      label={i18nT('common.action.refresh')}
                      input={() => ({ id: skill.id, expectedVersion: skill.version })}
                    />
                  </RemoteLockBox>
                  <CommandButton
                    action="skills.setEnabled"
                    label={skill.enabled ? i18nT('desktop.bots.pause') : i18nT('common.action.enable')}
                    input={() => ({ id: skill.id, expectedVersion: skill.version, enabled: !skill.enabled })}
                  />
                  <RemoteLockBox inline>
                    <CommandButton
                      action="skills.remove"
                      label={i18nT('common.action.remove')}
                      confirm={i18nT('desktop.settingsCapabilities.removeThisSkillFromThe')}
                      input={() => ({ id: skill.id, expectedVersion: skill.version })}
                    />
                  </RemoteLockBox>
                </div>
                <Show when={skill.bindings.length}>
                  <ul class="live-rows">
                    <For each={skill.bindings}>
                      {(target) => (
                        <li class="live-row">
                          <div class="live-step-head">
                            <span>{executors.label(target)}</span>
                            <CommandButton
                              action="skills.unbind"
                              label={i18nT('desktop.settingsCapabilities.unbind')}
                              input={() => ({ skillId: skill.id, executor: target })}
                            />
                          </div>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={adding()}>
        <AddSkill
          onClose={() => {
            setAdding(false);
            skills.refresh();
          }}
        />
      </Show>
      <Show when={discovering()}>
        <DiscoverSkillsModal onImported={() => skills.refresh()} onClose={() => setDiscovering(false)} />
      </Show>
      <Show when={installingGh()}>
        <InstallGitHubSkillModal
          onClose={() => {
            setInstallingGh(false);
            skills.refresh();
          }}
        />
      </Show>
      <Show when={registryOpen()}>
        <SkillRegistryModal
          onInstalled={() => {
            skills.refresh();
            refreshHostViews();
          }}
          onClose={() => setRegistryOpen(false)}
        />
      </Show>
      <Show when={binding()} keyed>
        {(skill) => <BindSkill skill={skill} executors={executors} onClose={() => setBinding(undefined)} />}
      </Show>
    </>
  );
}

function formatInstalls(count?: number): string | undefined {
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return undefined;
  if (count >= 1000) return `${(count / 1000).toFixed(count >= 10_000 ? 0 : 1)}k`;
  return String(count);
}

function SkillRegistryModal(props: { onInstalled: () => void; onClose: () => void }) {
  const { i18nT } = usePreferences();
  const [search, setSearch] = createSignal('');
  const [sourceFilter, setSourceFilter] = createSignal<SkillSearchSourceFilter>('all');
  const [busyId, setBusyId] = createSignal('');
  const [previewBusyId, setPreviewBusyId] = createSignal('');
  const [previewItem, setPreviewItem] = createSignal<{ entry: RegistrySkillItem; data: RemoteSkillPreviewData }>();
  const [error, setError] = createSignal<unknown>();
  const [installedNotice, setInstalledNotice] = createSignal('');

  const results = createHostQuery<{ source: 'online' | 'fallback'; entries: RegistrySkillItem[] }>(
    'registry.searchSkills',
    () => ({ query: search().trim(), source: sourceFilter(), limit: 20 }),
    false,
  );

  async function openPreview(entry: RegistrySkillItem) {
    setError(undefined);
    setPreviewBusyId(entry.id);
    try {
      const data = await invoke<RemoteSkillPreviewData>('registry.previewSkill', {
        sourceKind: entry.sourceKind,
        source: entry.source,
        skillId: entry.skillId,
        slug: entry.slug,
      });
      setPreviewItem({ entry, data });
    } catch (err) {
      setError(err);
    } finally {
      setPreviewBusyId('');
    }
  }

  async function installEntry(entry: RegistrySkillItem) {
    setBusyId(entry.id);
    setError(undefined);
    setInstalledNotice('');
    try {
      await invoke('skills.installFromRegistry', {
        sourceKind: entry.sourceKind,
        source: entry.source,
        skillId: entry.skillId,
        slug: entry.slug,
      });
      setPreviewItem(undefined);
      setInstalledNotice(
        i18nT('desktop.settingsCapabilities.installedBindItToA', { name: entry.name }),
      );
      props.onInstalled();
    } catch (err) {
      setError(err);
    } finally {
      setBusyId('');
    }
  }

  return (
    <Modal title={i18nT('desktop.settingsCapabilities.skillOnlineRegistry')} class="modal-wide" onClose={props.onClose}>
      <div class="live-stack">
        <div class="registry-search-bar">
          <label class="search-field compact-search">
            <Icon name="search" />
            <input
              type="search"
              placeholder={i18nT('desktop.settingsCapabilities.searchSkillsByKeywordE')}
              value={search()}
              onInput={(e) => setSearch(e.currentTarget.value)}
            />
          </label>
          <ChoiceGroup
            label={i18nT('desktop.settingsCapabilities.registrySource')}
            value={sourceFilter()}
            items={[
              { value: 'all' as SkillSearchSourceFilter, label: i18nT('desktop.settingsRemote.all') },
              { value: 'skills.sh' as SkillSearchSourceFilter, label: 'Skills.sh' },
              { value: 'clawhub' as SkillSearchSourceFilter, label: 'ClawHub' },
            ]}
            onChange={setSourceFilter}
          />
        </div>
        <Show when={results.data()?.source === 'fallback'}>
          <span class="status-chip">{i18nT('desktop.settingsCapabilities.curatedOfflineCatalog')}</span>
        </Show>
        <Show when={installedNotice()}>
          {(msg) => (
            <p class="muted" role="status">
              {msg()}
            </p>
          )}
        </Show>
        <Loading active={results.loading()} />
        <ErrorNotice error={results.error() ?? error()} onRetry={results.refresh} />

        <Show when={previewItem()} keyed>
          {(current) => (
            <div class="guidance-note" data-testid="skill-preview-panel">
              <div class="live-step-head">
                <strong>
                  {i18nT('desktop.settingsCapabilities.skillMdPreview')} · {current.data.name}
                </strong>
                <div class="live-actions">
                  <Action onClick={() => setPreviewItem(undefined)}>{i18nT('desktop.settingsCapabilities.closePreview')}</Action>
                  <Action
                    primary
                    disabled={busyId() === current.entry.id}
                    onClick={() => void installEntry(current.entry)}
                  >
                    {busyId() === current.entry.id ? i18nT('desktop.settingsCapabilities.installing') : i18nT('desktop.settingsCapabilities.confirmInstall')}
                  </Action>
                </div>
              </div>
              <small class="muted">{current.data.resolvedUrl}</small>
              <pre class="md-code-pre" style={{ 'max-height': '220px', overflow: 'auto', 'white-space': 'pre-wrap' }}>
                {current.data.content}
              </pre>
            </div>
          )}
        </Show>

        <Show
          when={(results.data()?.entries ?? []).length > 0}
          fallback={
            <Show when={!results.loading()}>
              <Empty icon="sparkles" compact label={i18nT('desktop.settingsCapabilities.noMatchingSkillsFound')} />
            </Show>
          }
        >
          <ul class="live-rows">
            <For each={results.data()?.entries ?? []}>
              {(entry) => {
                const countLabel = formatInstalls(entry.installCount);
                return (
                  <li class="live-row registry-row">
                    <div class="registry-copy">
                      <div class="apps-catalog-title">
                        <strong>{entry.name}</strong>
                        <span class="status-chip">
                          {entry.sourceKind === 'skills.sh'
                            ? 'Skills.sh'
                            : entry.sourceKind === 'clawhub'
                              ? 'ClawHub'
                              : i18nT('desktop.settingsCapabilities.curated')}
                        </span>
                        <Show when={countLabel}>
                          <span class="status-chip">{countLabel}</span>
                        </Show>
                        <Show when={entry.verified}>
                          <span class="status-chip passed">{i18nT('desktop.settingsCapabilities.featured')}</span>
                        </Show>
                      </div>
                      <small class="muted">{entry.source}</small>
                      <p class="muted">{entry.description}</p>
                    </div>
                    <div class="live-actions local-server-action">
                      <Action disabled={previewBusyId() === entry.id} onClick={() => void openPreview(entry)}>
                        {previewBusyId() === entry.id ? i18nT('desktop.settingsCapabilities.loading') : i18nT('common.action.preview')}
                      </Action>
                      <Action primary disabled={busyId() === entry.id} onClick={() => void installEntry(entry)}>
                        {busyId() === entry.id ? i18nT('desktop.settingsCapabilities.installing') : i18nT('desktop.settingsCapabilities.install')}
                      </Action>
                    </div>
                  </li>
                );
              }}
            </For>
          </ul>
        </Show>
      </div>
    </Modal>
  );
}

function InstallGitHubSkillModal(props: { onClose: () => void }) {
  const { i18nT } = usePreferences();
  const [source, setSource] = createSignal('');
  const [name, setName] = createSignal('');
  return (
    <Modal title={i18nT('desktop.settingsCapabilities.installSkillFromGithub')} onClose={props.onClose}>
      <LiveForm
        label={i18nT('desktop.settingsCapabilities.install')}
        disabled={!source().trim()}
        onSubmit={() =>
          invoke('skills.installFromGitHub', {
            source: source().trim(),
            name: name().trim() || undefined,
          })
        }
        onSuccess={() => {
          refreshHostViews();
          props.onClose();
        }}
      >
        <Field
          label={i18nT('desktop.settingsCapabilities.githubRepositoryOrUrl')}
          required
          placeholder="owner/repo/skills/my-skill"
          value={source()}
          onInput={setSource}
        />
        <Field label={i18nT('desktop.settingsCapabilities.displayNameOptional')} value={name()} onInput={setName} />
      </LiveForm>
    </Modal>
  );
}

function DiscoverSkillsModal(props: { onImported: () => void; onClose: () => void }) {
  const { i18nT } = usePreferences();
  const discovered = createHostQuery<DiscoveredSkill[]>('skills.discover');
  const [importingPath, setImportingPath] = createSignal('');
  const [error, setError] = createSignal<unknown>();

  async function importSkill(item: DiscoveredSkill) {
    setError(undefined);
    setImportingPath(item.path);
    try {
      await invoke('skills.add', { path: item.path, name: item.name, requestId: requestId() });
      refreshHostViews();
      props.onImported();
      discovered.refresh();
    } catch (err) {
      setError(err);
    } finally {
      setImportingPath('');
    }
  }

  return (
    <Modal title={i18nT('desktop.settingsCapabilities.discoverLocalSkills')} onClose={props.onClose}>
      <div class="app-connect-body">
        <p class="muted">
          {i18nT('desktop.settingsCapabilities.readOnlyScanOfAgents')}
        </p>
        <Loading active={discovered.loading()} />
        <ErrorNotice error={discovered.error() ?? error()} onRetry={discovered.refresh} />
        <Show
          when={discovered.data()?.length}
          fallback={
            <Show when={!discovered.loading()}>
              <Empty icon="sparkles" compact label={i18nT('desktop.settingsCapabilities.noLocalSkillsFound')} />
            </Show>
          }
        >
          <ul class="live-rows">
            <For each={discovered.data()}>
              {(item) => (
                <li class="live-row">
                  <div class="live-step-head">
                    <div class="apps-catalog-title">
                      <strong>{item.name}</strong>
                      <span class="status-chip">{item.source}</span>
                    </div>
                    <Show
                      when={!item.alreadyAdded}
                      fallback={<span class="status-chip passed">{i18nT('desktop.settingsModels.imported')}</span>}
                    >
                      <Action disabled={importingPath() === item.path} onClick={() => void importSkill(item)}>
                        {importingPath() === item.path ? i18nT('desktop.settingsCapabilities.importing') : i18nT('common.action.import')}
                      </Action>
                    </Show>
                  </div>
                  <Show when={item.description}>
                    <p class="muted">{item.description}</p>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </div>
    </Modal>
  );
}

function AddSkill(props: { onClose: () => void }) {
  const { t, i18nT } = usePreferences();
  const [path, setPath] = createSignal('');
  const [name, setName] = createSignal('');
  return (
    <Modal title={t('addSkill')} onClose={props.onClose}>
      <LiveForm
        disabled={!path().trim()}
        onSubmit={() =>
          invoke('skills.add', {
            path: path().trim(),
            name: name().trim() || undefined,
            requestId: requestId(),
          })
        }
        onSuccess={props.onClose}
      >
        <LocalPathField
          label={t('path')}
          required
          placeholder={i18nT('desktop.settingsCapabilities.absoluteFolderOrSkillMd')}
          value={path()}
          onChange={setPath}
          choices={['directory', 'file']}
        />
        <Field label={t('name')} value={name()} onInput={setName} />
      </LiveForm>
    </Modal>
  );
}

function BindSkill(props: {
  skill: Skill;
  executors: ReturnType<typeof createExecutorDirectory>;
  onClose: () => void;
}) {
  const { i18nT } = usePreferences();
  const [target, setTarget] = createSignal('');
  const [required, setRequired] = createSignal(false);
  return (
    <Modal title={i18nT('desktop.settingsCapabilities.bindSkill')} onClose={props.onClose}>
      <LiveForm
        disabled={!parseRef(target())}
        onSubmit={() =>
          invoke('skills.bind', {
            skillId: props.skill.id,
            executor: parseRef(target()),
            required: required(),
          })
        }
        onSuccess={props.onClose}
      >
        <CapabilityTarget chosen={target()} onChange={setTarget} directory={props.executors} />
        <CheckField
          label={i18nT('desktop.settingsCapabilities.requireSkillForThisObject')}
          checked={required()}
          onChange={setRequired}
        />
      </LiveForm>
    </Modal>
  );
}
