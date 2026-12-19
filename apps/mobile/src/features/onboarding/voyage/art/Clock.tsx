import { Circle, G, Path, Rect, Text } from 'react-native-svg';
import { tMobile } from '../../../../i18n';
import { Layer, pose, progress, type Scene } from './motion';
import { Bubble } from './Puffins';

export function Tower({ colors: c, motion, night = false }: Scene & { night?: boolean }) {
  return (
    <G transform={night ? 'translate(313 277) scale(.78)' : 'translate(68 266) scale(.85)'}>
      <Path d="M-94 10L-74 -9 -58 -12 -43 -25 -28 -27 -23 -37 5 -44 25 -39 36 -32 51 -26 60 -11 87 5Z" fill={c.mid} />
      <Path
        d="M-58 -11L-45 -22 -26 -24 -17 -34 1 -38 -2 -31 -16 -23 -5 -22 -27 -11 4 -19 -24 -5 -44 -6Z"
        fill={c.sea}
      />
      <Path d="M-22 -34L-11 -127H11L22 -34Z" fill={c.ivory} stroke={c.navy} strokeWidth={1.6} />
      <Path d="M7 -124L11 -124 22 -34 11 -34Z" fill={c.shell} />
      <Path d="M-14 -104L13 -104 15 -85 -17 -85ZM-19 -65L18 -65 20 -48 -21 -48Z" fill={c.orange} />
      <Path
        d="M-4 -33v-10q4 -4 8 0v10ZM-2 -80h4v8h-4ZM-2 -118h4v8h-4ZM-18 -128h36v4h-36ZM-11 -145h22v17h-22Z"
        fill={c.navy}
      />
      <Rect x={-8} y={-143} width={16} height={13} rx={1} fill={c.gold} />
      <Layer
        motion={motion}
        move={(t) => {
          'worklet';
          return pose(0, -137, 0, 1 + 0.28 * Math.sin(t * 3));
        }}
      >
        <Circle r={4.5} fill={c.ivory} />
        {night && <Circle r={17} opacity={0.2} fill={c.gold} />}
      </Layer>
      <Path d="M0 -157v-10M-18 -134h36v8m-6 0v-8m-6 0v8m-6 0v-8m-6 0v8m-6 0v-8m-6 0v8" stroke={c.navy} fill="none" />
      <Circle cy={-168} r={2} fill={c.orange} />
      <Path d="M-16 -146H16L0 -158Z" fill={c.orange} stroke={c.navy} />
    </G>
  );
}

function dial(major: boolean) {
  return Array.from({ length: 60 }, (_, i) => {
    if ((i % 5 === 0) !== major) return '';
    const a = (i * Math.PI) / 30;
    const p = (r: number) => Math.round(r * Math.cos(a)) + ' ' + Math.round(r * Math.sin(a));
    return 'M' + p(103) + 'L' + p(major ? 93 : 99);
  }).join('');
}
const hours = dial(true),
  minutes = dial(false);
const stops = [
  [77, 259, 'mobile.onboarding.voyage.notes'],
  [200, 270, 'mobile.onboarding.voyage.highlights'],
  [328, 267, 'mobile.onboarding.voyage.report'],
] as const;

export function Clock(scene: Scene) {
  const { motion, colors: c, language } = scene;
  return (
    <>
      <G transform="translate(199 148)">
        <Circle r={110} fill={c.sun} />
        <Path d={hours} stroke={c.ivory} strokeWidth={2.5} />
        <Path d={minutes} stroke={c.ivory} />
        <Layer
          motion={motion}
          once
          move={(_, a) => {
            'worklet';
            return pose(0, 0, (Math.PI * 5) / 6 + ((progress(a, 0, 1.15) - 1) * Math.PI) / 6);
          }}
        >
          <Path d="M0 0V-53" stroke={c.navy} strokeWidth={7} />
        </Layer>
        <Layer
          motion={motion}
          once
          move={(_, a) => {
            'worklet';
            return pose(0, 0, Math.PI * 2 * (progress(a, 0, 1.15) - 1));
          }}
        >
          <Path d="M0 0V-82" stroke={c.ivory} strokeWidth={4} />
        </Layer>
        <Circle r={8} fill={c.navy} />
        <Circle r={3} fill={c.ivory} />
      </G>
      <Tower {...scene} />
      <Bubble
        {...scene}
        x={205}
        y={194}
        width={158}
        text={tMobile(language, 'mobile.onboarding.voyage.time')}
        delay={0.55}
      />
      <Path
        d="M-48 288Q23 250 77 259Q138 274 200 270Q264 267 328 267L464 248"
        stroke={c.foam}
        strokeWidth={2}
        fill="none"
      />
      {stops.map(([x, y, key], i) => (
        <G key={key} transform={`translate(${x} ${y})`}>
          {i < 2 && (
            <Layer
              motion={motion}
              once
              deps={[i]}
              move={(_, a) => {
                'worklet';
                const k = progress(a, 1.08 + 0.55 * i, 0.55);
                return pose(0, 0, 0, k, k, k);
              }}
            >
              <Path
                d={i === 0 ? 'M0 0Q61 15 123 11' : 'M0 0Q64 -3 128 -3'}
                stroke={c.orange}
                strokeWidth={3}
                fill="none"
              />
            </Layer>
          )}
          <Circle r={16} fill={c.ivory} />
          <Layer
            motion={motion}
            once
            deps={[i]}
            move={(_, a) => {
              'worklet';
              const k = progress(a, 0.9 + 0.55 * i, 0.44);
              return pose(0, 0, 0, k + 0.12 * Math.sin(k * Math.PI), k);
            }}
          >
            <Circle r={13} fill={c.orange} />
            <Path d="M-6 0L-2 4 6 -5" stroke={c.ivory} strokeWidth={2.8} fill="none" />
          </Layer>
          <Rect x={-48} y={-46} width={96} height={26} rx={13} fill={c.navy} />
          <Text textAnchor="middle" y={-28} fontWeight="600" fontSize={14} fill={c.ivory}>
            {tMobile(language, key)}
          </Text>
        </G>
      ))}
    </>
  );
}
