import { createEffect, onCleanup, untrack } from 'solid-js';
import type { DictationStateSnapshot } from '../../../../shared/dictation';
import { createHostQuery } from '../../../app/host';
import { createDictationController } from '../useDictation';

export interface UseBotComposerDictationParams {
  scopeKey: () => string;
  disabled: () => boolean;
  onVoiceTranscript: (transcript: string) => void;
  onScopeReset: () => void;
  onNotice?: (text: string) => void;
}

/**
 * Manages Desktop BOT composer voice dictation state, session-switch cancellation,
 * and the Option+Space quick toggle shortcut.
 */
export function useBotComposerDictation(params: UseBotComposerDictationParams) {
  const dictationState = createHostQuery<DictationStateSnapshot>('dictation.getState', () => ({}), true);
  const voiceInputEnabled = () => dictationState.data()?.config.enabled !== false;

  const dictation = createDictationController({
    disabled: () => params.disabled() || !voiceInputEnabled(),
    onTranscript: params.onVoiceTranscript,
    onNotice: params.onNotice,
  });

  createEffect(
    () => voiceInputEnabled(),
    (enabled) => {
      if (!enabled && untrack(dictation.recording)) {
        dictation.cancel();
      }
    },
  );

  // Cancel active dictation and discard stale retry buffers when switching BOT or session.
  createEffect(
    () => params.scopeKey(),
    (_next, prev) => {
      if (prev === undefined) return;
      params.onScopeReset();
      dictation.cancel();
      dictation.dismissRetry();
    },
  );

  // Option+Space quick dictation toggle when composer window is focused.
  const onOptionSpace = (event: KeyboardEvent) => {
    if (
      event.altKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      event.code === 'Space' &&
      !params.disabled() &&
      voiceInputEnabled()
    ) {
      event.preventDefault();
      dictation.toggle();
    }
  };
  document.addEventListener('keydown', onOptionSpace);
  onCleanup(() => document.removeEventListener('keydown', onOptionSpace));

  return {
    voiceInputEnabled,
    dictation,
  };
}
