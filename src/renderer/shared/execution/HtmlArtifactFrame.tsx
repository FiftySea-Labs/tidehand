import { createEffect, createSignal, onCleanup, Show } from 'solid-js';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { useResolvedTheme } from '../../theme/context';
import { buildHtmlArtifactThemeCss, buildHtmlArtifactThemePayload } from '../../theme/rich-bridge';
import { Action, IconButton, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';

const DEFAULT_HEIGHT = 280;
const MIN_HEIGHT = 120;
const MAX_HEIGHT = 720;
const SEND_MESSAGE_COOLDOWN_MS = 1500;

/**
 * Zero-egress sandboxed preview card for model-generated HTML/CSS/SVG/JS artifacts.
 * Served over the isolated `tidehand-artifact://sandbox/` origin with `sandbox="allow-scripts allow-forms"`
 * (never `allow-same-origin` / `allow-top-navigation` / `allow-popups`), live theme token sync,
 * and explicit user confirmation before opening links or inserting/sending messages.
 * Never exposes `tools/call`.
 */
export function HtmlArtifactFrame(props: {
  title: string;
  html: string;
  lang?: 'html' | 'svg';
  initialHeight?: number;
  defaultView?: 'preview' | 'code';
  streaming?: boolean;
  onSendMessage?: (text: string) => void;
  onInsertDraft?: (text: string) => void;
  onNotice?: (text: string) => void;
}) {
  const { tr } = usePreferences();
  const { resolved: appearanceResolved, themeSignature } = useResolvedTheme();
  const [viewMode, setViewMode] = createSignal<'preview' | 'code'>(props.defaultView ?? 'preview');
  const [height, setHeight] = createSignal(
    typeof props.initialHeight === 'number' && Number.isFinite(props.initialHeight)
      ? Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(props.initialHeight)))
      : DEFAULT_HEIGHT,
  );
  const [expanded, setExpanded] = createSignal(false);
  const [sandboxUrl, setSandboxUrl] = createSignal<string>();
  const [loadError, setLoadError] = createSignal<string>();
  const [copied, setCopied] = createSignal(false);
  const [pendingLink, setPendingLink] = createSignal<string>();
  const [pendingMessage, setPendingMessage] = createSignal<string>();
  let inlineIframeRef: HTMLIFrameElement | undefined;
  let modalIframeRef: HTMLIFrameElement | undefined;
  let lastMessagePromptAt = 0;

  const activeIframe = () => (expanded() ? modalIframeRef : inlineIframeRef);

  function pushThemeToFrame(target?: Window | null) {
    if (!target) return;
    const payload = buildHtmlArtifactThemePayload(appearanceResolved());
    target.postMessage(
      {
        type: 'artifact/theme-changed',
        colorScheme: payload.colorScheme,
        variables: payload.variables,
      },
      '*',
    );
  }

  // Register HTML only when preview mode is active and streaming has finished.
  createEffect(
    () => ({ html: props.html, active: viewMode() === 'preview' && !props.streaming }),
    ({ html, active }) => {
      if (!active || !html.trim()) return;
      let cancelled = false;
      setLoadError(undefined);
      const initialCss = buildHtmlArtifactThemeCss(appearanceResolved());
      void invoke<{ id: string; url: string }>('artifactSandbox.registerView', {
        html,
        themeCss: initialCss,
      })
        .then((res) => {
          if (!cancelled) setSandboxUrl(res.url);
        })
        .catch((err) => {
          if (!cancelled) {
            setSandboxUrl(undefined);
            setLoadError(err instanceof Error ? err.message : 'ARTIFACT_UNAVAILABLE');
          }
        });
      onCleanup(() => {
        cancelled = true;
      });
    },
  );

  // Push live theme changes across all 5 presets, 6 accents, and Light/Dark modes without reloading the iframe.
  createEffect(
    () => ({ sig: themeSignature(), url: sandboxUrl(), mode: viewMode(), exp: expanded() }),
    ({ url, mode }) => {
      if (!url || mode !== 'preview') return;
      pushThemeToFrame(activeIframe()?.contentWindow);
    },
  );

  const onMessage = (event: MessageEvent) => {
    const frameWindow = activeIframe()?.contentWindow;
    if (!frameWindow || event.source !== frameWindow) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;

    if (data.type === 'artifact/ready') {
      pushThemeToFrame(frameWindow);
      return;
    }

    if (data.type === 'artifact/resize') {
      const next =
        typeof data.height === 'number' && Number.isFinite(data.height)
          ? Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(data.height)))
          : undefined;
      if (next !== undefined) setHeight(next);
      return;
    }

    if (data.type === 'artifact/open-link' && typeof data.url === 'string') {
      try {
        const parsed = new URL(data.url);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          setPendingLink(parsed.href);
        }
      } catch {
        // Ignore invalid URLs.
      }
      return;
    }

    if (data.type === 'artifact/send-message' && typeof data.text === 'string') {
      const clean = data.text.trim().slice(0, 4000);
      if (!clean) return;
      const now = Date.now();
      if (now - lastMessagePromptAt < SEND_MESSAGE_COOLDOWN_MS) return;
      lastMessagePromptAt = now;
      setPendingMessage(clean);
    }
  };

  window.addEventListener('message', onMessage);
  onCleanup(() => window.removeEventListener('message', onMessage));

  async function copySource() {
    try {
      await navigator.clipboard.writeText(props.html);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard failures.
    }
  }

  async function exportHtml() {
    const ext = props.lang === 'svg' ? 'svg' : 'html';
    const stem =
      props.title
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/gi, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'preview';
    try {
      const saved = await invoke<{ saved: boolean }>('files.saveText', {
        defaultName: `${stem}.${ext}`,
        content: props.html,
      });
      if (saved.saved) {
        props.onNotice?.(tr(`Exported ${stem}.${ext}`, `已导出 ${stem}.${ext}`));
      }
    } catch {
      // Ignore user cancel or write failure.
    }
  }

  async function confirmOpenLink() {
    const url = pendingLink();
    if (!url) return;
    setPendingLink(undefined);
    try {
      await invoke('artifactSandbox.openLink', { url });
    } catch {
      props.onNotice?.(tr('Unable to open external link', '无法打开外部链接'));
    }
  }

  function confirmPendingMessage(sendNow: boolean) {
    const text = pendingMessage();
    if (!text) return;
    setPendingMessage(undefined);
    if (sendNow && props.onSendMessage) {
      props.onSendMessage(text);
    } else if (props.onInsertDraft) {
      props.onInsertDraft(text);
    } else if (props.onSendMessage) {
      props.onSendMessage(text);
    }
  }

  return (
    <section class="artifact-card" aria-label={props.title}>
      <div class="artifact-head">
        <span class="artifact-title">
          <Icon name="sparkles" />
          <strong>{props.title}</strong>
          <span class="artifact-badge">{props.lang === 'svg' ? 'SVG' : tr('HTML Sandbox', 'HTML 沙箱')}</span>
        </span>
        <div class="artifact-actions">
          <div class="artifact-mode-group" role="group" aria-label={tr('View mode', '视图切换')}>
            <button
              type="button"
              class="md-code-copy"
              aria-pressed={viewMode() === 'preview' ? 'true' : 'false'}
              disabled={props.streaming}
              onClick={() => setViewMode('preview')}
            >
              <span>{tr('Preview', '预览')}</span>
            </button>
            <button
              type="button"
              class="md-code-copy"
              aria-pressed={viewMode() === 'code' ? 'true' : 'false'}
              onClick={() => setViewMode('code')}
            >
              <span>{tr('Code', '源码')}</span>
            </button>
          </div>
          <Show when={viewMode() === 'preview' && sandboxUrl()}>
            <IconButton icon="eye" label={tr('Expand preview', '全屏放大预览')} onClick={() => setExpanded(true)} />
          </Show>
          <IconButton icon="upload" label={tr('Export file', '导出文件')} onClick={() => void exportHtml()} />
          <button type="button" class="md-code-copy" onClick={() => void copySource()}>
            <Icon name={copied() ? 'check' : 'copy'} />
            <span>{copied() ? tr('Copied', '已复制') : tr('Copy', '复制')}</span>
          </button>
        </div>
      </div>

      <Show when={pendingLink()}>
        {(url) => (
          <div class="artifact-confirm-bar" role="region" aria-label={tr('Confirm external link', '确认打开外部链接')}>
            <span class="artifact-confirm-text">
              {tr('Open external link?', '确认在浏览器打开外部链接？')} <code>{url()}</code>
            </span>
            <div class="artifact-confirm-actions">
              <Action onClick={() => setPendingLink(undefined)}>{tr('Cancel', '取消')}</Action>
              <Action primary onClick={() => void confirmOpenLink()}>
                {tr('Open', '打开')}
              </Action>
            </div>
          </div>
        )}
      </Show>

      <Show when={pendingMessage()}>
        {(msg) => (
          <div class="artifact-confirm-bar" role="region" aria-label={tr('Message from preview', '来自预览页的消息')}>
            <span class="artifact-confirm-text">
              {tr('Preview wants to send:', '预览页请求发送消息：')} “{msg().slice(0, 120)}”
            </span>
            <div class="artifact-confirm-actions">
              <Action onClick={() => setPendingMessage(undefined)}>{tr('Dismiss', '忽略')}</Action>
              <Show when={props.onInsertDraft}>
                <Action onClick={() => confirmPendingMessage(false)}>{tr('Insert draft', '填入输入框')}</Action>
              </Show>
              <Show when={props.onSendMessage}>
                <Action primary onClick={() => confirmPendingMessage(true)}>
                  {tr('Send', '发送')}
                </Action>
              </Show>
            </div>
          </div>
        )}
      </Show>

      <Show
        when={viewMode() === 'preview' && !props.streaming}
        fallback={
          <pre class="md-code-pre">
            <code>{props.html}</code>
          </pre>
        }
      >
        <Show
          when={!loadError()}
          fallback={
            <div class="artifact-fallback">
              <p class="muted">
                {tr(
                  'Preview unavailable (content may exceed 512 KB limit).',
                  '沙箱预览不可用（内容可能超过 512 KB 上限）。',
                )}
              </p>
              <pre class="md-code-pre">
                <code>{props.html.slice(0, 4000)}</code>
              </pre>
            </div>
          }
        >
          <Show when={!expanded() && sandboxUrl()}>
            {(url) => (
              <iframe
                ref={inlineIframeRef}
                class="artifact-iframe"
                title={props.title}
                sandbox="allow-scripts allow-forms"
                referrerpolicy="no-referrer"
                style={{ height: `${height()}px` }}
                src={url()}
                onLoad={() => pushThemeToFrame(inlineIframeRef?.contentWindow)}
              />
            )}
          </Show>
        </Show>
      </Show>

      <Show when={expanded() && sandboxUrl()}>
        {(url) => (
          <Modal title={props.title} class="modal-wide" onClose={() => setExpanded(false)}>
            <iframe
              ref={modalIframeRef}
              class="artifact-iframe artifact-iframe-modal"
              title={props.title}
              sandbox="allow-scripts allow-forms"
              referrerpolicy="no-referrer"
              src={url()}
              onLoad={() => pushThemeToFrame(modalIframeRef?.contentWindow)}
            />
          </Modal>
        )}
      </Show>
    </section>
  );
}
