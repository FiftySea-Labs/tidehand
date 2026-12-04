/**
 * Pure platform-agnostic navigation engine for TideHand Mobile dual-layer chat navigation:
 * - Layer 1: Intra-reply H1-H4 outline extraction from parsed rich blocks and active section tracking.
 * - Layer 2: Cross-message conversation turn tracking and unified top contextual pill resolution.
 *
 * Kept strictly React-Native-free so it executes directly in Node unit tests and shares
 * every algorithm with Desktop via `@tidehand/composer-kit`.
 */

import {
  findActiveSectionIndex,
  normalizeHeadingLevels,
  pickActiveTurnIndex,
  READING_LINE_SLACK_PX,
  READING_PILL_GAP_PX,
  READING_TAIL_EXIT_PX,
  TURN_NAV_ACTIVE_FUDGE_PX,
  TURN_NAV_JUMP_TOP_OFFSET_PX,
  TURN_NAV_MIN_ENTRIES,
  type OutlineEntry,
  type RawHeadingInput,
  type TurnNavEntry,
} from '@tidehand/composer-kit';
import type { RichContentBlock } from './botChatStore';

export const MOBILE_NAV_PILL_HEIGHT = 34;
export const MOBILE_NAV_PILL_GAP = READING_PILL_GAP_PX;
export const MOBILE_NAV_HEADING_BREATHING = 14;
export const MOBILE_NAV_IDLE_HIDE_MS = 2_200;
export const MOBILE_NAV_JUMP_LOCK_MS = 1_800;
export const MOBILE_NAV_BOTTOM_THRESHOLD = 96;
export const MOBILE_NAV_DEFAULT_ROW_ESTIMATE = 96;

export type MobileNavPillMode = 'hidden' | 'reply-outline' | 'reply-top' | 'turn-index';

export interface MobileNavMessageMeta {
  readonly id: string;
  readonly index: number;
  readonly role: 'user' | 'assistant' | 'system';
  readonly outline: readonly OutlineEntry[];
  readonly estimatedHeight: number;
}

export interface MobileChatNavSnapshot {
  readonly pillMode: MobileNavPillMode;
  readonly activeMessageId: string | null;
  readonly activeMessageIndex: number;
  readonly activeOutline: readonly OutlineEntry[];
  readonly activeSectionIndex: number;
  readonly activeTurnIndex: number;
  readonly totalTurns: number;
  readonly canShowTurns: boolean;
}

export const EMPTY_MOBILE_NAV_SNAPSHOT: MobileChatNavSnapshot = {
  pillMode: 'hidden',
  activeMessageId: null,
  activeMessageIndex: -1,
  activeOutline: [],
  activeSectionIndex: -1,
  activeTurnIndex: -1,
  totalTurns: 0,
  canShowTurns: false,
};

export interface MobileChatNavJumpLock {
  readonly kind: 'section' | 'reply-start' | 'turn';
  readonly messageId?: string;
  readonly sectionIndex?: number;
  readonly turnIndex?: number;
  readonly expiresAt: number;
}

export interface ComputeMobileChatNavInput {
  readonly messages: readonly MobileNavMessageMeta[];
  readonly turns: readonly TurnNavEntry[];
  readonly rowHeights: ReadonlyMap<string, number>;
  readonly contentTopOffsets: ReadonlyMap<string, number>;
  readonly headingOffsets: ReadonlyMap<string, ReadonlyMap<number, number>>;
  readonly foldedMessageIds: ReadonlySet<string>;
  readonly scrollY: number;
  readonly viewportHeight: number;
  readonly contentHeight: number;
  readonly topChromeHeight: number;
  readonly topPadding: number;
  readonly bottomClearance: number;
  readonly listHeaderHeight: number;
  readonly turnPillAwake: boolean;
  readonly keyboardVisible: boolean;
  readonly jumpLock?: MobileChatNavJumpLock | null;
  readonly nowMs?: number;
}

function stripInlineHeadingSyntax(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|[\s(])\*([^*]+)\*(?=[\s).,!?:;]|$)/g, '$1$2')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\$([^$\n]+)\$/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extracts a normalized H1-H4 outline directly from parsed mobile rich blocks so every
 * `OutlineEntry.blockIndex` maps 1:1 to the rendered block index in `RichMessageContent`.
 */
export function extractRichBlockOutline(blocks: readonly RichContentBlock[]): OutlineEntry[] {
  const raw: RawHeadingInput[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (block?.kind !== 'heading') continue;
    const text = stripInlineHeadingSyntax(block.text);
    if (!text) continue;
    raw.push({
      level: block.level,
      text,
      blockIndex: i,
    });
  }
  return normalizeHeadingLevels(raw);
}

