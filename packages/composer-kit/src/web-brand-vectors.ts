/**
 * Platform-agnostic, zero-egress 16x16 SVG vector descriptors for all built-in
 * website brand marks (`WebBrandKind`).
 *
 * Shared as the single authoritative geometry source by both Desktop
 * (`src/renderer/shared/icons/web-brand-icons.ts`) and Mobile
 * (`apps/mobile/src/components/WebBrandIcon.tsx`) so brand marks never drift
 * across platforms.
 */

import type { WebBrandKind } from './web-brands';

export interface WebBrandPathPrimitive {
  readonly tag: 'path';
  readonly d: string;
  readonly fill?: boolean;
  readonly fillRule?: 'evenodd';
  readonly strokeWidth?: number;
  readonly strokeLinecap?: 'round';
  readonly strokeLinejoin?: 'round';
}

export interface WebBrandRectPrimitive {
  readonly tag: 'rect';
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rx?: number;
  readonly fill?: boolean;
  readonly strokeWidth?: number;
}

export interface WebBrandCirclePrimitive {
  readonly tag: 'circle';
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly fill?: boolean;
  readonly strokeWidth?: number;
}

export type WebBrandVectorPrimitive = WebBrandPathPrimitive | WebBrandRectPrimitive | WebBrandCirclePrimitive;

export interface WebBrandVectorSpec {
  readonly viewBox: '0 0 16 16';
  readonly primitives: readonly WebBrandVectorPrimitive[];
}

