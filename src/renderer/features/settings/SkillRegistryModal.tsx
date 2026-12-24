import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { formatBytes } from '../../shared/execution/AttachmentPreviewModal';
import { Action, ChoiceGroup, Empty, Field, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CheckField, ErrorNotice, Loading } from '../../ui/live';
import './SkillRegistryModal.css';

export type SkillRegistrySource = 'skills.sh' | 'clawhub' | 'curated';
type SkillSearchSourceFilter = 'all' | 'skills.sh' | 'clawhub';

export interface RegistrySkillItem {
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
  sourceKind: SkillRegistrySource | 'github';
  source: string;
  packageKind?: 'archive' | 'manifest_only';
  fileNames?: string[];
  scriptFiles?: string[];
  dependencyHints?: string[];
  totalBytes?: number;
  bundleDigest?: string;
  sourceVersion?: string;
  alreadyExists?: boolean;
  existingSkillName?: string;
}

interface RemoteInstallResult {
  name: string;
  fileCount?: number;
  scriptCount?: number;
  packageKind?: 'archive' | 'manifest_only';
  dependencyHints?: string[];
  sourceVersion?: string;
}

interface InstallProgressSnapshot {
  key: string;
  phase: 'fetching_info' | 'downloading' | 'extracting' | 'installing' | 'done' | 'failed';
  receivedBytes?: number;
  totalBytes?: number;
  fileCount?: number;
}

interface PendingRemoteConfirm {
  entry: RegistrySkillItem;
  name: string;
  bundleDigest?: string;
  fileCount: number;
  totalBytes: number;
  scriptFiles: string[];
  scriptCount: number;
  dependencyHints: string[];
  alreadyExists: boolean;
  existingSkillName?: string;
  sourceVersion?: string;
}

interface GroupedRegistryRow {
  groupKey: string;
  variants: RegistrySkillItem[];
}

function formatInstalls(count?: number): string | undefined {
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return undefined;
  if (count >= 1000) return `${(count / 1000).toFixed(count >= 10_000 ? 0 : 1)}k`;
  return String(count);
}

function sourceLabel(sourceKind: SkillRegistrySource, curatedLabel: string): string {
  if (sourceKind === 'skills.sh') return 'Skills.sh';
  if (sourceKind === 'clawhub') return 'ClawHub';
  return curatedLabel;
}

function canonicalRegistryGroupKey(entry: RegistrySkillItem): string {
  const sourceNorm = entry.source
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/github\.com\//u, '');
  const tail = (entry.skillId || entry.slug || sourceNorm.split('/').pop() || entry.name)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-');
  const owner = sourceNorm.includes('/') ? sourceNorm.split('/')[0]!.replace(/[^a-z0-9_-]+/gu, '-') : '';
  return owner ? `${owner}/${tail}` : tail;
}

function groupRegistryEntries(
  entries: readonly RegistrySkillItem[],
  mergeAcrossSources: boolean,
): GroupedRegistryRow[] {
  if (!mergeAcrossSources) {
    return entries.map((entry) => ({ groupKey: entry.id, variants: [entry] }));
  }
  const byKey = new Map<string, RegistrySkillItem[]>();
  const order: string[] = [];
  for (const entry of entries) {
    const key = canonicalRegistryGroupKey(entry);
    const list = byKey.get(key);
    if (!list) {
      byKey.set(key, [entry]);
      order.push(key);
    } else if (!list.some((existing) => existing.sourceKind === entry.sourceKind)) {
      list.push(entry);
    } else {
      // Distinct skill with same normalized key on the same source: keep as its own row.
      const uniqueKey = `${key}#${entry.id}`;
      byKey.set(uniqueKey, [entry]);
      order.push(uniqueKey);
    }
  }
  return order.map((groupKey) => ({ groupKey, variants: byKey.get(groupKey)! }));
}

