import { createSignal } from 'solid-js';

export type UpdateDialogMode = 'update' | 'whats_new';

const [dialogOpen, setDialogOpen] = createSignal(false);
const [dialogMode, setDialogMode] = createSignal<UpdateDialogMode>('update');

export function openUpdateDialog(mode: UpdateDialogMode = 'update'): void {
  setDialogMode(mode);
  setDialogOpen(true);
}

export function closeUpdateDialog(): void {
  setDialogOpen(false);
}

export function useUpdateDialogState() {
  return {
    open: dialogOpen,
    mode: dialogMode,
    openDialog: openUpdateDialog,
    closeDialog: closeUpdateDialog,
  };
}
