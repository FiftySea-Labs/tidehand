import { useCallback, useEffect, useRef, useState } from 'react';
import { useIsFocused } from '@react-navigation/native';
import {
  AccessibilityInfo,
  AppState,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  FadeIn,
  FadeInLeft,
  FadeInRight,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { ClaspTideMark } from '../../../components/ClaspTideMark';
import { Reicon } from '../../../components/Reicon';
import { useMeasuredViewport } from '../../../components/useMeasuredViewport';
import { computeAdaptiveLayout } from '../../../theme/adaptiveLayout';
import { tMobile, translateMobile, type MobileLanguage } from '../../../i18n';
import { MOBILE_EASE_OUT, MOBILE_MOTION } from '../../../theme/motion';
import { useMobileTheme } from '../../../theme/ThemeProvider';
import { VoyageArt } from './art/VoyageArt';
import { pageCopy, pages, resolveVoyageSwipeStep, transition, type Tour, type TourEvent } from './model';

interface Props {
  tour: Tour;
  language: MobileLanguage;
  active: boolean;
  error: string | null;
  direct: boolean;
  backToDemo: boolean;
  onChange: (next: Tour) => void;
  onBack: () => void;
  onDemo: () => void;
  onOpen: (sheet: 'scan' | 'code' | 'help' | 'language') => void;
}

export function Voyage({ tour, language, active, error, direct, backToDemo, onChange, onBack, onDemo, onOpen }: Props) {
  const { theme } = useMobileTheme();
  const { colors: c, typography: f, reduceMotion } = theme;
  const { viewport, onLayout } = useMeasuredViewport();
  const { width, height, isWide, isDesktopWide, isShortViewport } = computeAdaptiveLayout(
    viewport.width,
    viewport.height,
  );
  const wide = isDesktopWide && !isShortViewport;
  const { fontScale } = useWindowDimensions();
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  const focused = useIsFocused();
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => setForeground(state === 'active'));
    return () => sub.remove();
  }, []);
  const [reverse, setReverse] = useState(false);
  const { page, decision } = tour;
  const pairing = page === 'pair';
  const approving = page === 'decision';
  const index = pages.indexOf(page);
  const copy = pageCopy(tour, isWide);
  const change = useCallback(
    (event: TourEvent) => {
      const next = transition(tour, event);
      if (next === tour) return;
      setReverse(pages.indexOf(next.page) < index);
      onChange(next);
    },
    [index, onChange, tour],
  );
  const step = useCallback((by: 1 | -1) => change({ type: 'step', by }), [change]);
  const offset = useSharedValue(0);
  const swipe = Gesture.Pan()
    .enabled(!direct && active)
    .activeOffsetX([-16, 16])
    .failOffsetY([-16, 16])
    .onUpdate((e) => {
      if (!reduceMotion) offset.value = Math.max(-56, Math.min(56, e.translationX * 0.32));
    })
    .onEnd((e, success) => {
      const dir = resolveVoyageSwipeStep(e, width, success);
      if (dir) runOnJS(step)(dir);
    })
    .onFinalize(() => {
      offset.value = withTiming(0, { duration: reduceMotion ? 0 : MOBILE_MOTION.fast });
    });
  const drag = useAnimatedStyle(() => ({ transform: [{ translateX: offset.value }] }));
  const available = height;
  const short = available < 675;
  const artWidth = wide ? Math.round(width * 0.53) : width;
  const reserved = (short ? 354 : 406) + Math.max(0, fontScale - 1) * 135;
  const artHeight = wide
    ? Math.min(artWidth * 0.91, Math.max(300, available - 96))
    : Math.min(625, width * 0.96, Math.max(short ? 202 : 232, available - reserved));
  const align = wide ? 'left' : 'center';
  const enter = reduceMotion
    ? undefined
    : (reverse ? FadeInLeft : FadeInRight).duration(MOBILE_MOTION.enter).easing(MOBILE_EASE_OUT);
  const title = tMobile(language, copy.title);
  const body = tMobile(language, copy.body);
  const demo = tMobile(language, 'mobile.pair.tryDemoMode');
  const backLabel = backToDemo ? tMobile(language, 'mobile.pair.backToDemo') : tMobile(language, 'common.action.back');
  const announcedKeyRef = useRef(`${page}:${decision ?? ''}`);
  useEffect(() => {
    const nextKey = `${page}:${decision ?? ''}`;
    if (announcedKeyRef.current === nextKey) return;
    announcedKeyRef.current = nextKey;
    const announcement = decision
      ? `${title}. ${body}`
      : `${tMobile(language, 'mobile.onboarding.voyage.progress', {
          page: index + 1,
          total: pages.length,
          title,
        })}. ${body}`;
    AccessibilityInfo.announceForAccessibility(announcement);
  }, [body, decision, index, language, page, title]);

  return (
    <View style={styles.flex} onLayout={onLayout}>
      <View style={[styles.header, { paddingHorizontal: isWide ? 32 : 18 }]}>
        {direct ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={backLabel}
            testID="pair.backButton"
            onPress={onBack}
            style={styles.inline}
          >
            <Reicon name="back" size={20} color={c.text} />
            <Text style={{ fontFamily: f.fontMedium, color: c.text, fontSize: 15 }}>{backLabel}</Text>
          </Pressable>
        ) : (
          <View style={styles.inline}>
            <ClaspTideMark size={31} />
            <Text style={{ fontSize: 19, fontFamily: f.fontBold, color: c.text, letterSpacing: -0.6 }}>
              {translateMobile(language, 'appName')}
            </Text>
          </View>
        )}
        <View style={styles.inline}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={tMobile(language, 'mobile.settings.selectLanguageTitle')}
            testID="onboarding.language"
            onPress={() => onOpen('language')}
            style={styles.hit}
          >
            <Reicon name="globe" size={20} color={c.textSecondary} />
          </Pressable>
          {pairing ? (
            <Pressable accessibilityRole="button" testID="pair.help" onPress={() => onOpen('help')} style={styles.hit}>
              <Text style={{ fontSize: 15, fontFamily: f.fontMedium, color: c.textSecondary }}>
                {tMobile(language, 'mobile.onboarding.voyage.help')}
              </Text>
            </Pressable>
          ) : (
            <Pressable
              accessibilityRole="button"
              testID="onboarding.skip"
              onPress={() => change({ type: 'show', page: 'pair' })}
              style={styles.hit}
            >
              <Text style={{ fontSize: 15, fontFamily: f.fontMedium, color: c.textSecondary }}>
                {tMobile(language, 'mobile.onboarding.voyage.skip')}
              </Text>
            </Pressable>
          )}
        </View>
      </View>
      <GestureDetector gesture={swipe}>
        <Animated.View style={styles.flex}>
          <ScrollView
            contentContainerStyle={[styles.stage, wide && styles.split]}
            showsVerticalScrollIndicator={false}
            bounces={false}
          >
            {!isShortViewport && (
              <Animated.View style={drag}>
                <Animated.View key={page} entering={enter}>
                  <VoyageArt
                    tour={tour}
                    language={language}
                    width={artWidth}
                    height={artHeight}
                    wide={wide}
                    active={active && focused && foreground}
                  />
                </Animated.View>
              </Animated.View>
            )}
            <View
              style={[
                styles.panel,
                { maxWidth: wide ? 470 : 510, paddingHorizontal: wide ? 32 : 24, paddingTop: short ? 4 : 16 },
                wide && styles.flex,
              ]}
            >
              <Animated.View
                key={decision ?? page}
                entering={reduceMotion ? undefined : FadeIn.duration(MOBILE_MOTION.enter)}
                style={isShortViewport ? { marginBottom: 12 } : { minHeight: isWide ? 144 : short ? 94 : 118 }}
              >
                <Text
                  testID={`onboarding.${page}.title`}
                  accessibilityRole="header"
                  accessibilityLiveRegion="polite"
                  style={{
                    fontFamily: f.fontBold,
                    fontWeight: '700',
                    color: c.text,
                    textAlign: align,
                    fontSize: isWide ? 35 : short || width < 380 ? 26 : 29,
                    letterSpacing: -0.85,
                  }}
                >
                  {title}
                </Text>
                <Text
                  style={{
                    marginTop: short ? 7 : 11,
                    textAlign: align,
                    color: c.textSecondary,
                    fontFamily: f.fontRegular,
                    fontSize: isWide ? 18 : short ? 15 : 16,
                    lineHeight: isWide ? 27 : short ? 21 : 24,
                  }}
                >
                  {body}
                </Text>
              </Animated.View>
              {pairing && error ? (
                <Text
                  accessibilityRole="alert"
                  testID="pair.errorBanner"
                  style={{ color: c.danger, textAlign: align, marginBottom: 10 }}
                >
                  {error}
                </Text>
              ) : null}
              {!direct && (
                <View
                  style={[
                    styles.steps,
                    {
                      justifyContent: wide ? 'flex-start' : 'center',
                      marginLeft: wide ? -10 : 0,
                      marginBottom: short ? 1 : 10,
                    },
                  ]}
                >
                  {pages.map((p, i) => (
                    <Pressable
                      key={p}
                      accessibilityRole="button"
                      accessibilityState={{ selected: i === index }}
                      accessibilityLabel={tMobile(language, 'mobile.onboarding.voyage.progress', {
                        page: i + 1,
                        total: pages.length,
                        title: tMobile(language, pageCopy({ page: p, decision: null }, isWide).title),
                      })}
                      testID={`onboarding.page.${p}`}
                      style={styles.hit}
                      onPress={() => change({ type: 'show', page: p })}
                    >
                      <View
                        style={{
                          height: 7,
                          borderRadius: 4,
                          width: i === index ? 25 : 7,
                          backgroundColor: i === index ? c.accent : c.muted,
                          opacity: i === index || theme.highContrastBoost ? 1 : 0.4,
                        }}
                      />
                    </Pressable>
                  ))}
                </View>
              )}
              {pairing ? (
                <>
                  <VoyageButton
                    short={short}
                    testID="pair.scanButton"
                    kind="scan"
                    onPress={() => onOpen('scan')}
                    label={tMobile(language, copy.action)}
                  />
                  <VoyageButton
                    short={short}
                    testID="pair.pasteButton"
                    kind="outline"
                    onPress={() => onOpen('code')}
                    label={tMobile(language, 'mobile.pair.enterCodeAction')}
                  />
                </>
              ) : (
                <>
                  {approving && !decision ? (
                    <VoyageButton
                      short={short}
                      testID="onboarding.send"
                      kind="send"
                      onPress={() => change({ type: 'choose', decision: 'sent' })}
                      label={tMobile(language, copy.action)}
                    />
                  ) : (
                    <VoyageButton
                      short={short}
                      testID="onboarding.next"
                      kind="next"
                      onPress={() => step(1)}
                      label={tMobile(language, copy.action)}
                    />
                  )}
                  {approving ? (
                    decision ? (
                      <VoyageButton
                        short={short}
                        testID="onboarding.again"
                        kind="outline"
                        onPress={() => change({ type: 'choose', decision: null })}
                        label={tMobile(language, 'mobile.onboarding.voyage.again')}
                      />
                    ) : (
                      <VoyageButton
                        short={short}
                        testID="onboarding.save"
                        kind="outline"
                        onPress={() => change({ type: 'choose', decision: 'saved' })}
                        label={tMobile(language, 'mobile.onboarding.voyage.keepDraft')}
                      />
                    )
                  ) : page === 'intro' ? (
                    <VoyageButton short={short} testID="pair.demoButton" kind="text" onPress={onDemo} label={demo} />
                  ) : (
                    <VoyageButton
                      short={short}
                      testID="onboarding.previous"
                      kind="text"
                      onPress={() => step(-1)}
                      label={tMobile(language, 'mobile.onboarding.voyage.previous')}
                    />
                  )}
                </>
              )}
              {pairing && !direct && (
                <Pressable accessibilityRole="button" testID="pair.demoButton" style={styles.hit} onPress={onDemo}>
                  <Text style={{ fontSize: 15, fontFamily: f.fontMedium, color: c.textSecondary }}>{demo}</Text>
                </Pressable>
              )}
            </View>
          </ScrollView>
        </Animated.View>
      </GestureDetector>
    </View>
  );
}

