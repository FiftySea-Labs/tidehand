import { createEffect, createSignal, Show } from 'solid-js';
import type { OverlayKind, OverlayStateSnapshot } from '../../../shared/overlay';
import { desktopBridge, invoke } from '../../app/host';
import { OverlayMiniDock } from './OverlayMiniDock';
import { OverlayStatusIsland } from './OverlayStatusIsland';
import '../../ui/motion/motion.css';

const EMPTY_OVERLAY_STATE: OverlayStateSnapshot = {
  statusIslandEnabled: true,
  islandPinned: false,
  islandExpanded: false,
  miniDockOpen: false,
  activeHostId: 'local',
  activeRunCount: 0,
  actionableCount: 0,
  activeRunSummaries: [],
  actionableItems: [],
  updatedAt: 0,
};

/**
 * Lightweight root shell mounted exclusively for `#overlay/island` and
 * `#overlay/mini-dock` hash routes without loading the full desktop workspace.
 */
export function OverlayRoot(props: { kind: OverlayKind }) {
  const [state, setState] = createSignal<OverlayStateSnapshot>(EMPTY_OVERLAY_STATE);

  createEffect(
    () => true,
    () => {
      void invoke<OverlayStateSnapshot>('overlay.getState', {})
        .then((snap) => {
          if (snap && typeof snap === 'object') setState(snap);
        })
        .catch(() => {
          // Keep initial empty state if bridge is unavailable.
        });

      const unsub = desktopBridge()?.subscribeOverlay?.((next) => {
        if (next && typeof next === 'object') setState(next);
      });
      return () => {
        unsub?.();
      };
    },
  );

  return (
    <Show when={props.kind === 'island'} fallback={<OverlayMiniDock state={state()} />}>
      <OverlayStatusIsland state={state()} />
    </Show>
  );
}
