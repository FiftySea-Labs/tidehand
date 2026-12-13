import {
  type AvatarEntityKind,
  type AvatarImageMimeType,
  type AvatarStyleId,
  avatarPresetStyle,
  type EntityAvatarConfig,
  shufflePreset,
  isSingleGrapheme,
  presetAvatar,
  resolveDefaultBotAvatar,
  resolveDefaultFlowAvatar,
} from '@tidehand/avatar-kit';
import type { JSX } from '@solidjs/web';
import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch, untrack } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { PresetBrowser } from './PresetBrowser';
import { Icon } from '../../ui/icons';
import { EntityAvatar } from './EntityAvatar';
import { loadAvatarImageFile, uploadCroppedAvatar } from './avatar-upload';

type PickerTab = 'presets' | 'emoji' | 'photo';

const CURATED_BOT_EMOJIS = [
  '🤖',
  '🦊',
  '🐙',
  '🦉',
  '🐝',
  '🐳',
  '🧠',
  '⚡',
  '🧭',
  '🔭',
  '🧪',
  '🛠️',
  '📚',
  '✍️',
  '🎯',
  '🌿',
  '🔥',
  '🌊',
] as const;

const CURATED_FLOW_EMOJIS = [
  '⚡',
  '🔁',
  '📥',
  '📤',
  '📊',
  '🧪',
  '🚀',
  '🛡️',
  '🔔',
  '🧹',
  '🔍',
  '📦',
  '🗂️',
  '🧾',
  '🌐',
  '⏱️',
  '🧠',
  '✅',
] as const;

function initialTabFor(config: EntityAvatarConfig): PickerTab {
  if (config.kind === 'image') return 'photo';
  if (config.kind === 'emoji' || config.kind === 'initials') return 'emoji';
  return 'presets';
}

