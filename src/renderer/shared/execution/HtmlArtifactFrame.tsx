import { isThemeAwareSvgMarkup } from '@tidehand/composer-kit';
import type { HtmlAssetSkipReason, SkippedHtmlAssetInfo } from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js';
import { HostFailure, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { useResolvedTheme } from '../../theme/context';
import { buildHtmlArtifactThemeCss, buildHtmlArtifactThemePayload } from '../../theme/rich-bridge';
import { Action, IconButton, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { isStaticSvgMarkup } from './markdown-parser';

const DEFAULT_HEIGHT = 280;
const MIN_HEIGHT = 120;
const MAX_HEIGHT = 720;
const SEND_MESSAGE_COOLDOWN_MS = 1500;
const ARTIFACT_VIEWPORT_ROOT_MARGIN = '400px 0px';

// Shared singleton IntersectionObserver so off-screen HTML artifact cards defer sandbox iframe
// mounting until approaching the viewport while preserving their height placeholder.
let sharedArtifactObserver: IntersectionObserver | undefined;
let sharedArtifactObserverCtor: typeof IntersectionObserver | undefined;
const artifactVisibilityCallbacks = new WeakMap<Element, (near: boolean) => void>();
let artifactObservedCount = 0;

function observeArtifactNearViewport(el: Element, onChange: (near: boolean) => void): () => void {
  if (typeof IntersectionObserver === 'undefined') {
    onChange(true);
    return () => {};
  }
  if (!sharedArtifactObserver || sharedArtifactObserverCtor !== IntersectionObserver) {
    sharedArtifactObserver?.disconnect();
    sharedArtifactObserverCtor = IntersectionObserver;
    sharedArtifactObserver = new IntersectionObserver(
      (entries) => {
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i]!;
          artifactVisibilityCallbacks.get(entry.target)?.(entry.isIntersecting);
        }
      },
      { rootMargin: ARTIFACT_VIEWPORT_ROOT_MARGIN },
    );
    artifactObservedCount = 0;
  }
  const observer = sharedArtifactObserver;
  artifactVisibilityCallbacks.set(el, onChange);
  artifactObservedCount += 1;
  observer.observe(el);
  return () => {
    artifactVisibilityCallbacks.delete(el);
    observer.unobserve?.(el);
    artifactObservedCount = Math.max(0, artifactObservedCount - 1);
    if (artifactObservedCount === 0 && sharedArtifactObserver === observer) {
      observer.disconnect();
      sharedArtifactObserver = undefined;
    }
  };
}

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
  variant?: 'card' | 'stage';
  initialHeight?: number;
  defaultView?: 'preview' | 'code';
  streaming?: boolean;
  /** Optional pre-registered `tidehand-artifact://` URL from direct Project/Workspace registration (avoids multi-MB IPC round-trip). */
  preRegisteredUrl?: string;
  /** Optional error code surfaced by a direct Project/Workspace pre-registration attempt. */
  preRegisteredError?: string;
  /** When true, parent manages sandbox registration lifecycle; never fall back to `artifactSandbox.registerView` while pending. */
  preRegisteredManaged?: boolean;
  /** Local relative assets skipped/missing/blocked during rewriting. */
  skippedAssets?: readonly SkippedHtmlAssetInfo[];
  allowExternalAssets?: boolean;
  blockedExternalCount?: number;
  blockedExternalOrigins?: readonly string[];
  reloadSeq?: number;
  expandSeq?: number;
  onToggleAllowExternalAssets?: (next: boolean) => void;
  onOpenExternal?: () => void;
  onSwitchToSource?: () => void;
  onRetry?: () => void;
  onSendMessage?: (text: string) => void;
  onInsertDraft?: (text: string) => void;
  onNotice?: (text: string) => void;
}) {
  const { t } = usePreferences();
  const { resolved: appearanceResolved, scheme, themeSignature } = useResolvedTheme();
  const isStage = () => props.variant === 'stage';
  const [viewMode, setViewMode] = createSignal<'preview' | 'code'>(props.defaultView ?? 'preview');
  const [userToggledView, setUserToggledView] = createSignal(false);
  const [height, setHeight] = createSignal(
    typeof props.initialHeight === 'number' && Number.isFinite(props.initialHeight)
      ? Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(props.initialHeight)))
      : DEFAULT_HEIGHT,
  );
  const [expanded, setExpanded] = createSignal(false);
  const [localSandboxUrl, setLocalSandboxUrl] = createSignal<string>();
  const [localLoadError, setLocalLoadError] = createSignal<string>();
  const [retrySeq, setRetrySeq] = createSignal(0);
  const [skippedDetailsOpen, setSkippedDetailsOpen] = createSignal(false);
  const [staticSvgError, setStaticSvgError] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [pendingLink, setPendingLink] = createSignal<string>();
  const [pendingMessage, setPendingMessage] = createSignal<string>();
  const [cardEl, setCardEl] = createSignal<HTMLElement | undefined>(undefined);
  const [nearViewport, setNearViewport] = createSignal(typeof IntersectionObserver === 'undefined');
  let inlineIframeRef: HTMLIFrameElement | undefined;
  let modalIframeRef: HTMLIFrameElement | undefined;
  let lastMessagePromptAt = 0;
  let lastExpandSeq = untrack(() => props.expandSeq ?? 0);
  let ownedViewId: string | undefined;

  const sandboxUrl = () => props.preRegisteredUrl ?? localSandboxUrl();
  const loadError = () => props.preRegisteredError ?? localLoadError();

  function releaseOwnedView() {
    if (!ownedViewId) return;
    const idToRelease = ownedViewId;
    ownedViewId = undefined;
    void invoke('artifactSandbox.releaseView', { id: idToRelease }).catch(() => {});
  }

  onCleanup(() => {
    releaseOwnedView();
  });

  createEffect(
    () => props.expandSeq,
    (seq) => {
      if (typeof seq === 'number' && seq > lastExpandSeq) {
        lastExpandSeq = seq;
        if (untrack(sandboxUrl) || untrack(staticSvgDataUrl)) {
          setExpanded(true);
        }
      }
    },
  );

  createEffect(
    () => cardEl(),
    (el) => {
      if (!el) return;
      return observeArtifactNearViewport(el, setNearViewport);
    },
  );

  const useStaticSvgImg = createMemo(() => props.lang === 'svg' && !staticSvgError() && isStaticSvgMarkup(props.html));
  const useLightSvgCanvas = createMemo(
    () => useStaticSvgImg() && scheme() === 'dark' && !isThemeAwareSvgMarkup(props.html),
  );
  const staticSvgDataUrl = createMemo(() => {
    if (!useStaticSvgImg()) return undefined;
    let svg = props.html.trim();
    if (!/\bxmlns\s*=/i.test(svg)) {
      svg = svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
    }
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  });

  const activeIframe = (isExpanded = untrack(expanded)) => (isExpanded ? modalIframeRef : inlineIframeRef);

  function pushThemeToFrame(target?: Window | null) {
    if (!target) return;
    const payload = buildHtmlArtifactThemePayload(untrack(appearanceResolved));
    target.postMessage(
      {
        type: 'artifact/theme-changed',
        colorScheme: payload.colorScheme,
        variables: payload.variables,
      },
      '*',
    );
  }

  // Reset static SVG decode error on updated markup and promote completed static SVGs to preview unless user toggled.
  createEffect(
    () => ({ html: props.html, streaming: props.streaming, lang: props.lang }),
    ({ html, streaming, lang }) => {
      setStaticSvgError(false);
      if (!streaming && lang === 'svg' && !userToggledView() && isStaticSvgMarkup(html)) {
        setViewMode('preview');
      }
    },
  );

  // Register a fresh sandbox view whenever preview mode becomes active (near viewport or expanded)
  // or when `props.html`, `props.allowExternalAssets`, or `props.reloadSeq` changes, and drop the
  // cached URL when unmounting off-screen so re-entry never hits a 404 from the main process's FIFO store.
  // Skips IPC registration when a parent already registered a direct protocol-backed view (`preRegisteredUrl`).
  let registeredKey: string | undefined;
  createEffect(
    () => ({
      html: props.html,
      preRegisteredUrl: props.preRegisteredUrl,
      preRegisteredError: props.preRegisteredError,
      preRegisteredManaged: props.preRegisteredManaged === true,
      allowExternalAssets: props.allowExternalAssets === true,
      reloadSeq: (props.reloadSeq ?? 0) + retrySeq(),
      active:
        (isStage() || viewMode() === 'preview') &&
        !props.streaming &&
        !useStaticSvgImg() &&
        (isStage() || nearViewport() || expanded()),
    }),
    ({ html, preRegisteredUrl, preRegisteredError, preRegisteredManaged, allowExternalAssets, reloadSeq, active }) => {
      if (preRegisteredManaged || preRegisteredUrl || preRegisteredError) {
        registeredKey = undefined;
        releaseOwnedView();
        setLocalSandboxUrl(undefined);
        setLocalLoadError(undefined);
        return;
      }
      if (!active || !html.trim()) {
        registeredKey = undefined;
        releaseOwnedView();
        setLocalSandboxUrl(undefined);
        return;
      }
      const nextKey = `${allowExternalAssets ? '1' : '0'}:${reloadSeq}:${html}`;
      if (registeredKey === nextKey && untrack(localSandboxUrl)) {
        return;
      }
      let cancelled = false;
      registeredKey = undefined;
      releaseOwnedView();
      setLocalSandboxUrl(undefined);
      setLocalLoadError(undefined);
      const initialCss = buildHtmlArtifactThemeCss(untrack(appearanceResolved));
      void invoke<{ id: string; url: string }>('artifactSandbox.registerView', {
        html,
        themeCss: initialCss,
        ...(allowExternalAssets ? { allowExternalAssets: true } : {}),
      })
        .then((res) => {
          if (cancelled) {
            void invoke('artifactSandbox.releaseView', { id: res.id }).catch(() => {});
            return;
          }
          registeredKey = nextKey;
          ownedViewId = res.id;
          setLocalSandboxUrl(res.url);
        })
        .catch((err) => {
          if (!cancelled) {
            registeredKey = undefined;
            setLocalSandboxUrl(undefined);
            const code =
              err instanceof HostFailure
                ? err.code
                : err instanceof Error && err.message
                  ? err.message
                  : 'ARTIFACT_UNAVAILABLE';
            setLocalLoadError(code);
          }
        });
      return () => {
        cancelled = true;
      };
    },
  );

  // Push live theme changes across all 5 presets, 6 accents, and Light/Dark modes without reloading the iframe.
  createEffect(
    () => ({ sig: themeSignature(), url: sandboxUrl(), mode: viewMode(), exp: expanded() }),
    ({ url, mode, exp }) => {
      if (!url || mode !== 'preview') return;
      pushThemeToFrame(activeIframe(exp)?.contentWindow);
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
        props.onNotice?.(t('desktop.execution.exported', { stem, ext }));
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
      props.onNotice?.(t('desktop.execution.unableToOpenExternalLink'));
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

  const skippedAssets = () => props.skippedAssets ?? [];
  const showSkippedRail = () => skippedAssets().length > 0;

  function skipReasonLabel(reason: HtmlAssetSkipReason): string {
    switch (reason) {
      case 'missing':
        return t('desktop.projects.htmlLocalAssetReasonMissing');
      case 'too_large':
        return t('desktop.projects.htmlLocalAssetReasonTooLarge');
      case 'budget_exceeded':
        return t('desktop.projects.htmlLocalAssetReasonBudget');
      case 'blocked_path':
        return t('desktop.projects.htmlLocalAssetReasonBlocked');
      case 'unsupported_type':
        return t('desktop.projects.htmlLocalAssetReasonUnsupported');
    }
  }

  function formatAssetBytes(bytes?: number): string {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }

  const isTooLargeError = createMemo(() => {
    const code = loadError();
    return Boolean(code && /ARTIFACT_TOO_LARGE|FILE_TOO_LARGE/i.test(code));
  });

  function handleRetry() {
    if (props.onRetry) {
      props.onRetry();
    } else {
      setLocalLoadError(undefined);
      setRetrySeq((n) => n + 1);
    }
  }

  function handleSwitchToSource() {
    if (props.onSwitchToSource) {
      props.onSwitchToSource();
    } else {
      setUserToggledView(true);
      setViewMode('code');
    }
  }

  const externalCount = () => props.blockedExternalCount ?? 0;
  const externalOriginsLabel = createMemo(() => {
    const list = props.blockedExternalOrigins ?? [];
    if (list.length === 0) return '';
    const head = list.slice(0, 3).join(', ');
    return list.length > 3 ? `${head} +${list.length - 3}` : head;
  });
  const showExternalRail = () => externalCount() > 0 || props.allowExternalAssets === true;

  const renderConfirmBars = () => (
    <>
      <Show when={pendingLink()}>
        {(url) => (
          <div class="artifact-confirm-bar" role="region" aria-label={t('desktop.execution.confirmExternalLink')}>
            <span class="artifact-confirm-text">
              {t('desktop.execution.openExternalLink')} <code>{url()}</code>
            </span>
            <div class="artifact-confirm-actions">
              <Action onClick={() => setPendingLink(undefined)}>{t('common.action.cancel')}</Action>
              <Action primary onClick={() => void confirmOpenLink()}>
                {t('common.action.open')}
              </Action>
            </div>
          </div>
        )}
      </Show>

      <Show when={pendingMessage()}>
        {(msg) => (
          <div class="artifact-confirm-bar" role="region" aria-label={t('desktop.execution.messageFromPreview')}>
            <span class="artifact-confirm-text">
              {t('desktop.execution.previewWantsToSend')} “{msg().slice(0, 120)}”
            </span>
            <div class="artifact-confirm-actions">
              <Action onClick={() => setPendingMessage(undefined)}>{t('desktop.execution.dismiss')}</Action>
              <Show when={props.onInsertDraft}>
                <Action onClick={() => confirmPendingMessage(false)}>{t('desktop.execution.insertDraft')}</Action>
              </Show>
              <Show when={props.onSendMessage}>
                <Action primary onClick={() => confirmPendingMessage(true)}>
                  {t('common.action.send')}
                </Action>
              </Show>
            </div>
          </div>
        )}
      </Show>
    </>
  );

  return (
    <section ref={setCardEl} class={['artifact-card', { 'is-stage': isStage() }]} aria-label={props.title}>
      <Show when={!isStage()}>
        <div class="artifact-head">
          <span class="artifact-title">
            <Icon name="sparkles" />
            <strong>{props.title}</strong>
            <span class="artifact-badge">{props.lang === 'svg' ? 'SVG' : t('desktop.execution.htmlSandbox')}</span>
          </span>
          <div class="artifact-actions">
            <div class="artifact-mode-group" role="group" aria-label={t('desktop.execution.viewMode')}>
              <button
                type="button"
                class="md-code-copy"
                aria-pressed={viewMode() === 'preview' ? 'true' : 'false'}
                disabled={props.streaming}
                onClick={() => {
                  setUserToggledView(true);
                  setViewMode('preview');
                }}
              >
                <span>{t('common.action.preview')}</span>
              </button>
              <button
                type="button"
                class="md-code-copy"
                aria-pressed={viewMode() === 'code' ? 'true' : 'false'}
                onClick={() => {
                  setUserToggledView(true);
                  setViewMode('code');
                }}
              >
                <span>{t('desktop.execution.code')}</span>
              </button>
            </div>
            <Show when={viewMode() === 'preview' && (sandboxUrl() || staticSvgDataUrl())}>
              <IconButton icon="eye" label={t('desktop.execution.expandPreview')} onClick={() => setExpanded(true)} />
            </Show>
            <IconButton icon="upload" label={t('desktop.execution.exportFile')} onClick={() => void exportHtml()} />
            <button type="button" class="md-code-copy" onClick={() => void copySource()}>
              <Icon name={copied() ? 'check' : 'copy'} />
              <span>{copied() ? t('common.action.copied') : t('common.action.copy')}</span>
            </button>
          </div>
        </div>
      </Show>

      <Show when={showExternalRail()}>
        <div class={['artifact-external-rail', { 'is-active': props.allowExternalAssets === true }]} role="status">
          <span class="artifact-external-copy">
            <Icon name={props.allowExternalAssets ? 'globe' : 'shield'} size="xs" />
            <span>
              {props.allowExternalAssets
                ? t('desktop.projects.htmlExternalAssetsEnabled')
                : externalOriginsLabel()
                  ? t('desktop.projects.htmlExternalAssetsBlockedWithOrigins', {
                      count: externalCount(),
                      origins: externalOriginsLabel(),
                    })
                  : t('desktop.projects.htmlExternalAssetsBlocked', { count: externalCount() })}
            </span>
          </span>
          <div class="artifact-external-actions">
            <Show when={props.onToggleAllowExternalAssets}>
              <button
                type="button"
                class="artifact-external-btn"
                onClick={() => props.onToggleAllowExternalAssets?.(!(props.allowExternalAssets === true))}
              >
                {props.allowExternalAssets
                  ? t('desktop.projects.htmlRevertOfflineSandbox')
                  : t('desktop.projects.htmlAllowExternalAssets')}
              </button>
            </Show>
            <Show when={props.onOpenExternal}>
              <button type="button" class="artifact-external-btn" onClick={() => props.onOpenExternal?.()}>
                <Icon name="arrowUpRight" size="xs" />
                <span>{t('desktop.projects.htmlOpenInBrowser')}</span>
              </button>
            </Show>
          </div>
        </div>
      </Show>

      <Show when={showSkippedRail()}>
        <div class="artifact-local-rail" role="status">
          <div class="artifact-local-rail-head">
            <span class="artifact-external-copy">
              <Icon name="alertCircle" size="xs" />
              <span>{t('desktop.projects.htmlLocalAssetsSkipped', { count: skippedAssets().length })}</span>
            </span>
            <div class="artifact-external-actions">
              <button
                type="button"
                class="artifact-external-btn"
                onClick={() => setSkippedDetailsOpen((open) => !open)}
              >
                {skippedDetailsOpen()
                  ? t('desktop.projects.htmlLocalAssetsHideDetails')
                  : t('desktop.projects.htmlLocalAssetsShowDetails')}
              </button>
              <Show when={props.onOpenExternal}>
                <button type="button" class="artifact-external-btn" onClick={() => props.onOpenExternal?.()}>
                  <Icon name="arrowUpRight" size="xs" />
                  <span>{t('desktop.projects.htmlOpenInBrowser')}</span>
                </button>
              </Show>
            </div>
          </div>
          <Show when={skippedDetailsOpen()}>
            <ul class="artifact-local-rail-list">
              <For each={skippedAssets()}>
                {(item) => (
                  <li>
                    <code>{item.href}</code>
                    <span class="artifact-local-rail-reason">
                      {skipReasonLabel(item.reason)}
                      {item.bytes ? ` · ${formatAssetBytes(item.bytes)}` : ''}
                    </span>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </div>
      </Show>

      <Show when={!expanded()}>{renderConfirmBars()}</Show>

      <Show
        when={(isStage() || viewMode() === 'preview') && !props.streaming}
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
              <div class="artifact-error-card" role="alert">
                <Icon name="alertCircle" size="sm" />
                <div class="artifact-error-copy">
                  <strong>
                    {isTooLargeError()
                      ? t('desktop.execution.previewUnavailableTooLarge', { maxSize: '4 MiB' })
                      : t('desktop.execution.previewUnavailableWithCode', {
                          code: loadError() ?? 'ARTIFACT_UNAVAILABLE',
                        })}
                  </strong>
                  <div class="artifact-error-actions">
                    <Show when={props.onOpenExternal}>
                      <button type="button" class="artifact-error-cta" onClick={() => props.onOpenExternal?.()}>
                        <Icon name="arrowUpRight" size="xs" />
                        <span>{t('desktop.projects.htmlOpenInBrowser')}</span>
                      </button>
                    </Show>
                    <Show when={props.onSwitchToSource || !isStage()}>
                      <button type="button" class="artifact-external-btn" onClick={handleSwitchToSource}>
                        {t('desktop.execution.previewViewSource')}
                      </button>
                    </Show>
                    <button type="button" class="artifact-external-btn" onClick={handleRetry}>
                      {t('desktop.execution.previewRetry')}
                    </button>
                  </div>
                </div>
              </div>
              <Show when={props.html.trim().length > 0}>
                <pre class="md-code-pre">
                  <code>{props.html.slice(0, 4000)}</code>
                </pre>
              </Show>
            </div>
          }
        >
          <Show
            when={!useStaticSvgImg()}
            fallback={
              <Show when={!expanded() && staticSvgDataUrl()}>
                {(src) => (
                  <div class={['artifact-static-svg-stage', { 'is-light-canvas': useLightSvgCanvas() }]}>
                    <img
                      src={src()}
                      alt={props.title}
                      class="artifact-static-svg-img"
                      loading="lazy"
                      decoding="async"
                      onError={() => setStaticSvgError(true)}
                    />
                  </div>
                )}
              </Show>
            }
          >
            <Show
              when={!expanded() && (isStage() || nearViewport()) && sandboxUrl()}
              fallback={
                <Show when={!expanded()}>
                  <div
                    class={['artifact-iframe-placeholder', { 'is-stage': isStage() }]}
                    style={isStage() ? undefined : { height: `${height()}px` }}
                    aria-hidden="true"
                  />
                </Show>
              }
            >
              {(url) => (
                <iframe
                  ref={inlineIframeRef}
                  class={['artifact-iframe', { 'is-stage': isStage() }]}
                  title={props.title}
                  sandbox="allow-scripts allow-forms"
                  referrerpolicy="no-referrer"
                  style={isStage() ? undefined : { height: `${height()}px` }}
                  src={url()}
                  onLoad={() => pushThemeToFrame(inlineIframeRef?.contentWindow)}
                />
              )}
            </Show>
          </Show>
        </Show>
      </Show>

      <Show when={expanded() && (staticSvgDataUrl() || sandboxUrl())}>
        <Modal title={props.title} class="modal-wide artifact-expand-modal" onClose={() => setExpanded(false)}>
          {renderConfirmBars()}
          <Show
            when={!useStaticSvgImg()}
            fallback={
              <div class={['artifact-static-svg-stage is-modal', { 'is-light-canvas': useLightSvgCanvas() }]}>
                <img
                  src={staticSvgDataUrl()}
                  alt={props.title}
                  class="artifact-static-svg-img"
                  onError={() => setStaticSvgError(true)}
                />
              </div>
            }
          >
            <iframe
              ref={modalIframeRef}
              class="artifact-iframe artifact-iframe-modal"
              title={props.title}
              sandbox="allow-scripts allow-forms"
              referrerpolicy="no-referrer"
              src={sandboxUrl()}
              onLoad={() => pushThemeToFrame(modalIframeRef?.contentWindow)}
            />
          </Show>
        </Modal>
      </Show>
    </section>
  );
}
