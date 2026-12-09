import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import { MOBILE_EASE_OUT, MOBILE_MOTION } from '../theme/motion';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';
import { StreamingIndicator } from './StreamingIndicator';

export interface RunActivityStep {
  id: string;
  title: string;
  status: string;
  summary?: string;
}

export interface RunActivityStepNote {
  id: string;
  text: string;
  createdAt: number;
  afterStepCount: number;
}

type MobileStepTimelineEntry =
  | { kind: 'note'; id: string; text: string }
  | { kind: 'step'; id: string; step: RunActivityStep };

function interleaveMobileStepsAndNotes(
  steps: readonly RunActivityStep[],
  notes: readonly RunActivityStepNote[],
  stepOffset = 0,
): MobileStepTimelineEntry[] {
  if (notes.length === 0) {
    return steps.map((step) => ({ kind: 'step', id: `step:${step.id}`, step }));
  }
  const sorted = [...notes].sort((a, b) => a.afterStepCount - b.afterStepCount || a.createdAt - b.createdAt);
  const out: MobileStepTimelineEntry[] = [];
  let noteIdx = 0;
  for (let i = 0; i < steps.length; i += 1) {
    while (noteIdx < sorted.length && sorted[noteIdx]!.afterStepCount <= stepOffset + i) {
      const n = sorted[noteIdx++]!;
      const text = n.text.trim();
      if (text) out.push({ kind: 'note', id: `note:${n.id}`, text });
    }
    const step = steps[i]!;
    out.push({ kind: 'step', id: `step:${step.id}`, step });
  }
  while (noteIdx < sorted.length) {
    const n = sorted[noteIdx++]!;
    const text = n.text.trim();
    if (text) out.push({ kind: 'note', id: `note:${n.id}`, text });
  }
  return out;
}

/**
 * Collapsible reasoning & tool-step activity panel for active & completed BOT/Flow runs.
 * Automatically opens a compact rolling reasoning viewport (`120pt`) while actively thinking
 * before final text arrives, pauses auto-follow immediately on user scroll-up with a floating
 * `↓ Latest` pill, and collapses smoothly once final answer text starts streaming.
 */
