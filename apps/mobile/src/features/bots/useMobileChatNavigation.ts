import { useCallback, useEffect, useMemo, useRef } from 'react';
import { Platform, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native';
import type { LegendListRef } from '@legendapp/list';
import * as Haptics from 'expo-haptics';
import {
  deriveTurnNavEntries,
  type OutlineEntry,
  type TurnNavEntry,
  type TurnSourceMessage,
} from '@tidehand/composer-kit';
import { parseRichBlocksCached } from './richContentCache';
import {
  computeJumpToHeadingViewOffset,
  computeJumpToRowViewOffset,
  computeMobileChatNavState,
  EMPTY_MOBILE_NAV_SNAPSHOT,
  estimateMessageRowHeight,
  extractRichBlockOutline,
  isMobileNavSnapshotEqual,
  MOBILE_NAV_IDLE_HIDE_MS,
  MOBILE_NAV_JUMP_LOCK_MS,
  resolveHeadingOffsetInRow,
  type MobileChatNavJumpLock,
  type MobileChatNavSnapshot,
  type MobileNavMessageMeta,
} from './mobileChatNavigationModel';

export type MobileNavSheetTab = 'outline' | 'turns';

export interface MobileNavSheetState {
  readonly open: boolean;
  readonly tab: MobileNavSheetTab;
}

export interface MobileNavSourceMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant' | 'system';
  readonly text: string;
  readonly createdAt?: number;
  readonly senderLabel?: string;
  readonly attachmentNames?: readonly string[];
  readonly attachmentCount?: number;
  readonly steered?: boolean;
  readonly kind?: string;
}

export interface MobileChatNavController {
  /** External-store subscription for pill & sheet consumers (zero parent screen re-renders). */
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => MobileChatNavSnapshot;
  getSheetState: () => MobileNavSheetState;
  getTurns: () => readonly TurnNavEntry[];
  /** Lookup cached H1-H4 outline for a message ID (empty if < 2 headings). */
  getOutlineForMessage: (messageId: string) => readonly OutlineEntry[];
  /** Zero-re-render layout & scroll handlers attached to list and rows. */
  onRowLayout: (messageId: string, height: number) => void;
  onContentTopLayout: (messageId: string, y: number) => void;
  onHeadingLayout: (messageId: string, blockIndex: number, y: number) => void;
  onMessageFoldChange: (messageId: string, folded: boolean) => void;
  onListHeaderLayout: (height: number) => void;
  onScroll: (ev: NativeSyntheticEvent<NativeScrollEvent>, options?: { wake?: boolean }) => void;
  onScrollBeginDrag: () => void;
  /** Navigation & sheet actions. */
  openSheet: (preferredTab?: MobileNavSheetTab) => void;
  toggleSheet: () => void;
  closeSheet: () => void;
  setSheetTab: (tab: MobileNavSheetTab) => void;
  jumpToReplyStart: (messageId?: string) => void;
  jumpToSection: (sectionIndex: number, messageId?: string) => void;
  jumpToTurn: (turnIndex: number) => void;
  stepTurn: (delta: -1 | 1) => boolean;
}

export interface UseMobileChatNavigationOptions {
  readonly sessionKey: string | undefined;
  readonly messages: readonly MobileNavSourceMessage[];
  readonly listRef: React.RefObject<LegendListRef | null>;
  readonly topChromeHeight: number;
  readonly topPadding: number;
  readonly bottomClearance: number;
  readonly keyboardVisible: boolean;
  readonly reduceMotion: boolean;
  readonly onBeforeNavigate: () => void;
}

/**
 * Scroll-isolated dual-layer navigation controller for Mobile BOT and Group chats.
 * Stores all row heights, heading offsets, and scroll metrics inside mutable refs and
 * notifies only the floating pill and sheet via an external-store subscription so
 * high-frequency scrolling never re-renders the chat screen or `LegendList`.
 */
