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

export interface ComposerChipRenderOptions {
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
  // Static whitelisted SVG string from web-brand-icons.ts (zero untrusted content).
  iconWrap.innerHTML = mentionKindSvg(mention.kind, fileVisual, 'composer-inline-chip-svg');

  const labelEl = document.createElement('span');
  labelEl.className = 'composer-inline-chip-label';
  labelEl.textContent = mention.displayText;

  span.append(iconWrap, labelEl);
  return span;
}

function isBlockWrapperTag(tagName: string): boolean {
  return tagName === 'DIV' || tagName === 'P' || tagName === 'LI';
}

function walkComposerNodes(node: Node, state: { text: string; tracked: TrackedDraftMention[] }, isRoot: boolean): void {
  const children = node.childNodes;
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (child.nodeType === Node.TEXT_NODE) {
      const raw = (child.textContent ?? '').replace(/\r\n?/g, '\n');
      state.text += raw;
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const el = child as HTMLElement;

    if (isComposerChipElement(el)) {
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
        state.text += '\n';
      }
      continue;
    }

    if (isBlockWrapperTag(el.tagName)) {
      if (state.text.length > 0 && !state.text.endsWith('\n')) {
        state.text += '\n';
      }
      // Browser wraps empty line as <div><br></div>: treat that single <br> as the block's newline, not two.
      if (
        el.childNodes.length === 1 &&
        el.firstChild?.nodeType === Node.ELEMENT_NODE &&
        (el.firstChild as HTMLElement).tagName === 'BR'
      ) {
        if (i > 0) {
          // Newline already added above when state.text didn't end with \n; otherwise add one empty line.
          if (state.text.endsWith('\n')) state.text += '\n';
        }
        continue;
      }
      walkComposerNodes(el, state, false);
      continue;
    }

    walkComposerNodes(el, state, false);
  }
}

/** Serializes the `contenteditable` DOM tree back into canonical `{ text, tracked }` draft state. */
export function serializeComposerElement(root: HTMLElement): ComposerDomSnapshot {
  const state: ComposerDomSnapshot = { text: '', tracked: [] };
  walkComposerNodes(root, state, true);
  // Strip zero-width spaces if any browser helper inserted one.
  if (state.text.includes('\u200B')) {
    const cleaned = state.text.replace(/\u200B/g, '');
    if (cleaned.length !== state.text.length && state.tracked.length === 0) {
      state.text = cleaned;
    }
  }
  return state;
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

function serializedLengthOfNode(node: Node, isRootChild: boolean, isLastChild: boolean): number {
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.textContent ?? '').replace(/\r\n?/g, '\n').length;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return 0;
  const el = node as HTMLElement;
  if (isComposerChipElement(el)) {
    return (el.dataset.mentionDisplay ?? el.textContent ?? '').length;
  }
  if (el.tagName === 'BR') {
    if (isRootChild && isLastChild && el.dataset.composerSentinel === '1') return 0;
    return 1;
  }
  const snap: ComposerDomSnapshot = { text: '', tracked: [] };
  walkComposerNodes(el, snap, false);
  return snap.text.length;
}

function domBoundaryToTextOffset(root: HTMLElement, targetNode: Node, targetOffset: number): number {
  if (!root.contains(targetNode)) return serializeComposerElement(root).text.length;

  let offset = 0;
  let found = false;

  const visit = (parent: Node, isRoot: boolean): void => {
    if (found) return;
    const children = parent.childNodes;
    if (parent === targetNode) {
      const limit = Math.min(targetOffset, children.length);
      for (let i = 0; i < limit; i++) {
        offset += serializedLengthOfNode(children[i]!, isRoot, i === children.length - 1);
      }
      found = true;
      return;
    }

    for (let i = 0; i < children.length; i++) {
      if (found) return;
      const child = children[i]!;
      if (child === targetNode) {
        if (child.nodeType === Node.TEXT_NODE) {
          offset += Math.min(targetOffset, (child.textContent ?? '').length);
        } else if (isComposerChipElement(child)) {
          const len = ((child as HTMLElement).dataset.mentionDisplay ?? child.textContent ?? '').length;
          offset += targetOffset > 0 ? len : 0;
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          const subLimit = Math.min(targetOffset, child.childNodes.length);
          for (let j = 0; j < subLimit; j++) {
            offset += serializedLengthOfNode(child.childNodes[j]!, false, j === child.childNodes.length - 1);
          }
        }
        found = true;
        return;
      }

      if (child.nodeType === Node.TEXT_NODE) {
        offset += (child.textContent ?? '').replace(/\r\n?/g, '\n').length;
      } else if (isComposerChipElement(child)) {
        const len = ((child as HTMLElement).dataset.mentionDisplay ?? child.textContent ?? '').length;
        if (child.contains(targetNode)) {
          offset += len;
          found = true;
          return;
        }
        offset += len;
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const el = child as HTMLElement;
        if (el.tagName === 'BR') {
          const isSentinel = isRoot && i === children.length - 1 && el.dataset.composerSentinel === '1';
          if (!isSentinel) offset += 1;
        } else {
          if (isBlockWrapperTag(el.tagName) && offset > 0) {
            offset += 1;
          }
          if (el.contains(targetNode)) {
            visit(el, false);
            return;
          }
          offset += serializedLengthOfNode(el, false, i === children.length - 1);
        }
      }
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
  let remaining = Math.max(0, targetOffset);
  const children = root.childNodes;
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (child.nodeType === Node.TEXT_NODE) {
      const len = (child.textContent ?? '').length;
      if (remaining <= len) {
        return { node: child, offset: remaining };
      }
      remaining -= len;
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const el = child as HTMLElement;
    if (isComposerChipElement(el)) {
      const len = (el.dataset.mentionDisplay ?? el.textContent ?? '').length;
      if (remaining === 0) return { node: root, offset: i };
      if (remaining <= len) return { node: root, offset: i + 1 };
      remaining -= len;
      continue;
    }
    if (el.tagName === 'BR') {
      if (i === children.length - 1 && el.dataset.composerSentinel === '1') {
        return { node: root, offset: i };
      }
      if (remaining === 0) return { node: root, offset: i };
      remaining -= 1;
      if (remaining === 0) return { node: root, offset: i + 1 };
    }
  }
  // Never place caret after the trailing sentinel <br>.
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
