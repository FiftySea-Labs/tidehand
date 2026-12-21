/**
 * Pure local website brand classifier for inline Markdown links shared
 * between TideHand Desktop and Mobile renderers.
 *
 * Matches common productivity, engineering, design, communication, and content
 * domains locally so built-in brand marks can serve as instant fallbacks when
 * a website favicon is loading, unavailable, or ineligible.
 */

export const WEB_BRAND_KINDS = [
  // Productivity & Docs
  'notion',
  'feishu',
  'google_docs',
  'google_sheets',
  'google_slides',
  'google_drive',
  'google_calendar',
  'gmail',
  'yuque',
  'dingtalk',
  'confluence',
  // Engineering & Design
  'github',
  'gitlab',
  'linear',
  'jira',
  'figma',
  'vercel',
  'cloudflare',
  'huggingface',
  'sentry',
  'stackoverflow',
  'npm',
  'pypi',
  // Communication & Media
  'slack',
  'discord',
  'x',
  'youtube',
  'bilibili',
  'wechat_mp',
  'zhihu',
  'xiaohongshu',
  'reddit',
  'arxiv',
  'wikipedia',
] as const;

export type WebBrandKind = (typeof WEB_BRAND_KINDS)[number];

function matchesDomain(host: string, root: string): boolean {
  return host === root || host.endsWith(`.${root}`);
}

/**
 * Classifies an `http:` / `https:` URL into a built-in local brand key,
 * or returns `undefined` so the renderer falls back to the neutral Globe icon.
 */
export function matchWebBrand(parsed: URL): WebBrandKind | undefined {
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const path = parsed.pathname.toLowerCase();

  // Productivity & Docs
  if (matchesDomain(host, 'notion.so') || matchesDomain(host, 'notion.com') || matchesDomain(host, 'notion.site')) {
    return 'notion';
  }
  if (
    matchesDomain(host, 'feishu.cn') ||
    matchesDomain(host, 'larksuite.com') ||
    matchesDomain(host, 'larkoffice.com')
  ) {
    return 'feishu';
  }
  if (host === 'docs.google.com') {
    if (path.startsWith('/spreadsheets')) return 'google_sheets';
    if (path.startsWith('/presentation')) return 'google_slides';
    return 'google_docs';
  }
  if (host === 'sheets.google.com') return 'google_sheets';
  if (host === 'slides.google.com') return 'google_slides';
  if (host === 'drive.google.com') return 'google_drive';
  if (host === 'calendar.google.com') return 'google_calendar';
  if (host === 'mail.google.com') return 'gmail';
  if (matchesDomain(host, 'yuque.com')) return 'yuque';
  if (matchesDomain(host, 'dingtalk.com')) return 'dingtalk';
  if (matchesDomain(host, 'atlassian.net')) {
    if (path.startsWith('/wiki')) return 'confluence';
    if (path.startsWith('/browse') || path.startsWith('/jira')) return 'jira';
    return 'jira';
  }

  // Engineering & Design
  if (matchesDomain(host, 'github.com')) return 'github';
  if (matchesDomain(host, 'gitlab.com')) return 'gitlab';
  if (matchesDomain(host, 'linear.app')) return 'linear';
  if (matchesDomain(host, 'figma.com')) return 'figma';
  if (matchesDomain(host, 'vercel.com')) return 'vercel';
  if (matchesDomain(host, 'cloudflare.com')) return 'cloudflare';
  if (matchesDomain(host, 'huggingface.co') || host === 'hf.co') return 'huggingface';
  if (matchesDomain(host, 'sentry.io')) return 'sentry';
  if (matchesDomain(host, 'stackoverflow.com')) return 'stackoverflow';
  if (matchesDomain(host, 'npmjs.com')) return 'npm';
  if (matchesDomain(host, 'pypi.org')) return 'pypi';

  // Communication & Media
  if (matchesDomain(host, 'slack.com')) return 'slack';
  if (matchesDomain(host, 'discord.com') || host === 'discord.gg') return 'discord';
  if (matchesDomain(host, 'x.com') || matchesDomain(host, 'twitter.com')) return 'x';
  if (matchesDomain(host, 'youtube.com') || host === 'youtu.be') return 'youtube';
  if (matchesDomain(host, 'bilibili.com') || host === 'b23.tv') return 'bilibili';
  if (host === 'mp.weixin.qq.com' || host === 'weixin.qq.com') return 'wechat_mp';
  if (matchesDomain(host, 'zhihu.com')) return 'zhihu';
  if (matchesDomain(host, 'xiaohongshu.com') || host === 'xhslink.com') return 'xiaohongshu';
  if (matchesDomain(host, 'reddit.com') || host === 'redd.it') return 'reddit';
  if (matchesDomain(host, 'arxiv.org')) return 'arxiv';
  if (matchesDomain(host, 'wikipedia.org')) return 'wikipedia';

  return undefined;
}