export function useMobileChatNavigation(options: UseMobileChatNavigationOptions): MobileChatNavController {
  const {
    sessionKey,
    messages,
    listRef,
    topChromeHeight,
    topPadding,
    bottomClearance,
    keyboardVisible,
    reduceMotion,
    onBeforeNavigate,
  } = options;

  // Derive normalized outlines (from cached rich blocks) and cross-message turn entries.
  const derived = useMemo(() => {
    const meta: MobileNavMessageMeta[] = [];
    const outlineById = new Map<string, readonly OutlineEntry[]>();
    const turnInputs: TurnSourceMessage[] = [];

    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i]!;
      let outline: readonly OutlineEntry[] = [];
      if (msg.role === 'assistant' && msg.text.length > 0 && msg.kind !== 'delegation_result') {
        const blocks = parseRichBlocksCached(msg.text);
        outline = extractRichBlockOutline(blocks);
      }
      if (outline.length >= 2) {
        outlineById.set(msg.id, outline);
      }
      meta.push({
        id: msg.id,
        index: i,
        role: msg.role,
        outline,
        estimatedHeight: estimateMessageRowHeight(msg.role, msg.text),
      });
      turnInputs.push({
        id: msg.id,
        role: msg.role,
        text: msg.text,
        createdAt: msg.createdAt,
        senderLabel: msg.senderLabel,
        attachmentNames: msg.attachmentNames,
        attachmentCount: msg.attachmentCount,
        steered: msg.steered,
        kind: msg.kind,
      });
    }

    const turns = deriveTurnNavEntries(turnInputs);
    return { meta, outlineById, turns };
  }, [messages]);

  const derivedRef = useRef(derived);
  derivedRef.current = derived;

  const envRef = useRef({
    listRef,
    topChromeHeight,
    topPadding,
    bottomClearance,
    keyboardVisible,
    reduceMotion,
    onBeforeNavigate,
  });
  envRef.current = {
    listRef,
    topChromeHeight,
    topPadding,
    bottomClearance,
    keyboardVisible,
    reduceMotion,
    onBeforeNavigate,
  };

  // Mutable geometry & state refs (zero React re-renders on layout/scroll).
  const rowHeightsRef = useRef(new Map<string, number>());
  const contentTopOffsetsRef = useRef(new Map<string, number>());
  const headingOffsetsRef = useRef(new Map<string, Map<number, number>>());
  const foldedIdsRef = useRef(new Set<string>());
  const listHeaderHeightRef = useRef(0);
  const scrollMetricsRef = useRef({ scrollY: 0, viewportHeight: 0, contentHeight: 0 });
  const jumpLockRef = useRef<MobileChatNavJumpLock | null>(null);
  const turnPillAwakeRef = useRef(false);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const jumpLockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingAdjustRef = useRef<{
    messageId: string;
    messageIndex: number;
    sectionIndex: number;
    blockIndex: number;
  } | null>(null);
  const rafIdRef = useRef<number | null>(null);

  const snapshotRef = useRef<MobileChatNavSnapshot>(EMPTY_MOBILE_NAV_SNAPSHOT);
  const sheetStateRef = useRef<MobileNavSheetState>({ open: false, tab: 'turns' });
  const listenersRef = useRef(new Set<() => void>());

  const emit = useCallback(() => {
    for (const listener of listenersRef.current) {
      listener();
    }
  }, []);

  const recomputeNow = useCallback(() => {
    const env = envRef.current;
    const { meta, turns } = derivedRef.current;
    const metrics = scrollMetricsRef.current;
    const next = computeMobileChatNavState({
      messages: meta,
      turns,
      rowHeights: rowHeightsRef.current,
      contentTopOffsets: contentTopOffsetsRef.current,
      headingOffsets: headingOffsetsRef.current,
      foldedMessageIds: foldedIdsRef.current,
      scrollY: metrics.scrollY,
      viewportHeight: metrics.viewportHeight,
      contentHeight: metrics.contentHeight,
      topChromeHeight: env.topChromeHeight,
      topPadding: env.topPadding,
      bottomClearance: env.bottomClearance,
      listHeaderHeight: listHeaderHeightRef.current,
      turnPillAwake: turnPillAwakeRef.current,
      keyboardVisible: env.keyboardVisible,
      jumpLock: jumpLockRef.current,
    });
    if (!isMobileNavSnapshotEqual(snapshotRef.current, next)) {
      snapshotRef.current = next;
      emit();
    }
  }, [emit]);

  const scheduleRecompute = useCallback(() => {
    if (rafIdRef.current !== null) return;
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null;
      recomputeNow();
    });
  }, [recomputeNow]);

  const wakeTurnPill = useCallback(() => {
    const wasAwake = turnPillAwakeRef.current;
    turnPillAwakeRef.current = true;
    if (idleTimerRef.current) {
      clearTimeout(idleTimerRef.current);
    }
    idleTimerRef.current = setTimeout(() => {
      idleTimerRef.current = null;
      turnPillAwakeRef.current = false;
      recomputeNow();
    }, MOBILE_NAV_IDLE_HIDE_MS);
    if (!wasAwake) {
      scheduleRecompute();
    }
  }, [recomputeNow, scheduleRecompute]);

  const clearJumpLock = useCallback(() => {
    jumpLockRef.current = null;
    pendingAdjustRef.current = null;
    if (jumpLockTimerRef.current) {
      clearTimeout(jumpLockTimerRef.current);
      jumpLockTimerRef.current = null;
    }
  }, []);

  const setJumpLock = useCallback(
    (lock: Omit<MobileChatNavJumpLock, 'expiresAt'>) => {
      clearJumpLock();
      jumpLockRef.current = {
        ...lock,
        expiresAt: Date.now() + MOBILE_NAV_JUMP_LOCK_MS,
      };
      jumpLockTimerRef.current = setTimeout(() => {
        jumpLockTimerRef.current = null;
        jumpLockRef.current = null;
        recomputeNow();
      }, MOBILE_NAV_JUMP_LOCK_MS);
    },
    [clearJumpLock, recomputeNow],
  );

  // Reset per-session caches whenever switching conversations.
  useEffect(() => {
    rowHeightsRef.current.clear();
    contentTopOffsetsRef.current.clear();
    headingOffsetsRef.current.clear();
    foldedIdsRef.current.clear();
    listHeaderHeightRef.current = 0;
    scrollMetricsRef.current = { scrollY: 0, viewportHeight: 0, contentHeight: 0 };
    turnPillAwakeRef.current = false;
    clearJumpLock();
    if (idleTimerRef.current) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    if (sheetStateRef.current.open) {
      sheetStateRef.current = { open: false, tab: 'turns' };
    }
    snapshotRef.current = EMPTY_MOBILE_NAV_SNAPSHOT;
    emit();
  }, [clearJumpLock, emit, sessionKey]);

  // Re-evaluate when messages, turns, keyboard state, or chrome metrics change.
  useEffect(() => {
    recomputeNow();
  }, [bottomClearance, derived, keyboardVisible, recomputeNow, topChromeHeight, topPadding]);

  useEffect(() => {
    return () => {
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
      if (jumpLockTimerRef.current) clearTimeout(jumpLockTimerRef.current);
      if (rafIdRef.current !== null) cancelAnimationFrame(rafIdRef.current);
    };
  }, []);

  const triggerSelectionHaptic = useCallback(() => {
    if (Platform.OS === 'ios' || Platform.OS === 'android') {
      void Haptics.selectionAsync().catch(() => {});
    }
  }, []);

  const onRowLayout = useCallback(
    (messageId: string, height: number) => {
      if (!Number.isFinite(height) || height <= 0) return;
      const prev = rowHeightsRef.current.get(messageId);
      if (prev !== undefined && Math.abs(prev - height) < 1) return;
      rowHeightsRef.current.set(messageId, height);
      scheduleRecompute();
    },
    [scheduleRecompute],
  );

  const onContentTopLayout = useCallback(
    (messageId: string, y: number) => {
      if (!Number.isFinite(y) || y < 0) return;
      const prev = contentTopOffsetsRef.current.get(messageId);
      if (prev !== undefined && Math.abs(prev - y) < 1) return;
      contentTopOffsetsRef.current.set(messageId, y);
      scheduleRecompute();
    },
    [scheduleRecompute],
  );

  const onHeadingLayout = useCallback(
    (messageId: string, blockIndex: number, y: number) => {
      if (!Number.isFinite(y) || y < 0) return;
      let perMsg = headingOffsetsRef.current.get(messageId);
      if (!perMsg) {
        perMsg = new Map<number, number>();
        headingOffsetsRef.current.set(messageId, perMsg);
      }
      const prev = perMsg.get(blockIndex);
      if (prev !== undefined && Math.abs(prev - y) < 1) return;
      perMsg.set(blockIndex, y);

      // If we just jumped to this heading before its exact y was measured, apply one silent correction.
      const pending = pendingAdjustRef.current;
      if (pending && pending.messageId === messageId && pending.blockIndex === blockIndex) {
        pendingAdjustRef.current = null;
        const env = envRef.current;
        const contentTop = contentTopOffsetsRef.current.get(messageId) ?? 0;
        const viewOffset = computeJumpToHeadingViewOffset(env.topChromeHeight, contentTop + y);
        env.listRef.current?.scrollToIndex({
          index: pending.messageIndex,
          viewPosition: 0,
          viewOffset,
          animated: false,
        });
      }

      scheduleRecompute();
    },
    [scheduleRecompute],
  );

  const onMessageFoldChange = useCallback(
    (messageId: string, folded: boolean) => {
      const had = foldedIdsRef.current.has(messageId);
      if (had === folded) return;
      if (folded) {
        foldedIdsRef.current.add(messageId);
      } else {
        foldedIdsRef.current.delete(messageId);
      }
      scheduleRecompute();
    },
    [scheduleRecompute],
  );

  const onListHeaderLayout = useCallback(
    (height: number) => {
      if (!Number.isFinite(height) || height < 0) return;
      if (Math.abs(listHeaderHeightRef.current - height) < 1) return;
      listHeaderHeightRef.current = height;
      scheduleRecompute();
    },
    [scheduleRecompute],
  );

  const onScroll = useCallback(
    (ev: NativeSyntheticEvent<NativeScrollEvent>, options?: { wake?: boolean }) => {
      const { contentOffset, contentSize, layoutMeasurement } = ev.nativeEvent;
      scrollMetricsRef.current = {
        scrollY: Math.max(0, contentOffset.y),
        viewportHeight: layoutMeasurement.height,
        contentHeight: contentSize.height,
      };
      if (options?.wake !== false) {
        wakeTurnPill();
      }
      scheduleRecompute();
    },
    [scheduleRecompute, wakeTurnPill],
  );

  const onScrollBeginDrag = useCallback(() => {
    clearJumpLock();
    wakeTurnPill();
  }, [clearJumpLock, wakeTurnPill]);

  const openSheet = useCallback(
    (preferredTab?: MobileNavSheetTab) => {
      const snap = snapshotRef.current;
      const hasOutline = snap.activeOutline.length >= 2;
      const hasTurns = derivedRef.current.turns.length >= 1;
      if (!hasOutline && !hasTurns) return;
      const tab: MobileNavSheetTab =
        preferredTab === 'outline'
          ? hasOutline
            ? 'outline'
            : 'turns'
          : preferredTab === 'turns'
            ? hasTurns
              ? 'turns'
              : 'outline'
            : hasOutline
              ? 'outline'
              : 'turns';
      sheetStateRef.current = { open: true, tab };
      triggerSelectionHaptic();
      emit();
    },
    [emit, triggerSelectionHaptic],
  );

  const closeSheet = useCallback(() => {
    if (!sheetStateRef.current.open) return;
    sheetStateRef.current = { ...sheetStateRef.current, open: false };
    emit();
  }, [emit]);

  const toggleSheet = useCallback(() => {
    if (sheetStateRef.current.open) {
      closeSheet();
    } else {
      openSheet();
    }
  }, [closeSheet, openSheet]);

  const setSheetTab = useCallback(
    (tab: MobileNavSheetTab) => {
      if (sheetStateRef.current.tab === tab) return;
      sheetStateRef.current = { ...sheetStateRef.current, tab };
      triggerSelectionHaptic();
      emit();
    },
    [emit, triggerSelectionHaptic],
  );

  const jumpToReplyStart = useCallback(
    (explicitMessageId?: string) => {
      const snap = snapshotRef.current;
      const targetId = explicitMessageId ?? snap.activeMessageId;
      if (!targetId) return;
      const meta = derivedRef.current.meta.find((m) => m.id === targetId);
      if (!meta) return;
      const env = envRef.current;
      env.onBeforeNavigate();
      triggerSelectionHaptic();
      setJumpLock({ kind: 'reply-start', messageId: targetId });
      env.listRef.current?.scrollToIndex({
        index: meta.index,
        viewPosition: 0,
        viewOffset: computeJumpToRowViewOffset(env.topChromeHeight),
        animated: !env.reduceMotion,
      });
      recomputeNow();
    },
    [recomputeNow, setJumpLock, triggerSelectionHaptic],
  );

  const jumpToSection = useCallback(
    (sectionIndex: number, explicitMessageId?: string) => {
      const snap = snapshotRef.current;
      const targetId = explicitMessageId ?? snap.activeMessageId;
      if (!targetId) return;
      const meta = derivedRef.current.meta.find((m) => m.id === targetId);
      if (!meta || sectionIndex < 0 || sectionIndex >= meta.outline.length) return;
      const env = envRef.current;
      env.onBeforeNavigate();
      triggerSelectionHaptic();
      setJumpLock({ kind: 'section', messageId: targetId, sectionIndex });

      const rowHeight = rowHeightsRef.current.get(targetId) ?? meta.estimatedHeight;
      const resolved = resolveHeadingOffsetInRow({
        messageId: targetId,
        outline: meta.outline,
        sectionIndex,
        rowHeight,
        contentTopOffsets: contentTopOffsetsRef.current,
        headingOffsets: headingOffsetsRef.current,
      });
      const entry = meta.outline[sectionIndex];
      if (!resolved.measured && entry?.blockIndex !== undefined) {
        pendingAdjustRef.current = {
          messageId: targetId,
          messageIndex: meta.index,
          sectionIndex,
          blockIndex: entry.blockIndex,
        };
      }
      const viewOffset = computeJumpToHeadingViewOffset(env.topChromeHeight, resolved.offset);
      env.listRef.current?.scrollToIndex({
        index: meta.index,
        viewPosition: 0,
        viewOffset,
        animated: !env.reduceMotion,
      });
      recomputeNow();
    },
    [recomputeNow, setJumpLock, triggerSelectionHaptic],
  );

  const jumpToTurn = useCallback(
    (turnIndex: number) => {
      const { turns, meta } = derivedRef.current;
      if (turnIndex < 0 || turnIndex >= turns.length) return;
      const turn = turns[turnIndex]!;
      const targetMeta = meta.find((m) => m.id === turn.id);
      if (!targetMeta) return;
      const env = envRef.current;
      env.onBeforeNavigate();
      triggerSelectionHaptic();
      wakeTurnPill();
      setJumpLock({ kind: 'turn', turnIndex });
      env.listRef.current?.scrollToIndex({
        index: targetMeta.index,
        viewPosition: 0,
        viewOffset: computeJumpToRowViewOffset(env.topChromeHeight),
        animated: !env.reduceMotion,
      });
      recomputeNow();
    },
    [recomputeNow, setJumpLock, triggerSelectionHaptic, wakeTurnPill],
  );

  const stepTurn = useCallback(
    (delta: -1 | 1): boolean => {
      const { turns } = derivedRef.current;
      if (turns.length === 0) return false;
      const current = snapshotRef.current.activeTurnIndex;
      const base = current >= 0 ? current : delta < 0 ? turns.length - 1 : 0;
      const nextIndex = Math.max(0, Math.min(turns.length - 1, base + delta));
      if (nextIndex === current && current >= 0) return false;
      jumpToTurn(nextIndex);
      return true;
    },
    [jumpToTurn],
  );

  const subscribe = useCallback((listener: () => void) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const getSnapshot = useCallback(() => snapshotRef.current, []);
  const getSheetState = useCallback(() => sheetStateRef.current, []);
  const getTurns = useCallback(() => derivedRef.current.turns, []);
  const getOutlineForMessage = useCallback(
    (messageId: string) => derivedRef.current.outlineById.get(messageId) ?? [],
    [],
  );

  return useMemo<MobileChatNavController>(
    () => ({
      subscribe,
      getSnapshot,
      getSheetState,
      getTurns,
      getOutlineForMessage,
      onRowLayout,
      onContentTopLayout,
      onHeadingLayout,
      onMessageFoldChange,
      onListHeaderLayout,
      onScroll,
      onScrollBeginDrag,
      openSheet,
      toggleSheet,
      closeSheet,
      setSheetTab,
      jumpToReplyStart,
      jumpToSection,
      jumpToTurn,
      stepTurn,
    }),
    [
      closeSheet,
      getOutlineForMessage,
      getSheetState,
      getSnapshot,
      getTurns,
      jumpToReplyStart,
      jumpToSection,
      jumpToTurn,
      onContentTopLayout,
      onHeadingLayout,
      onListHeaderLayout,
      onMessageFoldChange,
      onRowLayout,
      onScroll,
      onScrollBeginDrag,
      openSheet,
      setSheetTab,
      stepTurn,
      subscribe,
      toggleSheet,
    ],
  );
}
