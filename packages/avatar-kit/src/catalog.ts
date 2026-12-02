/**
 * Platform-agnostic geometric vector definitions for TideHand BOT companions
 * (Tidekin flat geometric + optional Pixel sprites) and Flow engineering symbols.
 *
 * Structured primitives render identically in SolidJS SVG (Desktop) and
 * `react-native-svg` (Mobile) with zero raw HTML parsing or external dependencies.
 */

export type AvatarSvgPrimitive =
  | {
      tag: 'path';
      d: string;
      fill?: 'currentColor' | 'none';
      stroke?: 'currentColor' | 'none';
      strokeWidth?: number;
    }
  | {
      tag: 'circle';
      cx: number;
      cy: number;
      r: number;
      fill?: 'currentColor' | 'none';
      stroke?: 'currentColor' | 'none';
      strokeWidth?: number;
    }
  | {
      tag: 'rect';
      x: number;
      y: number;
      width: number;
      height: number;
      rx?: number;
      fill?: 'currentColor' | 'none';
      stroke?: 'currentColor' | 'none';
      strokeWidth?: number;
    }
  | {
      tag: 'line';
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      strokeWidth?: number;
    }
  | {
      tag: 'ellipse';
      cx: number;
      cy: number;
      rx: number;
      ry: number;
      fill?: 'currentColor' | 'none';
      stroke?: 'currentColor' | 'none';
      strokeWidth?: number;
    };

export const TIDEKIN_SHAPE_IDS = [
  'tide',
  'pebble',
  'cat',
  'bear',
  'owl',
  'sprout',
  'cloud',
  'ghost',
  'robot',
  'drop',
  'hex',
  'star',
] as const;
export type TidekinShapeId = (typeof TIDEKIN_SHAPE_IDS)[number];

export interface TidekinShapeDef {
  id: TidekinShapeId;
  eyeY: number;
  primitives: readonly AvatarSvgPrimitive[];
}

export const TIDEKIN_SHAPES: Readonly<Record<TidekinShapeId, TidekinShapeDef>> = {
  tide: {
    id: 'tide',
    eyeY: 24,
    primitives: [
      {
        tag: 'path',
        d: 'M10 34V21C10 13.5 16 8.5 24 8.5C30 8.5 34.8 11.4 36.8 15.8C37.6 17.5 38 19.3 38 21.5V33.5C38 36.8 35.4 39 32 39H15.5C12.2 39 10 37 10 34Z',
      },
      { tag: 'circle', cx: 33.5, cy: 11.5, r: 3.2 },
    ],
  },
  pebble: {
    id: 'pebble',
    eyeY: 24.5,
    primitives: [{ tag: 'rect', x: 8, y: 10, width: 32, height: 28, rx: 14 }],
  },
  cat: {
    id: 'cat',
    eyeY: 26,
    primitives: [
      {
        tag: 'path',
        d: 'M11 19L12.2 9.5C12.4 8.3 13.8 7.8 14.7 8.6L21 14H27L33.3 8.6C34.2 7.8 35.6 8.3 35.8 9.5L37 19C38.6 21.2 39.5 23.8 39.5 26.8C39.5 34 33.4 39 24 39C14.6 39 8.5 34 8.5 26.8C8.5 23.8 9.4 21.2 11 19Z',
      },
    ],
  },
  bear: {
    id: 'bear',
    eyeY: 25.5,
    primitives: [
      { tag: 'circle', cx: 13.5, cy: 14, r: 5.5 },
      { tag: 'circle', cx: 34.5, cy: 14, r: 5.5 },
      { tag: 'rect', x: 9, y: 13, width: 30, height: 26, rx: 13 },
    ],
  },
  owl: {
    id: 'owl',
    eyeY: 25,
    primitives: [
      {
        tag: 'path',
        d: 'M12 12L17.5 14.5C19.5 13.5 21.7 13 24 13C26.3 13 28.5 13.5 30.5 14.5L36 12L35 19C37.2 21.6 38.5 24.8 38.5 28C38.5 34.8 32.2 39.5 24 39.5C15.8 39.5 9.5 34.8 9.5 28C9.5 24.8 10.8 21.6 13 19L12 12Z',
      },
    ],
  },
  sprout: {
    id: 'sprout',
    eyeY: 27,
    primitives: [
      {
        tag: 'path',
        d: 'M24 15V10.5M24 11.5C24 8 27.5 6.5 31 7.2C30.4 10.7 27.8 12.2 24 11.5Z',
        fill: 'currentColor',
        stroke: 'currentColor',
        strokeWidth: 2.6,
      },
      { tag: 'rect', x: 9.5, y: 15, width: 29, height: 24.5, rx: 12.2 },
    ],
  },
  cloud: {
    id: 'cloud',
    eyeY: 25.5,
    primitives: [
      { tag: 'circle', cx: 16.5, cy: 24, r: 8 },
      { tag: 'circle', cx: 24.5, cy: 19.5, r: 9.2 },
      { tag: 'circle', cx: 32.5, cy: 24.5, r: 7.2 },
      { tag: 'rect', x: 11, y: 24, width: 26.5, height: 12.5, rx: 6.2 },
    ],
  },
  ghost: {
    id: 'ghost',
    eyeY: 22.5,
    primitives: [
      {
        tag: 'path',
        d: 'M10.5 23.5C10.5 15 16.5 9 24 9C31.5 9 37.5 15 37.5 23.5V35.5C37.5 37.2 35.6 38.2 34.2 37.2L31.4 35.1C30.3 34.3 28.8 34.3 27.7 35.1L25.6 36.7C24.6 37.4 23.4 37.4 22.4 36.7L20.3 35.1C19.2 34.3 17.7 34.3 16.6 35.1L13.8 37.2C12.4 38.2 10.5 37.2 10.5 35.5V23.5Z',
      },
    ],
  },
  robot: {
    id: 'robot',
    eyeY: 25.5,
    primitives: [
      { tag: 'line', x1: 24, y1: 8.5, x2: 24, y2: 13.5, strokeWidth: 2.6 },
      { tag: 'circle', cx: 24, cy: 7.5, r: 2.6 },
      { tag: 'rect', x: 9, y: 13.5, width: 30, height: 24.5, rx: 8.5 },
    ],
  },
  drop: {
    id: 'drop',
    eyeY: 27.5,
    primitives: [
      {
        tag: 'path',
        d: 'M24 7.5C24 7.5 37.5 20.5 37.5 28.2C37.5 35.2 31.6 39.5 24 39.5C16.4 39.5 10.5 35.2 10.5 28.2C10.5 20.5 24 7.5 24 7.5Z',
      },
    ],
  },
  hex: {
    id: 'hex',
    eyeY: 25,
    primitives: [
      {
        tag: 'path',
        d: 'M21 9.5C22.8 8.4 25.2 8.4 27 9.5L36.5 15C38.3 16 39.4 18 39.4 20.1V29.9C39.4 32 38.3 34 36.5 35L27 40.5C25.2 41.6 22.8 41.6 21 40.5L11.5 35C9.7 34 8.6 32 8.6 29.9V20.1C8.6 18 9.7 16 11.5 15L21 9.5Z',
      },
    ],
  },
  star: {
    id: 'star',
    eyeY: 24.5,
    primitives: [
      {
        tag: 'path',
        d: 'M24 7.5C26.2 7.5 28.1 12.2 30.8 14.5C33.5 16.8 39.5 17.5 39.5 21C39.5 24.5 34.5 27 33.8 30.5C33.1 34 33.5 39.2 29.8 39.8C26.5 40.3 25.5 36.5 24 36.5C22.5 36.5 21.5 40.3 18.2 39.8C14.5 39.2 14.9 34 14.2 30.5C13.5 27 8.5 24.5 8.5 21C8.5 17.5 14.5 16.8 17.2 14.5C19.9 12.2 21.8 7.5 24 7.5Z',
      },
    ],
  },
};

