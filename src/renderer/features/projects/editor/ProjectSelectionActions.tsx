import type { EditorView } from '@codemirror/view';
import { createSignal, onSettled } from 'solid-js';
import type { DocumentMemory } from '../projectDocumentState';
import { ProjectBlocks, selectionTable } from './ProjectBlocks';
import { ProjectSnippetSave } from './ProjectHostSnippets';
import { ProjectSelectionWorkflows } from './ProjectSelectionWorkflows';
import { ProjectTransferActions } from './ProjectTransferDialog';

export { selectionTable };

export interface RegisteredSelectionWorkflows {
  canExtract: () => boolean;
  canAppendDaily: () => boolean;
  canTransfer: () => boolean;
  extract: () => void;
  appendDaily: () => void;
  appendToDoc: () => void;
  moveToDoc: () => void;
  openBlocks: () => void;
  saveSnippet: () => void;
}

export function ProjectSelectionActions(props: {
  projectId: string;
  relPath: string;
  editor: () => EditorView | undefined;
  text: string;
  memory?: DocumentMemory;
  headless?: boolean;
  register?: (workflows?: RegisteredSelectionWorkflows) => void;
}) {
  const [selHandlers, setSelHandlers] = createSignal<{
    canExtract: () => boolean;
    canAppendDaily: () => boolean;
    extract: () => void;
    appendDaily: () => void;
  }>();
  const [transferHandlers, setTransferHandlers] = createSignal<{
    canTransfer: () => boolean;
    appendToDoc: () => void;
    moveToDoc: () => void;
  }>();
  const [openBlocksFn, setOpenBlocksFn] = createSignal<(() => void) | undefined>();
  const [saveSnippetFn, setSaveSnippetFn] = createSignal<(() => void) | undefined>();

  onSettled(() => {
    props.register?.({
      canExtract: () => Boolean(selHandlers()?.canExtract()),
      canAppendDaily: () => Boolean(selHandlers()?.canAppendDaily()),
      canTransfer: () => Boolean(transferHandlers()?.canTransfer()),
      extract: () => selHandlers()?.extract(),
      appendDaily: () => selHandlers()?.appendDaily(),
      appendToDoc: () => transferHandlers()?.appendToDoc(),
      moveToDoc: () => transferHandlers()?.moveToDoc(),
      openBlocks: () => openBlocksFn()?.(),
      saveSnippet: () => saveSnippetFn()?.(),
    });
    return () => props.register?.(undefined);
  });

  return (
    <>
      <ProjectSelectionWorkflows
        editor={props.editor}
        projectId={props.projectId}
        relPath={props.relPath}
        headless={props.headless}
        register={setSelHandlers}
      />
      <ProjectTransferActions {...props} headless={props.headless} register={setTransferHandlers} />
      <ProjectBlocks editor={props.editor} headless={props.headless} register={(fn) => setOpenBlocksFn(() => fn)} />
      <ProjectSnippetSave
        projectId={props.projectId}
        relPath={props.relPath}
        editor={props.editor}
        memory={props.memory}
        headless={props.headless}
        register={(fn) => setSaveSnippetFn(() => fn)}
      />
    </>
  );
}