function useInstallProgressPoller() {
  const { t } = usePreferences();
  const [progress, setProgress] = createSignal<InstallProgressSnapshot | null>(null);
  let timer: ReturnType<typeof setInterval> | undefined;

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    setProgress(null);
  }

  function start(key: string) {
    stop();
    setProgress({ key, phase: 'fetching_info' });
    timer = setInterval(() => {
      void invoke<InstallProgressSnapshot | null>('registry.installProgress', { key })
        .then((snap) => {
          if (snap) setProgress(snap);
        })
        .catch(() => {
          // Best-effort progress polling must never surface spurious errors.
        });
    }, 260);
  }

  onCleanup(stop);

  const label = createMemo(() => {
    const snap = progress();
    if (!snap) return '';
    if (snap.phase === 'downloading') {
      if (snap.receivedBytes && snap.totalBytes) {
        return t('desktop.settingsCapabilities.registryDownloadingProgress', {
          received: formatBytes(snap.receivedBytes),
          total: formatBytes(snap.totalBytes),
        });
      }
      if (snap.receivedBytes) {
        return t('desktop.settingsCapabilities.registryDownloadingBytes', {
          received: formatBytes(snap.receivedBytes),
        });
      }
      return t('desktop.settingsCapabilities.registryFetchingPackage');
    }
    if (snap.phase === 'extracting') return t('desktop.settingsCapabilities.registryExtractingPackage');
    if (snap.phase === 'installing') return t('desktop.settingsCapabilities.registryInstallingPackage');
    return t('desktop.settingsCapabilities.registryFetchingPackage');
  });

  return { start, stop, label };
}

function extractHostErrorDetails(err: unknown): { code?: string; details?: Record<string, unknown> } {
  if (!err || typeof err !== 'object') return {};
  const rec = err as { code?: unknown; details?: unknown };
  return {
    code: typeof rec.code === 'string' ? rec.code : undefined,
    details:
      rec.details && typeof rec.details === 'object' && !Array.isArray(rec.details)
        ? (rec.details as Record<string, unknown>)
        : undefined,
  };
}

