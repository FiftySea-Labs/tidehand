/**
 * Pure DOM serialization, selection mapping, and atomic inline chip rendering
 * for TideHand Desktop's native `contenteditable` rich composer.
 *
 * Keeps all text/mention state synchronized with `@tidehand/composer-kit`'s
 * `TrackedDraftMention` offsets while rendering atomic `[icon + label]` chips
 * with zero cursor desynchronization and strict XSS safety (no arbitrary HTML).
 */

import {
  getFileVisualKind,
  splitDraftDisplaySegments,
  type MentionKind,
  type TrackedDraftMention,
} from '@tidehand/composer-kit';
import { mentionKindSvg } from '../icons/web-brand-icons';

export const COMPOSER_CHIP_SELECTOR = '[data-composer-chip="1"]';

export interface ComposerDomSnapshot {
  text: string;
  tracked: TrackedDraftMention[];
}

export interface ComposerSelectionRange {
  start: number;
  end: number;
}

export interface ComposerChipIcon {
  mount: HTMLElement;
  entity: 'bot' | 'flow';
  id: string;
  name: string;
}

export interface ComposerChipRenderOptions {
  onEntityIcon?: (icon: ComposerChipIcon) => void;
  /** Optional lookup from attachment ID to MIME type / filename for richer file icons. */
  attachmentMetaById?: ReadonlyMap<string, { name: string; mimeType?: string }>;
}

export function isComposerChipElement(node: Node | null | undefined): boolean {
  return Boolean(node && node.nodeType === Node.ELEMENT_NODE && (node as HTMLElement).dataset?.composerChip === '1');
}

/** Creates an atomic non-editable inline chip span with static local icon SVG and plain-text label. */
export function createComposerChipElement(
  mention: TrackedDraftMention,
  options?: ComposerChipRenderOptions,
): HTMLSpanElement {
  const attMeta = mention.kind === 'attachment' ? options?.attachmentMetaById?.get(mention.id) : undefined;
  const fileVisual =
    mention.kind === 'attachment'
      ? getFileVisualKind({
          name: attMeta?.name ?? mention.label,
          mimeType: attMeta?.mimeType,
        })
      : mention.kind === 'file'
        ? getFileVisualKind({
            name: mention.id || mention.label,
          })
        : undefined;

  const span = document.createElement('span');
  span.className = ['composer-inline-chip', `is-${mention.kind}`, fileVisual ? `is-file-${fileVisual}` : '']
    .filter(Boolean)
    .join(' ');
  span.contentEditable = 'false';
  span.dataset.composerChip = '1';
  span.dataset.mentionKind = mention.kind;
  span.dataset.mentionId = mention.id;
  span.dataset.mentionLabel = mention.label;
  span.dataset.mentionDisplay = mention.displayText;
  if (fileVisual) span.dataset.fileVisual = fileVisual;
  span.title = mention.kind === 'file' || mention.kind === 'dir' ? mention.id : (attMeta?.name ?? mention.label);

  const iconWrap = document.createElement('span');
  iconWrap.className = 'composer-inline-chip-icon';
  iconWrap.setAttribute('aria-hidden', 'true');
  if ((mention.kind === 'bot' || mention.kind === 'flow') && options?.onEntityIcon) {
    options.onEntityIcon({ mount: iconWrap, entity: mention.kind, id: mention.id, name: mention.label });
  } else {
    // Static whitelisted SVG string from web-brand-icons.ts (zero untrusted content).
    iconWrap.innerHTML = mentionKindSvg(mention.kind, fileVisual, 'composer-inline-chip-svg');
  }

  const labelEl = document.createElement('span');
  labelEl.className = 'composer-inline-chip-label';
  labelEl.textContent = mention.displayText;

  span.append(iconWrap, labelEl);
  return span;
}

function isBlockWrapperTag(tagName: string): boolean {
  return tagName === 'DIV' || tagName === 'P' || tagName === 'LI';
}

function isEmptyLineBlock(el: HTMLElement): boolean {
  return (
    isBlockWrapperTag(el.tagName) &&
    el.childNodes.length === 1 &&
    el.firstChild?.nodeType === Node.ELEMENT_NODE &&
    (el.firstChild as HTMLElement).tagName === 'BR'
  );
}

