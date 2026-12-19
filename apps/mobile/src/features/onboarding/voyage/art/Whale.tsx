import { Platform } from 'react-native';
import { Circle, ClipPath, Defs, G, Path } from 'react-native-svg';
import { Plane, spark } from './Ocean';
import { Layer, pose, progress, seed, type Scene } from './motion';

const body =
  'M-139 36C-109 18 -101 -4 -85 -20Q-84 -34 -95 -42Q-76 -41 -70 -31C-35 -52 9 -67 76 -63C114 -62 150 -49 153 -27C157 1 131 30 89 46C47 62 -6 56 -47 43Q-97 28 -132 48Z';
const ribs = Array.from(
  { length: 15 },
  (_, i) =>
    `M${8 + i * 10} ${31 - 1.48 * i - Math.max(i - 8, 0) ** 2 * 0.82}Q${11 + i * 10} 55 ${60 + i * 8.4} ${60 - i * 0.55}`,
).join('');
const grain = Array.from({ length: Platform.OS === 'android' ? 80 : 160 }, (_, i) => {
  const x = seed(i + 43) * 286 - 131,
    y = seed(i + 921) * 91 - 62;
  return y < -15 + 0.001 * x * x ? spark(x, y, i % 7 === 0 ? 1.7 : 0.75) : '';
}).join('');
const etching = Array.from(
  { length: 12 },
  (_, i) => `M${-109 + i * 2} ${18 + i * 1.5}Q${-50 + i * 5} ${-33 + i * 3} ${52 - i * 3} ${-37 + i * 3}`,
).join('');

function Splash({
  colors: c,
  motion,
  x,
  y,
  size,
}: Pick<Scene, 'colors' | 'motion'> & { x: number; y: number; size: number }) {
  return (
    <Layer
      motion={motion}
      deps={[x, y, size]}
      move={(t) => {
        'worklet';
        return pose(x, y, 0, size, 1, Math.abs(size) * (0.88 + Math.sin(3 * t + x) * 0.14));
      }}
    >
      <Path
        fill={c.foam}
        d="M-13 16Q12 -6 8 -48Q22 -28 18 -14Q38 -58 69 -50Q40 -42 35 -19Q53 -35 80 -25Q54 -26 42 -6Q69 -17 86 -5L62 12Z"
      />
      <Path
        fill={c.ivory}
        d="M12 -56q-12 -20 -2 -18q8 2 2 18M29 -47q3 -20 12 -14q3 3 -12 14M57 -32q24 -16 25 -8q-1 3 -25 8"
      />
      <Circle cx={66} cy={-64} r={4} fill={c.foam} />
      <Circle cx={-3} cy={-52} r={3} fill={c.ivory} />
    </Layer>
  );
}

