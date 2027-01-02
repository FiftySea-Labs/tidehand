import { computeMarkdownDocumentStats } from '@tidehand/composer-kit';
import type { SkippedHtmlAssetInfo } from '@tidehand/remote-protocol';
import { createMemo, createSignal, Match, onCleanup, Show, Switch } from 'solid-js';
import type { PluginCatalogItem } from '../../../shared/plugins';
import type {
  ProjectBacklinkEntry,
  ProjectDirectoryPropertySchema,
  ProjectDocumentTemplate,
  ProjectFrontmatterValue,
  ProjectPropertiesSummary,
} from '../../../shared/projects';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { HtmlArtifactFrame } from '../../shared/execution/HtmlArtifactFrame';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import type { AnchorPoint } from '../../ui/AnchoredMenuPortal';
import { toast } from '../../ui/toast';
import { ProjectDocContextMenu } from './editor/ProjectDocContextMenu';
import { ProjectMarkdownEditor, type ProjectEditorSelectionAction } from './editor/ProjectMarkdownEditor';
import type { ProjectFileReadResult } from './live-types';
import { preprocessProjectReadingMarkdown, type DocStageMode } from './project-file-utils';
import { ProjectDailyNavBar } from './ProjectDailyNavBar';
import { ProjectHtmlStageView } from './ProjectFileStagePanels';
import { ProjectFrontmatterPanel } from './ProjectFrontmatterPanel';

