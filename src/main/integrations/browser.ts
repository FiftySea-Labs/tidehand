import type { BrowserSettingsState } from '../../shared/browser';
import type { ToolDefinition } from '../../shared/host';
import {
  BROWSER_ACT_SPEC,
  BROWSER_CONSOLE_NETWORK_SPEC,
  BROWSER_DIALOG_SPEC,
  BROWSER_EVALUATE_SPEC,
  BROWSER_EXPORT_PDF_SPEC,
  BROWSER_FILL_SECRET_SPEC,
  BROWSER_HANDOFF_SPEC,
  BROWSER_OPEN_SPEC,
  BROWSER_READ_SPEC,
  BROWSER_RUN_SCRIPT_SPEC,
  BROWSER_SCREENSHOT_SPEC,
  BROWSER_SNAPSHOT_SPEC,
  BROWSER_TABS_SPEC,
  BROWSER_UPLOAD_SPEC,
  BUILTIN_BROWSER_SPECS,
  BUILTIN_BROWSER_TOOL_NAMES,
  chromiumBinaryCandidates,
  createBuiltInBrowser,
  defaultBrowserProfileRoot,
  detectLocalChromiumBinary,
  isAnyBrowserToolName,
  isOAuthNavigationUrl,
  LEGACY_BROWSER_TOOL_NAMES,
  parseBrowserElementRef,
  resolveExecutorBrowserProfile,
  resolveRunBrowserProfile,
  validateBrowserUrl,
  type BrowserRunContext,
  type BrowserWindowController,
  type CreateBuiltInBrowserOptions,
  type ResolvedBrowserProfile,
} from '../browser';
import type { BrowserInspection, BrowserSettingsRecord } from '../browser/types';
import { toToolDefinition } from '../domains/tool-registry';

export type BrowserSettings = BrowserSettingsRecord;
export type {
  BrowserInspection,
  BrowserRunContext,
  BrowserSettingsState,
  BrowserWindowController,
  CreateBuiltInBrowserOptions,
  ResolvedBrowserProfile,
};

export const BROWSER_TOOL_NAMES = [
  'browser_open',
  'browser_snapshot',
  'browser_act',
  'browser_read',
  'browser_screenshot',
  'browser_tabs',
  'browser_dialog',
  'browser_console_network',
  'browser_evaluate',
  'browser_handoff',
  'browser_upload',
  'browser_fill_secret',
  'browser_run_script',
  'browser_export_pdf',
  'browser_navigate',
  'browser_click',
  'browser_type',
] as const;

export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number];

export const BROWSER_TOOLS: readonly ToolDefinition[] = BUILTIN_BROWSER_SPECS.map(toToolDefinition);

/**
 * Compatibility alias retained for existing desktop host & test call sites.
 * Delegates directly to TideHand's modular built-in browser service (`src/main/browser/`).
 */
export const createControlledBrowser = createBuiltInBrowser;

export {
  BROWSER_ACT_SPEC,
  BROWSER_CONSOLE_NETWORK_SPEC,
  BROWSER_DIALOG_SPEC,
  BROWSER_EVALUATE_SPEC,
  BROWSER_EXPORT_PDF_SPEC,
  BROWSER_FILL_SECRET_SPEC,
  BROWSER_HANDOFF_SPEC,
  BROWSER_OPEN_SPEC,
  BROWSER_READ_SPEC,
  BROWSER_RUN_SCRIPT_SPEC,
  BROWSER_SCREENSHOT_SPEC,
  BROWSER_SNAPSHOT_SPEC,
  BROWSER_TABS_SPEC,
  BROWSER_UPLOAD_SPEC,
  BUILTIN_BROWSER_SPECS,
  BUILTIN_BROWSER_TOOL_NAMES,
  chromiumBinaryCandidates,
  createBuiltInBrowser,
  defaultBrowserProfileRoot,
  detectLocalChromiumBinary,
  isAnyBrowserToolName,
  isOAuthNavigationUrl,
  LEGACY_BROWSER_TOOL_NAMES,
  parseBrowserElementRef,
  resolveExecutorBrowserProfile,
  resolveRunBrowserProfile,
  validateBrowserUrl,
};
