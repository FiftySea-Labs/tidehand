import { Show } from 'solid-js';
import type { DictationMode } from '../../../shared/dictation';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { StreamingIndicator } from '../../ui/StreamingIndicator';
import type { createDictationController } from './useDictation';

export type DictationController = ReturnType<typeof createDictationController>;

/**
 * Compact composer-collar status strip for live dictation recording, transcription progress,
 * and failed-audio recovery (local WAV replay, same-engine retry, and cross-engine Local/Cloud switch).
 */
export function DictationStatusBar(props: { dictation: DictationController }) {
  const { t } = usePreferences();
  const d = () => props.dictation;

  function formatDictationError(code: string): string {
    if (code.includes('DICTATION_MIC_DENIED')) return t('desktop.bots.microphoneAccessDeniedEnableIt');
    if (code.includes('DICTATION_CLOUD_NOT_CONFIGURED')) return t('desktop.bots.configureASpeechApiOr');
    if (code.includes('DICTATION_LOCAL_NOT_INSTALLED')) return t('desktop.bots.offlineSpeechModelNotDownloaded');
    if (code.includes('DICTATION_AUTH_FAILED')) return t('desktop.bots.speechApiAuthenticationFailedCheck');
    if (code.includes('DICTATION_EMPTY')) return t('desktop.bots.noSpeechDetected');
    return t('desktop.bots.transcriptionFailedYouCanRetry');
  }

  const alternateMode = (): DictationMode | undefined => {
    const meta = d().failedMeta();
    if (!meta?.available) return undefined;
    if (meta.mode === 'cloud' && meta.canRetryWithLocal) return 'local';
    if (meta.mode === 'local' && meta.canRetryWithCloud) return 'cloud';
    return undefined;
  };

  return (
    <Show when={d().recording() || d().transcribing() || d().errorCode()}>
      <div class="dictation-bar" role="status" aria-live="polite">
        <Show when={d().recording()}>
          <span class="dictation-dot is-recording" aria-hidden="true" />
          <div class="dictation-meter" aria-hidden="true">
            <div class="dictation-meter-fill" style={{ width: `${Math.max(8, Math.round(d().level() * 100))}%` }} />
          </div>
          <span class="dictation-time">{`${Math.floor(d().elapsedSec() / 60)}:${String(d().elapsedSec() % 60).padStart(2, '0')}`}</span>
          <button type="button" class="side-q-text-btn" onClick={d().cancel}>
            {t('desktop.base.cancel')}
          </button>
          <button type="button" class="dictation-stop-pill" onClick={() => void d().stopAndTranscribe()}>
            {t('desktop.bots.finish')}
          </button>
        </Show>

        <Show when={d().transcribing()}>
          <StreamingIndicator compact label={t('desktop.bots.transcribingSpeech')} />
        </Show>

        <Show when={!d().recording() && !d().transcribing() && d().errorCode()}>
          {(code) => (
            <>
              <span class="dictation-err-text">{formatDictationError(code())}</span>
              <Show when={d().hasRetry()}>
                <button
                  type="button"
                  class="dictation-retry-btn"
                  aria-pressed={d().replaying() ? 'true' : 'false'}
                  onClick={() => void d().toggleReplay()}
                >
                  <Icon name={d().replaying() ? 'stop' : 'play'} size="xs" />
                  <span>
                    {d().replaying() ? t('desktop.bots.stopFailedAudioReplay') : t('desktop.bots.playFailedAudio')}
                  </span>
                </button>
                <button type="button" class="dictation-retry-btn" onClick={() => void d().retryLast()}>
                  {t('common.action.retry')}
                </button>
                <Show when={alternateMode()}>
                  {(alt) => (
                    <button type="button" class="dictation-retry-btn" onClick={() => void d().retryLast(alt())}>
                      {alt() === 'local'
                        ? t('desktop.bots.retryDictationWithLocal')
                        : t('desktop.bots.retryDictationWithCloud')}
                    </button>
                  )}
                </Show>
              </Show>
              <a class="text-link dictation-settings-link" href={href('settings/voice')}>
                {t('desktop.bots.voiceSettings')}
              </a>
              <button
                type="button"
                class="mini-icon-btn"
                aria-label={t('desktop.base.close')}
                onClick={d().dismissRetry}
              >
                <Icon name="close" />
              </button>
            </>
          )}
        </Show>
      </div>
    </Show>
  );
}