export const PIXEL_SHAPE_IDS = ['px-cat', 'px-ghost', 'px-bear', 'px-sprout', 'px-bot', 'px-cloud'] as const;
export type PixelShapeId = (typeof PIXEL_SHAPE_IDS)[number];

export interface PixelShapeDef {
  id: PixelShapeId;
  eyeY: number;
  bodyPath: string;
}

export const PIXEL_SHAPES: Readonly<Record<PixelShapeId, PixelShapeDef>> = {
  'px-cat': {
    id: 'px-cat',
    eyeY: 9,
    bodyPath:
      'M2 2h2v1h-2zM12 2h2v1h-2zM2 3h3v2h-3zM11 3h3v2h-3zM2 5h4v1h-4zM10 5h4v1h-4zM2 6h12v2h-12zM1 8h14v5h-14zM2 13h12v2h-12zM3 15h10v1h-10z',
  },
  'px-ghost': {
    id: 'px-ghost',
    eyeY: 7,
    bodyPath: 'M5 2h6v1h-6zM3 3h10v2h-10zM2 5h12v9h-12zM2 14h3v1h-3zM6 14h4v1h-4zM11 14h3v1h-3z',
  },
  'px-bear': {
    id: 'px-bear',
    eyeY: 8,
    bodyPath: 'M2 3h3v3h-3zM11 3h3v3h-3zM4 4h8v2h-8zM2 6h12v7h-12zM3 13h10v2h-10z',
  },
  'px-sprout': {
    id: 'px-sprout',
    eyeY: 9,
    bodyPath: 'M7 1h4v2h-4zM7 3h2v2h-2zM4 5h8v1h-8zM2 6h12v7h-12zM4 13h8v2h-8z',
  },
  'px-bot': {
    id: 'px-bot',
    eyeY: 8,
    bodyPath: 'M7 1h2v2h-2zM7 3h2v1h-2zM2 4h12v10h-12zM3 14h10v1h-10z',
  },
  'px-cloud': {
    id: 'px-cloud',
    eyeY: 9,
    bodyPath: 'M6 4h5v2h-5zM3 6h10v2h-10zM1 8h14v5h-14zM2 13h12v1h-12z',
  },
};