export function Whale({ motion, colors: c }: Scene) {
  return (
    <>
      <Defs>
        <ClipPath id="whale">
          <Path d={body} />
        </ClipPath>
      </Defs>
      <Splash motion={motion} colors={c} x={91} y={281} size={-1.13} />
      <Splash motion={motion} colors={c} x={106} y={284} size={0.64} />
      <Layer
        motion={motion}
        move={(t, a) => {
          'worklet';
          const k = progress(a, 0, 0.92);
          return pose(
            195,
            178 + (1 - k) * 68 - 6 * Math.sin(k * Math.PI) + 4 * Math.sin(t),
            -0.38 - 0.17 * (1 - k) + 0.035 * Math.cos(t),
          );
        }}
      >
        <Layer
          motion={motion}
          move={(t) => {
            'worklet';
            return pose(-108, 21, 0.08 * Math.sin(2 * t));
          }}
        >
          <Path
            d="M8 7C-16 12 -23 -2 -24 -24C-41 -29 -66 -34 -76 -28C-55 -17 -58 8 -32 15C-50 21 -72 33 -78 54C-57 51 -27 48 -19 27L14 20Z"
            fill={c.navy}
          />
          <Path d="M-74 -27Q-44 -23 -31 5Q-48 -13 -74 -27M-75 52Q-38 23 -25 24Q-57 33 -75 52" fill={c.sea} />
        </Layer>
        <Path d="M62 -8Q79 50 52 92Q96 77 104 17Z" fill={c.mid} />
        <Path d={body} fill={c.navy} />
        <G clipPath="url(#whale)">
          <Path
            d="M-140 48 Q-103 30 -48 33 Q-16 36 34 19 Q58 10 76 14 Q127 18 156 -24 L182 69 -126 93Z"
            fill={c.shell}
          />
          <Path d="M-6 33C29 25 39 16 72 17Q132 20 161 -29Q151 37 99 48Q44 66 -6 33Z" fill={c.ivory} />
          <Path d={ribs} stroke={c.hatch} strokeWidth={0.86} fill="none" />
          <Path d="M-130 29C-67 -36 -2 -57 91 -55Q130 -52 146 -36L147 -86 -106 -78Z" fill={c.mid} />
          <Path d={grain} fill={c.foam} opacity={0.76} />
          <Path d={etching} fill="none" stroke={c.mid} strokeWidth={0.72} />
          <Path
            d={spark(-44, -20, 5) + spark(25, -39, 4) + spark(93, -37, 6) + spark(68, -22, 2) + spark(-7, -6, 3.5)}
            fill={c.ivory}
          />
        </G>
        <Path d="M65 11Q129 22 152 -25" fill="none" stroke={c.navy} strokeWidth={2} />
        <Layer
          motion={motion}
          move={(t) => {
            'worklet';
            return pose(71, 1, 0, 1, 1, 1 - 0.95 * Math.max(0, Math.sin(t * 2)) ** 100);
          }}
        >
          <Circle r={5.6} fill={c.ivory} />
          <Circle cx={1} r={4.2} fill={c.deep} />
          <Circle cx={2} cy={-1} r={1.3} fill={c.ivory} />
        </Layer>
        <Path d="M64 -8Q71 -11 77 -8M82 5l1 0m3 -2h1m3 -2h1" fill="none" stroke={c.foam} strokeWidth={1.4} />
        <Layer
          motion={motion}
          move={(t) => {
            'worklet';
            return pose(18, 19, 0.085 * Math.sin(t * 2));
          }}
        >
          <Path d="M3 -6Q-20 -11 -42 8C-66 32 -98 46 -109 47Q-102 55 -77 54Q-18 54 8 11Z" fill={c.mid} />
          <Path d="M-108 47Q-31 51 6 1Q-21 57 -84 54Z" fill={c.navy} />
          <Path d="M-83 42l18 -6m-8 4l18 -6m-8 4l18 -7m-8 4l18 -8m-8 4l18 -9m-8 4l18 -10" stroke={c.sea} />
        </Layer>
      </Layer>
      <Splash motion={motion} colors={c} x={109} y={296} size={-0.68} />
      <Splash motion={motion} colors={c} x={135} y={298} size={0.7} />
      <Layer
        motion={motion}
        once
        move={(_, a) => {
          'worklet';
          return pose(0, 0, 0, 1, progress(a, 0.5, 0.9));
        }}
      >
        <Path
          d="M105 101C149 104 184 29 209 56C227 86 168 68 204 49Q248 21 312 64"
          fill="none"
          strokeDasharray="4 5"
          stroke={c.text}
        />
      </Layer>
      <Layer
        motion={motion}
        move={(t, a) => {
          'worklet';
          const k = progress(a, 0, 1.45);
          return pose(
            85 + 240 * k + 6 * Math.sin(t),
            59 + Math.sin(2 * t) * 6 + (1 - k) * 38 - 45 * Math.sin(k * Math.PI),
            -0.41 + 0.1 * Math.sin(t),
            0.78,
          );
        }}
      >
        <Plane colors={c} />
      </Layer>
    </>
  );
}

export function Tail({ motion, colors: c }: Scene) {
  return (
    <>
      <Layer
        motion={motion}
        move={(t, a) => {
          'worklet';
          return pose(150, 226 + Math.sin(t) * 6 + (1 - progress(a, 0, 1)) * 43, -0.08 + 0.038 * Math.cos(t), 0.95);
        }}
      >
        <Path
          d="M-9 72C-17 27 -44 21 -67 -2Q-80 -26 -108 -42C-61 -43 -23 -33 0 -8C24 -38 64 -49 105 -44C70 -31 82 -2 42 14Q11 29 10 72Z"
          fill={c.deep}
          stroke={c.foam}
          strokeWidth={1.3}
        />
        <Path d="M-101 -40Q-40 -29 -4 9Q-60 -12 -101 -40M3 11Q46 -34 97 -42Q51 -21 3 11" fill={c.sea} />
        <Path d={spark(-36, -4, 5) + spark(32, -13, 3.6) + spark(12, 11, 3)} fill={c.ivory} />
      </Layer>
      <Splash motion={motion} colors={c} x={148} y={284} size={-0.7} />
      <Splash motion={motion} colors={c} x={162} y={284} size={0.7} />
      <Layer
        motion={motion}
        move={(t) => {
          'worklet';
          return pose(241 + Math.sin(t) * 6, 133 + Math.cos(2 * t) * 4, -0.35, 0.57);
        }}
      >
        <Plane colors={c} />
      </Layer>
    </>
  );
}
