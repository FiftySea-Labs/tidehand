import {
  handleAtomicMentionBackspace,
  hydrateWireToDraft,
  type ComposerTrigger,
  type MentionCandidate,
  type RankedMentionCandidate,
  type SlashCommandSpec,
  type SlashSkillItem,
  type TrackedDraftMention,
} from '@tidehand/composer-kit';
import { createSignal } from 'solid-js';
import type { RichComposerHandle } from '../../../shared/composer/RichComposerInput';
import type { AttachmentMeta } from '../live-types';

export interface UseBotComposerKeyboardParams {
  draft: () => string;
  userHistory: () => string[];
  stagedAttachments: () => AttachmentMeta[];
  inProgress: () => boolean;
  hasPayload: () => boolean;
  replyToPresent: () => boolean;
  modelPopoverOpen: () => boolean;
  setModelPopoverOpen: (open: boolean) => void;
  onClearReply: () => void;
  setVoiceDictated: (value: boolean) => void;
  getEditorHandle: () => RichComposerHandle | undefined;
  trigger: () => ComposerTrigger | undefined;
  paletteCount: () => number;
  paletteIndex: () => number;
  setPaletteIndex: (updater: (idx: number) => number) => void;
  syntheticSlashOpen: () => boolean;
  setSyntheticSlashOpen: (open: boolean) => void;
  setPaletteDismissedFor: (val: string | undefined) => void;
  drillDir: () => string | undefined;
  setDrillDir: (dir: string | undefined) => void;
  stepBackDir: () => void;
  caretPos: () => number;
  selEndPos: () => number;
  trackedMentions: () => TrackedDraftMention[];
  slashItems: () => SlashCommandSpec[];
  slashSkillItems: () => SlashSkillItem[];
  mentionItems: () => RankedMentionCandidate[];
  applyDraftWithCaret: (nextText: string, nextTracked: TrackedDraftMention[], nextCaret: number) => void;
  executeSlashCommand: (cmdId: SlashCommandSpec['id'], arg?: string, options?: { preserveDraft?: boolean }) => void;
  selectSlashSkill: (skill: SlashSkillItem) => void;
  selectMentionCandidate: (item: MentionCandidate) => void;
  onSubmit: () => void;
  onSubmitSteer: () => void;
}

/**
 * Manages `BotComposer` keyboard navigation (palette traversal, atomic mention deletion,
 * Tab mid-turn steer, Enter submission, Escape dismissal, and ArrowUp/Down prompt history).
 */
