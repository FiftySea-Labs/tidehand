import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, keymap, placeholder as cmPlaceholder } from '@codemirror/view';
import { GFM } from '@lezer/markdown';
import { createEffect, createSignal, Show } from 'solid-js';
import { invoke } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';
import { toast } from '../../../ui/toast';
import {
  createMarkdownLivePreviewExtension,
  createTideHandCmTheme,
  createWikiLinkCompletionExtension,
} from './livePreviewExtension';

export type ProjectEditorMode = 'live_preview' | 'source';

export interface ProjectEditorSelectionAction {
  selectedText: string;
  promptPrefix: string;
}

export function ProjectMarkdownEditor(props: {
  projectId: string;
  relPath: string;
  value: string;
  mode: ProjectEditorMode;
  isMarkdown: boolean;
  readOnly?: boolean;
  scrollToLine?: number;
  onChange: (nextValue: string) => void;
  onSave: () => void;
  onOpenLink?: (target: string) => void;
  onToggleOutline?: () => void;
  outlineOpen?: boolean;
  onAskAiSelection?: (action: ProjectEditorSelectionAction) => void;
  onAssetSaved?: () => void;
}) {
  const { t } = usePreferences();
  let hostEl: HTMLDivElement | undefined;
  let view: EditorView | undefined;
  const modeCompartment = new Compartment();
  const readOnlyCompartment = new Compartment();
  const [selectedSnippet, setSelectedSnippet] = createSignal('');
  let ignoreExternalSync = false;

  const queryProjectFiles = async (q: string) => {
    try {
      const res = await invoke<{ files: Array<{ relPath: string; title: string; name: string }> }>('projects.search', {
        projectId: props.projectId,
        query: q,
        limit: 16,
      });
      return res.files ?? [];
    } catch {
      return [];
    }
  };

  function buildModeExtension(mode: ProjectEditorMode, isMd: boolean) {
    if (isMd && mode === 'live_preview') {
      return [
        createMarkdownLivePreviewExtension({
          onOpenLink: (target) => props.onOpenLink?.(target),
        }),
      ];
    }
    return [];
  }

  async function handleImageFileUpload(file: File) {
    if (!view || props.readOnly) return;
    if (!file.type.startsWith('image/') && !file.name.toLowerCase().endsWith('.pdf')) return;
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => reject(new Error('Failed to read pasted image'));
        reader.readAsDataURL(file);
      });
      const res = await invoke<{ relPath: string; markdownRelPath: string }>('projects.files.saveAsset', {
        projectId: props.projectId,
        currentRelPath: props.relPath,
        fileName: file.name || `paste-${Date.now()}.png`,
        dataBase64: dataUrl,
      });
      const alt = file.name ? file.name.replace(/\.[^.]+$/, '') : 'image';
      const snippet = file.name.toLowerCase().endsWith('.pdf')
        ? `[${file.name}](${res.markdownRelPath})`
        : `![${alt}](${res.markdownRelPath})`;
      const pos = view.state.selection.main.head;
      view.dispatch({
        changes: { from: pos, to: pos, insert: snippet },
        selection: { anchor: pos + snippet.length },
      });
      props.onAssetSaved?.();
      toast.success(t('desktop.projects.assetSaved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  function wrapSelection(before: string, after = before, placeholderText = 'text') {
    if (!view || props.readOnly) return;
    const { from, to } = view.state.selection.main;
    const selected = view.state.doc.sliceString(from, to) || placeholderText;
    const inserted = `${before}${selected}${after}`;
    view.dispatch({
      changes: { from, to, insert: inserted },
      selection: { anchor: from + before.length, head: from + before.length + selected.length },
    });
    view.focus();
  }

  function insertLinePrefix(prefix: string) {
    if (!view || props.readOnly) return;
    const { from } = view.state.selection.main;
    const line = view.state.doc.lineAt(from);
    view.dispatch({
      changes: { from: line.from, to: line.from, insert: prefix },
      selection: { anchor: line.from + prefix.length },
    });
    view.focus();
  }

  function insertSnippet(snippet: string) {
    if (!view || props.readOnly) return;
    const { from, to } = view.state.selection.main;
    view.dispatch({
      changes: { from, to, insert: snippet },
      selection: { anchor: from + snippet.length },
    });
    view.focus();
  }

  createEffect(
    () => true,
    () => {
      if (!hostEl) return;
      let initialAnchor = 0;
      if (
        props.isMarkdown &&
        props.mode === 'live_preview' &&
        (props.value.startsWith('---\n') || props.value.startsWith('---\r\n'))
      ) {
        const fmEnd = props.value.slice(3).match(/\r?\n---(?:\r?\n|$)/);
        if (fmEnd && fmEnd.index !== undefined) {
          initialAnchor = Math.min(props.value.length, 3 + fmEnd.index + fmEnd[0].length);
        }
      }
      const state = EditorState.create({
        doc: props.value,
        selection: initialAnchor > 0 ? { anchor: initialAnchor } : undefined,
        extensions: [
          history(),
          EditorView.lineWrapping,
          search({ top: true }),
          syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
          ...(props.isMarkdown
            ? [
                markdown({ base: markdownLanguage, codeLanguages: languages, extensions: [GFM] }),
                createWikiLinkCompletionExtension(queryProjectFiles),
              ]
            : []),
          createTideHandCmTheme(),
          cmPlaceholder(t('desktop.projects.editorPlaceholder')),
          modeCompartment.of(buildModeExtension(props.mode, props.isMarkdown)),
          readOnlyCompartment.of(EditorState.readOnly.of(Boolean(props.readOnly))),
          keymap.of([
            {
              key: 'Mod-s',
              preventDefault: true,
              run: () => {
                if (!props.readOnly) props.onSave();
                return true;
              },
            },
            {
              key: 'Mod-b',
              preventDefault: true,
              run: () => {
                if (props.isMarkdown && !props.readOnly) wrapSelection('**');
                return true;
              },
            },
            {
              key: 'Mod-i',
              preventDefault: true,
              run: () => {
                if (props.isMarkdown && !props.readOnly) wrapSelection('*');
                return true;
              },
            },
            ...searchKeymap,
            ...defaultKeymap,
            ...historyKeymap,
            indentWithTab,
          ]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              ignoreExternalSync = true;
              props.onChange(update.state.doc.toString());
              queueMicrotask(() => {
                ignoreExternalSync = false;
              });
            }
            if (update.selectionSet) {
              const { from, to } = update.state.selection.main;
              const text = to > from ? update.state.doc.sliceString(from, to).trim() : '';
              setSelectedSnippet(text.length >= 4 && text.length <= 1200 ? text : '');
            }
          }),
          EditorView.domEventHandlers({
            paste: (event) => {
              const files = event.clipboardData?.files;
              if (!files || files.length === 0) return false;
              const img = Array.from(files).find((f) => f.type.startsWith('image/'));
              if (!img) return false;
              event.preventDefault();
              void handleImageFileUpload(img);
              return true;
            },
            drop: (event) => {
              const files = event.dataTransfer?.files;
              if (!files || files.length === 0) return false;
              const asset = Array.from(files).find((f) => f.type.startsWith('image/'));
              if (!asset) return false;
              event.preventDefault();
              void handleImageFileUpload(asset);
              return true;
            },
          }),
        ],
      });

      view = new EditorView({ state, parent: hostEl });

      if (props.scrollToLine && props.scrollToLine > 1) {
        const targetLine = Math.min(props.scrollToLine, view.state.doc.lines);
        const lineInfo = view.state.doc.line(targetLine);
        view.dispatch({
          selection: { anchor: lineInfo.from },
          effects: EditorView.scrollIntoView(lineInfo.from, { y: 'center' }),
        });
      }
      return () => {
        view?.destroy();
        view = undefined;
      };
    },
  );

  // Sync mode switches (Live Preview <-> Source) cleanly without dropping undo history.
  createEffect(
    () => ({ mode: props.mode, isMd: props.isMarkdown }),
    ({ mode, isMd }) => {
      if (!view) return;
      view.dispatch({
        effects: modeCompartment.reconfigure(buildModeExtension(mode, isMd)),
      });
    },
  );

  // Sync readOnly toggles.
  createEffect(
    () => Boolean(props.readOnly),
    (ro) => {
      if (!view) return;
      view.dispatch({
        effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(ro)),
      });
    },
  );

  // Sync external document reloads (e.g., after conflict reload or file switch).
  createEffect(
    () => props.value,
    (nextVal) => {
      if (!view || ignoreExternalSync) return;
      const cur = view.state.doc.toString();
      if (cur === nextVal) return;
      view.dispatch({
        changes: { from: 0, to: cur.length, insert: nextVal },
      });
    },
  );

  // Scroll to target line when jumping from search results or TOC outline.
  createEffect(
    () => props.scrollToLine,
    (lineNum) => {
      if (!view || !lineNum || lineNum < 1) return;
      const clamped = Math.min(lineNum, view.state.doc.lines);
      const lineInfo = view.state.doc.line(clamped);
      view.dispatch({
        selection: { anchor: lineInfo.from },
        effects: EditorView.scrollIntoView(lineInfo.from, { y: 'center' }),
      });
    },
  );

  return (
    <div class="project-cm-shell">
      <Show when={props.isMarkdown && !props.readOnly}>
        <div class="project-md-toolbar" role="toolbar" aria-label={t('desktop.projects.editorToolbar')}>
          <button type="button" class="project-md-tool-btn" title="H1" onClick={() => insertLinePrefix('# ')}>
            H1
          </button>
          <button type="button" class="project-md-tool-btn" title="H2" onClick={() => insertLinePrefix('## ')}>
            H2
          </button>
          <button type="button" class="project-md-tool-btn" title="H3" onClick={() => insertLinePrefix('### ')}>
            H3
          </button>
          <span class="project-md-tool-sep" />
          <button type="button" class="project-md-tool-btn" title="Bold (⌘B)" onClick={() => wrapSelection('**')}>
            <strong>B</strong>
          </button>
          <button type="button" class="project-md-tool-btn" title="Italic (⌘I)" onClick={() => wrapSelection('*')}>
            <em>I</em>
          </button>
          <button type="button" class="project-md-tool-btn" title="Inline code" onClick={() => wrapSelection('`')}>
            {'</>'}
          </button>
          <span class="project-md-tool-sep" />
          <button type="button" class="project-md-tool-btn" title="Bullet list" onClick={() => insertLinePrefix('- ')}>
            •
          </button>
          <button
            type="button"
            class="project-md-tool-btn"
            title="Checklist"
            onClick={() => insertLinePrefix('- [ ] ')}
          >
            ☑
          </button>
          <button type="button" class="project-md-tool-btn" title="Quote" onClick={() => insertLinePrefix('> ')}>
            ”
          </button>
          <button
            type="button"
            class="project-md-tool-btn"
            title="Table"
            onClick={() => insertSnippet('\n| Column 1 | Column 2 |\n| :--- | :--- |\n|  |  |\n')}
          >
            <Icon name="fileSheet" size="xs" />
          </button>
          <button type="button" class="project-md-tool-btn" title="Wiki-link" onClick={() => insertSnippet('[[')}>
            {'[[]]'}
          </button>
          <span class="project-md-tool-sep" />
          <button
            type="button"
            class="project-md-tool-btn"
            title={t('desktop.projects.findInDoc')}
            onClick={() => view && openSearchPanel(view)}
          >
            <Icon name="search" size="xs" />
          </button>
          <Show when={props.onToggleOutline}>
            <button
              type="button"
              class={['project-md-tool-btn', { 'is-active': Boolean(props.outlineOpen) }]}
              title={t('desktop.projects.outlineToc')}
              onClick={() => props.onToggleOutline?.()}
            >
              <Icon name="list" size="xs" />
            </button>
          </Show>
        </div>
      </Show>

      <Show when={selectedSnippet() && props.onAskAiSelection}>
        <div class="project-ai-selection-bar">
          <span class="project-conv-meta">{t('desktop.projects.aiSelectionHint')}</span>
          <button
            type="button"
            class="project-ghost-btn"
            onClick={() =>
              props.onAskAiSelection?.({
                selectedText: selectedSnippet(),
                promptPrefix: t('desktop.projects.aiAskSelectionPrompt'),
              })
            }
          >
            <Icon name="sparkles" size="xs" />
            <span>{t('desktop.projects.aiAskSelection')}</span>
          </button>
          <button
            type="button"
            class="project-ghost-btn"
            onClick={() =>
              props.onAskAiSelection?.({
                selectedText: selectedSnippet(),
                promptPrefix: t('desktop.projects.aiPolishSelectionPrompt'),
              })
            }
          >
            <span>{t('desktop.projects.aiPolishSelection')}</span>
          </button>
          <button
            type="button"
            class="project-ghost-btn"
            onClick={() =>
              props.onAskAiSelection?.({
                selectedText: selectedSnippet(),
                promptPrefix: t('desktop.projects.aiFactCheckSelectionPrompt'),
              })
            }
          >
            <span>{t('desktop.projects.aiFactCheckSelection')}</span>
          </button>
        </div>
      </Show>

      <div ref={hostEl} class="project-cm-host" />
    </div>
  );
}