export const RunActivityPanel = React.memo(function RunActivityPanel(props: {
  language: MobileLanguage;
  reasoningText?: string;
  steps: readonly RunActivityStep[];
  stepNotes?: readonly RunActivityStepNote[];
  /** Number of omitted earlier steps preceding `steps[0]` when a long run's inline window is truncated. */
  stepOffset?: number;
  active?: boolean;
  hasFinalText?: boolean;
  runId?: string;
}) {
  const { theme } = useMobileTheme();
  const [userOverride, setUserOverride] = useState<'auto' | 'expanded' | 'collapsed'>('auto');
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const [hasOverflow, setHasOverflow] = useState(false);
  const scrollRef = useRef<ScrollView | null>(null);
  const viewportHeightRef = useRef(0);
  const trimmedReasoning = props.reasoningText?.trim() ?? '';
  const hasReasoning = trimmedReasoning.length > 0;
  const hasSteps = props.steps.length > 0;
  const stepNotes = props.stepNotes ?? [];
  const hasStepNotes = stepNotes.length > 0;
  const timeline = interleaveMobileStepsAndNotes(props.steps, stepNotes, Math.max(0, props.stepOffset ?? 0));
  const isLiveThinking = Boolean(props.active) && hasReasoning && !props.hasFinalText;

  const expanded = userOverride === 'expanded' ? true : userOverride === 'collapsed' ? false : isLiveThinking;
  const chevronDeg = useSharedValue(expanded ? 90 : 0);
  const prevRunIdRef = useRef<string | undefined>(props.runId);

  // Reset manual override only when switching away from a previous defined run ID.
  useEffect(() => {
    const prev = prevRunIdRef.current;
    if (prev === props.runId) return;
    prevRunIdRef.current = props.runId;
    if (prev === undefined) return;
    setUserOverride('auto');
    setPinnedToBottom(true);
  }, [props.runId]);

  useEffect(() => {
    const target = expanded ? 90 : 0;
    if (theme.reduceMotion) {
      chevronDeg.value = target;
    } else {
      chevronDeg.value = withTiming(target, {
        duration: MOBILE_MOTION.base,
        easing: MOBILE_EASE_OUT,
      });
    }
  }, [chevronDeg, expanded, theme.reduceMotion]);

  const chevronStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${chevronDeg.value}deg` }],
  }));

  const handleReasoningScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    const distance = contentSize.height - contentOffset.y - layoutMeasurement.height;
    setHasOverflow(contentSize.height > layoutMeasurement.height + 6);
    if (distance > 32) {
      setPinnedToBottom(false);
    } else if (distance <= 14) {
      setPinnedToBottom(true);
    }
  }, []);

  const handleReasoningContentSize = useCallback(
    (_w: number, h: number) => {
      const overflow = viewportHeightRef.current > 0 && h > viewportHeightRef.current + 6;
      setHasOverflow(overflow);
      if (isLiveThinking && pinnedToBottom) {
        scrollRef.current?.scrollToEnd({ animated: false });
      }
    },
    [isLiveThinking, pinnedToBottom],
  );

  const jumpToLatest = useCallback(() => {
    setPinnedToBottom(true);
    scrollRef.current?.scrollToEnd({ animated: !theme.reduceMotion });
  }, [theme.reduceMotion]);

  if (!hasReasoning && !hasSteps && !hasStepNotes) return null;

  const summaryLabel = hasSteps
    ? `${translateMobile(props.language, 'chatToolSteps')} (${props.steps.length})`
    : translateMobile(props.language, 'chatThinking');

  return (
    <View style={styles.wrap}>
      <Pressable
        onPress={() => setUserOverride(expanded ? 'collapsed' : 'expanded')}
        style={styles.header}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
      >
        <View style={styles.headerLeft}>
          <Animated.View style={chevronStyle}>
            <Reicon name="chevronRight" color={theme.colors.muted} size={13} boxSize={16} />
          </Animated.View>
          {props.active ? (
            <StreamingIndicator compact label={summaryLabel} />
          ) : (
            <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontWeight: '500' }}>{summaryLabel}</Text>
          )}
        </View>
      </Pressable>

      {expanded ? (
        <View style={[styles.body, { borderLeftColor: theme.colors.border }]}>
          {hasReasoning ? (
            <View style={styles.reasoningBoxWrap}>
              <ScrollView
                ref={scrollRef}
                nestedScrollEnabled
                showsVerticalScrollIndicator={false}
                onLayout={(e) => {
                  viewportHeightRef.current = e.nativeEvent.layout.height;
                }}
                onContentSizeChange={handleReasoningContentSize}
                onScroll={handleReasoningScroll}
                scrollEventThrottle={32}
                style={{ maxHeight: isLiveThinking ? 120 : 280 }}
              >
                <Text style={{ color: theme.colors.muted, fontSize: 13, lineHeight: 20 }}>{trimmedReasoning}</Text>
              </ScrollView>

              {isLiveThinking && !pinnedToBottom && hasOverflow ? (
                <Pressable
                  onPress={jumpToLatest}
                  style={[
                    styles.latestPill,
                    {
                      backgroundColor: theme.colors.surface,
                      borderColor: theme.colors.border,
                    },
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel={tMobile(props.language, 'mobile.base.thinkingLatest')}
                >
                  <Reicon name="chevronDown" color={theme.colors.text} size={12} boxSize={14} />
                  <Text style={{ color: theme.colors.text, fontSize: 11.5, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.base.thinkingLatest')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {timeline.map((entry) => {
            if (entry.kind === 'note') {
              return (
                <Text key={entry.id} style={{ color: theme.colors.muted, fontSize: 12.5, lineHeight: 19 }}>
                  {entry.text}
                </Text>
              );
            }
            const step = entry.step;
            const done = step.status === 'succeeded' || step.status === 'completed' || step.status === 'confirmed';
            const failed = step.status === 'failed' || step.status === 'error';
            return (
              <View key={entry.id} style={styles.stepRow}>
                <View
                  style={[
                    styles.dot,
                    {
                      backgroundColor: failed ? theme.colors.danger : done ? theme.colors.success : theme.colors.accent,
                    },
                  ]}
                />
                <View style={{ flex: 1 }}>
                  <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '500' }}>{step.title}</Text>
                  {step.summary ? (
                    <Text style={{ color: theme.colors.muted, fontSize: 12, marginTop: 2 }} numberOfLines={3}>
                      {step.summary}
                    </Text>
                  ) : null}
                </View>
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  wrap: {
    gap: 4,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 4,
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  body: {
    borderLeftWidth: 1.5,
    marginLeft: 7,
    paddingLeft: 12,
    paddingVertical: 4,
    gap: 8,
  },
  reasoningBoxWrap: {
    position: 'relative',
  },
  latestPill: {
    position: 'absolute',
    right: 4,
    bottom: 4,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  stepRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    marginTop: 6,
  },
});