export const FLOW_SYMBOL_IDS = [
  'workflow',
  'bolt',
  'clock',
  'terminal',
  'globe',
  'file',
  'mail',
  'database',
  'shield',
  'sparkles',
  'git',
  'checklist',
] as const;
export type FlowSymbolId = (typeof FLOW_SYMBOL_IDS)[number];

export interface FlowSymbolDef {
  id: FlowSymbolId;
  primitives: readonly AvatarSvgPrimitive[];
}

export const FLOW_SYMBOLS: Readonly<Record<FlowSymbolId, FlowSymbolDef>> = {
  workflow: {
    id: 'workflow',
    primitives: [
      { tag: 'rect', x: 3, y: 4, width: 6, height: 6, rx: 1.5 },
      { tag: 'rect', x: 15, y: 4, width: 6, height: 6, rx: 1.5 },
      { tag: 'rect', x: 9, y: 14, width: 6, height: 6, rx: 1.5 },
      { tag: 'path', d: 'M6 10v1.5a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V10M12 13.5V14' },
    ],
  },
  bolt: {
    id: 'bolt',
    primitives: [{ tag: 'path', d: 'M13 2L4.5 13h6.5l-1 9 8.5-11h-6.5l1-9z' }],
  },
  clock: {
    id: 'clock',
    primitives: [
      { tag: 'circle', cx: 12, cy: 12, r: 8.5 },
      { tag: 'path', d: 'M12 7.5V12l3 2' },
    ],
  },
  terminal: {
    id: 'terminal',
    primitives: [
      { tag: 'rect', x: 3, y: 4, width: 18, height: 16, rx: 3 },
      { tag: 'path', d: 'M7.5 9.5L10.5 12l-3 2.5M12.5 14.5h4' },
    ],
  },
  globe: {
    id: 'globe',
    primitives: [
      { tag: 'circle', cx: 12, cy: 12, r: 8.5 },
      {
        tag: 'path',
        d: 'M3.8 12h16.4M12 3.5c2.6 2.5 3.6 5.5 3.6 8.5s-1 6-3.6 8.5c-2.6-2.5-3.6-5.5-3.6-8.5s1-6 3.6-8.5z',
      },
    ],
  },
  file: {
    id: 'file',
    primitives: [
      { tag: 'path', d: 'M7 3.5h7l4 4V20a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 20V5A1.5 1.5 0 0 1 7.5 3.5z' },
      { tag: 'path', d: 'M14 3.5v4h4M9 12h6M9 15.5h4.5' },
    ],
  },
  mail: {
    id: 'mail',
    primitives: [
      { tag: 'rect', x: 3, y: 5, width: 18, height: 14, rx: 2.5 },
      { tag: 'path', d: 'M4.5 7l7.5 5.5L19.5 7' },
    ],
  },
  database: {
    id: 'database',
    primitives: [
      { tag: 'ellipse', cx: 12, cy: 6.5, rx: 7.5, ry: 3 },
      { tag: 'path', d: 'M4.5 6.5v5.5c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3V6.5' },
      { tag: 'path', d: 'M4.5 12v5.5c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3V12' },
    ],
  },
  shield: {
    id: 'shield',
    primitives: [
      { tag: 'path', d: 'M12 3l7 3v5.5c0 4.6-3 7.8-7 9.5-4-1.7-7-4.9-7-9.5V6l7-3z' },
      { tag: 'path', d: 'M9.2 12l2 2 3.8-4' },
    ],
  },
  sparkles: {
    id: 'sparkles',
    primitives: [
      { tag: 'path', d: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z' },
      { tag: 'path', d: 'M18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2z' },
    ],
  },
  git: {
    id: 'git',
    primitives: [
      { tag: 'circle', cx: 6.5, cy: 6, r: 2.2 },
      { tag: 'circle', cx: 17.5, cy: 6, r: 2.2 },
      { tag: 'circle', cx: 6.5, cy: 18, r: 2.2 },
      { tag: 'path', d: 'M6.5 8.2v7.6M17.5 8.2v2.3a3 3 0 0 1-3 3H6.5' },
    ],
  },
  checklist: {
    id: 'checklist',
    primitives: [
      { tag: 'path', d: 'M4.5 7.5l1.5 1.5 3-3M12 7.5h7.5M4.5 13.5l1.5 1.5 3-3M12 13.5h7.5M12 19h7.5M5 19h2' },
    ],
  },
};

const TIDEKIN_SET = new Set<string>(TIDEKIN_SHAPE_IDS);
const PIXEL_SET = new Set<string>(PIXEL_SHAPE_IDS);
const FLOW_SYMBOL_SET = new Set<string>(FLOW_SYMBOL_IDS);

export function isTidekinShapeId(value: unknown): value is TidekinShapeId {
  return typeof value === 'string' && TIDEKIN_SET.has(value);
}

export function isPixelShapeId(value: unknown): value is PixelShapeId {
  return typeof value === 'string' && PIXEL_SET.has(value);
}

export function isFlowSymbolId(value: unknown): value is FlowSymbolId {
  return typeof value === 'string' && FLOW_SYMBOL_SET.has(value);
}
