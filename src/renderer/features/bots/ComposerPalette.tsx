import { For, Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Icon, type IconName } from '../../ui/icons';
import { formatBytes } from '../../shared/execution/AttachmentPreviewModal';

export type PaletteItem = {
  id: string;
  kind: 'command' | 'skill' | 'file';
  title: string;
  subtitle?: string;
  meta?: string;
  icon: IconName;
  payload: string;
};

/**
 * Anchored calm completion palette rendered directly above the floating pill composer
 * for `/` slash commands (built-in + bound Skills) and `@` workspace file references.
 */
export function ComposerPalette(props: {
  mode: 'slash' | 'mention';
  items: PaletteItem[];
  activeIndex: number;
  loading?: boolean;
  emptyText?: string;
  onHover: (index: number) => void;
  onSelect: (item: PaletteItem) => void;
}) {
  const { tr } = usePreferences();

  return (
    <div
      class="action-popover composer-palette"
      role="listbox"
      aria-label={props.mode === 'slash' ? tr('Slash commands', '斜杠命令') : tr('Workspace files', '工作区文件')}
    >
      <div class="composer-palette-head">
        <span>
          {props.mode === 'slash' ? tr('Commands & skills', '命令与技能') : tr('Workspace files', '引用工作区文件')}
        </span>
        <kbd>↑↓ · ↵</kbd>
      </div>
      <Show when={!props.loading} fallback={<p class="composer-palette-empty muted">{tr('Searching…', '搜索中…')}</p>}>
        <Show
          when={props.items.length > 0}
          fallback={<p class="composer-palette-empty muted">{props.emptyText ?? tr('No matches', '无匹配项')}</p>}
        >
          <div class="composer-palette-list">
            <For each={props.items}>
              {(item, idx) => (
                <button
                  type="button"
                  role="option"
                  class={['composer-palette-row', { 'is-active': idx() === props.activeIndex }]}
                  aria-selected={idx() === props.activeIndex ? 'true' : 'false'}
                  onMouseEnter={() => props.onHover(idx())}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    props.onSelect(item);
                  }}
                >
                  <Icon name={item.icon} />
                  <span class="composer-palette-copy">
                    <strong>{item.title}</strong>
                    <Show when={item.subtitle}>{(sub) => <small class="muted">{sub()}</small>}</Show>
                  </span>
                  <Show when={item.meta}>
                    {(meta) => (
                      <small class="composer-palette-meta muted">
                        {item.kind === 'file' ? formatBytes(Number(meta())) : meta()}
                      </small>
                    )}
                  </Show>
                </button>
              )}
            </For>
          </div>
        </Show>
      </Show>
    </div>
  );
}