/** Lightweight vertical row estimate used only before `onLayout` reports actual height. */
export function estimateMessageRowHeight(role: 'user' | 'assistant' | 'system', text: string): number {
  if (role === 'system') return 42;
  const lineCount = Math.max(1, text.split('\n').length);
  const charLines = Math.ceil(text.length / 40);
  const effectiveLines = Math.max(lineCount, charLines);
  return Math.max(MOBILE_NAV_DEFAULT_ROW_ESTIMATE, Math.min(2400, 32 + effectiveLines * 22));
}

/**
 * Computes the `LegendList` `viewOffset` (with `viewPosition: 0`) so a message row lands
 * cleanly below the floating top glass header.
 */
export function computeJumpToRowViewOffset(topChromeHeight: number): number {
  return topChromeHeight + TURN_NAV_JUMP_TOP_OFFSET_PX;
}

/**
 * Computes the `LegendList` `viewOffset` (with `viewPosition: 0`) so an intra-reply heading
 * at `headingOffsetInRow` lands cleanly below the floating top header and contextual pill.
 */
export function computeJumpToHeadingViewOffset(topChromeHeight: number, headingOffsetInRow: number): number {
  const desiredScreenTop =
    topChromeHeight + MOBILE_NAV_PILL_GAP + MOBILE_NAV_PILL_HEIGHT + MOBILE_NAV_HEADING_BREATHING;
  return desiredScreenTop - headingOffsetInRow;
}

/**
 * Resolves the exact vertical offset of a heading inside its message row, falling back to a
 * proportional estimate if `onLayout` has not yet fired for that block.
 */
export function resolveHeadingOffsetInRow(params: {
  messageId: string;
  outline: readonly OutlineEntry[];
  sectionIndex: number;
  rowHeight: number;
  contentTopOffsets: ReadonlyMap<string, number>;
  headingOffsets: ReadonlyMap<string, ReadonlyMap<number, number>>;
}): { offset: number; measured: boolean } {
  const entry = params.outline[params.sectionIndex];
  const contentTop = params.contentTopOffsets.get(params.messageId) ?? 0;
  if (entry && entry.blockIndex !== undefined) {
    const measuredY = params.headingOffsets.get(params.messageId)?.get(entry.blockIndex);
    if (measuredY !== undefined) {
      return { offset: contentTop + measuredY, measured: true };
    }
  }
  const ratio = params.outline.length > 0 ? params.sectionIndex / params.outline.length : 0;
  return { offset: contentTop + Math.round(params.rowHeight * ratio), measured: false };
}

/**
 * Pure scroll-frame evaluator for Mobile dual-layer conversation navigation.
 * Returns the single unified contextual pill state plus active turn & section indices.
 */
