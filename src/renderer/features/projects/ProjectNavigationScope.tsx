import type { JSX } from '@solidjs/web';
import { Show, type ParentProps } from 'solid-js';
import { createDirectoryShortcuts, DirectoryContext } from './project-directory-shortcuts';

type ScopeProps = ParentProps<{ projectId: string; revision: number }>;

function ProjectDirectories(props: ScopeProps) {
  const state = createDirectoryShortcuts(
    () => props.projectId,
    () => props.revision,
  );
  return <DirectoryContext value={state}>{props.children}</DirectoryContext>;
}

export function ProjectNavigationScope(props: ScopeProps & { when: boolean; fallback: JSX.Element }) {
  return (
    <Show when={props.when} fallback={props.fallback}>
      <ProjectDirectories projectId={props.projectId} revision={props.revision}>
        {props.children}
      </ProjectDirectories>
    </Show>
  );
}
