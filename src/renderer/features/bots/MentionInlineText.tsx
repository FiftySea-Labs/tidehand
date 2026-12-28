import { getFileVisualKind, splitMentionSegments, type MentionKind } from '@tidehand/composer-kit';
import { createMemo, For } from 'solid-js';
import { go, normalizeDesktopNavigationTarget } from '../../app/navigation';
import { mentionKindToDesktopIcon } from '../../shared/icons/web-brand-icons';
import { Icon } from '../../ui/icons';
import { ReferencedAvatar } from '../../shared/avatar/ReferencedAvatar';
import type { AttachmentMeta, Bot } from './live-types';

/**
 * Renders persisted message text with typed, clipboard-safe inline `@` reference chips
 * shared across 1:1 BOT chat and Multi-BOT Group chat.
 *
 * Uses `<span>` (never `<button>`) so copying a message into external editors
 * preserves every referenced file, attachment, BOT, skill, flow, and session name.
 */
export function MentionInlineText(props: {
  text: string;
  highlightAllBroadcast?: boolean;
  botsById?: ReadonlyMap<string, Bot>;
  attachments?: readonly AttachmentMeta[];
  onPreviewAttachment?: (att: AttachmentMeta) => void;
  onOpenLocalPath?: (path: string) => Promise<boolean> | boolean;
  onCopyPath?: (path: string) => void;
  onSelectSession?: (sessionId: string) => void;
}) {
  const segments = createMemo(() =>
    splitMentionSegments(props.text, { highlightAllBroadcast: props.highlightAllBroadcast }),
  );
  const attachmentsById = createMemo(() => new Map((props.attachments ?? []).map((att) => [att.id, att])));

  function copyFallback(id: string) {
    if (props.onCopyPath) {
      props.onCopyPath(id);
    } else {
      void navigator.clipboard?.writeText(id).catch(() => {});
    }
  }

  function handleChipClick(kind: MentionKind, id: string) {
    if ((kind === 'file' || kind === 'dir') && id) {
      const target = kind === 'dir' && !id.endsWith('/') ? `${id}/` : id;
      if (props.onOpenLocalPath) {
        void Promise.resolve(props.onOpenLocalPath(target))
          .then((opened) => {
            if (!opened) copyFallback(id);
          })
          .catch(() => copyFallback(id));
      } else {
        copyFallback(id);
      }
      return;
    }
    if (kind === 'attachment') {
      const att = attachmentsById().get(id);
      if (att && props.onPreviewAttachment) {
        props.onPreviewAttachment(att);
      }
      return;
    }
    if (kind === 'flow' && id) {
      const target = normalizeDesktopNavigationTarget(`flows/${id}`);
      if (target) go(target);
      return;
    }
    if (kind === 'bot' && id) {
      const target = normalizeDesktopNavigationTarget(`bots/${id}`);
      if (target) go(target);
      return;
    }
    if (kind === 'session' && id) {
      props.onSelectSession?.(id);
    }
  }

  return (
    <For each={segments()}>
      {(seg) => {
        if (seg.kind === 'text') return <>{seg.text}</>;
        const matchedAtt = seg.mentionKind === 'attachment' ? attachmentsById().get(seg.id) : undefined;
        const fileVisual =
          seg.mentionKind === 'attachment'
            ? getFileVisualKind({
                name: matchedAtt?.name ?? seg.label,
                mimeType: matchedAtt?.mimeType,
              })
            : seg.mentionKind === 'file'
              ? getFileVisualKind({
                  name: seg.id || seg.label,
                })
              : undefined;
        const iconName = mentionKindToDesktopIcon(seg.mentionKind, fileVisual);
        const interactive =
          seg.mentionKind === 'file' ||
          seg.mentionKind === 'dir' ||
          (seg.mentionKind === 'attachment' && Boolean(matchedAtt && props.onPreviewAttachment)) ||
          seg.mentionKind === 'flow' ||
          seg.mentionKind === 'bot' ||
          (seg.mentionKind === 'session' && Boolean(seg.id && props.onSelectSession));
        const tooltip =
          seg.mentionKind === 'file' || seg.mentionKind === 'dir'
            ? seg.id
            : seg.mentionKind === 'attachment' && matchedAtt
              ? matchedAtt.name
              : seg.label;

        return (
          <span
            class={[
              'mention-chip',
              `mention-chip-${seg.mentionKind}`,
              `is-${seg.mentionKind}`,
              fileVisual ? `is-file-${fileVisual}` : '',
              { 'is-interactive': interactive },
            ]}
            data-mention-kind={seg.mentionKind}
            data-file-visual={fileVisual}
            role={interactive ? 'link' : undefined}
            tabindex={interactive ? 0 : undefined}
            title={tooltip}
            onClick={interactive ? () => handleChipClick(seg.mentionKind, seg.id) : undefined}
            onKeyDown={
              interactive
                ? (e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleChipClick(seg.mentionKind, seg.id);
                    }
                  }
                : undefined
            }
          >
            {seg.mentionKind === 'bot' || seg.mentionKind === 'flow' ? (
              <span class="mention-chip-avatar" aria-hidden="true">
                <ReferencedAvatar
                  entity={seg.mentionKind}
                  id={seg.id}
                  name={seg.label}
                  bot={props.botsById?.get(seg.id)}
                  size="mini"
                />
              </span>
            ) : (
              <Icon name={iconName} size="xs" />
            )}
            <span class="mention-chip-label">{seg.text}</span>
          </span>
        );
      }}
    </For>
  );
}
