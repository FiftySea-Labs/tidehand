import { Show, createSignal, onMount } from 'solid-js';
import type { Lang } from '../../data/copy';
import {
  DOWNLOAD_ROUTES,
  GITHUB_LATEST_API_URL,
  LATEST_RELEASE_URL,
  RELEASES_URL,
  TESTFLIGHT_URL,
  type ReleaseApiPayload,
} from '../../data/releases';
import { CheckIcon, CopyIcon, DownloadIcon, ExternalIcon } from '../Icons';

interface Props {
  lang: Lang;
}

export default function DownloadMatrix(props: Props) {
  const isZh = () => props.lang === 'zh';
  const [version, setVersion] = createSignal<string | null>(null);
  const [macArmUrl, setMacArmUrl] = createSignal<string>(DOWNLOAD_ROUTES.macArm64);
  const [macIntelUrl, setMacIntelUrl] = createSignal<string>(DOWNLOAD_ROUTES.macX64);
  const [winX64Url, setWinX64Url] = createSignal<string>(DOWNLOAD_ROUTES.winX64);
  const [sha256Url, setSha256Url] = createSignal<string>(DOWNLOAD_ROUTES.sha256);
  const [androidUrl, setAndroidUrl] = createSignal<string>(DOWNLOAD_ROUTES.android);
  const [platformHint, setPlatformHint] = createSignal<'mac' | 'windows' | 'ios' | 'android' | 'other'>('mac');
  const [copied, setCopied] = createSignal(false);

  const versionLabel = () => version() ?? (isZh() ? '最新正式版' : 'Latest');
  const isMacPrimary = () => platformHint() === 'mac' || platformHint() === 'other';
  const isWinPrimary = () => platformHint() === 'windows';

  onMount(() => {
    const ua = navigator.userAgent.toLowerCase();
    const isIpadDesktopUa = /mac/.test(ua) && navigator.maxTouchPoints > 1;
    if (/iphone|ipad|ipod/.test(ua) || isIpadDesktopUa) setPlatformHint('ios');
    else if (/android/.test(ua)) setPlatformHint('android');
    else if (/win/.test(ua)) setPlatformHint('windows');
    else if (/mac/.test(ua)) setPlatformHint('mac');
    else setPlatformHint('other');

    // Primary: hydrate live version tag from the same-origin Cloudflare Worker edge endpoint.
    // Keep permanent /download/* routes untouched on transient network errors or 5xx responses.
    // Only fall back to direct GitHub API resolution when /api/release explicitly returns 404
    // (local `astro dev` / `astro preview` without Worker routes mounted).
    void fetch(DOWNLOAD_ROUTES.api, { headers: { Accept: 'application/json' } })
      .then(async (r) => {
        if (r.status === 404) return { missingEdgeEndpoint: true as const, data: null };
        if (!r.ok) return { missingEdgeEndpoint: false as const, data: null };
        const data = (await r.json()) as ReleaseApiPayload;
        return { missingEdgeEndpoint: false as const, data };
      })
      .catch(() => ({ missingEdgeEndpoint: false as const, data: null }))
      .then(({ missingEdgeEndpoint, data }) => {
        if (data?.tag) {
          setVersion(data.tag);
          return;
        }
        if (!missingEdgeEndpoint) return;

        // Local static preview fallback (when Cloudflare Worker routes are not mounted).
        setMacArmUrl(LATEST_RELEASE_URL);
        setMacIntelUrl(LATEST_RELEASE_URL);
        setWinX64Url(LATEST_RELEASE_URL);
        setSha256Url(LATEST_RELEASE_URL);
        setAndroidUrl(RELEASES_URL);

        return fetch(GITHUB_LATEST_API_URL, { headers: { Accept: 'application/vnd.github+json' } })
          .then((r) => (r.ok ? r.json() : null))
          .then((gh: { tag_name?: string; assets?: Array<{ name: string; browser_download_url: string }> } | null) => {
            if (!gh) return;
            if (gh.tag_name) setVersion(gh.tag_name);
            const assets = gh.assets ?? [];
            const arm = assets.find((a) => a.name.endsWith('.dmg') && /arm64/i.test(a.name));
            const intel = assets.find((a) => a.name.endsWith('.dmg') && /(?:x64|intel|x86_64)/i.test(a.name));
            const win = assets.find((a) => a.name.endsWith('.exe'));
            const sha = assets.find((a) => /^SHA256SUMS(\.txt)?$/i.test(a.name));
            if (arm) setMacArmUrl(arm.browser_download_url);
            if (intel) setMacIntelUrl(intel.browser_download_url);
            if (win) setWinX64Url(win.browser_download_url);
            if (sha) setSha256Url(sha.browser_download_url);
          })
          .catch(() => {
            // Keep GitHub Releases fallback silently.
          });
      });
  });

  function copyClone() {
    const cmd = 'git clone https://github.com/FiftySea-Labs/tidehand.git';
    void navigator.clipboard?.writeText(cmd);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  return (
    <div class="download-stack">
      <div class="download-grid">
        {/* macOS */}
        <div class={`card spotlight-card dl-card ${isMacPrimary() ? 'dl-card--primary' : ''}`}>
          <div class="dl-card__head">
            <h3>macOS</h3>
            <span class="tag-pill tag-pill--accent">{versionLabel()}</span>
          </div>
          <p>
            {isZh()
              ? 'Apple 正式签名公证 DMG，始终自动指向最新正式版，内置 Codex 与 Pi（macOS 13+）。'
              : 'Apple signed & notarized DMG, always latest stable, with bundled Codex & Pi (macOS 13+).'}
          </p>
          <a href={macArmUrl()} class={`btn ${isMacPrimary() ? 'btn--primary' : 'btn--secondary'} btn--sm`}>
            <DownloadIcon size={14} />
            <span>Apple Silicon (.dmg)</span>
          </a>
          <div class="dl-card__links">
            <a href={macIntelUrl()}>Intel Mac (.dmg)</a>
            <a href={sha256Url()} target="_blank" rel="noreferrer">
              SHA256SUMS
            </a>
          </div>
        </div>

        {/* Windows */}
        <div class={`card spotlight-card dl-card ${isWinPrimary() ? 'dl-card--primary' : ''}`}>
          <div class="dl-card__head">
            <h3>Windows</h3>
            <span class="tag-pill tag-pill--accent">{versionLabel()}</span>
          </div>
          <p>
            {isZh()
              ? '官方 Windows 64 位安装程序（.exe），始终自动指向最新正式版，内置 Codex 与 Pi（Windows 10/11）。'
              : 'Official 64-bit Windows installer (.exe), always latest stable, with bundled Codex & Pi (Windows 10/11).'}
          </p>
          <a href={winX64Url()} class={`btn ${isWinPrimary() ? 'btn--primary' : 'btn--secondary'} btn--sm`}>
            <DownloadIcon size={14} />
            <span>Windows x64 (.exe)</span>
          </a>
          <div class="dl-card__links">
            <a href={sha256Url()} target="_blank" rel="noreferrer">
              SHA256SUMS
            </a>
            <a href={RELEASES_URL} target="_blank" rel="noreferrer">
              {isZh() ? '全部版本' : 'All Releases'}
            </a>
          </div>
        </div>

        {/* iOS & iPadOS */}
        <div class={`card spotlight-card dl-card ${platformHint() === 'ios' ? 'dl-card--primary' : ''}`}>
          <div class="dl-card__head">
            <h3>iOS & iPadOS</h3>
            <span class="tag-pill">TestFlight</span>
          </div>
          <p>
            {isZh()
              ? 'iPhone 与 iPad 原生双栏及外接键盘快捷键，支持局域网绿点直连、离线密封推送与家庭扫码共享。'
              : 'Native iPhone & split-view iPad companion with keyboard shortcuts, LAN direct, sealed push, and QR family pairing.'}
          </p>
          <a
            href={TESTFLIGHT_URL}
            class={`btn ${platformHint() === 'ios' ? 'btn--primary' : 'btn--secondary'} btn--sm`}
            target="_blank"
            rel="noreferrer"
          >
            <span>{isZh() ? '加入 TestFlight' : 'Join TestFlight'}</span>
            <ExternalIcon size={13} />
          </a>
          <span class="dl-card__meta">
            {isZh() ? '原生双栏 · 系统分享 · 离线验签' : 'Split-View · Share · Signed OTA'}
          </span>
        </div>

        {/* Android & Pad */}
        <div class={`card spotlight-card dl-card ${platformHint() === 'android' ? 'dl-card--primary' : ''}`}>
          <div class="dl-card__head">
            <h3>{isZh() ? 'Android 与平板' : 'Android & Pad'}</h3>
            <span class="tag-pill">APK</span>
          </div>
          <p>
            {isZh()
              ? '官方签名安装包（Android 10+），同步适配安卓手机与安卓平板大屏双栏及外接键盘，支持 LAN 直连与 E2EE 中继。'
              : 'Signed APK (Android 10+) for phones and Android tablets with adaptive split-view, keyboard shortcuts, LAN & E2EE relay.'}
          </p>
          <a
            href={androidUrl()}
            class={`btn ${platformHint() === 'android' ? 'btn--primary' : 'btn--secondary'} btn--sm`}
          >
            <DownloadIcon size={14} />
            <span>{isZh() ? '下载签名 APK' : 'Download Signed APK'}</span>
          </a>
          <span class="dl-card__meta">{isZh() ? '手机与平板双栏 · .sha256 校验' : 'Phones & Tablets · .sha256'}</span>
        </div>
      </div>

      {/* Self-Host, Linux & Open Source Bar */}
      <div class="card spotlight-card dl-selfhost-bar">
        <div class="dl-selfhost-bar__copy">
          <div class="dl-selfhost-bar__title">
            <h3>{isZh() ? '自托管、Linux 与开源构建' : 'Self-Host, Linux & Source'}</h3>
            <span class="tag-pill tag-pill--success">Apache-2.0</span>
          </div>
          <p>
            {isZh()
              ? '一键部署 Docker / CF Workers 零知识中继或 Headless Server，亦支持 Linux AppImage 与源码构建。'
              : 'Deploy zero-knowledge Relay (Docker / CF Workers) or Headless Server, or build Linux & source.'}
          </p>
        </div>

        <div class="dl-selfhost-bar__actions">
          <div class="copy-cmd">
            <span style={{ overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap' }}>
              git clone FiftySea-Labs/tidehand
            </span>
            <button
              type="button"
              aria-label="Copy clone command"
              onClick={copyClone}
              style={{
                border: 'none',
                background: 'transparent',
                cursor: 'pointer',
                padding: '2px',
                display: 'inline-flex',
              }}
            >
              <Show when={copied()} fallback={<CopyIcon size={13} />}>
                <CheckIcon size={13} />
              </Show>
            </button>
          </div>
          <div class="dl-card__links">
            <a
              href="https://github.com/FiftySea-Labs/tidehand/blob/main/docs/self-hosted-relay.md"
              target="_blank"
              rel="noreferrer"
            >
              {isZh() ? '自建中继' : 'Relay Guide'}
            </a>
            <a
              href="https://github.com/FiftySea-Labs/tidehand/blob/main/docs/self-hosted-server.md"
              target="_blank"
              rel="noreferrer"
            >
              {isZh() ? 'Headless 服务' : 'Headless Server'}
            </a>
            <a href={RELEASES_URL} target="_blank" rel="noreferrer">
              {isZh() ? 'Linux 与全部 Releases' : 'Linux & Releases'}
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