interface WalkSerializeState {
  text: string;
  tracked: TrackedDraftMention[];
  prevWasBlock: boolean;
}

function walkComposerNodes(node: Node, state: WalkSerializeState, isRoot: boolean): void {
  const children = node.childNodes;
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (child.nodeType === Node.TEXT_NODE) {
      const raw = (child.textContent ?? '').replace(/\r\n?/g, '\n');
      if (raw.length === 0) continue;
      if (state.prevWasBlock) {
        state.text += '\n';
        state.prevWasBlock = false;
      }
      state.text += raw;
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const el = child as HTMLElement;

    if (isComposerChipElement(el)) {
      if (state.prevWasBlock) {
        state.text += '\n';
        state.prevWasBlock = false;
      }
      const kind = (el.dataset.mentionKind ?? 'file') as MentionKind;
      const id = el.dataset.mentionId ?? '';
      const label = el.dataset.mentionLabel ?? '';
      const displayText = el.dataset.mentionDisplay ?? el.textContent ?? '';
      const start = state.text.length;
      state.text += displayText;
      state.tracked.push({
        kind,
        id,
        label: label || id,
        displayText,
        start,
        end: start + displayText.length,
      });
      continue;
    }

    if (el.tagName === 'BR') {
      // Ignore a trailing sentinel <br> placed solely to keep an empty final line focusable.
      const isTrailingSentinel = isRoot && i === children.length - 1 && el.dataset.composerSentinel === '1';
      if (!isTrailingSentinel) {
        if (state.prevWasBlock) {
          state.text += '\n';
          state.prevWasBlock = false;
        }
        state.text += '\n';
      }
      continue;
    }

    if (isBlockWrapperTag(el.tagName)) {
      if (state.prevWasBlock || (state.text.length > 0 && !state.text.endsWith('\n'))) {
        state.text += '\n';
      }
      state.prevWasBlock = false;
      // Browser wraps an empty line as `<div><br></div>`: its sole `<br>` is a placeholder, not an extra newline.
      if (!isEmptyLineBlock(el)) {
        walkComposerNodes(el, state, false);
      }
      state.prevWasBlock = true;
      continue;
    }

    walkComposerNodes(el, state, false);
  }
}

/** Serializes the `contenteditable` DOM tree back into canonical `{ text, tracked }` draft state. */
export function serializeComposerElement(root: HTMLElement): ComposerDomSnapshot {
  const state: WalkSerializeState = { text: '', tracked: [], prevWasBlock: false };
  walkComposerNodes(root, state, true);
  // Strip zero-width spaces if any browser helper inserted one.
  if (state.text.includes('\u200B')) {
    const cleaned = state.text.replace(/\u200B/g, '');
    if (cleaned.length !== state.text.length && state.tracked.length === 0) {
      state.text = cleaned;
    }
  }
  return { text: state.text, tracked: state.tracked };
}

export function sameTrackedMentions(a: readonly TrackedDraftMention[], b: readonly TrackedDraftMention[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.kind !== y.kind ||
      x.id !== y.id ||
      x.label !== y.label ||
      x.displayText !== y.displayText ||
      x.start !== y.start ||
      x.end !== y.end
    ) {
      return false;
    }
  }
  return true;
}

function appendTextWithBreaks(fragment: DocumentFragment, text: string): void {
  if (!text) return;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.length > 0) {
      fragment.append(document.createTextNode(line));
    }
    if (i < lines.length - 1) {
      fragment.append(document.createElement('br'));
    }
  }
}

/**
 * Reconciles the `contenteditable` DOM against `(text, tracked)`.
 * Returns `true` if the DOM was rebuilt, `false` if it already matched.
 */
export function renderComposerDom(
  root: HTMLElement,
  text: string,
  tracked: readonly TrackedDraftMention[],
  options?: ComposerChipRenderOptions,
): boolean {
  const current = serializeComposerElement(root);
  if (current.text === text && sameTrackedMentions(current.tracked, tracked)) {
    return false;
  }

  const fragment = document.createDocumentFragment();
  if (text.length > 0) {
    const segments = splitDraftDisplaySegments(text, tracked);
    for (const seg of segments) {
      if (seg.kind === 'mention') {
        fragment.append(createComposerChipElement(seg.mention, options));
      } else {
        appendTextWithBreaks(fragment, seg.text);
      }
    }
    if (text.endsWith('\n')) {
      const sentinel = document.createElement('br');
      sentinel.dataset.composerSentinel = '1';
      fragment.append(sentinel);
    }
  }
  root.replaceChildren(fragment);
  return true;
}