export function AvatarPicker(props: {
  entity: AvatarEntityKind;
  entityId: string;
  name?: string;
  value: EntityAvatarConfig;
  onChange: (next: EntityAvatarConfig) => void;
  disabled?: boolean;
}) {
  const { t } = usePreferences();
  const initialValue = untrack(() => props.value);
  const [tab, setTab] = createSignal<PickerTab>(initialTabFor(initialValue));
  const [style, setStyle] = createSignal<AvatarStyleId>(avatarPresetStyle(initialValue));
  const [emojiInput, setEmojiInput] = createSignal(initialValue.kind === 'emoji' ? initialValue.emoji : '');
  const [pendingImg, setPendingImg] = createSignal<{ image: HTMLImageElement; previewUrl: string } | undefined>();
  const [zoom, setZoom] = createSignal(1);
  const [offsetX, setOffsetX] = createSignal(0);
  const [offsetY, setOffsetY] = createSignal(0);
  const [uploading, setUploading] = createSignal(false);
  const [errorText, setErrorText] = createSignal<string | undefined>();
  let fileInputRef: HTMLInputElement | undefined;
  let dragStart: { x: number; y: number; ox: number; oy: number } | undefined;

  createEffect(
    () => (props.value.kind === 'emoji' ? props.value.emoji : undefined),
    (emoji) => {
      if (emoji) setEmojiInput(emoji);
    },
  );

  createEffect(
    () => (props.value.kind === 'preset' ? props.value.id : undefined),
    (presetId) => {
      if (presetId) setStyle(avatarPresetStyle(presetId));
    },
  );

  onCleanup(() => {
    const current = pendingImg();
    if (current) URL.revokeObjectURL(current.previewUrl);
  });

  const tabs = createMemo<Array<{ id: PickerTab; label: string }>>(() => [
    { id: 'presets', label: t('common.avatar.tab.presets') },
    { id: 'emoji', label: t('common.avatar.tab.emoji') },
    { id: 'photo', label: t('common.avatar.tab.photo') },
  ]);

  const curatedEmojis = () => (props.entity === 'bot' ? CURATED_BOT_EMOJIS : CURATED_FLOW_EMOJIS);
  const selected = () => (props.value.kind === 'preset' ? props.value.id : undefined);

  function pickPreset(id: string) {
    if (props.disabled || uploading()) return;
    clearPendingCrop();
    setTab('presets');
    props.onChange(presetAvatar(id));
  }

  function selectEmoji(raw: string) {
    if (props.disabled) return;
    const trimmed = raw.trim();
    if (!isSingleGrapheme(trimmed)) return;
    setEmojiInput(trimmed);
    props.onChange({ kind: 'emoji', version: 2, emoji: trimmed, tone: props.value.tone });
  }

  function selectInitials() {
    if (props.disabled) return;
    props.onChange({ kind: 'initials', version: 2, tone: props.value.tone });
  }

  function handleShuffle() {
    if (props.disabled) return;
    pickPreset(shufflePreset(props.entity, props.value, style()).id);
  }

  function handleReset() {
    if (props.disabled) return;
    clearPendingCrop();
    const fallback =
      props.entity === 'flow' ? resolveDefaultFlowAvatar(props.entityId) : resolveDefaultBotAvatar(props.entityId);
    setTab(initialTabFor(fallback));
    setStyle(avatarPresetStyle(fallback));
    props.onChange(fallback);
  }

  function clearPendingCrop() {
    const current = pendingImg();
    if (current) URL.revokeObjectURL(current.previewUrl);
    setPendingImg(undefined);
    setZoom(1);
    setOffsetX(0);
    setOffsetY(0);
    setErrorText(undefined);
  }

  async function handleFileSelected(file: File | undefined) {
    if (!file || props.disabled) return;
    setErrorText(undefined);
    try {
      const image = await loadAvatarImageFile(file);
      clearPendingCrop();
      const previewUrl = URL.createObjectURL(file);
      setPendingImg({ image, previewUrl });
      setZoom(1);
      setOffsetX(0);
      setOffsetY(0);
    } catch {
      setErrorText(t('common.avatar.photoLoadFailed'));
    }
  }

  async function handleApplyCrop() {
    const pending = pendingImg();
    if (!pending || uploading() || props.disabled) return;
    setUploading(true);
    setErrorText(undefined);
    try {
      const uploaded = await uploadCroppedAvatar(pending.image, {
        zoom: zoom(),
        offsetX: offsetX(),
        offsetY: offsetY(),
      });
      clearPendingCrop();
      const mimeType: AvatarImageMimeType =
        uploaded.mimeType === 'image/png' || uploaded.mimeType === 'image/jpeg' ? uploaded.mimeType : 'image/webp';
      props.onChange({
        kind: 'image',
        version: 2,
        assetId: uploaded.assetId,
        mimeType,
        tone: props.value.tone,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg === 'AVATAR_TOO_LARGE') {
        setErrorText(t('common.avatar.photoTooLarge'));
      } else {
        setErrorText(t('common.avatar.photoLoadFailed'));
      }
    } finally {
      setUploading(false);
    }
  }

  function handleCropPointerDown(e: PointerEvent) {
    if (!pendingImg()) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    dragStart = { x: e.clientX, y: e.clientY, ox: offsetX(), oy: offsetY() };
  }

  function handleCropPointerMove(e: PointerEvent) {
    if (!dragStart) return;
    const dx = (e.clientX - dragStart.x) / 64;
    const dy = (e.clientY - dragStart.y) / 64;
    setOffsetX(Math.max(-1, Math.min(1, dragStart.ox + dx)));
    setOffsetY(Math.max(-1, Math.min(1, dragStart.oy + dy)));
  }

  function handleCropPointerUp() {
    dragStart = undefined;
  }

  const cropImageStyle = createMemo<JSX.CSSProperties>(() => {
    const pending = pendingImg();
    if (!pending) return {};
    const nw = pending.image.naturalWidth;
    const nh = pending.image.naturalHeight;
    const stage = 144;
    const baseScale = Math.max(stage / nw, stage / nh);
    const drawW = nw * baseScale * zoom();
    const drawH = nh * baseScale * zoom();
    const maxPanX = Math.max(0, (drawW - stage) / 2);
    const maxPanY = Math.max(0, (drawH - stage) / 2);
    const left = (stage - drawW) / 2 + offsetX() * maxPanX;
    const top = (stage - drawH) / 2 + offsetY() * maxPanY;
    return {
      width: `${drawW}px`,
      height: `${drawH}px`,
      left: `${left}px`,
      top: `${top}px`,
    };
  });

  return (
    <div class="avatar-picker">
      <div class="avatar-picker-header">
        <EntityAvatar
          entity={props.entity}
          config={props.value}
          name={props.name}
          size="lg"
          seed={props.entityId}
          alive
          hoverWake
          pokeable
        />
        <div class="avatar-picker-actions">
          <button
            type="button"
            class="avatar-picker-pill"
            disabled={props.disabled || uploading()}
            onClick={handleShuffle}
          >
            <Icon name="sparkles" />
            <span>{t('common.avatar.shuffle')}</span>
          </button>
          <button
            type="button"
            class="avatar-picker-pill"
            disabled={props.disabled || uploading()}
            onClick={handleReset}
          >
            <Icon name="refresh" />
            <span>{t('common.avatar.reset')}</span>
          </button>
        </div>
      </div>

      <div class="avatar-picker-tabs" role="tablist" aria-label={t('common.avatar.title')}>
        <For each={tabs()}>
          {(item) => (
            <button
              type="button"
              role="tab"
              class={['avatar-picker-tab', { 'is-active': tab() === item.id }]}
              aria-selected={tab() === item.id ? 'true' : 'false'}
              disabled={uploading()}
              onClick={() => setTab(item.id)}
            >
              {item.label}
            </button>
          )}
        </For>
      </div>

      <div class="avatar-picker-panel">
        <Switch>
          <Match when={tab() === 'presets'}>
            <PresetBrowser
              entity={props.entity}
              style={style()}
              onStyleChange={setStyle}
              selected={selected()}
              disabled={props.disabled}
              onPick={pickPreset}
            />
          </Match>

          <Match when={tab() === 'emoji'}>
            <div class="avatar-picker-emoji-bar">
              <input
                type="text"
                class="avatar-picker-emoji-input"
                value={emojiInput()}
                aria-label={t('common.avatar.emojiPlaceholder')}
                placeholder={t('common.avatar.emojiPlaceholder')}
                disabled={props.disabled}
                onInput={(e) => {
                  const raw = e.currentTarget.value;
                  setEmojiInput(raw);
                  const trimmed = raw.trim();
                  if (isSingleGrapheme(trimmed)) {
                    props.onChange({ kind: 'emoji', version: 2, emoji: trimmed, tone: props.value.tone });
                  }
                }}
              />
              <button
                type="button"
                class={['avatar-picker-pill', { 'is-selected': props.value.kind === 'initials' }]}
                disabled={props.disabled}
                aria-pressed={props.value.kind === 'initials' ? 'true' : 'false'}
                onClick={selectInitials}
              >
                {t('common.avatar.initials')}
              </button>
            </div>
            <div class="avatar-picker-emoji-grid">
              <For each={curatedEmojis()}>
                {(emoji) => {
                  const selected = () => props.value.kind === 'emoji' && props.value.emoji === emoji;
                  return (
                    <button
                      type="button"
                      class={['avatar-picker-emoji-btn', { 'is-selected': selected() }]}
                      aria-pressed={selected() ? 'true' : 'false'}
                      disabled={props.disabled}
                      onClick={() => selectEmoji(emoji)}
                    >
                      {emoji}
                    </button>
                  );
                }}
              </For>
            </div>
          </Match>

          <Match when={tab() === 'photo'}>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              class="avatar-picker-file-input"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = '';
                void handleFileSelected(file);
              }}
            />

            <Show
              when={pendingImg()}
              fallback={
                <div class="avatar-picker-photo-empty">
                  <div class="avatar-picker-photo-actions">
                    <button
                      type="button"
                      class="avatar-picker-pill avatar-picker-pill-primary"
                      disabled={props.disabled}
                      onClick={() => fileInputRef?.click()}
                    >
                      <Icon name="upload" />
                      <span>
                        {props.value.kind === 'image'
                          ? t('common.avatar.replacePhoto')
                          : t('common.avatar.uploadPhoto')}
                      </span>
                    </button>
                    <Show when={props.value.kind === 'image'}>
                      <button
                        type="button"
                        class="avatar-picker-pill"
                        disabled={props.disabled || uploading()}
                        onClick={handleReset}
                      >
                        <Icon name="trash" />
                        <span>{t('common.avatar.removePhoto')}</span>
                      </button>
                    </Show>
                  </div>
                  <span class="avatar-picker-photo-hint">{t('common.avatar.photoHint')}</span>
                </div>
              }
            >
              {(pending) => (
                <div class="avatar-picker-cropper">
                  <div
                    class="avatar-picker-crop-stage"
                    onPointerDown={handleCropPointerDown}
                    onPointerMove={handleCropPointerMove}
                    onPointerUp={handleCropPointerUp}
                    onPointerCancel={handleCropPointerUp}
                  >
                    <img
                      class="avatar-picker-crop-img"
                      src={pending().previewUrl}
                      alt=""
                      draggable={false}
                      style={cropImageStyle()}
                    />
                  </div>
                  <label class="avatar-picker-zoom-row">
                    <span>{t('common.avatar.zoom')}</span>
                    <input
                      type="range"
                      min="1"
                      max="2.5"
                      step="0.05"
                      value={zoom()}
                      onInput={(e) => setZoom(Number(e.currentTarget.value))}
                    />
                  </label>
                  <div class="avatar-picker-photo-actions">
                    <button
                      type="button"
                      class="avatar-picker-pill avatar-picker-pill-primary"
                      disabled={props.disabled || uploading()}
                      onClick={() => void handleApplyCrop()}
                    >
                      <Icon name="check" />
                      <span>{uploading() ? t('common.avatar.uploading') : t('common.avatar.applyCrop')}</span>
                    </button>
                    <button
                      type="button"
                      class="avatar-picker-pill"
                      disabled={props.disabled || uploading()}
                      onClick={clearPendingCrop}
                    >
                      <span>{t('common.action.cancel')}</span>
                    </button>
                  </div>
                </div>
              )}
            </Show>

            <Show when={errorText()}>{(msg) => <p class="avatar-picker-error">{msg()}</p>}</Show>
          </Match>
        </Switch>
      </div>
    </div>
  );
}

