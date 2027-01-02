import type { SkippedHtmlAssetInfo } from '@tidehand/remote-protocol';
import { For, Show } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { HtmlArtifactFrame } from '../../shared/execution/HtmlArtifactFrame';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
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

export function ProjectHtmlStageView(props: {
  title: string;
  html: string;
  sandboxUrl?: string;
  registerError?: string;
  preRegisteredManaged?: boolean;
  skippedAssets?: readonly SkippedHtmlAssetInfo[];
  oversized?: boolean;
  allowExternalAssets?: boolean;
  blockedExternalCount?: number;
  blockedExternalOrigins?: readonly string[];
  reloadSeq?: number;
  expandSeq?: number;
  onToggleAllowExternalAssets?: (next: boolean) => void;
  onOpenExternal?: () => void;
  onSwitchToSource?: () => void;
  onRetry?: () => void;
}) {
  const { t } = usePreferences();

  return (
    <Show
      when={!props.oversized}
      fallback={
        <div class="project-l2-card project-html-fallback-card" role="status">
          <span>
            {t(props.onOpenExternal ? 'desktop.projects.htmlTooLargeHint' : 'desktop.projects.htmlTooLargeRemoteHint')}
          </span>
          <div class="project-html-fallback-actions">
            <Show when={props.onSwitchToSource}>
              <button type="button" class="project-ghost-btn" onClick={() => props.onSwitchToSource?.()}>
                {t('desktop.projects.modeSource')}
              </button>
            </Show>
            <Show when={props.onOpenExternal}>
              <button type="button" class="project-neutral-cta" onClick={() => props.onOpenExternal?.()}>
                <Icon name="arrowUpRight" size="xs" />
                <span>{t('desktop.projects.htmlOpenInBrowser')}</span>
              </button>
            </Show>
          </div>
        </div>
      }
    >
      <div class="project-html-stage">
        <HtmlArtifactFrame
          variant="stage"
          title={props.title}
          html={props.html}
          preRegisteredUrl={props.sandboxUrl}
          preRegisteredError={props.registerError}
          preRegisteredManaged={props.preRegisteredManaged}
          skippedAssets={props.skippedAssets}
          allowExternalAssets={props.allowExternalAssets}
          blockedExternalCount={props.blockedExternalCount}
          blockedExternalOrigins={props.blockedExternalOrigins}
          reloadSeq={props.reloadSeq}
          expandSeq={props.expandSeq}
          onToggleAllowExternalAssets={props.onToggleAllowExternalAssets}
          onOpenExternal={props.onOpenExternal}
          onSwitchToSource={props.onSwitchToSource}
          onRetry={props.onRetry}
          onNotice={(msg) => toast.info(msg)}
        />
      </div>
    </Show>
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
