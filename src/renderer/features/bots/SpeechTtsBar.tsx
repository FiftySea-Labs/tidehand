import { Show } from 'solid-js';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { scheduleJumpMessage } from '../library/library-helpers';
import { hasInlineSpeechHost, stopSpeechTts, togglePauseSpeechTts, useSpeechTtsState } from './useSpeechTts';

/**
 * Calm Read Aloud playback control rendered either:
 * - docked flush inside `BotComposer`'s collar stack while viewing a BOT conversation (`variant="collar"`), or
 * - as a bottom-right floating pill inside the workspace shell on all other pages (`variant="floating"`),
 * ensuring zero visual collision and one-click stop/pause across long-reply scroll and page switches.
 */
export function SpeechTtsBar(props: { variant?: 'floating' | 'collar'; rightOffset?: number }) {
  const { t } = usePreferences();
  const state = useSpeechTtsState();
  const variant = () => props.variant ?? 'floating';
  const active = () => state().status !== 'idle' && Boolean(state().messageId);
  const visible = () => active() && (variant() === 'collar' || !hasInlineSpeechHost());
  const paused = () => state().status === 'paused';

  function jumpToMessage() {
    const current = state();
    if (!current.messageId) return;

    const existing = document.querySelector(`[data-message-id="${CSS.escape(current.messageId)}"]`);
    if (existing) {
      existing.scrollIntoView({ behavior: 'smooth', block: 'center' });
      existing.classList.remove('library-jump-highlight');
      existing.classList.add('library-jump-highlight');
      setTimeout(() => existing.classList.remove('library-jump-highlight'), 1700);
      return;
    }

    if (!current.botId) return;
    const targetRoute = current.sessionId ? `bots/${current.botId}/${current.sessionId}` : `bots/${current.botId}`;
    const currentRoute = location.hash.replace(/^#\/?/, '');
    if (currentRoute !== targetRoute) {
      scheduleJumpMessage(current.messageId);
      go(targetRoute);
    }
  }

  const content = () => (
    <div
      class={[variant() === 'collar' ? 'speech-tts-collar' : 'speech-tts-pill', { 'is-paused': paused() }]}
      data-status={state().status}
      role={variant() === 'collar' ? 'region' : undefined}
      aria-label={variant() === 'collar' ? t('desktop.bots.readAloudControls') : undefined}
    >
      <button
        type="button"
        class="speech-tts-source"
        title={t('desktop.bots.jumpToReadingMessage')}
        onClick={jumpToMessage}
      >
        <span class={['speech-tts-dot', { 'is-paused': paused() }]} aria-hidden="true" />
        <span class="speech-tts-status">
          {paused() ? t('desktop.bots.readingAloudPaused') : t('desktop.bots.readingAloud')}
        </span>
        <Show when={state().botName}>
          {(name) => (
            <>
              <span class="speech-tts-sep" aria-hidden="true">
                ·
              </span>
              <span class="speech-tts-bot">{name()}</span>
            </>
          )}
        </Show>
        <Show when={state().excerpt}>
          {(excerpt) => (
            <>
              <span class="speech-tts-sep speech-tts-sep-excerpt" aria-hidden="true">
                ·
              </span>
              <span class="speech-tts-excerpt">{excerpt()}</span>
            </>
          )}
        </Show>
      </button>

      <div class="speech-tts-actions">
        <button
          type="button"
          class="speech-tts-icon-btn"
          title={paused() ? t('desktop.bots.resumeReadingAloud') : t('desktop.bots.pauseReadingAloud')}
          aria-label={paused() ? t('desktop.bots.resumeReadingAloud') : t('desktop.bots.pauseReadingAloud')}
          onClick={() => togglePauseSpeechTts()}
        >
          <Icon name={paused() ? 'play' : 'pause'} size="sm" />
        </button>
        <button
          type="button"
          class="speech-tts-stop-btn"
          title={t('desktop.bots.stopReadingAloud')}
          aria-label={t('desktop.bots.stopReadingAloud')}
          onClick={() => stopSpeechTts()}
        >
          <Icon name="stop" size="xs" />
          <span>{t('desktop.bots.stopReadingAloud')}</span>
        </button>
      </div>
    </div>
  );

  return (
    <Show when={visible()}>
      <Show when={variant() === 'floating'} fallback={content()}>
        <div
          class="speech-tts-dock"
          role="region"
          aria-label={t('desktop.bots.readAloudControls')}
          style={props.rightOffset ? { '--speech-tts-right-offset': `${props.rightOffset}px` } : undefined}
        >
          {content()}
        </div>
      </Show>
    </Show>
  );
}
