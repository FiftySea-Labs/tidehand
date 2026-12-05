import React from 'react';
import { View } from 'react-native';
import Svg, { Circle, Path, Rect } from 'react-native-svg';
import type { FileVisualKind, GithubLinkSubkind, MentionKind, WebBrandKind } from '@tidehand/composer-kit';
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

/**
 * Pure local 16×16 SVG website brand marks for Mobile inline links (zero network egress).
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
  return (
    <View style={{ width: boxSize, height: boxSize, alignItems: 'center', justifyContent: 'center' }}>
      <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
        {brand === 'notion' && (
          <>
            <Rect x={2.25} y={2.25} width={11.5} height={11.5} rx={2.25} stroke={color} strokeWidth={sw} />
            <Path d="M5.5 11V5l5 6V5" stroke={color} strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round" />
          </>
        )}
        {brand === 'feishu' && (
          <>
            <Path
              d="M3.25 4.25L12.75 2.75 9.25 13.25 6.75 9.25z"
              stroke={color}
              strokeWidth={sw}
              strokeLinejoin="round"
            />
            <Path d="M6.75 9.25l6-6.5" stroke={color} strokeWidth={sw} strokeLinecap="round" />
          </>
        )}
        {brand === 'google_docs' && (
          <>
            <Path
              d="M9.5 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V5.5L9.5 2z"
              stroke={color}
              strokeWidth={sw}
              strokeLinejoin="round"
            />
            <Path d="M5.5 7.25h5M5.5 9.5h5M5.5 11.75h3" stroke={color} strokeWidth={sw} strokeLinecap="round" />
          </>
        )}
        {brand === 'google_sheets' && (
          <>
            <Rect x={2.5} y={2.5} width={11} height={11} rx={1.75} stroke={color} strokeWidth={sw} />
            <Path d="M2.5 6.25h11M2.5 9.75h11M6.75 6.25v7.25" stroke={color} strokeWidth={sw} />
          </>
        )}
        {brand === 'google_slides' && (
          <>
            <Rect x={2.25} y={3} width={11.5} height={10} rx={1.75} stroke={color} strokeWidth={sw} />
            <Rect x={4.75} y={5.5} width={6.5} height={5} rx={0.75} stroke={color} strokeWidth={sw} />
          </>
        )}
        {brand === 'google_drive' && (
          <>
            <Path
              d="M5.75 2.75h4.5l3.5 6.25-2.25 3.75h-7L2.25 9z"
              stroke={color}
              strokeWidth={sw}
              strokeLinejoin="round"
            />
            <Path d="M5.75 2.75L10.25 12.75M2.25 9h11.5" stroke={color} strokeWidth={sw} />
          </>
        )}
        {brand === 'google_calendar' && (
          <>
            <Rect x={2.25} y={3.25} width={11.5} height={10.25} rx={1.75} stroke={color} strokeWidth={sw} />
            <Path
              d="M2.25 6.5h11.5M5.5 2v2.25M10.5 2v2.25M6.25 9.75h3.5"
              stroke={color}
              strokeWidth={sw}
              strokeLinecap="round"
            />
          </>
        )}
        {brand === 'gmail' && (
          <>
            <Rect x={2} y={3.5} width={12} height={9} rx={1.5} stroke={color} strokeWidth={sw} />
            <Path
              d="M2.5 4.25L8 8.5l5.5-4.25"
              stroke={color}
              strokeWidth={sw}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {brand === 'yuque' && (
          <Path
            d="M4 12.5c1.5-5.5 4.5-8.5 8.75-9.25-.5 4.5-3.25 7.5-7.75 8.75M4.25 12.25l3.25-3.25"
            stroke={color}
            strokeWidth={sw}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {brand === 'dingtalk' && (
          <>
            <Circle cx={8} cy={8} r={5.75} stroke={color} strokeWidth={sw} />
            <Path
              d="M6.25 5.25l4.5 1.75-2.5 2h2l-3.25 3.25.75-2.5h-1.75z"
              stroke={color}
              strokeWidth={sw}
              strokeLinejoin="round"
            />
          </>
        )}
        {brand === 'confluence' && (
          <Path
            d="M3 10.75c2.25-1.5 4.5-1.5 7 0l2.5 1.5M13 5.25c-2.25 1.5-4.5 1.5-7 0L3.5 3.75"
            stroke={color}
            strokeWidth={sw}
            strokeLinecap="round"
          />
        )}
        {brand === 'github' && (
          <Path
            fill={color}
            fillRule="evenodd"
            clipRule="evenodd"
            d="M8 1.75a6.25 6.25 0 0 0-1.98 12.18c.31.06.43-.14.43-.3v-1.1c-1.74.38-2.1-.84-2.1-.84-.28-.72-.7-.91-.7-.91-.57-.39.04-.38.04-.38.63.04.96.65.96.65.56.96 1.47.68 1.83.52.06-.41.22-.68.4-.84-1.39-.16-2.85-.7-2.85-3.1 0-.68.24-1.24.65-1.68-.07-.16-.28-.8.06-1.66 0 0 .53-.17 1.72.64a6 6 0 0 1 3.14 0c1.19-.81 1.72-.64 1.72-.64.34.86.13 1.5.06 1.66.41.44.65 1 .65 1.68 0 2.41-1.46 2.94-2.86 3.1.23.2.43.58.43 1.17v1.73c0 .16.12.36.43.3A6.25 6.25 0 0 0 8 1.75Z"
          />
        )}
        {brand === 'gitlab' && (
          <Path
            d="M8 13.5L2.5 9.25 4.25 3l1.75 4.5h4L11.75 3 13.5 9.25z"
            stroke={color}
            strokeWidth={sw}
            strokeLinejoin="round"
          />
        )}
        {brand === 'linear' && (
          <>
            <Circle cx={8} cy={8} r={5.75} stroke={color} strokeWidth={sw} />
            <Path d="M3.4 9.6l3 3M2.8 7.2l6 6M4.7 4.7l6.6 6.6" stroke={color} strokeWidth={sw} strokeLinecap="round" />
          </>
        )}
        {brand === 'jira' && (
          <>
            <Path d="M8 2.25L13.25 7.5 8 12.75 2.75 7.5z" stroke={color} strokeWidth={sw} strokeLinejoin="round" />
            <Path
              d="M5.5 7.5L8 10l2.5-2.5"
              stroke={color}
              strokeWidth={sw}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {brand === 'figma' && (
          <>
            <Path
              d="M6.25 2.25h3.5a1.75 1.75 0 0 1 0 3.5h-3.5a1.75 1.75 0 0 1 0-3.5zM6.25 5.75H8v3.5H6.25a1.75 1.75 0 0 1 0-3.5zM6.25 9.25H8v1.75a1.75 1.75 0 1 1-1.75-1.75z"
              stroke={color}
              strokeWidth={sw}
            />
            <Circle cx={9.75} cy={7.5} r={1.75} stroke={color} strokeWidth={sw} />
          </>
        )}
        {brand === 'vercel' && <Path d="M8 2.5L14 13H2L8 2.5z" fill={color} />}
        {brand === 'cloudflare' && (
          <Path
            d="M4.25 11.75h7.75a2.25 2.25 0 0 0 .35-4.47A3.5 3.5 0 0 0 5.6 6.1a2.75 2.75 0 0 0-1.35 5.65z"
            stroke={color}
            strokeWidth={sw}
            strokeLinejoin="round"
          />
        )}
        {brand === 'huggingface' && (
          <>
            <Circle cx={8} cy={8} r={5.75} stroke={color} strokeWidth={sw} />
            <Circle cx={6.1} cy={6.8} r={0.7} fill={color} />
            <Circle cx={9.9} cy={6.8} r={0.7} fill={color} />
            <Path
              d="M5.75 9.5c.6.9 1.35 1.35 2.25 1.35s1.65-.45 2.25-1.35"
              stroke={color}
              strokeWidth={sw}
              strokeLinecap="round"
            />
          </>
        )}
        {brand === 'sentry' && (
          <Path
            d="M8 2.5L13.5 12h-2.4M8 2.5L5.25 7.25M3.5 10.25L2.5 12h5.25c0-2-1.15-3.8-2.9-4.7"
            stroke={color}
            strokeWidth={sw}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {brand === 'stackoverflow' && (
          <Path
            d="M3.25 9.75v3.5h9.5v-3.5M5.25 11.25h5.5M5.5 8.75l5.35.9M6.25 6.3l5 1.95M7.5 4l4.2 3.25"
            stroke={color}
            strokeWidth={sw}
            strokeLinecap="round"
          />
        )}
        {brand === 'npm' && (
          <>
            <Rect x={2} y={4.25} width={12} height={7.5} rx={1.25} stroke={color} strokeWidth={sw} />
            <Path d="M5.25 11.75V7h2v4.75M9.5 7v2.75" stroke={color} strokeWidth={sw} strokeLinecap="round" />
          </>
        )}
        {brand === 'pypi' && (
          <>
            <Path d="M8 2L13 4.75v6.5L8 14l-5-2.75v-6.5z" stroke={color} strokeWidth={sw} strokeLinejoin="round" />
            <Path d="M8 8l5-3.25M8 8L3 4.75M8 8v6" stroke={color} strokeWidth={sw} />
          </>
        )}
        {brand === 'slack' && (
          <Path
            d="M6.25 2.75v10.5M9.75 2.75v10.5M2.75 6.25h10.5M2.75 9.75h10.5"
            stroke={color}
            strokeWidth={sw}
            strokeLinecap="round"
          />
        )}
        {brand === 'discord' && (
          <>
            <Path
              d="M4.2 4.2c2.4-.9 5.2-.9 7.6 0 .8 2.1 1.2 4.4 1.1 6.7-1.1.8-2.2 1.2-3.4 1.4l-.6-1.1M4.2 4.2c-.8 2.1-1.2 4.4-1.1 6.7 1.1.8 2.2 1.2 3.4 1.4l.6-1.1"
              stroke={color}
              strokeWidth={sw}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Circle cx={6.1} cy={8.4} r={0.85} fill={color} />
            <Circle cx={9.9} cy={8.4} r={0.85} fill={color} />
          </>
        )}
        {brand === 'x' && (
          <Path d="M3 2.75L13 13.25M13 2.75L3 13.25" stroke={color} strokeWidth={sw} strokeLinecap="round" />
        )}
        {brand === 'youtube' && (
          <>
            <Rect x={1.75} y={3.5} width={12.5} height={9} rx={2.5} stroke={color} strokeWidth={sw} />
            <Path d="M6.75 6.25L10.5 8l-3.75 1.75z" fill={color} />
          </>
        )}
        {brand === 'bilibili' && (
          <>
            <Rect x={2.25} y={4.5} width={11.5} height={8.5} rx={2} stroke={color} strokeWidth={sw} />
            <Path
              d="M5.5 2.5L7 4.5M10.5 2.5L9 4.5M6 8v1.5M10 8v1.5"
              stroke={color}
              strokeWidth={sw}
              strokeLinecap="round"
            />
          </>
        )}
        {brand === 'wechat_mp' && (
          <>
            <Path
              d="M6.5 11.25c-2.5 0-4.25-1.6-4.25-3.65S4 3.95 6.5 3.95s4.25 1.6 4.25 3.65c0 .75-.25 1.45-.7 2.05l.6 1.7-1.75-.6c-.7.3-1.5.5-2.4.5z"
              stroke={color}
              strokeWidth={sw}
              strokeLinejoin="round"
            />
            <Circle cx={5.2} cy={7.2} r={0.7} fill={color} />
            <Circle cx={7.8} cy={7.2} r={0.7} fill={color} />
          </>
        )}
        {brand === 'zhihu' && (
          <>
            <Rect x={2.25} y={2.25} width={11.5} height={11.5} rx={2.5} stroke={color} strokeWidth={sw} />
            <Path
              d="M5.25 5.5h5.5l-5.5 5h5.5"
              stroke={color}
              strokeWidth={sw}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}
        {brand === 'xiaohongshu' && (
          <>
            <Rect x={2.25} y={2.25} width={11.5} height={11.5} rx={2.5} stroke={color} strokeWidth={sw} />
            <Path d="M5.25 6h5.5M5.25 8.5h5.5M5.25 11h3.5" stroke={color} strokeWidth={sw} strokeLinecap="round" />
          </>
        )}
        {brand === 'reddit' && (
          <>
            <Circle cx={8} cy={9.25} r={4.25} stroke={color} strokeWidth={sw} />
            <Path
              d="M8 5l.9-2.25 2.35.5"
              stroke={color}
              strokeWidth={sw}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <Circle cx={12} cy={3.5} r={0.85} stroke={color} strokeWidth={1.2} />
            <Circle cx={6.5} cy={9} r={0.7} fill={color} />
            <Circle cx={9.5} cy={9} r={0.7} fill={color} />
          </>
        )}
        {brand === 'arxiv' && (
          <Path
            d="M4.25 12.75L11.75 3.25M4.25 3.25L11.75 12.75M6 3.25h4"
            stroke={color}
            strokeWidth={sw}
            strokeLinecap="round"
          />
        )}
        {brand === 'wikipedia' && (
          <Path
            d="M2.25 4.25L5.25 12l2.75-6 2.75 6 3-7.75"
            stroke={color}
            strokeWidth={sw}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
      </Svg>
    </View>
  );
});