function VoyageButton({
  kind,
  label,
  testID,
  onPress,
  short,
}: {
  kind: 'next' | 'send' | 'scan' | 'outline' | 'text';
  label: string;
  testID: string;
  onPress: () => void;
  short: boolean;
}) {
  const {
    theme: { colors: c, typography: f },
  } = useMobileTheme();
  const primary = kind !== 'outline' && kind !== 'text';
  const ink = kind === 'scan' ? c.onAction : primary ? c.onCtaNeutral : kind === 'outline' ? c.text : c.textSecondary;
  const fill = kind === 'scan' ? c.action : primary ? c.ctaNeutral : undefined;
  return (
    <Pressable
      accessibilityRole="button"
      testID={testID}
      onPress={onPress}
      style={({ pressed }) => [
        styles.cta,
        {
          minHeight: primary ? (short ? 48 : 55) : short ? 44 : 49,
          marginTop: primary ? 0 : short ? 5 : 10,
          backgroundColor: fill,
          borderColor: c.fieldBorder,
          borderWidth: kind === 'outline' ? 1 : 0,
          opacity: pressed ? 0.78 : 1,
        },
      ]}
    >
      {kind === 'scan' && <Reicon name="qrCode" color={ink} size={20} />}
      <Text
        style={{
          fontSize: primary ? 17 : 16,
          fontFamily: primary ? f.fontSemiBold : f.fontMedium,
          textAlign: 'center',
          color: ink,
          flexShrink: 1,
        }}
      >
        {label}
      </Text>
      {(kind === 'send' || kind === 'next') && (
        <Reicon name={kind === 'send' ? 'send' : 'chevronRight'} color={ink} size={18} />
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 52 },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 5, minHeight: 44 },
  hit: { minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center' },
  stage: { alignItems: 'center', justifyContent: 'center', flexGrow: 1, paddingBottom: 8 },
  split: { flexDirection: 'row', justifyContent: 'flex-start', paddingBottom: 46 },
  panel: { width: '100%' },
  steps: { flexDirection: 'row' },
  cta: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 9,
    borderRadius: 36,
    paddingVertical: 10,
    paddingHorizontal: 16,
  },
});
