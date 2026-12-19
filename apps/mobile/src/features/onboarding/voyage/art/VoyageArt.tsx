import { useEffect } from 'react';
import { Pressable } from 'react-native';
import { cancelAnimation, Easing, useSharedValue, withRepeat, withSequence, withTiming } from 'react-native-reanimated';
import Svg, { Path } from 'react-native-svg';
import type { MobileLanguage } from '../../../../i18n';
import { MOBILE_MOTION } from '../../../../theme/motion';
import { useMobileTheme } from '../../../../theme/ThemeProvider';
import { voyagePalette } from '../../../../theme/voyage';
import type { Tour } from '../model';
import { Clock, Tower } from './Clock';
import { Letter } from './Letter';
import { Sky, Waves } from './Ocean';
import { Puffins } from './Puffins';
import { Tail, Whale } from './Whale';

export function VoyageArt({
  tour: { page, decision },
  language,
  width,
  height,
  wide,
  active,
}: {
  tour: Tour;
  language: MobileLanguage;
  width: number;
  height: number;
  wide: boolean;
  active: boolean;
}) {
  const { theme } = useMobileTheme();
  const still = theme.reduceMotion;
  const tide = useSharedValue(0);
  const elapsed = useSharedValue(0);
  const poke = useSharedValue(0);
  useEffect(() => {
    if (still || !active) return;
    const start = tide.value % (2 * Math.PI);
    tide.value = start;
    tide.value = withRepeat(withTiming(start + 2 * Math.PI, { duration: 7600, easing: Easing.linear }), -1, false);
    return () => cancelAnimation(tide);
  }, [active, still, tide]);
  useEffect(() => {
    elapsed.value = 0;
  }, [page, decision, elapsed]);
  useEffect(() => {
    if (still || !active) return;
    const remaining = 4 - elapsed.value;
    if (remaining > 0) elapsed.value = withTiming(4, { duration: remaining * 1000, easing: Easing.linear });
    return () => cancelAnimation(elapsed);
  }, [active, page, decision, elapsed, still]);
  const scene = { motion: { tide, elapsed, still }, colors: voyagePalette(theme), language };
  const span = Math.max(wide ? 420 : 400, (370 * width) / height);
  return (
    <Pressable
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      disabled={page !== 'team' || still}
      style={{ width, height }}
      onPress={(event) => {
        const side = event.nativeEvent.locationX < width / 2 ? 1 : -1;
        poke.value = withSequence(
          withTiming(side, { duration: MOBILE_MOTION.fast }),
          withTiming(0, { duration: MOBILE_MOTION.enter }),
        );
      }}
    >
      <Svg
        pointerEvents="none"
        width={width}
        height={height}
        viewBox={`${200 - span / 2} 0 ${span} 370`}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <Sky {...scene} page={page} />
        <Waves {...scene} />
        {page === 'intro' ? (
          <Whale {...scene} />
        ) : page === 'team' ? (
          <Puffins {...scene} poke={poke} />
        ) : page === 'schedule' ? (
          <Clock {...scene} />
        ) : page === 'decision' ? (
          <Letter {...scene} decision={decision} />
        ) : (
          <>
            <Tower {...scene} night />
            <Tail {...scene} />
          </>
        )}
        <Waves {...scene} foreground />
        {wide && (
          <Path d="M304 -60V0C453 66 457 265 344 336Q308 357 174 382H-480V660H900V-60Z" fill={scene.colors.paper} />
        )}
      </Svg>
    </Pressable>
  );
}
