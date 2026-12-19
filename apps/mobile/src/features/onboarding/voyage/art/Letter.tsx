import { Circle, Path, Rect, Text } from 'react-native-svg';
import { tMobile } from '../../../../i18n';
import type { Decision } from '../model';
import { Layer, pose, progress, type Scene } from './motion';
import { Plane, spark } from './Ocean';
import { Bubble } from './Puffins';

const glints = Array.from({ length: 10 }, (_, i) =>
  spark(200 + Math.cos(i * 2.4) * 151, 171 + Math.sin(i * 2.4) * 119, 3 + (i % 4)),
).join('');

export function Letter(scene: Scene & { decision: Decision }) {
  const { motion, colors: c, language, decision } = scene;
  return (
    <>
      <Layer
        motion={motion}
        move={(t) => {
          'worklet';
          return pose(0, 4 * Math.sin(t * 2), 0, 1, 0.75 + 0.23 * Math.sin(t * 3));
        }}
      >
        <Path d={glints} fill={c.text} />
      </Layer>
      <Layer
        motion={motion}
        deps={[decision]}
        move={(t, a) => {
          'worklet';
          const send = decision === 'sent' ? progress(a, 0.73, 0.62) : 0;
          const hold = decision === 'saved' ? progress(a, 0.66, 0.4) : 0;
          const y = 202 + 4 * Math.sin(t * 2) + (decision ? 0 : 22 * (1 - progress(a, 0, 0.7)));
          return pose(
            200 + send * 220,
            y + hold * 5 - send * 124,
            (-0.045 + 0.026 * Math.sin(t * 2)) * (1 - hold) - send * 0.5,
            1 - send * 0.92,
            1 - progress(send, 0.6, 0.4),
          );
        }}
      >
        <Rect x={-111} y={-33} width={222} height={105} fill={c.rust} />
        <Layer
          motion={motion}
          once
          deps={[decision]}
          move={(_, a) => {
            'worklet';
            const k = decision ? progress(a, 0.36, 0.18) : 0;
            return pose(0, -33, 0, 1, 1 - k, 1 - k);
          }}
        >
          <Path d="M-111 0L-8 -74Q0 -80 8 -74L111 0Z" fill={c.rust} />
        </Layer>
        <Layer
          motion={motion}
          once
          deps={[decision]}
          move={(_, a) => {
            'worklet';
            const k = decision ? progress(a, 0, 0.4) : 0;
            return pose(0, k * 43, 0, 1, 1, 1 - k * 0.5);
          }}
        >
          <Rect x={-88} y={-144} width={176} height={188} rx={7} fill={c.ivory} stroke={c.navy} strokeWidth={1.4} />
          <Text x={-69} y={-108} fontSize={19} fontWeight="700" fill={c.navy}>
            {tMobile(language, 'mobile.onboarding.voyage.week')}
          </Text>
          <Path d="M-70 -95H69" stroke={c.hatch} />
          <Path d="M-55 -73H-12M-55 -57H0M-55 -41H-21" stroke={c.mid} strokeWidth={3} />
          {[-73, -57, -41].map((y) => (
            <Circle key={y} cx={-66} cy={y} r={2.6} fill={c.orange} />
          ))}
          {[26, 18, 34, 49].map((h, i) => (
            <Layer
              key={h}
              motion={motion}
              once
              deps={[i, decision]}
              move={(_, a) => {
                'worklet';
                return pose(13 + 15 * i, -36, 0, 1, 1, decision ? 1 : 0.1 + 0.9 * progress(a, 0.19 * i, 0.65));
              }}
            >
              <Rect y={-h} width={10} height={h} rx={2} fill={i === 3 ? c.orange : c.mid} />
            </Layer>
          ))}
        </Layer>
        <Path d="M-111 -33L0 30 111 -33 111 72Q111 80 103 80H-103Q-111 80 -111 72Z" fill={c.orange} />
        <Path d="M-111 76L-7 8Q0 3 7 8L111 76Q111 80 102 80H-102Q-111 80 -111 76Z" fill={c.peach} />
        <Path d="M-109 75L-5 11M110 75L6 11" stroke={c.gold} />
        <Layer
          motion={motion}
          once
          deps={[decision]}
          move={(_, a) => {
            'worklet';
            return pose(0, 0, 0, 1, decision ? 1 - progress(a, 0.34, 0.18) : 1);
          }}
        >
          <Rect x={-70} y={34} width={140} height={29} rx={15} fill={c.ivory} />
          <Text textAnchor="middle" y={53} fill={c.navy} fontSize={14}>
            {tMobile(language, 'mobile.onboarding.voyage.recipient')}
          </Text>
        </Layer>
        {decision && (
          <Layer
            motion={motion}
            once
            move={(_, a) => {
              'worklet';
              const k = progress(a, 0.54, 0.18);
              return pose(0, -33, 0, 1, k, k);
            }}
          >
            <Path d="M-111 0H111L10 70Q0 76 -10 70Z" fill={c.peach} stroke={c.gold} />
            <Circle cy={58} r={19} fill={c.ivory} />
            {decision === 'saved' ? (
              <Path d="M-6 50H6V66L0 62 -6 66Z" fill={c.orange} />
            ) : (
              <Path d="M-8 58L-2 64 9 51" stroke={c.orange} strokeWidth={3} fill="none" />
            )}
          </Layer>
        )}
      </Layer>
      {decision === 'sent' && (
        <>
          <Layer
            motion={motion}
            once
            move={(_, a) => {
              'worklet';
              const k = progress(a, 1.15, 0.47);
              return pose(200, 154, 0, k, k);
            }}
          >
            <Circle r={49} fill={c.ivory} />
            <Path d="M-22 1L-7 16 22 -16" stroke={c.orange} strokeWidth={7} fill="none" />
          </Layer>
          <Layer
            motion={motion}
            once
            move={(_, a) => {
              'worklet';
              const k = progress(a, 1.2, 0.8);
              return pose(200 + k * 105, 143 - k * 77, -0.5, 0.66, k);
            }}
          >
            <Plane colors={c} />
          </Layer>
        </>
      )}
      {decision === 'saved' && (
        <Bubble
          {...scene}
          x={200}
          y={101}
          width={142}
          text={tMobile(language, 'mobile.onboarding.voyage.draft')}
          delay={0.66}
        />
      )}
    </>
  );
}
