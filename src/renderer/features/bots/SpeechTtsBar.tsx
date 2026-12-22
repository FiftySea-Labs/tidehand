import { Show } from 'solid-js';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { highlightMessageElement, tryActiveChatJump } from '../../shared/execution/chat-virtual-jump';
import { scheduleJumpMessage } from '../library/library-helpers';
import {
  hasInlineSpeechHost,
  isSpeechTtsActive,
  setSpeechTtsSpeed,
  stepSpeechTtsChunk,
  stopSpeechTts,
  togglePauseSpeechTts,
  useSpeechTtsState,
} from './useSpeechTts';

const SPEED_CYCLE: readonly number[] = [0.75, 1.0, 1.25, 1.5, 2.0];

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
  const active = () => isSpeechTtsActive(state());
  const visible = () => active() && (variant() === 'collar' || !hasInlineSpeechHost());
  const paused = () => state().status === 'paused';

  function jumpToSource() {
    const current = state();
    if (current.sourceKind === 'project_file' && current.projectId && current.relPath) {
      go(`projects/${current.projectId}?file=${encodeURIComponent(current.relPath)}`);
      return;
    }
    if (!current.messageId) return;

    if (tryActiveChatJump(current.messageId, { highlight: true, behavior: 'smooth' })) {
      return;
    }

    const existing = document.querySelector(`[data-message-id="${CSS.escape(current.messageId)}"]`);
    if (existing) {
      existing.scrollIntoView({ behavior: 'smooth', block: 'center' });
      highlightMessageElement(existing);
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

  const sourceLabel = () =>
    state().sourceKind === 'project_file' ? state().title || state().projectName : state().botName;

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
        title={t(
          state().sourceKind === 'project_file'
            ? 'desktop.bots.jumpToReadingProjectFile'
            : 'desktop.bots.jumpToReadingMessage',
        )}
        onClick={jumpToSource}
      >
        <span class={['speech-tts-dot', { 'is-paused': paused() }]} aria-hidden="true" />
        <span class="speech-tts-status">
          {paused() ? t('desktop.bots.readingAloudPaused') : t('desktop.bots.readingAloud')}
        </span>
        <Show when={sourceLabel()}>
          {(name) => (
            <>
              <span class="speech-tts-sep" aria-hidden="true">
                ·
              </span>
              <span class="speech-tts-bot">{name()}</span>
            </>
          )}
        </Show>
        <Show when={state().chunkCount > 1}>
          <span class="speech-tts-sep" aria-hidden="true">
            ·
          </span>
          <span class="speech-tts-progress">{`${state().chunkIndex + 1}/${state().chunkCount}`}</span>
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
        <Show when={state().chunkCount > 1}>
          <button
            type="button"
            class="speech-tts-icon-btn"
            disabled={state().chunkIndex <= 0}
            title={t('desktop.bots.speechPrevChunk')}
            aria-label={t('desktop.bots.speechPrevChunk')}
            onClick={() => stepSpeechTtsChunk(-1)}
          >
            <Icon name="prev" size="xs" />
          </button>
          <button
            type="button"
            class="speech-tts-icon-btn"
            disabled={state().chunkIndex >= state().chunkCount - 1}
            title={t('desktop.bots.speechNextChunk')}
            aria-label={t('desktop.bots.speechNextChunk')}
            onClick={() => stepSpeechTtsChunk(1)}
          >
            <Icon name="next" size="xs" />
          </button>
        </Show>
        <button
          type="button"
          class="speech-tts-speed-btn"
          title={t('desktop.bots.speechPlaybackSpeed')}
          aria-label={t('desktop.bots.speechPlaybackSpeed')}
          onClick={() => {
            const cur = state().speed;
            const idx = SPEED_CYCLE.findIndex((v) => Math.abs(v - cur) < 0.05);
            const next = SPEED_CYCLE[(idx + 1) % SPEED_CYCLE.length]!;
            setSpeechTtsSpeed(next);
          }}
        >
          {`${state().speed}×`}
        </button>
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
