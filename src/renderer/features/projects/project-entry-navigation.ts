import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import type { ProjectActiveSelection, ProjectFileEntry } from './live-types';

export function parentDir(path: string) {
  const index = path.lastIndexOf('/');
  return index < 0 ? '' : path.slice(0, index);
}

export function entryPath(directory: string, name: string) {
  return directory ? `${directory}/${name}` : name;
}

export function newEntryDirectory(selection?: ProjectActiveSelection, configured?: string, explicit?: string) {
  const current = selection?.kind === 'dir' ? selection.relPath : parentDir(selection?.relPath ?? '');
  return (explicit ?? configured ?? current).replace(/\/+$/, '');
}

export function validDirectory(path: string) {
  return (
    !path ||
    path
      .split('/')
      .every(
        (segment) => segment && segment.trim() === segment && !segment.startsWith('.') && !/[\\:*?"<>|]/.test(segment),
      )
  );
}

export function noteTarget(input: string, defaultDir = '') {
  const raw = input.trim().replaceAll('\\', '/');
  if (!raw || raw.startsWith('/') || raw.startsWith('#') || !validDirectory(raw)) return;
  const leaf = raw.slice(raw.lastIndexOf('/') + 1).replace(/(\.md|\.markdown)(?:\.md|\.markdown)+$/i, '$1');
  const name = /\.(md|markdown)$/i.test(leaf) ? leaf : `${leaf}.md`;
  const directory = raw.includes('/') ? parentDir(raw) : defaultDir;
  if (!validDirectory(directory) || name.length > 160 || name.includes('..')) return;
  return { directory, name, relPath: entryPath(directory, name) };
}

export function isInside(path: string, dir: string) {
  return path === dir || path.startsWith(`${dir}/`);
}

export function collapseSources<T extends Pick<ProjectFileEntry, 'kind' | 'relPath'>>(entries: readonly T[]) {
  const dirs = new Set(entries.filter((entry) => entry.kind === 'dir').map((entry) => entry.relPath));
  return [...new Map(entries.map((item) => [item.relPath, item])).values()].filter((entry) => {
    for (let dir = parentDir(entry.relPath); dir; dir = parentDir(dir)) if (dirs.has(dir)) return false;
    return true;
  });
}

export function plannedMoves(
  sources: readonly ProjectFileEntry[],
  targetDir: string,
  existing: readonly ProjectFileEntry[],
  options: { keepBoth?: boolean; names?: ReadonlyMap<string, string>; manager?: boolean } = {},
) {
  const key = (name: string) => name.normalize().toLowerCase();
  const occupied = new Set(existing.map((row) => key(row.name)));
  return collapseSources(sources).map((entry) => {
    const custom = options.names?.get(entry.relPath);
    let name = custom?.trim() ?? entry.name;
    const blocked =
      (entry.kind === 'dir' && isInside(targetDir, entry.relPath)) ||
      parentDir(entry.relPath) === targetDir ||
      (options.manager === false && !!entry.aiReadOnly);
    const duplicate = occupied.has(key(name));
    if (!blocked && duplicate && options.keepBoth && custom === undefined) {
      const dot = entry.kind === 'file' ? name.lastIndexOf('.') : -1;
      const stem = dot > 0 ? name.slice(0, dot) : name;
      const suffix = dot > 0 ? name.slice(dot) : '';
      let index = 2;
      do {
        name = stem + ' (' + index++ + ')' + suffix;
      } while (occupied.has(key(name)));
    }
    const conflict =
      blocked ||
      occupied.has(key(name)) ||
      !name ||
      !validDirectory(name) ||
      name.includes('/') ||
      name.includes('..') ||
      name.length > 160;
    if (!conflict) occupied.add(key(name));
    return { entry, name, blocked, duplicate, conflict };
  });
}

export function selectProjectRows(
  entries: readonly ProjectFileEntry[],
  current: readonly ProjectFileEntry[],
  entry: ProjectFileEntry,
  anchor: string | undefined,
  range: boolean,
) {
  const index = entries.findIndex((item) => item.relPath === anchor);
  const end = entries.findIndex((item) => item.relPath === entry.relPath);
  const next = new Map(current.map((item) => [item.relPath, item]));
  if (range && index >= 0 && end >= 0) {
    for (const row of entries.slice(Math.min(index, end), Math.max(index, end) + 1)) next.set(row.relPath, row);
  } else if (!next.delete(entry.relPath)) next.set(entry.relPath, entry);
  return [...next.values()];
}

export function searchChoiceIndex(key: string, index: number, count: number) {
  if (count === 0) return -1;
  if (key === 'ArrowDown') return (index + 1) % count;
  return index <= 0 ? count - 1 : index - 1;
}

export function remapDirectoryList(paths: readonly string[], source: string, destination?: string) {
  return [
    ...new Set(
      paths.flatMap((path) => {
        if (!isInside(path, source)) return [path];
        return destination ? [destination + path.slice(source.length)] : [];
      }),
    ),
  ];
}

// The manifest owns custom labels, even when a user retains the original template id.
export function localizedTemplateLabel(t: DesktopTranslate, tpl: { id: string; label: string }) {
  switch (tpl.id) {
    case 'paper-note':
      return tpl.label === 'Paper literature note' ? t('desktop.projects.navTemplatePaperNote') : tpl.label;
    case 'rebuttal-draft':
      return tpl.label === 'Reviewer rebuttal' ? t('desktop.projects.navTemplateRebuttalDraft') : tpl.label;
    case 'course-note':
      return tpl.label === 'Lecture note' ? t('desktop.projects.navTemplateCourseNote') : tpl.label;
    case 'mistake-card':
      return tpl.label === 'Mistake flashcard' ? t('desktop.projects.navTemplateMistakeCard') : tpl.label;
    case 'topic-brief':
      return tpl.label === 'Editorial brief' ? t('desktop.projects.navTemplateTopicBrief') : tpl.label;
    case 'novel-chapter':
      return tpl.label === 'New chapter' ? t('desktop.projects.navTemplateNovelChapter') : tpl.label;
    case 'character-card':
      return tpl.label === 'Character sheet' ? t('desktop.projects.navTemplateCharacterCard') : tpl.label;
    case 'weekly-review':
      return tpl.label === 'Weekly review' ? t('desktop.projects.navTemplateWeeklyReview') : tpl.label;
    case 'daily-journal':
      return tpl.label === "Today's journal" ? t('desktop.projects.navTemplateDailyJournal') : tpl.label;
    default:
      return tpl.label;
  }
}