export const WEB_BRAND_VECTORS: Readonly<Record<WebBrandKind, WebBrandVectorSpec>> = {
  notion: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'rect', x: 2.25, y: 2.25, width: 11.5, height: 11.5, rx: 2.25 },
      { tag: 'path', d: 'M5.5 11V5l5 6V5', strokeLinecap: 'round', strokeLinejoin: 'round' },
    ],
  },
  feishu: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'path', d: 'M3.25 4.25L12.75 2.75 9.25 13.25 6.75 9.25z', strokeLinejoin: 'round' },
      { tag: 'path', d: 'M6.75 9.25l6-6.5', strokeLinecap: 'round' },
    ],
  },
  google_docs: {
    viewBox: '0 0 16 16',
    primitives: [
      {
        tag: 'path',
        d: 'M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2z',
        strokeLinejoin: 'round',
      },
      { tag: 'path', d: 'M5.5 7.25h5M5.5 9.5h5M5.5 11.75h3', strokeLinecap: 'round' },
    ],
  },
  google_sheets: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'rect', x: 2.5, y: 2.5, width: 11, height: 11, rx: 1.75 },
      { tag: 'path', d: 'M2.5 6.25h11M2.5 9.75h11M6.75 6.25v7.25' },
    ],
  },
  google_slides: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'rect', x: 2.25, y: 3, width: 11.5, height: 10, rx: 1.75 },
      { tag: 'rect', x: 4.75, y: 5.5, width: 6.5, height: 5, rx: 0.75 },
    ],
  },
  google_drive: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'path', d: 'M5.75 2.75h4.5l3.5 6.25-2.25 3.75h-7L2.25 9z', strokeLinejoin: 'round' },
      { tag: 'path', d: 'M5.75 2.75L10.25 12.75M2.25 9h11.5' },
    ],
  },
  google_calendar: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'rect', x: 2.25, y: 3.25, width: 11.5, height: 10.25, rx: 1.75 },
      { tag: 'path', d: 'M2.25 6.5h11.5M5.5 2v2.25M10.5 2v2.25M6.25 9.75h3.5', strokeLinecap: 'round' },
    ],
  },
  gmail: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'rect', x: 2, y: 3.5, width: 12, height: 9, rx: 1.5 },
      { tag: 'path', d: 'M2.5 4.25L8 8.5l5.5-4.25', strokeLinecap: 'round', strokeLinejoin: 'round' },
    ],
  },
  yuque: {
    viewBox: '0 0 16 16',
    primitives: [
      {
        tag: 'path',
        d: 'M4 12.5c1.5-5.5 4.5-8.5 8.75-9.25-.5 4.5-3.25 7.5-7.75 8.75',
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      },
      { tag: 'path', d: 'M4.25 12.25l3.25-3.25', strokeLinecap: 'round', strokeLinejoin: 'round' },
    ],
  },
  dingtalk: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'circle', cx: 8, cy: 8, r: 5.75 },
      { tag: 'path', d: 'M6.25 5.25l4.5 1.75-2.5 2h2l-3.25 3.25.75-2.5h-1.75z', strokeLinejoin: 'round' },
    ],
  },
  confluence: {
    viewBox: '0 0 16 16',
    primitives: [
      {
        tag: 'path',
        d: 'M3 10.75c2.25-1.5 4.5-1.5 7 0l2.5 1.5M13 5.25c-2.25 1.5-4.5 1.5-7 0L3.5 3.75',
        strokeLinecap: 'round',
      },
    ],
  },
  github: {
    viewBox: '0 0 16 16',
    primitives: [
      {
        tag: 'path',
        fill: true,
        fillRule: 'evenodd',
        d: 'M8 1.75a6.25 6.25 0 0 0-1.98 12.18c.31.06.43-.14.43-.3v-1.1c-1.74.38-2.1-.84-2.1-.84-.28-.72-.7-.91-.7-.91-.57-.39.04-.38.04-.38.63.04.96.65.96.65.56.96 1.47.68 1.83.52.06-.41.22-.68.4-.84-1.39-.16-2.85-.7-2.85-3.1 0-.68.24-1.24.65-1.68-.07-.16-.28-.8.06-1.66 0 0 .53-.17 1.72.64a6 6 0 0 1 3.14 0c1.19-.81 1.72-.64 1.72-.64.34.86.13 1.5.06 1.66.41.44.65 1 .65 1.68 0 2.41-1.46 2.94-2.86 3.1.23.2.43.58.43 1.17v1.73c0 .16.12.36.43.3A6.25 6.25 0 0 0 8 1.75Z',
      },
    ],
  },
  gitlab: {
    viewBox: '0 0 16 16',
    primitives: [{ tag: 'path', d: 'M8 13.5L2.5 9.25 4.25 3l1.75 4.5h4L11.75 3 13.5 9.25z', strokeLinejoin: 'round' }],
  },
  linear: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'circle', cx: 8, cy: 8, r: 5.75 },
      { tag: 'path', d: 'M3.4 9.6l3 3M2.8 7.2l6 6M4.7 4.7l6.6 6.6', strokeLinecap: 'round' },
    ],
  },
  jira: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'path', d: 'M8 2.25L13.25 7.5 8 12.75 2.75 7.5z', strokeLinejoin: 'round' },
      { tag: 'path', d: 'M5.5 7.5L8 10l2.5-2.5', strokeLinecap: 'round', strokeLinejoin: 'round' },
    ],
  },
  figma: {
    viewBox: '0 0 16 16',
    primitives: [
      {
        tag: 'path',
        d: 'M6.25 2.25h3.5a1.75 1.75 0 0 1 0 3.5h-3.5a1.75 1.75 0 0 1 0-3.5zM6.25 5.75H8v3.5H6.25a1.75 1.75 0 0 1 0-3.5zM6.25 9.25H8v1.75a1.75 1.75 0 1 1-1.75-1.75z',
      },
      { tag: 'circle', cx: 9.75, cy: 7.5, r: 1.75 },
    ],
  },
  vercel: {
    viewBox: '0 0 16 16',
    primitives: [{ tag: 'path', d: 'M8 2.5L14 13H2L8 2.5z', fill: true }],
  },
  cloudflare: {
    viewBox: '0 0 16 16',
    primitives: [
      {
        tag: 'path',
        d: 'M4.25 11.75h7.75a2.25 2.25 0 0 0 .35-4.47A3.5 3.5 0 0 0 5.6 6.1a2.75 2.75 0 0 0-1.35 5.65z',
        strokeLinejoin: 'round',
      },
    ],
  },
  huggingface: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'circle', cx: 8, cy: 8, r: 5.75 },
      { tag: 'circle', cx: 6.1, cy: 6.8, r: 0.7, fill: true },
      { tag: 'circle', cx: 9.9, cy: 6.8, r: 0.7, fill: true },
      { tag: 'path', d: 'M5.75 9.5c.6.9 1.35 1.35 2.25 1.35s1.65-.45 2.25-1.35', strokeLinecap: 'round' },
    ],
  },
  sentry: {
    viewBox: '0 0 16 16',
    primitives: [
      {
        tag: 'path',
        d: 'M8 2.5L13.5 12h-2.4M8 2.5L5.25 7.25M3.5 10.25L2.5 12h5.25c0-2-1.15-3.8-2.9-4.7',
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      },
    ],
  },
  stackoverflow: {
    viewBox: '0 0 16 16',
    primitives: [
      {
        tag: 'path',
        d: 'M3.25 9.75v3.5h9.5v-3.5M5.25 11.25h5.5M5.5 8.75l5.35.9M6.25 6.3l5 1.95M7.5 4l4.2 3.25',
        strokeLinecap: 'round',
      },
    ],
  },
  npm: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'rect', x: 2, y: 4.25, width: 12, height: 7.5, rx: 1.25 },
      { tag: 'path', d: 'M5.25 11.75V7h2v4.75M9.5 7v2.75', strokeLinecap: 'round' },
    ],
  },
  pypi: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'path', d: 'M8 2L13 4.75v6.5L8 14l-5-2.75v-6.5z', strokeLinejoin: 'round' },
      { tag: 'path', d: 'M8 8l5-3.25M8 8L3 4.75M8 8v6' },
    ],
  },
  slack: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'path', d: 'M6.25 2.75v10.5M9.75 2.75v10.5M2.75 6.25h10.5M2.75 9.75h10.5', strokeLinecap: 'round' },
    ],
  },
  discord: {
    viewBox: '0 0 16 16',
    primitives: [
      {
        tag: 'path',
        d: 'M4.2 4.2c2.4-.9 5.2-.9 7.6 0 .8 2.1 1.2 4.4 1.1 6.7-1.1.8-2.2 1.2-3.4 1.4l-.6-1.1M4.2 4.2c-.8 2.1-1.2 4.4-1.1 6.7 1.1.8 2.2 1.2 3.4 1.4l.6-1.1',
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      },
      { tag: 'circle', cx: 6.1, cy: 8.4, r: 0.85, fill: true },
      { tag: 'circle', cx: 9.9, cy: 8.4, r: 0.85, fill: true },
    ],
  },
  x: {
    viewBox: '0 0 16 16',
    primitives: [{ tag: 'path', d: 'M3 2.75L13 13.25M13 2.75L3 13.25', strokeLinecap: 'round' }],
  },
  youtube: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'rect', x: 1.75, y: 3.5, width: 12.5, height: 9, rx: 2.5 },
      { tag: 'path', d: 'M6.75 6.25L10.5 8l-3.75 1.75z', fill: true },
    ],
  },
  bilibili: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'rect', x: 2.25, y: 4.5, width: 11.5, height: 8.5, rx: 2 },
      { tag: 'path', d: 'M5.5 2.5L7 4.5M10.5 2.5L9 4.5M6 8v1.5M10 8v1.5', strokeLinecap: 'round' },
    ],
  },
  wechat_mp: {
    viewBox: '0 0 16 16',
    primitives: [
      {
        tag: 'path',
        d: 'M6.5 11.25c-2.5 0-4.25-1.6-4.25-3.65S4 3.95 6.5 3.95s4.25 1.6 4.25 3.65c0 .75-.25 1.45-.7 2.05l.6 1.7-1.75-.6c-.7.3-1.5.5-2.4.5z',
        strokeLinejoin: 'round',
      },
      { tag: 'circle', cx: 5.2, cy: 7.2, r: 0.7, fill: true },
      { tag: 'circle', cx: 7.8, cy: 7.2, r: 0.7, fill: true },
    ],
  },
  zhihu: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'rect', x: 2.25, y: 2.25, width: 11.5, height: 11.5, rx: 2.5 },
      { tag: 'path', d: 'M5.25 5.5h5.5l-5.5 5h5.5', strokeLinecap: 'round', strokeLinejoin: 'round' },
    ],
  },
  xiaohongshu: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'rect', x: 2.25, y: 2.25, width: 11.5, height: 11.5, rx: 2.5 },
      { tag: 'path', d: 'M5.25 6h5.5M5.25 8.5h5.5M5.25 11h3.5', strokeLinecap: 'round' },
    ],
  },
  reddit: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'circle', cx: 8, cy: 9.25, r: 4.25 },
      { tag: 'path', d: 'M8 5l.9-2.25 2.35.5', strokeLinecap: 'round', strokeLinejoin: 'round' },
      { tag: 'circle', cx: 12, cy: 3.5, r: 0.85, strokeWidth: 1.2 },
      { tag: 'circle', cx: 6.5, cy: 9, r: 0.7, fill: true },
      { tag: 'circle', cx: 9.5, cy: 9, r: 0.7, fill: true },
    ],
  },
  arxiv: {
    viewBox: '0 0 16 16',
    primitives: [{ tag: 'path', d: 'M4.25 12.75L11.75 3.25M4.25 3.25L11.75 12.75M6 3.25h4', strokeLinecap: 'round' }],
  },
  wikipedia: {
    viewBox: '0 0 16 16',
    primitives: [
      { tag: 'path', d: 'M2.25 4.25L5.25 12l2.75-6 2.75 6 3-7.75', strokeLinecap: 'round', strokeLinejoin: 'round' },
    ],
  },
};
