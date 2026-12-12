import type { MobileBotSummary } from '../../features/bots/botChatStore';
import type { MobileGroupChat } from '../../features/groups/groupChatStore';
import { resolveMobileGroupAvatarState } from '../../features/groups/mobileListPresentation';
import { MobileGroupAvatar } from '../EntityAvatar';
import { useHeaderActivity } from './useHeaderActivity';

/** Isolates header activity subscription from the full GroupChat screen render tree. */
export function GroupHeaderAvatar(props: { groupChat: MobileGroupChat; members: readonly MobileBotSummary[] }) {
  const activity = useHeaderActivity('group', props.groupChat.id);
  return (
    <MobileGroupAvatar
      members={props.members}
      fallbackId={props.groupChat.id}
      fallbackName={props.groupChat.name}
      size={26}
      state={resolveMobileGroupAvatarState({ ...activity, groupChat: props.groupChat })}
    />
  );
}
