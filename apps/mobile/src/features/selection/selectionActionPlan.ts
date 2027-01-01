import type { SelectableMenuActionSpec } from 'tidehand-selectable-text';
import { tMobile, type MobileLanguage } from '../../i18n';

export type MobileSelectionSurface = 'bot_chat' | 'group_chat' | 'project_file' | 'artifact_preview' | 'diff';

export type MobileSelectionActionId =
  | 'copy'
  | 'quote'
  | 'side_question'
  | 'ask_ai'
  | 'fact_check'
  | 'extract_note'
  | 'append_daily'
  | 'copy_markdown'
  | 'share';

export interface MobileSelectionActionPlanInput {
  surface: MobileSelectionSurface;
  canChat?: boolean;
  writable?: boolean;
  allowManageV1?: boolean;
  hasBotAndSession?: boolean;
  canAskAi?: boolean;
  canFactCheck?: boolean;
  canExtractNote?: boolean;
  canAppendDaily?: boolean;
  canCopyMarkdown?: boolean;
}

export interface MobileSelectionActionPlan {
  /** Actions rendered in the bottom Editorial SelectionActionDock (order preserved). */
  dockActions: MobileSelectionActionId[];
  /** Custom actions injected into native iOS EditMenu / Android ActionMode (excludes system Copy). */
  nativeMenuActions: SelectableMenuActionSpec[];
}

/**
 * Computes the available selection actions for both the bottom `SelectionActionDock`
 * and native OS edit menus (`UIEditMenuInteraction` / Android `ActionMode`) across
 * all Mobile reading surfaces.
 */
export function buildMobileSelectionActionPlan(
  input: MobileSelectionActionPlanInput,
  language: MobileLanguage,
): MobileSelectionActionPlan {
  const dockActions: MobileSelectionActionId[] = ['copy'];
  const nativeMenuActions: SelectableMenuActionSpec[] = [];

  if (input.surface === 'bot_chat') {
    if (input.canChat) {
      dockActions.push('quote');
      nativeMenuActions.push({
        id: 'quote',
        title: tMobile(language, 'mobile.bots.quoteSelection'),
      });
    }
    if (input.canChat && input.allowManageV1 && input.hasBotAndSession) {
      dockActions.push('side_question');
      nativeMenuActions.push({
        id: 'side_question',
        title: tMobile(language, 'mobile.bots.askAboutSelection'),
      });
    }
  } else if (input.surface === 'group_chat') {
    if (input.writable) {
      dockActions.push('quote');
      nativeMenuActions.push({
        id: 'quote',
        title: tMobile(language, 'mobile.bots.quoteSelection'),
      });
    }
  } else if (input.surface === 'project_file') {
    if (input.canAskAi) {
      dockActions.push('ask_ai');
      nativeMenuActions.push({
        id: 'ask_ai',
        title: tMobile(language, 'mobile.bots.askBotAboutSelection'),
      });
    }
    if (input.canFactCheck) {
      dockActions.push('fact_check');
      nativeMenuActions.push({
        id: 'fact_check',
        title: tMobile(language, 'mobile.projects.factCheckSelection'),
      });
    }
    if (input.canExtractNote) {
      dockActions.push('extract_note');
      nativeMenuActions.push({
        id: 'extract_note',
        title: tMobile(language, 'mobile.projects.extractToNewNote'),
      });
    }
    if (input.canAppendDaily) {
      dockActions.push('append_daily');
      nativeMenuActions.push({
        id: 'append_daily',
        title: tMobile(language, 'mobile.projects.shareAppendDaily'),
      });
    }
    if (input.canCopyMarkdown) {
      dockActions.push('copy_markdown');
      nativeMenuActions.push({
        id: 'copy_markdown',
        title: tMobile(language, 'mobile.projects.copyMarkdown'),
      });
    }
  }

  dockActions.push('share');
  nativeMenuActions.push({
    id: 'share',
    title: tMobile(language, 'common.action.share'),
  });

  return { dockActions, nativeMenuActions };
}
