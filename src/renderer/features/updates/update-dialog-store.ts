import { createSignal } from 'solid-js';
import type { UpdateSucceededUpgradeData } from './types';

export type UpdateDialogMode = 'update' | 'whats_new';

const [dialogOpen, setDialogOpen] = createSignal(false);
const [dialogMode, setDialogMode] = createSignal<UpdateDialogMode>('update');
const [whatsNewSnapshot, setWhatsNewSnapshot] = createSignal<UpdateSucceededUpgradeData | undefined>(undefined);

export function openUpdateDialog(mode: UpdateDialogMode = 'update', snapshot?: UpdateSucceededUpgradeData): void {
  setDialogMode(mode);
  setWhatsNewSnapshot(mode === 'whats_new' ? snapshot : undefined);
  setDialogOpen(true);
}

export function closeUpdateDialog(): void {
  setDialogOpen(false);
  setWhatsNewSnapshot(undefined);
}

export function useUpdateDialogState() {
  return {
    open: dialogOpen,
    mode: dialogMode,
    whatsNewSnapshot,
    openDialog: openUpdateDialog,
    closeDialog: closeUpdateDialog,
  };
}
