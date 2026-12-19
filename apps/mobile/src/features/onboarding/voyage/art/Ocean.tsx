import { Platform } from 'react-native';
import { Circle, G, Path } from 'react-native-svg';
import type { Page } from '../model';
import { Layer, pose, seed, type Scene } from './motion';

export function Plane({ colors: c }: Pick<Scene, 'colors'>) {
  return (
    <>
      <Path d="M-29 -12L38 0 -17 7Z" fill={c.orange} />
      <Path d="M-17 7L38 0 -15 22Z" fill={c.rust} />
      <Path d="M-9 11L-15 22 -1 14Z" fill={c.navy} />
      <Path d="M-9 11L38 0 3 22Z" fill={c.peach} />
      <Path d="M-10 10L37 0" stroke={c.gold} />
    </>
  );
}

export function spark(x: number, y: number, r: number) {
  return `M${x} ${y - r}q0 ${r} ${r} ${r}q${-r} 0 ${-r} ${r}q0 ${-r} ${-r} ${-r}q${r} 0 ${r} ${-r}Z`;
}

const stars = Array.from({ length: 90 }, (_, i) => {
  const x = 192 + (seed(i + 15) - 0.5) * 240,
    y = 36 + seed(i * 4 + 23) * 217;
  return (x - 192) ** 2 + (y - 151) ** 2 < 116 ** 2 && (x - 207) ** 2 + (y - 110) ** 2 > 48 ** 2
    ? spark(x, y, 1 + (i % 4) * 0.62)
    : '';
}).join('');
const clouds = 'M-72 0Q-70 -4 -43 -4Q-38 -9 -19 -8Q-4 -24 20 -7Q52 -7 55 -3L85 0ZM-49 6h40v1h-40ZM2 6h12v1H2Z';
const gulls = 'M22 65q6 -2 10 3q2 -5 9 -6M42 48q4 -1 7 2q2 -4 6 -4M56 70q6 -2 9 3q2 -5 8 -6M75 64q4 0 6 2q1 -4 6 -5';
export function Sky({ colors: c, motion, page }: Scene & { page: Page }) {
  return (
    <>
      {page === 'pair' ? (
        <>
          <Circle cx={192} cy={151} r={122} fill={c.mid} />
          <Circle cx={207} cy={110} r={45} fill={c.ivory} />
          <Circle cx={222} cy={100} r={42} fill={c.mid} />
          <Layer
            motion={motion}
            move={(t) => {
              'worklet';
              return pose(0, 0, 0, 1, 0.78 + 0.21 * Math.sin(2 * t));
            }}
          >
            <Path d={stars} fill={c.ivory} />
          </Layer>
        </>
      ) : page === 'schedule' ? null : (
        <Circle
          cx={200}
          cy={page === 'intro' ? 157 : 174}
          r={118}
          fill={page === 'team' ? c.sky : page === 'decision' ? c.peach : c.sun}
        />
      )}
      <Layer
        motion={motion}
        move={(t) => {
          'worklet';
          return pose(14 * Math.sin(t), 0);
        }}
      >
        <G fill={c.air}>
          <Path d={clouds} transform="translate(113 62) scale(.94)" />
          <Path d={clouds} transform="translate(244 68) scale(.49)" />
          <Path d={clouds} transform="translate(28 150) scale(1.1)" />
          <Path d={clouds} transform="translate(396 127) scale(.7)" />
        </G>
      </Layer>
      {page !== 'pair' && (
        <Layer
          motion={motion}
          move={(t) => {
            'worklet';
            return pose(Math.sin(t) * 6, Math.sin(2 * t) * 4);
          }}
        >
          <Path
            d={gulls}
            stroke={c.text}
            fill="none"
            strokeWidth={1.4}
            transform={page === 'intro' ? undefined : 'translate(282 0)'}
          />
        </Layer>
      )}
      <Path
        d="M-350 274V209L-65 210 -30 215 11 199 28 202 49 219 64 217 83 227 122 237 201 249 263 236 298 232 312 219 327 224 362 204 387 209 403 190 478 204 750 184V275Z"
        fill={c.sky}
      />
      <Path
        d="M-350 271V199L-75 209 -58 219 -27 210 12 224 42 229 80 244 193 253 296 242 344 225 370 227 424 206 750 225V270Z"
        fill={c.far}
      />
    </>
  );
}

const IS_ANDROID = Platform.OS === 'android';
// Batch the engraved ripples into paths so each moving band needs one transform.
function wave(y: number, height: number, phase: number) {
  const crest = (x: number) =>
    Math.round(
      y +
        height *
          (0.78 * Math.sin(x * 0.024 + phase) +
            0.35 * Math.sin(x * 0.045 + phase) +
            0.3 * Math.sin(x * 0.012 + phase) +
            0.1 * Math.sin(x * 0.123)),
    );
  const stepX = IS_ANDROID ? 8 : 4;
  let band = 'M-360 650';
  for (let x = -360; x <= 760; x += stepX) band += 'L' + x + ' ' + crest(x);
  const rippleCount = IS_ANDROID ? 54 : 110;
  let ripples = '';
  for (let i = 0; i < rippleCount; i++) {
    const x = Math.round(seed(i + phase * 21) * 850 - 225),
      dy = Math.round(seed(i + 4) * 30) + 4,
      length = 4 + Math.round(seed(i + 31) ** 2 * 32);
    ripples += `M${x} ${crest(x) + dy}q${Math.round(length * 0.5)} -2 ${length} ${crest(x + length) - crest(x)}`;
  }
  return { band: band + 'V650Z', ripples };
}
const bands = [
  wave(246, 4, 2),
  wave(262, 7, 6),
  wave(278, 8, 1),
  wave(304, 10, 5),
  wave(326, 9, 7),
  wave(338, 9, 8),
  wave(346, 9, 8),
];
export function Waves({
  motion,
  colors: c,
  foreground = false,
}: { foreground?: boolean } & Pick<Scene, 'colors' | 'motion'>) {
  const colors = [c.far, c.sea, c.mid, c.deep, c.sea, c.foam, c.paper];
  return (
    <>
      {(foreground ? [3, 4, 5, 6] : [0, 1, 2]).map((i) => {
        const layer = bands[i]!;
        const n = Math.min(i, 5);
        return (
          <Layer
            key={i}
            motion={motion}
            deps={[n]}
            move={(t) => {
              'worklet';
              return pose(11 * Math.sin(t + n * 2), 2 * Math.sin(2 * t + n));
            }}
          >
            <Path d={layer.band} fill={colors[i]} stroke={i < 6 ? c.foam : undefined} strokeWidth={1.6} />
            {i < 5 && <Path d={layer.ripples} stroke={c.foam} strokeOpacity={0.54} strokeWidth={0.9} fill="none" />}
          </Layer>
        );
      })}
    </>
  );
}
