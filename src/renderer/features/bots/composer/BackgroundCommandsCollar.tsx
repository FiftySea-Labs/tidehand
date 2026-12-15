import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { BackgroundTerminalSummary, BackgroundTerminalTail } from '../../../../shared/terminals';
import { createHostQuery, desktopBridge, invoke } from '../../../app/host';
import { useRemoteContext } from '../../../app/remote-context';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';
import { toast } from '../../../ui/toast';
import { openBrowserDock } from '../../browser/browser-dock-store';
import './background-commands.css';

function formatElapsed(startedAt: number, nowMs: number): string {
  const secs = Math.max(0, Math.floor((nowMs - startedAt) / 1000));
  const hrs = Math.floor(secs / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  const rem = secs % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function compactUrlLabel(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.pathname && parsed.pathname !== '/' ? `${parsed.host}${parsed.pathname}` : parsed.host;
  } catch {
    return rawUrl.replace(/^https?:\/\//i, '');
  }
}

function compactCommandLabel(cmd: string): string {
  const firstLine = cmd.trim().split(/\r?\n/)[0] ?? cmd.trim();
  return firstLine.length > 44 ? `${firstLine.slice(0, 41)}…` : firstLine;
}

export function BackgroundCommandsCollar(props: {
  botId: string;
  sessionId?: string;
  remoteActive?: boolean;
  onActiveCountChange?: (count: number) => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const isRemote = () => Boolean(props.remoteActive ?? remote.isRemote());
  const [expanded, setExpanded] = createSignal(false);
  const [nowMs, setNowMs] = createSignal(Date.now());
  const [tails, setTails] = createSignal<Record<string, BackgroundTerminalTail>>({});
  const [stoppingIds, setStoppingIds] = createSignal<Record<string, boolean>>({});
  let rootEl: HTMLDivElement | undefined;

  const query = createHostQuery<BackgroundTerminalSummary[]>(
    'terminals.list',
    () => (desktopBridge() && props.sessionId ? { botId: props.botId, sessionId: props.sessionId } : undefined),
    true,
    { scopes: ['terminals', 'terminals:changed'], cache: 'none' },
  );

  const runningItems = createMemo(() => {
    const raw = query.data();
    return Array.isArray(raw) ? raw.filter((item) => item.running) : [];
  });

  createEffect(
    () => runningItems().length,
    (count) => {
      props.onActiveCountChange?.(count);
      if (count === 0) setExpanded(false);
    },
  );

  // Tick elapsed timer and refresh 8-line tails only while popover is open.
  createEffect(
    () => ({ isOpen: expanded(), items: runningItems() }),
    ({ isOpen, items }) => {
      if (!isOpen) return;
      setNowMs(Date.now());
      const loadTails = async () => {
        if (items.length === 0) return;
        const entries = await Promise.all(
          items.map(async (item) => {
            try {
              const tail = await invoke<BackgroundTerminalTail>('terminals.readTail', {
                terminalId: item.terminalId,
                maxLines: 8,
              });
              return [item.terminalId, tail] as const;
            } catch {
              return undefined;
            }
          }),
        );
        const next: Record<string, BackgroundTerminalTail> = {};
        for (const pair of entries) {
          if (pair) next[pair[0]] = pair[1];
        }
        setTails(next);
      };
      void loadTails();
      const tickTimer = setInterval(() => setNowMs(Date.now()), 1_000);
      const tailTimer = setInterval(() => void loadTails(), 1_500);
      const onPointerDown = (event: PointerEvent) => {
        if (rootEl && !rootEl.contains(event.target as Node)) {
          setExpanded(false);
        }
      };
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') setExpanded(false);
      };
      document.addEventListener('pointerdown', onPointerDown, true);
      document.addEventListener('keydown', onKeyDown, true);
      return () => {
        clearInterval(tickTimer);
        clearInterval(tailTimer);
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('keydown', onKeyDown, true);
      };
    },
  );

  const primaryUrl = createMemo(() => {
    for (const item of runningItems()) {
      if (item.serviceUrls.length > 0) return item.serviceUrls[0];
    }
    return undefined;
  });

  const anyStalled = createMemo(() => runningItems().some((item) => item.stalled));

  const capsuleSummary = () => {
    const items = runningItems();
    const url = primaryUrl();
    if (items.length === 1 && url) {
      return `${compactCommandLabel(items[0]!.command)} · ${compactUrlLabel(url)}`;
    }
    if (items.length === 1) return t('desktop.bots.bgCmdOne');
    return t('desktop.bots.bgCmdMany', { count: items.length });
  };

  async function copyCommand(command: string) {
    try {
      await navigator.clipboard.writeText(command);
      toast.success(t('desktop.bots.bgCmdCopied'));
    } catch {
      // Ignore clipboard write failures.
    }
  }

  async function stopCommand(terminalId: string) {
    if (stoppingIds()[terminalId]) return;
    setStoppingIds((prev) => ({ ...prev, [terminalId]: true }));
    try {
      await invoke('terminals.stop', { terminalId });
      toast.neutral(t('desktop.bots.bgCmdStopped'));
      query.refresh();
    } catch {
      // Ignore stop failures if process already exited.
    } finally {
      setStoppingIds((prev) => {
        const next = { ...prev };
        delete next[terminalId];
        return next;
      });
    }
  }

  function openInEmbeddedBrowser(url: string) {
    if (isRemote()) {
      void invoke('links.open', { url }).catch(() => {
        // Ignore link open error.
      });
      return;
    }
    setExpanded(false);
    openBrowserDock({ executor: { kind: 'bot', id: props.botId }, url });
  }

  function openExternalUrl(url: string) {
    void invoke('links.open', { url }).catch(() => {
      // Ignore link open error.
    });
  }

  return (
    <Show when={runningItems().length > 0}>
      <div ref={rootEl} class="bg-cmd-collar-wrap">
        <button
          type="button"
          class={['bg-cmd-capsule', { 'is-expanded': expanded(), 'is-stalled': anyStalled() }]}
          aria-expanded={expanded() ? 'true' : 'false'}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span class={['bg-cmd-dot', { 'is-stalled': anyStalled() }]} aria-hidden="true" />
          <span class="bg-cmd-capsule-text">{capsuleSummary()}</span>
          <Icon name={expanded() ? 'up' : 'down'} size="sm" />
        </button>

        <Show when={expanded()}>
          <div class="bg-cmd-popover" data-popover-open="true" role="region" aria-label={capsuleSummary()}>
            <For each={runningItems()}>
              {(item) => {
                const tail = () => tails()[item.terminalId];
                const isStopping = () => Boolean(stoppingIds()[item.terminalId]);
                return (
                  <div class="bg-cmd-item">
                    <div class="bg-cmd-item-head">
                      <span class={['bg-cmd-dot', { 'is-stalled': item.stalled }]} aria-hidden="true" />
                      <code class="bg-cmd-command" title={item.command}>
                        {compactCommandLabel(item.command)}
                      </code>
                      <span class="bg-cmd-meta">
                        <Show when={item.keepAliveAfterRun}>
                          <span>{t('desktop.bots.bgCmdPersistent')}</span>
                          <span aria-hidden="true">·</span>
                        </Show>
                        <Show when={item.stalled}>
                          <span class="bg-cmd-stalled-text">{t('desktop.bots.bgCmdStalled')}</span>
                          <span aria-hidden="true">·</span>
                        </Show>
                        <span class="bg-cmd-duration">{formatElapsed(item.startedAt, nowMs())}</span>
                      </span>
                    </div>

                    <Show when={item.serviceUrls.length > 0}>
                      <div class="bg-cmd-url-row">
                        <For each={item.serviceUrls}>
                          {(url) => (
                            <span class="bg-cmd-url-chip">
                              <button
                                type="button"
                                class="bg-cmd-url-chip-main"
                                title={t('desktop.bots.bgCmdOpenInBrowser')}
                                onClick={() => openInEmbeddedBrowser(url)}
                              >
                                <Icon name="globe" size="sm" />
                                <span>{compactUrlLabel(url)}</span>
                              </button>
                              <button
                                type="button"
                                class="bg-cmd-url-chip-ext"
                                aria-label={t('desktop.bots.bgCmdOpenExternal')}
                                title={t('desktop.bots.bgCmdOpenExternal')}
                                onClick={() => openExternalUrl(url)}
                              >
                                <Icon name="arrowUpRight" size="sm" />
                              </button>
                            </span>
                          )}
                        </For>
                      </div>
                    </Show>

                    <pre class="bg-cmd-tail">
                      {tail()?.lines && tail()!.lines.length > 0
                        ? tail()!.lines.join('\n')
                        : t('desktop.bots.bgCmdNoOutput')}
                    </pre>

                    <div class="bg-cmd-item-actions">
                      <button type="button" class="bg-cmd-action-btn" onClick={() => void copyCommand(item.command)}>
                        <Icon name="copy" size="sm" />
                        <span>{t('desktop.bots.bgCmdCopyCommand')}</span>
                      </button>
                      <button
                        type="button"
                        class="bg-cmd-action-btn is-stop"
                        disabled={isStopping()}
                        onClick={() => void stopCommand(item.terminalId)}
                      >
                        <Icon name="stop" size="sm" />
                        <span>{t('desktop.bots.bgCmdStop')}</span>
                      </button>
                    </div>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>
      </div>
    </Show>
  );
}
