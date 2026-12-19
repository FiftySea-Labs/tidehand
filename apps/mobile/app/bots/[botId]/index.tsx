import { useLocalSearchParams } from 'expo-router';
import { useSplitDetailRoot } from '../../../src/components/AdaptiveTabletShell';
import { EmbeddedBotChatView } from '../../../src/features/bots/EmbeddedBotChatView';

export default function BotChatScreen() {
  useSplitDetailRoot();
  const {
    botId,
    sessionId,
    send,
    mode,
    openFiles,
    inspector: inspectorParam,
  } = useLocalSearchParams<{
    botId: string;
    sessionId?: string;
    send?: string;
    mode?: string;
    openFiles?: string;
    inspector?: string;
  }>();

  return (
    <EmbeddedBotChatView
      botId={botId ?? ''}
      sessionId={sessionId}
      initialSend={send}
      devMode={mode}
      openFilesParam={openFiles}
      inspectorParam={inspectorParam}
      embedded={false}
    />
  );
}
