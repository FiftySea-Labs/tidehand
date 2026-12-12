import { useFlowStore, useRosterStore } from '../../stores/remoteStores';
import { MobileBotAvatar, MobileFlowAvatar, MobileGroupAvatar } from '../EntityAvatar';

type Reference = { id: string; size: number };

/** Stable, non-animated references for mentions, search hits, and historical messages. */
export function AvatarReference({ kind, id, size }: Reference & { kind: 'bot' | 'group_chat' | 'flow' }) {
  if (kind === 'group_chat') return <GroupReference id={id} size={size} />;
  if (kind === 'flow') return <FlowReference id={id} size={size} />;
  return <BotReference id={id} size={size} />;
}

function BotReference({ id, size }: Reference) {
  const bot = useRosterStore((state) => state.bots.find((item) => item.id === id));
  return <MobileBotAvatar bot={bot ?? { id }} size={size} />;
}

function FlowReference({ id, size }: Reference) {
  const flow = useFlowStore((state) => state.flows.find((item) => item.id === id));
  return <MobileFlowAvatar flow={flow ?? { id }} size={size} />;
}

function GroupReference({ id, size }: Reference) {
  const group = useRosterStore((state) => state.groupChats.find((item) => item.id === id));
  const bots = useRosterStore((state) => state.bots);
  const members = (group?.memberBotIds ?? [])
    .slice(0, 4)
    .map((key) => bots.find((item) => item.id === key) ?? { id: key });
  return <MobileGroupAvatar members={members} fallbackId={id} fallbackName={group?.name ?? ''} size={size} />;
}
