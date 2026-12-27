import { createEffect, Show } from 'solid-js';
import { createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { toast } from '../../ui/toast/toast-store';
import type { UpdateStateData } from './types';
import { UpdateDialog } from './UpdateDialog';
import { openUpdateDialog, useUpdateDialogState } from './update-dialog-store';
import './updates.css';

const POST_UPGRADE_TOAST_ID = 'desktop-post-upgrade';

/**
 * Top-level desktop update coordinator mounted once in `App.tsx`.
 * Renders the L3 `UpdateDialog` on demand and surfaces a one-time dismissible
 * toast after a verified upgrade (`succeededUpgrade`).
 */
export function DesktopUpdateHost(props: { desktop: boolean }) {
  const { t } = usePreferences();
  const updates = createHostQuery<UpdateStateData>('updates.getState', () => (props.desktop ? {} : undefined), true);
  const dialog = useUpdateDialogState();
  let announcedVersion = '';

  createEffect(
    () => updates.data()?.succeededUpgrade?.targetVersion,
    (upgradedVersion) => {
      if (!props.desktop || !upgradedVersion || upgradedVersion === announcedVersion) return;
      announcedVersion = upgradedVersion;
      const dismissUpgrade = () => {
        void invoke('updates.dismissSucceededUpgrade', { version: upgradedVersion })
          .then(() => updates.refresh())
          .catch(() => {
            // Best-effort dismissal persistence.
          });
      };
      toast.success(t('desktop.settingsGeneral.updatedToVersion', { version: upgradedVersion }), {
        id: POST_UPGRADE_TOAST_ID,
        duration: 8_000,
        dismissible: true,
        testId: 'post-upgrade-toast',
        action: {
          label: t('desktop.settingsGeneral.updateWhatsNewAction'),
          accent: true,
          onClick: () => {
            dismissUpgrade();
            openUpdateDialog('whats_new');
          },
        },
        onDismiss: dismissUpgrade,
      });
    },
  );

  return (
    <Show when={props.desktop && dialog.open() && updates.data()}>
      {(state) => (
        <UpdateDialog state={state()} mode={dialog.mode()} onRefresh={updates.refresh} onClose={dialog.closeDialog} />
      )}
    </Show>
  );
}
