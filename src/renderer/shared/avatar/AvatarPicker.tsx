import {
  AVATAR_TONE_IDS,
  type AvatarEntityKind,
  type AvatarImageMimeType,
  type AvatarToneId,
  type EntityAvatarConfig,
  FLOW_SYMBOL_IDS,
  type FlowSymbolId,
  isSingleGrapheme,
  PIXEL_SHAPE_IDS,
  type PixelShapeId,
  resolveDefaultBotAvatar,
  resolveDefaultFlowAvatar,
  TIDEKIN_SHAPE_IDS,
  type TidekinShapeId,
} from '@tidehand/avatar-kit';
import type { JSX } from '@solidjs/web';
import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { EntityAvatar } from './EntityAvatar';
import { loadAvatarImageFile, uploadCroppedAvatar } from './avatar-upload';

type PickerTab = 'tidekin' | 'pixel' | 'symbol' | 'emoji' | 'photo';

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

const TONE_LABEL_KEYS: Record<AvatarToneId, `desktop.bots.tone.${AvatarToneId}`> = {
  coral: 'desktop.bots.tone.coral',
  cobalt: 'desktop.bots.tone.cobalt',
  sage: 'desktop.bots.tone.sage',
  amber: 'desktop.bots.tone.amber',
  violet: 'desktop.bots.tone.violet',
  teal: 'desktop.bots.tone.teal',
  rose: 'desktop.bots.tone.rose',
  ink: 'desktop.bots.tone.ink',
};

function initialTabFor(entity: AvatarEntityKind, config: EntityAvatarConfig): PickerTab {
  if (config.kind === 'image') return 'photo';
  if (config.kind === 'emoji' || config.kind === 'initials') return 'emoji';
  if (entity === 'flow') return 'symbol';
  if (config.kind === 'pixel') return 'pixel';
  return 'tidekin';
}

function randomPick<T>(items: readonly T[], exclude?: T): T {
  const pool = exclude !== undefined && items.length > 1 ? items.filter((item) => item !== exclude) : items;
  return pool[Math.floor(Math.random() * pool.length)] ?? items[0]!;
}

/**
 * Unified BOT & Flow avatar customizer supporting curated vectors (Tidekin / Pixel / Flow Symbols),
 * single-grapheme Emoji & Initials, 8 dual-mode semantic tones, and 1:1 cropped WebP photo upload.
 */
