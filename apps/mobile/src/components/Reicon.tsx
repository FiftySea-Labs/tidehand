import React from 'react';
import { View } from 'react-native';
import Svg, { Circle, Line, Path, Polyline, Rect } from 'react-native-svg';

export type ReiconName =
  | 'bot'
  | 'bots'
  | 'flows'
  | 'inbox'
  | 'settings'
  | 'back'
  | 'plus'
  | 'arrowUp'
  | 'arrowDown'
  | 'stop'
  | 'play'
  | 'pause'
  | 'copy'
  | 'check'
  | 'chevronLeft'
  | 'chevronRight'
  | 'chevronUp'
  | 'shieldAlert'
  | 'shieldCheck'
  | 'wifi'
  | 'lock'
  | 'clock'
  | 'fileText'
  | 'mic'
  | 'sliders'
  | 'sparkles'
  | 'star'
  | 'pin'
  | 'x'
  | 'chevronDown'
  | 'search'
  | 'moreHorizontal'
  | 'image'
  | 'mapPin'
  | 'library'
  | 'share'
  | 'arrowUpRight'
  | 'send'
  | 'grid'
  | 'list'
  | 'table'
  | 'presentation'
  | 'film'
  | 'filePdf'
  | 'folder'
  | 'download'
  | 'alertCircle'
  | 'checkCircle'
  | 'closeCircle'
  | 'refresh'
  | 'reply'
  | 'fork'
  | 'volume'
  | 'archive'
  | 'restore'
  | 'undo'
  | 'redo'
  | 'sidebar'
  | 'globe'
  | 'gitPullRequest'
  | 'circleDot'
  | 'fileCode'
  | 'file'
  | 'fileAudio'
  | 'database'
  | 'users'
  | 'gitCommit'
  | 'gitRepo'
  | 'tag'
  | 'messageSquare'
  | 'mail'
  | 'layers'
  | 'laptop'
  | 'qrCode'
  | 'keyboard'
  | 'activity'
  | 'edit'
  | 'maximize'
  | 'trash'
  | 'camera'
  | 'clipboard'
  | 'textCursor'
  | 'calendar'
  | 'squarePen'
  | 'atSign';

