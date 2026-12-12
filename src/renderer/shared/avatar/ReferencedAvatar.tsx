import {
  type AvatarEntityKind,
  type EntityAvatarConfig,
  resolveBotAvatar,
  resolveFlowAvatar,
} from '@tidehand/avatar-kit';
import { useEntityActions } from '../../app/EntityActionsContext';
import { EntityAvatar } from './EntityAvatar';

/** Resolve references against the current workspace without creating per-message host queries. */
export function ReferencedAvatar(props: {
  entity: AvatarEntityKind;
  id: string;
  name?: string;
  bot?: { id: string; name?: string; avatar?: EntityAvatarConfig };
  size: 'mini' | 'small';
}) {
  const roster = useEntityActions();
  const record = () =>
    props.entity === 'bot'
      ? (props.bot ?? roster?.bots().find((item) => item.id === props.id))
      : roster?.flows().find((item) => item.id === props.id);
  const config = () => {
    const source = record() ?? { id: props.id };
    return props.entity === 'bot' ? resolveBotAvatar(source) : resolveFlowAvatar(source);
  };
  return <EntityAvatar entity={props.entity} config={config()} name={record()?.name ?? props.name} size={props.size} />;
}