export function AvatarPicker(props: {
  entity: AvatarEntityKind;
  entityId: string;
  name?: string;
  value: EntityAvatarConfig;
  onChange: (next: EntityAvatarConfig) => void;
  disabled?: boolean;
}) {
  const { t } = usePreferences();
  const [tab, setTab] = createSignal<PickerTab>(initialTabFor(props.entity, props.value));
  const [emojiInput, setEmojiInput] = createSignal(props.value.kind === 'emoji' ? props.value.emoji : '');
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

  onCleanup(() => {
    const current = pendingImg();
    if (current) URL.revokeObjectURL(current.previewUrl);
  });

  const tabs = createMemo<Array<{ id: PickerTab; label: string }>>(() =>
    props.entity === 'bot'
      ? [
          { id: 'tidekin', label: t('common.avatar.tab.tidekin') },
          { id: 'pixel', label: t('common.avatar.tab.pixel') },
          { id: 'emoji', label: t('common.avatar.tab.emoji') },
          { id: 'photo', label: t('common.avatar.tab.photo') },
        ]
      : [
          { id: 'symbol', label: t('common.avatar.tab.symbol') },
          { id: 'emoji', label: t('common.avatar.tab.emoji') },
          { id: 'photo', label: t('common.avatar.tab.photo') },
        ],
  );

  const curatedEmojis = () => (props.entity === 'bot' ? CURATED_BOT_EMOJIS : CURATED_FLOW_EMOJIS);

  function setTone(tone: AvatarToneId) {
    if (props.disabled) return;
    props.onChange({ ...props.value, tone });
  }

  function selectTidekin(shape: TidekinShapeId) {
    if (props.disabled) return;
    props.onChange({ kind: 'tidekin', shape, tone: props.value.tone });
  }

  function selectPixel(shape: PixelShapeId) {
    if (props.disabled) return;
    props.onChange({ kind: 'pixel', shape, tone: props.value.tone });
  }

  function selectSymbol(symbol: FlowSymbolId) {
    if (props.disabled) return;
    props.onChange({ kind: 'symbol', symbol, tone: props.value.tone });
  }

  function selectEmoji(raw: string) {
    if (props.disabled) return;
    const trimmed = raw.trim();
    if (!isSingleGrapheme(trimmed)) return;
    setEmojiInput(trimmed);
    props.onChange({ kind: 'emoji', emoji: trimmed, tone: props.value.tone });
  }

  function selectInitials() {
    if (props.disabled) return;
    props.onChange({ kind: 'initials', tone: props.value.tone });
  }

  function handleShuffle() {
    if (props.disabled) return;
    const nextTone = randomPick(AVATAR_TONE_IDS, props.value.tone);
    if (props.entity === 'flow') {
      const nextSymbol = randomPick(FLOW_SYMBOL_IDS, props.value.kind === 'symbol' ? props.value.symbol : undefined);
      setTab('symbol');
      props.onChange({ kind: 'symbol', symbol: nextSymbol, tone: nextTone });
      return;
    }
    if (tab() === 'pixel') {
      const nextPixel = randomPick(PIXEL_SHAPE_IDS, props.value.kind === 'pixel' ? props.value.shape : undefined);
      props.onChange({ kind: 'pixel', shape: nextPixel, tone: nextTone });
      return;
    }
    const nextShape = randomPick(TIDEKIN_SHAPE_IDS, props.value.kind === 'tidekin' ? props.value.shape : undefined);
    setTab('tidekin');
    props.onChange({ kind: 'tidekin', shape: nextShape, tone: nextTone });
  }

  function handleReset() {
    if (props.disabled) return;
    clearPendingCrop();
    const fallback =
      props.entity === 'flow' ? resolveDefaultFlowAvatar(props.entityId) : resolveDefaultBotAvatar(props.entityId);
    setTab(initialTabFor(props.entity, fallback));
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
        <EntityAvatar entity={props.entity} config={props.value} name={props.name} size="lg" alive />
        <div class="avatar-picker-actions">
          <button type="button" class="avatar-picker-pill" disabled={props.disabled} onClick={handleShuffle}>
            <Icon name="sparkles" />
            <span>{t('common.avatar.shuffle')}</span>
          </button>
          <button type="button" class="avatar-picker-pill" disabled={props.disabled} onClick={handleReset}>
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
              onClick={() => setTab(item.id)}
            >
              {item.label}
            </button>
          )}
        </For>
      </div>

      <div class="avatar-picker-panel">
        <Switch>
          <Match when={tab() === 'tidekin'}>
            <div class="avatar-picker-grid">
              <For each={TIDEKIN_SHAPE_IDS}>
                {(shape) => {
                  const selected = () => props.value.kind === 'tidekin' && props.value.shape === shape;
                  return (
                    <button
                      type="button"
                      class={['avatar-picker-cell', { 'is-selected': selected() }]}
                      aria-pressed={selected() ? 'true' : 'false'}
                      disabled={props.disabled}
                      onClick={() => selectTidekin(shape)}
                    >
                      <EntityAvatar
                        entity="bot"
                        config={{ kind: 'tidekin', shape, tone: props.value.tone }}
                        size="md"
                      />
                    </button>
                  );
                }}
              </For>
            </div>
          </Match>

          <Match when={tab() === 'pixel'}>
            <div class="avatar-picker-grid avatar-picker-grid-6">
              <For each={PIXEL_SHAPE_IDS}>
                {(shape) => {
                  const selected = () => props.value.kind === 'pixel' && props.value.shape === shape;
                  return (
                    <button
                      type="button"
                      class={['avatar-picker-cell', { 'is-selected': selected() }]}
                      aria-pressed={selected() ? 'true' : 'false'}
                      disabled={props.disabled}
                      onClick={() => selectPixel(shape)}
                    >
                      <EntityAvatar entity="bot" config={{ kind: 'pixel', shape, tone: props.value.tone }} size="md" />
                    </button>
                  );
                }}
              </For>
            </div>
          </Match>

          <Match when={tab() === 'symbol'}>
            <div class="avatar-picker-grid">
              <For each={FLOW_SYMBOL_IDS}>
                {(symbol) => {
                  const selected = () => props.value.kind === 'symbol' && props.value.symbol === symbol;
                  return (
                    <button
                      type="button"
                      class={['avatar-picker-cell', { 'is-selected': selected() }]}
                      aria-pressed={selected() ? 'true' : 'false'}
                      disabled={props.disabled}
                      onClick={() => selectSymbol(symbol)}
                    >
                      <EntityAvatar
                        entity="flow"
                        config={{ kind: 'symbol', symbol, tone: props.value.tone }}
                        size="md"
                      />
                    </button>
                  );
                }}
              </For>
            </div>
          </Match>

          <Match when={tab() === 'emoji'}>
            <div class="avatar-picker-emoji-bar">
              <input
                type="text"
                class="avatar-picker-emoji-input"
                value={emojiInput()}
                placeholder={t('common.avatar.emojiPlaceholder')}
                disabled={props.disabled}
                onInput={(e) => {
                  const raw = e.currentTarget.value;
                  setEmojiInput(raw);
                  const trimmed = raw.trim();
                  if (isSingleGrapheme(trimmed)) {
                    props.onChange({ kind: 'emoji', emoji: trimmed, tone: props.value.tone });
                  }
                }}
              />
              <button
                type="button"
                class={['avatar-picker-pill', { 'is-selected': props.value.kind === 'initials' }]}
                disabled={props.disabled}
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
                      <button type="button" class="avatar-picker-pill" disabled={props.disabled} onClick={handleReset}>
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
                    class={['avatar-picker-crop-stage', `avatar-picker-crop-stage-${props.entity}`]}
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
                      disabled={uploading()}
                      onClick={() => void handleApplyCrop()}
                    >
                      <Icon name="check" />
                      <span>{uploading() ? t('common.avatar.uploading') : t('common.avatar.applyCrop')}</span>
                    </button>
                    <button type="button" class="avatar-picker-pill" disabled={uploading()} onClick={clearPendingCrop}>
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

      <div class="avatar-picker-tone-section">
        <div class="avatar-picker-tone-head">
          <span class="avatar-picker-tone-label">{t('common.avatar.color')}</span>
          <span class={`avatar-picker-tone-badge avatar-tone-${props.value.tone}`}>
            <span class="avatar-picker-tone-badge-dot" aria-hidden="true" />
            <span>{t(TONE_LABEL_KEYS[props.value.tone])}</span>
          </span>
        </div>
        <div
          class={['avatar-picker-tones', `avatar-picker-tones-${props.entity}`]}
          role="radiogroup"
          aria-label={t('common.avatar.color')}
        >
          <For each={AVATAR_TONE_IDS}>
            {(tone) => {
              const active = () => props.value.tone === tone;
              return (
                <button
                  type="button"
                  role="radio"
                  class={['avatar-tone-chip', `avatar-tone-${tone}`, { 'is-active': active() }]}
                  aria-checked={active() ? 'true' : 'false'}
                  aria-label={t(TONE_LABEL_KEYS[tone])}
                  title={t(TONE_LABEL_KEYS[tone])}
                  disabled={props.disabled}
                  onClick={() => setTone(tone)}
                >
                  <span class="avatar-tone-chip-core" aria-hidden="true">
                    <Show when={active()}>
                      <svg viewBox="0 0 12 12" fill="none" aria-hidden="true">
                        <path
                          d="M2.6 6.2 4.9 8.5 9.4 3.8"
                          stroke="currentColor"
                          stroke-width="1.9"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                        />
                      </svg>
                    </Show>
                  </span>
                </button>
              );
            }}
          </For>
        </div>
      </div>
    </div>
  );
}

