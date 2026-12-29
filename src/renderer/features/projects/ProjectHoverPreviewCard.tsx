import { Show } from 'solid-js';

export interface WikiLinkHoverPreviewState {
  target: string;
  title: string;
  relPath: string;
  excerpt: string;
  x: number;
  y: number;
}

export function ProjectHoverPreviewCard(props: {
  preview?: WikiLinkHoverPreviewState;
  onOpen: (relPath: string) => void;
  onKeepOpen?: () => void;
  onDismiss: () => void;
}) {
  return (
    <Show when={props.preview}>
      {(p) => (
        <div
          class="project-hover-preview-card"
          style={{
            left: `${Math.min(window.innerWidth - 340, Math.max(12, p().x))}px`,
            top: `${Math.min(window.innerHeight - 220, Math.max(12, p().y + 16))}px`,
          }}
          onMouseEnter={props.onKeepOpen}
          onMouseLeave={props.onDismiss}
          onClick={() => {
            props.onOpen(p().relPath);
            props.onDismiss();
          }}
        >
          <div class="project-hover-preview-head">
            <span class="project-hover-preview-title">{p().title}</span>
            <span class="project-hover-preview-path">{p().relPath}</span>
          </div>
          <div class="project-hover-preview-body">{p().excerpt}</div>
        </div>
      )}
    </Show>
  );
}
