import { ProjectSnippetPicker } from './ProjectSnippetPicker';
import { mountDocumentMemory } from './document-view-memory';
import { autocompletion, closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, undo } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { LanguageDescription } from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, placeholder as cmPlaceholder } from '@codemirror/view';
import { GFM } from '@lezer/markdown';
import {
  computeMarkdownDocumentStats,
  convertHtmlToMarkdown,
  extractDocumentOutline,
  hasMeaningfulRichHtml,
  insertCodeBlock,
  insertMarkdownLink,
  insertMathBlock,
  pasteUrlOverSelection,
  toggleHeading,
  toggleInlineFormat,
  toggleLineListPrefix,
  type InlineFormatMarker,
  type LinePrefixKind,
  type MarkdownTextEdit,
} from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, Show } from 'solid-js';
import type { ProjectDocumentTemplate, ProjectPropertiesSummary } from '../../../../shared/projects';
import { invoke } from '../../../app/host';
import { useRemoteContext } from '../../../app/remote-context';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';
import { toast } from '../../../ui/toast';
import { createInlineAiDiffExtension, setInlineAiDiffEffect, type InlineAiDiffPayload } from './inlineAiDiffExtension';
import {
  computeFrontmatterEndPos,
  createMarkdownLivePreviewExtension,
  createTideHandCmTheme,
  createWikiLinkCompletionSource,
} from './livePreviewExtension';
import { resolveProjectMarkdownImageUrl } from './projectAssetUrlCache';
import { resolveProjectEmbedNote } from './editorHelpers';
import { createSlashCommandCompletionSource } from './slashCommandExtension';
import { createInlineTagCompletionSource, createInlineTagHighlightExtension } from './tagCompletionExtension';

export type ProjectEditorMode = 'live_preview' | 'source';

export interface ProjectEditorSelectionAction {
  selectedText: string;
  promptPrefix: string;
}

const MAX_INLINE_AI_SELECTION = 12_000;

