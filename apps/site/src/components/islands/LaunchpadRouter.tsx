import { For, Show, createSignal } from 'solid-js';
import { COPY, type Lang } from '../../data/copy';
import { CheckIcon, SparkleIcon } from '../Icons';

interface Props {
  lang: Lang;
}

export default function LaunchpadRouter(props: Props) {
  const c = () => COPY[props.lang].s2;
  const isZh = () => props.lang === 'zh';

  const [selectedId, setSelectedId] = createSignal(c().presets[0].id);
  const [customText, setCustomText] = createSignal('');
  const [created, setCreated] = createSignal(false);
  const [failedOver, setFailedOver] = createSignal(false);

  const activePreset = () => c().presets.find((p) => p.id === selectedId()) ?? c().presets[0];

  function selectPreset(id: string) {
    setSelectedId(id);
    setCustomText('');
    setCreated(false);
  }

  function handleCreate() {
    setCreated(true);
    setTimeout(() => setCreated(false), 3200);
  }

  const providers = () =>
    isZh()
      ? [
          'Codex（内置）',
          'Pi（内置）',
          'ChatGPT 套餐直登',
          'Claude Code',
          'DeepSeek / ACP',
          'GitHub Copilot',
          'OpenRouter',
          'OpenCode 免费层',
          'Ollama / 本地模型',
          'vLLM / llama.cpp',
        ]
      : [
          'Codex (Bundled)',
          'Pi (Bundled)',
          'ChatGPT SIWC',
          'Claude Code',
          'DeepSeek / ACP',
          'GitHub Copilot',
          'OpenRouter',
          'OpenCode Free',
          'Ollama / LM Studio',
          'vLLM / llama.cpp',
        ];

  return (
    <div class="s2-grid">
      {/* Left: 1-Minute Launchpad */}
      <div class="card spotlight-card launchpad-card">
        <div style={{ display: 'flex', 'align-items': 'center', 'justify-content': 'space-between', gap: '8px' }}>
          <span class="tag-pill tag-pill--accent">
            <SparkleIcon size={12} />
            {c().launchpadLabel}
          </span>
          <span style={{ 'font-size': '12px', color: 'var(--muted)' }}>
            {isZh() ? '零特权扁平架构' : 'Zero boss-bot lock-in'}
          </span>
        </div>

        <div class="chip-row">
          <For each={c().presets}>
            {(preset) => (
              <button
                type="button"
                class={`preset-chip ${selectedId() === preset.id ? 'is-active' : ''}`}
                onClick={() => selectPreset(preset.id)}
              >
                {preset.chip}
              </button>
            )}
          </For>
        </div>

        <input
          type="text"
          class="launchpad-input"
          aria-label={c().launchpadLabel}
          placeholder={c().launchpadPlaceholder}
          value={customText() || activePreset().prompt}
          onInput={(e) => {
            setCustomText(e.currentTarget.value);
            setCreated(false);
          }}
        />

        <div class="blueprint-preview">
          <div class="blueprint-preview__top">
            <strong style={{ 'font-size': '15px' }}>{activePreset().name}</strong>
            <span class="tag-pill">{activePreset().kind}</span>
          </div>
          <p style={{ margin: 0, 'font-size': '13px', color: 'var(--text-secondary)' }}>{activePreset().summary}</p>
          <div class="chip-row">
            <span class="tag-pill">{activePreset().schedule}</span>
            <span class="tag-pill tag-pill--success">{activePreset().policy}</span>
            <span class="tag-pill">{activePreset().model}</span>
          </div>
        </div>

        <div style={{ display: 'flex', 'align-items': 'center', 'justify-content': 'space-between', gap: '12px' }}>
          <button type="button" class="btn btn--primary btn--sm" onClick={handleCreate}>
            <Show when={created()} fallback={<span>{c().createBtn}</span>}>
              <CheckIcon size={14} />
              <span>{c().createdBadge}</span>
            </Show>
          </button>
          <span style={{ 'font-size': '12px', color: 'var(--muted)' }}>
            {isZh() ? '默认锁定安全策略 · 可随时编辑' : 'Safe defaults locked · Editable'}
          </span>
        </div>
      </div>

      {/* Right: Multi-Engine & Smart Routing Simulator */}
      <div class="card spotlight-card router-card">
        <div style={{ display: 'flex', 'align-items': 'center', 'justify-content': 'space-between', gap: '10px' }}>
          <strong style={{ 'font-size': '16px' }}>{c().routingTitle}</strong>
          <button
            type="button"
            class={`mini-btn ${failedOver() ? '' : 'mini-btn--primary'}`}
            onClick={() => setFailedOver(!failedOver())}
          >
            {failedOver() ? c().resetRouteBtn : c().simulateBtn}
          </button>
        </div>

        <div class="route-diagram">
          <div class={`route-box ${failedOver() ? 'is-failed' : 'is-active'}`}>
            <div style={{ 'font-weight': 600 }}>Claude Sonnet 4.5</div>
            <div
              style={{ 'font-size': '11.5px', color: failedOver() ? 'var(--status-danger)' : 'var(--status-success)' }}
            >
              {failedOver()
                ? isZh()
                  ? '429 限流 · 自动切换中'
                  : '429 Rate limited'
                : isZh()
                  ? '默认主模型 · 活跃'
                  : 'Primary route · Active'}
            </div>
          </div>

          <div
            style={{
              'font-family': 'var(--font-mono)',
              'font-size': '12px',
              color: 'var(--action)',
              'font-weight': 600,
            }}
          >
            {failedOver() ? '→ 300ms' : '──▶'}
          </div>

          <div class={`route-box ${failedOver() ? 'is-active' : ''}`}>
            <div style={{ 'font-weight': 600 }}>ChatGPT SIWC / Ollama</div>
            <div style={{ 'font-size': '11.5px', color: failedOver() ? 'var(--status-success)' : 'var(--muted)' }}>
              {failedOver()
                ? isZh()
                  ? '已无缝接管 · 上下文保留'
                  : 'Failover active · 0 lost turns'
                : isZh()
                  ? '热备回退链路待命'
                  : 'Warm fallback standby'}
            </div>
          </div>
        </div>

        <div class="provider-strip">
          <For each={providers()}>{(p) => <span class="provider-badge">{p}</span>}</For>
        </div>

        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
          <For each={c().routingPillars}>
            {(item) => (
              <div style={{ 'padding-top': '10px', 'border-top': '1px solid var(--line)' }}>
                <div style={{ 'font-size': '13.5px', 'font-weight': 600 }}>{item.title}</div>
                <div style={{ 'font-size': '12.5px', color: 'var(--text-secondary)' }}>{item.desc}</div>
              </div>
            )}
          </For>
        </div>
      </div>
    </div>
  );
}
