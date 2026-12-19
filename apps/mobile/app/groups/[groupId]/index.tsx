import { useLocalSearchParams } from 'expo-router';
import { useSplitDetailRoot } from '../../../src/components/AdaptiveTabletShell';
import { EmbeddedGroupChatView } from '../../../src/features/groups/EmbeddedGroupChatView';

export default function GroupChatScreen() {
  useSplitDetailRoot();
  const { groupId, sessionId } = useLocalSearchParams<{ groupId: string; sessionId?: string }>();

  return <EmbeddedGroupChatView groupId={groupId ?? ''} sessionId={sessionId} embedded={false} />;
}
