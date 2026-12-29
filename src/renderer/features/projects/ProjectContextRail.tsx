import { createSignal, For, Show } from 'solid-js';
import type { ProjectFileContextResult } from '../../../shared/projects';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import type { OutlineHeading } from './project-file-utils';

export function ProjectContextRail(props: {
  projectId: string;
  relPath: string;
  headings: readonly OutlineHeading[];
  canWrite: boolean;
  onJumpHeading: (heading: OutlineHeading) => void;
  onOpenFile: (relPath: string, lineNumber?: number) => void;
  onCreateOrOpenLink: (rawTarget: string) => void;
  onInsertWikiLink?: (targetTitle: string) => void;
  onMutated: () => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [linkingKey, setLinkingKey] = createSignal<string>();

  const supportsV10 = () => !remote.isRemote() || Boolean(remote.activeHost()?.capabilities?.includes('projects-v10'));

  const ctxQuery = createHostQuery<ProjectFileContextResult>(
    'projects.files.context',
    () => (supportsV10() ? { projectId: props.projectId, relPath: props.relPath } : undefined),
    true,
  );

  const ctx = () => ctxQuery.data();
  const targetStem = () => {
    const base = props.relPath.split('/').pop() ?? props.relPath;
    return base.replace(/\.(md|markdown)$/i, '');
  };

  async function handleLinkMention(item: { relPath: string; lineNumber: number; matchedTerm: string }) {
    const key = `${item.relPath}:${item.lineNumber}`;
    if (!props.canWrite || linkingKey()) return;
    setLinkingKey(key);
    try {
      await invoke('projects.files.linkMention', {
        projectId: props.projectId,
        sourceRelPath: item.relPath,
        lineNumber: item.lineNumber,
        matchedTerm: item.matchedTerm,
        targetLink: targetStem(),
      });
      ctxQuery.refresh();
      props.onMutated();
      toast.success(t('desktop.projects.contextMentionLinked'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLinkingKey(undefined);
    }
  }

  return (
    <aside class="project-context-rail" aria-label={t('desktop.projects.contextRailTitle')}>
      <Show when={props.headings.length > 0}>
        <section class="project-ctx-section">
          <div class="project-rail-section-label">{t('desktop.projects.outlineToc')}</div>
          <For each={props.headings}>
            {(h) => (
              <button
                type="button"
                class="project-outline-item"
                style={{ 'padding-left': `${Math.min(h.level - 1, 5) * 10 + 8}px` }}
                onClick={() => props.onJumpHeading(h)}
              >
                {h.text}
              </button>
            )}
          </For>
        </section>
      </Show>

      <Show when={supportsV10()}>
        <section class="project-ctx-section">
          <div class="project-rail-section-label">
            {t('desktop.projects.backlinksTitle', { count: ctx()?.backlinks.length ?? 0 })}
          </div>
          <Show
            when={(ctx()?.backlinks.length ?? 0) > 0}
            fallback={<p class="project-ctx-empty">{t('desktop.projects.noBacklinks')}</p>}
          >
            <For each={ctx()?.backlinks ?? []}>
              {(bl) => (
                <button type="button" class="project-ctx-row" onClick={() => props.onOpenFile(bl.relPath)}>
                  <span class="project-ctx-row-title">{bl.title}</span>
                  <Show when={bl.snippet}>
                    <span class="project-ctx-row-sub">{bl.snippet}</span>
                  </Show>
                </button>
              )}
            </For>
          </Show>
        </section>

        <Show when={(ctx()?.outgoingLinks.length ?? 0) > 0}>
          <section class="project-ctx-section">
            <div class="project-rail-section-label">
              {t('desktop.projects.contextOutgoing', { count: ctx()?.outgoingLinks.length ?? 0 })}
            </div>
            <For each={ctx()?.outgoingLinks ?? []}>
              {(lnk) => (
                <button
                  type="button"
                  class={['project-ctx-row', { 'is-unresolved': !lnk.exists }]}
                  onClick={() => {
                    if (lnk.resolvedRelPath) props.onOpenFile(lnk.resolvedRelPath);
                    else props.onCreateOrOpenLink(lnk.rawTarget);
                  }}
                >
                  <span class="project-ctx-row-title">
                    {lnk.title ?? lnk.rawTarget}
                    <Show when={!lnk.exists}>
                      <span class="project-ctx-badge">{t('desktop.projects.contextCreateTag')}</span>
                    </Show>
                  </span>
                </button>
              )}
            </For>
          </section>
        </Show>

        <Show when={(ctx()?.unlinkedMentions.length ?? 0) > 0}>
          <section class="project-ctx-section">
            <div class="project-rail-section-label">
              {t('desktop.projects.contextUnlinked', { count: ctx()?.unlinkedMentions.length ?? 0 })}
            </div>
            <For each={ctx()?.unlinkedMentions ?? []}>
              {(m) => {
                const key = `${m.relPath}:${m.lineNumber}`;
                return (
                  <div class="project-ctx-mention-row">
                    <button
                      type="button"
                      class="project-ctx-row"
                      onClick={() => props.onOpenFile(m.relPath, m.lineNumber)}
                    >
                      <span class="project-ctx-row-title">{m.title}</span>
                      <span class="project-ctx-row-sub">{m.snippet}</span>
                    </button>
                    <Show when={props.canWrite}>
                      <button
                        type="button"
                        class="project-ctx-link-btn"
                        disabled={linkingKey() === key}
                        onClick={() => void handleLinkMention(m)}
                      >
                        {t('desktop.projects.contextLinkBtn')}
                      </button>
                    </Show>
                  </div>
                );
              }}
            </For>
          </section>
        </Show>

        <Show when={(ctx()?.relatedNotes.length ?? 0) > 0}>
          <section class="project-ctx-section">
            <div class="project-rail-section-label">
              <span class="project-ctx-label-inline">
                <Icon name="sparkles" size="xs" />
                <span>{t('desktop.projects.contextRelated')}</span>
              </span>
            </div>
            <For each={ctx()?.relatedNotes ?? []}>
              {(rel) => (
                <div class="project-ctx-mention-row">
                  <button type="button" class="project-ctx-row" onClick={() => props.onOpenFile(rel.relPath)}>
                    <span class="project-ctx-row-title">{rel.title}</span>
                    <Show when={rel.sharedTags?.length}>
                      <span class="project-ctx-row-sub">{rel.sharedTags!.map((tag) => `#${tag}`).join(' ')}</span>
                    </Show>
                  </button>
                  <Show when={props.canWrite && props.onInsertWikiLink}>
                    <button
                      type="button"
                      class="project-ctx-link-btn"
                      title={t('desktop.projects.contextInsertLink')}
                      onClick={() => props.onInsertWikiLink?.(rel.relPath.replace(/\.(md|markdown)$/i, ''))}
                    >
                      +[[ ]]
                    </button>
                  </Show>
                </div>
              )}
            </For>
          </section>
        </Show>
      </Show>
    </aside>
  );
}
