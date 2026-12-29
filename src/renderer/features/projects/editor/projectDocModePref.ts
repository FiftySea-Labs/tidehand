import type { DocStageMode } from '../project-file-utils';

const DEFAULT_MD_MODE_KEY = 'tidehand.project.defaultMdDocMode';

/**
 * Reads the user's preferred default open mode for editable Markdown project files.
 * Defaults to Obsidian-style `live_preview` ("open and write immediately").
 */
export function readDefaultMarkdownDocMode(): DocStageMode {
  try {
    const raw = window.localStorage.getItem(DEFAULT_MD_MODE_KEY);
    if (raw === 'read' || raw === 'live_preview' || raw === 'split' || raw === 'source') {
      return raw;
    }
  } catch {
    // Ignore restricted storage environments.
  }
  return 'live_preview';
}

export function writeDefaultMarkdownDocMode(mode: DocStageMode): void {
  try {
    window.localStorage.setItem(DEFAULT_MD_MODE_KEY, mode);
  } catch {
    // Ignore restricted storage environments.
  }
}
