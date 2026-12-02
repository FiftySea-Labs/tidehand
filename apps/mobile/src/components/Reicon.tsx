import React from 'react';
import { View } from 'react-native';
import Svg, { Circle, Line, Path, Polyline, Rect } from 'react-native-svg';

export type ReiconName =
  | 'bots'
  | 'flows'
  | 'inbox'
  | 'settings'
  | 'back'
  | 'plus'
  | 'arrowUp'
  | 'stop'
  | 'play'
  | 'copy'
  | 'check'
  | 'chevronRight'
  | 'shieldAlert'
  | 'shieldCheck'
  | 'wifi'
  | 'lock'
  | 'clock'
  | 'fileText'
  | 'mic'
  | 'sliders'
  | 'x'
  | 'chevronDown'
  | 'search'
  | 'moreHorizontal'
  | 'image'
  | 'mapPin';

interface ReiconProps {
  name: ReiconName;
  color: string;
  size?: number;
  strokeWidth?: number;
  boxSize?: number;
}

const BOX_STYLE_CACHE = new Map<
  number,
  { width: number; height: number; alignItems: 'center'; justifyContent: 'center' }
>();

function getBoxStyle(boxSize: number) {
  let cached = BOX_STYLE_CACHE.get(boxSize);
  if (!cached) {
    cached = { width: boxSize, height: boxSize, alignItems: 'center', justifyContent: 'center' };
    BOX_STYLE_CACHE.set(boxSize, cached);
  }
  return cached;
}

/**
 * Reicon-aligned minimalist stroke icons: 18px glyph inside a transparent 24x24 box, 1.5px stroke.
 */
