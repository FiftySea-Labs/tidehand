import type { Setter } from 'solid-js';
import { consumeInspectorSectionFromHash, highlightInspectorTarget } from '../../../shared/inspector/inspector-anchor';
import { createKeyedEffect } from '../../../ui/reactivity';
import type { BotInspectorSubpage } from '../BotInspector';

/**
 * Listens for `#bots/<id>?inspector=<section>` deep-link hashes on a BOT page,
 * opens the right-hand inspector rail to the matching subpage, and highlights
 * the target control.
 */
export function useBotInspectorDeepLinkEffect(params: {
  botId: () => string;
  isPanelOpen: () => boolean;
  togglePanel: () => void;
  setRightRailMode: Setter<'inspector' | 'side_question'>;
  setInspectorSubpage: Setter<BotInspectorSubpage>;
}): void {
  createKeyedEffect(
    params.botId,
    (botId) => {
      let cleanupHighlight: (() => void) | undefined;
      const applyInspectorDeepLink = () => {
        const section = consumeInspectorSectionFromHash('bot', botId);
        if (!section) return false;
        params.setRightRailMode('inspector');
        if (!params.isPanelOpen()) params.togglePanel();
        if (section === 'workspace') {
          params.setInspectorSubpage('workspace');
        } else if (section === 'capabilities' || section === 'shell') {
          params.setInspectorSubpage('capabilities');
        } else {
          params.setInspectorSubpage('none');
        }
        cleanupHighlight?.();
        cleanupHighlight = highlightInspectorTarget(section);
        return true;
      };
      if (!applyInspectorDeepLink()) {
        params.setInspectorSubpage('none');
      }
      const onHashChange = () => {
        applyInspectorDeepLink();
      };
      window.addEventListener('hashchange', onHashChange);
      return () => {
        window.removeEventListener('hashchange', onHashChange);
        cleanupHighlight?.();
      };
    },
    { skipInitial: false },
  );
}