/**
 * Clickable hero avatar trigger used in BOT and Flow inspectors.
 * Reveals a subtle edit glyph on hover/focus and opens a floating AvatarPicker popover.
 */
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
  let anchorRef: HTMLDivElement | undefined;

  createEffect(
    () => open(),
    (isOpen) => {
      if (!isOpen || typeof document === 'undefined') return;
      const onPointerDown = (e: MouseEvent) => {
        if (anchorRef && !anchorRef.contains(e.target as Node)) {
          setOpen(false);
        }
      };
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') setOpen(false);
      };
      document.addEventListener('mousedown', onPointerDown);
      document.addEventListener('keydown', onKeyDown);
      onCleanup(() => {
        document.removeEventListener('mousedown', onPointerDown);
        document.removeEventListener('keydown', onKeyDown);
      });
    },
  );

  return (
    <div ref={anchorRef} class="avatar-popover-anchor">
      <button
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

      <Show when={open()}>
        <div class="avatar-popover-panel" role="dialog" aria-label={t('common.avatar.edit')}>
          <AvatarPicker
            entity={props.entity}
            entityId={props.entityId}
            name={props.name}
            value={props.value}
            disabled={props.disabled}
            onChange={props.onChange}
          />
        </div>
      </Show>
    </div>
  );
}
