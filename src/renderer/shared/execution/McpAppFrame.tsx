import { createEffect, createSignal, onCleanup, Show } from 'solid-js';
import type { AppearanceBootstrapSnapshot } from '../../../shared/appearance';
import type { Data, McpAppUiBlock, ObjectRef } from '../../../shared/host';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { useResolvedTheme } from '../../theme/context';
import { buildMcpAppHostContextTheme, MCP_APP_HOST_CONTEXT_CHANGED_METHOD } from '../../theme/rich-bridge';
import { IconButton, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';

const MCP_APPS_PROTOCOL_VERSION = '2026-01-26';
const DEFAULT_HEIGHT = 240;
const MIN_HEIGHT = 120;
const MAX_HEIGHT = 640;

function buildHostContext(
  snapshot: AppearanceBootstrapSnapshot,
  locale: string,
  displayMode: 'inline' | 'fullscreen' = 'inline',
) {
  const themed = buildMcpAppHostContextTheme(snapshot);
  const borderPrimary = themed.styles.variables['--color-border-primary'];
  return {
    ...themed,
    locale,
    displayMode,
    styles: {
      variables: {
        ...themed.styles.variables,
        ...(borderPrimary ? { '--color-border': borderPrimary } : {}),
      },
    },
  };
}

/**
 * Sandboxed host for official MCP Apps (`@modelcontextprotocol/ext-apps` 2026-01-26).
 * Enforces strict iframe sandboxing (`allow-scripts` only, no `allow-same-origin`),
 * validates `event.source`, syncs TideHand theme, and routes all `tools/call` through F10.
 */
export function McpAppFrame(props: {
  executor?: ObjectRef;
  botId?: string;
  sessionId?: string;
  runId?: string;
  block: McpAppUiBlock;
  onUserMessage?: (text: string) => void;
}) {
  const { tr, language } = usePreferences();
  const resolvedExecutor = (): ObjectRef | undefined =>
    props.executor ?? (props.botId ? { kind: 'bot', id: props.botId } : undefined);
  const { resolved: appearanceResolved, themeSignature } = useResolvedTheme();
  const [height, setHeight] = createSignal(DEFAULT_HEIGHT);
  const [expanded, setExpanded] = createSignal(false);
  const [statusNote, setStatusNote] = createSignal<string>();
  const [initialized, setInitialized] = createSignal(false);
  const [sandboxUrl, setSandboxUrl] = createSignal<string>();
  let inlineIframeRef: HTMLIFrameElement | undefined;
  let modalIframeRef: HTMLIFrameElement | undefined;

  const activeIframe = () => (expanded() ? modalIframeRef : inlineIframeRef);
  const displayMode = (): 'inline' | 'fullscreen' => (expanded() ? 'fullscreen' : 'inline');

  createEffect(
    () => props.block.html,
    (html) => {
      let cancelled = false;
      setInitialized(false);
      void invoke<{ url: string }>('mcpApps.registerView', { html })
        .then((res) => {
          if (!cancelled) setSandboxUrl(res.url);
        })
        .catch(() => {
          if (!cancelled) setSandboxUrl(undefined);
        });
      onCleanup(() => {
        cancelled = true;
      });
    },
  );

  function postToFrame(target: Window | null | undefined, message: Data) {
    if (!target) return;
    target.postMessage(message, '*');
  }

  // Sync resolved TideHand theme (presets, accents, custom themes, fonts, and scheme) live into MCP App views.
  createEffect(
    () => ({ sig: themeSignature(), lang: language(), mode: displayMode(), ready: initialized() }),
    ({ lang, mode, ready }) => {
      if (!ready) return;
      const win = activeIframe()?.contentWindow;
      postToFrame(win, {
        jsonrpc: '2.0',
        method: MCP_APP_HOST_CONTEXT_CHANGED_METHOD,
        params: buildHostContext(appearanceResolved(), lang, mode),
      });
    },
  );

  const onMessage = async (event: MessageEvent) => {
    const frameWindow = activeIframe()?.contentWindow;
    if (!frameWindow || event.source !== frameWindow) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;

    const method = typeof msg.method === 'string' ? msg.method : '';
    const rpcId = msg.id;
    const params = msg.params && typeof msg.params === 'object' ? (msg.params as Data) : {};

    const replyResult = (result: Data) => {
      if (rpcId !== undefined) postToFrame(frameWindow, { jsonrpc: '2.0', id: rpcId, result });
    };
    const replyError = (code: number, message: string) => {
      if (rpcId !== undefined) postToFrame(frameWindow, { jsonrpc: '2.0', id: rpcId, error: { code, message } });
    };

    if (method === 'ui/initialize') {
      replyResult({
        protocolVersion: MCP_APPS_PROTOCOL_VERSION,
        hostInfo: { name: 'TideHand', version: '0.1.0' },
        hostCapabilities: { openLinks: {}, serverTools: {}, logging: {} },
        hostContext: buildHostContext(appearanceResolved(), language(), displayMode()),
      });
      return;
    }

    if (method === 'ui/notifications/initialized') {
      setInitialized(true);
      if (props.block.toolInput) {
        postToFrame(frameWindow, {
          jsonrpc: '2.0',
          method: 'ui/notifications/tool-input',
          params: { arguments: props.block.toolInput },
        });
      }
      if (props.block.toolResult) {
        postToFrame(frameWindow, {
          jsonrpc: '2.0',
          method: 'ui/notifications/tool-result',
          params: props.block.toolResult,
        });
      }
      return;
    }

    if (method === 'ui/notifications/size-changed') {
      const nextHeight =
        typeof params.height === 'number' && Number.isFinite(params.height)
          ? Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(params.height)))
          : undefined;
      if (nextHeight) setHeight(nextHeight);
      return;
    }

    if (method === 'ui/request-display-mode') {
      const mode = params.mode === 'fullscreen' || params.mode === 'modal';
      setExpanded(mode);
      replyResult({ mode: mode ? 'fullscreen' : 'inline' });
      return;
    }

    if (method === 'ui/open-link') {
      const url = typeof params.url === 'string' ? params.url : '';
      try {
        await invoke('mcpApps.openLink', { url });
        replyResult({ opened: true });
      } catch {
        replyError(-32000, 'LINK_NOT_ALLOWED');
      }
      return;
    }

    if (method === 'ui/message') {
      const content = Array.isArray(params.content) ? params.content : [];
      const firstText = content.find(
        (c) => c && typeof c === 'object' && (c as Data).type === 'text' && typeof (c as Data).text === 'string',
      ) as Data | undefined;
      const textValue = typeof params.text === 'string' ? params.text : (firstText?.text as string | undefined);
      if (textValue?.trim()) {
        props.onUserMessage?.(textValue.trim());
        replyResult({ sent: true });
      } else {
        replyError(-32602, 'EMPTY_MESSAGE');
      }
      return;
    }

    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name : '';
      const toolArgs = params.arguments && typeof params.arguments === 'object' ? (params.arguments as Data) : {};
      try {
        const exec = resolvedExecutor();
        const result = await invoke<Data>('mcpApps.callTool', {
          ...(exec ? { executor: exec } : {}),
          ...(exec?.kind === 'bot' ? { botId: exec.id } : {}),
          ...(props.sessionId ? { sessionId: props.sessionId } : {}),
          ...(props.runId ? { runId: props.runId } : {}),
          serverId: props.block.serverId,
          toolName,
          arguments: toolArgs,
        });
        setStatusNote(undefined);
        replyResult(result);
      } catch (err) {
        const code = err instanceof Error ? err.message : 'TOOL_FAILED';
        if (code.includes('APPROVAL_REQUIRED')) {
          const isFlow = resolvedExecutor()?.kind === 'flow';
          setStatusNote(
            isFlow
              ? tr(
                  'This app action requires explicit approval. Switch the Flow permission policy or trigger a new run with F10 confirmation.',
                  '该应用操作需要显式授权确认，请调整流程权限策略或通过新运行经 F10 审批卡确认。',
                )
              : tr(
                  'This app action requires explicit approval. Ask the BOT in chat to run it with F10 confirmation.',
                  '该应用操作需要显式授权确认，请通过对话让 BOT 发起并经 F10 审批卡确认。',
                ),
          );
          replyError(-32001, 'APPROVAL_REQUIRED');
        } else {
          replyError(-32000, code);
        }
      }
    }
  };

  window.addEventListener('message', onMessage);
  onCleanup(() => window.removeEventListener('message', onMessage));

  return (
    <section class="mcp-app-card" aria-label={`${props.block.serverName} · ${props.block.toolLabel}`}>
      <div class="mcp-app-head">
        <span class="mcp-app-title">
          <Icon name="plug" />
          <strong>{props.block.serverName}</strong>
          <span class="muted">· {props.block.toolLabel}</span>
        </span>
        <div class="mcp-app-actions">
          <span class="mcp-app-badge">MCP App</span>
          <IconButton icon="eye" label={tr('Expand app view', '放大查看应用视图')} onClick={() => setExpanded(true)} />
        </div>
      </div>

      <Show when={statusNote()}>{(note) => <p class="mcp-app-notice">{note()}</p>}</Show>

      <Show when={!expanded() && sandboxUrl()}>
        {(url) => (
          <iframe
            ref={inlineIframeRef}
            class="mcp-app-iframe"
            title={`${props.block.serverName} · ${props.block.toolLabel}`}
            sandbox="allow-scripts"
            referrerpolicy="no-referrer"
            style={{ height: `${height()}px` }}
            src={url()}
          />
        )}
      </Show>

      <Show when={expanded() && sandboxUrl()}>
        {(url) => (
          <Modal
            title={`${props.block.serverName} · ${props.block.toolLabel}`}
            class="modal-wide"
            onClose={() => setExpanded(false)}
          >
            <iframe
              ref={modalIframeRef}
              class="mcp-app-iframe mcp-app-iframe-modal"
              title={`${props.block.serverName} · ${props.block.toolLabel}`}
              sandbox="allow-scripts"
              referrerpolicy="no-referrer"
              src={url()}
            />
          </Modal>
        )}
      </Show>
    </section>
  );
}
