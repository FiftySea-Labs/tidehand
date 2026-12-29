import type { JSX } from '@solidjs/web';
import { createMemo, For, Show } from 'solid-js';
import type { ProjectListItem } from '../features/projects/live-types';
import { SidebarProjectList } from '../features/projects/SidebarProjectList';
import { usePreferences } from '../i18n/preferences';
import { Icon } from '../ui/icons';
import { matchesSidebarFilter } from './activity-rail-config';
import type { EntityKind } from './navigation';
import type { SidebarEntityRow, UnifiedRosterItem } from './sidebar-types';

function SidebarFilterEmpty(props: { query: string; onSearchGlobal: (query: string) => void }) {
  const { t } = usePreferences();
  const trimmed = () => props.query.trim();
  return (
    <div class="sidebar-filter-empty" data-testid="sidebar-filter-empty">
      <p>{t('desktop.nav.noFilterMatches', { query: trimmed() })}</p>
      <button type="button" class="sidebar-filter-global-btn" onClick={() => props.onSearchGlobal(trimmed())}>
        <Icon name="search" size="xs" />
        <span>{t('desktop.nav.searchGlobally')}</span>
      </button>
    </div>
  );
}

/**
 * Live-filtered flat list rendered inside the Context List Pane while the user
 * types into `#workspace-search`, with a one-click global search (`⌘K`) handoff when empty.
 */
export function SidebarFilteredList(props: {
  kind: EntityKind;
  query: string;
  allRosterItems: readonly UnifiedRosterItem[];
  sortRoster: (items: readonly UnifiedRosterItem[]) => UnifiedRosterItem[];
  allFlows: readonly SidebarEntityRow[];
  allProjects: readonly ProjectListItem[];
  allBots: readonly SidebarEntityRow[];
  selectedProject?: string;
  pinnedKeys?: ReadonlySet<string>;
  onToggleProjectPin?: (id: string) => void;
  onSearchGlobal: (query: string) => void;
  onNavigate: () => void;
  renderRosterRow: (item: () => UnifiedRosterItem) => JSX.Element;
  renderFlowRow: (flow: () => SidebarEntityRow) => JSX.Element;
}) {
  const rosterItems = createMemo(() => {
    const q = props.query.trim();
    if (!q) return [];
    return props.sortRoster(
      props.allRosterItems.filter((item) =>
        matchesSidebarFilter(q, [item.name, item.title, item.kind === 'bot' ? item.bot.lastMessagePreview : undefined]),
      ),
    );
  });

  const flows = createMemo(() => {
    const q = props.query.trim();
    if (!q) return [];
    return props.allFlows.filter((flow) => matchesSidebarFilter(q, [flow.name, flow.title]));
  });

  const projects = createMemo(() => {
    const q = props.query.trim();
    if (!q) return props.allProjects;
    return props.allProjects.filter((proj) => matchesSidebarFilter(q, [proj.name, proj.folderLabel]));
  });

  return (
    <Show
      when={props.kind !== 'projects'}
      fallback={
        <Show
          when={projects().length > 0}
          fallback={<SidebarFilterEmpty query={props.query} onSearchGlobal={props.onSearchGlobal} />}
        >
          <SidebarProjectList
            projects={projects()}
            bots={props.allBots}
            selectedProject={props.selectedProject}
            pinnedKeys={props.pinnedKeys}
            onTogglePin={props.onToggleProjectPin}
            onNavigate={props.onNavigate}
          />
        </Show>
      }
    >
      <Show
        when={props.kind === 'bots'}
        fallback={
          <Show
            when={flows().length > 0}
            fallback={<SidebarFilterEmpty query={props.query} onSearchGlobal={props.onSearchGlobal} />}
          >
            <For each={flows()} keyed={(flow) => flow.id}>
              {(flow) => props.renderFlowRow(flow)}
            </For>
          </Show>
        }
      >
        <Show
          when={rosterItems().length > 0}
          fallback={<SidebarFilterEmpty query={props.query} onSearchGlobal={props.onSearchGlobal} />}
        >
          <For each={rosterItems()} keyed={(item) => `${item.kind}:${item.id}`}>
            {(item) => props.renderRosterRow(item)}
          </For>
        </Show>
      </Show>
    </Show>
  );
}
