import { createSignal, For, Show, useContext } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { Icon } from '../../ui/icons';
import { DirectoryContext } from './project-directory-shortcuts';

export function ProjectWorksets(props: {
  selected?: string[];
  onSelect?: () => void;
  register?: (open: () => void) => void;
}) {
  const dirs = useContext(DirectoryContext);
  if (!dirs) return null;
  const { t } = usePreferences();
  const [open, setOpen] = createSignal(false);
  const [editing, setEditing] = createSignal<string>();
  const [name, setName] = createSignal('');
  const [confirm, setConfirm] = createSignal('');
  let button: HTMLButtonElement | undefined;
  const close = () => {
    setOpen(false);
    setEditing(undefined);
    setConfirm('');
  };
  const done = () => {
    close();
    props.onSelect?.();
  };
  const edit = (previous: string) => {
    setEditing(previous);
    setName(previous);
    setConfirm('');
  };
  const members = () => (props.selected?.length ? props.selected : dirs.scopes());
  const status = () =>
    dirs.scoped() && dirs.checking()
      ? t('desktop.projects.searching')
      : (dirs.active() ??
        (dirs.scoped()
          ? t('desktop.projects.navScopeCount', { count: dirs.scopes().length })
          : t('desktop.projects.worksets')));
  props.register?.(() => setOpen(true));
  return (
    <>
      <button
        hidden={!open() && !dirs.scoped() && !dirs.sets().length && !props.selected?.length}
        type="button"
        class="project-workset-trigger project-search-scope"
        ref={button}
        title={[t('desktop.projects.worksets'), status(), ...dirs.scopes()]
          .filter((s, i, all) => all.indexOf(s) === i)
          .join(' · ')}
        aria-label={t('desktop.projects.worksets')}
        aria-expanded={open() ? 'true' : 'false'}
        onClick={() => (open() ? close() : setOpen(true))}
      >
        <Icon name="folder" size="xs" />
        <Show when={dirs.scoped()}>
          <span>{status()}</span>
        </Show>
      </button>
      <Show when={dirs.scoped()}>
        <button
          type="button"
          class="project-scope-clear"
          title={t('desktop.projects.worksetExit')}
          aria-label={t('desktop.projects.worksetExit')}
          onClick={() => {
            dirs.clear();
            done();
          }}
        >
          <Icon name="close" size="xs" />
        </button>
      </Show>
      <AnchoredMenuPortal
        open={open()}
        anchorEl={button}
        align="start"
        minWidth={228}
        class="project-portal-menu project-worksets"
        onClose={close}
      >
        <button
          class="project-popover-item"
          type="button"
          onClick={() => {
            dirs.clear();
            done();
          }}
        >
          {t('desktop.projects.worksetExit')}
        </button>
        <Show when={props.selected?.length}>
          <button
            class="project-popover-item"
            type="button"
            onClick={() => {
              dirs.select(props.selected!);
              done();
            }}
          >
            <Icon name="search" size="xs" />
            {t('desktop.projects.navScope')}
          </button>
        </Show>
        <Show when={members().length && props.selected}>
          <button class="project-popover-item" type="button" onClick={() => edit('')}>
            <Icon name="plus" size="xs" />
            {t('desktop.projects.worksetSave')}
          </button>
        </Show>
        <For each={dirs.sets()}>
          {(item) => (
            <div class="project-workset-row">
              <button
                type="button"
                class="project-popover-item"
                onClick={() => {
                  dirs.activate(item);
                  done();
                }}
              >
                <Icon name={item === dirs.active() ? 'check' : 'folder'} size="xs" />
                {item}
              </button>
              <button
                type="button"
                class="icon-button"
                title={t('desktop.projects.worksetEdit')}
                onClick={() => edit(item)}
              >
                <Icon name="edit" size="xs" />
              </button>
              <button
                type="button"
                class="icon-button"
                title={t('desktop.projects.worksetDelete')}
                onClick={() => {
                  setEditing(undefined);
                  setConfirm(item);
                }}
              >
                <Icon name="trash" size="xs" />
              </button>
            </div>
          )}
        </For>
        <Show when={confirm()}>
          <button
            type="button"
            class="project-popover-item"
            onClick={() => {
              dirs.remove(confirm());
              close();
            }}
          >
            {t('desktop.projects.worksetDelete')} · {confirm()}
          </button>
        </Show>
        <Show when={editing() !== undefined}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (dirs.update(name(), editing() ? [] : members(), editing() || undefined)) done();
            }}
          >
            <input
              type="text"
              autofocus
              maxlength={64}
              required
              value={name()}
              placeholder={t('desktop.projects.worksetName')}
              onInput={(e) => setName(e.currentTarget.value)}
            />
            <button class="project-popover-item" type="submit">
              {t('common.action.save')}
            </button>
            <Show when={editing() && props.selected?.length}>
              <button
                type="button"
                class="project-popover-item"
                onClick={() => {
                  if (dirs.update(name(), props.selected!, editing())) done();
                }}
              >
                {t('desktop.projects.worksetReplace', { count: props.selected!.length })}
              </button>
            </Show>
          </form>
        </Show>
      </AnchoredMenuPortal>
    </>
  );
}
