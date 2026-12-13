import type { MobileBotSummary } from '../../features/bots/botChatStore';
import { resolveMobileBotAvatarState } from '../../features/groups/mobileListPresentation';
import { MobileBotAvatar } from '../EntityAvatar';
import { useHeaderActivity } from './useHeaderActivity';

/** Session events can arrive before the next roster refresh. Keep blocking states visible in the header. */
export function BotHeaderAvatar(props: { bot: MobileBotSummary; running: boolean; waiting: boolean; failed: boolean }) {
  const activity = useHeaderActivity('bot', props.bot.id);
  const pose = resolveMobileBotAvatarState({
    ...activity,
    bot: props.bot,
    isStreamingActive: props.running,
  });
  const state =
    pose === 'offline' ? 'offline' : props.waiting || pose === 'waiting' ? 'waiting' : props.failed ? 'error' : pose;
  return <MobileBotAvatar bot={props.bot} size={26} state={state} hero />;
}
