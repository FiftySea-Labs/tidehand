import { createMemo, createSignal, For, Show, untrack } from 'solid-js';
import { createHostQuery } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { isPinyinMatcherReady, matchPinyinHighlights, preloadPinyinMatcher } from '../settings/search/pinyin';
import type { ProjectListDirResponse } from './live-types';
import { isInside, parentDir, validDirectory } from './project-entry-navigation';

export function ProjectDirectoryPicker(props: {
  projectId: string;
  directory: string;
  disabled?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pinned: readonly string[];
  recent: readonly string[];
  current?: string;
  excluded?: readonly string[];
  canManage?: boolean;
  onSelect: (relDir: string) => void;
}) {
  const { t } = usePreferences();
  const open = () => props.open;
  if (untrack(open)) void preloadPinyinMatcher();
  const [path, setPath] = createSignal(untrack(() => props.directory));
  const [query, setQuery] = createSignal('');
  let input: HTMLInputElement | undefined;
  const allowed = (dir: string) => validDirectory(dir) && !props.excluded?.some((root) => isInside(dir, root));
  const folder = () => (query().includes('/') ? parentDir(query()) : path());
  const listing = createHostQuery<ProjectListDirResponse>(
    'projects.files.listDir',
    () => (open() && allowed(folder()) ? { projectId: props.projectId, relDir: folder() } : undefined),
    false,
  );
  const rootLabel = () => t('desktop.projects.settingsInboxDirRoot');
  const matches = createMemo(() => {
    const term = query()
      .slice(query().lastIndexOf('/') + 1)
      .toLowerCase();
    const pinyin = isPinyinMatcherReady();
    return (
      (listing.data()?.relDir === folder() ? listing.data()?.entries : [])?.filter(
        (entry) =>
          entry.kind === 'dir' &&
          allowed(entry.relPath) &&
          (props.canManage !== false || !entry.aiReadOnly) &&
          (!term || entry.name.toLowerCase().includes(term) || (pinyin && matchPinyinHighlights(entry.name, term))),
      ) ?? []
    );
  });
  function navigate(dir: string) {
    if (!allowed(dir) || props.disabled) return;
    setQuery('');
    setPath(dir);
    input?.focus();
  }
  function select(dir: string) {
    if (!allowed(dir) || props.disabled) return;
    props.onSelect(dir);
    props.onOpenChange(false);
  }
  return (
    <div class="project-dir-picker">
      <button
        type="button"
        class="project-dir-target"
        aria-expanded={open() ? 'true' : 'false'}
        disabled={props.disabled}
        onClick={() => {
          if (open()) {
            props.onOpenChange(false);
            return;
          }
          void preloadPinyinMatcher();
          setPath(props.directory);
          setQuery('');
          props.onOpenChange(true);
          requestAnimationFrame(() => input?.focus());
        }}
      >
        <Icon name="folder" size="sm" />
        <span>{props.directory || rootLabel()}</span>
        <Icon name="down" size="xs" />
      </button>
      <Show when={open()}>
        <div class="project-dir-shortcuts" role="group" aria-label={t('desktop.projects.navRecentFolders')}>
          <button type="button" class="project-filter-pill" onClick={() => navigate('')}>
            {rootLabel()}
          </button>
          <For
            each={[...new Set([props.current, ...props.pinned, ...props.recent])].filter(
              (item): item is string => !!item && allowed(item),
            )}
          >
            {(dir) => (
              <button type="button" class="project-filter-pill" title={dir} onClick={() => select(dir)}>
                <Icon name={props.pinned.includes(dir) ? 'pin' : 'folder'} size="xs" />
                {dir}
              </button>
            )}
          </For>
        </div>
        <label class="field">
          <input
            type="search"
            autofocus
            disabled={props.disabled}
            ref={input}
            placeholder={t('desktop.projects.targetDirPlaceholder')}
            aria-label={t('desktop.projects.navChooseDir')}
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value.replaceAll('\\', '/'))}
            onKeyDown={(e) => {
              if (e.isComposing || e.keyCode === 229) return;
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                const form = e.currentTarget.form;
                props.onOpenChange(false);
                requestAnimationFrame(() =>
                  form?.querySelector<HTMLElement>('input[type=text], button.project-dir-target')?.focus(),
                );
              }
              if (e.key !== 'Enter') return;
              e.preventDefault();
              const choice = matches().find((item) => item.relPath === query()) ?? matches()[0];
              if (choice) navigate(choice.relPath);
            }}
          />
        </label>
        <div class="project-dir-trail">
          <button
            type="button"
            class="icon-button"
            aria-label={t('desktop.projects.navParent')}
            disabled={!folder()}
            onClick={() => navigate(parentDir(folder()))}
          >
            <Icon name="back" size="xs" />
          </button>
          <span>{folder() || rootLabel()}</span>
          <button
            type="button"
            class="project-filter-pill"
            disabled={
              !allowed(folder()) ||
              listing.data()?.relDir !== folder() ||
              (props.canManage === false && listing.data()?.aiReadOnlyDir)
            }
            onClick={() => select(folder())}
          >
            {t('desktop.projects.settingsInboxDirSelectHere')}
          </button>
        </div>
        <div class="project-dir-list">
          <Show when={!allowed(folder()) || listing.error()}>
            <p role="alert">{t('desktop.projects.navNoFolder')}</p>
          </Show>
          <For each={matches()}>
            {(entry) => (
              <button type="button" class="project-popover-item" onClick={() => navigate(entry.relPath)}>
                <Icon name="folder" size="sm" />
                {entry.name}
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
