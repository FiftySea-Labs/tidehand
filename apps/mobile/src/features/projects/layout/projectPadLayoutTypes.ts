/**
 * Domain types for the Pad (`width >= 700pt`) Project Workbench layout,
 * four-state reading assistant (`full | minimized | floating | split`),
 * and multi-pane draggable dividers.
 */

export type ProjectPadViewportTier = 'compact' | 'medium' | 'regular' | 'pro_wide';

export type ProjectPadChatMode = 'full' | 'minimized' | 'floating' | 'split';

export type ProjectPadExpandedChatPref = 'floating' | 'split';

export type ProjectPadTopTab = 'home' | 'flows' | 'schedules';

export type ProjectPadRailTab = 'files' | 'history' | 'checklist';

export type ProjectFloatingAnchor = 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';

export type ProjectMinimizedCorner = 'bottom-right' | 'bottom-left';

export interface ProjectPadFloatingRect {
  anchor: ProjectFloatingAnchor;
  /** Free offset delta from the resolved anchor origin (`0, 0` when snapped cleanly to the corner). */
  offsetX: number;
  offsetY: number;
  width: number;
  height: number;
}

export interface PersistedProjectPadLayoutPrefs {
  railWidth: number;
  railCollapsed: boolean;
  splitChatWidth: number;
  expandedChatMode?: ProjectPadExpandedChatPref;
  floatingRect: ProjectPadFloatingRect;
  minimizedCorner: ProjectMinimizedCorner;
  dualDocRatio: number;
  pdfNotesWidth: number;
  contextRailOpen: boolean;
}

export const PAD_WORKBENCH_MIN_WIDTH = 700;
export const PAD_DOCKED_RAIL_MIN_WIDTH = 900;
export const PAD_DUAL_DOC_MIN_WIDTH = 1024;
export const PAD_DEFAULT_SPLIT_PREF_MIN_WIDTH = 1100;
export const PAD_PRO_WIDE_MIN_WIDTH = 1180;

export const PAD_RAIL_DEFAULT_WIDTH = 256;
export const PAD_RAIL_MIN_WIDTH = 220;
export const PAD_RAIL_MAX_WIDTH = 360;
export const PAD_RAIL_SNAP_COLLAPSE_THRESHOLD = 152;
export const PAD_OVERLAY_DRAWER_WIDTH = 284;

export const PAD_SPLIT_CHAT_DEFAULT_WIDTH = 348;
export const PAD_SPLIT_CHAT_WIDE_DEFAULT_WIDTH = 380;
export const PAD_SPLIT_CHAT_MIN_WIDTH = 300;
export const PAD_SPLIT_CHAT_MAX_WIDTH = 520;
export const PAD_DOC_STAGE_MIN_FLOOR = 400;

export const PAD_CONTEXT_RAIL_WIDTH = 224;

export const PAD_FLOATING_DEFAULT_WIDTH = 368;
export const PAD_FLOATING_DEFAULT_HEIGHT = 496;
export const PAD_FLOATING_MIN_WIDTH = 336;
export const PAD_FLOATING_MAX_WIDTH = 480;
export const PAD_FLOATING_MIN_HEIGHT = 392;
export const PAD_FLOATING_MAX_HEIGHT = 660;
export const PAD_FLOATING_EDGE_SAFE_X = 20;
export const PAD_FLOATING_EDGE_SAFE_Y = 16;
/** Top clearance below the 36pt multi-tab bar + 42pt breadcrumb/folder toolbar when keyboard is closed. */
export const PAD_FLOATING_TOP_SAFE_Y = 84;
export const PAD_FLOATING_MAGNETIC_SNAP_DIST = 48;

export const PAD_DUAL_DOC_DEFAULT_RATIO = 0.5;
export const PAD_DUAL_DOC_MIN_RATIO = 0.35;
export const PAD_DUAL_DOC_MAX_RATIO = 0.65;

export const PAD_PDF_NOTES_DEFAULT_WIDTH = 320;
export const PAD_PDF_NOTES_MIN_WIDTH = 260;
export const PAD_PDF_NOTES_MAX_WIDTH = 460;
