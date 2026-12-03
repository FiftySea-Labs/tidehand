import React from 'react';
import Svg, { G, Path } from 'react-native-svg';
import { useMobileTheme } from '../theme/ThemeProvider';

/**
 * Foreground-only canonical Clasp Tide brand mark (two 180-degree symmetric
 * interlocking rounded arms, zero background tile or shadows) adapting cleanly
 * to TideHand Light and Dark surface tokens.
 */
export const ClaspTideMark = React.memo(function ClaspTideMark(props: { size?: number }) {
  const { theme } = useMobileTheme();
  const size = props.size ?? 28;
  const primaryArm = theme.scheme === 'dark' ? '#E85C43' : '#C94630';
  const secondaryArm = theme.scheme === 'dark' ? '#FAF9F7' : '#181818';

  return (
    <Svg width={size} height={size} viewBox="0 0 1024 1024" fill="none">
      <G fill="none" strokeWidth={84} strokeLinecap="round" strokeLinejoin="round">
        <Path d="M 272 592 L 272 432 A 160 160 0 0 1 592 432 L 592 592" stroke={primaryArm} />
        <Path d="M 752 432 L 752 592 A 160 160 0 0 1 432 592 L 432 432" stroke={secondaryArm} />
      </G>
    </Svg>
  );
});
