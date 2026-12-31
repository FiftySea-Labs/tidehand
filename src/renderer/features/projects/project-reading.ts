import type { ProjectActiveSelection, ProjectChatMode } from './live-types';

export function readingChatMode(
  mode: ProjectChatMode,
  next: ProjectActiveSelection | undefined,
  previous?: ProjectActiveSelection,
): ProjectChatMode {
  if (!next) return 'full';
  if (next.kind === 'file' && previous?.kind !== 'file') return 'minimized';
  if (mode !== 'full') return mode;
  return next.kind === 'file' ? 'minimized' : 'split';
}

export function chatWithDocuments(mode: ProjectChatMode, secondary: boolean): ProjectChatMode {
  return secondary && mode === 'split' ? 'floating' : mode;
}