export function SkillRegistryModal(props: { onInstalled: () => void; onClose: () => void }) {
  const { t } = usePreferences();
  const [search, setSearch] = createSignal('');
  const [sourceFilter, setSourceFilter] = createSignal<SkillSearchSourceFilter>('all');
  const [selectedVariantByGroup, setSelectedVariantByGroup] = createSignal<Record<string, string>>({});
  const [busyId, setBusyId] = createSignal('');
  const [previewBusyId, setPreviewBusyId] = createSignal('');
  const [previewItem, setPreviewItem] = createSignal<{ entry: RegistrySkillItem; data: RemoteSkillPreviewData }>();
  const [previewConfirmScripts, setPreviewConfirmScripts] = createSignal(false);
  const [previewConfirmOverwrite, setPreviewConfirmOverwrite] = createSignal(false);
  const [showAllPreviewFiles, setShowAllPreviewFiles] = createSignal(false);
  const [showAllConfirmScripts, setShowAllConfirmScripts] = createSignal(false);
  const [pendingConfirm, setPendingConfirm] = createSignal<PendingRemoteConfirm>();
  const [confirmScriptsChecked, setConfirmScriptsChecked] = createSignal(false);
  const [confirmOverwriteChecked, setConfirmOverwriteChecked] = createSignal(false);
  const [actionFailure, setActionFailure] = createSignal<{ error: unknown; retry?: () => void }>();
  const [installedSummary, setInstalledSummary] = createSignal<{
    message: string;
    dependencyHints: string[];
    manifestOnly?: boolean;
  }>();
  const progress = useInstallProgressPoller();

  const results = createHostQuery<{ source: 'online' | 'fallback'; entries: RegistrySkillItem[] }>(
    'registry.searchSkills',
    () => ({ query: search().trim(), source: sourceFilter(), limit: 20 }),
    false,
  );

  const groupedRows = createMemo(() => groupRegistryEntries(results.data()?.entries ?? [], sourceFilter() === 'all'));

  function activeVariantFor(group: GroupedRegistryRow): RegistrySkillItem {
    const selectedId = selectedVariantByGroup()[group.groupKey];
    return group.variants.find((item) => item.id === selectedId) ?? group.variants[0]!;
  }

  function formatInstalledNotice(entryName: string, res: RemoteInstallResult) {
    const files = typeof res.fileCount === 'number' && res.fileCount > 0 ? res.fileCount : 1;
    const scripts = typeof res.scriptCount === 'number' && res.scriptCount > 0 ? res.scriptCount : 0;
    const displayName = res.name || entryName;
    const message =
      scripts > 0
        ? t('desktop.settingsCapabilities.registryInstalledFullSummary', {
            name: displayName,
            files: String(files),
            scripts: String(scripts),
          })
        : t('desktop.settingsCapabilities.registryInstalledTextSummary', {
            name: displayName,
            files: String(files),
          });
    setInstalledSummary({
      message,
      dependencyHints: Array.isArray(res.dependencyHints) ? res.dependencyHints : [],
      manifestOnly: res.packageKind === 'manifest_only',
    });
  }

  async function openPreview(entry: RegistrySkillItem) {
    setActionFailure(undefined);
    setPendingConfirm(undefined);
    setPreviewBusyId(entry.id);
    setPreviewConfirmScripts(false);
    setPreviewConfirmOverwrite(false);
    setShowAllPreviewFiles(false);
    const key = `preview:${entry.id}:${Date.now()}`;
    progress.start(key);
    try {
      const data = await invoke<RemoteSkillPreviewData>('registry.previewSkill', {
        sourceKind: entry.sourceKind,
        source: entry.source,
        skillId: entry.skillId,
        slug: entry.slug,
        progressKey: key,
      });
      setPreviewItem({ entry, data });
    } catch (err) {
      setActionFailure({ error: err, retry: () => void openPreview(entry) });
    } finally {
      progress.stop();
      setPreviewBusyId('');
    }
  }

  async function installEntry(
    entry: RegistrySkillItem,
    options?: {
      confirmScripts?: boolean;
      overwrite?: boolean;
      expectedBundleDigest?: string;
    },
  ) {
    setBusyId(entry.id);
    setActionFailure(undefined);
    setInstalledSummary(undefined);
    // Clear any stale confirmation panel from a different entry before starting a new install.
    if (pendingConfirm()?.entry.id !== entry.id) {
      setPendingConfirm(undefined);
    }
    const key = `install:${entry.id}:${Date.now()}`;
    progress.start(key);
    try {
      const res = await invoke<RemoteInstallResult>('skills.installFromRegistry', {
        sourceKind: entry.sourceKind,
        source: entry.source,
        skillId: entry.skillId,
        slug: entry.slug,
        checkOverwrite: true,
        ...(options?.confirmScripts ? { confirmScripts: true } : {}),
        ...(options?.overwrite ? { overwrite: true } : {}),
        ...(options?.expectedBundleDigest ? { expectedBundleDigest: options.expectedBundleDigest } : {}),
        progressKey: key,
      });
      setPreviewItem(undefined);
      setPendingConfirm(undefined);
      formatInstalledNotice(entry.name, res);
      props.onInstalled();
    } catch (err) {
      const { code, details } = extractHostErrorDetails(err);
      if (code === 'SKILL_SCRIPTS_CONFIRM_REQUIRED' || code === 'SKILL_OVERWRITE_REQUIRED') {
        const scriptFiles = Array.isArray(details?.scriptFiles)
          ? details.scriptFiles.filter((f): f is string => typeof f === 'string')
          : [];
        const dependencyHints = Array.isArray(details?.dependencyHints)
          ? details.dependencyHints.filter((d): d is string => typeof d === 'string')
          : [];
        setPendingConfirm({
          entry,
          name: typeof details?.name === 'string' && details.name ? details.name : entry.name,
          bundleDigest: typeof details?.bundleDigest === 'string' ? details.bundleDigest : undefined,
          fileCount: typeof details?.fileCount === 'number' ? details.fileCount : scriptFiles.length + 1,
          totalBytes: typeof details?.totalBytes === 'number' ? details.totalBytes : 0,
          scriptFiles,
          scriptCount: typeof details?.scriptCount === 'number' ? details.scriptCount : scriptFiles.length,
          dependencyHints,
          alreadyExists: code === 'SKILL_OVERWRITE_REQUIRED' || details?.alreadyExists === true,
          existingSkillName: typeof details?.existingSkillName === 'string' ? details.existingSkillName : undefined,
          sourceVersion: typeof details?.sourceVersion === 'string' ? details.sourceVersion : undefined,
        });
        setConfirmScriptsChecked(scriptFiles.length === 0);
        setConfirmOverwriteChecked(false);
        setShowAllConfirmScripts(false);
        setPreviewItem(undefined);
      } else {
        setActionFailure({ error: err, retry: () => void installEntry(entry, options) });
      }
    } finally {
      progress.stop();
      setBusyId('');
    }
  }

  const canConfirmPending = () => {
    const cur = pendingConfirm();
    if (!cur || busyId() === cur.entry.id) return false;
    if (cur.scriptFiles.length > 0 && !confirmScriptsChecked()) return false;
    if (cur.alreadyExists && !confirmOverwriteChecked()) return false;
    return true;
  };

  const canConfirmPreview = () => {
    const cur = previewItem();
    if (!cur || busyId() === cur.entry.id) return false;
    const scripts = cur.data.scriptFiles ?? [];
    if (scripts.length > 0 && !previewConfirmScripts()) return false;
    if (cur.data.alreadyExists && !previewConfirmOverwrite()) return false;
    return true;
  };

  return (
    <Modal title={t('desktop.settingsCapabilities.skillOnlineRegistry')} class="modal-wide" onClose={props.onClose}>
      <div class="live-stack">
        <div class="registry-search-bar">
          <label class="search-field compact-search">
            <Icon name="search" />
            <input
              type="search"
              placeholder={t('desktop.settingsCapabilities.searchSkillsByKeywordE')}
              value={search()}
              onInput={(e) => {
                setSearch(e.currentTarget.value);
                setPendingConfirm(undefined);
                setActionFailure(undefined);
              }}
            />
          </label>
          <ChoiceGroup
            label={t('desktop.settingsCapabilities.registrySource')}
            value={sourceFilter()}
            items={[
              { value: 'all' as SkillSearchSourceFilter, label: t('desktop.settingsRemote.all') },
              { value: 'skills.sh' as SkillSearchSourceFilter, label: 'Skills.sh' },
              { value: 'clawhub' as SkillSearchSourceFilter, label: 'ClawHub' },
            ]}
            onChange={(next) => {
              setSourceFilter(next);
              setPendingConfirm(undefined);
              setActionFailure(undefined);
            }}
          />
        </div>
        <Show when={results.data()?.source === 'fallback'}>
          <span class="status-chip">{t('desktop.settingsCapabilities.curatedOfflineCatalog')}</span>
        </Show>
        <Show when={progress.label()}>
          {(label) => (
            <p class="muted skill-install-progress" role="status">
              {label()}
            </p>
          )}
        </Show>
        <Show when={installedSummary()}>
          {(summary) => (
            <div class="guidance-note" role="status" data-testid="registry-install-summary">
              <p>{summary().message}</p>
              <Show when={summary().dependencyHints.length > 0}>
                <p class="muted">
                  {t('desktop.settingsCapabilities.registryDependencyHint', {
                    deps: summary().dependencyHints.join(' · '),
                  })}
                </p>
              </Show>
              <Show when={summary().manifestOnly}>
                <p class="muted">{t('desktop.settingsCapabilities.registryManifestOnlyNote')}</p>
              </Show>
            </div>
          )}
        </Show>
        <Loading active={results.loading()} />
        <ErrorNotice error={results.error()} onRetry={results.refresh} />
        <Show when={actionFailure()} keyed>
          {(failure) => <ErrorNotice error={failure.error} onRetry={failure.retry} />}
        </Show>

        <Show when={pendingConfirm()} keyed>
          {(cur) => (
            <div class="guidance-note" data-testid="registry-script-confirm-panel">
              <div class="live-step-head">
                <strong>
                  {t('desktop.settingsCapabilities.registryConfirmTitle', { name: cur.name })}
                  {cur.sourceVersion ? ` · v${cur.sourceVersion}` : ''}
                </strong>
                <div class="live-actions">
                  <Action onClick={() => setPendingConfirm(undefined)}>{t('desktop.base.cancel')}</Action>
                  <Action
                    primary
                    disabled={!canConfirmPending()}
                    onClick={() =>
                      void installEntry(cur.entry, {
                        confirmScripts: cur.scriptFiles.length === 0 ? true : confirmScriptsChecked(),
                        overwrite: cur.alreadyExists ? confirmOverwriteChecked() : false,
                        expectedBundleDigest: cur.bundleDigest,
                      })
                    }
                  >
                    {busyId() === cur.entry.id
                      ? t('desktop.settingsCapabilities.installing')
                      : t('desktop.settingsCapabilities.confirmInstall')}
                  </Action>
                </div>
              </div>
              <div class="skill-detail-meta">
                <span>
                  {t('desktop.settingsCapabilities.registryPackageFilesSummary', {
                    files: String(cur.fileCount),
                    size: formatBytes(cur.totalBytes),
                  })}
                </span>
                <Show when={cur.dependencyHints.length > 0}>
                  <span>·</span>
                  <span>{cur.dependencyHints.join(', ')}</span>
                </Show>
              </div>
              <Show when={cur.alreadyExists}>
                <div class="skill-script-warning">
                  <Icon name="alertCircle" size="sm" />
                  <div class="skill-script-warning-body">
                    <strong>
                      {t('desktop.settingsCapabilities.zipAlreadyExistsWarning', {
                        name: cur.existingSkillName || cur.name,
                      })}
                    </strong>
                    <CheckField
                      label={t('desktop.settingsCapabilities.zipConfirmOverwrite')}
                      checked={confirmOverwriteChecked()}
                      onChange={setConfirmOverwriteChecked}
                    />
                  </div>
                </div>
              </Show>
              <Show when={cur.scriptFiles.length > 0}>
                <div class="skill-script-warning">
                  <Icon name="alertCircle" size="sm" />
                  <div class="skill-script-warning-body">
                    <strong>
                      {t('desktop.settingsCapabilities.zipContainsScriptsWarning', {
                        count: cur.scriptCount,
                      })}
                    </strong>
                    <div class="skill-companion-list">
                      <For each={showAllConfirmScripts() ? cur.scriptFiles : cur.scriptFiles.slice(0, 8)}>
                        {(file) => <code class="skill-companion-chip">{file}</code>}
                      </For>
                      <Show when={!showAllConfirmScripts() && cur.scriptCount > 8}>
                        <button
                          type="button"
                          class="skill-chip-overflow"
                          onClick={() => setShowAllConfirmScripts(true)}
                        >
                          +{cur.scriptCount - 8}
                        </button>
                      </Show>
                    </div>
                    <CheckField
                      label={t('desktop.settingsCapabilities.zipConfirmScripts')}
                      checked={confirmScriptsChecked()}
                      onChange={setConfirmScriptsChecked}
                    />
                  </div>
                </div>
              </Show>
            </div>
          )}
        </Show>

        <Show when={previewItem()} keyed>
          {(current) => {
            const files = () => current.data.fileNames ?? ['SKILL.md'];
            const scripts = () => current.data.scriptFiles ?? [];
            const deps = () => current.data.dependencyHints ?? [];
            return (
              <div class="guidance-note" data-testid="skill-preview-panel">
                <div class="live-step-head">
                  <strong>
                    {t('desktop.settingsCapabilities.skillMdPreview')} · {current.data.name}
                    {current.data.sourceVersion ? ` · v${current.data.sourceVersion}` : ''}
                  </strong>
                  <div class="live-actions">
                    <Action onClick={() => setPreviewItem(undefined)}>
                      {t('desktop.settingsCapabilities.closePreview')}
                    </Action>
                    <Action
                      primary
                      disabled={!canConfirmPreview()}
                      onClick={() =>
                        void installEntry(current.entry, {
                          confirmScripts: scripts().length === 0 ? true : previewConfirmScripts(),
                          overwrite: current.data.alreadyExists ? previewConfirmOverwrite() : false,
                          expectedBundleDigest: current.data.bundleDigest,
                        })
                      }
                    >
                      {busyId() === current.entry.id
                        ? t('desktop.settingsCapabilities.installing')
                        : t('desktop.settingsCapabilities.confirmInstall')}
                    </Action>
                  </div>
                </div>
                <div class="skill-detail-meta">
                  <Show when={current.data.totalBytes}>
                    {(bytes) => (
                      <span>
                        {t('desktop.settingsCapabilities.registryPackageFilesSummary', {
                          files: String(files().length),
                          size: formatBytes(bytes()),
                        })}
                      </span>
                    )}
                  </Show>
                  <Show when={deps().length > 0}>
                    <span>·</span>
                    <span>{deps().join(', ')}</span>
                  </Show>
                </div>
                <small class="muted">{current.data.resolvedUrl}</small>
                <Show when={files().length > 1}>
                  <div class="skill-companion-list">
                    <For each={showAllPreviewFiles() ? files().slice(0, 40) : files().slice(0, 6)}>
                      {(file) => <code class="skill-companion-chip">{file}</code>}
                    </For>
                    <Show when={!showAllPreviewFiles() && files().length > 6}>
                      <button type="button" class="skill-chip-overflow" onClick={() => setShowAllPreviewFiles(true)}>
                        +{files().length - 6}
                      </button>
                    </Show>
                  </div>
                </Show>
                <Show when={current.data.alreadyExists}>
                  <div class="skill-script-warning">
                    <Icon name="alertCircle" size="sm" />
                    <div class="skill-script-warning-body">
                      <strong>
                        {t('desktop.settingsCapabilities.zipAlreadyExistsWarning', {
                          name: current.data.existingSkillName || current.data.name,
                        })}
                      </strong>
                      <CheckField
                        label={t('desktop.settingsCapabilities.zipConfirmOverwrite')}
                        checked={previewConfirmOverwrite()}
                        onChange={setPreviewConfirmOverwrite}
                      />
                    </div>
                  </div>
                </Show>
                <Show when={scripts().length > 0}>
                  <div class="skill-script-warning">
                    <Icon name="alertCircle" size="sm" />
                    <div class="skill-script-warning-body">
                      <strong>
                        {t('desktop.settingsCapabilities.zipContainsScriptsWarning', {
                          count: scripts().length,
                        })}
                      </strong>
                      <div class="skill-companion-list">
                        <For each={scripts().slice(0, 6)}>
                          {(file) => <code class="skill-companion-chip">{file}</code>}
                        </For>
                        <Show when={scripts().length > 6}>
                          <span class="muted">+{scripts().length - 6}</span>
                        </Show>
                      </div>
                      <CheckField
                        label={t('desktop.settingsCapabilities.zipConfirmScripts')}
                        checked={previewConfirmScripts()}
                        onChange={setPreviewConfirmScripts}
                      />
                    </div>
                  </div>
                </Show>
                <pre class="md-code-pre" style={{ 'max-height': '220px', overflow: 'auto', 'white-space': 'pre-wrap' }}>
                  {current.data.content}
                </pre>
              </div>
            );
          }}
        </Show>

        <Show
          when={groupedRows().length > 0}
          fallback={
            <Show when={!results.loading()}>
              <Empty icon="sparkles" compact label={t('desktop.settingsCapabilities.noMatchingSkillsFound')} />
            </Show>
          }
        >
          <ul class="live-rows">
            <For each={groupedRows()}>
              {(group) => {
                const entry = () => activeVariantFor(group);
                const countLabel = () => formatInstalls(entry().installCount);
                return (
                  <li class="live-row registry-row">
                    <div class="registry-copy">
                      <div class="apps-catalog-title">
                        <strong>{entry().name}</strong>
                        <Show
                          when={group.variants.length > 1}
                          fallback={
                            <>
                              <span class="status-chip">
                                {sourceLabel(entry().sourceKind, t('desktop.settingsCapabilities.curated'))}
                              </span>
                              <Show when={countLabel()}>{(c) => <span class="status-chip">{c()}</span>}</Show>
                            </>
                          }
                        >
                          <For each={group.variants}>
                            {(variant) => {
                              const isSelected = () => entry().id === variant.id;
                              const vCount = formatInstalls(variant.installCount);
                              return (
                                <button
                                  type="button"
                                  class={`status-chip registry-source-chip${isSelected() ? ' active' : ''}`}
                                  aria-pressed={isSelected() ? 'true' : 'false'}
                                  onClick={() => {
                                    setSelectedVariantByGroup((prev) => ({
                                      ...prev,
                                      [group.groupKey]: variant.id,
                                    }));
                                    setPendingConfirm(undefined);
                                    setActionFailure(undefined);
                                  }}
                                >
                                  {sourceLabel(variant.sourceKind, t('desktop.settingsCapabilities.curated'))}
                                  {vCount ? ` · ${vCount}` : ''}
                                </button>
                              );
                            }}
                          </For>
                        </Show>
                        <Show when={entry().verified}>
                          <span class="status-chip passed">{t('desktop.settingsCapabilities.featured')}</span>
                        </Show>
                      </div>
                      <small class="muted">{entry().source}</small>
                      <p class="muted">{entry().description}</p>
                    </div>
                    <div class="live-actions local-server-action">
                      <Action disabled={previewBusyId() === entry().id} onClick={() => void openPreview(entry())}>
                        {previewBusyId() === entry().id
                          ? t('desktop.settingsCapabilities.loading')
                          : t('common.action.preview')}
                      </Action>
                      <Action primary disabled={busyId() === entry().id} onClick={() => void installEntry(entry())}>
                        {busyId() === entry().id
                          ? t('desktop.settingsCapabilities.installing')
                          : t('desktop.settingsCapabilities.install')}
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

export function InstallGitHubSkillModal(props: { onClose: () => void }) {
  const { t } = usePreferences();
  const [source, setSource] = createSignal('');
  const [name, setName] = createSignal('');
  const [installing, setInstalling] = createSignal(false);
  const [failure, setFailure] = createSignal<{ error: unknown; retry?: () => void }>();
  const [pending, setPending] = createSignal<{
    name: string;
    bundleDigest?: string;
    fileCount: number;
    totalBytes: number;
    scriptFiles: string[];
    scriptCount: number;
    dependencyHints: string[];
    alreadyExists: boolean;
    existingSkillName?: string;
  }>();
  const [confirmScripts, setConfirmScripts] = createSignal(false);
  const [confirmOverwrite, setConfirmOverwrite] = createSignal(false);
  const [showAllConfirmScripts, setShowAllConfirmScripts] = createSignal(false);
  const progress = useInstallProgressPoller();

  async function submitInstall(options?: {
    confirmScripts?: boolean;
    overwrite?: boolean;
    expectedBundleDigest?: string;
  }) {
    const trimmed = source().trim();
    if (!trimmed || installing()) return;
    setFailure(undefined);
    setInstalling(true);
    const key = `gh:${Date.now()}`;
    progress.start(key);
    try {
      await invoke<RemoteInstallResult>('skills.installFromGitHub', {
        source: trimmed,
        ...(name().trim() ? { name: name().trim() } : {}),
        checkOverwrite: true,
        ...(options?.confirmScripts ? { confirmScripts: true } : {}),
        ...(options?.overwrite ? { overwrite: true } : {}),
        ...(options?.expectedBundleDigest ? { expectedBundleDigest: options.expectedBundleDigest } : {}),
        progressKey: key,
      });
      refreshHostViews();
      props.onClose();
    } catch (err) {
      const { code, details } = extractHostErrorDetails(err);
      if (code === 'SKILL_SCRIPTS_CONFIRM_REQUIRED' || code === 'SKILL_OVERWRITE_REQUIRED') {
        const scriptFiles = Array.isArray(details?.scriptFiles)
          ? details.scriptFiles.filter((f): f is string => typeof f === 'string')
          : [];
        const dependencyHints = Array.isArray(details?.dependencyHints)
          ? details.dependencyHints.filter((d): d is string => typeof d === 'string')
          : [];
        const scriptCount =
          typeof details?.scriptCount === 'number' && Number.isFinite(details.scriptCount)
            ? Math.max(details.scriptCount, scriptFiles.length)
            : scriptFiles.length;
        setPending({
          name: typeof details?.name === 'string' && details.name ? details.name : trimmed,
          bundleDigest: typeof details?.bundleDigest === 'string' ? details.bundleDigest : undefined,
          fileCount: typeof details?.fileCount === 'number' ? details.fileCount : scriptFiles.length + 1,
          totalBytes: typeof details?.totalBytes === 'number' ? details.totalBytes : 0,
          scriptFiles,
          scriptCount,
          dependencyHints,
          alreadyExists: code === 'SKILL_OVERWRITE_REQUIRED' || details?.alreadyExists === true,
          existingSkillName: typeof details?.existingSkillName === 'string' ? details.existingSkillName : undefined,
        });
        setConfirmScripts(scriptCount === 0);
        setConfirmOverwrite(false);
        setShowAllConfirmScripts(false);
      } else {
        setFailure({ error: err, retry: () => void submitInstall(options) });
      }
    } finally {
      progress.stop();
      setInstalling(false);
    }
  }

  const canConfirm = () => {
    const cur = pending();
    if (!cur || installing()) return false;
    if (cur.scriptFiles.length > 0 && !confirmScripts()) return false;
    if (cur.alreadyExists && !confirmOverwrite()) return false;
    return true;
  };

  return (
    <Modal title={t('desktop.settingsCapabilities.installSkillFromGithub')} onClose={props.onClose}>
      <div class="live-stack">
        <Field
          label={t('desktop.settingsCapabilities.githubRepositoryOrUrl')}
          required
          placeholder="owner/repo or owner/repo/skills/my-skill"
          value={source()}
          onInput={(v) => {
            setSource(v);
            setPending(undefined);
            setFailure(undefined);
          }}
        />
        <Field label={t('desktop.settingsCapabilities.displayNameOptional')} value={name()} onInput={setName} />
        <Show when={progress.label()}>
          {(label) => (
            <p class="muted skill-install-progress" role="status">
              {label()}
            </p>
          )}
        </Show>
        <Show when={failure()} keyed>
          {(f) => <ErrorNotice error={f.error} onRetry={f.retry} />}
        </Show>
        <Show when={pending()} keyed>
          {(cur) => (
            <div class="live-stack">
              <div class="skill-detail-meta">
                <span>
                  {t('desktop.settingsCapabilities.registryPackageFilesSummary', {
                    files: String(cur.fileCount),
                    size: formatBytes(cur.totalBytes),
                  })}
                </span>
                <Show when={cur.dependencyHints.length > 0}>
                  <span>·</span>
                  <span>{cur.dependencyHints.join(', ')}</span>
                </Show>
              </div>
              <Show when={cur.alreadyExists}>
                <div class="skill-script-warning">
                  <Icon name="alertCircle" size="sm" />
                  <div class="skill-script-warning-body">
                    <strong>
                      {t('desktop.settingsCapabilities.zipAlreadyExistsWarning', {
                        name: cur.existingSkillName || cur.name,
                      })}
                    </strong>
                    <CheckField
                      label={t('desktop.settingsCapabilities.zipConfirmOverwrite')}
                      checked={confirmOverwrite()}
                      onChange={setConfirmOverwrite}
                    />
                  </div>
                </div>
              </Show>
              <Show when={cur.scriptFiles.length > 0}>
                <div class="skill-script-warning">
                  <Icon name="alertCircle" size="sm" />
                  <div class="skill-script-warning-body">
                    <strong>
                      {t('desktop.settingsCapabilities.zipContainsScriptsWarning', {
                        count: cur.scriptCount,
                      })}
                    </strong>
                    <div class="skill-companion-list">
                      <For each={showAllConfirmScripts() ? cur.scriptFiles : cur.scriptFiles.slice(0, 8)}>
                        {(file) => <code class="skill-companion-chip">{file}</code>}
                      </For>
                      <Show when={!showAllConfirmScripts() && cur.scriptCount > 8}>
                        <button
                          type="button"
                          class="skill-chip-overflow"
                          onClick={() => setShowAllConfirmScripts(true)}
                        >
                          +{cur.scriptCount - 8}
                        </button>
                      </Show>
                    </div>
                    <CheckField
                      label={t('desktop.settingsCapabilities.zipConfirmScripts')}
                      checked={confirmScripts()}
                      onChange={setConfirmScripts}
                    />
                  </div>
                </div>
              </Show>
            </div>
          )}
        </Show>
        <div class="dialog-footer-actions">
          <Action onClick={props.onClose}>{t('desktop.base.cancel')}</Action>
          <Show
            when={pending()}
            fallback={
              <Action primary disabled={!source().trim() || installing()} onClick={() => void submitInstall()}>
                {installing()
                  ? t('desktop.settingsCapabilities.installing')
                  : t('desktop.settingsCapabilities.githubInstallAndReview')}
              </Action>
            }
          >
            {(cur) => (
              <Action
                primary
                disabled={!canConfirm()}
                onClick={() =>
                  void submitInstall({
                    confirmScripts: cur().scriptFiles.length === 0 ? true : confirmScripts(),
                    overwrite: cur().alreadyExists ? confirmOverwrite() : false,
                    expectedBundleDigest: cur().bundleDigest,
                  })
                }
              >
                {installing()
                  ? t('desktop.settingsCapabilities.installing')
                  : t('desktop.settingsCapabilities.confirmInstall')}
              </Action>
            )}
          </Show>
        </div>
      </div>
    </Modal>
  );
}
