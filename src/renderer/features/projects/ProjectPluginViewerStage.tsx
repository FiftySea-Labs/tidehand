import { createEffect, createMemo, createSignal, Show } from 'solid-js';
import type { PluginCatalogItem } from '../../../shared/plugins';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import type { ProjectFileReadResult } from './live-types';

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function ProjectPluginViewerStage(props: {
  projectId: string;
  file: ProjectFileReadResult;
  onPluginChanged?: () => void;
}) {
  const { t, theme } = usePreferences();
  const effectiveColorScheme = (): 'light' | 'dark' => {
    const mode = theme();
    if (mode === 'dark' || mode === 'light') return mode;
    return typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  };
  const remote = useRemoteContext();
  const [installing, setInstalling] = createSignal(false);
  const [viewerMetrics, setViewerMetrics] = createSignal<string>();
  const [viewerError, setViewerError] = createSignal<string>();
  const [session, setSession] = createSignal<{
    pluginId: string;
    fileName: string;
    entryUrl: string;
    fileUrl: string;
  }>();
  let iframeRef: HTMLIFrameElement | undefined;

  const pluginId = () => props.file.capability.viewerPluginId;
  const catalogQuery = createHostQuery<{ plugins: PluginCatalogItem[] }>(
    'plugins.catalog.list',
    () => (!remote.isRemote() ? {} : undefined),
    false,
  );

  const matchingInstallableViewer = createMemo(() => {
    if (pluginId() || remote.isRemote()) return undefined;
    const ext = props.file.ext.toLowerCase();
    return (catalogQuery.data()?.plugins ?? []).find(
      (item) => item.kind === 'viewer' && item.extensions.includes(ext) && (!item.installed || !item.enabled),
    );
  });

  createEffect(
    () => ({
      pid: pluginId(),
      relPath: props.file.relPath,
      projectId: props.projectId,
      isRemote: remote.isRemote(),
    }),
    ({ pid, relPath, projectId, isRemote }) => {
      setSession(undefined);
      setViewerMetrics(undefined);
      setViewerError(undefined);
      if (!pid || isRemote) return;
      let cancelled = false;
      void invoke<{ pluginId: string; fileName: string; entryUrl: string; fileUrl: string }>(
        'viewerSandbox.openProjectFile',
        { projectId, relPath, pluginId: pid },
      )
        .then((res) => {
          if (!cancelled) setSession(res);
        })
        .catch((err) => {
          if (!cancelled) setViewerError(err instanceof Error ? err.message : String(err));
        });
      return () => {
        cancelled = true;
      };
    },
  );

  createEffect(
    () => ({ active: session(), scheme: effectiveColorScheme() }),
    ({ active, scheme }) => {
      if (!active) return;
      let targetOrigin = '*';
      try {
        const parsedOrigin = new URL(active.entryUrl).origin;
        if (parsedOrigin && parsedOrigin !== 'null') targetOrigin = parsedOrigin;
      } catch {
        targetOrigin = '*';
      }
      const sendInit = () => {
        iframeRef?.contentWindow?.postMessage(
          {
            type: 'viewer/init',
            fileUrl: active.fileUrl,
            fileName: active.fileName,
            colorScheme: scheme,
          },
          targetOrigin,
        );
      };
      const onMessage = (event: MessageEvent) => {
        if (!iframeRef || event.source !== iframeRef.contentWindow) return;
        if (targetOrigin !== '*' && event.origin !== targetOrigin) return;
        const data = event.data as { type?: string; summary?: string } | null;
        if (!data || typeof data !== 'object') return;
        if (data.type === 'viewer/ready') {
          sendInit();
        } else if (data.type === 'viewer/metrics' && typeof data.summary === 'string') {
          setViewerMetrics(data.summary);
        }
      };
      window.addEventListener('message', onMessage);
      iframeRef?.contentWindow?.postMessage({ type: 'viewer/theme-changed', colorScheme: scheme }, targetOrigin);
      return () => window.removeEventListener('message', onMessage);
    },
  );

  async function installOrEnableViewer(item: PluginCatalogItem) {
    if (installing()) return;
    setInstalling(true);
    try {
      if (item.installed && !item.enabled) {
        await invoke('plugins.toggle', { pluginId: item.id, enabled: true });
      } else {
        await invoke('plugins.install', { pluginId: item.id });
      }
      catalogQuery.refresh();
      refreshHostViews();
      props.onPluginChanged?.();
      toast.success(t('desktop.projects.pluginInstalledToast', { name: item.name }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setInstalling(false);
    }
  }

  async function openExternally() {
    try {
      await invoke('projects.files.openExternal', {
        projectId: props.projectId,
        relPath: props.file.relPath,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <Show
      when={pluginId() && !remote.isRemote()}
      fallback={
        <div class="project-l2-card">
          <div style={{ display: 'flex', 'align-items': 'center', gap: '10px', 'margin-bottom': '8px' }}>
            <Icon name="layers" size="lg" />
            <div>
              <strong>{props.file.name}</strong>
              <div class="project-conv-meta">
                {props.file.ext || 'binary'} · {formatBytes(props.file.size)}
              </div>
            </div>
          </div>
          <Show when={props.file.sidecarSummary}>
            {(summary) => (
              <pre
                class="project-pack-preview-rail"
                style={{ 'white-space': 'pre-wrap', 'margin-bottom': '12px', 'font-family': 'inherit' }}
              >
                {summary()}
              </pre>
            )}
          </Show>
          <Show
            when={matchingInstallableViewer()}
            fallback={
              <>
                <p class="project-conv-meta" style={{ 'white-space': 'normal' }}>
                  {remote.isRemote() && pluginId()
                    ? t('desktop.projects.pluginDesktopOnlyHint')
                    : t('desktop.projects.externalFileHint')}
                </p>
                <Show when={!remote.isRemote()}>
                  <div style={{ 'margin-top': '10px' }}>
                    <button type="button" class="project-ghost-btn" onClick={() => void openExternally()}>
                      <Icon name="link" size="xs" />
                      <span>{t('desktop.projects.pluginOpenExternal')}</span>
                    </button>
                  </div>
                </Show>
              </>
            }
          >
            {(item) => (
              <>
                <p class="project-conv-meta" style={{ 'white-space': 'normal', 'margin-bottom': '12px' }}>
                  {item().description}
                </p>
                <div style={{ display: 'flex', 'align-items': 'center', gap: '8px', 'flex-wrap': 'wrap' }}>
                  <button
                    type="button"
                    class="project-neutral-cta"
                    disabled={installing()}
                    onClick={() => void installOrEnableViewer(item())}
                  >
                    {installing()
                      ? t('desktop.projects.saving')
                      : t('desktop.projects.pluginInstallViewerCta', {
                          name: item().name,
                          size: formatBytes(item().estimatedBytes),
                        })}
                  </button>
                  <button type="button" class="project-ghost-btn" onClick={() => void openExternally()}>
                    <Icon name="link" size="xs" />
                    <span>{t('desktop.projects.pluginOpenExternal')}</span>
                  </button>
                </div>
              </>
            )}
          </Show>
        </div>
      }
    >
      <div class="project-plugin-viewer-stage">
        <div class="project-plugin-viewer-bar">
          <span class="project-conv-meta" style={{ 'font-variant-numeric': 'tabular-nums' }}>
            {viewerMetrics() ?? `${props.file.name} · ${formatBytes(props.file.size)}`}
          </span>
          <button type="button" class="project-ghost-btn" onClick={() => void openExternally()}>
            <Icon name="link" size="xs" />
            <span>{t('desktop.projects.pluginOpenExternal')}</span>
          </button>
        </div>
        <Show when={viewerError()}>{(err) => <p class="form-error">{err()}</p>}</Show>
        <Show when={session()}>
          {(active) => (
            <iframe
              ref={(el) => {
                iframeRef = el;
              }}
              src={active().entryUrl}
              title={active().fileName}
              sandbox="allow-scripts allow-same-origin"
              class="project-plugin-viewer-frame"
              onLoad={() => {
                try {
                  const targetOrigin = new URL(active().entryUrl).origin;
                  iframeRef?.contentWindow?.postMessage(
                    {
                      type: 'viewer/init',
                      fileUrl: active().fileUrl,
                      fileName: active().fileName,
                      colorScheme: effectiveColorScheme(),
                    },
                    targetOrigin,
                  );
                } catch {
                  // Ignore invalid URL.
                }
              }}
            />
          )}
        </Show>
      </div>
    </Show>
  );
}
