import { Circle, G, Path, Rect, Text } from 'react-native-svg';
import type { SharedValue } from 'react-native-reanimated';
import { tMobile } from '../../../../i18n';
import { Layer, pose, progress, type Scene } from './motion';
import { spark } from './Ocean';

export function Bubble({
  colors: c,
  motion,
  x,
  y,
  width,
  text,
  delay,
  reply = false,
}: Pick<Scene, 'colors' | 'motion'> & {
  x: number;
  y: number;
  width: number;
  text: string;
  delay: number;
  reply?: boolean;
}) {
  return (
    <Layer
      motion={motion}
      once
      deps={[x, y, delay]}
      move={(_, a) => {
        'worklet';
        const k = progress(a, delay, 0.4);
        return pose(x, y + 10 * (1 - k), 0, 0.8 + 0.2 * k + 0.06 * Math.sin(k * Math.PI), k);
      }}
    >
      <Rect
        x={-width / 2}
        y={-19}
        width={width}
        height={38}
        rx={19}
        fill={reply ? c.ivory : c.navy}
        stroke={reply ? c.shell : c.navy}
      />
      {reply && <Path d="M-7 17L1 27 7 17Z" fill={c.ivory} />}
      <Text textAnchor="middle" y={5} fontWeight="600" fontSize={15} fill={reply ? c.navy : c.ivory}>
        {text}
      </Text>
    </Layer>
  );
}

type Birds = Scene & { poke: SharedValue<number> };
function Puffin({ motion, colors: c, scarf, poke }: Birds & { scarf: boolean }) {
  const x = scarf ? 283 : 118;
  const side = scarf ? -1 : 1;
  const { still } = motion;
  return (
    <Layer
      motion={motion}
      deps={[x, side, scarf, poke, still]}
      move={(t, a) => {
        'worklet';
        const jump = still ? 0 : Math.max(0, side * poke.value);
        const height = (1 - progress(a, scarf ? 0.22 : 0, 0.62)) * 95;
        return pose(
          x,
          172 + height - side * 4 * Math.sin(t * 2) - 16 * jump,
          side * (0.024 * Math.sin(2 * t) - 0.13 * jump),
          side,
          1,
          1,
        );
      }}
    >
      <Path d="M-47 -20Q-55 17 -71 49Q-82 86 -65 111L-78 126L-31 119Q37 133 43 85Q47 53 36 16Z" fill={c.navy} />
      <Path d="M-28 36Q-56 118 -5 126C55 136 54 51 28 28Z" fill={c.ivory} />
      {scarf && (
        <>
          <Layer
            motion={motion}
            move={(t) => {
              'worklet';
              return pose(-41, 36, 0.12 * Math.sin(4 * t));
            }}
          >
            <Path d="M0 0 Q-32 9 -61 -3 L-57 7 -67 16 Q-23 29 0 10Z" fill={c.orange} />
          </Layer>
          <Path d="M-56 18Q-22 42 38 26L41 43Q-20 63 -60 35Z" fill={c.orange} />
          <Path d="M-37 32Q-48 52 -31 76L-24 69 -13 76Q-26 55 -19 42Z" fill={c.rust} />
          <Path d="M-32 60l13 -3" stroke={c.shell} strokeWidth={2} />
        </>
      )}
      <Layer
        motion={motion}
        deps={[side]}
        move={(t) => {
          'worklet';
          return pose(0, 0, Math.sin(t * 2 + side) * 0.045);
        }}
      >
        <Path d="M-53 24C-59 -11 -52 -50 -10 -50C36 -50 46 -13 39 22Q11 55 -53 24Z" fill={c.navy} />
        <Path d="M-43 -4C-21 -45 30 -32 41 6Q36 39 -12 33Q-44 28 -43 -4Z" fill={c.ivory} />
        <Path d="M26 1Q54 -3 66 25Q41 27 24 14Z" fill={c.orange} />
        <Path d="M22 1L38 0Q31 12 40 24L21 14Z" fill={c.mid} />
        <Path d="M45 3Q40 13 49 24" fill="none" stroke={c.gold} strokeWidth={3} />
        <Path d="M27 12Q40 20 65 24" fill="none" stroke={c.navy} strokeWidth={1.4} />
        <Circle cx={23} cy={12} r={4} fill={c.orange} />
        <Layer
          motion={motion}
          deps={[x]}
          move={(t) => {
            'worklet';
            return pose(2, 0, 0, 1, 1, 1 - 0.95 * Math.max(0, Math.sin(2 * t + x)) ** 65);
          }}
        >
          <Circle r={5.8} fill={c.navy} />
          <Circle cx={1} cy={-1.5} r={1.6} fill={c.ivory} />
        </Layer>
        <Path d="M-22 8l1 4m3 -4l1 4m3 -4l1 4m3 -4l1 4" stroke={c.peach} strokeWidth={1.2} />
        {scarf ? (
          <Path d="M-43 -30Q-25 -62 14 -42Q-3 -68 -19 -56L-31 -58 -25 -49Q-41 -45 -43 -30" fill={c.navy} />
        ) : (
          <G fill="none" stroke={c.deep} strokeWidth={2}>
            <Circle cx={1} cy={1} r={19} />
            <Path d="M-18 0L-44 -8M20 2Q24 -5 31 -3" />
            <Path d="M-11 -5Q-9 -11 -4 -12" stroke={c.sky} />
          </G>
        )}
      </Layer>
      <Layer
        motion={motion}
        deps={[side, poke, still]}
        move={(t) => {
          'worklet';
          return pose(-44, 53, 0.05 * Math.cos(2 * t) - (still ? 0 : 0.4 * Math.max(0, side * poke.value)));
        }}
      >
        <Path d="M-7 -11Q-36 53 -4 73C9 65 33 -2 -7 -11Z" fill={c.mid} />
        <Path d="M-14 36l3 15m1 -19l3 15m1 -19l3 15m1 -19l3 15m1 -19l3 15" stroke={c.sea} />
      </Layer>
      <Layer
        motion={motion}
        once
        deps={[side, poke, still]}
        move={() => {
          'worklet';
          const k = still ? 0 : Math.max(0, side * poke.value);
          return pose(-61, -33 - k * 5, 0, 1, k);
        }}
      >
        <Path d={spark(0, 0, 9) + spark(-16, 16, 5) + spark(18, -15, 6)} fill={c.orange} />
      </Layer>
    </Layer>
  );
}

export function Puffins(props: Birds) {
  const { language, colors: c } = props;
  return (
    <>
      <Puffin {...props} scarf={false} />
      <Puffin {...props} scarf />
      <Path
        d="M-120 325L4 322L38 299 87 279 146 284 181 297 223 298 254 288 314 277 369 296 419 300 419 325Z"
        fill={c.mid}
      />
      <Path d="M74 297L108 278 149 277 178 299 119 291ZM236 299L266 281 327 274 360 291 317 282Z" fill={c.far} />
      <Bubble
        {...props}
        x={200}
        y={36}
        width={218}
        text={tMobile(language, 'mobile.onboarding.voyage.request')}
        delay={0.05}
      />
      <Bubble
        {...props}
        x={107}
        y={94}
        width={168}
        text={tMobile(language, 'mobile.onboarding.voyage.notesReply')}
        delay={0.55}
        reply
      />
      <Bubble
        {...props}
        x={289}
        y={94}
        width={152}
        text={tMobile(language, 'mobile.onboarding.voyage.summaryReply')}
        delay={1.04}
        reply
      />
    </>
  );
}
