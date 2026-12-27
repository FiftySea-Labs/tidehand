import type { ConversationRuntimeState } from '@tidehand/composer-kit';

export type SessionStateIndicatorSpec =
  | { kind: 'none' }
  | { kind: 'icon'; icon: 'alertCircle' | 'edit'; tone: 'danger' | 'muted'; size: number }
  | { kind: 'running'; pulse: boolean }
  | { kind: 'dot'; tone: 'warning' | 'success' };

/**
 * Pure visual contract for the 6-state conversation list indicator on Mobile:
 * - `error`       -> semantic danger `alertCircle` icon (distinct shape + color)
 * - `running`     -> accent dot with translucent halo ring (pulsing unless `reduceMotion`)
 * - `awaiting`    -> warning dot
 * - `unread_done` -> success dot
 * - `draft`       -> muted `edit` icon
 * - `idle`        -> none
 */
export function resolveSessionStateIndicatorSpec(
  state: ConversationRuntimeState,
  reduceMotion: boolean,
): SessionStateIndicatorSpec {
  switch (state) {
    case 'error':
      return { kind: 'icon', icon: 'alertCircle', tone: 'danger', size: 14 };
    case 'draft':
      return { kind: 'icon', icon: 'edit', tone: 'muted', size: 13 };
    case 'running':
      return { kind: 'running', pulse: !reduceMotion };
    case 'awaiting':
      return { kind: 'dot', tone: 'warning' };
    case 'unread_done':
      return { kind: 'dot', tone: 'success' };
    default:
      return { kind: 'none' };
  }
}
