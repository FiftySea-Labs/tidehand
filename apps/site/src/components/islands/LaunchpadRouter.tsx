import { For, Show, createSignal } from 'solid-js';
import { COPY, type Lang } from '../../data/copy';
import { CheckIcon, SparkleIcon } from '../Icons';

interface Props {
  lang: Lang;
}

type RouteSimState = 'primary' | 'reserve' | 'failover';

export default function LaunchpadRouter(props: Props) {
  const c = () => COPY[props.lang].s2;
  const isZh = () => props.lang === 'zh';

  const [selectedId, setSelectedId] = createSignal(c().presets[0].id);
  const [customText, setCustomText] = createSignal('');
  const [created, setCreated] = createSignal(false);
  const [routeState, setRouteState] = createSignal<RouteSimState>('primary');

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
          'DeepSeek 真实余额',
          'GitHub Copilot',
          'OpenRouter',
          'OpenCode 免费层',
          'Ollama / 本地模型',
          'ACP Registry',
        ]
      : [
          'Codex (Bundled)',
          'Pi (Bundled)',
          'ChatGPT SIWC',
          'Claude Code',
          'DeepSeek Balance',
          'GitHub Copilot',
          'OpenRouter',
          'OpenCode Free',
          'Ollama / Local',
          'ACP Registry',
        ];

  return (
    <div class="s2-grid">
      {/* Left: First-Launch Workbench */}
      <div class="card spotlight-card launchpad-card">
        <div style={{ display: 'flex', 'align-items': 'center', 'justify-content': 'space-between', gap: '8px' }}>
          <span class="tag-pill tag-pill--accent">
            <SparkleIcon size={12} />
            {c().launchpadLabel}
          </span>
          <span style={{ 'font-size': '12px', color: 'var(--muted)' }}>
            {isZh() ? '首启支持离线周报示例' : 'Offline first-launch sample included'}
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
            {isZh() ? '先预览确认 · 再授权执行' : 'Review plan first · Consent before send'}
          </span>
        </div>
      </div>

      {/* Right: Multi-Engine, Quota Reserve Floor & Step-Relay Failover Simulator */}
      <div class="card spotlight-card router-card">
        <div
          style={{
            display: 'flex',
            'align-items': 'center',
            'justify-content': 'space-between',
            gap: '8px',
            'flex-wrap': 'wrap',
          }}
        >
          <strong style={{ 'font-size': '15.5px' }}>{c().routingTitle}</strong>
          <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
            <button
              type="button"
              class={`mini-btn ${routeState() === 'reserve' ? 'mini-btn--primary' : ''}`}
              onClick={() => setRouteState(routeState() === 'reserve' ? 'primary' : 'reserve')}
            >
              {routeState() === 'reserve' ? c().resetRouteBtn : c().reserveBtn}
            </button>
            <button
              type="button"
              class={`mini-btn ${routeState() === 'failover' ? 'mini-btn--primary' : ''}`}
              onClick={() => setRouteState(routeState() === 'failover' ? 'primary' : 'failover')}
            >
              {routeState() === 'failover' ? c().resetRouteBtn : c().simulateBtn}
            </button>
          </div>
        </div>

        <div class="route-diagram">
          <div class={`route-box ${routeState() !== 'primary' ? 'is-failed' : 'is-active'}`}>
            <div style={{ 'font-weight': 600 }}>Claude Subscription</div>
            <div
              style={{
                'font-size': '11.5px',
                color:
                  routeState() === 'reserve'
                    ? 'var(--status-warning)'
                    : routeState() === 'failover'
                      ? 'var(--status-danger)'
                      : 'var(--status-success)',
              }}
            >
              {routeState() === 'reserve'
                ? isZh()
                  ? '剩余 10% · 触达保留水位跳过'
                  : '10% left · Reserve floor hit'
                : routeState() === 'failover'
                  ? isZh()
                    ? '503/429 · 步级接力转移中'
                    : '503/429 · Step-relaying'
                  : isZh()
                    ? '主路由活跃 · 保留水位 10%'
                    : 'Primary active · 10% floor'}
            </div>
          </div>

          <div
            style={{
              'font-family': 'var(--font-mono)',
              'font-size': '11.5px',
              color: 'var(--action)',
              'font-weight': 600,
              'text-align': 'center',
            }}
          >
            {routeState() === 'reserve'
              ? isZh()
                ? '跳过 →'
                : 'Skip →'
              : routeState() === 'failover'
                ? 'Relay →'
                : '──▶'}
          </div>

          <div class={`route-box ${routeState() !== 'primary' ? 'is-active' : ''}`}>
            <div style={{ 'font-weight': 600 }}>ChatGPT SIWC / API Key</div>
            <div
              style={{
                'font-size': '11.5px',
                color: routeState() !== 'primary' ? 'var(--status-success)' : 'var(--muted)',
              }}
            >
              {routeState() === 'reserve'
                ? isZh()
                  ? '已切至次选 · 零静默超额扣费'
                  : 'Active · Zero paid overage'
                : routeState() === 'failover'
                  ? isZh()
                    ? '步级接管 · 不重复外部写操作'
                    : 'Relayed · Confirmed ops preserved'
                  : isZh()
                    ? '热备候选链路待命'
                    : 'Warm candidate standby'}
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
