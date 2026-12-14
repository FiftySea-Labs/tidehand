import { reconcileTrackedDraftEdit, type TrackedDraftMention } from '@tidehand/composer-kit';
import { createEffect, createSignal, onCleanup, For, untrack } from 'solid-js';
import { Portal } from '@solidjs/web';
import { ReferencedAvatar } from '../avatar/ReferencedAvatar';
import {
  getComposerSelection,
  renderComposerDom as syncComposerDom,
  serializeComposerElement,
  setComposerSelection,
  type ComposerChipRenderOptions,
  type ComposerChipIcon,
  type ComposerSelectionRange,
} from './composer-dom';
import './rich-composer.css';

export interface RichComposerHandle {
  element: HTMLDivElement | undefined;
  focus: () => void;
  getSelection: () => ComposerSelectionRange;
  setSelection: (start: number, end?: number) => void;
}

/**
 * Native `contenteditable` rich composer input for SolidJS that renders atomic
 * `[icon + label]` inline reference chips with zero caret drift, IME-safe CJK
 * composition, plain-text paste hygiene, and clean keyboard navigation.
 */
export function RichComposerInput(props: {
  value: string;
  trackedMentions: readonly TrackedDraftMention[];
  attachmentMetaById?: ReadonlyMap<string, { name: string; mimeType?: string }>;
  placeholder: string;
  ariaLabel: string;
  disabled?: boolean;
  onChange: (nextText: string, nextTracked: TrackedDraftMention[], selection: ComposerSelectionRange) => void;
  onSelectionChange?: (selection: ComposerSelectionRange) => void;
  onKeyDown?: (event: KeyboardEvent) => void;
  onPaste?: (event: ClipboardEvent) => void;
  editorRef?: (handle: RichComposerHandle) => void;
  elementRef?: (el: HTMLElement) => void;
}) {
  let rootEl: HTMLDivElement | undefined;
  let composing = false;
  let lastText = untrack(() => props.value);
  let lastTracked = untrack(() => [...props.trackedMentions]);
  const [focused, setFocused] = createSignal(false);

  const renderOptions = (): ComposerChipRenderOptions => ({
    attachmentMetaById: props.attachmentMetaById,
  });

  // Keep the editor responsible for caret positions. Portals mount only in non-editable chip icons.
  const [entityIcons, setEntityIcons] = createSignal<ComposerChipIcon[]>([]);
  function renderComposerDom(
    root: HTMLElement,
    text: string,
    tracked: readonly TrackedDraftMention[],
    options: ComposerChipRenderOptions,
  ) {
    const icons: ComposerChipIcon[] = [];
    const changed = syncComposerDom(root, text, tracked, { ...options, onEntityIcon: (icon) => icons.push(icon) });
    if (changed) setEntityIcons(icons);
    return changed;
  }

  const handle: RichComposerHandle = {
    get element() {
      return rootEl;
    },
    focus() {
      if (!rootEl) return;
      const hadFocus = document.activeElement === rootEl;
      const sel = typeof window !== 'undefined' ? window.getSelection() : null;
      const hasRangeInRoot = Boolean(
        sel && sel.rangeCount > 0 && rootEl.contains(sel.anchorNode) && rootEl.contains(sel.focusNode),
      );
      rootEl.focus();
      if (!hadFocus && !hasRangeInRoot && props.value.length > 0) {
        setComposerSelection(rootEl, props.value.length, props.value.length);
      }
    },
    getSelection() {
      if (!rootEl) return { start: props.value.length, end: props.value.length };
      return getComposerSelection(rootEl);
    },
    setSelection(start: number, end = start) {
      if (!rootEl) return;
      renderComposerDom(rootEl, props.value, props.trackedMentions, renderOptions());
      setComposerSelection(rootEl, start, end);
    },
  };

  // Sync external state changes (chip insertion, atomic backspace, draft clear, history restore,
  // dictation insert, attachment pruning) into the DOM without disrupting active IME composition.
  createEffect(
    () => ({
      text: props.value,
      tracked: props.trackedMentions,
      meta: props.attachmentMetaById,
    }),
    ({ text, tracked, meta }) => {
      lastText = text;
      lastTracked = [...tracked];
      if (!rootEl || composing) return;
      const hadFocus = document.activeElement === rootEl;
      const prevSel = hadFocus ? getComposerSelection(rootEl) : undefined;
      const rebuilt = renderComposerDom(rootEl, text, tracked, { attachmentMetaById: meta });
      if (rebuilt && hadFocus && prevSel) {
        const clampedStart = Math.min(prevSel.start, text.length);
        const clampedEnd = Math.min(prevSel.end, text.length);
        setComposerSelection(rootEl, clampedStart, clampedEnd);
      }
    },
  );

  // Track caret movements via mouse/keyboard/selectionchange when editor holds focus.
  const onDocumentSelectionChange = () => {
    if (!rootEl || composing || !focused()) return;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || !rootEl.contains(sel.anchorNode)) return;
    props.onSelectionChange?.(getComposerSelection(rootEl));
  };
  document.addEventListener('selectionchange', onDocumentSelectionChange);
  onCleanup(() => document.removeEventListener('selectionchange', onDocumentSelectionChange));

  function emitFromDom() {
    if (!rootEl) return;
    const snap = serializeComposerElement(rootEl);
    const sel = getComposerSelection(rootEl);
    // Reconcile any plain-text edits against tracked spans if chips were untouched or partially mutated.
    const nextTracked =
      snap.tracked.length > 0 ? snap.tracked : reconcileTrackedDraftEdit(lastText, snap.text, lastTracked, sel);
    lastText = snap.text;
    lastTracked = nextTracked;
    props.onChange(snap.text, nextTracked, sel);
  }

  function insertPlainTextAtCurrentSelection(plainText: string) {
    if (!rootEl || props.disabled) return;
    const clean = plainText.replace(/\r\n?/g, '\n');
    const sel = getComposerSelection(rootEl);
    const snap = serializeComposerElement(rootEl);
    const before = snap.text.slice(0, sel.start);
    const after = snap.text.slice(sel.end);
    const nextText = `${before}${clean}${after}`;
    const delta = clean.length - (sel.end - sel.start);
    const nextTracked: TrackedDraftMention[] = [];
    for (const item of snap.tracked) {
      if (item.end <= sel.start) {
        nextTracked.push(item);
      } else if (item.start >= sel.end) {
        nextTracked.push({ ...item, start: item.start + delta, end: item.end + delta });
      }
    }
    const nextCaret = sel.start + clean.length;
    lastText = nextText;
    lastTracked = nextTracked;
    renderComposerDom(rootEl, nextText, nextTracked, renderOptions());
    setComposerSelection(rootEl, nextCaret, nextCaret);
    props.onChange(nextText, nextTracked, { start: nextCaret, end: nextCaret });
  }

  function handleKeyDown(event: KeyboardEvent) {
    props.onKeyDown?.(event);
    if (event.defaultPrevented) return;
    if (event.isComposing || composing || event.keyCode === 229 || event.key === 'Process') return;

    // Normalize Shift+Enter to insert a single clean `\n` instead of browser-specific <div> wrappers.
    if (event.key === 'Enter' && event.shiftKey) {
      event.preventDefault();
      insertPlainTextAtCurrentSelection('\n');
      return;
    }

    // Forward-delete right before an atomic chip removes the whole chip cleanly.
    if (event.key === 'Delete' && rootEl) {
      const sel = getComposerSelection(rootEl);
      if (sel.start === sel.end) {
        const snap = serializeComposerElement(rootEl);
        const nextChip = snap.tracked.find((m) => m.start === sel.start);
        if (nextChip) {
          event.preventDefault();
          const hasSpaceAfter = snap.text[nextChip.end] === ' ';
          const removeEnd = hasSpaceAfter ? nextChip.end + 1 : nextChip.end;
          const removedLen = removeEnd - nextChip.start;
          const nextText = `${snap.text.slice(0, nextChip.start)}${snap.text.slice(removeEnd)}`;
          const nextTracked = snap.tracked
            .filter((m) => !(m.start === nextChip.start && m.end === nextChip.end))
            .map((m) => (m.start >= removeEnd ? { ...m, start: m.start - removedLen, end: m.end - removedLen } : m));
          lastText = nextText;
          lastTracked = nextTracked;
          renderComposerDom(rootEl, nextText, nextTracked, renderOptions());
          setComposerSelection(rootEl, nextChip.start, nextChip.start);
          props.onChange(nextText, nextTracked, { start: nextChip.start, end: nextChip.start });
        }
      }
    }
  }

  function handlePaste(event: ClipboardEvent) {
    props.onPaste?.(event);
    if (event.defaultPrevented) return;
    const text = event.clipboardData?.getData('text/plain');
    if (text !== undefined && text !== null) {
      event.preventDefault();
      insertPlainTextAtCurrentSelection(text);
    }
  }

  function handleCopy(event: ClipboardEvent) {
    if (!rootEl || !event.clipboardData) return;
    const sel = getComposerSelection(rootEl);
    if (sel.end <= sel.start) return;
    const snap = serializeComposerElement(rootEl);
    event.clipboardData.setData('text/plain', snap.text.slice(sel.start, sel.end));
    event.preventDefault();
  }

  function handleCut(event: ClipboardEvent) {
    if (!rootEl || !event.clipboardData) return;
    const sel = getComposerSelection(rootEl);
    if (sel.end <= sel.start) return;
    const snap = serializeComposerElement(rootEl);
    event.clipboardData.setData('text/plain', snap.text.slice(sel.start, sel.end));
    event.preventDefault();
    if (props.disabled) return;
    insertPlainTextAtCurrentSelection('');
  }

  return (
    <>
      <div
        ref={(el) => {
          rootEl = el;
          renderComposerDom(el, props.value, props.trackedMentions, renderOptions());
          props.editorRef?.(handle);
          props.elementRef?.(el);
        }}
        class={[
          'rich-composer-editor',
          { 'is-empty': props.value.length === 0, 'is-disabled': Boolean(props.disabled) },
        ]}
        contenteditable={!props.disabled}
        role="textbox"
        aria-multiline="true"
        aria-label={props.ariaLabel}
        aria-disabled={props.disabled ? 'true' : undefined}
        tabindex={props.disabled ? -1 : 0}
        spellcheck={true}
        data-placeholder={props.placeholder}
        onFocus={() => {
          setFocused(true);
          if (rootEl) props.onSelectionChange?.(getComposerSelection(rootEl));
        }}
        onBlur={() => setFocused(false)}
        onCompositionStart={() => {
          composing = true;
        }}
        onCompositionEnd={() => {
          composing = false;
          emitFromDom();
        }}
        onInput={() => {
          if (composing) return;
          emitFromDom();
        }}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        onCopy={handleCopy}
        onCut={handleCut}
        onClick={() => {
          if (rootEl) props.onSelectionChange?.(getComposerSelection(rootEl));
        }}
        onKeyUp={() => {
          if (rootEl && !composing) props.onSelectionChange?.(getComposerSelection(rootEl));
        }}
      />
      <For each={entityIcons()}>
        {(icon) => (
          <Portal mount={icon.mount}>
            <ReferencedAvatar entity={icon.entity} id={icon.id} name={icon.name} size="mini" />
          </Portal>
        )}
      </For>
    </>
  );
}
