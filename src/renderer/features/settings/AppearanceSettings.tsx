import { createSignal, For, Show } from 'solid-js';
import {
  ACCENT_PALETTES,
  ACCENT_PRESET_IDS,
  APPEARANCE_MODES,
  BUILTIN_THEME_PRESETS,
  CHAT_STYLE_PRESETS,
  CHAT_WIDTH_PRESETS,
  CONTRAST_MODES,
  DENSITY_PRESETS,
  FONT_SIZE_PRESETS,
  isBuiltinThemePresetId,
  MOTION_MODES,
  resolveConcreteAccent,
  type AccentPresetId,
  type AppearanceMode,
  type BuiltinThemePresetId,
  type ChatStylePreset,
  type ChatWidthPreset,
  type ContrastMode,
  type DensityPreset,
  type FontSizePreset,
  type MotionMode,
  type ThemePresetSummary,
} from '../../../shared/appearance';
import type { ThemeValidationIssue } from '../../../shared/custom-theme';
import { usePreferences } from '../../i18n/preferences';
import { useAppearance } from '../../theme/context';
import { Action, ChoiceGroup, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { AppIconPicker } from './AppIconPicker';
import './appearance.css';

interface ModeThumbnailPalette {
  surface: string;
  sidebar: string;
  line: string;
  quiet: string;
  text: string;
  action: string;
}

interface PendingContrastReview {
  name: string;
  rawJson: string;
  issues: ThemeValidationIssue[];
  strippedProtectedKeys: string[];
}

function ModeThumbnail(props: { palette: ModeThumbnailPalette }) {
  return (
    <span class="mode-thumb-canvas" style={{ background: props.palette.surface }} aria-hidden="true">
      <span
        class="mode-thumb-sidebar"
        style={{ background: props.palette.sidebar, 'border-color': props.palette.line }}
      >
        <span class="mode-thumb-dot" style={{ background: props.palette.action }} />
        <span class="mode-thumb-bar mode-thumb-bar-sm" style={{ background: props.palette.text }} />
        <span class="mode-thumb-bar mode-thumb-bar-xs" style={{ background: props.palette.text }} />
      </span>
      <span class="mode-thumb-user" style={{ background: props.palette.quiet }} />
      <span class="mode-thumb-line mode-thumb-line-1" style={{ background: props.palette.text }} />
      <span class="mode-thumb-line mode-thumb-line-2" style={{ background: props.palette.text }} />
      <span
        class="mode-thumb-composer"
        style={{ background: props.palette.surface, 'border-color': props.palette.line }}
      >
        <span class="mode-thumb-send" style={{ background: props.palette.action }} />
      </span>
    </span>
  );
}

export function AppearanceSettings() {
  const { t, tr } = usePreferences();
  const appearance = useAppearance();
  const pref = () => appearance.preference();
  const resolved = () => appearance.resolved();
  const scheme = () => resolved().resolvedScheme;
  const lockedScheme = () => resolved().lockedScheme;

  const [notice, setNotice] = createSignal<{ tone: 'info' | 'error'; text: string } | undefined>();
  const [pendingReview, setPendingReview] = createSignal<PendingContrastReview | undefined>();
  const [busyImport, setBusyImport] = createSignal(false);

  const presetLabels: Record<BuiltinThemePresetId, () => string> = {
    stone: () => tr('Stone', '暖石'),
    paper: () => tr('Paper', '纸墨'),
    slate: () => tr('Slate', '雾岩'),
    sage: () => tr('Sage', '温纸'),
    'high-contrast': () => tr('High Contrast', '高对比'),
  };

  const accentLabels: Record<AccentPresetId, () => string> = {
    theme: () => tr('Theme', '跟随主题'),
    coral: () => tr('Coral', '珊瑚红'),
    cobalt: () => tr('Cobalt', '钴蓝'),
    forest: () => tr('Forest', '苔绿'),
    amber: () => tr('Amber', '琥珀'),
    violet: () => tr('Violet', '鸢尾紫'),
    graphite: () => tr('Graphite', '墨灰'),
  };

  const modeLabels: Record<AppearanceMode, () => string> = {
    light: () => t('light'),
    dark: () => t('dark'),
    auto: () => t('auto'),
  };

  const themeLabel = (item: ThemePresetSummary) =>
    item.builtin && isBuiltinThemePresetId(item.id) ? presetLabels[item.id]() : (item.name ?? item.id);

  const activeThemeSummary = () =>
    appearance.themes().find((item) => item.id === pref().themeId) ?? appearance.themes()[0];

  const activeAccentId = () => resolveConcreteAccent(pref());

  const makeThumb = (targetScheme: 'light' | 'dark'): ModeThumbnailPalette => {
    const summary = activeThemeSummary();
    const preview = summary?.preview[targetScheme];
    const overrideAction =
      pref().accent === 'theme'
        ? (preview?.action ?? ACCENT_PALETTES[activeAccentId()][targetScheme].action)
        : ACCENT_PALETTES[pref().accent as Exclude<AccentPresetId, 'theme'>][targetScheme].action;
    if (preview) {
      return {
        surface: preview.surface,
        sidebar: preview.sidebar,
        line: preview.line,
        quiet: preview.quiet,
        text: preview.text,
        action: overrideAction,
      };
    }
    const fallback = BUILTIN_THEME_PRESETS.stone.variants[targetScheme];
    return {
      surface: fallback.surface,
      sidebar: fallback.sidebar,
      line: fallback.line,
      quiet: fallback.quiet,
      text: fallback.text,
      action: overrideAction,
    };
  };

  const lightThumb = () => makeThumb('light');
  const darkThumb = () => makeThumb('dark');

  const orderedModes: readonly AppearanceMode[] = ['light', 'dark', 'auto'];
  function handleModeKeyDown(event: KeyboardEvent, currentIndex: number) {
    if (lockedScheme()) return;
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const delta = event.key === 'ArrowRight' ? 1 : -1;
    const next = orderedModes[(currentIndex + delta + orderedModes.length) % orderedModes.length];
    appearance.update({ mode: next });
  }

  const fontSizeItems = () =>
    FONT_SIZE_PRESETS.map((value: FontSizePreset) => ({
      value,
      label:
        value === 'small'
          ? tr('Small', '小')
          : value === 'default'
            ? tr('Default', '标准')
            : value === 'large'
              ? tr('Large', '大')
              : tr('Extra large', '超大'),
    }));

  const densityItems = () =>
    DENSITY_PRESETS.map((value: DensityPreset) => ({
      value,
      label:
        value === 'compact'
          ? tr('Compact', '紧凑')
          : value === 'comfortable'
            ? tr('Standard', '标准')
            : tr('Spacious', '舒展'),
    }));

  const chatWidthItems = () =>
    CHAT_WIDTH_PRESETS.map((value: ChatWidthPreset) => ({
      value,
      label: value === 'standard' ? tr('Standard', '标准') : tr('Wide', '宽屏'),
    }));

  const chatStyleItems = () =>
    CHAT_STYLE_PRESETS.map((value: ChatStylePreset) => ({
      value,
      label: value === 'bubble' ? tr('Bubble', '气泡') : tr('Document', '文档流'),
    }));

  const contrastItems = () =>
    CONTRAST_MODES.map((value: ContrastMode) => ({
      value,
      label:
        value === 'auto'
          ? tr('System', '跟随系统')
          : value === 'standard'
            ? tr('Standard', '标准')
            : tr('Enhanced', '增强'),
    }));

  const motionItems = () =>
    MOTION_MODES.map((value: MotionMode) => ({
      value,
      label:
        value === 'auto' ? tr('System', '跟随系统') : value === 'reduce' ? tr('Reduce', '开启') : tr('Normal', '关闭'),
    }));

  const defaultAccentSwatch = () => {
    const summary = activeThemeSummary();
    if (summary && !summary.builtin) return summary.preview[scheme()].action;
    const currentId = pref().themeId;
    const builtinId: BuiltinThemePresetId = isBuiltinThemePresetId(currentId) ? currentId : 'stone';
    return ACCENT_PALETTES[BUILTIN_THEME_PRESETS[builtinId].defaultAccent][scheme()].swatch;
  };

  async function handleImport() {
    setNotice(undefined);
    setBusyImport(true);
    try {
      const result = await appearance.importTheme();
      if (result.status === 'canceled') return;
      if (result.status === 'imported') {
        const strippedCount = result.strippedProtectedKeys?.length ?? 0;
        setNotice({
          tone: 'info',
          text:
            strippedCount > 0
              ? tr(
                  `Imported "${result.name}" (${strippedCount} protected status tokens kept by host).`,
                  `已导入「${result.name}」（已按语义豁免保留 ${strippedCount} 项状态色）。`,
                )
              : tr(`Imported "${result.name}".`, `已导入并应用「${result.name}」。`),
        });
        return;
      }
      if (result.status === 'needs_fix' && result.rawJson && result.issues) {
        setPendingReview({
          name: result.name ?? 'Custom theme',
          rawJson: result.rawJson,
          issues: result.issues,
          strippedProtectedKeys: result.strippedProtectedKeys ?? [],
        });
        return;
      }
      setNotice({
        tone: 'error',
        text: result.error ?? tr('Theme file is not valid.', '主题文件格式或明暗极性校验未通过。'),
      });
    } finally {
      setBusyImport(false);
    }
  }

  async function handleConfirmAutoFix() {
    const review = pendingReview();
    if (!review) return;
    setBusyImport(true);
    try {
      const result = await appearance.importTheme({ rawJson: review.rawJson, autoFix: true });
      setPendingReview(undefined);
      if (result.status === 'imported') {
        setNotice({
          tone: 'info',
          text: tr(
            `Auto-calibrated contrast and imported "${result.name}".`,
            `已自动校准对比度并导入「${result.name}」。`,
          ),
        });
      } else {
        setNotice({
          tone: 'error',
          text: result.error ?? tr('Auto-calibration failed.', '对比度自动校准失败。'),
        });
      }
    } finally {
      setBusyImport(false);
    }
  }

  async function handleExport() {
    setNotice(undefined);
    const result = await appearance.exportTheme();
    if (result.exported) {
      setNotice({
        tone: 'info',
        text: tr('Exported current theme JSON.', '已导出当前主题 JSON 文件。'),
      });
    }
  }

  async function handleDeleteCustom(item: ThemePresetSummary) {
    setNotice(undefined);
    const ok = await appearance.deleteCustomTheme(item.id);
    if (ok) {
      setNotice({
        tone: 'info',
        text: tr(`Removed "${themeLabel(item)}".`, `已移除自定义主题「${themeLabel(item)}」。`),
      });
    }
  }

  return (
    <div class="appearance-settings">
      <header class="settings-section-head">
        <h2>{t('appearance')}</h2>
        <Show when={appearance.customized()}>
          <button type="button" class="text-link appearance-reset-btn" onClick={() => appearance.reset()}>
            {tr('Restore defaults', '恢复默认外观')}
          </button>
        </Show>
      </header>

      {/* Live Preview Strip — zero-latency visual feedback inside Settings */}
      <div class="appearance-preview" aria-label={tr('Live theme preview', '实时外观预览')}>
        <div class="preview-sidebar" aria-hidden="true">
          <div class="preview-brand">
            <span class="preview-brand-dot" />
            <span class="preview-brand-name">{t('app')}</span>
          </div>
          <div class="preview-nav-item is-active">{t('harbor')}</div>
          <div class="preview-nav-item">{t('atlas')}</div>
        </div>
        <div class="preview-stage">
          <div class="preview-msg-user">{tr('Summarize the theme tokens', '整理一下主题语义变量')}</div>
          <div class={['preview-msg-bot', { 'is-document': pref().chatStyle === 'document' }]}>
            <p class="preview-msg-copy">
              {tr('Status colors stay independent from ', '状态语义色与强调色保持独立，代码使用 ')}
              <code>--syntax-*</code>
            </p>
            <div class="preview-code-line">
              <span class="preview-syn-kwd">const</span> <span class="preview-syn-fn">contrast</span> ={' '}
              <span class="preview-syn-num">4.5</span>; <span class="preview-syn-str">&apos;wcag-aa&apos;</span>
            </div>
          </div>
          <div class="preview-footer-row">
            <span class="preview-cta">{tr('Primary action', '主操作')}</span>
            <span class="status-chip passed">
              <span class="status-dot active" />
              {tr('Connected', '已连接')}
            </span>
            <span class="status-chip warn">{tr('Pending', '待确认')}</span>
          </div>
        </div>
      </div>

      <Show when={appearance.error()}>
        <p class="inline-feedback" role="alert">
          {tr('Failed to save appearance settings.', '保存外观设置失败，已恢复上次设置。')}
        </p>
      </Show>
      <Show when={notice()}>
        {(msg) => (
          <p class={msg().tone === 'error' ? 'inline-feedback' : 'appearance-notice'} role="status">
            {msg().text}
          </p>
        )}
      </Show>

      <div class="settings-rows appearance-rows">
        {/* Appearance mode */}
        <div class="setting-row appearance-mode-row">
          <div class="setting-label">
            <span>{tr('Appearance mode', '外观模式')}</span>
            <Show when={lockedScheme()}>
              {(only) => (
                <small class="muted">
                  {only() === 'dark'
                    ? tr('This theme provides dark appearance only.', '当前自定义主题仅提供深色方案。')
                    : tr('This theme provides light appearance only.', '当前自定义主题仅提供浅色方案。')}
                </small>
              )}
            </Show>
          </div>
          <div
            class="mode-thumb-group"
            role="radiogroup"
            aria-label={tr('Appearance mode', '外观模式')}
            aria-disabled={lockedScheme() ? 'true' : undefined}
          >
            <For each={orderedModes}>
              {(mode, index) => {
                const selected = () => (lockedScheme() ? lockedScheme() === mode : pref().mode === mode);
                return (
                  <button
                    type="button"
                    role="radio"
                    class="mode-thumb-btn"
                    data-mode={mode}
                    disabled={lockedScheme() !== null}
                    aria-checked={selected() ? 'true' : 'false'}
                    tabindex={selected() ? 0 : -1}
                    onClick={() => appearance.update({ mode })}
                    onKeyDown={(e) => handleModeKeyDown(e, index())}
                  >
                    <span class="mode-thumb-frame">
                      <span class="mode-thumb-inner">
                        <ModeThumbnail palette={mode === 'dark' ? darkThumb() : lightThumb()} />
                        <Show when={mode === 'auto'}>
                          <span class="mode-thumb-split">
                            <ModeThumbnail palette={darkThumb()} />
                          </span>
                        </Show>
                      </span>
                    </span>
                    <span class="mode-thumb-label">{modeLabels[mode]()}</span>
                  </button>
                );
              }}
            </For>
          </div>
        </div>

        {/* Color theme presets + local custom themes */}
        <div class="setting-row appearance-preset-row">
          <span>{tr('Color theme', '配色主题')}</span>
          <div class="theme-preset-grid" role="radiogroup" aria-label={tr('Color theme', '配色主题')}>
            <For each={appearance.themes()}>
              {(item) => {
                const selected = () => pref().themeId === item.id;
                const palette = () => item.preview[scheme()];
                const singleOnly = () => (item.supportedSchemes.length === 1 ? item.supportedSchemes[0] : null);
                return (
                  <div class="theme-preset-wrap">
                    <button
                      type="button"
                      role="radio"
                      class="theme-preset-pill"
                      data-preset-id={item.id}
                      aria-checked={selected() ? 'true' : 'false'}
                      onClick={() => appearance.update({ themeId: item.id })}
                    >
                      <span class="theme-preset-swatch" aria-hidden="true">
                        <span style={{ background: palette().sidebar }} />
                        <span style={{ background: palette().surface }} />
                        <span style={{ background: palette().action }} />
                      </span>
                      <span>{themeLabel(item)}</span>
                      <Show when={singleOnly()}>
                        {(only) => (
                          <span class="theme-variant-tag">
                            {only() === 'dark' ? tr('Dark', '仅深') : tr('Light', '仅浅')}
                          </span>
                        )}
                      </Show>
                    </button>
                    <Show when={!item.builtin}>
                      <button
                        type="button"
                        class="theme-delete-btn row-secondary"
                        aria-label={tr(`Remove ${themeLabel(item)}`, `移除 ${themeLabel(item)}`)}
                        title={tr('Remove theme', '移除主题')}
                        onClick={() => void handleDeleteCustom(item)}
                      >
                        <Icon name="close" />
                      </button>
                    </Show>
                  </div>
                );
              }}
            </For>
          </div>
        </div>

        {/* Accent color override */}
        <div class="setting-row appearance-accent-row">
          <span>{tr('Accent color', '强调色')}</span>
          <div class="accent-picker" role="radiogroup" aria-label={tr('Accent color', '强调色')}>
            <For each={ACCENT_PRESET_IDS}>
              {(accentId) => {
                const selected = () => pref().accent === accentId;
                const color = () =>
                  accentId === 'theme' ? defaultAccentSwatch() : ACCENT_PALETTES[accentId][scheme()].swatch;
                return (
                  <button
                    type="button"
                    role="radio"
                    class="accent-pill"
                    data-accent-id={accentId}
                    aria-checked={selected() ? 'true' : 'false'}
                    aria-label={accentLabels[accentId]()}
                    title={accentLabels[accentId]()}
                    onClick={() => appearance.update({ accent: accentId })}
                  >
                    <span class="accent-dot" style={{ background: color() }}>
                      <Show when={selected()}>
                        <Icon name="check" />
                      </Show>
                    </span>
                    <Show when={accentId === 'theme'}>
                      <span class="accent-pill-label">{accentLabels[accentId]()}</span>
                    </Show>
                  </button>
                );
              }}
            </For>
          </div>
        </div>

        {/* App icon selector */}
        <div class="setting-row appearance-icon-row">
          <span>{tr('App icon', '应用图标')}</span>
          <AppIconPicker value={pref().appIcon} onChange={(appIcon) => appearance.update({ appIcon })} />
        </div>

        <h3>{tr('Typography & layout', '排版与布局')}</h3>

        <div class="setting-row">
          <span>{tr('Font size', '界面字号')}</span>
          <ChoiceGroup
            label={tr('Font size', '界面字号')}
            items={fontSizeItems()}
            value={pref().fontSize}
            onChange={(fontSize) => appearance.update({ fontSize })}
          />
        </div>

        <div class="setting-row">
          <span>{tr('Layout density', '布局密度')}</span>
          <ChoiceGroup
            label={tr('Layout density', '布局密度')}
            items={densityItems()}
            value={pref().density}
            onChange={(density) => appearance.update({ density })}
          />
        </div>

        <div class="setting-row">
          <span>{tr('Interface font', '界面字体')}</span>
          <select
            class="setting-select"
            aria-label={tr('Interface font', '界面字体')}
            value={pref().interfaceFont ?? ''}
            onChange={(e) => appearance.update({ interfaceFont: e.currentTarget.value || null })}
          >
            <option value="">{tr('Geist (Default)', 'Geist（默认）')}</option>
            <For each={appearance.fonts().interfaceFonts}>{(font) => <option value={font}>{font}</option>}</For>
          </select>
        </div>

        <div class="setting-row appearance-code-font-row">
          <div class="setting-label">
            <span>{tr('Code font', '代码字体')}</span>
            <code class="code-font-sample">// 0O 1lI =&gt; !==</code>
          </div>
          <select
            class="setting-select"
            aria-label={tr('Code font', '代码字体')}
            value={pref().codeFont ?? ''}
            onChange={(e) => appearance.update({ codeFont: e.currentTarget.value || null })}
          >
            <option value="">{tr('System monospace (Default)', '系统等宽（默认）')}</option>
            <For each={appearance.fonts().codeFonts}>{(font) => <option value={font}>{font}</option>}</For>
          </select>
        </div>

        <div class="setting-row">
          <span>{tr('Chat width', '对话栏宽')}</span>
          <ChoiceGroup
            label={tr('Chat width', '对话栏宽')}
            items={chatWidthItems()}
            value={pref().chatWidth}
            onChange={(chatWidth) => appearance.update({ chatWidth })}
          />
        </div>

        <div class="setting-row">
          <span>{tr('Chat style', '对话形态')}</span>
          <ChoiceGroup
            label={tr('Chat style', '对话形态')}
            items={chatStyleItems()}
            value={pref().chatStyle}
            onChange={(chatStyle) => appearance.update({ chatStyle })}
          />
        </div>

        <h3>{tr('Accessibility & window', '无障碍与窗口')}</h3>

        <div class="setting-row">
          <span>{tr('High contrast', '高对比度增强')}</span>
          <ChoiceGroup
            label={tr('High contrast', '高对比度增强')}
            items={contrastItems()}
            value={pref().contrast}
            onChange={(contrast) => appearance.update({ contrast })}
          />
        </div>

        <div class="setting-row">
          <span>{tr('Reduce motion', '减少动态效果')}</span>
          <ChoiceGroup
            label={tr('Reduce motion', '减少动态效果')}
            items={motionItems()}
            value={pref().motion}
            onChange={(motion) => appearance.update({ motion })}
          />
        </div>

        <Show when={appearance.supportsVibrancy()}>
          <div class="setting-row">
            <span>{tr('Sidebar translucency', '侧栏微透材质')}</span>
            <button
              type="button"
              class="switch-control"
              role="switch"
              aria-label={tr('Sidebar translucency', '侧栏微透材质')}
              aria-checked={pref().sidebarVibrancy ? 'true' : 'false'}
              onClick={() => appearance.update({ sidebarVibrancy: !pref().sidebarVibrancy })}
            />
          </div>
        </Show>

        <h3>{tr('Custom themes', '自定义主题')}</h3>

        <div class="setting-row appearance-custom-row">
          <span>{tr('Theme JSON / VSCode theme', '主题 JSON / VSCode 主题')}</span>
          <div class="actions">
            <Action icon="upload" disabled={busyImport()} onClick={() => void handleImport()}>
              {tr('Import JSON / VSCode', '导入 JSON / VSCode')}
            </Action>
            <Action icon="copy" onClick={() => void handleExport()}>
              {tr('Export current', '导出当前')}
            </Action>
            <Action icon="folder" onClick={() => void appearance.openThemesDir()}>
              {tr('Open folder', '打开目录')}
            </Action>
          </div>
        </div>
      </div>

      {/* Contrast guardrail review modal when imported JSON fails WCAG AA */}
      <Show when={pendingReview()}>
        {(review) => (
          <Modal title={tr('Contrast check needed', '主题对比度未达标')} onClose={() => setPendingReview(undefined)}>
            <div class="contrast-review-modal">
              <p>
                {tr(
                  `"${review().name}" has contrast pairs below WCAG AA (4.5:1). TideHand can adjust lightness while preserving hues before importing.`,
                  `「${review().name}」包含低于 WCAG AA（4.5:1）的色对。搭把手可在保持色相的前提下自动校准亮度并导入。`,
                )}
              </p>
              <ul class="contrast-issue-list">
                <For each={review().issues}>
                  {(issue) => (
                    <li class="contrast-issue-row">
                      <span>{`${issue.variant} · ${issue.pair}`}</span>
                      <span class={issue.severity === 'error' ? 'status-chip warn' : 'status-chip'}>
                        {`${issue.actualRatio}:1 / ≥${issue.requiredRatio}:1`}
                      </span>
                    </li>
                  )}
                </For>
              </ul>
              <Show when={review().strippedProtectedKeys.length > 0}>
                <p class="muted">
                  {tr(
                    `Protected status tokens ignored: ${review().strippedProtectedKeys.join(', ')}`,
                    `已豁免忽略的状态语义色：${review().strippedProtectedKeys.join(', ')}`,
                  )}
                </p>
              </Show>
              <footer class="dialog-footer-actions">
                <Action onClick={() => setPendingReview(undefined)}>{t('cancel')}</Action>
                <Action primary disabled={busyImport()} onClick={() => void handleConfirmAutoFix()}>
                  {tr('Auto-adjust & import', '自动校准并导入')}
                </Action>
              </footer>
            </div>
          </Modal>
        )}
      </Show>

      <span class="sr-only" data-modes-count={APPEARANCE_MODES.length} />
    </div>
  );
}