interface ReiconProps {
  name: ReiconName;
  color: string;
  size?: number;
  strokeWidth?: number;
  boxSize?: number;
  filled?: boolean;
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
  filled = false,
}: ReiconProps) {
  return (
    <View style={getBoxStyle(boxSize)}>
      <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
        {name === 'bot' && (
          <>
            <Rect x={4} y={6.75} width={16} height={12} rx={3.25} stroke={color} strokeWidth={strokeWidth} />
            <Path d="M12 3.5v3.25" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
            <Circle cx={9.2} cy={12.75} r={1.15} fill={color} />
            <Circle cx={14.8} cy={12.75} r={1.15} fill={color} />
          </>
        )}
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
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'plus' && (
          <Path d="M12 5.5v13M5.5 12h13" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
        )}
        {name === 'arrowUp' && (
          <Path
            d="M12 18.5V6M6.5 11.2 12 5.7l5.5 5.5"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'arrowDown' && (
          <Path
            d="M12 5.5V18M6.5 12.8 12 18.3l5.5-5.5"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'stop' && <Rect x={7} y={7} width={10} height={10} rx={2} fill={color} />}
        {name === 'play' && (
          <Path d="M8.5 6.4 17.6 12l-9.1 5.6V6.4Z" stroke={color} strokeWidth={strokeWidth} strokeLinejoin="round" />
        )}
        {name === 'pause' && (
          <>
            <Rect x={6.5} y={5.5} width={3.5} height={13} rx={1.2} stroke={color} strokeWidth={strokeWidth} />
            <Rect x={14} y={5.5} width={3.5} height={13} rx={1.2} stroke={color} strokeWidth={strokeWidth} />
          </>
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
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'chevronLeft' && (
          <Path
            d="M14.5 6.5 9 12l5.5 5.5"
            stroke={color}
            strokeWidth={strokeWidth}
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
        {name === 'chevronUp' && (
          <Path
            d="M6.5 14.5 12 9l5.5 5.5"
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
        {name === 'library' && (
          <>
            <Line x1={5.5} y1={5} x2={5.5} y2={19} stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
            <Line x1={9.5} y1={5} x2={9.5} y2={19} stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
            <Line x1={13.5} y1={6} x2={13.5} y2={19} stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
            <Path d="M16.8 6.4 19.6 18.6" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
          </>
        )}
        {name === 'share' && (
          <>
            <Path
              d="M12 14.5V4.5M8.2 8.2 12 4.4l3.8 3.8"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Path
              d="M5.5 12.5v5a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2v-5"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {name === 'arrowUpRight' && (
          <Path
            d="M7 17 17 7M9.5 7H17v7.5"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'send' && (
          <Path
            d="M20 4.5 11 13.5M20 4.5l-5.6 15.2-3.4-6.2-6.2-3.4L20 4.5Z"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'grid' && (
          <>
            <Rect x={4.5} y={4.5} width={6} height={6} rx={1.5} stroke={color} strokeWidth={strokeWidth} />
            <Rect x={13.5} y={4.5} width={6} height={6} rx={1.5} stroke={color} strokeWidth={strokeWidth} />
            <Rect x={4.5} y={13.5} width={6} height={6} rx={1.5} stroke={color} strokeWidth={strokeWidth} />
            <Rect x={13.5} y={13.5} width={6} height={6} rx={1.5} stroke={color} strokeWidth={strokeWidth} />
          </>
        )}
        {name === 'list' && (
          <>
            <Line x1={8.5} y1={7} x2={19.5} y2={7} stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
            <Line x1={8.5} y1={12} x2={19.5} y2={12} stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
            <Line x1={8.5} y1={17} x2={19.5} y2={17} stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
            <Circle cx={5} cy={7} r={1} fill={color} />
            <Circle cx={5} cy={12} r={1} fill={color} />
            <Circle cx={5} cy={17} r={1} fill={color} />
          </>
        )}
        {name === 'table' && (
          <>
            <Rect x={4} y={5} width={16} height={14} rx={2.5} stroke={color} strokeWidth={strokeWidth} />
            <Line x1={4} y1={10} x2={20} y2={10} stroke={color} strokeWidth={strokeWidth} />
            <Line x1={4} y1={14.5} x2={20} y2={14.5} stroke={color} strokeWidth={strokeWidth} />
            <Line x1={10} y1={10} x2={10} y2={19} stroke={color} strokeWidth={strokeWidth} />
          </>
        )}
        {name === 'presentation' && (
          <>
            <Rect x={4} y={4.5} width={16} height={11} rx={2.2} stroke={color} strokeWidth={strokeWidth} />
            <Line x1={12} y1={15.5} x2={12} y2={19.5} stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
            <Line
              x1={8.5}
              y1={19.5}
              x2={15.5}
              y2={19.5}
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
            />
          </>
        )}
        {name === 'film' && (
          <>
            <Rect x={4} y={5} width={16} height={14} rx={2.5} stroke={color} strokeWidth={strokeWidth} />
            <Line x1={8} y1={5} x2={8} y2={19} stroke={color} strokeWidth={strokeWidth} />
            <Line x1={16} y1={5} x2={16} y2={19} stroke={color} strokeWidth={strokeWidth} />
            <Line x1={4} y1={12} x2={20} y2={12} stroke={color} strokeWidth={strokeWidth} />
          </>
        )}
        {name === 'filePdf' && (
          <>
            <Path
              d="M7 3.8h6.8L18 8v12.2a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 20.2V5.3A1.5 1.5 0 0 1 7.5 3.8Z"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinejoin="round"
            />
            <Path
              d="M9.5 15.8v-4.6h1.8a1.4 1.4 0 0 1 0 2.8H9.5"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {name === 'folder' && (
          <Path
            d="M4 7.2A2.2 2.2 0 0 1 6.2 5h3.5l1.9 2.2h6.2A2.2 2.2 0 0 1 20 9.4v7.4A2.2 2.2 0 0 1 17.8 19H6.2A2.2 2.2 0 0 1 4 16.8V7.2Z"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinejoin="round"
          />
        )}
        {name === 'download' && (
          <>
            <Path
              d="M12 4.5v10M8.2 10.8 12 14.6l3.8-3.8"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Path d="M5 17.5h14" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
          </>
        )}
        {name === 'alertCircle' && (
          <>
            <Circle cx={12} cy={12} r={9} stroke={color} strokeWidth={strokeWidth} />
            <Line x1={12} y1={8} x2={12} y2={12.4} stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
            <Circle cx={12} cy={16} r={0.9} fill={color} />
          </>
        )}
        {name === 'checkCircle' && (
          <>
            <Circle cx={12} cy={12} r={9} stroke={color} strokeWidth={strokeWidth} />
            <Path
              d="M8.5 12.4 10.8 14.7 15.6 9.6"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {name === 'closeCircle' && (
          <>
            <Circle cx={12} cy={12} r={9} stroke={color} strokeWidth={strokeWidth} />
            <Path
              d="M9.2 9.2 14.8 14.8M14.8 9.2 9.2 14.8"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
            />
          </>
        )}
        {name === 'refresh' && (
          <>
            <Path
              d="M20 12a8 8 0 1 1-2.3-5.6L20 8.5"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Polyline
              points="20 4.5 20 8.5 16 8.5"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {name === 'sidebar' && (
          <>
            <Rect x={3.8} y={4.8} width={16.4} height={14.4} rx={2.5} stroke={color} strokeWidth={strokeWidth} />
            <Line x1={9.2} y1={4.8} x2={9.2} y2={19.2} stroke={color} strokeWidth={strokeWidth} />
          </>
        )}
        {name === 'sparkles' && (
          <>
            <Path
              d="M12 3.5 13.9 9.1 19.5 11 13.9 12.9 12 18.5 10.1 12.9 4.5 11 10.1 9.1 12 3.5Z"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinejoin="round"
            />
            <Path d="M18.5 4v3M17 5.5h3" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
          </>
        )}
        {name === 'star' && (
          <Path
            d="M12 3.8 14.5 9l5.7.8-4.1 4 1 5.6L12 16.7 6.9 19.4l1-5.6-4.1-4L9.5 9 12 3.8Z"
            fill={filled ? color : 'none'}
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinejoin="round"
          />
        )}
        {name === 'pin' && (
          <Path
            d="M14.5 4.5 19.5 9.5 17.3 11.7l-.5 2.8-2.3 2.3-4.3-4.3-4.7 4.7M9.7 13.8 7.5 11.6l2.3-2.3 2.8-.5 1.9-4.3Z"
            fill={filled ? color : 'none'}
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'reply' && (
          <Path
            d="M9.5 7.5 4.5 12l5 4.5M5 12h9.5a5 5 0 0 1 5 5v1.5"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'fork' && (
          <>
            <Circle cx={7} cy={6.5} r={2} stroke={color} strokeWidth={strokeWidth} />
            <Circle cx={17} cy={6.5} r={2} stroke={color} strokeWidth={strokeWidth} />
            <Circle cx={12} cy={17.5} r={2} stroke={color} strokeWidth={strokeWidth} />
            <Path
              d="M7 8.5v2a3 3 0 0 0 3 3h4a3 3 0 0 0 3-3v-2M12 13.5v2"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
            />
          </>
        )}
        {name === 'volume' && (
          <>
            <Path
              d="M5 10h3.2l4.3-3.5v11L8.2 14H5a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1Z"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinejoin="round"
            />
            <Path
              d="M16 9a4.5 4.5 0 0 1 0 6M18.5 6.8a7.8 7.8 0 0 1 0 10.4"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
            />
          </>
        )}
        {name === 'archive' && (
          <>
            <Rect x={4} y={4.5} width={16} height={4} rx={1.5} stroke={color} strokeWidth={strokeWidth} />
            <Path
              d="M5.5 8.5v9.2A1.8 1.8 0 0 0 7.3 19.5h9.4a1.8 1.8 0 0 0 1.8-1.8V8.5M10 12.5h4"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {name === 'restore' && (
          <>
            <Path
              d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 9"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Polyline
              points="4.5 5 4.5 9 8.5 9"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {name === 'undo' && (
          <Path
            d="M8.5 8 4.5 12l4 4M5 12h9.5a4.5 4.5 0 1 1 0 9H12"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'redo' && (
          <Path
            d="M15.5 8 19.5 12l-4 4M19 12H9.5a4.5 4.5 0 1 0 0 9H12"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'globe' && (
          <>
            <Circle cx={12} cy={12} r={8.5} stroke={color} strokeWidth={strokeWidth} />
            <Line x1={3.8} y1={12} x2={20.2} y2={12} stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
            <Path
              d="M12 3.5a13 13 0 0 1 3.4 8.5A13 13 0 0 1 12 20.5 13 13 0 0 1 8.6 12 13 13 0 0 1 12 3.5Z"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {name === 'gitPullRequest' && (
          <>
            <Circle cx={6.5} cy={6} r={2.2} stroke={color} strokeWidth={strokeWidth} />
            <Circle cx={6.5} cy={18} r={2.2} stroke={color} strokeWidth={strokeWidth} />
            <Circle cx={17.5} cy={18} r={2.2} stroke={color} strokeWidth={strokeWidth} />
            <Path
              d="M6.5 8.2v7.6M13 6h2.2A2.3 2.3 0 0 1 17.5 8.3v7.5M14.5 3.8 12.3 6l2.2 2.2"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {name === 'circleDot' && (
          <>
            <Circle cx={12} cy={12} r={8.5} stroke={color} strokeWidth={strokeWidth} />
            <Circle cx={12} cy={12} r={2} fill={color} />
          </>
        )}
        {name === 'fileCode' && (
          <>
            <Path
              d="M14.2 3.5H7.2A2.2 2.2 0 0 0 5 5.7v12.6a2.2 2.2 0 0 0 2.2 2.2h9.6a2.2 2.2 0 0 0 2.2-2.2V8.3l-4.8-4.8Z"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Path
              d="m9.8 14.8-2-2 2-2m4.4 0 2 2-2 2"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {name === 'mail' && (
          <>
            <Rect x={3.5} y={5.5} width={17} height={13} rx={2.2} stroke={color} strokeWidth={strokeWidth} />
            <Path
              d="m4.3 7 7.7 5.8L19.7 7"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {name === 'layers' && (
          <>
            <Path
              d="M12 3.75 3.5 8.25 12 12.75l8.5-4.5L12 3.75Z"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Path
              d="m3.5 12.25 8.5 4.5 8.5-4.5"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Path
              d="m3.5 16.25 8.5 4.5 8.5-4.5"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {name === 'file' && (
          <>
            <Path
              d="M14.2 3.5H7.2A2.2 2.2 0 0 0 5 5.7v12.6a2.2 2.2 0 0 0 2.2 2.2h9.6a2.2 2.2 0 0 0 2.2-2.2V8.3l-4.8-4.8Z"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Path
              d="M14 3.5v4.8h5"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {name === 'fileAudio' && (
          <>
            <Path
              d="M9.75 17.25V6.75l9-2.25v10.5"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Circle cx={7.25} cy={17.25} r={2.5} stroke={color} strokeWidth={strokeWidth} />
            <Circle cx={16.25} cy={15} r={2.5} stroke={color} strokeWidth={strokeWidth} />
          </>
        )}
        {name === 'database' && (
          <>
            <Path
              d="M5 6.5c0 1.66 3.13 3 7 3s7-1.34 7-3-3.13-3-7-3-7 1.34-7 3Z"
              stroke={color}
              strokeWidth={strokeWidth}
            />
            <Path
              d="M5 6.5v11c0 1.66 3.13 3 7 3s7-1.34 7-3v-11M5 12c0 1.66 3.13 3 7 3s7-1.34 7-3"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
            />
          </>
        )}
        {name === 'users' && (
          <>
            <Circle cx={9} cy={8.25} r={3} stroke={color} strokeWidth={strokeWidth} />
            <Path
              d="M3.75 19.25c.55-2.85 2.6-4.5 5.25-4.5s4.7 1.65 5.25 4.5"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
            />
            <Circle cx={16.25} cy={9} r={2.25} stroke={color} strokeWidth={strokeWidth} />
            <Path
              d="M17 14.5c1.7.4 3.05 1.65 3.4 3.75"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
            />
          </>
        )}
        {name === 'gitCommit' && (
          <>
            <Circle cx={12} cy={12} r={3.25} stroke={color} strokeWidth={strokeWidth} />
            <Path d="M3.5 12h5.25M15.25 12h5.25" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
          </>
        )}
        {name === 'gitRepo' && (
          <>
            <Path
              d="M5.25 4.75A2.25 2.25 0 0 1 7.5 2.5h11.25v17.25H7.5a2.25 2.25 0 0 0-2.25 2.25V4.75Z"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Path
              d="M5.25 18.25A2.25 2.25 0 0 1 7.5 16h11.25"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
            />
          </>
        )}
        {name === 'tag' && (
          <>
            <Path
              d="M12.6 3.75H5.6A1.85 1.85 0 0 0 3.75 5.6v7a1.85 1.85 0 0 0 .55 1.32l7.35 7.35a1.85 1.85 0 0 0 2.63 0l6.98-6.98a1.85 1.85 0 0 0 0-2.63l-7.35-7.35a1.85 1.85 0 0 0-1.31-.56Z"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Circle cx={8.6} cy={8.6} r={1.25} fill={color} />
          </>
        )}
        {name === 'messageSquare' && (
          <Path
            d="M4.5 6.4A2.6 2.6 0 0 1 7.1 3.8h9.8a2.6 2.6 0 0 1 2.6 2.6v6.8a2.6 2.6 0 0 1-2.6 2.6h-6.1l-4.5 3.7v-3.7h-.2a2.6 2.6 0 0 1-1.6-2.6V6.4Z"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'atSign' && (
          <>
            <Circle cx={12} cy={12} r={3.75} stroke={color} strokeWidth={strokeWidth} />
            <Path
              d="M15.75 8.5v4.25a2.5 2.5 0 0 0 5 0V12a8.75 8.75 0 1 0-3.5 7"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {name === 'laptop' && (
          <>
            <Rect x={4.25} y={5} width={15.5} height={10.5} rx={2} stroke={color} strokeWidth={strokeWidth} />
            <Path d="M2.5 18.25h19" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
          </>
        )}
        {name === 'qrCode' && (
          <>
            <Rect x={3.75} y={3.75} width={6.25} height={6.25} rx={1.25} stroke={color} strokeWidth={strokeWidth} />
            <Rect x={14} y={3.75} width={6.25} height={6.25} rx={1.25} stroke={color} strokeWidth={strokeWidth} />
            <Rect x={3.75} y={14} width={6.25} height={6.25} rx={1.25} stroke={color} strokeWidth={strokeWidth} />
            <Path
              d="M14.25 14.25h2v2h-2zm3.75 0h2.25v2.25M14.25 18.25v2h2m2-1.75h2v1.75"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {name === 'keyboard' && (
          <>
            <Rect x={3} y={5.75} width={18} height={12.5} rx={2.5} stroke={color} strokeWidth={strokeWidth} />
            <Path
              d="M7 9.75h.01M10.33 9.75h.01M13.66 9.75h.01M17 9.75h.01M7 12.75h.01M10.33 12.75h.01M13.66 12.75h.01M17 12.75h.01M8.5 15.5h7"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
            />
          </>
        )}
        {name === 'activity' && (
          <Path
            d="M3 12h4l2.5-7 5 14 2.5-7H21"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'edit' && (
          <Path
            d="M15.8 4.4a2.1 2.1 0 0 1 2.97 2.97L8.6 17.54l-4.1 1.13 1.13-4.1L15.8 4.4Z"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'maximize' && (
          <Path
            d="M14.5 4.5h5v5M19.5 4.5 13.75 10.25M9.5 19.5h-5v-5M4.5 19.5l5.75-5.75"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {name === 'trash' && (
          <>
            <Path
              d="M4.5 6.75h15M9.5 6.75V5a1.25 1.25 0 0 1 1.25-1.25h2.5A1.25 1.25 0 0 1 14.5 5v1.75M6.5 6.75l.85 11.7a1.5 1.5 0 0 0 1.5 1.3h6.3a1.5 1.5 0 0 0 1.5-1.3l.85-11.7"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Path d="M10 10.75v5.5M14 10.75v5.5" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
          </>
        )}
        {name === 'camera' && (
          <>
            <Path
              d="M4 8.75A2.25 2.25 0 0 1 6.25 6.5h2.05l1.2-1.75h5l1.2 1.75h2.05A2.25 2.25 0 0 1 20 8.75v8A2.25 2.25 0 0 1 17.75 19H6.25A2.25 2.25 0 0 1 4 16.75v-8Z"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Circle cx={12} cy={12.5} r={3.1} stroke={color} strokeWidth={strokeWidth} />
          </>
        )}
        {name === 'clipboard' && (
          <>
            <Path
              d="M8.75 4.75H7a2 2 0 0 0-2 2v11.5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V6.75a2 2 0 0 0-2-2h-1.75"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Rect x={8.75} y={3.25} width={6.5} height={3} rx={1} stroke={color} strokeWidth={strokeWidth} />
            <Path d="M8.75 11.5h6.5M8.75 15h4.25" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
          </>
        )}
        {name === 'textCursor' && (
          <>
            <Path
              d="M9 4.75h1.25A1.75 1.75 0 0 1 12 6.5v11a1.75 1.75 0 0 1-1.75 1.75H9M15 4.75h-1.25A1.75 1.75 0 0 0 12 6.5v11a1.75 1.75 0 0 0 1.75 1.75H15"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Path
              d="M5.25 9.25h3.25M15.5 9.25h3.25M5.25 14.75h3.25M15.5 14.75h3.25"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
            />
          </>
        )}
        {name === 'calendar' && (
          <>
            <Rect x={3.75} y={5.25} width={16.5} height={15} rx={2.5} stroke={color} strokeWidth={strokeWidth} />
            <Line x1={3.75} y1={9.75} x2={20.25} y2={9.75} stroke={color} strokeWidth={strokeWidth} />
            <Line x1={8} y1={3.5} x2={8} y2={6.75} stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
            <Line x1={16} y1={3.5} x2={16} y2={6.75} stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
          </>
        )}
        {name === 'squarePen' && (
          <>
            <Path
              d="M12 4.25H7.25a3 3 0 0 0-3 3v9.5a3 3 0 0 0 3 3h9.5a3 3 0 0 0 3-3V12"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Path
              d="M18.375 3.625a1.85 1.85 0 0 1 2.616 2.616l-8.116 8.116-3.375.75.75-3.375 8.125-8.107Z"
              stroke={color}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
      </Svg>
    </View>
  );
});
