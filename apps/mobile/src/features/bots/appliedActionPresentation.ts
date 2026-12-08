import {
  type ControlActionDomain,
  type ControlActionUndoState,
  formatControlActionGroupSummary,
  formatControlActionSummary,
  partitionControlActions,
  resolveControlActionDomain,
  resolveControlActionUndoStates,
} from '@tidehand/i18n';
import type { ReiconName } from '../../components/Reicon';
import type { MobileLanguage } from '../../i18n';
import type { MobileControlActionRecord } from './controlAndInsightsStore';

export interface MobileProjectedAppliedActionItem {
  action: MobileControlActionRecord;
  domain: ControlActionDomain;
  icon: ReiconName;
  summaryText: string;
  undoState: ControlActionUndoState;
}

/**
 * Resolves the mobile Reicon glyph for a control-plane action receipt.
 */
export function resolveMobileControlActionIcon(domain: ControlActionDomain, undone: boolean): ReiconName {
  if (undone) return 'undo';
  switch (domain) {
    case 'schedule':
      return 'clock';
    case 'memory':
      return 'sparkles';
    case 'flow':
      return 'flows';
    case 'bot':
      return 'bots';
    case 'skill':
      return 'layers';
    case 'session':
      return 'messageSquare';
    case 'settings':
      return 'settings';
  }
}

/**
 * Pure presentation projection for Mobile `AppliedActionList` and `AppliedActionsSheet`.
 */
export function projectMobileAppliedActions(actions: readonly MobileControlActionRecord[], language: MobileLanguage) {
  const { changeActions, linkActions } = partitionControlActions(actions);
  const undoStates = resolveControlActionUndoStates(changeActions);
  const groupSummary = formatControlActionGroupSummary(changeActions, language);
  const mode: 'empty' | 'single' | 'sheet' =
    changeActions.length === 0 ? 'empty' : changeActions.length === 1 ? 'single' : 'sheet';

  return {
    mode,
    changeActions,
    linkActions,
    undoStates,
    groupSummary,
    items: changeActions.map((action) => {
      const domain = resolveControlActionDomain(action.kind);
      return {
        action,
        domain,
        icon: resolveMobileControlActionIcon(domain, action.undone),
        summaryText: formatControlActionSummary(action, language),
        undoState: undoStates.get(action.id) ?? { status: 'undoable' as const },
      };
    }),
  };
}
