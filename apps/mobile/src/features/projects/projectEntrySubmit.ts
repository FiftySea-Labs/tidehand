/**
 * Pure (React-Native-free) submit helper for Mobile Project create/rename/move entry dialogs.
 * Allows empty filename when `templateId` is set (e.g. `{{YYYY-MM-DD}}.md` daily journal)
 * and returns the created file path so callers can auto-open it in 1 tap.
 */
export async function executeMobileProjectEntryDialog(params: {
  projectId: string;
  relDir: string;
  dialog:
    | {
        mode: 'create';
        kind: 'md' | 'thesis' | 'csv' | 'folder';
        value: string;
        templateId?: string;
        templateDir?: string;
        targetDir?: string;
        templateOnExists?: 'error' | 'open_or_append';
      }
    | { mode: 'rename'; entry: { relPath: string }; value: string }
    | { mode: 'move'; entry: { relPath: string }; value: string };
  createProjectEntry: (input: {
    projectId: string;
    parentRelDir?: string;
    name: string;
    kind: 'md' | 'thesis' | 'csv' | 'folder';
    templateId?: string;
    templateVars?: Record<string, string>;
    onExists?: 'error' | 'open_or_append';
  }) => Promise<{ relPath: string; kind: 'file' | 'dir' }>;
  renameProjectEntry: (input: { projectId: string; relPath: string; newName: string }) => Promise<unknown>;
  moveProjectEntry: (input: { projectId: string; relPath: string; targetParentRelDir?: string }) => Promise<unknown>;
}): Promise<{
  createdRelPath?: string;
  createdKind?: 'file' | 'dir';
  movedFromRelPath?: string;
  movedToRelPath?: string;
} | null> {
  const { projectId, relDir, dialog } = params;
  const val = dialog.value.trim();
  const allowEmpty = dialog.mode === 'move' || (dialog.mode === 'create' && Boolean(dialog.templateId));
  if (!allowEmpty && !val) return null;

  if (dialog.mode === 'create') {
    const parentRelDir = dialog.templateDir || (dialog.targetDir ?? relDir);
    const res = await params.createProjectEntry({
      projectId,
      parentRelDir,
      name: val,
      kind: dialog.kind,
      ...(dialog.templateId ? { templateId: dialog.templateId } : {}),
      ...(dialog.templateId && val ? { templateVars: { title: val } } : {}),
      ...(dialog.templateOnExists ? { onExists: dialog.templateOnExists } : {}),
    });
    return { createdRelPath: res?.relPath, createdKind: res?.kind };
  }
  if (dialog.mode === 'rename') {
    const res = (await params.renameProjectEntry({
      projectId,
      relPath: dialog.entry.relPath,
      newName: val,
    })) as { newRelPath?: string } | undefined;
    const slash = dialog.entry.relPath.lastIndexOf('/');
    const parent = slash > 0 ? dialog.entry.relPath.slice(0, slash) : '';
    const fallbackNew = parent ? `${parent}/${val}` : val;
    return { movedFromRelPath: dialog.entry.relPath, movedToRelPath: res?.newRelPath || fallbackNew };
  }
  const res = (await params.moveProjectEntry({
    projectId,
    relPath: dialog.entry.relPath,
    targetParentRelDir: val,
  })) as { newRelPath?: string } | undefined;
  const baseName = dialog.entry.relPath.split('/').pop() || dialog.entry.relPath;
  const cleanDest = val.replace(/^\/+|\/+$/g, '');
  const fallbackNew = cleanDest ? `${cleanDest}/${baseName}` : baseName;
  return { movedFromRelPath: dialog.entry.relPath, movedToRelPath: res?.newRelPath || fallbackNew };
}