export function ProjectMarkdownEditor(props: {
  memory?: import('../projectDocumentState').DocumentMemory;
  projectId: string;
  relPath: string;
  value: string;
  mode: ProjectEditorMode;
  isMarkdown: boolean;
  readOnly?: boolean;
  compact?: boolean;
  scrollToLine?: number;
  scrollToLineSeq?: number;
  initialCursorEnd?: boolean;
  insertSnippet?: { seq: number; text: string };
  onInsertSnippetConsumed?: (seq: number) => void;
  autoSaveEnabled?: boolean;
  autoSaveStatus?: 'idle' | 'saving' | 'saved' | 'paused';
  onToggleAutoSave?: (enabled: boolean) => void;
  onChange: (nextValue: string) => void;
  onSave: () => void;
  onOpenLink?: (target: string) => void;
  onFilterByTag?: (tag: string) => void;
  documentTemplates?: readonly ProjectDocumentTemplate[];
  onToggleOutline?: () => void;
  outlineOpen?: boolean;
  onAskAiSelection?: (action: ProjectEditorSelectionAction) => void;
  onAssetSaved?: () => void;
  onOpenImageLightbox?: (url: string, alt: string) => void;
  onComposingChange?: (composing: boolean) => void;
  onScrollRatio?: (ratio: number) => void;
  syncScrollRatio?: number;
}) {
  const { t, language, remoteChatContentEnabled } = usePreferences();
  const remote = useRemoteContext();
  let hostEl: HTMLDivElement | undefined;
  let imageInputEl: HTMLInputElement | undefined;
  let view: EditorView | undefined;
  const modeCompartment = new Compartment();
  const readOnlyCompartment = new Compartment();
  const languageCompartment = new Compartment();

  const [selectionState, setSelectionState] = createSignal<{ from: number; to: number; text: string }>({
    from: 0,
    to: 0,
    text: '',
  });
  const [cursorPos, setCursorPos] = createSignal<{ line: number; col: number }>({ line: 1, col: 1 });
  const [customRewriteOpen, setCustomRewriteOpen] = createSignal(false);
  const [customInstruction, setCustomInstruction] = createSignal('');
  const [insertAiPos, setInsertAiPos] = createSignal<number | undefined>();
  const [templatePickerPos, setTemplatePickerPos] = createSignal<number | undefined>();
  const [activeAiRequestId, setActiveAiRequestId] = createSignal<string>();
  const [lastAiRewriteParams, setLastAiRewriteParams] = createSignal<{
    from: number;
    to: number;
    originalText: string;
    instruction: string;
    insertMode?: boolean;
  }>();

  let lastEmittedValue: string | undefined;
  let mountedDocKey: string | undefined;
  let syncingExternal = false;
  let ignoreNextScrollSync = false;
  let lastHandledInsertSeq = props.insertSnippet?.seq ?? 0;
  const currentDocKey = () => `${props.projectId}\u0000${props.relPath}`;

  const docStats = createMemo(() => (props.isMarkdown ? computeMarkdownDocumentStats(props.value) : null));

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

  const queryProjectTags = async () => {
    try {
      const res = await invoke<ProjectPropertiesSummary>('projects.files.propertiesSummary', {
        projectId: props.projectId,
      });
      return res.tags ?? [];
    } catch {
      return [];
    }
  };

  const resolveEmbedNote = (target: string, heading?: string) =>
    resolveProjectEmbedNote(props.projectId, target, heading);

  const queryFileHeadings = async (fileTarget: string) => {
    try {
      let content = '';
      if (!fileTarget) {
        content = view?.state.doc.toString() ?? props.value;
      } else {
        const res = await invoke<{ content?: string }>('projects.files.read', {
          projectId: props.projectId,
          relPath: fileTarget.endsWith('.md') || fileTarget.endsWith('.markdown') ? fileTarget : `${fileTarget}.md`,
        });
        content = res.content ?? '';
      }
      return extractDocumentOutline(content).map((h) => ({ text: h.text, slug: h.slug }));
    } catch {
      return [];
    }
  };

  const imageResolver = {
    resolveProjectImage: (rawHref: string) =>
      resolveProjectMarkdownImageUrl({
        hostScope: remote.activeHost()?.hostId ?? 'local',
        projectId: props.projectId,
        currentRelPath: props.relPath,
        rawHref,
      }),
    allowRemoteImages: () => remoteChatContentEnabled(),
    onOpenImageLightbox: (url: string, alt: string) => props.onOpenImageLightbox?.(url, alt),
  };

  function buildModeExtension(mode: ProjectEditorMode, isMd: boolean) {
    if (isMd && mode === 'live_preview') {
      return [
        createMarkdownLivePreviewExtension({
          onOpenLink: (target) => props.onOpenLink?.(target),
          imageResolver,
          embedNoteResolver: resolveEmbedNote,
          embedCacheScope: `${remote.activeHost()?.hostId ?? 'local'}::${props.projectId}`,
          labels: {
            loadRemoteImage: t('desktop.projects.widgetLoadRemoteImage'),
            addRow: t('desktop.projects.widgetAddRow'),
            addCol: t('desktop.projects.widgetAddCol'),
            removeRow: t('desktop.projects.widgetRemoveRow'),
            removeCol: t('desktop.projects.widgetRemoveCol'),
            editSource: t('desktop.projects.widgetEditSource'),
            renderingDiagram: t('desktop.projects.widgetRenderingDiagram'),
          },
        }),
        createInlineTagHighlightExtension(props.onFilterByTag),
      ];
    }
    return [];
  }

  function applyPureEdit(edit: MarkdownTextEdit) {
    if (!view || props.readOnly) return;
    view.dispatch({
      changes: { from: edit.changeFrom, to: edit.changeTo, insert: edit.insertedText },
      selection: { anchor: edit.selectionStart, head: edit.selectionEnd },
    });
    view.focus();
  }

  function runToggleInline(marker: InlineFormatMarker, placeholder = 'text') {
    if (!view || props.readOnly) return;
    const { from, to } = view.state.selection.main;
    applyPureEdit(toggleInlineFormat(view.state.doc.toString(), from, to, marker, placeholder));
  }

  function runToggleHeading(level: 1 | 2 | 3 | 4 | 5 | 6) {
    if (!view || props.readOnly) return;
    const { from, to } = view.state.selection.main;
    applyPureEdit(toggleHeading(view.state.doc.toString(), from, to, level));
  }

  function runToggleList(kind: LinePrefixKind) {
    if (!view || props.readOnly) return;
    const { from, to } = view.state.selection.main;
    applyPureEdit(toggleLineListPrefix(view.state.doc.toString(), from, to, kind));
  }

  function runInsertLink() {
    if (!view || props.readOnly) return;
    const { from, to } = view.state.selection.main;
    applyPureEdit(insertMarkdownLink(view.state.doc.toString(), from, to));
  }

  function runInsertCodeBlock() {
    if (!view || props.readOnly) return;
    const { from, to } = view.state.selection.main;
    applyPureEdit(insertCodeBlock(view.state.doc.toString(), from, to));
  }

  function runInsertMathBlock() {
    if (!view || props.readOnly) return;
    const { from, to } = view.state.selection.main;
    applyPureEdit(insertMathBlock(view.state.doc.toString(), from, to));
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

  async function handleAssetFilesUpload(files: readonly File[]) {
    if (!view || props.readOnly) return;
    const supported = files.filter((f) => f.type.startsWith('image/') || f.name.toLowerCase().endsWith('.pdf'));
    if (supported.length === 0) return;
    const startDocKey = currentDocKey();
    const targetProjectId = props.projectId;
    const targetRelPath = props.relPath;

    const snippets: string[] = [];
    for (const file of supported) {
      try {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result ?? ''));
          reader.onerror = () => reject(new Error('Failed to read asset file'));
          reader.readAsDataURL(file);
        });
        const res = await invoke<{ relPath: string; markdownRelPath: string }>('projects.files.saveAsset', {
          projectId: targetProjectId,
          currentRelPath: targetRelPath,
          fileName: file.name || `paste-${Date.now()}.png`,
          dataBase64: dataUrl,
        });
        const alt = file.name ? file.name.replace(/\.[^.]+$/, '') : 'image';
        const snippet = file.name.toLowerCase().endsWith('.pdf')
          ? `[${file.name}](${res.markdownRelPath})`
          : `![${alt}](${res.markdownRelPath})`;
        snippets.push(snippet);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    }

    if (snippets.length > 0 && view && mountedDocKey === startDocKey) {
      const joined = snippets.join('\n');
      const pos = view.state.selection.main.head;
      view.dispatch({
        changes: { from: pos, to: pos, insert: joined },
        selection: { anchor: pos + joined.length },
      });
      props.onAssetSaved?.();
      toast.success(t('desktop.projects.assetSaved'));
    }
  }

  function discardInlineAiDiff() {
    const reqId = activeAiRequestId();
    if (reqId) {
      setActiveAiRequestId(undefined);
      void invoke('projects.files.aiInlineEditCancel', {
        projectId: props.projectId,
        requestId: reqId,
      }).catch(() => {});
    }
    if (view) {
      view.dispatch({ effects: setInlineAiDiffEffect.of(null) });
    }
  }

  function acceptInlineAiDiff(payload: InlineAiDiffPayload) {
    if (!view || props.readOnly) return;
    const from = Math.max(0, Math.min(payload.from, view.state.doc.length));
    const to = Math.max(from, Math.min(payload.to, view.state.doc.length));
    view.dispatch({
      changes: { from, to, insert: payload.proposedText },
      selection: { anchor: from + payload.proposedText.length },
      effects: setInlineAiDiffEffect.of(null),
    });
    setActiveAiRequestId(undefined);
    view.focus();
  }

  async function triggerInlineAiRewrite(
    instruction: string,
    overrideRange?: { from: number; to: number; originalText: string; insertMode?: boolean },
  ) {
    if (!view || props.readOnly) return;
    const cursorInsert = overrideRange?.insertMode ?? (insertAiPos() !== undefined && !selectionState().text);
    const sel = overrideRange ?? {
      from: cursorInsert ? (insertAiPos() ?? view.state.selection.main.head) : selectionState().from,
      to: cursorInsert ? (insertAiPos() ?? view.state.selection.main.head) : selectionState().to,
      originalText: cursorInsert ? '' : selectionState().text,
      insertMode: cursorInsert,
    };
    const cleanInstruction = instruction.trim();
    if ((!sel.insertMode && !sel.originalText) || !cleanInstruction) return;
    if (sel.originalText.length > MAX_INLINE_AI_SELECTION) {
      toast.info(t('desktop.projects.aiInlineTooLong'));
      return;
    }

    discardInlineAiDiff();
    const requestId = `ie-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setActiveAiRequestId(requestId);
    setLastAiRewriteParams({ ...sel, instruction: cleanInstruction });
    setCustomRewriteOpen(false);
    setInsertAiPos(undefined);
    setCustomInstruction('');

    const docStr = view.state.doc.toString();
    const prefixContext = docStr.slice(Math.max(0, sel.from - 1600), sel.from);
    const suffixContext = docStr.slice(sel.to, Math.min(docStr.length, sel.to + 1600));

    view.dispatch({
      effects: setInlineAiDiffEffect.of({
        from: sel.from,
        to: sel.to,
        originalText: sel.originalText,
        proposedText: '',
        loading: true,
      }),
    });

    try {
      const res = await invoke<{ rewrittenText: string }>('projects.files.aiInlineEdit', {
        projectId: props.projectId,
        relPath: props.relPath,
        selectionText: sel.originalText,
        instruction: cleanInstruction,
        prefixContext,
        suffixContext,
        requestId,
        language: language(),
        ...(sel.insertMode ? { insertMode: true } : {}),
      });
      if (activeAiRequestId() !== requestId || !view) return;
      setActiveAiRequestId(undefined);
      // Verify the target selection has not shifted or been edited while the request was in flight.
      if (sel.to > view.state.doc.length || view.state.doc.sliceString(sel.from, sel.to) !== sel.originalText) {
        view.dispatch({ effects: setInlineAiDiffEffect.of(null) });
        return;
      }
      view.dispatch({
        effects: setInlineAiDiffEffect.of({
          from: sel.from,
          to: sel.to,
          originalText: sel.originalText,
          proposedText: res.rewrittenText,
          loading: false,
        }),
      });
    } catch (err) {
      if (activeAiRequestId() !== requestId || !view) return;
      setActiveAiRequestId(undefined);
      view.dispatch({
        effects: setInlineAiDiffEffect.of({
          from: sel.from,
          to: sel.to,
          originalText: sel.originalText,
          proposedText: '',
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        }),
      });
    }
  }

  const aiDiffExt = createInlineAiDiffExtension({
    onAccept: (payload) => acceptInlineAiDiff(payload),
    onReject: () => discardInlineAiDiff(),
    onRetry: () => {
      const last = lastAiRewriteParams();
      if (last) void triggerInlineAiRewrite(last.instruction, last);
    },
    labels: {
      rewriting: t('desktop.projects.aiInlineRewriting'),
      accept: t('desktop.projects.aiInlineAccept'),
      retry: t('desktop.projects.aiInlineRetry'),
      discard: t('desktop.projects.aiInlineDiscard'),
    },
  });

  function loadCodeLanguageAsync(docKey: string, relPath: string, isMd: boolean) {
    if (isMd || !view) return;
    const desc = LanguageDescription.matchFilename(languages, relPath);
    if (!desc) return;
    void desc
      .load()
      .then((support) => {
        if (!view || mountedDocKey !== docKey) return;
        view.dispatch({
          effects: languageCompartment.reconfigure(support),
        });
      })
      .catch(() => {
        // Fallback to plain text cleanly.
      });
  }

  function createEditorStateForDoc(docText: string, mode: ProjectEditorMode, isMd: boolean, readOnly: boolean) {
    let initialAnchor = 0;
    if (isMd && mode === 'live_preview') {
      const fmEnd = computeFrontmatterEndPos(docText.slice(0, 16_384));
      if (fmEnd > 0) {
        const afterBreak =
          docText.slice(fmEnd, fmEnd + 2) === '\r\n'
            ? fmEnd + 2
            : docText.slice(fmEnd, fmEnd + 1) === '\n'
              ? fmEnd + 1
              : fmEnd;
        initialAnchor = Math.min(docText.length, afterBreak);
      }
    }

    return EditorState.create({
      doc: docText,
      selection: initialAnchor > 0 ? { anchor: initialAnchor } : undefined,
      extensions: [
        history(),
        EditorView.lineWrapping,
        search({ top: true }),
        closeBrackets(),
        ...(!isMd ? [lineNumbers()] : []),
        languageCompartment.of(
          isMd ? [markdown({ base: markdownLanguage, codeLanguages: languages, extensions: [GFM] })] : [],
        ),
        ...(isMd
          ? [
              autocompletion({
                override: [
                  createWikiLinkCompletionSource(queryProjectFiles, queryFileHeadings),
                  createInlineTagCompletionSource(queryProjectTags),
                  createSlashCommandCompletionSource({
                    snippetText: (kind) =>
                      kind === 'meeting' ? t('desktop.projects.meetingSnippet') : t('desktop.projects.excerptSnippet'),
                    onPickImage: () => imageInputEl?.click(),
                    onInsertTemplate: (pos) => {
                      setTemplatePickerPos(pos);
                    },
                    onInlineAi: (pos) => {
                      setInsertAiPos(pos);
                      setCustomRewriteOpen(true);
                    },
                    getDetail: (id, fallback) => {
                      const map: Record<string, string> = {
                        h1: t('desktop.projects.slashH1'),
                        h2: t('desktop.projects.slashH2'),
                        h3: t('desktop.projects.slashH3'),
                        todo: t('desktop.projects.slashTodo'),
                        list: t('desktop.projects.slashList'),
                        num: t('desktop.projects.slashNum'),
                        quote: t('desktop.projects.slashQuote'),
                        callout: t('desktop.projects.slashCallout'),
                        code: t('desktop.projects.slashCode'),
                        mermaid: t('desktop.projects.slashMermaid'),
                        table: t('desktop.projects.slashTable'),
                        math: t('desktop.projects.slashMath'),
                        hr: t('desktop.projects.slashHr'),
                        date: t('desktop.projects.slashDate'),
                        time: t('desktop.projects.slashTime'),
                        link: t('desktop.projects.slashLink'),
                        meeting: t('desktop.projects.meetingNotes'),
                        excerpt: t('desktop.projects.researchExcerpt'),
                        template: t('desktop.projects.slashTemplate'),
                        ai: t('desktop.projects.slashAi'),
                        image: t('desktop.projects.slashImage'),
                      };
                      return map[id] ?? fallback;
                    },
                  }),
                ],
                activateOnTyping: true,
                maxRenderedOptions: 16,
              }),
            ]
          : []),
        createTideHandCmTheme(),
        cmPlaceholder(t('desktop.projects.editorPlaceholder')),
        modeCompartment.of(buildModeExtension(mode, isMd)),
        readOnlyCompartment.of(EditorState.readOnly.of(readOnly)),
        aiDiffExt.extension,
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
              if (props.isMarkdown && !props.readOnly) runToggleInline('**');
              return true;
            },
          },
          {
            key: 'Mod-i',
            preventDefault: true,
            run: () => {
              if (props.isMarkdown && !props.readOnly) runToggleInline('*');
              return true;
            },
          },
          {
            key: 'Mod-e',
            preventDefault: true,
            run: () => {
              if (props.isMarkdown && !props.readOnly) runToggleInline('`', 'code');
              return true;
            },
          },
          {
            key: 'Mod-Shift-x',
            preventDefault: true,
            run: () => {
              if (props.isMarkdown && !props.readOnly) runToggleInline('~~');
              return true;
            },
          },
          {
            key: 'Mod-k',
            preventDefault: true,
            run: () => {
              if (props.isMarkdown && !props.readOnly) runInsertLink();
              return true;
            },
          },
          {
            key: 'Mod-Enter',
            run: (v) => {
              const pending = v.state.field(aiDiffExt.stateField, false);
              if (pending && !pending.loading && !pending.error && pending.proposedText) {
                acceptInlineAiDiff(pending);
                return true;
              }
              return false;
            },
          },
          {
            key: 'Escape',
            run: (v) => {
              const pending = v.state.field(aiDiffExt.stateField, false);
              if (pending) {
                discardInlineAiDiff();
                return true;
              }
              return false;
            },
          },
          ...closeBracketsKeymap,
          ...searchKeymap,
          ...defaultKeymap,
          ...historyKeymap,
          indentWithTab,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !syncingExternal) {
            if (activeAiRequestId()) {
              discardInlineAiDiff();
            }
            setTemplatePickerPos(undefined);
            const nextDoc = update.state.doc.toString();
            lastEmittedValue = nextDoc;
            props.onChange(nextDoc);
          }
          if (update.selectionSet || update.docChanged) {
            const main = update.state.selection.main;
            const lineInfo = update.state.doc.lineAt(main.head);
            setCursorPos({ line: lineInfo.number, col: main.head - lineInfo.from + 1 });
            const text = main.to > main.from ? update.state.doc.sliceString(main.from, main.to).trim() : '';
            setSelectionState(
              text.length >= 2 && text.length <= MAX_INLINE_AI_SELECTION
                ? { from: main.from, to: main.to, text }
                : { from: main.from, to: main.to, text: '' },
            );
          }
        }),
        EditorView.domEventHandlers({
          paste: (event, v) => {
            if (props.readOnly) return false;
            const dt = event.clipboardData;
            if (!dt) return false;

            const files = dt.files;
            if (files && files.length > 0) {
              const assets = Array.from(files).filter(
                (f) => f.type.startsWith('image/') || f.name.toLowerCase().endsWith('.pdf'),
              );
              if (assets.length > 0) {
                event.preventDefault();
                void handleAssetFilesUpload(assets);
                return true;
              }
            }

            if (!props.isMarkdown) return false;

            // Smart paste URL over non-empty selection -> [selected](url)
            const plain = dt.getData('text/plain') ?? '';
            const main = v.state.selection.main;
            if (main.to > main.from && plain) {
              const urlEdit = pasteUrlOverSelection(v.state.doc.toString(), main.from, main.to, plain);
              if (urlEdit) {
                event.preventDefault();
                applyPureEdit(urlEdit);
                return true;
              }
            }

            // Convert rich clipboard HTML into clean GFM Markdown.
            const html = dt.getData('text/html') ?? '';
            if (html && hasMeaningfulRichHtml(html)) {
              const converted = convertHtmlToMarkdown(html);
              if (converted && converted !== plain.trim()) {
                event.preventDefault();
                v.dispatch({
                  changes: { from: main.from, to: main.to, insert: converted },
                  selection: { anchor: main.from + converted.length },
                });
                return true;
              }
            }

            return false;
          },
          drop: (event) => {
            if (props.readOnly) return false;
            const files = event.dataTransfer?.files;
            if (!files || files.length === 0) return false;
            const assets = Array.from(files).filter(
              (f) => f.type.startsWith('image/') || f.name.toLowerCase().endsWith('.pdf'),
            );
            if (assets.length === 0) return false;
            event.preventDefault();
            void handleAssetFilesUpload(assets);
            return true;
          },
          compositionstart: () => {
            props.onComposingChange?.(true);
            return false;
          },
          compositionend: () => {
            props.onComposingChange?.(false);
            return false;
          },
          scroll: (_event, v) => {
            if (!props.onScrollRatio) return false;
            if (ignoreNextScrollSync) {
              ignoreNextScrollSync = false;
              return false;
            }
            const scroller = v.scrollDOM;
            const max = scroller.scrollHeight - scroller.clientHeight;
            if (max > 0) {
              props.onScrollRatio(Math.max(0, Math.min(1, scroller.scrollTop / max)));
            }
            return false;
          },
        }),
      ],
    });
  }

  let stopRemembering: (() => void) | undefined;
  createEffect(
    () => true,
    () => {
      if (!hostEl) return;
      mountedDocKey = currentDocKey();
      lastEmittedValue = props.value;
      const state = createEditorStateForDoc(props.value, props.mode, props.isMarkdown, Boolean(props.readOnly));
      view = new EditorView({ state, parent: hostEl });
      stopRemembering = mountDocumentMemory(props.relPath, view, props);
      loadCodeLanguageAsync(mountedDocKey, props.relPath, props.isMarkdown);

      if (props.scrollToLine && props.scrollToLine > 1) {
        const targetLine = Math.min(props.scrollToLine, view.state.doc.lines);
        const lineInfo = view.state.doc.line(targetLine);
        view.dispatch({
          selection: { anchor: lineInfo.from },
          effects: EditorView.scrollIntoView(lineInfo.from, { y: 'center' }),
        });
      } else if (props.initialCursorEnd && view.state.doc.length > 0) {
        const endPos = view.state.doc.length;
        view.dispatch({
          selection: { anchor: endPos },
        });
      }
      return () => {
        props.onComposingChange?.(false);
        const reqId = activeAiRequestId();
        if (reqId) {
          void invoke('projects.files.aiInlineEditCancel', {
            projectId: props.projectId,
            requestId: reqId,
          }).catch(() => {});
        }
        stopRemembering?.();
        view?.destroy();
        view = undefined;
      };
    },
  );

  // Recreate EditorState cleanly when switching projects or files so undo history & AI state never leak.
  createEffect(
    () => ({ docKey: currentDocKey(), relPath: props.relPath, isMd: props.isMarkdown }),
    ({ docKey, relPath, isMd }) => {
      if (!view || mountedDocKey === docKey) return;
      stopRemembering?.();
      mountedDocKey = docKey;
      lastEmittedValue = props.value;
      setSelectionState({ from: 0, to: 0, text: '' });
      setCustomRewriteOpen(false);
      setInsertAiPos(undefined);
      setTemplatePickerPos(undefined);
      props.onComposingChange?.(false);
      discardInlineAiDiff();
      view.setState(createEditorStateForDoc(props.value, props.mode, isMd, Boolean(props.readOnly)));
      stopRemembering = mountDocumentMemory(relPath, view, props);
      loadCodeLanguageAsync(docKey, relPath, isMd);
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

  // Sync external document reloads without interrupting active CJK IME composition.
  createEffect(
    () => props.value,
    (nextVal) => {
      if (!view || view.composing || nextVal === lastEmittedValue) return;
      const cur = view.state.doc.toString();
      if (cur === nextVal) return;
      lastEmittedValue = nextVal;
      syncingExternal = true;
      try {
        view.dispatch({
          changes: { from: 0, to: cur.length, insert: nextVal },
        });
      } finally {
        syncingExternal = false;
      }
    },
  );

  // Insert programmatic snippet (e.g. `[p.N]` PDF page anchor) at active cursor position.
  createEffect(
    () => props.insertSnippet,
    (snippet) => {
      if (!view || props.readOnly || !snippet || snippet.seq <= 0 || snippet.seq === lastHandledInsertSeq) return;
      lastHandledInsertSeq = snippet.seq;
      const doc = view.state.doc;
      let { from, to } = view.state.selection.main;
      let insertText = snippet.text;
      // Avoid breaking an H1/H2 heading or YAML frontmatter block when cursor is at position 0.
      const firstLine = doc.lines >= 1 ? doc.line(1).text : '';
      if (from === 0 && to === 0 && (/^#{1,6}\s/.test(firstLine) || firstLine.trim() === '---')) {
        from = doc.length;
        to = doc.length;
        const prefix = doc.length > 0 && !doc.toString().endsWith('\n') ? '\n\n- ' : '- ';
        insertText = `${prefix}${snippet.text}`;
      }
      const anchor = from + insertText.length;
      view.dispatch({
        changes: { from, to, insert: insertText },
        selection: { anchor },
        effects: EditorView.scrollIntoView(anchor, { y: 'nearest' }),
      });
      view.focus();
      props.onInsertSnippetConsumed?.(snippet.seq);
    },
  );

  // Scroll to target line when jumping from search results, TOC outline, or #heading anchor.
  createEffect(
    () => ({ lineNum: props.scrollToLine, seq: props.scrollToLineSeq }),
    ({ lineNum }) => {
      if (!view || !lineNum || lineNum < 1) return;
      const clamped = Math.min(lineNum, view.state.doc.lines);
      const lineInfo = view.state.doc.line(clamped);
      view.dispatch({
        selection: { anchor: lineInfo.from },
        effects: EditorView.scrollIntoView(lineInfo.from, { y: 'center' }),
      });
    },
  );

  // Sync scroll position from Split preview pane.
  createEffect(
    () => props.syncScrollRatio,
    (ratio) => {
      if (!view || ratio === undefined) return;
      const scroller = view.scrollDOM;
      const max = scroller.scrollHeight - scroller.clientHeight;
      if (max <= 0) return;
      ignoreNextScrollSync = true;
      scroller.scrollTop = Math.round(ratio * max);
    },
  );

  return (
    <div class={['project-cm-shell', { 'is-compact': Boolean(props.compact) }]}>
      <input
        ref={imageInputEl}
        type="file"
        accept="image/*,.pdf"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          const picked = e.currentTarget.files;
          if (picked && picked.length > 0) {
            void handleAssetFilesUpload(Array.from(picked));
          }
          e.currentTarget.value = '';
        }}
      />

      <Show when={props.isMarkdown && !props.readOnly}>
        <div class="project-md-toolbar" role="toolbar" aria-label={t('desktop.projects.editorToolbar')}>
          <button type="button" class="project-md-tool-btn" title="H1" onClick={() => runToggleHeading(1)}>
            H1
          </button>
          <button type="button" class="project-md-tool-btn" title="H2" onClick={() => runToggleHeading(2)}>
            H2
          </button>
          <button type="button" class="project-md-tool-btn" title="H3" onClick={() => runToggleHeading(3)}>
            H3
          </button>
          <span class="project-md-tool-sep" />
          <button type="button" class="project-md-tool-btn" title="Bold (⌘B)" onClick={() => runToggleInline('**')}>
            <strong>B</strong>
          </button>
          <button type="button" class="project-md-tool-btn" title="Italic (⌘I)" onClick={() => runToggleInline('*')}>
            <em>I</em>
          </button>
          <button
            type="button"
            class="project-md-tool-btn"
            title="Strikethrough (⌘⇧X)"
            onClick={() => runToggleInline('~~')}
          >
            <s>S</s>
          </button>
          <button
            type="button"
            class="project-md-tool-btn"
            title="Inline code (⌘E)"
            onClick={() => runToggleInline('`', 'code')}
          >
            {'</>'}
          </button>
          <button type="button" class="project-md-tool-btn" title="Link (⌘K)" onClick={runInsertLink}>
            <Icon name="link" size="xs" />
          </button>
          <span class="project-md-tool-sep" />
          <button type="button" class="project-md-tool-btn" title="Bullet list" onClick={() => runToggleList('bullet')}>
            •
          </button>
          <button
            type="button"
            class="project-md-tool-btn"
            title="Numbered list"
            onClick={() => runToggleList('ordered')}
          >
            1.
          </button>
          <button type="button" class="project-md-tool-btn" title="Checklist" onClick={() => runToggleList('task')}>
            ☑
          </button>
          <button type="button" class="project-md-tool-btn" title="Quote" onClick={() => runToggleList('quote')}>
            ”
          </button>
          <Show when={!props.compact}>
            <span class="project-md-tool-sep" />
            <button type="button" class="project-md-tool-btn" title="Code block" onClick={runInsertCodeBlock}>
              {'{}'}
            </button>
            <button type="button" class="project-md-tool-btn" title="Math block ($$)" onClick={runInsertMathBlock}>
              ∑
            </button>
            <button
              type="button"
              class="project-md-tool-btn"
              title="Table"
              onClick={() => insertSnippet('\n| Column 1 | Column 2 |\n| :--- | :--- |\n|  |  |\n')}
            >
              <Icon name="fileSheet" size="xs" />
            </button>
            <button
              type="button"
              class="project-md-tool-btn"
              title={t('desktop.projects.insertImage')}
              onClick={() => imageInputEl?.click()}
            >
              <Icon name="image" size="xs" />
            </button>
            <button
              type="button"
              class="project-md-tool-btn"
              title={t('desktop.projects.insertSnippet')}
              onClick={() =>
                setTemplatePickerPos((current) => (current === undefined ? view?.state.selection.main.head : undefined))
              }
            >
              <Icon name="plus" size="xs" />
            </button>
            <button type="button" class="project-md-tool-btn" title="Wiki-link" onClick={() => insertSnippet('[[')}>
              {'[[]]'}
            </button>
          </Show>
          <span class="project-md-tool-sep" />
          <button type="button" class="project-md-tool-btn" title="Undo (⌘Z)" onClick={() => view && undo(view)}>
            ↶
          </button>
          <button type="button" class="project-md-tool-btn" title="Redo (⌘⇧Z)" onClick={() => view && redo(view)}>
            ↷
          </button>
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

      <ProjectSnippetPicker
        memory={props.memory}
        editor={() => view}
        relPath={props.relPath}
        readOnly={props.readOnly}
        documentTemplates={props.documentTemplates}
        position={templatePickerPos()}
        close={() => setTemplatePickerPos(undefined)}
      />
      <Show when={insertAiPos() !== undefined && !selectionState().text && !props.readOnly}>
        <div class="project-ai-selection-bar">
          <form
            class="project-ai-custom-form"
            onSubmit={(e) => {
              e.preventDefault();
              void triggerInlineAiRewrite(customInstruction());
            }}
          >
            <Icon name="sparkles" size="xs" />
            <input
              type="text"
              class="project-property-input"
              placeholder={t('desktop.projects.slashAiPlaceholder')}
              value={customInstruction()}
              onInput={(e) => setCustomInstruction(e.currentTarget.value)}
              autofocus
            />
            <button
              type="submit"
              class="project-neutral-cta"
              style={{ height: '24px', padding: '0 10px', 'font-size': '11.5px' }}
              disabled={!customInstruction().trim()}
            >
              {t('desktop.projects.aiInlineApply')}
            </button>
            <button
              type="button"
              class="icon-button"
              onClick={() => {
                setInsertAiPos(undefined);
                setCustomRewriteOpen(false);
              }}
            >
              <Icon name="close" size="xs" />
            </button>
          </form>
        </div>
      </Show>

      <Show when={selectionState().text && !props.compact}>
        <div class="project-ai-selection-bar">
          <Show when={props.memory && !props.readOnly && props.isMarkdown}>
            <button
              type="button"
              class="project-ghost-btn"
              onClick={() => {
                if (!view) return;
                const { from, to } = view.state.selection.main;
                if (to <= from) return;
                props.memory?.saveSnippet(view.state.sliceDoc(from, to));
                toast.success(t('desktop.projects.snippetSaved'));
                view.focus();
              }}
            >
              {t('desktop.projects.saveSnippet')}
            </button>
          </Show>
          <span class="project-conv-meta">{t('desktop.projects.aiSelectionHint')}</span>
          <Show when={!props.readOnly}>
            <button
              type="button"
              class="project-ghost-btn"
              onClick={() => void triggerInlineAiRewrite(t('desktop.projects.aiInlinePolishInstruction'))}
            >
              <Icon name="sparkles" size="xs" />
              <span>{t('desktop.projects.aiInlinePolish')}</span>
            </button>
            <button
              type="button"
              class="project-ghost-btn"
              onClick={() => void triggerInlineAiRewrite(t('desktop.projects.aiInlineConciseInstruction'))}
            >
              <span>{t('desktop.projects.aiInlineConcise')}</span>
            </button>
            <button type="button" class="project-ghost-btn" onClick={() => setCustomRewriteOpen((v) => !v)}>
              <span>{t('desktop.projects.aiInlineCustom')}</span>
            </button>
          </Show>
          <Show when={props.onAskAiSelection}>
            <button
              type="button"
              class="project-ghost-btn"
              onClick={() =>
                props.onAskAiSelection?.({
                  selectedText: selectionState().text,
                  promptPrefix: t('desktop.projects.aiAskSelectionPrompt'),
                })
              }
            >
              <span>{t('desktop.projects.aiAskSelection')}</span>
            </button>
            <button
              type="button"
              class="project-ghost-btn"
              onClick={() =>
                props.onAskAiSelection?.({
                  selectedText: selectionState().text,
                  promptPrefix: t('desktop.projects.aiFactCheckSelectionPrompt'),
                })
              }
            >
              <span>{t('desktop.projects.aiFactCheckSelection')}</span>
            </button>
          </Show>
          <Show when={customRewriteOpen() && !props.readOnly}>
            <form
              class="project-ai-custom-form"
              onSubmit={(e) => {
                e.preventDefault();
                void triggerInlineAiRewrite(customInstruction());
              }}
            >
              <input
                type="text"
                class="project-property-input"
                placeholder={t('desktop.projects.aiInlineCustomPlaceholder')}
                value={customInstruction()}
                onInput={(e) => setCustomInstruction(e.currentTarget.value)}
                autofocus
              />
              <button
                type="submit"
                class="project-neutral-cta"
                style={{ height: '24px', padding: '0 10px', 'font-size': '11.5px' }}
                disabled={!customInstruction().trim()}
              >
                {t('desktop.projects.aiInlineApply')}
              </button>
            </form>
          </Show>
        </div>
      </Show>

      <div ref={hostEl} class="project-cm-host" />

      <Show when={!props.compact && (docStats() || props.onToggleAutoSave)}>
        <div class="project-editor-statusbar">
          <div class="project-editor-status-left">
            <Show when={docStats()}>
              {(stats) => (
                <>
                  <span>{t('desktop.projects.statsWords', { count: stats().words })}</span>
                  <span>·</span>
                  <span>{t('desktop.projects.statsChars', { count: stats().chars })}</span>
                  <Show when={stats().readingMinutes > 0}>
                    <span>·</span>
                    <span>{t('desktop.projects.statsReadMin', { count: stats().readingMinutes })}</span>
                  </Show>
                </>
              )}
            </Show>
            <Show when={props.mode === 'source' || !props.isMarkdown}>
              <span>·</span>
              <span>
                Ln {cursorPos().line}, Col {cursorPos().col}
              </span>
            </Show>
          </div>
          <Show when={props.onToggleAutoSave && !props.readOnly}>
            <label class="project-autosave-toggle">
              <input
                type="checkbox"
                checked={Boolean(props.autoSaveEnabled)}
                onChange={(e) => props.onToggleAutoSave?.(e.currentTarget.checked)}
              />
              <span>
                {props.autoSaveStatus === 'saving'
                  ? t('desktop.projects.autoSaveSaving')
                  : props.autoSaveStatus === 'paused'
                    ? t('desktop.projects.autoSavePaused')
                    : t('desktop.projects.autoSaveLabel')}
              </span>
            </label>
          </Show>
        </div>
      </Show>
    </div>
  );
}