function formatBytesCompact(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function ProjectEditableDocView(props: {
  memory?: import('./projectDocumentState').DocumentMemory;
  projectId: string;
  file: ProjectFileReadResult;
  isMarkdownFile: boolean;
  isHtmlFile?: boolean;
  htmlState?: {
    oversized: boolean;
    sandboxUrl?: string;
    registerError?: string;
    preRegisteredManaged?: boolean;
    skippedAssets: readonly SkippedHtmlAssetInfo[];
    renderedHtml?: string;
    blockedExternalCount: number;
    blockedExternalOrigins: readonly string[];
    allowExternalAssets: boolean;
    reloadSeq: number;
    expandSeq: number;
    onToggleAllowExternalAssets: (next: boolean) => void;
    onOpenExternal?: () => void;
    onSwitchToSource: () => void;
    onRetry: () => void;
  };
  canEditCurrentFile: boolean;
  dailyJournalEnabled?: boolean;
  documentTemplates?: readonly ProjectDocumentTemplate[];
  docMode: DocStageMode;
  editDraft: string;
  splitPreviewText: string;
  effectiveFrontmatter?: Record<string, ProjectFrontmatterValue>;
  schema?: ProjectDirectoryPropertySchema;
  summary?: ProjectPropertiesSummary;
  forceAddPropertySeq?: number;
  scrollLine?: number;
  scrollLineSeq: number;
  autoSaveEnabled: boolean;
  autoSaveStatus: 'idle' | 'saving' | 'saved' | 'paused';
  outlineOpen: boolean;
  backlinksOpen: boolean;
  backlinks: readonly ProjectBacklinkEntry[];
  editorScrollSyncRatio?: number;
  setReadingContainerRef: (el: HTMLDivElement | undefined) => void;
  setSplitPreviewScrollRef: (el: HTMLDivElement | undefined) => void;
  onSplitPreviewScroll: (el: HTMLDivElement) => void;
  onEditorScrollRatio: (ratio: number) => void;
  onToggleAutoSave: (enabled: boolean) => void;
  onDraftChange: (next: string) => void;
  onSave: () => void;
  onOpenLink: (target: string) => void;
  onToggleOutline: () => void;
  onToggleBacklinks: () => void;
  onSelectBacklink: (relPath: string) => void;
  onPatchFrontmatter: (patch: Record<string, ProjectFrontmatterValue | null>) => Promise<void>;
  onFilterByTag: (tag: string) => void;
  onReadingInteraction: (e: MouseEvent) => void;
  resolveLocalImageUrl: (rawHref: string) => Promise<{ url: string; name: string } | null>;
  onOpenImageLightbox: (url: string, alt: string) => void;
  onComposingChange: (composing: boolean) => void;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onAskAiSelection?: (action: ProjectEditorSelectionAction) => void;
  onQuoteWholeFile?: () => void;
  onSwitchToEdit?: () => void;
  onSwitchToSource?: () => void;
  onSwitchToRead?: () => void;
  onAssetSaved: () => void;
  onPluginChanged?: () => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [installingViewer, setInstallingViewer] = createSignal(false);
  const [readMenuState, setReadMenuState] = createSignal<{ point: AnchorPoint; selectedText: string }>();

  const onReadShortcutKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing) return;
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
    const activeTag = (document.activeElement as HTMLElement | null)?.tagName;
    const inField =
      activeTag === 'INPUT' ||
      activeTag === 'TEXTAREA' ||
      Boolean((document.activeElement as HTMLElement | null)?.closest('.cm-editor, [contenteditable="true"], dialog'));

    if (
      event.shiftKey &&
      event.key.toLowerCase() === 'l' &&
      !inField &&
      (props.docMode === 'read' || props.docMode === 'split') &&
      props.onAskAiSelection
    ) {
      const selected = window.getSelection()?.toString()?.trim() ?? '';
      if (selected) {
        event.preventDefault();
        props.onAskAiSelection({
          selectedText: selected,
          promptPrefix: t('desktop.projects.aiAskSelectionPrompt'),
        });
      }
      return;
    }

    if (
      !event.shiftKey &&
      event.key.toLowerCase() === 'e' &&
      !inField &&
      props.isMarkdownFile &&
      props.canEditCurrentFile
    ) {
      if (props.docMode === 'read' && props.onSwitchToEdit) {
        event.preventDefault();
        props.onSwitchToEdit();
      } else if (props.docMode !== 'read' && props.onSwitchToRead) {
        event.preventDefault();
        props.onSwitchToRead();
      }
    }
  };
  window.addEventListener('keydown', onReadShortcutKeyDown);
  onCleanup(() => window.removeEventListener('keydown', onReadShortcutKeyDown));

  function handleReadingContextMenu(event: MouseEvent) {
    if (props.isHtmlFile && props.docMode === 'read') return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('a[href^="http"], input, button, textarea')) return;
    event.preventDefault();
    const selectedText = window.getSelection()?.toString()?.trim() ?? '';
    setReadMenuState({
      point: { x: event.clientX, y: event.clientY },
      selectedText,
    });
  }

  const shouldProbeViewerCatalog = () =>
    props.docMode === 'read' &&
    !props.isMarkdownFile &&
    !props.isHtmlFile &&
    !props.file.capability.viewerPluginId &&
    !remote.isRemote();

  const viewerCatalogQuery = createHostQuery<{ plugins: PluginCatalogItem[] }>(
    'plugins.catalog.list',
    () => (shouldProbeViewerCatalog() ? {} : undefined),
    false,
  );

  const readDocStats = createMemo(() => {
    if (!props.isMarkdownFile || props.docMode !== 'read') return undefined;
    return computeMarkdownDocumentStats(props.file.content ?? '');
  });

  const matchingInstallableViewer = createMemo(() => {
    if (!shouldProbeViewerCatalog()) return undefined;
    const ext = props.file.ext.toLowerCase();
    return (viewerCatalogQuery.data()?.plugins ?? []).find(
      (item) => item.kind === 'viewer' && item.extensions.includes(ext) && (!item.installed || !item.enabled),
    );
  });

  async function installOrEnableViewer(item: PluginCatalogItem) {
    if (installingViewer()) return;
    setInstallingViewer(true);
    try {
      if (item.installed && !item.enabled) {
        await invoke('plugins.toggle', { pluginId: item.id, enabled: true });
      } else {
        await invoke('plugins.install', { pluginId: item.id });
      }
      viewerCatalogQuery.refresh();
      refreshHostViews();
      props.onPluginChanged?.();
      toast.success(t('desktop.projects.pluginInstalledToast', { name: item.name }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setInstallingViewer(false);
    }
  }

  return (
    <>
      <Show when={props.isMarkdownFile && props.dailyJournalEnabled}>
        <ProjectDailyNavBar
          projectId={props.projectId}
          relPath={props.file.relPath}
          canWrite={props.canEditCurrentFile}
          dailyEnabled={Boolean(props.dailyJournalEnabled)}
          onOpenRelPath={(relPath) => props.onSelectBacklink(relPath)}
          onMutated={props.onAssetSaved}
        />
      </Show>
      <Show when={props.isMarkdownFile && props.docMode !== 'source'}>
        <ProjectFrontmatterPanel
          docKey={`${props.projectId}:${props.file.relPath}`}
          frontmatter={props.effectiveFrontmatter}
          schema={props.schema}
          summary={props.summary}
          canWrite={props.canEditCurrentFile}
          forceAddSeq={props.forceAddPropertySeq}
          onPatchFrontmatter={props.onPatchFrontmatter}
          onFilterByTag={props.onFilterByTag}
          onEditRawYaml={props.canEditCurrentFile ? props.onSwitchToSource : undefined}
        />
      </Show>

      <Switch>
        <Match when={props.docMode === 'read' && props.isHtmlFile}>
          <ProjectHtmlStageView
            title={props.file.name}
            html={props.htmlState?.renderedHtml ?? props.file.content ?? ''}
            sandboxUrl={props.htmlState?.sandboxUrl}
            registerError={props.htmlState?.registerError}
            preRegisteredManaged={props.htmlState?.preRegisteredManaged}
            skippedAssets={props.htmlState?.skippedAssets}
            oversized={props.htmlState?.oversized}
            allowExternalAssets={props.htmlState?.allowExternalAssets}
            blockedExternalCount={props.htmlState?.blockedExternalCount}
            blockedExternalOrigins={props.htmlState?.blockedExternalOrigins}
            reloadSeq={props.htmlState?.reloadSeq}
            expandSeq={props.htmlState?.expandSeq}
            onToggleAllowExternalAssets={props.htmlState?.onToggleAllowExternalAssets}
            onOpenExternal={props.htmlState?.onOpenExternal}
            onSwitchToSource={props.htmlState?.onSwitchToSource}
            onRetry={props.htmlState?.onRetry}
          />
        </Match>

        <Match when={props.docMode === 'split' && props.isHtmlFile}>
          <div class="project-split-view">
            <div class="project-split-pane is-editor">
              <ProjectMarkdownEditor
                memory={props.memory}
                projectId={props.projectId}
                relPath={props.file.relPath}
                value={props.editDraft}
                mode="source"
                isMarkdown={false}
                readOnly={!props.canEditCurrentFile}
                scrollToLine={props.scrollLine}
                scrollToLineSeq={props.scrollLineSeq}
                autoSaveEnabled={props.autoSaveEnabled}
                autoSaveStatus={props.autoSaveStatus}
                onToggleAutoSave={props.onToggleAutoSave}
                onChange={props.onDraftChange}
                onSave={props.onSave}
                onOpenLink={props.onOpenLink}
                onAskAiSelection={props.onAskAiSelection}
                onSwitchToRead={props.onSwitchToRead}
                onOpenExtractedFile={props.onSelectBacklink}
                onAssetSaved={props.onAssetSaved}
                onComposingChange={props.onComposingChange}
              />
            </div>
            <div class="project-split-pane is-preview is-html-preview">
              <HtmlArtifactFrame
                variant="stage"
                title={props.file.name}
                html={props.htmlState?.renderedHtml ?? props.editDraft}
                preRegisteredUrl={props.htmlState?.sandboxUrl}
                preRegisteredError={props.htmlState?.registerError}
                preRegisteredManaged={props.htmlState?.preRegisteredManaged}
                skippedAssets={props.htmlState?.skippedAssets}
                allowExternalAssets={props.htmlState?.allowExternalAssets}
                blockedExternalCount={props.htmlState?.blockedExternalCount}
                blockedExternalOrigins={props.htmlState?.blockedExternalOrigins}
                reloadSeq={props.htmlState?.reloadSeq}
                expandSeq={props.htmlState?.expandSeq}
                onToggleAllowExternalAssets={props.htmlState?.onToggleAllowExternalAssets}
                onOpenExternal={props.htmlState?.onOpenExternal}
                onSwitchToSource={props.htmlState?.onSwitchToSource}
                onRetry={props.htmlState?.onRetry}
                onNotice={(msg) => toast.info(msg)}
              />
            </div>
          </div>
        </Match>

        <Match when={props.docMode === 'read'}>
          <div
            ref={props.setReadingContainerRef}
            class="project-read-prose-stage"
            onClick={(e) => props.onReadingInteraction(e)}
            onContextMenu={handleReadingContextMenu}
          >
            <Show
              when={props.isMarkdownFile}
              fallback={
                <>
                  <Show when={matchingInstallableViewer()}>
                    {(item) => (
                      <div class="project-l2-card project-editable-plugin-banner">
                        <div class="project-editable-plugin-banner-copy">
                          <strong>{item().name}</strong>
                          <span class="project-conv-meta" style={{ 'white-space': 'normal' }}>
                            {item().description}
                          </span>
                        </div>
                        <button
                          type="button"
                          class="project-neutral-cta"
                          disabled={installingViewer()}
                          onClick={() => void installOrEnableViewer(item())}
                        >
                          {item().installed && !item().enabled
                            ? t('desktop.projects.pluginEnableBtn')
                            : t('desktop.projects.pluginInstallViewerCta', {
                                name: item().name,
                                size: formatBytesCompact(item().estimatedBytes),
                              })}
                        </button>
                      </div>
                    )}
                  </Show>
                  <Show when={props.file.sidecarSummary}>
                    {(summary) => (
                      <pre
                        class="project-pack-preview-rail"
                        style={{ 'white-space': 'pre-wrap', 'margin-bottom': '12px', 'font-family': 'inherit' }}
                      >
                        {summary()}
                      </pre>
                    )}
                  </Show>
                  <pre class="project-l2-card">{props.file.content ?? ''}</pre>
                </>
              }
            >
              <MarkdownContent
                text={preprocessProjectReadingMarkdown(props.file.content ?? '', props.file.relPath)}
                scopeKey={`${props.projectId}:${props.file.relPath}`}
                onNotice={(msg) => toast.info(msg)}
                onOpenPdfCitation={props.onOpenPdfCitation}
                interactiveTaskCheckboxes={props.canEditCurrentFile}
                resolveLocalImageUrl={props.resolveLocalImageUrl}
                onOpenImageLightbox={props.onOpenImageLightbox}
              />
              <Show when={readDocStats()?.words ? readDocStats() : undefined}>
                {(stats) => (
                  <div class="project-read-word-footer">
                    <span class="project-word-num">
                      {t('desktop.projects.wordCountDocFooter', {
                        words: stats().words.toLocaleString(),
                        minutes: stats().readingMinutes,
                      })}
                    </span>
                  </div>
                )}
              </Show>
            </Show>
          </div>
        </Match>

        <Match when={props.docMode === 'split' && props.isMarkdownFile}>
          <div class="project-split-view">
            <div class="project-split-pane is-editor">
              <ProjectMarkdownEditor
                memory={props.memory}
                projectId={props.projectId}
                relPath={props.file.relPath}
                value={props.editDraft}
                mode="source"
                isMarkdown={true}
                foldFrontmatter={true}
                readOnly={!props.canEditCurrentFile}
                scrollToLine={props.scrollLine}
                scrollToLineSeq={props.scrollLineSeq}
                autoSaveEnabled={props.autoSaveEnabled}
                autoSaveStatus={props.autoSaveStatus}
                onToggleAutoSave={props.onToggleAutoSave}
                onChange={props.onDraftChange}
                onSave={props.onSave}
                onOpenLink={props.onOpenLink}
                onFilterByTag={props.onFilterByTag}
                documentTemplates={props.documentTemplates}
                onToggleOutline={props.onToggleOutline}
                outlineOpen={props.outlineOpen}
                onSwitchToRead={props.onSwitchToRead}
                onOpenExtractedFile={props.onSelectBacklink}
                onAskAiSelection={props.onAskAiSelection}
                onAssetSaved={props.onAssetSaved}
                onOpenImageLightbox={props.onOpenImageLightbox}
                onComposingChange={props.onComposingChange}
                onScrollRatio={props.onEditorScrollRatio}
                syncScrollRatio={props.editorScrollSyncRatio}
              />
            </div>
            <div
              ref={props.setSplitPreviewScrollRef}
              class="project-split-pane is-preview"
              onScroll={(e) => props.onSplitPreviewScroll(e.currentTarget)}
              onClick={(e) => props.onReadingInteraction(e)}
              onContextMenu={handleReadingContextMenu}
            >
              <MarkdownContent
                text={props.splitPreviewText || preprocessProjectReadingMarkdown(props.editDraft, props.file.relPath)}
                scopeKey={`${props.projectId}:${props.file.relPath}:split`}
                onNotice={(msg) => toast.info(msg)}
                onOpenPdfCitation={props.onOpenPdfCitation}
                interactiveTaskCheckboxes={props.canEditCurrentFile}
                resolveLocalImageUrl={props.resolveLocalImageUrl}
                onOpenImageLightbox={props.onOpenImageLightbox}
              />
            </div>
          </div>
        </Match>

        <Match when={true}>
          <ProjectMarkdownEditor
            memory={props.memory}
            projectId={props.projectId}
            relPath={props.file.relPath}
            value={props.editDraft}
            mode={props.docMode === 'live_preview' ? 'live_preview' : 'source'}
            isMarkdown={props.isMarkdownFile}
            readOnly={!props.canEditCurrentFile}
            scrollToLine={props.scrollLine}
            scrollToLineSeq={props.scrollLineSeq}
            autoSaveEnabled={props.autoSaveEnabled}
            autoSaveStatus={props.autoSaveStatus}
            onToggleAutoSave={props.onToggleAutoSave}
            onChange={props.onDraftChange}
            onSave={props.onSave}
            onOpenLink={props.onOpenLink}
            onFilterByTag={props.onFilterByTag}
            documentTemplates={props.documentTemplates}
            onToggleOutline={props.isMarkdownFile ? props.onToggleOutline : undefined}
            outlineOpen={props.outlineOpen}
            onSwitchToRead={props.onSwitchToRead}
            onOpenExtractedFile={props.onSelectBacklink}
            onAskAiSelection={props.onAskAiSelection}
            onAssetSaved={props.onAssetSaved}
            onOpenImageLightbox={props.onOpenImageLightbox}
            onComposingChange={props.onComposingChange}
          />
        </Match>
      </Switch>

      <ProjectDocContextMenu
        open={Boolean(readMenuState())}
        anchorPoint={readMenuState()?.point}
        projectId={props.projectId}
        relPath={props.file.relPath}
        selectedText={readMenuState()?.selectedText ?? ''}
        fullMarkdownText={props.docMode === 'read' ? (props.file.content ?? '') : props.editDraft}
        isEditableStage={false}
        isMarkdown={props.isMarkdownFile}
        canWrite={props.canEditCurrentFile}
        onClose={() => setReadMenuState(undefined)}
        onAskAiSelection={props.onAskAiSelection}
        onQuoteWholeFile={props.onQuoteWholeFile}
        onSwitchToEdit={
          props.docMode === 'read' && props.canEditCurrentFile && props.isMarkdownFile
            ? props.onSwitchToEdit
            : undefined
        }
        onFileMutated={props.onAssetSaved}
        onOpenExtractedFile={props.onSelectBacklink}
      />
    </>
  );
}
