import type { InlineFormatMarker, LinePrefixKind } from '@tidehand/composer-kit';
import { createSignal, Show } from 'solid-js';
import { formatShortcutDisplay } from '../../../app/shortcuts';
import { usePreferences } from '../../../i18n/preferences';
import { AnchoredMenuPortal } from '../../../ui/AnchoredMenuPortal';
import { Icon } from '../../../ui/icons';
import { ProjectFormattingBar } from './ProjectFormattingBar';

export function ProjectEditorFormattingToolbar(props: {
  compact?: boolean;
  onToggleHeading: (level: 1 | 2 | 3) => void;
  onToggleInline: (marker: InlineFormatMarker, placeholder?: string) => void;
  onToggleList: (kind: LinePrefixKind) => void;
  onInsertLink: () => void;
  onInsertCodeBlock: () => void;
  onInsertMathBlock: () => void;
  onInsertTable: () => void;
  onInsertImage: () => void;
  onInsertWikiLink: () => void;
  onInsertCallout: () => void;
  onInsertHr: () => void;
  onOpenSnippets: (anchorEl: HTMLElement) => void;
  onUndo: () => void;
  onRedo: () => void;
  onFindInDoc: () => void;
}) {
  const { t } = usePreferences();
  const [insertOpen, setInsertOpen] = createSignal(false);
  let insertBtnRef: HTMLButtonElement | undefined;
  const shortcutTitle = (label: string, chord: string) => `${label} (${formatShortcutDisplay(chord, t)})`;

  return (
    <ProjectFormattingBar>
      <button
        type="button"
        class="project-md-tool-btn"
        title={t('desktop.projects.slashH1')}
        onClick={() => props.onToggleHeading(1)}
      >
        H1
      </button>
      <button
        type="button"
        class="project-md-tool-btn"
        title={t('desktop.projects.slashH2')}
        onClick={() => props.onToggleHeading(2)}
      >
        H2
      </button>
      <button
        type="button"
        class="project-md-tool-btn"
        title={t('desktop.projects.slashH3')}
        onClick={() => props.onToggleHeading(3)}
      >
        H3
      </button>
      <span class="project-md-tool-sep" />
      <button
        type="button"
        class="project-md-tool-btn"
        title={shortcutTitle(t('desktop.projects.fmtBold'), 'Mod+B')}
        onClick={() => props.onToggleInline('**')}
      >
        <strong>B</strong>
      </button>
      <button
        type="button"
        class="project-md-tool-btn"
        title={shortcutTitle(t('desktop.projects.fmtItalic'), 'Mod+I')}
        onClick={() => props.onToggleInline('*')}
      >
        <em>I</em>
      </button>
      <button
        type="button"
        class="project-md-tool-btn"
        title={shortcutTitle(t('desktop.projects.fmtStrike'), 'Mod+Shift+X')}
        onClick={() => props.onToggleInline('~~')}
      >
        <s>S</s>
      </button>
      <button
        type="button"
        class="project-md-tool-btn is-mono"
        title={shortcutTitle(t('desktop.projects.fmtInlineCode'), 'Mod+Shift+E')}
        onClick={() => props.onToggleInline('`', 'code')}
      >
        {'</>'}
      </button>
      <button
        type="button"
        class="project-md-tool-btn"
        title={shortcutTitle(t('desktop.projects.fmtLink'), 'Mod+K')}
        onClick={props.onInsertLink}
      >
        <Icon name="link" size="xs" />
      </button>
      <span class="project-md-tool-sep" />
      <button
        type="button"
        class="project-md-tool-btn"
        title={t('desktop.projects.slashList')}
        onClick={() => props.onToggleList('bullet')}
      >
        <Icon name="list" size="xs" />
      </button>
      <button
        type="button"
        class="project-md-tool-btn is-mono"
        title={t('desktop.projects.slashNum')}
        onClick={() => props.onToggleList('ordered')}
      >
        1.
      </button>
      <button
        type="button"
        class="project-md-tool-btn"
        title={t('desktop.projects.slashTodo')}
        onClick={() => props.onToggleList('task')}
      >
        <Icon name="checklist" size="xs" />
      </button>

      <Show when={!props.compact}>
        <button
          ref={insertBtnRef}
          type="button"
          class={['project-md-tool-btn is-insert-trigger', { 'is-active': insertOpen() }]}
          aria-haspopup="menu"
          aria-expanded={insertOpen() ? 'true' : 'false'}
          onClick={() => setInsertOpen((v) => !v)}
        >
          <Icon name="plus" size="xs" />
          <span>{t('desktop.projects.insertBlockMenu')}</span>
          <Icon name="down" size="xs" />
        </button>

        <AnchoredMenuPortal
          open={insertOpen()}
          anchorEl={insertBtnRef}
          align="start"
          minWidth={196}
          class="project-portal-menu project-insert-block-menu"
          onClose={() => setInsertOpen(false)}
        >
          <button
            type="button"
            role="menuitem"
            class="project-popover-item"
            onClick={() => {
              setInsertOpen(false);
              props.onInsertTable();
            }}
          >
            <Icon name="fileSheet" size="sm" />
            <span>{t('desktop.projects.slashTable')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="project-popover-item"
            onClick={() => {
              setInsertOpen(false);
              props.onInsertImage();
            }}
          >
            <Icon name="image" size="sm" />
            <span>{t('desktop.projects.insertImage')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="project-popover-item"
            onClick={() => {
              setInsertOpen(false);
              props.onInsertCodeBlock();
            }}
          >
            <Icon name="fileCode" size="sm" />
            <span>{t('desktop.projects.slashCode')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="project-popover-item"
            onClick={() => {
              setInsertOpen(false);
              props.onInsertCallout();
            }}
          >
            <Icon name="alertCircle" size="sm" />
            <span>{t('desktop.projects.slashCallout')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="project-popover-item"
            onClick={() => {
              setInsertOpen(false);
              props.onToggleList('quote');
            }}
          >
            <Icon name="reply" size="sm" />
            <span>{t('desktop.projects.slashQuote')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="project-popover-item"
            onClick={() => {
              setInsertOpen(false);
              props.onInsertMathBlock();
            }}
          >
            <Icon name="sparkles" size="sm" />
            <span>{t('desktop.projects.slashMath')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="project-popover-item"
            onClick={() => {
              setInsertOpen(false);
              props.onInsertWikiLink();
            }}
          >
            <Icon name="link" size="sm" />
            <span>{t('desktop.projects.slashLink')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="project-popover-item"
            onClick={() => {
              setInsertOpen(false);
              props.onInsertHr();
            }}
          >
            <Icon name="tidy" size="sm" />
            <span>{t('desktop.projects.slashHr')}</span>
          </button>
          <div class="project-popover-divider" />
          <button
            type="button"
            role="menuitem"
            class="project-popover-item"
            onClick={() => {
              setInsertOpen(false);
              if (insertBtnRef) props.onOpenSnippets(insertBtnRef);
            }}
          >
            <Icon name="library" size="sm" />
            <span>{t('desktop.projects.insertSnippet')}</span>
          </button>
        </AnchoredMenuPortal>
      </Show>

      <div class="project-md-toolbar-tail">
        <button
          type="button"
          class="project-md-tool-btn"
          title={shortcutTitle(t('desktop.projects.fmtUndo'), 'Mod+Z')}
          onClick={props.onUndo}
        >
          <Icon name="undo" size="xs" />
        </button>
        <button
          type="button"
          class="project-md-tool-btn"
          title={shortcutTitle(t('desktop.projects.fmtRedo'), 'Mod+Shift+Z')}
          onClick={props.onRedo}
        >
          <Icon name="redo" size="xs" />
        </button>
        <button
          type="button"
          class="project-md-tool-btn"
          title={t('desktop.projects.findInDoc')}
          onClick={props.onFindInDoc}
        >
          <Icon name="search" size="xs" />
        </button>
      </div>
    </ProjectFormattingBar>
  );
}
