/**
 * Pinned sidebar entity switcher (`Cmd+1..9` on macOS / `Ctrl+1..9` on Windows & Linux).
 * Pure helpers kept separate from `App.tsx` for modularity and unit testing.
 */

import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import type { BotGroup, GroupChat, SidebarItemRef } from '../features/groups/live-types';
import type { EntityKind } from './navigation';

export function buildPreviewGroupFixtures(
  enabled: boolean,
  t: DesktopTranslate,
): {
  botGroups: BotGroup[];
  groupChats: GroupChat[];
} {
  if (!enabled) return { botGroups: [], groupChats: [] };
  return {
    botGroups: [
      {
        id: 'grp-preview-work',
        version: 1,
        name: t('desktop.nav.workspace'),
        order: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    groupChats: [
      {
        id: 'gchat-preview-1',
        version: 1,
        name: t('desktop.nav.productReview'),
        groupId: 'grp-preview-work',
        memberBotIds: ['harbor', 'atlas', 'quill'],
        leadBotId: 'harbor',
        defaultResponder: 'lead',
        allowHandoff: false,
        archived: false,
        createdAt: 1,
        updatedAt: 2,
        lastActivityAt: 2,
      },
    ],
  };
}

export interface PinnedSwitcherTarget {
  kind: 'bot' | 'group' | 'flow' | 'project';
  id: string;
  route: string;
}

export interface ResolvePinnedTargetsInput {
  kind: EntityKind;
  pinOrder?: readonly SidebarItemRef[];
  pinnedKeys?: ReadonlySet<string>;
  botIds: ReadonlySet<string> | readonly { id: string; archived?: boolean }[];
  groupChatIds: ReadonlySet<string> | readonly { id: string; archived?: boolean }[];
  flowIds: ReadonlySet<string> | readonly { id: string; archived?: boolean }[];
  projectIds?: ReadonlySet<string> | readonly { id: string; archived?: boolean }[];
}

function toIdSet(
  source: ReadonlySet<string> | readonly { id: string; archived?: boolean }[] | undefined,
): ReadonlySet<string> {
  if (!source) return new Set();
  if (source instanceof Set) return source;
  return new Set(
    (source as readonly { id: string; archived?: boolean }[]).filter((item) => !item.archived).map((item) => item.id),
  );
}

function toTarget(ref: { kind: 'bot' | 'group' | 'flow' | 'project'; id: string }): PinnedSwitcherTarget {
  const prefix =
    ref.kind === 'bot' ? 'bots' : ref.kind === 'group' ? 'groups' : ref.kind === 'flow' ? 'flows' : 'projects';
  return { kind: ref.kind, id: ref.id, route: `${prefix}/${ref.id}` };
}

function existsInWorkspace(
  ref: SidebarItemRef,
  sets: {
    bots: ReadonlySet<string>;
    groups: ReadonlySet<string>;
    flows: ReadonlySet<string>;
    projects: ReadonlySet<string>;
  },
): boolean {
  if (ref.kind === 'bot') return sets.bots.has(ref.id);
  if (ref.kind === 'group') return sets.groups.has(ref.id);
  if (ref.kind === 'flow') return sets.flows.has(ref.id);
  if (ref.kind === 'project') return sets.projects.has(ref.id);
  return false;
}

/**
 * Resolves up to 9 ordered pinned sidebar targets matching the user's visible pinned dock order.
 * Prioritizes the active sidebar entity domain (`flows` when viewing Flows with pinned flows;
 * `bot`/`group` roster otherwise), and falls back to remaining active pins when the active domain has none.
 */
export function resolvePinnedSwitcherTargets(input: ResolvePinnedTargetsInput): PinnedSwitcherTarget[] {
  const sets = {
    bots: toIdSet(input.botIds),
    groups: toIdSet(input.groupChatIds),
    flows: toIdSet(input.flowIds),
    projects: toIdSet(input.projectIds),
  };
  const orderedRefs: SidebarItemRef[] = [];
  const seen = new Set<string>();

  for (const ref of input.pinOrder ?? []) {
    const key = `${ref.kind}:${ref.id}`;
    if (seen.has(key)) continue;
    if (input.pinnedKeys && !input.pinnedKeys.has(key)) continue;
    if (!existsInWorkspace(ref, sets)) continue;
    seen.add(key);
    orderedRefs.push(ref);
  }

  if (input.pinnedKeys) {
    for (const rawKey of input.pinnedKeys) {
      if (seen.has(rawKey)) continue;
      const sep = rawKey.indexOf(':');
      if (sep <= 0) continue;
      const k = rawKey.slice(0, sep);
      const id = rawKey.slice(sep + 1);
      if (k !== 'bot' && k !== 'group' && k !== 'flow' && k !== 'project') continue;
      const ref: SidebarItemRef = { kind: k, id };
      if (!existsInWorkspace(ref, sets)) continue;
      seen.add(rawKey);
      orderedRefs.push(ref);
    }
  }

  if (orderedRefs.length === 0) return [];

  if (input.kind === 'flows') {
    const flowPins = orderedRefs.filter((ref) => ref.kind === 'flow');
    if (flowPins.length > 0) return flowPins.slice(0, 9).map(toTarget);
  } else if (input.kind === 'bots') {
    const rosterPins = orderedRefs.filter((ref) => ref.kind === 'bot' || ref.kind === 'group');
    if (rosterPins.length > 0) return rosterPins.slice(0, 9).map(toTarget);
  } else if (input.kind === 'projects') {
    const projectPins = orderedRefs.filter((ref) => ref.kind === 'project');
    if (projectPins.length > 0) return projectPins.slice(0, 9).map(toTarget);
  }

  return orderedRefs.slice(0, 9).map(toTarget);
}

/**
 * Returns true when keyboard focus is inside an editable text input, textarea,
 * select, contentEditable surface, or CodeMirror editor so digit hotkeys never hijack editing.
 */
export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: unknown;
    isContentEditable?: unknown;
    closest?: (selector: string) => unknown;
  };
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable === true) return true;
  if (typeof el.closest === 'function') {
    if (el.closest('[contenteditable="true"], [contenteditable=""], .cm-content, [role="textbox"]')) {
      return true;
    }
  }
  return false;
}

/**
 * Parses a `Cmd+1..9` / `Ctrl+1..9` (no Shift/Alt) key event into a 0-based index (`0..8`),
 * or returns `-1` if the event does not match or should not be intercepted.
 */
export function parsePinnedDigitShortcutIndex(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'isComposing' | 'target'>,
): number {
  if (event.isComposing) return -1;
  const hasMod = event.metaKey || event.ctrlKey;
  if (!hasMod || event.altKey || event.shiftKey) return -1;
  if (isEditableKeyboardTarget(event.target)) return -1;

  const codeMatch = /^Digit([1-9])$/.exec(event.code ?? '');
  if (codeMatch) return Number(codeMatch[1]) - 1;
  if (/^[1-9]$/.test(event.key)) return Number(event.key) - 1;
  return -1;
}

/**
 * Attempts to handle `Cmd+1..9` / `Ctrl+1..9` by navigating to the corresponding pinned target.
 * Returns `true` when handled and prevented.
 */
export function handlePinnedDigitShortcut(
  event: KeyboardEvent,
  targets: readonly PinnedSwitcherTarget[],
  navigate: (route: string) => void,
): boolean {
  const index = parsePinnedDigitShortcutIndex(event);
  if (index < 0) return false;
  const target = targets[index];
  if (!target) return false;
  event.preventDefault();
  navigate(target.route);
  return true;
}
