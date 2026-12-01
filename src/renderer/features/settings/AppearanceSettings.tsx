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
  const { t, i18nT } = usePreferences();
  const appearance = useAppearance();
  const pref = () => appearance.preference();
  const resolved = () => appearance.resolved();
  const scheme = () => resolved().resolvedScheme;
  const lockedScheme = () => resolved().lockedScheme;

  const [notice, setNotice] = createSignal<{ tone: 'info' | 'error'; text: string } | undefined>();
  const [pendingReview, setPendingReview] = createSignal<PendingContrastReview | undefined>();
  const [busyImport, setBusyImport] = createSignal(false);

  const presetLabels: Record<BuiltinThemePresetId, () => string> = {
    stone: () => i18nT('domain.appearance.preset.stone'),
    paper: () => i18nT('desktop.settingsGeneral.paper'),
    slate: () => i18nT('desktop.settingsGeneral.slate'),
    sage: () => i18nT('desktop.settingsGeneral.sage'),
    'high-contrast': () => i18nT('domain.appearance.preset.highContrast'),
  };

  const accentLabels: Record<AccentPresetId, () => string> = {
    theme: () => i18nT('desktop.settingsGeneral.theme'),
    coral: () => i18nT('desktop.settingsGeneral.coral'),
    cobalt: () => i18nT('domain.appearance.accent.cobalt'),
    forest: () => i18nT('desktop.settingsGeneral.forest'),
    amber: () => i18nT('domain.appearance.accent.amber'),
    violet: () => i18nT('desktop.settingsGeneral.violet'),
    graphite: () => i18nT('desktop.settingsGeneral.graphite'),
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
          ? i18nT('domain.appearance.font.small')
          : value === 'default'
            ? i18nT('domain.appearance.font.default')
            : value === 'large'
              ? i18nT('domain.appearance.font.large')
              : i18nT('desktop.settingsGeneral.extraLarge'),
    }));

  const densityItems = () =>
    DENSITY_PRESETS.map((value: DensityPreset) => ({
      value,
      label:
        value === 'compact'
          ? i18nT('domain.appearance.density.compact')
          : value === 'comfortable'
            ? i18nT('domain.appearance.density.standard')
            : i18nT('desktop.settingsGeneral.spacious'),
    }));

  const chatWidthItems = () =>
    CHAT_WIDTH_PRESETS.map((value: ChatWidthPreset) => ({
      value,
      label: value === 'standard' ? i18nT('domain.appearance.density.standard') : i18nT('desktop.settingsGeneral.wide'),
    }));

  const chatStyleItems = () =>
    CHAT_STYLE_PRESETS.map((value: ChatStylePreset) => ({
      value,
      label: value === 'bubble' ? i18nT('desktop.settingsGeneral.bubble') : i18nT('desktop.settingsGeneral.document'),
    }));

  const contrastItems = () =>
    CONTRAST_MODES.map((value: ContrastMode) => ({
      value,
      label:
        value === 'auto'
          ? i18nT('desktop.settingsGeneral.system')
          : value === 'standard'
            ? i18nT('domain.appearance.density.standard')
            : i18nT('desktop.settingsGeneral.enhanced'),
    }));

  const motionItems = () =>
    MOTION_MODES.map((value: MotionMode) => ({
      value,
      label:
        value === 'auto' ? i18nT('desktop.settingsGeneral.system') : value === 'reduce' ? i18nT('desktop.settingsGeneral.reduce') : i18nT('desktop.settingsGeneral.normal'),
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
              ? i18nT('desktop.settingsGeneral.importedProtectedStatusTokensKept', {
                  name: result.name ?? '',
                  strippedCount,
                })
              : i18nT('desktop.settingsGeneral.imported', { name: result.name ?? '' }),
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
        text: result.error ?? i18nT('desktop.settingsGeneral.themeFileIsNotValid'),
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
          text: i18nT('desktop.settingsGeneral.autoCalibratedContrastAndImported', { name: result.name ?? '' }),
        });
      } else {
        setNotice({
          tone: 'error',
          text: result.error ?? i18nT('desktop.settingsGeneral.autoCalibrationFailed'),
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
        text: i18nT('desktop.settingsGeneral.exportedCurrentThemeJson'),
      });
    }
  }

  async function handleDeleteCustom(item: ThemePresetSummary) {
    setNotice(undefined);
    const ok = await appearance.deleteCustomTheme(item.id);
    if (ok) {
      setNotice({
        tone: 'info',
        text: i18nT('desktop.settingsGeneral.removed', { themeLabelitem: themeLabel(item) }),
      });
    }
  }

  return (
    <div class="appearance-settings">
      <header class="settings-section-head">
        <h2>{t('appearance')}</h2>
        <Show when={appearance.customized()}>
          <button type="button" class="text-link appearance-reset-btn" onClick={() => appearance.reset()}>
            {i18nT('desktop.settingsGeneral.restoreDefaults')}
          </button>
        </Show>
      </header>

      {/* Live Preview Strip — zero-latency visual feedback inside Settings */}
      <div class="appearance-preview" aria-label={i18nT('desktop.settingsGeneral.liveThemePreview')}>
        <div class="preview-sidebar" aria-hidden="true">
          <div class="preview-brand">
            <span class="preview-brand-dot" />
            <span class="preview-brand-name">{t('app')}</span>
          </div>
          <div class="preview-nav-item is-active">{t('harbor')}</div>
          <div class="preview-nav-item">{t('atlas')}</div>
        </div>
        <div class="preview-stage">
          <div class="preview-msg-user">{i18nT('desktop.settingsGeneral.summarizeTheThemeTokens')}</div>
          <div class={['preview-msg-bot', { 'is-document': pref().chatStyle === 'document' }]}>
            <p class="preview-msg-copy">
              {i18nT('desktop.settingsGeneral.statusColorsStayIndependentFrom')}
              <code>--syntax-*</code>
            </p>
            <div class="preview-code-line">
              <span class="preview-syn-kwd">const</span> <span class="preview-syn-fn">contrast</span> ={' '}
              <span class="preview-syn-num">4.5</span>; <span class="preview-syn-str">&apos;wcag-aa&apos;</span>
            </div>
          </div>
          <div class="preview-footer-row">
            <span class="preview-cta">{i18nT('desktop.settingsGeneral.primaryAction')}</span>
            <span class="status-chip passed">
              <span class="status-dot active" />
              {i18nT('domain.status.connected')}
            </span>
            <span class="status-chip warn">{i18nT('desktop.settingsGeneral.pending')}</span>
          </div>
        </div>
      </div>

      <Show when={appearance.error()}>
        <p class="inline-feedback" role="alert">
          {i18nT('desktop.settingsGeneral.failedToSaveAppearanceSettings')}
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
            <span>{i18nT('desktop.settingsGeneral.appearanceMode')}</span>
            <Show when={lockedScheme()}>
              {(only) => (
                <small class="muted">
                  {only() === 'dark'
                    ? i18nT('desktop.settingsGeneral.thisThemeProvidesDarkAppearance')
                    : i18nT('desktop.settingsGeneral.thisThemeProvidesLightAppearance')}
                </small>
              )}
            </Show>
          </div>
          <div
            class="mode-thumb-group"
            role="radiogroup"
            aria-label={i18nT('desktop.settingsGeneral.appearanceMode')}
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
          <span>{i18nT('desktop.settingsGeneral.colorTheme')}</span>
          <div class="theme-preset-grid" role="radiogroup" aria-label={i18nT('desktop.settingsGeneral.colorTheme')}>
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
                            {only() === 'dark' ? i18nT('desktop.settingsGeneral.dark') : i18nT('desktop.settingsGeneral.light')}
                          </span>
                        )}
                      </Show>
                    </button>
                    <Show when={!item.builtin}>
                      <button
                        type="button"
                        class="theme-delete-btn row-secondary"
                        aria-label={i18nT('desktop.settingsGeneral.remove', { themeLabelitem: themeLabel(item) })}
                        title={i18nT('desktop.settingsGeneral.removeTheme')}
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
          <span>{i18nT('desktop.settingsGeneral.accentColor')}</span>
          <div class="accent-picker" role="radiogroup" aria-label={i18nT('desktop.settingsGeneral.accentColor')}>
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
          <span>{i18nT('desktop.settingsGeneral.appIcon')}</span>
          <AppIconPicker value={pref().appIcon} onChange={(appIcon) => appearance.update({ appIcon })} />
        </div>

        <h3>{i18nT('desktop.settingsGeneral.typographyLayout')}</h3>

        <div class="setting-row">
          <span>{i18nT('desktop.settingsGeneral.fontSize')}</span>
          <ChoiceGroup
            label={i18nT('desktop.settingsGeneral.fontSize')}
            items={fontSizeItems()}
            value={pref().fontSize}
            onChange={(fontSize) => appearance.update({ fontSize })}
          />
        </div>

        <div class="setting-row">
          <span>{i18nT('desktop.settingsGeneral.layoutDensity')}</span>
          <ChoiceGroup
            label={i18nT('desktop.settingsGeneral.layoutDensity')}
            items={densityItems()}
            value={pref().density}
            onChange={(density) => appearance.update({ density })}
          />
        </div>

        <div class="setting-row">
          <span>{i18nT('desktop.settingsGeneral.interfaceFont')}</span>
          <select
            class="setting-select"
            aria-label={i18nT('desktop.settingsGeneral.interfaceFont')}
            value={pref().interfaceFont ?? ''}
            onChange={(e) => appearance.update({ interfaceFont: e.currentTarget.value || null })}
          >
            <option value="">{i18nT('desktop.settingsGeneral.geistDefault')}</option>
            <For each={appearance.fonts().interfaceFonts}>{(font) => <option value={font}>{font}</option>}</For>
          </select>
        </div>

        <div class="setting-row appearance-code-font-row">
          <div class="setting-label">
            <span>{i18nT('desktop.settingsGeneral.codeFont')}</span>
            <code class="code-font-sample">// 0O 1lI =&gt; !==</code>
          </div>
          <select
            class="setting-select"
            aria-label={i18nT('desktop.settingsGeneral.codeFont')}
            value={pref().codeFont ?? ''}
            onChange={(e) => appearance.update({ codeFont: e.currentTarget.value || null })}
          >
            <option value="">{i18nT('desktop.settingsGeneral.systemMonospaceDefault')}</option>
            <For each={appearance.fonts().codeFonts}>{(font) => <option value={font}>{font}</option>}</For>
          </select>
        </div>

        <div class="setting-row">
          <span>{i18nT('desktop.settingsGeneral.chatWidth')}</span>
          <ChoiceGroup
            label={i18nT('desktop.settingsGeneral.chatWidth')}
            items={chatWidthItems()}
            value={pref().chatWidth}
            onChange={(chatWidth) => appearance.update({ chatWidth })}
          />
        </div>

        <div class="setting-row">
          <span>{i18nT('desktop.settingsGeneral.chatStyle')}</span>
          <ChoiceGroup
            label={i18nT('desktop.settingsGeneral.chatStyle')}
            items={chatStyleItems()}
            value={pref().chatStyle}
            onChange={(chatStyle) => appearance.update({ chatStyle })}
          />
        </div>

        <h3>{i18nT('desktop.settingsGeneral.accessibilityWindow')}</h3>

        <div class="setting-row">
          <span>{i18nT('desktop.settingsGeneral.highContrast')}</span>
          <ChoiceGroup
            label={i18nT('desktop.settingsGeneral.highContrast')}
            items={contrastItems()}
            value={pref().contrast}
            onChange={(contrast) => appearance.update({ contrast })}
          />
        </div>

        <div class="setting-row">
          <span>{i18nT('desktop.settingsGeneral.reduceMotion')}</span>
          <ChoiceGroup
            label={i18nT('desktop.settingsGeneral.reduceMotion')}
            items={motionItems()}
            value={pref().motion}
            onChange={(motion) => appearance.update({ motion })}
          />
        </div>

        <Show when={appearance.supportsVibrancy()}>
          <div class="setting-row">
            <span>{i18nT('desktop.settingsGeneral.sidebarTranslucency')}</span>
            <button
              type="button"
              class="switch-control"
              role="switch"
              aria-label={i18nT('desktop.settingsGeneral.sidebarTranslucency')}
              aria-checked={pref().sidebarVibrancy ? 'true' : 'false'}
              onClick={() => appearance.update({ sidebarVibrancy: !pref().sidebarVibrancy })}
            />
          </div>
        </Show>

        <h3>{i18nT('desktop.settingsGeneral.customThemes')}</h3>

        <div class="setting-row appearance-custom-row">
          <span>{i18nT('desktop.settingsGeneral.themeJsonVscodeTheme')}</span>
          <div class="actions">
            <Action icon="upload" disabled={busyImport()} onClick={() => void handleImport()}>
              {i18nT('desktop.settingsGeneral.importJsonVscode')}
            </Action>
            <Action icon="copy" onClick={() => void handleExport()}>
              {i18nT('desktop.settingsGeneral.exportCurrent')}
            </Action>
            <Action icon="folder" onClick={() => void appearance.openThemesDir()}>
              {i18nT('desktop.settingsGeneral.openFolder')}
            </Action>
          </div>
        </div>
      </div>

      {/* Contrast guardrail review modal when imported JSON fails WCAG AA */}
      <Show when={pendingReview()}>
        {(review) => (
          <Modal title={i18nT('desktop.settingsGeneral.contrastCheckNeeded')} onClose={() => setPendingReview(undefined)}>
            <div class="contrast-review-modal">
              <p>
                {i18nT('desktop.settingsGeneral.hasContrastPairsBelowWcag', { name: review().name })}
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
                  {i18nT('desktop.settingsGeneral.protectedStatusTokensIgnored', { join: review().strippedProtectedKeys.join(', ') })}
                </p>
              </Show>
              <footer class="dialog-footer-actions">
                <Action onClick={() => setPendingReview(undefined)}>{t('cancel')}</Action>
                <Action primary disabled={busyImport()} onClick={() => void handleConfirmAutoFix()}>
                  {i18nT('desktop.settingsGeneral.autoAdjustImport')}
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
