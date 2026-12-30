import { createEffect, createMemo, createSignal } from 'solid-js';
import { invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import type { ProjectActiveSelection, ProjectListDirResponse } from './live-types';
import { parentDir } from './project-entry-navigation';

/** Revalidate recently opened paths before rendering them on a shared host, including after an ACL update. */
export function projectRecentFiles(projectId: () => string, entries: () => readonly ProjectActiveSelection[]) {
  const remote = useRemoteContext();
  const key = createMemo(() =>
    JSON.stringify([projectId(), remote.activeHost()?.hostId, remote.activeHost()?.effectiveAcl, entries()]),
  );
  const [allowed, setAllowed] = createSignal<{ key: string; paths: Set<string> }>();
  createEffect(key, (request) => {
    if (!remote.isRemote()) return;
    let cancelled = false;
    const parents = [...new Set(entries().map((item) => parentDir(item.relPath)))];
    const paths = new Set<string>();
    async function check() {
      for (let i = 0; i < parents.length; i += 3) {
        if (cancelled || request !== key()) return;
        await Promise.all(
          parents.slice(i, i + 3).map(async (relDir) => {
            try {
              const result = await invoke<ProjectListDirResponse>('projects.files.listDir', {
                projectId: projectId(),
                relDir,
              });
              for (const item of result.entries) paths.add(item.relPath);
            } catch {
              /* Unavailable paths are omitted until the next refresh. */
            }
          }),
        );
      }
      if (!cancelled && request === key()) setAllowed({ key: request, paths });
    }
    void check();
    return () => {
      cancelled = true;
    };
  });
  return createMemo(() =>
    !remote.isRemote()
      ? entries()
      : allowed()?.key === key()
        ? entries().filter((entry) => allowed()!.paths.has(entry.relPath))
        : [],
  );
}
