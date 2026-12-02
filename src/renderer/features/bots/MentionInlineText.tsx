import { splitMentionSegments, type MentionKind } from '@tidehand/composer-kit';
import { createMemo, For } from 'solid-js';
import { Icon, type IconName } from '../../ui/icons';

function chipIcon(kind: MentionKind): IconName | undefined {
  if (kind === 'file') return 'file';
  if (kind === 'dir') return 'folder';
  if (kind === 'skill') return 'sparkles';
  if (kind === 'flow') return 'checklist';
  if (kind === 'session') return 'history';
  return undefined;
}

/**
 * Renders persisted user message text with typed inline `@` mention chips
 * shared across 1:1 BOT chat and Multi-BOT Group chat.
 */
export function MentionInlineText(props: { text: string; highlightAllBroadcast?: boolean }) {
  const segments = createMemo(() =>
    splitMentionSegments(props.text, { highlightAllBroadcast: props.highlightAllBroadcast }),
  );

  return (
    <>
      <For each={segments()}>
        {(seg) => {
          if (seg.kind === 'text') return <>{seg.text}</>;
          const icon = chipIcon(seg.mentionKind);
          return (
            <span class={['mention-chip', `mention-chip-${seg.mentionKind}`]} data-mention-kind={seg.mentionKind}>
              {icon ? <Icon name={icon} /> : null}
              <span>{seg.text}</span>
            </span>
          );
        }}
      </For>
    </>
  );
}
