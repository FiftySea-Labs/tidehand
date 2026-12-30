import { createEffect, createMemo, createSignal } from 'solid-js';
import type { ProjectSearchKind, ProjectSearchResult } from '../../../shared/projects';
import { intersectProjectDirectories, splitProjectSearchScope } from '../../../shared/project-search-scope';
import { invoke } from '../../app/host';
import type { ProjectListDirResponse } from './live-types';
import { isInside, parentDir, searchChoiceIndex, validDirectory } from './project-entry-navigation';

interface SearchData {
  key: string;
  result?: ProjectSearchResult;
  directories: string[];
  error?: unknown;
}

async function matchingDirectories(projectId: string, query: string, scopes: readonly string[]) {
  const path = query.replaceAll('\\', '/').replace(/\/$/, '');
  if (!path || !validDirectory(path) || path.startsWith('#')) return [];
  const base = parentDir(path);
  const leaf = path.slice(base ? base.length + 1 : 0).toLowerCase();
  const result = await invoke<ProjectListDirResponse>('projects.files.listDir', { projectId, relDir: base });
  return result.entries
    .filter(
      (entry) =>
        entry.kind === 'dir' &&
        entry.name.toLowerCase().includes(leaf) &&
        (!scopes.length || scopes.some((scope) => isInside(entry.relPath, scope))),
    )
    .sort((a, b) => Number(b.relPath === path) - Number(a.relPath === path))
    .slice(0, 8)
    .map((entry) => entry.relPath);
}

export function createProjectSearchController(options: {
  projectId: () => string;
  query: () => string;
  kind?: () => ProjectSearchKind;
  scopes?: () => readonly string[];
}) {
  const key = createMemo(() =>
    JSON.stringify([options.projectId(), options.query().trim(), options.kind?.(), options.scopes?.()]),
  );
  const [data, setData] = createSignal<SearchData>();
  const active = () => (data()?.key === key() ? data() : undefined);
  createEffect(key, (requestKey) => {
    const projectId = options.projectId();
    const raw = options.query().trim();
    const pathQuery = raw.replaceAll('\\', '/');
    const query = validDirectory(pathQuery) ? pathQuery : raw;
    const kind = options.kind?.();
    const selected = options.scopes?.() ?? [];
    setData(undefined);
    if (!query) return;
    const { directory } = splitProjectSearchScope(query);
    const scopes = [
      ...new Set(
        selected
          .map((path) => intersectProjectDirectories(directory, path))
          .filter((path): path is string => path !== null),
      ),
    ];
    if (directory === null || (selected.length && !scopes.length)) {
      setData({ key: requestKey, directories: [] });
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const search = (dirPrefix?: string) =>
          invoke<ProjectSearchResult>('projects.search', {
            projectId,
            query,
            dirPrefix,
            limit: 30,
            kinds: kind && kind !== 'all' ? [kind] : undefined,
          });
        const scopedSearch = async () => {
          if (!scopes.length) return [await search()];
          const partial: ProjectSearchResult[] = [];
          for (let offset = 0; offset < scopes.length && !cancelled; offset += 3) {
            partial.push(...(await Promise.all(scopes.slice(offset, offset + 3).map(search))));
          }
          return partial;
        };
        const [results, folders] = await Promise.all([
          scopedSearch(),
          kind && kind !== 'all' ? [] : matchingDirectories(projectId, query, scopes).catch(() => []),
        ]);
        if (cancelled || key() !== requestKey) return;
        const first = results[0]!;
        const result = scopes.length
          ? {
              ...first,
              files: results.flatMap((res, i) => res.files.filter((hit) => isInside(hit.relPath, scopes[i]!))),
              hits: results
                .flatMap((res, i) => res.hits.filter((hit) => isInside(hit.relPath, scopes[i]!)))
                .sort((a, b) => (b.score ?? 0) - (a.score ?? 0)),
              conversations: [],
            }
          : first;
        const path = query.replaceAll('\\', '/').replace(/\/$/, '');
        const directories = new Set(folders);
        if (!kind || kind === 'all') {
          for (const hit of result.files) {
            let dir = parentDir(hit.relPath);
            while (dir) {
              if (
                (dir === path || dir.endsWith('/' + path)) &&
                (!scopes.length || scopes.some((scope) => isInside(dir, scope)))
              )
                directories.add(dir);
              dir = parentDir(dir);
            }
          }
        }
        setData({ key: requestKey, result, directories: [...directories].slice(0, 10) });
      } catch (error) {
        if (!cancelled && key() === requestKey) setData({ key: requestKey, directories: [], error });
      }
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  });
  return {
    key,
    result: () => active()?.result,
    directories: () => active()?.directories ?? [],
    error: () => active()?.error,
    loading: () => Boolean(options.query().trim()) && !active(),
  };
}

export function createProjectSearchKeyboard(
  key: () => string,
  defaultIndex: () => number,
  root: () => HTMLElement | undefined,
) {
  const [choice, setChoice] = createSignal<{ key: string; index: number }>();
  // A second key can arrive before the reactive highlight reaches the DOM.
  let latest: { key: string; index: number } | undefined;
  const index = () => (choice()?.key === key() ? choice()!.index : defaultIndex());
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229 || !['ArrowUp', 'ArrowDown', 'Enter'].includes(e.key)) return;
    const rows = root()?.querySelectorAll<HTMLButtonElement>('button.project-search-hit');
    e.preventDefault();
    if (!rows?.length) return;
    const current = latest?.key === key() ? latest.index : index();
    if (e.key === 'Enter') {
      if (!e.repeat) rows[current]?.click();
      return;
    }
    const next = searchChoiceIndex(e.key, current, rows.length);
    latest = { key: key(), index: next };
    setChoice(latest);
    rows[next]?.scrollIntoView({ block: 'nearest' });
  };
  createEffect(key, () => {
    latest = undefined;
    setChoice(undefined);
  });
  return { index, onKeyDown };
}
