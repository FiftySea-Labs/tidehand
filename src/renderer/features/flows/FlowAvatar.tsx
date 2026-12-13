import {
  type AvatarLiveState,
  type EntityAvatarConfig,
  type FlowAvatarHints,
  resolveFlowAvatar,
} from '@tidehand/avatar-kit';
import { EntityAvatar, type EntityAvatarSize } from '../../shared/avatar/EntityAvatar';

export function FlowAvatar(props: {
  flow: {
    id: string;
    name?: string;
    avatar?: EntityAvatarConfig;
    allowShell?: boolean;
    allowWebSearch?: boolean;
    executionMode?: string;
    edges?: readonly unknown[];
  };
  hints?: FlowAvatarHints;
  size?: EntityAvatarSize;
  state?: AvatarLiveState;
  alive?: boolean;
  ambientBreath?: boolean;
  hoverWake?: boolean;
  pokeable?: boolean;
  class?: string;
}) {
  return (
    <EntityAvatar
      entity="flow"
      config={resolveFlowAvatar(props.flow, props.hints)}
      name={props.flow.name}
      size={props.size ?? 'medium'}
      state={props.state}
      alive={props.alive}
      seed={props.flow.id}
      ambientBreath={props.ambientBreath}
      hoverWake={props.hoverWake}
      pokeable={props.pokeable}
      class={props.class}
    />
  );
}
