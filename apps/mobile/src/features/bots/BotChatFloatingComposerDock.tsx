import { KeyboardStickyView } from 'react-native-keyboard-controller';
import { formatEffortLabel, type MobileEffortLevel } from './modelSelection';
import { resolveMobileContextGauge } from './bot-inspector-helpers';
import { BotChatFloatingComposerBody, type BotChatFloatingComposerBodyProps } from './BotChatFloatingComposerBody';
import { botChatScreenStyles as styles } from './botChatScreenStyles';

export interface BotChatFloatingComposerDockProps
  extends Omit<BotChatFloatingComposerBodyProps, 'maxWidth' | 'composerModelLabel' | 'composerCtxPct'> {
  visible: boolean;
  anyModalOpen: boolean;
  embedded: boolean;
  bottomInset: number;
  isWide: boolean;
  horizontalPadding: number;
  readingMaxWidth: number;
  resolvedModelLabel: string;
  resolvedModelEffort: MobileEffortLevel;
  onDockHeightChange: (height: number) => void;
}

/**
 * Keyboard-sticky floating composer dock wrapper shared by standalone BOT chat screens
 * and embedded Project BOT chat panes across iPhone and iPad split layouts.
 */
export function BotChatFloatingComposerDock(props: BotChatFloatingComposerDockProps) {
  const {
    visible,
    anyModalOpen,
    embedded,
    bottomInset,
    isWide,
    horizontalPadding,
    readingMaxWidth,
    resolvedModelLabel,
    resolvedModelEffort,
    onDockHeightChange,
    ...bodyProps
  } = props;
  if (!visible) return null;

  const shortEffort = formatEffortLabel(resolvedModelEffort, bodyProps.language, true);
  const composerModelLabel = shortEffort ? `${resolvedModelLabel} · ${shortEffort}` : resolvedModelLabel;
  const composerCtxPct = resolveMobileContextGauge(bodyProps.sessionContextSnap).percent;

  return (
    <KeyboardStickyView
      enabled={!anyModalOpen}
      offset={{ closed: 0, opened: Math.max(bottomInset - 10, 0) }}
      onLayout={(event) => {
        const h = Math.round(event.nativeEvent.layout.height);
        if (h > 0) onDockHeightChange(h);
      }}
      style={[
        styles.composerDock,
        {
          bottom: embedded ? Math.max(bottomInset, 8) : Math.max(bottomInset - 2, 12),
          left: 0,
          right: 0,
          paddingHorizontal: embedded ? 12 : isWide ? horizontalPadding : 16,
          alignItems: 'center',
        },
      ]}
    >
      <BotChatFloatingComposerBody
        {...bodyProps}
        maxWidth={embedded ? undefined : isWide ? readingMaxWidth : undefined}
        composerModelLabel={composerModelLabel}
        composerCtxPct={composerCtxPct}
      />
    </KeyboardStickyView>
  );
}
