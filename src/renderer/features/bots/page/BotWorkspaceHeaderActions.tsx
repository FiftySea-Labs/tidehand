import { Show } from 'solid-js';
import { desktopBridge } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { IconButton } from '../../../ui/components';
import { toggleBrowserDock, useBrowserDockOpen } from '../../browser/browser-dock-store';

export function BotWorkspaceHeaderActions(props: {
  botId: string;
  remoteActive: boolean;
  terminalOpen: boolean;
  sideQuestionActive: boolean;
  onToggleTerminal: () => void;
  onToggleSideQuestion: () => void;
}) {
  const { t } = usePreferences();
  const browserOpen = useBrowserDockOpen();
  const localDesktop = () => Boolean(desktopBridge()) && !props.remoteActive;

  return (
    <>
      <Show when={localDesktop()}>
        <IconButton
          class={['header-utility-btn', { 'is-active': browserOpen() }].filter(Boolean).join(' ')}
          icon="globe"
          label={t('desktop.bots.browserDockOpen')}
          onClick={() => toggleBrowserDock({ executor: { kind: 'bot', id: props.botId } })}
        />
        <IconButton
          class={['header-utility-btn', { 'is-active': props.terminalOpen }].filter(Boolean).join(' ')}
          icon="terminal"
          label={t('desktop.bots.terminalToggle')}
          onClick={props.onToggleTerminal}
        />
      </Show>
      <IconButton
        class={['header-utility-btn', { 'is-active': props.sideQuestionActive }].filter(Boolean).join(' ')}
        icon="help"
        label={t('desktop.bots.sideQuestion')}
        onClick={props.onToggleSideQuestion}
      />
    </>
  );
}
