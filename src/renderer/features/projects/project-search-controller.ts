import { createEffect, createMemo, createSignal, onCleanup, useContext } from 'solid-js';
import type { ProjectSearchKind, ProjectSearchResult } from '../../../shared/projects';
import {
  projectPathRank,
  projectSearchDirectories,
  quickOpenTarget,
  splitProjectSearchScope,
} from '../../../shared/project-search-scope';
import { DirectoryContext } from './project-directory-shortcuts';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { toast } from '../../ui/toast';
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

type SearchMode = import('../../../shared/projects').ProjectSearchMode;
type SearchHit = import('../../../shared/projects').ProjectSearchHit;

export function createProjectSearchController(options: {
  projectId: () => string;
  query: () => string;
  kind?: () => ProjectSearchKind;
  mode?: () => SearchMode;
  composing?: () => boolean;
  scopes?: () => readonly string[];
  recent?: () => readonly string[];
}) {
  const remote = useRemoteContext();
  const dirs = useContext(DirectoryContext);
  const v2 = () => !remote.isRemote() || remote.activeHost()?.capabilities?.includes('project-search-scope-v2');
  const scopes = () => (dirs?.scoped() ? dirs.scopes() : options.scopes?.());
  const blocked = () => Boolean(dirs?.scoped() && !dirs.scopes().length);
  const mode = () => options.mode?.() ?? 'all';
  const [cursor, setCursor] = createSignal<{ key: string; token: string }>();
  const [attempt, setAttempt] = createSignal(0);
  const baseKey = createMemo(() =>
    JSON.stringify([
      remote.activeHost()?.hostId,
      remote.activeHost()?.effectiveAcl,
      options.projectId(),
      mode(),
      options.query().trim(),
      options.kind?.(),
      scopes(),
      blocked(),
      dirs?.active(),
      options.recent?.(),
      options.composing?.(),
      v2(),
      attempt(),
    ]),
  );
  createEffect(baseKey, () => {
    setCursor(undefined);
  });
  const key = createMemo(() => JSON.stringify([baseKey(), cursor()?.key === baseKey() ? cursor()?.token : null]));
  const [data, setData] = createSignal<SearchData>();
  const active = () => (data()?.key === key() ? data() : undefined);
  let sequence = 0;
  let jump = 0;
  let disposed = false;
  onCleanup(() => {
    disposed = true;
  });
  createEffect(key, (requestKey) => {
    const request = ++sequence;
    const current = () => !disposed && request === sequence && key() === requestKey;
    const projectId = options.projectId();
    const raw = options.query().trim();
    const target = quickOpenTarget(raw);
    const searchMode = mode();
    const quick = searchMode === 'quick';
    const query = (quick ? target.query : raw).replaceAll('\\', '/');
    const kind = options.kind?.();
    const selected = scopes();
    const modern = v2();
    const token = cursor()?.key === baseKey() ? cursor()?.token : undefined;
    setData(undefined);
    if (!query || options.composing?.() || blocked()) return;
    const { directory, terms } = splitProjectSearchScope(query);
    const prefixes = projectSearchDirectories(directory, selected?.length ? selected : undefined);
    if (!prefixes.length) {
      setData({ key: requestKey, directories: [] });
      return;
    }
    const inScope = (path: string) => prefixes.some((prefix) => !prefix || isInside(path, prefix));
    const recentPaths = options.recent?.() ?? [];
    const timer = setTimeout(async () => {
      try {
        const search = (dirPrefix?: string) =>
          invoke<ProjectSearchResult>('projects.search', {
            projectId,
            query: modern && quick ? raw.replaceAll('\\', '/') : query,
            dirPrefix: dirPrefix || undefined,
            limit: 30,
            kinds: kind && kind !== 'all' ? [kind] : undefined,
            ...(modern
              ? {
                  mode: searchMode,
                  dirPrefixes: selected?.length ? prefixes : undefined,
                  cursor: token,
                  recentPaths: quick ? recentPaths : undefined,
                }
              : {}),
          });
        const responses: ProjectSearchResult[] = [];
        let failure: unknown;
        if (modern) responses.push(await search());
        else {
          for (let i = 0; i < prefixes.length && current(); i += 3) {
            for (const res of await Promise.allSettled(prefixes.slice(i, i + 3).map(search))) {
              if (res.status === 'fulfilled') responses.push(res.value);
              else failure = res.reason;
            }
          }
        }
        if (!current()) return;
        const first = responses[0];
        if (!first) throw failure ?? new Error('SEARCH_FAILED');
        const path = terms.join(' ').replace(/\/$/, '');
        const recent = new Map(recentPaths.map((item, i) => [item, i]));
        const unique = new Map<string, ProjectSearchResult['files'][number]>();
        const hitMap = new Map<string, SearchHit>();
        const directories = new Set((first.directories ?? []).filter(inScope));
        for (const response of responses) {
          const byPath = new Map((response.hits ?? []).map((item) => [item.relPath, item]));
          for (const file of response.files ?? []) {
            if (!inScope(file.relPath)) continue;
            const sibling = byPath.get(file.relPath);
            if (quick && !modern && !projectPathRank(file.relPath, path) && !file.matchedBy?.includes('pinyin'))
              continue;
            if (searchMode === 'body' && !modern && !file.matchedBy?.includes('body')) continue;
            const matches = searchMode === 'body' && !modern && file.matches?.length ? file.matches : [file];
            for (const match of matches) {
              const lineNumber = quick ? target.lineNumber : match.lineNumber;
              const item = {
                ...file,
                lineNumber,
                snippet: quick ? '' : match.snippet,
                title: quick ? file.name : file.title,
              };
              const id = JSON.stringify([file.relPath, lineNumber, match.page]);
              unique.set(id, item);
              hitMap.set(id, { ...sibling, ...item, projectId });
            }
          }
        }
        const ids = [...unique.keys()];
        if (!modern)
          ids.sort((a, b) => {
            const x = hitMap.get(a)!;
            const y = hitMap.get(b)!;
            return quick
              ? projectPathRank(y.relPath, path) - projectPathRank(x.relPath, path) ||
                  (recent.get(x.relPath) ?? Infinity) - (recent.get(y.relPath) ?? Infinity)
              : (y.score ?? 0) - (x.score ?? 0);
          });
        const result = {
          ...first,
          files: ids.map((id) => unique.get(id)!),
          hits: ids.map((id) => hitMap.get(id)!),
          partial:
            first.partial ||
            !!failure ||
            (!modern && (searchMode !== 'all' || responses.some((res) => (res.files?.length ?? 0) >= 30))),
          conversations: searchMode === 'all' && !selected?.length && !directory ? first.conversations : [],
        };
        if (searchMode !== 'body' && (!kind || kind === 'all') && !token) {
          const folders = await matchingDirectories(projectId, path, prefixes.filter(Boolean)).catch(() => []);
          for (const folder of folders) directories.add(folder);
          for (const hit of result.files) {
            for (let dir = parentDir(hit.relPath); dir; dir = parentDir(dir)) {
              if ((dir === path || dir.endsWith('/' + path)) && inScope(dir)) directories.add(dir);
            }
          }
        }
        if (current()) setData({ key: requestKey, result, directories: [...directories].slice(0, 10) });
      } catch (error) {
        if (current()) setData({ key: requestKey, directories: [], error });
      }
    }, 120);
    return () => {
      sequence++;
      clearTimeout(timer);
    };
  });
  async function open(
    hit: Pick<SearchHit, 'relPath' | 'mtimeMs' | 'lineNumber' | 'matchedCompanion' | 'page'>,
    onOpen: (path: string, line?: number, page?: number) => void,
  ) {
    const request = sequence;
    const seq = ++jump;
    const original = key();
    if (!active()?.result || options.composing?.() || blocked()) return;
    if (mode() !== 'body' || !hit.lineNumber || hit.page || hit.matchedCompanion || !hit.mtimeMs) {
      if (hit.page && /\.pdf$/i.test(hit.relPath)) onOpen(hit.relPath, undefined, hit.page);
      else onOpen(hit.relPath, hit.lineNumber);
      return;
    }
    const terms =
      active()
        ?.result?.parsedFilters?.text.match(/"[^"]+"|\S+/g)
        ?.map((term) => term.replace(/^"|"$/g, '').toLowerCase()) ?? [];
    try {
      const file = await invoke<import('./live-types').ProjectFileReadResult>('projects.files.read', {
        projectId: options.projectId(),
        relPath: hit.relPath,
      });
      if (disposed || request !== sequence || jump !== seq || original !== key()) return;
      let line = hit.lineNumber;
      if (file.mtimeMs !== hit.mtimeMs) {
        const lines = file.content?.toLowerCase().split('\n') ?? [];
        const matches = lines.flatMap((value, i) =>
          terms.length && terms.every((term) => value.includes(term)) ? [i + 1] : [],
        );
        if (!matches.length) {
          toast.warning(t('desktop.projects.searchChanged'));
          return;
        }
        line = matches.sort((a, b) => Math.abs(a - line) - Math.abs(b - line))[0]!;
      }
      onOpen(hit.relPath, line);
    } catch (error) {
      if (!disposed && request === sequence && jump === seq && original === key())
        toast.error(formatError(error).message);
    }
  }
  const { t, formatError } = usePreferences();
  return {
    key,
    open,
    blocked,
    scopes,
    retry: () => {
      setCursor(undefined);
      setAttempt((n) => n + 1);
    },
    next: () => {
      const token = active()?.result?.nextCursor;
      if (token) setCursor({ key: baseKey(), token });
    },
    result: () => active()?.result,
    directories: () => active()?.directories ?? [],
    error: () => active()?.error,
    loading: () => !!options.query().trim() && !active() && !blocked() && !options.composing?.(),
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