export const Reicon = React.memo(function Reicon({
  name,
  color,
  size = 18,
  strokeWidth = 1.5,
  boxSize = 24,
}: ReiconProps) {
  return (
    <View style={getBoxStyle(boxSize)}>
      <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        {name === 'bots' && (
          <Path
            d="M4.5 6.75A2.75 2.75 0 0 1 7.25 4h9.5a2.75 2.75 0 0 1 2.75 2.75v7.5A2.75 2.75 0 0 1 16.75 17H9.2l-3.95 2.95a.5.5 0 0 1-.75-.43V6.75Z"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'search' && (
          <>
            <Circle cx={11} cy={11} r={6.5} stroke={color} strokeWidth={strokeWidth} />
            <Line x1={15.8} y1={15.8} x2={20} y2={20} stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
          </>
        )}
        {name === 'flows' && (
          <>
            <Rect x={4} y={4} width={16} height={16} rx={3.5} stroke={color} strokeWidth={strokeWidth} />
            <Path
              d="M8.5 12.2 10.9 14.6 15.7 9.4"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {name === 'inbox' && (
          <Path
            d="M4 13.5V6.75A2.75 2.75 0 0 1 6.75 4h10.5A2.75 2.75 0 0 1 20 6.75v6.75M4 13.5h4.5l1.4 2.5h4.2l1.4-2.5H20M4 13.5v3.75A2.75 2.75 0 0 0 6.75 20h10.5A2.75 2.75 0 0 0 20 17.25V13.5"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'settings' && (
          <>
            <Circle cx={12} cy={12} r={3.1} stroke={color} strokeWidth={strokeWidth} />
            <Path
              d="M12 3.5v2.1M12 18.4v2.1M3.5 12h2.1M18.4 12h2.1M5.9 5.9l1.5 1.5M16.6 16.6l1.5 1.5M18.1 5.9l-1.5 1.5M7.4 16.6l-1.5 1.5"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
            />
          </>
        )}
        {name === 'back' && (
          <Path
            d="M15 5.5 8.5 12 15 18.5"
            stroke={color}
            strokeWidth={strokeWidth + 0.25}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'plus' && (
          <Path d="M12 5.5v13M5.5 12h13" stroke={color} strokeWidth={strokeWidth + 0.15} strokeLinecap="round" />
        )}
        {name === 'arrowUp' && (
          <Path
            d="M12 18.5V6M6.5 11.2 12 5.7l5.5 5.5"
            stroke={color}
            strokeWidth={strokeWidth + 0.35}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'stop' && <Rect x={7} y={7} width={10} height={10} rx={2} fill={color} />}
        {name === 'play' && (
          <Path d="M8.5 6.4 17.6 12l-9.1 5.6V6.4Z" stroke={color} strokeWidth={strokeWidth} strokeLinejoin="round" />
        )}
        {name === 'copy' && (
          <>
            <Rect x={9} y={9} width={10} height={10} rx={2} stroke={color} strokeWidth={strokeWidth} />
            <Path
              d="M6.5 15H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v.5"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
            />
          </>
        )}
        {name === 'check' && (
          <Polyline
            points="5.5 12.5 10 17 18.5 7.5"
            stroke={color}
            strokeWidth={strokeWidth + 0.2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'chevronRight' && (
          <Path
            d="M9.5 6.5 15 12l-5.5 5.5"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'shieldAlert' && (
          <>
            <Path
              d="M12 3.5 5 6.3v5.4c0 4.3 2.9 7.5 7 8.8 4.1-1.3 7-4.5 7-8.8V6.3L12 3.5Z"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinejoin="round"
            />
            <Line x1={12} y1={8.5} x2={12} y2={13} stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
            <Circle cx={12} cy={15.8} r={0.8} fill={color} />
          </>
        )}
        {name === 'shieldCheck' && (
          <>
            <Path
              d="M12 3.5 5 6.3v5.4c0 4.3 2.9 7.5 7 8.8 4.1-1.3 7-4.5 7-8.8V6.3L12 3.5Z"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinejoin="round"
            />
            <Path
              d="M9.2 12.1 11.1 14l3.9-4.1"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {name === 'wifi' && (
          <>
            <Path d="M4.5 9.5a11 11 0 0 1 15 0" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
            <Path d="M7.8 13a6.5 6.5 0 0 1 8.4 0" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
            <Circle cx={12} cy={16.5} r={1.1} fill={color} />
          </>
        )}
        {name === 'lock' && (
          <>
            <Rect x={5.5} y={10.5} width={13} height={9.5} rx={2.5} stroke={color} strokeWidth={strokeWidth} />
            <Path
              d="M8.5 10.5V8a3.5 3.5 0 1 1 7 0v2.5"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
            />
          </>
        )}
        {name === 'clock' && (
          <>
            <Circle cx={12} cy={12} r={8} stroke={color} strokeWidth={strokeWidth} />
            <Path
              d="M12 7.8V12l2.8 1.8"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {name === 'fileText' && (
          <>
            <Path
              d="M7 3.8h6.8L18 8v12.2a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 20.2V5.3A1.5 1.5 0 0 1 7.5 3.8Z"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinejoin="round"
            />
            <Line x1={9} y1={12} x2={15} y2={12} stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
            <Line x1={9} y1={15.5} x2={13.5} y2={15.5} stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
          </>
        )}
        {name === 'mic' && (
          <>
            <Rect x={9} y={3.8} width={6} height={10} rx={3} stroke={color} strokeWidth={strokeWidth} />
            <Path d="M6.5 11.5a5.5 5.5 0 0 0 11 0" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
            <Line x1={12} y1={17} x2={12} y2={20.2} stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
            <Line
              x1={9.2}
              y1={20.2}
              x2={14.8}
              y2={20.2}
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
            />
          </>
        )}
        {name === 'sliders' && (
          <>
            <Line x1={4.5} y1={7.5} x2={19.5} y2={7.5} stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
            <Circle cx={9} cy={7.5} r={2} fill={color} />
            <Line
              x1={4.5}
              y1={16.5}
              x2={19.5}
              y2={16.5}
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
            />
            <Circle cx={15} cy={16.5} r={2} fill={color} />
          </>
        )}
        {name === 'x' && (
          <>
            <Line
              x1={6.5}
              y1={6.5}
              x2={17.5}
              y2={17.5}
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
            />
            <Line
              x1={17.5}
              y1={6.5}
              x2={6.5}
              y2={17.5}
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
            />
          </>
        )}
        {name === 'chevronDown' && (
          <Path
            d="M6.5 9.5 12 15l5.5-5.5"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'moreHorizontal' && (
          <>
            <Circle cx={6} cy={12} r={1.35} fill={color} />
            <Circle cx={12} cy={12} r={1.35} fill={color} />
            <Circle cx={18} cy={12} r={1.35} fill={color} />
          </>
        )}
        {name === 'image' && (
          <>
            <Rect x={3.5} y={4.5} width={17} height={15} rx={3} stroke={color} strokeWidth={strokeWidth} />
            <Circle cx={9} cy={9.5} r={1.4} fill={color} />
            <Path
              d="M5.5 17.5 10.5 12.5 13.5 15.5 16 13 19.5 17"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {name === 'mapPin' && (
          <>
            <Path
              d="M12 21s-6.5-5.35-6.5-10.5a6.5 6.5 0 1 1 13 0C18.5 15.65 12 21 12 21Z"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Circle cx={12} cy={10.5} r={2.25} stroke={color} strokeWidth={strokeWidth} />
          </>
        )}
      </Svg>
    </View>
  );
});