function domBoundaryToTextOffset(root: HTMLElement, targetNode: Node, targetOffset: number): number {
  if (!root.contains(targetNode)) return serializeComposerElement(root).text.length;

  let offset = 0;
  let endsWithNewline = false;
  let prevWasBlock = false;
  let found = false;

  const appendNewline = () => {
    offset += 1;
    endsWithNewline = true;
  };

  const appendText = (raw: string) => {
    if (!raw.length) return;
    offset += raw.length;
    endsWithNewline = raw.endsWith('\n');
  };

  const visit = (parent: Node, isRoot: boolean): void => {
    if (found) return;
    const children = parent.childNodes;
    const isTargetParent = parent === targetNode;
    const clampedTargetOffset = isTargetParent ? Math.max(0, Math.min(targetOffset, children.length)) : -1;

    for (let i = 0; i < children.length; i++) {
      if (isTargetParent && i === clampedTargetOffset) {
        found = true;
        return;
      }
      if (found) return;
      const child = children[i]!;

      if (child.nodeType === Node.TEXT_NODE) {
        const raw = (child.textContent ?? '').replace(/\r\n?/g, '\n');
        if (child === targetNode) {
          if (raw.length > 0 && prevWasBlock) {
            appendNewline();
            prevWasBlock = false;
          }
          const rawPrefix = (child.textContent ?? '').slice(0, Math.max(0, targetOffset)).replace(/\r\n?/g, '\n');
          offset += rawPrefix.length;
          found = true;
          return;
        }
        if (raw.length === 0) continue;
        if (prevWasBlock) {
          appendNewline();
          prevWasBlock = false;
        }
        appendText(raw);
        continue;
      }

      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child as HTMLElement;

      if (isComposerChipElement(el)) {
        if (prevWasBlock) {
          appendNewline();
          prevWasBlock = false;
        }
        const display = el.dataset.mentionDisplay ?? el.textContent ?? '';
        if (child === targetNode) {
          offset += targetOffset > 0 ? display.length : 0;
          found = true;
          return;
        }
        if (child.contains(targetNode)) {
          offset += display.length;
          found = true;
          return;
        }
        appendText(display);
        continue;
      }

      if (el.tagName === 'BR') {
        const isSentinel = isRoot && i === children.length - 1 && el.dataset.composerSentinel === '1';
        if (child === targetNode) {
          if (!isSentinel && prevWasBlock) {
            appendNewline();
            prevWasBlock = false;
          }
          if (!isSentinel && targetOffset > 0) appendNewline();
          found = true;
          return;
        }
        if (!isSentinel) {
          if (prevWasBlock) {
            appendNewline();
            prevWasBlock = false;
          }
          appendNewline();
        }
        continue;
      }

      if (isBlockWrapperTag(el.tagName)) {
        if (prevWasBlock || (offset > 0 && !endsWithNewline)) {
          appendNewline();
        }
        prevWasBlock = false;
        if (isEmptyLineBlock(el)) {
          if (el === targetNode || el.contains(targetNode)) {
            found = true;
            return;
          }
        } else {
          visit(el, false);
          if (found) return;
        }
        prevWasBlock = true;
        continue;
      }

      visit(el, false);
      if (found) return;
    }

    if (isTargetParent) {
      found = true;
    }
  };

  visit(root, true);
  return offset;
}

/** Reads the current DOM Selection inside `root` as canonical `{ start, end }` text offsets. */
export function getComposerSelection(root: HTMLElement): ComposerSelectionRange {
  const total = serializeComposerElement(root).text.length;
  const sel = typeof window !== 'undefined' ? window.getSelection() : null;
  if (!sel || sel.rangeCount === 0) return { start: total, end: total };
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) {
    return { start: total, end: total };
  }
  const start = Math.max(0, Math.min(total, domBoundaryToTextOffset(root, range.startContainer, range.startOffset)));
  const end = range.collapsed
    ? start
    : Math.max(start, Math.min(total, domBoundaryToTextOffset(root, range.endContainer, range.endOffset)));
  return { start, end };
}

