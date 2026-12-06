import React from 'react';
import { View } from 'react-native';
import Svg, { Circle, Path, Rect } from 'react-native-svg';
import {
  WEB_BRAND_VECTORS,
  type FileVisualKind,
  type GithubLinkSubkind,
  type MentionKind,
  type WebBrandKind,
  type WebBrandVectorPrimitive,
} from '@tidehand/composer-kit';
import type { MobileTheme } from '../theme/tokens';
import type { ReiconName } from './Reicon';

/** Maps 12-kind `FileVisualKind` to TideHand Mobile's `ReiconName`. */
export function fileVisualToMobileIcon(kind: FileVisualKind): ReiconName {
  switch (kind) {
    case 'code':
      return 'fileCode';
    case 'text':
    case 'document':
      return 'fileText';
    case 'pdf':
      return 'filePdf';
    case 'sheet':
      return 'table';
    case 'slide':
      return 'presentation';
    case 'image':
      return 'image';
    case 'audio':
      return 'fileAudio';
    case 'video':
      return 'film';
    case 'archive':
      return 'archive';
    case 'database':
      return 'database';
    default:
      return 'file';
  }
}

/** Semantic tint for 12-kind file icons across Mobile links, palettes, and mention pills. */
export function fileVisualMobileColor(kind: FileVisualKind, theme: MobileTheme): string {
  switch (kind) {
    case 'pdf':
      return theme.colors.danger;
    case 'sheet':
      return theme.colors.success;
    case 'slide':
      return theme.colors.warning;
    case 'image':
    case 'audio':
    case 'video':
      return theme.colors.info;
    default:
      return theme.colors.muted;
  }
}

/** Maps a `MentionKind` (+ optional `FileVisualKind`) to TideHand Mobile's `ReiconName`. */
export function mentionKindToMobileIcon(kind: MentionKind, fileVisual?: FileVisualKind): ReiconName {
  switch (kind) {
    case 'file':
    case 'attachment':
      return fileVisual ? fileVisualToMobileIcon(fileVisual) : 'fileText';
    case 'dir':
      return 'folder';
    case 'bot':
      return 'bots';
    case 'all':
      return 'users';
    case 'skill':
      return 'sparkles';
    case 'flow':
      return 'flows';
    case 'session':
      return 'clock';
  }
}

/** Maps a GitHub URL subtype to a Mobile `ReiconName`. */
export function githubSubkindToMobileIcon(subkind: GithubLinkSubkind, fileVisual?: FileVisualKind): ReiconName {
  switch (subkind) {
    case 'pull':
      return 'gitPullRequest';
    case 'issue':
      return 'circleDot';
    case 'discussion':
      return 'messageSquare';
    case 'commit':
      return 'gitCommit';
    case 'file':
      return fileVisual ? fileVisualToMobileIcon(fileVisual) : 'fileCode';
    case 'folder':
      return 'folder';
    case 'release':
      return 'tag';
    case 'repo':
      return 'gitRepo';
  }
}

/** Theme-aware semantic color for local website brand icons on Mobile. */
export function webBrandMobileColor(brand: WebBrandKind, theme: MobileTheme): string {
  switch (brand) {
    case 'notion':
    case 'github':
    case 'vercel':
    case 'x':
      return theme.colors.text;
    case 'feishu':
    case 'google_docs':
    case 'jira':
    case 'confluence':
    case 'dingtalk':
    case 'zhihu':
    case 'bilibili':
      return theme.colors.info;
    case 'google_sheets':
    case 'yuque':
    case 'wechat_mp':
      return theme.colors.success;
    case 'youtube':
    case 'xiaohongshu':
    case 'npm':
    case 'gmail':
      return theme.colors.danger;
    case 'gitlab':
    case 'cloudflare':
    case 'stackoverflow':
    case 'google_slides':
    case 'huggingface':
    case 'reddit':
      return theme.colors.warning;
    case 'linear':
    case 'figma':
    case 'discord':
    case 'slack':
    case 'sentry':
      return theme.avatarTones.violet.fg;
    default:
      return theme.colors.muted;
  }
}

function renderBrandPrimitive(prim: WebBrandVectorPrimitive, index: number, color: string, sw: number) {
  const strokeWidth = prim.strokeWidth ?? sw;
  if (prim.tag === 'path') {
    return (
      <Path
        key={index}
        d={prim.d}
        fill={prim.fill ? color : undefined}
        fillRule={prim.fillRule}
        clipRule={prim.fillRule}
        stroke={prim.fill ? undefined : color}
        strokeWidth={prim.fill ? undefined : strokeWidth}
        strokeLinecap={prim.strokeLinecap}
        strokeLinejoin={prim.strokeLinejoin}
      />
    );
  }
  if (prim.tag === 'rect') {
    return (
      <Rect
        key={index}
        x={prim.x}
        y={prim.y}
        width={prim.width}
        height={prim.height}
        rx={prim.rx}
        fill={prim.fill ? color : undefined}
        stroke={prim.fill ? undefined : color}
        strokeWidth={prim.fill ? undefined : strokeWidth}
      />
    );
  }
  return (
    <Circle
      key={index}
      cx={prim.cx}
      cy={prim.cy}
      r={prim.r}
      fill={prim.fill ? color : undefined}
      stroke={prim.fill ? undefined : color}
      strokeWidth={prim.fill ? undefined : strokeWidth}
    />
  );
}

/**
 * Pure local 16×16 SVG website brand marks for Mobile inline links (zero network egress).
 * Rendered directly from `@tidehand/composer-kit`'s shared `WEB_BRAND_VECTORS` table.
 */
export const WebBrandIcon = React.memo(function WebBrandIcon({
  brand,
  color,
  size = 12,
  boxSize = 13,
}: {
  brand: WebBrandKind;
  color: string;
  size?: number;
  boxSize?: number;
}) {
  const sw = 1.5;
  const spec = WEB_BRAND_VECTORS[brand];
  return (
    <View style={{ width: boxSize, height: boxSize, alignItems: 'center', justifyContent: 'center' }}>
      <Svg width={size} height={size} viewBox={spec.viewBox} fill="none">
        {spec.primitives.map((prim, idx) => renderBrandPrimitive(prim, idx, color, sw))}
      </Svg>
    </View>
  );
});
