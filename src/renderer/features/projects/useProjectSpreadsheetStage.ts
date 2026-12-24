import { createMemo, createSignal, type Accessor } from 'solid-js';
import type { ProjectFileReadResult } from './live-types';
import type { ProjectSpreadsheetEditorState } from './ProjectSpreadsheetEditor';

/**
 * Encapsulates `.xlsx`/`.xls` stage state (`projects-v9`), tracking reload sequence,
 * live editor `{ editable, sha256 }` metadata, and File History restore authorization.
 */
export function useProjectSpreadsheetStage(params: {
  file: Accessor<ProjectFileReadResult | undefined>;
  selectionExt?: Accessor<string>;
  isRemote: Accessor<boolean>;
  activeHostCapabilities: Accessor<readonly string[] | undefined>;
  canWrite: Accessor<boolean>;
  canEditCurrentFile: Accessor<boolean>;
}) {
  const [reloadSeq, setReloadSeq] = createSignal(0);
  const [meta, setMeta] = createSignal<ProjectSpreadsheetEditorState>();

  const supportsProjectsV9 = createMemo(
    () => !params.isRemote() || Boolean(params.activeHostCapabilities()?.includes('projects-v9')),
  );

  const isSpreadsheetFile = createMemo(() => {
    const ext = params.selectionExt ? params.selectionExt() : (params.file()?.ext.toLowerCase() ?? '');
    return supportsProjectsV9() && (ext === '.xlsx' || ext === '.xls');
  });

  const effectiveEditable = createMemo(() => isSpreadsheetFile() && Boolean(params.canWrite() && meta()?.editable));

  const canRestoreHistory = createMemo(() => (isSpreadsheetFile() ? effectiveEditable() : params.canEditCurrentFile()));

  const historySha256 = createMemo(() =>
    isSpreadsheetFile() ? meta()?.sha256 || params.file()?.sha256 : params.file()?.sha256,
  );

  return {
    reloadSeq,
    setMeta,
    isSpreadsheetFile,
    effectiveEditable,
    canRestoreHistory,
    historySha256,
    bumpReload: () => setReloadSeq((v) => v + 1),
    refreshIfActive: () => {
      if (isSpreadsheetFile()) setReloadSeq((v) => v + 1);
    },
    resetForSelection: () => setMeta(undefined),
  };
}
