import { For, createSignal, onMount } from 'solid-js';
import type { Lang } from '../../data/copy';

interface Props {
  lang: Lang;
}

const PRESETS = [
  { id: 'stone', nameEn: 'Stone', nameZh: '暖石', swatch: '#f5f3f0' },
  { id: 'paper', nameEn: 'Paper', nameZh: '素纸', swatch: '#fafaf9' },
  { id: 'slate', nameEn: 'Slate', nameZh: '岩蓝', swatch: '#edf2f7' },
  { id: 'sage', nameEn: 'Sage', nameZh: '青苔', swatch: '#edf3ee' },
  { id: 'hc', nameEn: 'High Contrast', nameZh: '高对比', swatch: '#ffffff' },
] as const;

const ACCENTS = [
  { id: 'coral', nameEn: 'Coral', nameZh: '珊瑚', swatch: '#c94630' },
  { id: 'cobalt', nameEn: 'Cobalt', nameZh: '钴蓝', swatch: '#2563eb' },
  { id: 'forest', nameEn: 'Forest', nameZh: '森绿', swatch: '#1f7a4c' },
  { id: 'amber', nameEn: 'Amber', nameZh: '琥珀', swatch: '#bd6e0e' },
  { id: 'violet', nameEn: 'Violet', nameZh: '紫罗兰', swatch: '#6d4cd1' },
  { id: 'graphite', nameEn: 'Graphite', nameZh: '石墨', swatch: '#2c2a28' },
] as const;

const APP_ICONS = [
  { id: 'classic', labelEn: 'Charcoal', labelZh: '经典炭黑', src: '/brand/icon-classic.svg' },
  { id: 'porcelain', labelEn: 'Porcelain', labelZh: '陶瓷浅白', src: '/brand/icon-porcelain.svg' },
  { id: 'abyssal', labelEn: 'Abyssal', labelZh: '深海曜石', src: '/brand/icon-abyssal.svg' },
  { id: 'coral', labelEn: 'Coral Signal', labelZh: '珊瑚信号', src: '/brand/icon-coral.svg' },
  { id: 'copper', labelEn: 'Copper', labelZh: '拉丝暖铜', src: '/brand/icon-copper.svg' },
  { id: 'glass', labelEn: 'Glass', labelZh: '霜面玻璃', src: '/brand/icon-glass.svg' },
  { id: 'blueprint', labelEn: 'Minimal', labelZh: '极简线条', src: '/brand/icon-blueprint.svg' },
] as const;

const AVATAR_PACKS = [
  {
    id: 'default',
    nameEn: 'Default + 24 People',
    nameZh: '默认 + 24 人物职业',
    countEn: '152 BOTs · 88 Flows',
    countZh: '152 助手 · 88 流程',
    tone: 'coral',
    glyph: 'P',
  },
  {
    id: 'ink',
    nameEn: 'Editorial Ink',
    nameZh: '编辑墨韵',
    countEn: 'Subtle nods & glances',
    countZh: '轻柔点头与眨眼',
    tone: 'cobalt',
    glyph: 'I',
  },
  {
    id: 'origami',
    nameEn: 'Origami',
    nameZh: '折纸几何',
    countEn: 'Living paper folds',
    countZh: '折面动态呼吸',
    tone: 'sage',
    glyph: 'O',
  },
  {
    id: 'bauhaus',
    nameEn: 'Bauhaus',
    nameZh: '包豪斯',
    countEn: 'Shifting geometry',
    countZh: '几何平衡律动',
    tone: 'violet',
    glyph: 'B',
  },
  {
    id: 'signal',
    nameEn: 'Signal',
    nameZh: '信号仪表',
    countEn: 'Sweeping live gauges',
    countZh: '实时状态扫频',
    tone: 'coral',
    glyph: 'S',
  },
] as const;

