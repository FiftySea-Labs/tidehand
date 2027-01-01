import React from 'react';
import Svg, { Line, Path, Rect } from 'react-native-svg';

export type FormatGlyphName =
  | 'h1'
  | 'h2'
  | 'h3'
  | 'bold'
  | 'italic'
  | 'code'
  | 'link'
  | 'bulletList'
  | 'orderedList'
  | 'taskList'
  | 'wikiLink'
  | 'table'
  | 'quote'
  | 'math'
  | 'divider';

/**
 * Crisp 1.5px-stroke editorial formatting vector icons matching TideHand's Reicon geometry,
 * replacing raw ASCII/Unicode character strings in the Mobile & iPad Markdown toolbar.
 */
export const MobileFormatGlyph = React.memo(function MobileFormatGlyph(props: {
  name: FormatGlyphName;
  color: string;
  size?: number;
}) {
  const { name, color, size = 16 } = props;
  const sw = 1.6;

  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      {name === 'h1' && (
        <Path
          d="M4 6v12M12 6v12M4 12h8M16.5 11.5 18.5 10v8"
          stroke={color}
          strokeWidth={sw}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      {name === 'h2' && (
        <Path
          d="M4 6v12M12 6v12M4 12h8M15.8 12a2.1 2.1 0 0 1 4.1.6c0 1.5-4.1 3.4-4.1 5.4h4.3"
          stroke={color}
          strokeWidth={sw}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      {name === 'h3' && (
        <Path
          d="M4 6v12M12 6v12M4 12h8M15.8 10.6a2.1 1.8 0 0 1 3.9.9c0 1.1-1 1.9-2.2 1.9 1.3 0 2.4.8 2.4 2.1a2.2 2 0 0 1-4.1 1"
          stroke={color}
          strokeWidth={sw}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      {name === 'bold' && (
        <Path
          d="M7 5h6a3.5 3.5 0 0 1 0 7H7V5Zm0 7h7a3.5 3.5 0 0 1 0 7H7v-7Z"
          stroke={color}
          strokeWidth={1.8}
          strokeLinejoin="round"
        />
      )}
      {name === 'italic' && (
        <Path d="M14 5h-4m4 0h3m-3 0-4 14m0 0H7m3 0h4" stroke={color} strokeWidth={sw} strokeLinecap="round" />
      )}
      {name === 'code' && (
        <Path
          d="m8.5 8.5-4 3.5 4 3.5m7-7 4 3.5-4 3.5m-2-9-3 11"
          stroke={color}
          strokeWidth={sw}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      {name === 'link' && (
        <Path
          d="M10 13a4.5 4.5 0 0 0 6.36 0l2.12-2.12a4.5 4.5 0 0 0-6.36-6.36L10.9 5.74M14 11a4.5 4.5 0 0 0-6.36 0l-2.12 2.12a4.5 4.5 0 0 0 6.36 6.36l1.22-1.22"
          stroke={color}
          strokeWidth={sw}
          strokeLinecap="round"
        />
      )}
      {name === 'bulletList' && (
        <>
          <Line x1={9} y1={7} x2={20} y2={7} stroke={color} strokeWidth={sw} strokeLinecap="round" />
          <Line x1={9} y1={12} x2={20} y2={12} stroke={color} strokeWidth={sw} strokeLinecap="round" />
          <Line x1={9} y1={17} x2={20} y2={17} stroke={color} strokeWidth={sw} strokeLinecap="round" />
          <Rect x={4} y={5.8} width={2.4} height={2.4} rx={1.2} fill={color} />
          <Rect x={4} y={10.8} width={2.4} height={2.4} rx={1.2} fill={color} />
          <Rect x={4} y={15.8} width={2.4} height={2.4} rx={1.2} fill={color} />
        </>
      )}
      {name === 'orderedList' && (
        <Path
          d="M10 7h10M10 12h10M10 17h10M4.5 5.8 5.6 5v4M4.2 11.4a1.3 1.1 0 0 1 2.4.4c0 .9-2.4 1.9-2.4 2.9h2.5M4.2 16.3h2.3l-1.3 1.4a1.2 1.1 0 0 1 1.3 1.1c0 .7-.6 1.1-1.5 1.1-.5 0-.9-.2-1.1-.4"
          stroke={color}
          strokeWidth={1.45}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      {name === 'taskList' && (
        <>
          <Rect x={4} y={5} width={16} height={14} rx={3} stroke={color} strokeWidth={sw} />
          <Path
            d="m8.5 12.2 2.4 2.4 4.8-5"
            stroke={color}
            strokeWidth={sw}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )}
      {name === 'wikiLink' && (
        <Path
          d="M8.5 6H6v12h2.5M15.5 6H18v12h-2.5M11 8.5H9.5v7H11M13 8.5h1.5v7H13"
          stroke={color}
          strokeWidth={1.5}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      {name === 'table' && (
        <>
          <Rect x={3.5} y={5} width={17} height={14} rx={2.5} stroke={color} strokeWidth={sw} />
          <Line x1={3.5} y1={10} x2={20.5} y2={10} stroke={color} strokeWidth={sw} />
          <Line x1={12} y1={5} x2={12} y2={19} stroke={color} strokeWidth={sw} />
        </>
      )}
      {name === 'quote' && (
        <Path d="M6 7v10M10.5 9h9M10.5 14h6.5" stroke={color} strokeWidth={sw} strokeLinecap="round" />
      )}
      {name === 'math' && (
        <Path d="M18 6H7l6 6-6 6h11" stroke={color} strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round" />
      )}
      {name === 'divider' && (
        <Line x1={4} y1={12} x2={20} y2={12} stroke={color} strokeWidth={sw} strokeLinecap="round" />
      )}
    </Svg>
  );
});
