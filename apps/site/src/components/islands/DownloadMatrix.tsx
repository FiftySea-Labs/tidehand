import { Show, createSignal, onMount } from 'solid-js';
import type { Lang } from '../../data/copy';
import { CheckIcon, CopyIcon, DownloadIcon, ExternalIcon } from '../Icons';

interface Props {
  lang: Lang;
}

const RELEASES_URL = 'https://github.com/FiftySea-Labs/tidehand/releases';
const LATEST_API = 'https://api.github.com/repos/FiftySea-Labs/tidehand/releases/latest';

export default function DownloadMatrix(props: Props) {
  const isZh = () => props.lang === 'zh';
  const [version, setVersion] = createSignal('v0.1.0');
  const [macArmUrl, setMacArmUrl] = createSignal(`${RELEASES_URL}/latest`);
  const [macIntelUrl, setMacIntelUrl] = createSignal(`${RELEASES_URL}/latest`);
  const [platformHint, setPlatformHint] = createSignal<'mac' | 'ios' | 'android' | 'other'>('mac');
  const [copied, setCopied] = createSignal(false);

  onMount(() => {
    const ua = navigator.userAgent.toLowerCase();
    if (/iphone|ipad|ipod/.test(ua)) setPlatformHint('ios');
    else if (/android/.test(ua)) setPlatformHint('android');
    else if (/mac/.test(ua)) setPlatformHint('mac');
    else setPlatformHint('other');

    // Hydrate direct release DMG links gracefully without blocking page load
    void fetch(LATEST_API, { headers: { Accept: 'application/vnd.github+json' } })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { tag_name?: string; assets?: Array<{ name: string; browser_download_url: string }> } | null) => {
        if (!data) return;
        if (data.tag_name) setVersion(data.tag_name);
        const assets = data.assets ?? [];
        const arm = assets.find((a) => a.name.endsWith('.dmg') && /arm64/i.test(a.name));
        const intel = assets.find((a) => a.name.endsWith('.dmg') && /x64|intel/i.test(a.name));
        if (arm) setMacArmUrl(arm.browser_download_url);
        if (intel) setMacIntelUrl(intel.browser_download_url);
      })
      .catch(() => {
        // Fallback to Releases page silently
      });
  });

  function copyClone() {
    const cmd = 'git clone https://github.com/FiftySea-Labs/tidehand.git';
    void navigator.clipboard?.writeText(cmd);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  return (
    <div class="download-grid">
      {/* macOS */}
      <div
        class={`card spotlight-card dl-card ${platformHint() === 'mac' || platformHint() === 'other' ? 'dl-card--primary' : ''}`}
      >
        <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center' }}>
          <h3>macOS</h3>
          <span class="tag-pill tag-pill--accent">{version()}</span>
        </div>
        <p>
          {isZh()
            ? '正式 Apple 签名与公证 DMG，双击拖入即用，内置 Codex 与 Pi 运行时（macOS 13+）。'
            : 'Apple signed & notarized DMG with bundled Codex and Pi runtimes (macOS 13+).'}
        </p>
        <a href={macArmUrl()} class="btn btn--primary btn--sm" target="_blank" rel="noreferrer">
          <DownloadIcon size={14} />
          <span>{isZh() ? 'Apple Silicon (.dmg)' : 'Apple Silicon (.dmg)'}</span>
        </a>
        <div style={{ display: 'flex', gap: '12px', 'font-size': '12.5px', color: 'var(--muted)' }}>
          <a href={macIntelUrl()} target="_blank" rel="noreferrer" style={{ 'text-decoration': 'underline' }}>
            Intel Mac (.dmg)
          </a>
          <a href={RELEASES_URL} target="_blank" rel="noreferrer" style={{ 'text-decoration': 'underline' }}>
            SHA256SUMS
          </a>
        </div>
      </div>

      {/* iOS & iPadOS */}
      <div class={`card spotlight-card dl-card ${platformHint() === 'ios' ? 'dl-card--primary' : ''}`}>
        <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center' }}>
          <h3>iOS & iPadOS</h3>
          <span class="tag-pill">{isZh() ? '原生双栏' : 'Split-View'}</span>
        </div>
        <p>
          {isZh()
            ? 'iPhone 与 iPad 原生双栏协同，支持局域网绿点直连、离线密封推送与家庭共享扫码加入。'
            : 'Native iPhone & split-view iPad companion with LAN direct, sealed push, and QR family pairing.'}
        </p>
        <a href={RELEASES_URL} class="btn btn--secondary btn--sm" target="_blank" rel="noreferrer">
          <span>{isZh() ? '查看 TestFlight / 发布包' : 'Get iOS / TestFlight'}</span>
          <ExternalIcon size={13} />
        </a>
        <span style={{ 'font-size': '12px', color: 'var(--muted)' }}>
          {isZh() ? '支持系统分享与离线 RSA-SHA256 验签' : 'Share Extension · Signed RSA-SHA256 OTA'}
        </span>
      </div>

      {/* Android */}
      <div class={`card spotlight-card dl-card ${platformHint() === 'android' ? 'dl-card--primary' : ''}`}>
        <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center' }}>
          <h3>Android</h3>
          <span class="tag-pill">APK</span>
        </div>
        <p>
          {isZh()
            ? '官方签名 Android 安装包（Android 10+），同享局域网直连、E2EE 中继、Flow 视图与资料库。'
            : 'Signed Android APK (Android 10+) with direct LAN, E2EE relay, Flow pipelines, and Library.'}
        </p>
        <a href={RELEASES_URL} class="btn btn--secondary btn--sm" target="_blank" rel="noreferrer">
          <DownloadIcon size={14} />
          <span>{isZh() ? '下载签名 APK' : 'Download Signed APK'}</span>
        </a>
        <span style={{ 'font-size': '12px', color: 'var(--muted)' }}>
          {isZh() ? '附完整 .sha256 校验文件' : 'Verified with .sha256 checksums'}
        </span>
      </div>

      {/* Self-Host & Source */}
      <div class="card spotlight-card dl-card">
        <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center' }}>
          <h3>{isZh() ? '自托管与源码' : 'Self-Host & Source'}</h3>
          <span class="tag-pill tag-pill--success">Apache-2.0</span>
        </div>
        <p>
          {isZh()
            ? '一键自建 Docker / Cloudflare Workers 零知识中继、Headless Server，或从 Releases 获取 Win/Linux 预览包。'
            : 'Self-host the zero-knowledge Relay (Docker / CF Workers), run Headless Server, or grab Win/Linux builds.'}
        </p>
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
        <div style={{ display: 'flex', gap: '12px', 'font-size': '12.5px', color: 'var(--muted)' }}>
          <a
            href="https://github.com/FiftySea-Labs/tidehand/blob/main/docs/self-hosted-relay.md"
            target="_blank"
            rel="noreferrer"
            style={{ 'text-decoration': 'underline' }}
          >
            {isZh() ? '自建中继' : 'Relay Guide'}
          </a>
          <a href={RELEASES_URL} target="_blank" rel="noreferrer" style={{ 'text-decoration': 'underline' }}>
            Win / Linux
          </a>
        </div>
      </div>
    </div>
  );
}
