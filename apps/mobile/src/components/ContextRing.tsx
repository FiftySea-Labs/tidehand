import React from 'react';
import Svg, { Circle } from 'react-native-svg';
import { useMobileTheme } from '../theme/ThemeProvider';

/**
 * Minimalist radial SVG progress ring for session context usage.
 * Renders an empty neutral track at 0% (no colored dot artifact) and shifts to warning/danger thresholds.
 */
export const ContextRing = React.memo(function ContextRing(props: { percent: number; size?: number; strokeWidth?: number }) {
  const { theme } = useMobileTheme();
  const size = props.size ?? 14;
  const strokeWidth = props.strokeWidth ?? 2;
  const clamped = Math.max(0, Math.min(100, Number.isFinite(props.percent) ? props.percent : 0));
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - clamped / 100);

  const ringColor =
    clamped >= 90
      ? theme.colors.danger
      : clamped >= 75
        ? theme.colors.warning
        : theme.colors.accent;

  return (
    <Svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
      <Circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        stroke={theme.colors.border}
        strokeWidth={strokeWidth}
        fill="none"
      />
      {clamped > 0 ? (
        <Circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          stroke={ringColor}
          strokeWidth={strokeWidth}
          strokeDasharray={`${circumference} ${circumference}`}
          strokeDashoffset={dashOffset}
          strokeLinecap="round"
          fill="none"
          rotation={-90}
          origin={`${size / 2}, ${size / 2}`}
        />
      ) : null}
    </Svg>
  );
});
