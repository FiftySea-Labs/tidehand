import type { Completion, CompletionSource } from '@codemirror/autocomplete';
import type { EditorView } from '@codemirror/view';
import { rankWritingModules } from '@tidehand/composer-kit';
import {
  buildEffectiveAclSignature,
  PROJECT_SNIPPETS_CAPABILITY,
  type ProjectSnippet,
} from '@tidehand/remote-protocol';
import { onCleanup } from 'solid-js';
import type { ProjectDocumentTemplate } from '../../../../shared/projects';
import { invoke } from '../../../app/host';
import { useRemoteContext } from '../../../app/remote-context';
import { usePreferences } from '../../../i18n/preferences';
import { matchPinyinHighlights, preloadPinyinMatcher } from '../../settings/search/pinyin';
import { requestTree } from '../project-directory-shortcuts';
import type { DocumentMemory } from '../projectDocumentState';
import { localizedTemplateLabel, newEntryDirectory } from '../project-entry-navigation';
import { renderInlineTemplateBody } from './editorHelpers';
import { createModuleInsert } from './WritingModuleInsert';
import { matchWritingSlash } from './slashCommandExtension';

type Candidate = ProjectSnippet & { origin: string; template?: ProjectDocumentTemplate };
export function createWritingSlash(props: {
  projectId: string;
  relPath: string;
  memory?: DocumentMemory;
  readOnly?: boolean;
  documentTemplates?: readonly ProjectDocumentTemplate[];
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const insertion = createModuleInsert();
  const scope = () =>
    JSON.stringify([
      remote.activeHost()?.hostId,
      buildEffectiveAclSignature(remote.activeHost()?.effectiveAcl),
      props.projectId,
      props.relPath,
      props.readOnly,
    ]);
  let cache: { key: string; rows?: ProjectSnippet[]; pending?: Promise<void> } | undefined;
  const clear = () => {
    cache = undefined;
  };
  window.addEventListener('tidehand:snippet-change', clear);
  onCleanup(() => {
    window.removeEventListener('tidehand:snippet-change', clear);
    clear();
  });
  const load = (key: string) => {
    if (remote.isRemote() && !remote.activeHost()?.capabilities?.includes(PROJECT_SNIPPETS_CAPABILITY)) return;
    if (cache?.key === key) return cache;
    const entry: NonNullable<typeof cache> = { key };
    cache = entry;
    entry.pending = invoke<{ snippets: ProjectSnippet[] }>('projects.snippets.list', { projectId: props.projectId })
      .then(({ snippets }) => {
        if (scope() === key && cache === entry) entry.rows = snippets;
      })
      .catch(() => {
        if (cache === entry) entry.rows = [];
      });
    return entry;
  };
  function useItem(editor: EditorView, item: ProjectSnippet, from: number, to: number, done?: () => void) {
    const key = scope();
    insertion.insert({
      editor,
      from,
      to,
      item,
      relPath: props.relPath,
      projectId: props.projectId,
      current: () => key === scope() && !props.readOnly,
      done: () => {
        props.memory?.usedModule(item.id);
        done?.();
      },
    });
  }
  function createDocument(template: ProjectDocumentTemplate) {
    requestTree({
      projectId: props.projectId,
      path: template.defaultDir ?? newEntryDirectory({ kind: 'file', relPath: props.relPath }),
      action: 'new',
      templateId: template.id,
    });
  }
  const source: CompletionSource = (context) => {
    const match = matchWritingSlash(context);
    if (!match || props.readOnly) return null;
    const key = scope();
    const entry = load(key);
    const ready = preloadPinyinMatcher();
    const { from, query } = match;
    const local: Candidate[] = [
      ...(props.memory?.modules() ?? []).map((item) => ({ ...item, origin: t('desktop.projects.snippetWindow') })),
      ...(props.documentTemplates ?? []).map((template) => {
        const name = localizedTemplateLabel(t, template);
        const body = renderInlineTemplateBody(
          template,
          new Date(),
          props.relPath
            .split('/')
            .pop()
            ?.replace(/\.(md|markdown)$/i, '') ?? '',
        );
        return {
          name,
          id: 'template:' + template.id,
          text: body,
          updatedAt: 0,
          template,
          origin: t(body ? 'desktop.projects.slashTemplate' : 'desktop.projects.moduleCreate'),
        };
      }),
    ];
    function result() {
      if (context.aborted || scope() !== key || cache !== entry) return null;
      const candidates = [
        ...local,
        ...(entry?.rows ?? []).map((item) => ({ ...item, origin: t('desktop.projects.snippetLibrary') })),
      ];
      const options: Completion[] = rankWritingModules<Candidate>(
        candidates,
        query,
        props.memory?.recentModules(),
        (name) => (matchPinyinHighlights(name, query) ? query : ''),
      ).map((item) => ({
        label: '/' + item.name,
        detail:
          item.origin +
          ' · ' +
          (item.text || item.template?.fileNameTemplate || '').trim().split('\n', 1)[0]!.slice(0, 56),
        type: 'text',
        apply: (view, _option, start, end) => {
          if (
            view.composing ||
            view.state.readOnly ||
            scope() !== key ||
            cache !== entry ||
            view.state.sliceDoc(start, end) !== match!.raw
          )
            return;
          if (item.template && !item.text) {
            createDocument(item.template);
            return;
          }
          useItem(view, item, start, end);
        },
      }));
      return options.length ? { from, options, filter: false } : null;
    }
    // Freeze visible candidates for a query. Late responses can fill an empty list or the next query.
    return result() ?? Promise.all([entry?.pending, ready]).then(result);
  };
  function detail(id: string, fallback: string) {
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
    const detail = map[id] ?? fallback;
    if (id === 'meeting' || id === 'excerpt') return detail + ' · ' + t('desktop.projects.moduleBuiltIn');
    return detail;
  }
  return { source, useItem, createDocument, detail, Prompt: insertion.Prompt };
}
