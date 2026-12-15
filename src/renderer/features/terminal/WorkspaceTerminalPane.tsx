import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { createEffect, createSignal, Show } from 'solid-js';
import type { PtyOpenResult } from '../../../shared/terminals';
import { desktopBridge, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { IconButton } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { openBrowserDock } from '../browser/browser-dock-store';
import { buildXtermTheme, chunkPasteText, formatOsc11BackgroundResponse, readXtermTokenSnapshot } from './xterm-theme';
import './terminal-pane.css';

const TERMINAL_DEFAULT_HEIGHT = 260;
const TERMINAL_MIN_HEIGHT = 160;
const HEIGHT_STORAGE_KEY = 'tidehand:workspace-terminal-height';

function readStoredHeight(): number {
  try {
    const raw = window.localStorage.getItem(HEIGHT_STORAGE_KEY);
    if (!raw) return TERMINAL_DEFAULT_HEIGHT;
    const num = Number.parseInt(raw, 10);
    if (Number.isFinite(num) && num >= TERMINAL_MIN_HEIGHT && num <= 720) return num;
  } catch {
    // Ignore storage read errors.
  }
  return TERMINAL_DEFAULT_HEIGHT;
}

function clampHeight(px: number): number {
  const maxPx = Math.max(TERMINAL_MIN_HEIGHT, Math.floor((window.innerHeight || 800) * 0.6));
  return Math.max(TERMINAL_MIN_HEIGHT, Math.min(maxPx, Math.round(px)));
}

function baseName(path?: string): string {
  if (!path) return '';
  const cleaned = path.replace(/[/\\]+$/, '');
  const parts = cleaned.split(/[/\\]/);
  return parts[parts.length - 1] || cleaned;
}

export function WorkspaceTerminalPane(props: {
  botId: string;
  workspacePath?: string;
  open: boolean;
  remoteActive?: boolean;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const [height, setHeight] = createSignal(readStoredHeight());
  const [resizing, setResizing] = createSignal(false);
  const [cwd, setCwd] = createSignal(props.workspacePath ?? '');
  const [errorMsg, setErrorMsg] = createSignal<string | undefined>(undefined);
  const [exitCode, setExitCode] = createSignal<number | null>(null);

  let hostEl: HTMLDivElement | undefined;
  let terminal: Terminal | undefined;
  let fitAddon: FitAddon | undefined;
  let lastSeq = 0;
  let activeTerminalId: string | undefined;
  let openEpoch = 0;

  function applyThemeToTerminal() {
    if (!terminal) return;
    const tokens = readXtermTokenSnapshot(document.documentElement);
    terminal.options.theme = buildXtermTheme(tokens);
    terminal.options.fontFamily = tokens.fontMono;
  }

  async function writeChunked(botId: string, data: string) {
    const chunks = chunkPasteText(data, 1024);
    for (let i = 0; i < chunks.length; i += 1) {
      await invoke('pty.write', { botId, data: chunks[i]! }).catch(() => {
        // Ignore writes to exited PTYs.
      });
      if (chunks.length > 1 && i < chunks.length - 1) {
        await new Promise((r) => setTimeout(r, 8));
      }
    }
  }

  async function openPtySession(botId: string, resetShell = false) {
    const epoch = ++openEpoch;
    const bridge = desktopBridge();
    if (!bridge) {
      setErrorMsg(t('desktop.bots.terminalUnavailable'));
      return;
    }
    setErrorMsg(undefined);
    setExitCode(null);
    if (resetShell) {
      activeTerminalId = undefined;
      lastSeq = 0;
    }
    const cols = terminal?.cols ?? 80;
    const rows = terminal?.rows ?? 24;
    try {
      const res = await invoke<PtyOpenResult>(resetShell ? 'pty.reset' : 'pty.open', {
        botId,
        ...(props.workspacePath ? { cwd: props.workspacePath } : {}),
        cols,
        rows,
      });
      if (epoch !== openEpoch) return;
      activeTerminalId = res.terminalId;
      lastSeq = res.seq;
      setCwd(res.cwd);
      if (terminal) {
        terminal.reset();
        if (res.scrollback) terminal.write(res.scrollback);
        terminal.focus();
      }
    } catch {
      if (epoch !== openEpoch) return;
      setErrorMsg(t('desktop.bots.terminalUnavailable'));
    }
  }

  // Lazily mount xterm + spawn/reattach PTY ONLY when open and on local desktop host.
  createEffect(
    () => ({ isOpen: props.open, botId: props.botId, remote: Boolean(props.remoteActive) }),
    ({ isOpen, botId, remote }) => {
      if (!isOpen || remote || !desktopBridge() || !hostEl) return;

      const tokens = readXtermTokenSnapshot(document.documentElement);
      const term = new Terminal({
        allowTransparency: true,
        cursorBlink: true,
        fontFamily: tokens.fontMono,
        fontSize: 12.5,
        lineHeight: 1.32,
        scrollback: 5000,
        theme: buildXtermTheme(tokens),
      });
      const fit = new FitAddon();
      const webLinks = new WebLinksAddon((_event, uri) => {
        if (/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])/i.test(uri)) {
          openBrowserDock({ executor: { kind: 'bot', id: botId }, url: uri });
        } else {
          void invoke('links.open', { url: uri }).catch(() => {
            // Ignore link open failures.
          });
        }
      });

      term.loadAddon(fit);
      term.loadAddon(webLinks);
      term.open(hostEl);
      fit.fit();

      terminal = term;
      fitAddon = fit;

      // Respond to OSC 11 background queries so CLI apps detect TideHand's Light/Dark canvas.
      const oscSub = term.parser.registerOscHandler(11, (data) => {
        if (data.trim() !== '?') return false;
        const currentSurface = readXtermTokenSnapshot(document.documentElement).surface;
        const reply = formatOsc11BackgroundResponse(currentSurface);
        if (reply) {
          void invoke('pty.write', { botId, data: reply }).catch(() => {
            // Ignore write errors during shutdown.
          });
        }
        return true;
      });

      const dataSub = term.onData((input) => {
        void writeChunked(botId, input);
      });

      const onPaste = (event: ClipboardEvent) => {
        const text = event.clipboardData?.getData('text');
        if (!text || text.length <= 1024) return;
        event.preventDefault();
        event.stopPropagation();
        void writeChunked(botId, text);
      };
      hostEl.addEventListener('paste', onPaste, true);

      const unsubPty = desktopBridge()?.subscribePty?.((event) => {
        if (event.botId !== botId) return;
        if (activeTerminalId && event.terminalId !== activeTerminalId) return;
        if (event.kind === 'data') {
          if (event.seq <= lastSeq) return;
          lastSeq = event.seq;
          term.write(event.data);
        } else if (event.kind === 'exit') {
          setExitCode(event.exitCode ?? 0);
        }
      });

      const themeObserver =
        typeof MutationObserver !== 'undefined' ? new MutationObserver(() => applyThemeToTerminal()) : undefined;
      themeObserver?.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme', 'data-accent', 'style', 'class'],
      });

      let resizeRaf: number | undefined;
      const syncSize = () => {
        if (resizeRaf !== undefined) return;
        resizeRaf = requestAnimationFrame(() => {
          resizeRaf = undefined;
          if (!terminal || !fitAddon) return;
          try {
            fitAddon.fit();
            void invoke('pty.resize', { botId, cols: terminal.cols, rows: terminal.rows }).catch(() => {
              // Ignore resize failures on closing PTYs.
            });
          } catch {
            // Ignore fit errors when container is hidden.
          }
        });
      };
      const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => syncSize()) : undefined;
      resizeObserver?.observe(hostEl);
      window.addEventListener('resize', syncSize);

      void openPtySession(botId, false);

      return () => {
        openEpoch += 1;
        if (resizeRaf !== undefined) cancelAnimationFrame(resizeRaf);
        resizeObserver?.disconnect();
        window.removeEventListener('resize', syncSize);
        themeObserver?.disconnect();
        hostEl?.removeEventListener('paste', onPaste, true);
        unsubPty?.();
        oscSub.dispose();
        dataSub.dispose();
        term.dispose();
        terminal = undefined;
        fitAddon = undefined;
        activeTerminalId = undefined;
        lastSeq = 0;
      };
    },
  );

  function startResize(event: PointerEvent) {
    if (event.button !== 0) return;
    event.preventDefault();
    const target = event.currentTarget as HTMLElement;
    const startY = event.clientY;
    const startHeight = height();
    target.setPointerCapture(event.pointerId);
    setResizing(true);

    const onMove = (moveEvent: PointerEvent) => {
      const next = clampHeight(startHeight + (startY - moveEvent.clientY));
      setHeight(next);
    };
    const finish = () => {
      setResizing(false);
      try {
        window.localStorage.setItem(HEIGHT_STORAGE_KEY, String(height()));
      } catch {
        // Ignore storage errors.
      }
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', finish);
      target.removeEventListener('pointercancel', finish);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', finish);
    target.addEventListener('pointercancel', finish);
  }

  return (
    <Show when={props.open}>
      <section
        class={['workspace-terminal-pane', { 'is-resizing': resizing() }]}
        style={{ height: `${height()}px` }}
        aria-label={t('desktop.bots.terminalTitle')}
      >
        <div
          class="workspace-terminal-resizer"
          role="separator"
          aria-orientation="horizontal"
          aria-label={t('desktop.bots.terminalResize')}
          tabindex={0}
          onPointerDown={startResize}
          onDblClick={() => setHeight(TERMINAL_DEFAULT_HEIGHT)}
        />
        <header class="workspace-terminal-header">
          <div class="workspace-terminal-title">
            <Icon name="terminal" size="sm" />
            <span>{t('desktop.bots.terminalTitle')}</span>
            <Show when={cwd()}>
              <span class="workspace-terminal-cwd" title={cwd()}>
                {baseName(cwd())}
              </span>
            </Show>
            <Show when={exitCode() !== null}>
              <span class="workspace-terminal-exited">
                {t('desktop.bots.terminalExited', { code: exitCode() ?? 0 })}
              </span>
            </Show>
          </div>
          <div class="workspace-terminal-actions">
            <IconButton
              class="workspace-terminal-icon-btn"
              icon="refresh"
              label={t('desktop.bots.terminalReset')}
              disabled={Boolean(props.remoteActive)}
              onClick={() => void openPtySession(props.botId, true)}
            />
            <IconButton
              class="workspace-terminal-icon-btn"
              icon="trash"
              label={t('desktop.bots.terminalClear')}
              disabled={Boolean(props.remoteActive)}
              onClick={() => terminal?.clear()}
            />
            <IconButton
              class="workspace-terminal-icon-btn"
              icon="close"
              label={t('desktop.bots.terminalClose')}
              onClick={props.onClose}
            />
          </div>
        </header>

        <Show
          when={!props.remoteActive}
          fallback={
            <div class="workspace-terminal-fallback">
              <span>{t('desktop.bots.terminalRemoteUnavailable')}</span>
            </div>
          }
        >
          <div class="workspace-terminal-body">
            <div ref={hostEl} class="workspace-terminal-stage" data-testid="workspace-terminal-stage" />
            <Show when={errorMsg()}>
              <div class="workspace-terminal-fallback workspace-terminal-error-overlay" role="alert">
                <span>{errorMsg()}</span>
              </div>
            </Show>
          </div>
        </Show>
      </section>
    </Show>
  );
}
