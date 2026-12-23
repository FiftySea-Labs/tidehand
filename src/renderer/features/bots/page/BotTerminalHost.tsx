import { createEffect, createSignal, lazy, Loading as SolidLoading, Show } from 'solid-js';

const WorkspaceTerminalPane = lazy(() => import('../../terminal/WorkspaceTerminalPane'), {
  export: 'WorkspaceTerminalPane',
});

/**
 * Lazily loads the xterm.js workspace terminal chunk only after the user opens
 * the terminal at least once, keeping `@xterm/*` out of the initial chat bundle
 * while preserving PTY session state across subsequent hide/reopen toggles.
 */
export function BotTerminalHost(props: {
  botId: string;
  workspacePath?: string;
  open: boolean;
  remoteActive: boolean;
  onClose: () => void;
}) {
  const [everOpened, setEverOpened] = createSignal(false);

  createEffect(
    () => props.open && !props.remoteActive,
    (active) => {
      if (active) setEverOpened(true);
    },
  );

  return (
    <Show when={everOpened() && !props.remoteActive}>
      <SolidLoading>
        <WorkspaceTerminalPane
          botId={props.botId}
          workspacePath={props.workspacePath}
          open={props.open && !props.remoteActive}
          remoteActive={props.remoteActive}
          onClose={props.onClose}
        />
      </SolidLoading>
    </Show>
  );
}
