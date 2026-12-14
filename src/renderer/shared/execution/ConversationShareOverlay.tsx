import {
  buildConversationShareFilename,
  buildConversationShareHtml,
  renderMentionDisplayText,
} from '@tidehand/composer-kit';
import { type Accessor, createEffect, createMemo, createSignal, onCleanup, Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { createKeyedEffect } from '../../ui/reactivity';
import {
  buildDesktopShareCardMessages,
  copyPngBlobToClipboard,
  type DesktopShareableMessage,
  type DesktopSharePngResult,
  detectCurrentDesktopColorMode,
  downloadPngBlob,
  renderShareHtmlToPngBlob,
  resolveDesktopShareThemeColors,
  toggleDesktopShareId,
  toggleDesktopShareSelectAll,
} from './conversationShareExport';
import './conversation-share.css';

const DESKTOP_SHARE_CARD_WIDTH = 560;

export interface DesktopConversationShareController {
  selectMode: Accessor<boolean>;
  selectedIds: Accessor<string[]>;
  selectedSet: Accessor<ReadonlySet<string>>;
  selectedCount: Accessor<number>;
  allSelected: Accessor<boolean>;
  previewOpen: Accessor<boolean>;
  previewTheme: Accessor<'light' | 'dark'>;
  previewLoading: Accessor<boolean>;
  previewError: Accessor<string | undefined>;
  previewResult: Accessor<DesktopSharePngResult | undefined>;
  copiedImage: Accessor<boolean>;
  shareText: (rawText: string) => void;
  startLongImage: (initialMessageId: string) => void;
  toggleMessage: (id: string) => void;
  toggleSelectAll: () => void;
  cancelSelection: () => void;
  openPreview: () => void;
  closePreview: () => void;
  setPreviewTheme: (mode: 'light' | 'dark') => void;
  copyPreviewImage: () => void;
  savePreviewPng: () => void;
}

export function createDesktopConversationShare(options: {
  messages: Accessor<readonly DesktopShareableMessage[]>;
  conversationTitle: Accessor<string | undefined>;
  resetKey: Accessor<string | undefined>;
  onNotice?: (text: string) => void;
}): DesktopConversationShareController {
  const { t } = usePreferences();
  const [selectMode, setSelectMode] = createSignal(false);
  const [selectedIds, setSelectedIds] = createSignal<string[]>([]);
  const [previewOpen, setPreviewOpen] = createSignal(false);
  const [previewTheme, setPreviewThemeSignal] = createSignal<'light' | 'dark'>('light');
  const [previewLoading, setPreviewLoading] = createSignal(false);
  const [previewError, setPreviewError] = createSignal<string | undefined>(undefined);
  const [previewResult, setPreviewResult] = createSignal<DesktopSharePngResult | undefined>(undefined);
  const [copiedImage, setCopiedImage] = createSignal(false);
  let renderSeq = 0;
  let activeAbort: AbortController | undefined;

  const abortActiveRender = () => {
    renderSeq += 1;
    activeAbort?.abort();
    activeAbort = undefined;
  };

  onCleanup(abortActiveRender);

  createKeyedEffect(options.resetKey, () => {
    abortActiveRender();
    setSelectMode(false);
    setSelectedIds([]);
    setPreviewOpen(false);
    setPreviewLoading(false);
    setPreviewResult(undefined);
    setPreviewError(undefined);
    setCopiedImage(false);
  });

  const allShareableIds = createMemo(() => options.messages().map((m) => m.id));
  const selectedSet = createMemo<ReadonlySet<string>>(() => new Set(selectedIds()));
  const selectedCount = createMemo(() => selectedIds().length);
  const allSelected = createMemo(() => {
    const all = allShareableIds();
    const set = selectedSet();
    return all.length > 0 && all.every((id) => set.has(id));
  });

  function shareText(rawText: string) {
    const clean = renderMentionDisplayText(rawText).trim();
    if (!clean) return;
    void navigator.clipboard
      .writeText(clean)
      .then(() => {
        options.onNotice?.(t('common.share.textCopied'));
      })
      .catch(() => {
        // Best-effort clipboard write.
      });
  }

  function startLongImage(initialMessageId: string) {
    setSelectMode(true);
    setSelectedIds([initialMessageId]);
  }

  function toggleMessage(id: string) {
    setSelectedIds((prev) => toggleDesktopShareId(prev, id));
  }

  function toggleSelectAll() {
    setSelectedIds((prev) => toggleDesktopShareSelectAll(prev, allShareableIds()));
  }

  function cancelSelection() {
    setSelectMode(false);
    setSelectedIds([]);
  }

  async function renderPreview(mode: 'light' | 'dark') {
    const idSet = selectedSet();
    const chosen = options.messages().filter((m) => idSet.has(m.id));
    if (chosen.length === 0) return;

    abortActiveRender();
    const seq = renderSeq;
    const abortController = new AbortController();
    activeAbort = abortController;
    setPreviewLoading(true);
    setPreviewError(undefined);
    setCopiedImage(false);

    try {
      const cardMessages = await buildDesktopShareCardMessages(chosen);
      if (seq !== renderSeq || abortController.signal.aborted) return;
      const html = buildConversationShareHtml({
        selectedMessages: cardMessages,
        allShareableIds: allShareableIds(),
        colors: resolveDesktopShareThemeColors(mode),
        width: DESKTOP_SHARE_CARD_WIDTH,
        brandName: t('common.appName'),
        conversationTitle: options.conversationTitle(),
      });
      const result = await renderShareHtmlToPngBlob(html, DESKTOP_SHARE_CARD_WIDTH, 2, abortController.signal, mode);
      if (seq !== renderSeq || abortController.signal.aborted) return;
      setPreviewResult(result);
    } catch (err) {
      if (seq !== renderSeq || abortController.signal.aborted) return;
      const code = err instanceof Error ? err.message : '';
      if (code === 'SHARE_EXPORT_ABORTED') return;
      console.warn('[conversation-share] desktop export failed:', code || 'UNKNOWN', err);
      setPreviewResult(undefined);
      setPreviewError(code === 'SHARE_CONTENT_TOO_LARGE' ? t('common.share.tooLarge') : t('common.share.failed'));
    } finally {
      if (seq === renderSeq) {
        if (activeAbort === abortController) activeAbort = undefined;
        setPreviewLoading(false);
      }
    }
  }

  function openPreview() {
    const idSet = selectedSet();
    if (!options.messages().some((m) => idSet.has(m.id))) return;
    const initialMode = detectCurrentDesktopColorMode();
    setPreviewThemeSignal(initialMode);
    setPreviewOpen(true);
    void renderPreview(initialMode);
  }

  function closePreview() {
    abortActiveRender();
    setPreviewOpen(false);
    setPreviewLoading(false);
    setPreviewError(undefined);
    setPreviewResult(undefined);
    setCopiedImage(false);
  }

  function setPreviewTheme(mode: 'light' | 'dark') {
    if (previewTheme() === mode) return;
    setPreviewThemeSignal(mode);
    if (previewOpen()) {
      void renderPreview(mode);
    }
  }

  function copyPreviewImage() {
    const res = previewResult();
    if (!res) return;
    void copyPngBlobToClipboard(res.blob)
      .then(() => {
        setCopiedImage(true);
        options.onNotice?.(t('common.share.imageCopied'));
        setTimeout(() => setCopiedImage(false), 1_600);
      })
      .catch(() => {
        options.onNotice?.(t('common.share.failed'));
      });
  }

  function savePreviewPng() {
    const res = previewResult();
    if (!res) return;
    const filename = buildConversationShareFilename('tidehand-chat');
    downloadPngBlob(res.blob, filename);
    options.onNotice?.(t('common.share.imageSaved'));
    closePreview();
    cancelSelection();
  }

  return {
    selectMode,
    selectedIds,
    selectedSet,
    selectedCount,
    allSelected,
    previewOpen,
    previewTheme,
    previewLoading,
    previewError,
    previewResult,
    copiedImage,
    shareText,
    startLongImage,
    toggleMessage,
    toggleSelectAll,
    cancelSelection,
    openPreview,
    closePreview,
    setPreviewTheme,
    copyPreviewImage,
    savePreviewPng,
  };
}

/**
 * Compact hover-action Share trigger with a two-choice popover (`Share text` / `Share as long image`).
 */
export function MessageSharePopoverButton(props: {
  alignEnd?: boolean;
  onOpenChange?: (open: boolean) => void;
  onShareText: () => void;
  onShareLongImage: () => void;
}) {
  const { t } = usePreferences();
  const [open, setOpen] = createSignal(false);
  let wrapRef: HTMLDivElement | undefined;

  const setMenuOpen = (next: boolean) => {
    setOpen(next);
    props.onOpenChange?.(next);
  };

  createEffect(open, (isOpen) => {
    if (!isOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (wrapRef && !wrapRef.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  });

  return (
    <div ref={wrapRef} class="msg-share-wrap">
      <button
        type="button"
        class="msg-action-btn"
        aria-expanded={open() ? 'true' : 'false'}
        aria-haspopup="menu"
        title={t('common.action.share')}
        onClick={() => setMenuOpen(!open())}
      >
        <Icon name="share" size="md" />
      </button>
      <Show when={open()}>
        <div role="menu" class={['action-popover msg-share-menu', { 'msg-share-menu-end': Boolean(props.alignEnd) }]}>
          <button
            type="button"
            role="menuitem"
            class="msg-share-item"
            onClick={() => {
              setMenuOpen(false);
              props.onShareText();
            }}
          >
            <span class="msg-share-item-icon">
              <Icon name="file" size="sm" />
            </span>
            <span class="msg-share-item-copy">
              <span class="msg-share-item-title">{t('common.share.text')}</span>
              <span class="msg-share-item-desc">{t('common.share.textDesc')}</span>
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="msg-share-item"
            onClick={() => {
              setMenuOpen(false);
              props.onShareLongImage();
            }}
          >
            <span class="msg-share-item-icon">
              <Icon name="image" size="sm" />
            </span>
            <span class="msg-share-item-copy">
              <span class="msg-share-item-title">{t('common.share.longImage')}</span>
              <span class="msg-share-item-desc">{t('common.share.longImageDesc')}</span>
            </span>
          </button>
        </div>
      </Show>
    </div>
  );
}

/**
 * Calm L3 floating selection bar rendered in the workspace footer while selecting
 * messages for long-image export.
 */
export function DesktopShareSelectionBar(props: { controller: DesktopConversationShareController }) {
  const { t } = usePreferences();

  return (
    <div class="share-selection-bar" role="region" aria-label={t('common.share.selectTitle')}>
      <div class="share-selection-bar-left">
        <button
          type="button"
          class="msg-action-btn"
          title={t('common.action.cancel')}
          aria-label={t('common.action.cancel')}
          onClick={props.controller.cancelSelection}
        >
          <Icon name="close" size="sm" />
        </button>
        <span class="share-selection-count">
          {t('common.share.selectedCount', { count: props.controller.selectedCount() })}
        </span>
        <button type="button" class="share-selection-link" onClick={props.controller.toggleSelectAll}>
          {props.controller.allSelected() ? t('common.action.clear') : t('common.action.selectAll')}
        </button>
      </div>
      <div class="share-selection-bar-right">
        <button
          type="button"
          class="share-primary-cta"
          disabled={props.controller.selectedCount() === 0}
          onClick={props.controller.openPreview}
        >
          <Icon name="image" size="sm" />
          <span>{t('common.share.generateImage')}</span>
        </button>
      </div>
    </div>
  );
}

/**
 * Preview modal for the generated 2x conversation PNG with Light/Dark appearance toggle,
 * one-click clipboard copy, and Save PNG download.
 */
export function ConversationSharePreviewModal(props: { controller: DesktopConversationShareController }) {
  const { t } = usePreferences();

  return (
    <Show when={props.controller.previewOpen()}>
      <Modal title={t('common.share.previewTitle')} class="share-preview-modal" onClose={props.controller.closePreview}>
        <div class="share-preview-shell">
          <div class="share-preview-toolbar">
            <span class="share-preview-meta">
              {t('common.share.selectedCount', { count: props.controller.selectedCount() })}
            </span>
            <div class="share-theme-segmented" role="group">
              <button
                type="button"
                class={['share-theme-seg-btn', { 'is-active': props.controller.previewTheme() === 'light' }]}
                onClick={() => props.controller.setPreviewTheme('light')}
              >
                <Icon name="sun" size="xs" />
                <span>{t('common.share.themeLight')}</span>
              </button>
              <button
                type="button"
                class={['share-theme-seg-btn', { 'is-active': props.controller.previewTheme() === 'dark' }]}
                onClick={() => props.controller.setPreviewTheme('dark')}
              >
                <Icon name="moon" size="xs" />
                <span>{t('common.share.themeDark')}</span>
              </button>
            </div>
          </div>

          <div class="share-preview-stage">
            <Show
              when={!props.controller.previewLoading()}
              fallback={<div class="share-preview-status">{t('common.share.generating')}</div>}
            >
              <Show
                when={!props.controller.previewError()}
                fallback={<div class="share-preview-status is-error">{props.controller.previewError()}</div>}
              >
                <Show when={props.controller.previewResult()}>
                  {(res) => <img class="share-preview-img" src={res().dataUrl} alt={t('common.share.previewTitle')} />}
                </Show>
              </Show>
            </Show>
          </div>

          <div class="share-preview-footer">
            <button
              type="button"
              class="share-secondary-cta"
              disabled={props.controller.previewLoading() || !props.controller.previewResult()}
              onClick={props.controller.savePreviewPng}
            >
              <Icon name="download" size="sm" />
              <span>{t('common.share.savePng')}</span>
            </button>
            <button
              type="button"
              class="share-primary-cta"
              disabled={props.controller.previewLoading() || !props.controller.previewResult()}
              onClick={props.controller.copyPreviewImage}
            >
              <Icon name={props.controller.copiedImage() ? 'check' : 'copy'} size="sm" />
              <span>{props.controller.copiedImage() ? t('common.action.copied') : t('common.share.copyImage')}</span>
            </button>
          </div>
        </div>
      </Modal>
    </Show>
  );
}