export function useBotComposerKeyboard(params: UseBotComposerKeyboardParams) {
  const [historyIndex, setHistoryIndex] = createSignal(-1);
  const [savedDraftBeforeHistory, setSavedDraftBeforeHistory] = createSignal('');
  const [savedTrackedBeforeHistory, setSavedTrackedBeforeHistory] = createSignal<TrackedDraftMention[]>([]);

  function resetHistory() {
    setHistoryIndex(-1);
  }

  function handleKeyDown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229 || event.key === 'Process') return;
    const active = params.trigger();
    const count = params.paletteCount();
    if (active && count > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        params.setPaletteIndex((idx) => (idx + 1) % count);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        params.setPaletteIndex((idx) => (idx - 1 + count) % count);
        return;
      }
      if (event.key === 'ArrowRight' && active.mode === 'mention') {
        const focused = params.mentionItems()[params.paletteIndex()]?.item;
        if (focused?.kind === 'dir') {
          event.preventDefault();
          params.setDrillDir(focused.relPath ?? focused.id);
          return;
        }
      }
      if (event.key === 'ArrowLeft' && active.mode === 'mention' && params.drillDir()) {
        event.preventDefault();
        params.stepBackDir();
        return;
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
        event.preventDefault();
        if (active.mode === 'slash') {
          const idx = params.paletteIndex();
          const cmds = params.slashItems();
          if (idx < cmds.length) {
            const chosen = cmds[idx];
            if (chosen) params.executeSlashCommand(chosen.id, '', { preserveDraft: params.syntheticSlashOpen() });
          } else {
            const chosenSkill = params.slashSkillItems()[idx - cmds.length];
            if (chosenSkill) params.selectSlashSkill(chosenSkill);
          }
        } else {
          const chosen = params.mentionItems()[params.paletteIndex()]?.item;
          if (chosen) params.selectMentionCandidate(chosen);
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        if (params.syntheticSlashOpen()) {
          params.setSyntheticSlashOpen(false);
        } else if (params.drillDir()) {
          params.stepBackDir();
        } else {
          params.setPaletteDismissedFor(params.draft());
        }
        return;
      }
    }

    const editorHandle = params.getEditorHandle();
    if (event.key === 'Backspace' && editorHandle) {
      const sel = editorHandle.getSelection();
      if (sel.start === sel.end) {
        if (active?.mode === 'mention' && !active.query && params.drillDir()) {
          event.preventDefault();
          params.stepBackDir();
          return;
        }
        const bs = handleAtomicMentionBackspace(params.draft(), sel.start, params.trackedMentions());
        if (bs.handled) {
          event.preventDefault();
          params.applyDraftWithCaret(bs.text, bs.tracked, bs.caret);
          return;
        }
      }
    }

    if (event.key === 'Tab' && !event.shiftKey && params.inProgress() && params.hasPayload()) {
      event.preventDefault();
      params.onSubmitSteer();
      return;
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      if ((event.metaKey || event.ctrlKey) && document.querySelector('[data-inline-attention-active="true"]')) {
        return;
      }
      event.preventDefault();
      params.onSubmit();
      return;
    }

    if (event.key === 'Escape') {
      if (params.syntheticSlashOpen()) {
        event.preventDefault();
        params.setSyntheticSlashOpen(false);
        return;
      }
      if (active) {
        event.preventDefault();
        params.setPaletteDismissedFor(params.draft());
        return;
      }
      if (params.modelPopoverOpen()) {
        event.preventDefault();
        params.setModelPopoverOpen(false);
        return;
      }
      if (params.replyToPresent()) {
        event.preventDefault();
        params.onClearReply();
        return;
      }
    }

    const history = params.userHistory();
    if (event.key === 'ArrowUp' && history.length > 0) {
      const sel = editorHandle?.getSelection() ?? { start: params.caretPos(), end: params.selEndPos() };
      const atBoundary =
        sel.start === sel.end &&
        ((!params.draft() && sel.start === 0) ||
          (historyIndex() >= 0 && (sel.start === 0 || sel.start === params.draft().length)));
      if (atBoundary) {
        event.preventDefault();
        const nextIndex = Math.min(history.length - 1, historyIndex() + 1);
        if (historyIndex() === -1) {
          setSavedDraftBeforeHistory(params.draft());
          setSavedTrackedBeforeHistory(params.trackedMentions());
        }
        setHistoryIndex(nextIndex);
        params.setVoiceDictated(false);
        const validAttachmentIds = new Set(params.stagedAttachments().map((item) => item.id));
        const hydrated = hydrateWireToDraft(history[nextIndex] ?? '', { validAttachmentIds });
        params.applyDraftWithCaret(hydrated.text, hydrated.tracked, hydrated.text.length);
      }
    } else if (event.key === 'ArrowDown' && historyIndex() >= 0) {
      const sel = editorHandle?.getSelection() ?? { start: params.caretPos(), end: params.selEndPos() };
      const atBoundary = sel.start === sel.end && (sel.start === 0 || sel.start === params.draft().length);
      if (atBoundary) {
        event.preventDefault();
        const nextIndex = historyIndex() - 1;
        setHistoryIndex(nextIndex);
        params.setVoiceDictated(false);
        if (nextIndex < 0) {
          const restoredText = savedDraftBeforeHistory();
          params.applyDraftWithCaret(restoredText, savedTrackedBeforeHistory(), restoredText.length);
        } else {
          const validAttachmentIds = new Set(params.stagedAttachments().map((item) => item.id));
          const hydrated = hydrateWireToDraft(history[nextIndex] ?? '', { validAttachmentIds });
          params.applyDraftWithCaret(hydrated.text, hydrated.tracked, hydrated.text.length);
        }
      }
    }
  }

  return {
    handleKeyDown,
    resetHistory,
  };
}