export default function AppearancePlayground(props: Props) {
  const isZh = () => props.lang === 'zh';
  const [preset, setPreset] = createSignal('stone');
  const [accent, setAccent] = createSignal('coral');
  const [mode, setMode] = createSignal<'light' | 'dark'>('light');
  const [selectedIcon, setSelectedIcon] = createSignal<(typeof APP_ICONS)[number]>(APP_ICONS[0]);
  const [selectedPack, setSelectedPack] = createSignal<(typeof AVATAR_PACKS)[number]>(AVATAR_PACKS[0]);

  onMount(() => {
    const root = document.documentElement;
    if (root.dataset.theme === 'dark') setMode('dark');
    if (root.dataset.preset) setPreset(root.dataset.preset);
    if (root.dataset.accent) setAccent(root.dataset.accent);
  });

  function applyTheme(nextMode: 'light' | 'dark', nextPreset: string, nextAccent: string) {
    setMode(nextMode);
    setPreset(nextPreset);
    setAccent(nextAccent);
    const root = document.documentElement;
    root.dataset.theme = nextMode;
    root.dataset.preset = nextPreset;
    root.dataset.accent = nextAccent;
    try {
      localStorage.setItem('tidehand-site-theme', nextMode);
    } catch {
      // ignore storage errors
    }
  }

  return (
    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '20px' }}>
      <div class="card spotlight-card appearance-bar">
        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '18px' }}>
          <div>
            <div
              style={{ 'font-size': '12px', 'font-weight': 600, color: 'var(--muted)', 'text-transform': 'uppercase' }}
            >
              {isZh() ? '实时整页换肤 · 明暗模式' : 'Live page preview · Mode'}
            </div>
            <div class="swatch-row">
              <button
                type="button"
                class={`swatch-btn ${mode() === 'light' ? 'is-active' : ''}`}
                onClick={() => applyTheme('light', preset(), accent())}
              >
                ☀ {isZh() ? '浅色 Light' : 'Light'}
              </button>
              <button
                type="button"
                class={`swatch-btn ${mode() === 'dark' ? 'is-active' : ''}`}
                onClick={() => applyTheme('dark', preset(), accent())}
              >
                ☾ {isZh() ? '深色 Dark' : 'Dark'}
              </button>
            </div>
          </div>

          <div>
            <div
              style={{ 'font-size': '12px', 'font-weight': 600, color: 'var(--muted)', 'text-transform': 'uppercase' }}
            >
              {isZh() ? '5 套双模中性主题' : '5 Dual-Mode Neutral Palettes'}
            </div>
            <div class="swatch-row">
              <For each={PRESETS}>
                {(p) => (
                  <button
                    type="button"
                    class={`swatch-btn ${preset() === p.id ? 'is-active' : ''}`}
                    onClick={() => applyTheme(mode(), p.id, accent())}
                  >
                    <span class="swatch-dot" style={{ background: p.swatch }} />
                    <span>{isZh() ? p.nameZh : p.nameEn}</span>
                  </button>
                )}
              </For>
            </div>
          </div>

          <div>
            <div
              style={{ 'font-size': '12px', 'font-weight': 600, color: 'var(--muted)', 'text-transform': 'uppercase' }}
            >
              {isZh() ? '6 种克制强调色' : '6 Curated Accents'}
            </div>
            <div class="swatch-row">
              <For each={ACCENTS}>
                {(a) => (
                  <button
                    type="button"
                    class={`swatch-btn ${accent() === a.id ? 'is-active' : ''}`}
                    onClick={() => applyTheme(mode(), preset(), a.id)}
                  >
                    <span class="swatch-dot" style={{ background: a.swatch }} />
                    <span>{isZh() ? a.nameZh : a.nameEn}</span>
                  </button>
                )}
              </For>
            </div>
          </div>
        </div>

        <div>
          <div
            style={{
              display: 'flex',
              'align-items': 'center',
              'justify-content': 'space-between',
              'margin-bottom': '14px',
            }}
          >
            <span
              style={{ 'font-size': '12px', 'font-weight': 600, color: 'var(--muted)', 'text-transform': 'uppercase' }}
            >
              {isZh()
                ? '7 款双潮搭手应用图标变体（电脑、手机与平板可选）'
                : '7 Selectable Clasp Tide App Icons (Desktop, Mobile & Pad)'}
            </span>
            <span class="tag-pill tag-pill--accent">{isZh() ? selectedIcon().labelZh : selectedIcon().labelEn}</span>
          </div>

          <div class="icon-gallery">
            <For each={APP_ICONS}>
              {(icon) => (
                <button
                  type="button"
                  class={`app-icon-tile ${selectedIcon().id === icon.id ? 'is-active' : ''}`}
                  onClick={() => setSelectedIcon(icon)}
                >
                  <img src={icon.src} alt={icon.labelEn} width="56" height="56" />
                  <span>{isZh() ? icon.labelZh : icon.labelEn}</span>
                </button>
              )}
            </For>
          </div>
        </div>
      </div>

      {/* Living Avatar Style Packs Showcase */}
      <div class="card spotlight-card avatar-packs-bar">
        <div
          style={{
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'space-between',
            gap: '12px',
            'flex-wrap': 'wrap',
          }}
        >
          <div>
            <div
              style={{ 'font-size': '12px', 'font-weight': 600, color: 'var(--muted)', 'text-transform': 'uppercase' }}
            >
              {isZh()
                ? '5 大活体头像风格包 · 216 款 BOT 伙伴 & 120 款 Flow 徽章'
                : '5 Living Avatar Style Packs · 216 BOT Companions & 120 Flow Badges'}
            </div>
            <div style={{ 'font-size': '13px', color: 'var(--text-secondary)', 'margin-top': '4px' }}>
              {isZh()
                ? '聚焦时轻柔呼吸、眨眼与微动响应实时运行态，开启「减弱动态效果」即自动静止。'
                : 'Gentle idle breathing, blinks, and live state cues across Desktop and Mobile — static automatically under Reduce Motion.'}
            </div>
          </div>
          <span class="tag-pill tag-pill--accent">{isZh() ? selectedPack().nameZh : selectedPack().nameEn}</span>
        </div>

        <div class="avatar-packs-grid">
          <For each={AVATAR_PACKS}>
            {(pack) => (
              <button
                type="button"
                class={`avatar-pack-tile ${selectedPack().id === pack.id ? 'is-active' : ''}`}
                onClick={() => setSelectedPack(pack)}
              >
                <span class={`tidekin tidekin--${pack.tone} avatar-pack-glyph`}>{pack.glyph}</span>
                <div style={{ 'font-size': '13px', 'font-weight': 600 }}>{isZh() ? pack.nameZh : pack.nameEn}</div>
                <div style={{ 'font-size': '11.5px', color: 'var(--muted)' }}>
                  {isZh() ? pack.countZh : pack.countEn}
                </div>
              </button>
            )}
          </For>
        </div>
      </div>
    </div>
  );
}
