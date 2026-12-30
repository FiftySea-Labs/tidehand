import { ProjectSelectionWorkflows } from './ProjectSelectionWorkflows';
import { ProjectTransferActions } from './ProjectTransferDialog';
import { ProjectBlocks } from './ProjectBlocks';
export { selectionTable } from './ProjectBlocks';
import type { EditorView } from '@codemirror/view';

import { ProjectSnippetSave } from './ProjectHostSnippets';
import type { DocumentMemory } from '../projectDocumentState';

export function ProjectSelectionActions(props: {
  projectId: string;
  relPath: string;
  editor: () => EditorView | undefined;
  text: string;
  memory: DocumentMemory;
}) {
  return (
    <>
      <ProjectSelectionWorkflows editor={props.editor} projectId={props.projectId} relPath={props.relPath} />
      <ProjectTransferActions {...props} />
      <ProjectBlocks editor={props.editor} />
      <ProjectSnippetSave
        projectId={props.projectId}
        relPath={props.relPath}
        editor={props.editor}
        memory={props.memory}
      />
    </>
  );
}
