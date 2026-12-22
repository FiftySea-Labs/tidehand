import { Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';

export { createComposerTriggerController, type ComposerTriggerControllerParams } from './composer-trigger-controller';

/** Bare-at-rest `@` and `/` clickable trigger buttons shared by Desktop BOT and Group composers. */
export function ComposerShortcutTriggers(props: {
  activeMode?: 'mention' | 'slash';
  disabled?: boolean;
  showDivider?: boolean;
  mentionTestId?: string;
  slashTestId?: string;
  onToggleMention: () => void;
  onToggleSlash: () => void;
}) {
  const { t } = usePreferences();
  return (
    <>
      <button
        type="button"
        class={['icon-button composer-tool-btn composer-sigil-btn', { 'is-active': props.activeMode === 'mention' }]}
        disabled={props.disabled}
        aria-pressed={props.activeMode === 'mention' ? 'true' : 'false'}
        aria-label={t('common.composer.trigger.mentionButton')}
        title={t('common.composer.trigger.mentionButton')}
        data-testid={props.mentionTestId}
        onMouseDown={(e) => e.preventDefault()}
        onClick={props.onToggleMention}
      >
        @
      </button>
      <button
        type="button"
        class={['icon-button composer-tool-btn composer-sigil-btn', { 'is-active': props.activeMode === 'slash' }]}
        disabled={props.disabled}
        aria-pressed={props.activeMode === 'slash' ? 'true' : 'false'}
        aria-label={t('common.composer.trigger.slashButton')}
        title={t('common.composer.trigger.slashButton')}
        data-testid={props.slashTestId}
        onMouseDown={(e) => e.preventDefault()}
        onClick={props.onToggleSlash}
      >
        /
      </button>
      <Show when={props.showDivider}>
        <span class="composer-tool-divider" aria-hidden="true" />
      </Show>
    </>
  );
}

/** Desktop `+` popover menu with attachments, `@` / `/` fallback triggers, and new conversation. */
export function ComposerPlusMenu(props: {
  open: boolean;
  disabled?: boolean;
  wrapRef: (el: HTMLDivElement) => void;
  onToggle: () => void;
  onPickFiles: () => void;
  onToggleMention: () => void;
  onToggleSlash: () => void;
  onNewConversation: () => void;
}) {
  const { t } = usePreferences();
  return (
    <div ref={props.wrapRef} class="composer-plus-wrap">
      <button
        type="button"
        class="icon-button composer-tool-btn"
        data-testid="composer-plus-trigger"
        aria-expanded={props.open ? 'true' : 'false'}
        aria-haspopup="menu"
        disabled={props.disabled}
        aria-label={t('desktop.base.attachments')}
        title={t('desktop.base.attachments')}
        onClick={props.onToggle}
      >
        <Icon name="plus" size="md" />
      </button>
      <Show when={props.open}>
        <div role="menu" class="action-popover composer-plus-menu">
          <button type="button" class="nav-link" onClick={props.onPickFiles}>
            <span class="composer-plus-menu-label">
              <Icon name="attachment" size="sm" />
              <span>{t('desktop.bots.attachFilesOrImages')}</span>
            </span>
          </button>
          <div class="composer-plus-divider" role="separator" />
          <button
            type="button"
            class="nav-link"
            data-testid="composer-plus-mention"
            onMouseDown={(e) => e.preventDefault()}
            onClick={props.onToggleMention}
          >
            <span class="composer-plus-menu-label">
              <span class="composer-plus-sigil" aria-hidden="true">
                @
              </span>
              <span>{t('common.composer.mention.title')}</span>
            </span>
            <kbd class="composer-plus-kbd">@</kbd>
          </button>
          <button
            type="button"
            class="nav-link"
            data-testid="composer-plus-slash"
            onMouseDown={(e) => e.preventDefault()}
            onClick={props.onToggleSlash}
          >
            <span class="composer-plus-menu-label">
              <span class="composer-plus-sigil" aria-hidden="true">
                /
              </span>
              <span>{t('common.composer.slash.title')}</span>
            </span>
            <kbd class="composer-plus-kbd">/</kbd>
          </button>
          <div class="composer-plus-divider" role="separator" />
          <button type="button" class="nav-link" onClick={props.onNewConversation}>
            <span class="composer-plus-menu-label">
              <Icon name="squarePen" size="sm" />
              <span>{t('desktop.base.newConversation')}</span>
            </span>
            <kbd class="composer-plus-kbd">/new</kbd>
          </button>
        </div>
      </Show>
    </div>
  );
}
