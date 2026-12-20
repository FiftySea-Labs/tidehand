import { For, Show } from 'solid-js';
import type { ProjectBacklinkEntry } from '../../../shared/projects';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import type { OutlineHeading } from './project-file-utils';

export function ProjectExternalConflictBanner(props: {
  showDiff: boolean;
  diffText: string;
  onToggleDiff: () => void;
  onReload: () => void;
  onKeepDraft: () => void;
}) {
  const { t } = usePreferences();

  return (
    <div class="project-external-conflict-banner" role="status">
      <div class="project-external-conflict-row">
        <div class="project-external-conflict-copy">
          <Icon name="alertCircle" size="sm" />
          <span>{t('desktop.projects.externalConflictNotice')}</span>
        </div>
        <div class="project-external-conflict-actions">
          <button type="button" class="project-ghost-btn" onClick={props.onToggleDiff}>
            {t(
              props.showDiff
                ? 'desktop.projects.externalConflictHideDiff'
                : 'desktop.projects.externalConflictViewDiff',
            )}
          </button>
          <button type="button" class="project-ghost-btn" onClick={props.onReload}>
            {t('desktop.projects.externalConflictReload')}
          </button>
          <button type="button" class="project-neutral-cta" onClick={props.onKeepDraft}>
            {t('desktop.projects.externalConflictKeepDraft')}
          </button>
        </div>
      </div>
      <Show when={props.showDiff}>
        <pre class="project-external-conflict-diff">
          <code>{props.diffText}</code>
        </pre>
      </Show>
    </div>
  );
}

export function ProjectBacklinksSection(props: {
  open: boolean;
  onToggle: () => void;
  backlinks: readonly ProjectBacklinkEntry[];
  onSelectFile: (relPath: string) => void;
}) {
  const { t } = usePreferences();

  return (
    <div class="project-backlinks-section">
      <button type="button" class="project-properties-toggle" onClick={props.onToggle}>
        <Icon name={props.open ? 'down' : 'next'} size="xs" />
        <span>{t('desktop.projects.backlinksTitle', { count: props.backlinks.length })}</span>
      </button>
      <Show when={props.open}>
        <Show
          when={props.backlinks.length > 0}
          fallback={<p class="project-conv-meta">{t('desktop.projects.noBacklinks')}</p>}
        >
          <div class="project-backlinks-list">
            <For each={props.backlinks}>
              {(bl) => (
                <button type="button" class="project-backlink-row" onClick={() => props.onSelectFile(bl.relPath)}>
                  <strong>{bl.title}</strong>
                  <span class="project-conv-meta">{bl.relPath}</span>
                  <Show when={bl.snippet}>
                    <span class="project-conv-meta">{bl.snippet}</span>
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

export function ProjectOutlineRail(props: {
  headings: readonly OutlineHeading[];
  onJumpHeading: (heading: OutlineHeading) => void;
}) {
  const { t } = usePreferences();

  return (
    <aside class="project-outline-rail" aria-label={t('desktop.projects.outlineToc')}>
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
    </aside>
  );
}
