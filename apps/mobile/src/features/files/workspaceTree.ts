import type { MobileWorkspaceFileEntry } from './diffAndFilesStore';

export interface WorkspaceTreeNode {
  kind: 'dir' | 'file';
  name: string;
  path: string;
  depth: number;
  size?: number;
  entry?: MobileWorkspaceFileEntry;
  children?: WorkspaceTreeNode[];
}

interface MutableDirNode {
  name: string;
  path: string;
  dirs: Map<string, MutableDirNode>;
  files: Array<{ name: string; path: string; size: number; entry: MobileWorkspaceFileEntry }>;
}

/**
 * Builds a deterministic sorted directory tree from flat relative workspace
 * paths (directories first, then files alphabetically) for `WorkspaceFilesModal` (M12 / P1-3).
 */
export function buildWorkspaceFileTree(entries: readonly MobileWorkspaceFileEntry[]): WorkspaceTreeNode[] {
  const root: MutableDirNode = { name: '', path: '', dirs: new Map(), files: [] };

  for (const entry of entries) {
    const cleanPath = entry.displayPath.replace(/^\/+/, '').trim();
    if (!cleanPath) continue;
    const segments = cleanPath.split('/').filter(Boolean);
    if (segments.length === 0) continue;

    let cursor = root;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]!;
      const nextPath = cursor.path ? `${cursor.path}/${seg}` : seg;
      let childDir = cursor.dirs.get(seg);
      if (!childDir) {
        childDir = { name: seg, path: nextPath, dirs: new Map(), files: [] };
        cursor.dirs.set(seg, childDir);
      }
      cursor = childDir;
    }

    const leaf = segments[segments.length - 1]!;
    cursor.files.push({ name: leaf, path: cleanPath, size: entry.size, entry });
  }

  function materialize(dir: MutableDirNode, depth: number): WorkspaceTreeNode[] {
    const dirNodes: WorkspaceTreeNode[] = [...dir.dirs.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((child) => ({
        kind: 'dir',
        name: child.name,
        path: child.path,
        depth,
        children: materialize(child, depth + 1),
      }));

    const fileNodes: WorkspaceTreeNode[] = [...dir.files]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((file) => ({
        kind: 'file',
        name: file.name,
        path: file.path,
        depth,
        size: file.size,
        entry: file.entry,
      }));

    return [...dirNodes, ...fileNodes];
  }

  return materialize(root, 0);
}

/**
 * Flattens a workspace tree respecting expanded directory paths (or expanding
 * everything automatically when a search query is active).
 */
export function flattenVisibleWorkspaceTree(
  nodes: readonly WorkspaceTreeNode[],
  expandedDirs: ReadonlySet<string>,
  expandAll: boolean,
): WorkspaceTreeNode[] {
  const out: WorkspaceTreeNode[] = [];
  const walk = (list: readonly WorkspaceTreeNode[]) => {
    for (const node of list) {
      out.push(node);
      if (node.kind === 'dir' && node.children && (expandAll || expandedDirs.has(node.path))) {
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return out;
}
