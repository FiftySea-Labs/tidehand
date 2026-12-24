import { createSignal, onCleanup } from 'solid-js';
import { go } from '../../../app/navigation';
import type { Conversation } from '../live-types';
import { beginSplitPaneResize } from './bot-page-actions';
import { observeHostWidth } from './older-pages-reclaim';

const SPLIT_MIN_WIDTH = 1040;

export interface UseBotSplitPaneParams {
  botId: () => string;
  selectedSessionId: () => string | undefined;
  sessions: () => Conversation[];
  isPanelOpen: () => boolean;
  togglePanel: () => void;
}

/**
 * Manages Desktop BOT side-by-side split-session state, workspace width observation,
 * pane swapping, and divider drag resizing.
 */
export function useBotSplitPane(params: UseBotSplitPaneParams) {
  const [workspaceWidth, setWorkspaceWidth] = createSignal(0);
  const [secondarySessionId, setSecondarySessionId] = createSignal<string>();
  const [splitRatio, setSplitRatio] = createSignal(50);
  const [draggingSplit, setDraggingSplit] = createSignal(false);
  const [focusedPane, setFocusedPane] = createSignal<'primary' | 'secondary'>('primary');
  let _mainHostEl: HTMLElement | undefined;
  let stopHostWidthObserver: (() => void) | undefined;

  onCleanup(() => stopHostWidthObserver?.());

  function bindMainHost(el: HTMLElement) {
    _mainHostEl = el;
    stopHostWidthObserver?.();
    stopHostWidthObserver = observeHostWidth(el, setWorkspaceWidth);
  }

  const canSplit = () => workspaceWidth() >= SPLIT_MIN_WIDTH;
  const splitActive = () =>
    Boolean(
      canSplit() &&
        secondarySessionId() &&
        secondarySessionId() !== params.selectedSessionId() &&
        params.sessions().some((s) => s.id === secondarySessionId() && !s.archived),
    );

  function openSplitSession(targetId: string) {
    if (!canSplit() || !targetId || targetId === params.selectedSessionId()) return;
    setSecondarySessionId(targetId);
    setFocusedPane('secondary');
    if (params.isPanelOpen()) params.togglePanel();
  }

  function swapSplitPanes() {
    const sec = secondarySessionId();
    const pri = params.selectedSessionId();
    if (!sec || !pri || sec === pri) return;
    setSecondarySessionId(pri);
    go(`bots/${params.botId()}/${sec}`);
  }

  function startSplitResize(event: PointerEvent, container: HTMLDivElement | undefined) {
    beginSplitPaneResize({
      container,
      event,
      onDragging: setDraggingSplit,
      onRatio: setSplitRatio,
    });
  }

  return {
    secondarySessionId,
    setSecondarySessionId,
    splitRatio,
    draggingSplit,
    focusedPane,
    setFocusedPane,
    canSplit,
    splitActive,
    bindMainHost,
    openSplitSession,
    swapSplitPanes,
    startSplitResize,
  };
}
