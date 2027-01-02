import type { ConversationRuntimeState } from '@tidehand/composer-kit';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTabletShell } from '../../../components/AdaptiveTabletShell';
import { hasActiveModalKeyScope } from '../../keyboard/keyCommands';
import { useKeyCommand } from '../../keyboard/useKeyCommand';
import type { MobileProjectConversationSummary } from '../projectClient';
import { resolveProjectConversationState } from '../projectConversationHelpers';
import type { ProjectQuickOpenMode } from '../workbench/MobileProjectQuickOpenModal';
import {
  resolvePreferredExpandedChatMode,
  resolveProjectPadWorkbenchGeometry,
  resolveReadingChatModeTransition,
} from './projectPadLayoutGeometry';
import { useProjectPadLayoutPrefs, writeLastActiveMobileProjectId } from './projectPadLayoutStore';
import { PAD_PRO_WIDE_MIN_WIDTH, type ProjectPadChatMode, type ProjectPadTopTab } from './projectPadLayoutTypes';

export interface ProjectQuickOpenDialogState {
  open: boolean;
  initialQuery?: string;
  initialMode?: ProjectQuickOpenMode;
}

export function useProjectPadWorkbench(params: {
  pinScopeKey: string;
  hostPrincipalScope: string;
  projectId?: string;
  isProjectUnarchived: boolean;
  isFocused: boolean;
  viewportWidth: number;
  canChatInProject: boolean;
  hasActiveStageTarget: boolean;
  hasSecondaryDoc: boolean;
  enrichedConvs: readonly MobileProjectConversationSummary[];
  activeEntity: { kind: 'bot' | 'group'; id: string } | null;
  effectiveSessionId?: string;
}) {
  const shell = useTabletShell();
  const [layoutPrefs, patchLayoutPrefs] = useProjectPadLayoutPrefs(params.pinScopeKey, params.viewportWidth);
  const [padTopTab, setPadTopTab] = useState<ProjectPadTopTab>('home');
  const [railDrawerOpen, setRailDrawerOpen] = useState(false);
  const [zenMode, setZenMode] = useState(false);
  const [quickOpenState, setQuickOpenState] = useState<ProjectQuickOpenDialogState>({ open: false });
  const [requestedChatMode, setRequestedChatMode] = useState<ProjectPadChatMode>('full');

  const prevHasActiveTargetRef = useRef(false);
  const suspendedContextForSplitRef = useRef(false);

  // Reset transient workbench chrome on project/scope switch.
  useEffect(() => {
    setPadTopTab('home');
    setRailDrawerOpen(false);
    setZenMode(false);
    setQuickOpenState({ open: false });
    setRequestedChatMode('full');
    prevHasActiveTargetRef.current = false;
    suspendedContextForSplitRef.current = false;
  }, [params.pinScopeKey]);

  // Close transient overlays when leaving the screen.
  useEffect(() => {
    if (!params.isFocused) {
      setRailDrawerOpen(false);
      setQuickOpenState({ open: false });
    }
  }, [params.isFocused]);

  // Exit Zen Mode automatically if the active reading target closes.
  useEffect(() => {
    if (!params.hasActiveStageTarget && zenMode) {
      setZenMode(false);
    }
  }, [params.hasActiveStageTarget, zenMode]);

  // 4-state reading assistant lifecycle:
  // - No active target -> 'full'
  // - Opening first doc/folder from 'full' -> 'minimized'
  // - Switching sibling docs/folders -> preserves 'minimized' | 'floating' | 'split'
  useEffect(() => {
    const hadPreviousTarget = prevHasActiveTargetRef.current;
    prevHasActiveTargetRef.current = params.hasActiveStageTarget;
    setRequestedChatMode((currentMode) =>
      resolveReadingChatModeTransition({
        currentMode,
        hasActiveTarget: params.hasActiveStageTarget,
        hadPreviousTarget,
      }),
    );
  }, [params.hasActiveStageTarget]);

  const geometry = useMemo(
    () =>
      resolveProjectPadWorkbenchGeometry({
        viewportWidth: params.viewportWidth,
        topTab: padTopTab,
        zenMode,
        canChatInProject: params.canChatInProject,
        hasActiveStageTarget: params.hasActiveStageTarget,
        hasSecondaryDoc: params.hasSecondaryDoc,
        requestedChatMode,
        prefs: layoutPrefs,
        contextRailRequested: layoutPrefs.contextRailOpen,
      }),
    [
      layoutPrefs,
      padTopTab,
      params.canChatInProject,
      params.hasActiveStageTarget,
      params.hasSecondaryDoc,
      params.viewportWidth,
      requestedChatMode,
      zenMode,
    ],
  );

  // Synchronize global AdaptiveTabletShell rail visibility with Project Zen Mode.
  const setShellZen = shell.setZenModeActive;
  const effectiveZenActive = Boolean(
    params.isFocused && geometry.isPadWorkbench && zenMode && params.hasActiveStageTarget,
  );
  useEffect(() => {
    setShellZen?.(effectiveZenActive);
    return () => {
      setShellZen?.(false);
    };
  }, [effectiveZenActive, setShellZen]);

  // Remember the active unarchived project for Pad Projects-tab auto-resume.
  useEffect(() => {
    if (params.isFocused && geometry.isPadWorkbench && params.projectId && params.isProjectUnarchived) {
      writeLastActiveMobileProjectId(params.hostPrincipalScope, params.projectId);
    }
  }, [
    geometry.isPadWorkbench,
    params.hostPrincipalScope,
    params.isFocused,
    params.isProjectUnarchived,
    params.projectId,
  ]);

  const setChatMode = useCallback(
    (next: ProjectPadChatMode, persistPref = false) => {
      setRequestedChatMode(next);
      const prefPatch =
        persistPref && (next === 'floating' || next === 'split') ? { expandedChatMode: next } : undefined;

      if (next === 'split' && params.viewportWidth < PAD_PRO_WIDE_MIN_WIDTH && layoutPrefs.contextRailOpen) {
        suspendedContextForSplitRef.current = true;
        patchLayoutPrefs({ contextRailOpen: false, ...prefPatch });
        return;
      }
      if (next !== 'split' && suspendedContextForSplitRef.current) {
        suspendedContextForSplitRef.current = false;
        patchLayoutPrefs({ contextRailOpen: true, ...prefPatch });
        return;
      }
      if (prefPatch) {
        patchLayoutPrefs(prefPatch);
      }
    },
    [layoutPrefs.contextRailOpen, params.viewportWidth, patchLayoutPrefs],
  );

  const expandChat = useCallback(() => {
    setPadTopTab('home');
    if (zenMode) setZenMode(false);
    if (!params.hasActiveStageTarget) {
      setRequestedChatMode('full');
      return;
    }
    const preferred = resolvePreferredExpandedChatMode({
      storedPref: layoutPrefs.expandedChatMode,
      viewportWidth: params.viewportWidth,
      canSplitChat: geometry.canSplitChat,
      hasSecondaryDoc: params.hasSecondaryDoc,
    });
    setChatMode(preferred, false);
  }, [
    geometry.canSplitChat,
    layoutPrefs.expandedChatMode,
    params.hasActiveStageTarget,
    params.hasSecondaryDoc,
    params.viewportWidth,
    setChatMode,
    zenMode,
  ]);

  const toggleAssistantFromViewerHeader = useCallback(() => {
    if (geometry.displayedChatMode === 'minimized') {
      expandChat();
    } else {
      setChatMode('minimized', false);
    }
  }, [expandChat, geometry.displayedChatMode, setChatMode]);

  const toggleLeftRail = useCallback(() => {
    if (geometry.canDockRail) {
      patchLayoutPrefs({ railCollapsed: !layoutPrefs.railCollapsed });
    } else if (geometry.canUseRailDrawer) {
      setRailDrawerOpen((v) => !v);
    }
  }, [geometry.canDockRail, geometry.canUseRailDrawer, layoutPrefs.railCollapsed, patchLayoutPrefs]);

  const closeRailDrawer = useCallback(() => setRailDrawerOpen(false), []);

  const toggleContextRail = useCallback(() => {
    suspendedContextForSplitRef.current = false;
    patchLayoutPrefs({ contextRailOpen: !layoutPrefs.contextRailOpen });
  }, [layoutPrefs.contextRailOpen, patchLayoutPrefs]);

  const toggleZenMode = useCallback(() => {
    if (!params.hasActiveStageTarget) return;
    setZenMode((v) => !v);
  }, [params.hasActiveStageTarget]);

  const exitZenMode = useCallback(() => setZenMode(false), []);

  // Safe graded Escape for Pad Workbench overlays: exits Zen Mode or minimizes floating chat,
  // while respecting modal scopes and never closing the active document.
  const floatingChatOpen = geometry.isPadWorkbench && geometry.displayedChatMode === 'floating';
  useKeyCommand(
    'escape',
    () => {
      if (hasActiveModalKeyScope()) return false;
      if (zenMode) {
        setZenMode(false);
        return true;
      }
      if (floatingChatOpen) {
        setChatMode('minimized', false);
        return true;
      }
      return false;
    },
    params.isFocused && Boolean(zenMode || floatingChatOpen),
  );

  const openQuickSearch = useCallback((opts?: { initialQuery?: string; initialMode?: ProjectQuickOpenMode }) => {
    setQuickOpenState({
      open: true,
      initialQuery: opts?.initialQuery,
      initialMode: opts?.initialMode,
    });
  }, []);

  const closeQuickSearch = useCallback(() => {
    setQuickOpenState({ open: false });
  }, []);

  const minimizedRuntimeState = useMemo<ConversationRuntimeState>(() => {
    const activeConv = params.enrichedConvs.find((conv) => conv.sessionId === params.effectiveSessionId);
    const activeState = activeConv ? resolveProjectConversationState(activeConv) : 'idle';
    if (activeState !== 'idle') return activeState;
    if (params.activeEntity) {
      const siblingAwaiting = params.enrichedConvs.find(
        (conv) =>
          !conv.archived &&
          conv.kind === params.activeEntity?.kind &&
          conv.entityId === params.activeEntity?.id &&
          resolveProjectConversationState(conv) === 'awaiting',
      );
      if (siblingAwaiting) return 'awaiting';
    }
    return 'idle';
  }, [params.activeEntity, params.effectiveSessionId, params.enrichedConvs]);

  return {
    geometry,
    layoutPrefs,
    patchLayoutPrefs,
    padTopTab,
    setPadTopTab,
    railDrawerOpen,
    closeRailDrawer,
    zenMode,
    toggleZenMode,
    exitZenMode,
    quickOpenState,
    openQuickSearch,
    closeQuickSearch,
    setChatMode,
    expandChat,
    toggleAssistantFromViewerHeader,
    toggleLeftRail,
    toggleContextRail,
    minimizedRuntimeState,
  };
}