function textOffsetToDomBoundary(root: HTMLElement, targetOffset: number): { node: Node; offset: number } {
  const goal = Math.max(0, targetOffset);
  let offset = 0;
  let endsWithNewline = false;
  let prevWasBlock = false;
  let result: { node: Node; offset: number } | undefined;

  const visit = (parent: Node, isRoot: boolean): void => {
    if (result) return;
    const children = parent.childNodes;
    for (let i = 0; i < children.length; i++) {
      if (result) return;
      const child = children[i]!;

      if (child.nodeType === Node.TEXT_NODE) {
        const raw = (child.textContent ?? '').replace(/\r\n?/g, '\n');
        if (raw.length === 0) continue;
        if (prevWasBlock) {
          if (goal <= offset) {
            result = { node: parent, offset: i };
            return;
          }
          offset += 1;
          endsWithNewline = true;
          prevWasBlock = false;
        }
        if (goal <= offset + raw.length) {
          result = { node: child, offset: Math.max(0, Math.min(goal - offset, (child.textContent ?? '').length)) };
          return;
        }
        offset += raw.length;
        endsWithNewline = raw.endsWith('\n');
        continue;
      }

      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child as HTMLElement;

      if (isComposerChipElement(el)) {
        if (prevWasBlock) {
          if (goal <= offset) {
            result = { node: parent, offset: i };
            return;
          }
          offset += 1;
          endsWithNewline = true;
          prevWasBlock = false;
        }
        const display = el.dataset.mentionDisplay ?? el.textContent ?? '';
        if (goal <= offset) {
          result = { node: parent, offset: i };
          return;
        }
        if (goal <= offset + display.length) {
          result = { node: parent, offset: i + 1 };
          return;
        }
        offset += display.length;
        endsWithNewline = display.endsWith('\n');
        continue;
      }

      if (el.tagName === 'BR') {
        if (isRoot && i === children.length - 1 && el.dataset.composerSentinel === '1') {
          if (goal <= offset) {
            result = { node: parent, offset: i };
          }
          return;
        }
        if (prevWasBlock) {
          if (goal <= offset) {
            result = { node: parent, offset: i };
            return;
          }
          offset += 1;
          endsWithNewline = true;
          prevWasBlock = false;
        }
        if (goal <= offset) {
          result = { node: parent, offset: i };
          return;
        }
        offset += 1;
        endsWithNewline = true;
        if (goal === offset) {
          result = { node: parent, offset: i + 1 };
          return;
        }
        continue;
      }

      if (isBlockWrapperTag(el.tagName)) {
        if (prevWasBlock || (offset > 0 && !endsWithNewline)) {
          if (goal <= offset) {
            result = { node: parent, offset: i };
            return;
          }
          offset += 1;
          endsWithNewline = true;
        }
        prevWasBlock = false;
        if (isEmptyLineBlock(el)) {
          if (goal <= offset) {
            result = { node: el, offset: 0 };
            return;
          }
        } else {
          visit(el, false);
          if (result) return;
        }
        prevWasBlock = true;
        continue;
      }

      visit(el, false);
      if (result) return;
    }
  };

  visit(root, true);
  if (result) return result;

  // Never place caret after the trailing sentinel <br>.
  const children = root.childNodes;
  const last = children[children.length - 1];
  if (last && last.nodeType === Node.ELEMENT_NODE && (last as HTMLElement).dataset?.composerSentinel === '1') {
    return { node: root, offset: Math.max(0, children.length - 1) };
  }
  return { node: root, offset: children.length };
}

/** Restores DOM selection inside `root` to the requested UTF-16 `{ start, end }` offsets. */
export function setComposerSelection(root: HTMLElement, start: number, end = start): void {
  const sel = typeof window !== 'undefined' ? window.getSelection() : null;
  if (!sel) return;
  const startPos = textOffsetToDomBoundary(root, start);
  const endPos = end === start ? startPos : textOffsetToDomBoundary(root, Math.max(start, end));
  const range = document.createRange();
  range.setStart(startPos.node, startPos.offset);
  range.setEnd(endPos.node, endPos.offset);
  sel.removeAllRanges();
  sel.addRange(range);
}