export function computeMobileChatNavState(input: ComputeMobileChatNavInput): MobileChatNavSnapshot {
  const {
    messages,
    turns,
    rowHeights,
    contentTopOffsets,
    headingOffsets,
    foldedMessageIds,
    scrollY,
    viewportHeight,
    contentHeight,
    topChromeHeight,
    topPadding,
    bottomClearance,
    listHeaderHeight,
    turnPillAwake,
    keyboardVisible,
    jumpLock,
    nowMs = Date.now(),
  } = input;

  const totalTurns = turns.length;
  const canShowTurns = totalTurns >= TURN_NAV_MIN_ENTRIES;

  if (messages.length === 0 || viewportHeight <= 0) {
    return {
      ...EMPTY_MOBILE_NAV_SNAPSHOT,
      totalTurns,
      canShowTurns,
    };
  }

  // Build O(N) prefix-sum geometry map over loaded messages.
  const rowTops = new Float64Array(messages.length);
  const rowSizes = new Float64Array(messages.length);
  const indexById = new Map<string, number>();
  let cursor = topPadding + listHeaderHeight;
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    rowTops[i] = cursor;
    const h = rowHeights.get(msg.id) ?? msg.estimatedHeight;
    rowSizes[i] = h;
    indexById.set(msg.id, i);
    cursor += h;
  }

  const bandTop = scrollY + topChromeHeight;
  const bandBottom = scrollY + Math.max(topChromeHeight + 120, viewportHeight - bottomClearance);
  const visibleBandHeight = Math.max(120, bandBottom - bandTop);
  const activeLock = jumpLock && nowMs < jumpLock.expiresAt ? jumpLock : null;

  // Layer 2: O(log N) binary search for the active turn across the loaded transcript.
  let activeTurnIndex = -1;
  if (totalTurns > 0) {
    if (activeLock?.kind === 'turn' && activeLock.turnIndex !== undefined && activeLock.turnIndex < totalTurns) {
      activeTurnIndex = Math.max(0, activeLock.turnIndex);
    } else {
      activeTurnIndex = pickActiveTurnIndex(totalTurns, bandTop + TURN_NAV_ACTIVE_FUDGE_PX, (idx) => {
        const turn = turns[idx];
        if (!turn) return null;
        const msgIdx = indexById.get(turn.id);
        return msgIdx !== undefined ? (rowTops[msgIdx] ?? null) : null;
      });
    }
  }

  // Soft keyboard active -> hide contextual pill completely while keeping turn index accurate.
  if (keyboardVisible) {
    return {
      pillMode: 'hidden',
      activeMessageId: null,
      activeMessageIndex: -1,
      activeOutline: [],
      activeSectionIndex: -1,
      activeTurnIndex,
      totalTurns,
      canShowTurns,
    };
  }

  // Layer 1: Check whether an unfolded completed assistant message spans past the reading band.
  const pillBottomInContent = bandTop + MOBILE_NAV_PILL_GAP + MOBILE_NAV_PILL_HEIGHT;
  const readingLineY = pillBottomInContent + READING_LINE_SLACK_PX;

  let activeReply: MobileNavMessageMeta | null = null;
  let activeReplyTop = 0;
  let activeReplyHeight = 0;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.role !== 'assistant' || foldedMessageIds.has(msg.id)) continue;
    const top = rowTops[i]!;
    const height = rowSizes[i]!;
    const bottom = top + height;
    if (height <= visibleBandHeight) continue;
    if (top >= bandTop - MOBILE_NAV_PILL_GAP) continue;
    if (bottom < pillBottomInContent + READING_TAIL_EXIT_PX) continue;
    activeReply = msg;
    activeReplyTop = top;
    activeReplyHeight = height;
    break;
  }

  if (activeReply) {
    const hasOutline = activeReply.outline.length >= 2;
    let sectionIndex = -1;
    if (hasOutline) {
      if (
        activeLock &&
        activeLock.messageId === activeReply.id &&
        activeLock.kind === 'section' &&
        activeLock.sectionIndex !== undefined
      ) {
        sectionIndex = Math.max(0, Math.min(activeReply.outline.length - 1, activeLock.sectionIndex));
      } else if (activeLock && activeLock.messageId === activeReply.id && activeLock.kind === 'reply-start') {
        sectionIndex = -1;
      } else {
        sectionIndex = findActiveSectionIndex(activeReply.outline.length, readingLineY, (idx) => {
          const resolved = resolveHeadingOffsetInRow({
            messageId: activeReply.id,
            outline: activeReply.outline,
            sectionIndex: idx,
            rowHeight: activeReplyHeight,
            contentTopOffsets,
            headingOffsets,
          });
          return activeReplyTop + resolved.offset;
        });
      }
    }

    return {
      pillMode: hasOutline ? 'reply-outline' : 'reply-top',
      activeMessageId: activeReply.id,
      activeMessageIndex: activeReply.index,
      activeOutline: activeReply.outline,
      activeSectionIndex: sectionIndex,
      activeTurnIndex,
      totalTurns,
      canShowTurns,
    };
  }

  // Layer 2 contextual fallback: show lightweight turn index pill while browsing history.
  const effectiveContentHeight = Math.max(contentHeight, cursor);
  const distanceFromBottom = effectiveContentHeight - (scrollY + viewportHeight);
  const awayFromBottom = distanceFromBottom > MOBILE_NAV_BOTTOM_THRESHOLD;

  if (canShowTurns && activeTurnIndex >= 0 && awayFromBottom && turnPillAwake) {
    return {
      pillMode: 'turn-index',
      activeMessageId: null,
      activeMessageIndex: -1,
      activeOutline: [],
      activeSectionIndex: -1,
      activeTurnIndex,
      totalTurns,
      canShowTurns,
    };
  }

  return {
    pillMode: 'hidden',
    activeMessageId: null,
    activeMessageIndex: -1,
    activeOutline: [],
    activeSectionIndex: -1,
    activeTurnIndex,
    totalTurns,
    canShowTurns,
  };
}

/** Shallow structural comparison guard to prevent unnecessary React state updates on scroll. */
export function isMobileNavSnapshotEqual(a: MobileChatNavSnapshot, b: MobileChatNavSnapshot): boolean {
  return (
    a.pillMode === b.pillMode &&
    a.activeMessageId === b.activeMessageId &&
    a.activeMessageIndex === b.activeMessageIndex &&
    a.activeSectionIndex === b.activeSectionIndex &&
    a.activeTurnIndex === b.activeTurnIndex &&
    a.totalTurns === b.totalTurns &&
    a.canShowTurns === b.canShowTurns &&
    a.activeOutline.length === b.activeOutline.length
  );
}