export function AvatarPickerPopover(props: {
  entity: AvatarEntityKind;
  entityId: string;
  name?: string;
  value: EntityAvatarConfig;
  disabled?: boolean;
  onChange: (next: EntityAvatarConfig) => void;
  children: JSX.Element;
}) {
  const { t } = usePreferences();
  const [open, setOpen] = createSignal(false);
  let anchorRef!: HTMLButtonElement;
  createEffect(
    () => props.entityId,
    () => {
      setOpen(false);
    },
  );
  createEffect(open, (isOpen) => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      anchorRef.focus({ preventScroll: true });
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  });

  return (
    <div class="avatar-popover-anchor">
      <button
        ref={anchorRef}
        type="button"
        class="avatar-popover-trigger"
        disabled={props.disabled}
        aria-expanded={open() ? 'true' : 'false'}
        aria-label={t('common.avatar.edit')}
        title={t('common.avatar.edit')}
        onClick={() => {
          if (!props.disabled) setOpen((v) => !v);
        }}
      >
        {props.children}
        <Show when={!props.disabled}>
          <span class="avatar-popover-edit-pill" aria-hidden="true">
            <Icon name="edit" />
          </span>
        </Show>
      </button>

      <AnchoredMenuPortal
        open={open()}
        anchorEl={anchorRef}
        class="avatar-popover-panel"
        role="dialog"
        ariaLabel={t('common.avatar.edit')}
        minWidth={Math.min(320, window.innerWidth - 16)}
        maxHeight={520}
        align="start"
        onClose={() => setOpen(false)}
      >
        <AvatarPicker
          entity={props.entity}
          entityId={props.entityId}
          name={props.name}
          value={props.value}
          disabled={props.disabled}
          onChange={props.onChange}
        />
      </AnchoredMenuPortal>
    </div>
  );
}
