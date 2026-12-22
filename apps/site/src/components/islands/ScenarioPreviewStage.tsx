import { For, Match, Show, Switch, createSignal, onCleanup, onMount } from 'solid-js';
import type { Lang } from '../../data/copy';
import type { ScenarioId, ScenarioPreviewStep, ScenarioTone } from '../../data/scenarios';
import {
  CheckIcon,
  CpuIcon,
  FlowIcon,
  FolderIcon,
  GlobeIcon,
  InboxIcon,
  LockIcon,
  PlayIcon,
  ShieldIcon,
  TerminalIcon,
  UndoIcon,
  UsersIcon,
} from '../Icons';

interface Props {
  lang: Lang;
  scenarioId: ScenarioId;
  chipLabel: string;
  tone: ScenarioTone;
  previewSteps: [ScenarioPreviewStep, ScenarioPreviewStep, ScenarioPreviewStep];
  stageEyebrow: string;
  stageInteractiveHint: string;
  deliverableLabel: string;
  safetyLabel: string;
}

export default function ScenarioPreviewStage(props: Props) {
  const isZh = () => props.lang === 'zh';

  const [stepIdx, setStepIdx] = createSignal(0);
  const [autoPlay, setAutoPlay] = createSignal(true);
  const [scrollTilt, setScrollTilt] = createSignal(3.0);

  // Interactive micro-states inside each scenario theater
  const [browserTakeover, setBrowserTakeover] = createSignal(false);
  const [pushApproved, setPushApproved] = createSignal(false);
  const [activePdfPage, setActivePdfPage] = createSignal<14 | 27>(14);
  const [checkHasDelta, setCheckHasDelta] = createSignal(true);
  const [briefDelivered, setBriefDelivered] = createSignal(false);
  const [aclView, setAclView] = createSignal<'owner' | 'family'>('family');
  const [diffAccepted, setDiffAccepted] = createSignal(false);
  const [ttsPlaying, setTtsPlaying] = createSignal(true);
  const [meshRotating, setMeshRotating] = createSignal(true);

  let shellRef: HTMLDivElement | undefined;
  let cycleTimer: ReturnType<typeof setInterval> | undefined;

  const currentStep = () => props.previewSteps[stepIdx()];

  function selectStep(idx: number) {
    setStepIdx(idx);
    setAutoPlay(false);
  }

  onMount(() => {
    const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReduced) {
      setAutoPlay(false);
      setScrollTilt(0);
    }

    const onScroll = () => {
      if (!shellRef || prefersReduced) return;
      const rect = shellRef.getBoundingClientRect();
      const progress = Math.min(1, Math.max(0, (window.innerHeight * 0.78 - rect.top) / (window.innerHeight * 0.52)));
      setScrollTilt(Number(((1 - progress) * 3.0).toFixed(2)));
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });

    cycleTimer = setInterval(() => {
      if (autoPlay() && !document.hidden) {
        setStepIdx((prev) => (prev + 1) % 3);
      }
    }, 6800);

    onCleanup(() => {
      window.removeEventListener('scroll', onScroll);
      if (cycleTimer) clearInterval(cycleTimer);
    });
  });

  return (
    <div class="sc-stage-wrap">
      {/* Top Interactive Step Toolbar */}
      <div class="sc-stage-toolbar">
        <div class="seg-control sc-stage-seg" role="tablist" aria-label={props.stageEyebrow}>
          <For each={props.previewSteps}>
            {(step, idx) => (
              <button
                type="button"
                role="tab"
                aria-selected={stepIdx() === idx()}
                class={`seg-btn ${stepIdx() === idx() ? 'is-active' : ''}`}
                onClick={() => selectStep(idx())}
              >
                <span>{step.tabLabel}</span>
              </button>
            )}
          </For>
        </div>

        <div class="sc-stage-controls">
          <button
            type="button"
            class={`mini-btn ${autoPlay() ? 'mini-btn--primary' : ''}`}
            onClick={() => setAutoPlay(!autoPlay())}
          >
            <PlayIcon size={10} />
            <span>
              {autoPlay() ? (isZh() ? '自动轮播中' : 'Auto-tour on') : isZh() ? '继续自动演示' : 'Resume tour'}
            </span>
          </button>
          <span class="hero-stage-hint">{props.stageInteractiveHint}</span>
        </div>
      </div>

      {/* Studio Window Shell with Scroll-Linked 3D Tilt */}
      <div
        ref={shellRef}
        class={`hero-stage-shell sc-stage-shell sc-stage-shell--${props.tone}`}
        style={{
          transform: `rotateX(${scrollTilt()}deg) scale(${1 - scrollTilt() * 0.005})`,
        }}
      >
        {/* Top Window Chrome */}
        <div class="sc-chrome-bar">
          <div class="sc-chrome-bar__left">
            <div class="mac-dots">
              <span />
              <span />
              <span />
            </div>
            <img src="/brand/mark-light.svg" alt="" class="brand-mark brand-mark--light" width="16" height="16" />
            <img src="/brand/mark-dark.svg" alt="" class="brand-mark brand-mark--dark" width="16" height="16" />
            <span class="sc-chrome-bar__title">{props.chipLabel}</span>
          </div>

          <div class="sc-chrome-bar__status">
            <span class="conn-dot conn-dot--lan" />
            <span>{currentStep().statusTag}</span>
          </div>
        </div>

        {/* Animated Step Progress Strip */}
        <div class="sc-progress-track" aria-hidden="true">
          <div
            class={`sc-progress-track__fill ${autoPlay() ? 'is-running' : ''}`}
            style={{ width: `${((stepIdx() + 1) / 3) * 100}%` }}
          />
        </div>

        {/* Two-Column Micro-Theater Body */}
        <div class="sc-theater-grid">
          {/* Left: Scenario-Specific Live Interactive Canvas */}
          <div class="sc-canvas" data-step={stepIdx()}>
            <Switch>
              {/* 1. SOFTWARE ENGINEERING */}
              <Match when={props.scenarioId === 'software-engineering'}>
                <Show when={stepIdx() === 0}>
                  <div class="sc-scene sc-fade-in">
                    <div class="sc-scene-head">
                      <span class="tag-pill tag-pill--accent">
                        <TerminalIcon size={12} />
                        {isZh() ? '并行只读子代理 · 1.9s' : 'Parallel Read-Only Subagents · 1.9s'}
                      </span>
                      <span class="tag-pill tag-pill--success">
                        <LockIcon size={11} />
                        {isZh() ? '零文件写入' : '0 files mutated'}
                      </span>
                    </div>

                    <div class="sc-subagent-list">
                      <div class="sc-subagent-card">
                        <div class="sc-subagent-card__top">
                          <strong>security-auditor</strong>
                          <span class="sc-badge-ok">{isZh() ? '已完成 · 0.9s' : 'Done · 0.9s'}</span>
                        </div>
                        <div class="sc-bar">
                          <span class="sc-bar__fill sc-bar__fill--full" />
                        </div>
                        <div class="sc-code-line">
                          <code>src/main/auth/session.ts:142</code> —{' '}
                          {isZh() ? '检测到未校验过期签名的边缘分支' : 'Missing expired-token guard on refresh path'}
                        </div>
                      </div>

                      <div class="sc-subagent-card">
                        <div class="sc-subagent-card__top">
                          <strong>test-hunter</strong>
                          <span class="sc-badge-ok">{isZh() ? '已完成 · 1.1s' : 'Done · 1.1s'}</span>
                        </div>
                        <div class="sc-bar">
                          <span class="sc-bar__fill sc-bar__fill--full" />
                        </div>
                        <div class="sc-code-line">
                          <code>tests/auth-refresh.test.ts</code> —{' '}
                          {isZh()
                            ? '建议补充 2 条并发刷新与撤销单测'
                            : 'Drafted 2 regression specs for concurrent revoke'}
                        </div>
                      </div>
                    </div>

                    <div class="sc-quota-bar">
                      <span>
                        {isZh()
                          ? '智能路由：Claude Sonnet → Codex 备选'
                          : 'Smart Route: Claude Sonnet → Codex fallback'}
                      </span>
                      <span class="tag-pill">{isZh() ? '10% 配额保留水位已启用' : '10% Quota Floor Active'}</span>
                    </div>
                  </div>
                </Show>

                <Show when={stepIdx() === 1}>
                  <div class="sc-scene sc-fade-in">
                    <div class="sc-scene-head">
                      <span class="tag-pill">
                        <GlobeIcon size={12} />
                        http://localhost:4321
                      </span>
                      <button
                        type="button"
                        class={`mini-btn ${browserTakeover() ? 'mini-btn--primary' : ''}`}
                        onClick={() => setBrowserTakeover(!browserTakeover())}
                      >
                        {browserTakeover()
                          ? isZh()
                            ? '人工接管中 · 点击交还 AI'
                            : 'Human Takeover · Hand Back'
                          : isZh()
                            ? '模拟一键人工接管'
                            : 'Try Human Takeover'}
                      </button>
                    </div>

                    <div class="sc-split-dock">
                      <div class="sc-pty-pane">
                        <div class="sc-pane-label">PTY Terminal (⌘`)</div>
                        <pre class="sc-terminal-pre">
                          {`$ pnpm vitest run src/main/auth\n ✓ session-refresh.test.ts (18)\n ✓ acl-boundary.test.ts (24)\n Test Files  2 passed (2)\n Duration    1.42s · sandbox: offline`}
                        </pre>
                      </div>
                      <div class={`sc-browser-pane ${browserTakeover() ? 'is-human' : ''}`}>
                        <div class="sc-pane-label">
                          {browserTakeover()
                            ? isZh()
                              ? '分屏浏览器 · 人工操控模式'
                              : 'Split Browser · Human Control'
                            : isZh()
                              ? '分屏浏览器 · AI 验收中'
                              : 'Split Browser · AI Verifying'}
                        </div>
                        <div class="sc-mock-page">
                          <div class="sc-mock-nav" />
                          <div class="sc-mock-hero" />
                          <div class="sc-mock-row">
                            <span />
                            <span />
                          </div>
                        </div>
                        <div class="sc-browser-foot">
                          {browserTakeover()
                            ? isZh()
                              ? 'CDP 会话保持在线，手动登录完毕可直接交还'
                              : 'CDP stays live — finish 2FA & hand control back'
                            : isZh()
                              ? '已核验 1280px & 375px 顶栏对齐 · Git Savepoint 就绪'
                              : 'Verified 1280px & 375px header · Git Savepoint ready'}
                        </div>
                      </div>
                    </div>
                  </div>
                </Show>

                <Show when={stepIdx() === 2}>
                  <div class="sc-scene sc-fade-in">
                    <div class="sc-scene-head">
                      <span class="tag-pill tag-pill--warning">
                        <InboxIcon size={12} />
                        {isZh() ? '统一收件箱 · 高危逐条单审' : 'Unified Inbox · Single-Review Gate'}
                      </span>
                      <span class="tag-pill">{isZh() ? '手机 E2EE 可同步确认' : 'Mobile E2EE Synced'}</span>
                    </div>

                    <div class={`sc-approval-card ${pushApproved() ? 'is-approved' : ''}`}>
                      <div class="sc-approval-card__rule" />
                      <div class="sc-approval-card__body">
                        <div class="sc-approval-card__title">
                          {isZh() ? 'git push origin release/v0.2.4' : 'git push origin release/v0.2.4'}
                        </div>
                        <p>
                          {isZh()
                            ? '42 项单测通过 · 改动 3 个文件 · 已生成 Git Savepoint 回滚点。系统钥匙串与 OAuth 令牌保持零底线隔离。'
                            : '42 specs green · 3 files changed · Git Savepoint captured. Keychain & OAuth tokens remain zero-floor protected.'}
                        </p>
                        <div class="sc-approval-card__actions">
                          <Show
                            when={!pushApproved()}
                            fallback={
                              <button type="button" class="mini-btn" onClick={() => setPushApproved(false)}>
                                <UndoIcon size={12} />
                                <span>{isZh() ? '已放行 · 重置演示' : 'Approved · Reset demo'}</span>
                              </button>
                            }
                          >
                            <button
                              type="button"
                              class="mini-btn mini-btn--primary"
                              onClick={() => setPushApproved(true)}
                            >
                              <CheckIcon size={12} />
                              <span>{isZh() ? '批准推送（单审确认）' : 'Approve Push'}</span>
                            </button>
                          </Show>
                          <span class="sc-muted-inline">
                            {isZh()
                              ? 'Outbound MCP 已就绪 · 供 Cursor / Claude Code 查记忆'
                              : 'Outbound MCP ready for Cursor / Claude Code'}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                </Show>
              </Match>

              {/* 2. RESEARCH & INVESTING */}
              <Match when={props.scenarioId === 'research-investing'}>
                <Show when={stepIdx() === 0}>
                  <div class="sc-scene sc-fade-in">
                    <div class="sc-scene-head">
                      <span class="tag-pill">
                        <FolderIcon size={12} />
                        ~/Research/Q4-Portfolio
                      </span>
                      <span class="tag-pill tag-pill--warning">
                        <LockIcon size={11} />
                        immutableDirs
                      </span>
                    </div>
                    <div class="sc-tree">
                      <div class="sc-tree-row">
                        <span>.tidehand/project.json</span>
                        <span class="tag-pill tag-pill--success">{isZh() ? '零侵入清单' : 'Lightweight manifest'}</span>
                      </div>
                      <div class="sc-tree-row is-locked">
                        <span>04-Research/q4-10k.pdf</span>
                        <span class="tag-pill tag-pill--warning">
                          <LockIcon size={10} />
                          {isZh() ? '原件硬锁只读' : 'Hard-locked read-only'}
                        </span>
                      </div>
                      <div class="sc-tree-row is-active">
                        <span>04-Research/q4-10k.notes.md</span>
                        <span class="tag-pill tag-pill--accent">{isZh() ? 'AI 自动伴读' : 'AI companion notes'}</span>
                      </div>
                      <div class="sc-tree-row">
                        <span>holdings.csv</span>
                        <span class="tag-pill">{isZh() ? 'SHA-256 冲突锁' : 'SHA-256 lock'}</span>
                      </div>
                    </div>
                  </div>
                </Show>

                <Show when={stepIdx() === 1}>
                  <div class="sc-scene sc-fade-in">
                    <div class="sc-scene-head">
                      <span class="tag-pill tag-pill--accent">
                        {isZh() ? '点击 [p.N] 体验双向跳页' : 'Click [p.N] to jump PDF page'}
                      </span>
                      <div style={{ display: 'inline-flex', gap: '6px' }}>
                        <button
                          type="button"
                          class={`mini-btn ${activePdfPage() === 14 ? 'mini-btn--primary' : ''}`}
                          onClick={() => setActivePdfPage(14)}
                        >
                          [p.14]
                        </button>
                        <button
                          type="button"
                          class={`mini-btn ${activePdfPage() === 27 ? 'mini-btn--primary' : ''}`}
                          onClick={() => setActivePdfPage(27)}
                        >
                          [p.27]
                        </button>
                      </div>
                    </div>

                    <div class="sc-pdf-split">
                      <div class="sc-pdf-page">
                        <div class="sc-pane-label">q4-10k.pdf · Page {activePdfPage()}</div>
                        <div class="sc-pdf-table">
                          <div class={`sc-pdf-row ${activePdfPage() === 14 ? 'is-lit' : ''}`}>
                            <span>{isZh() ? '云基础设施营收' : 'Cloud Infra Rev'}</span>
                            <span class="sc-num">$4.82B (+31%)</span>
                          </div>
                          <div class={`sc-pdf-row ${activePdfPage() === 14 ? 'is-lit' : ''}`}>
                            <span>{isZh() ? '经营利润率' : 'Operating Margin'}</span>
                            <span class="sc-num">34.6% (+210 bps)</span>
                          </div>
                          <div class={`sc-pdf-row ${activePdfPage() === 27 ? 'is-lit' : ''}`}>
                            <span>{isZh() ? '资本开支指引' : 'CapEx Guidance'}</span>
                            <span class="sc-num">$1.95B – $2.10B</span>
                          </div>
                        </div>
                      </div>
                      <div class="sc-notes-pane">
                        <div class="sc-pane-label">q4-10k.notes.md</div>
                        <p>
                          {activePdfPage() === 14
                            ? isZh()
                              ? '• 云基础设施增速超预期至 +31%，经营利润率同比扩张 210 bps [p.14]（Vision OCR 已提取为 CSV）。'
                              : '• Cloud Infra accelerated to +31% YoY with +210 bps margin expansion [p.14] (extracted via Vision OCR).'
                            : isZh()
                              ? '• 管理层上调全年 CapEx 指引至 $1.95B–$2.10B，用于自建算力集群 [p.27]。'
                              : '• Management raised FY CapEx guidance to $1.95B–$2.10B for cluster build-out [p.27].'}
                        </p>
                      </div>
                    </div>
                  </div>
                </Show>

                <Show when={stepIdx() === 2}>
                  <div class="sc-scene sc-fade-in">
                    <div class="sc-scene-head">
                      <span class="tag-pill tag-pill--success">
                        <span class="conn-dot conn-dot--relay" />
                        {isZh() ? 'iPad 双栏 E2EE 已连接' : 'iPad Split-View E2EE Connected'}
                      </span>
                      <span class="tag-pill">{isZh() ? '定时简报已 SHA-256 审批' : 'Schedule SHA-256 Approved'}</span>
                    </div>
                    <div class="sc-ipad-frame">
                      <div class="sc-ipad-col">
                        <div class="sc-pane-label">{isZh() ? '项目文件（轻编辑）' : 'Project Files'}</div>
                        <div class="sc-ipad-item is-active">thesis-2026.md</div>
                        <div class="sc-ipad-item">q4-10k.notes.md</div>
                        <div class="sc-ipad-item">holdings.csv</div>
                      </div>
                      <div class="sc-ipad-col sc-ipad-col--main">
                        <div class="sc-pane-label">
                          {isZh() ? '盘前观察清单简报 · 08:00' : 'Pre-Market Watchlist · 08:00'}
                        </div>
                        <p>
                          {isZh()
                            ? '昨晚新落盘 1 份 PDF 研报，已自动生成伴读笔记并同步至项目共享记忆。点击即可在 iPad 上原地修订 thesis-2026.md。'
                            : '1 new research PDF digested overnight into companion notes & Project Shared Memory. Tap to light-edit thesis-2026.md safely.'}
                        </p>
                      </div>
                    </div>
                  </div>
                </Show>
              </Match>

              {/* 3. AUTOMATED BRIEFINGS */}
              <Match when={props.scenarioId === 'automation-briefings'}>
                <Show when={stepIdx() !== 2}>
                  <div class="sc-scene sc-fade-in">
                    <div class="sc-scene-head">
                      <span class="tag-pill tag-pill--accent">
                        <FlowIcon size={12} />
                        {isZh() ? '晨间情报简报 · 5 节点 DAG' : 'Morning Digest · 5-Step DAG'}
                      </span>
                      <button
                        type="button"
                        class={`mini-btn ${checkHasDelta() ? 'mini-btn--primary' : ''}`}
                        onClick={() => setCheckHasDelta(!checkHasDelta())}
                      >
                        {checkHasDelta()
                          ? isZh()
                            ? '预检：有更新（运行中）· 点击切换空转'
                            : 'Guard: Updates Found · Toggle Empty'
                          : isZh()
                            ? '预检：无更新（0 Token 跳过）· 点击恢复'
                            : 'Guard: No Delta (0 Tokens) · Toggle Run'}
                      </button>
                    </div>

                    <svg class="sc-dag-svg" viewBox="0 0 560 175" aria-label="Flow DAG">
                      <path d="M 122 86 L 178 86" class={`flow-edge ${checkHasDelta() ? 'is-lit' : ''}`} />
                      <path d="M 308 86 L 362 86" class={`flow-edge ${checkHasDelta() ? 'is-lit' : ''}`} />
                      <path
                        d="M 456 86 C 476 86, 476 48, 492 48"
                        class={`flow-edge ${checkHasDelta() ? 'is-lit' : ''}`}
                      />
                      <path d="M 456 86 C 476 86, 476 126, 492 126" class="flow-edge flow-edge--no" />

                      <Show when={checkHasDelta()}>
                        <circle r="4.5" class="flow-pulse">
                          <animateMotion
                            dur="2.2s"
                            repeatCount="indefinite"
                            path="M 60 86 L 240 86 L 410 86 C 476 86, 476 48, 520 48"
                          />
                        </circle>
                      </Show>

                      <g transform="translate(12, 54)">
                        <rect
                          width="110"
                          height="64"
                          rx="11"
                          fill="var(--surface)"
                          stroke={checkHasDelta() ? 'var(--status-success)' : 'var(--action)'}
                          stroke-width="1.6"
                        />
                        <text x="10" y="25" fill="var(--text)" font-size="11" font-weight="600">
                          checkScript
                        </text>
                        <text x="10" y="45" fill="var(--muted)" font-size="9.5">
                          {checkHasDelta()
                            ? isZh()
                              ? '命中 3 条增量'
                              : '3 new items'
                            : isZh()
                              ? '0 Token 跳过'
                              : '0 tok skipped'}
                        </text>
                      </g>

                      <g transform="translate(178, 54)" opacity={checkHasDelta() ? 1 : 0.42}>
                        <rect
                          width="130"
                          height="64"
                          rx="11"
                          fill="var(--surface)"
                          stroke={checkHasDelta() ? 'var(--action)' : 'var(--line-strong)'}
                          stroke-width="1.6"
                        />
                        <text x="10" y="25" fill="var(--text)" font-size="11" font-weight="600">
                          {isZh() ? '并行抓取与提炼' : 'Gather & Brief'}
                        </text>
                        <text x="10" y="45" fill="var(--muted)" font-size="9.5">
                          {isZh() ? '步骤断点 2/5' : 'Checkpoint 2/5'}
                        </text>
                      </g>

                      <g transform="translate(362, 54)" opacity={checkHasDelta() ? 1 : 0.42}>
                        <rect
                          width="94"
                          height="64"
                          rx="11"
                          fill="var(--surface)"
                          stroke="var(--line-strong)"
                          stroke-width="1.4"
                        />
                        <text x="10" y="25" fill="var(--text)" font-size="11" font-weight="600">
                          {isZh() ? '质量门禁' : 'Gate >= 85'}
                        </text>
                        <text x="10" y="45" fill="var(--muted)" font-size="9.5">
                          conditionExpr
                        </text>
                      </g>

                      <g transform="translate(492, 22)" opacity={checkHasDelta() ? 1 : 0.42}>
                        <rect
                          width="58"
                          height="52"
                          rx="10"
                          fill="var(--surface)"
                          stroke="var(--status-success)"
                          stroke-width="1.4"
                        />
                        <text x="9" y="24" fill="var(--text)" font-size="10" font-weight="600">
                          {isZh() ? '审批' : 'Gate'}
                        </text>
                        <text x="9" y="40" fill="var(--muted)" font-size="9">
                          IM+Lib
                        </text>
                      </g>

                      <g transform="translate(492, 100)" opacity="0.55">
                        <rect
                          width="58"
                          height="52"
                          rx="10"
                          fill="var(--surface)"
                          stroke="var(--line-strong)"
                          stroke-width="1.2"
                        />
                        <text x="9" y="24" fill="var(--text)" font-size="10" font-weight="600">
                          {isZh() ? '补采' : 'Retry'}
                        </text>
                        <text x="9" y="40" fill="var(--muted)" font-size="9">
                          Loop
                        </text>
                      </g>
                    </svg>

                    <div class="sc-island-preview">
                      <span
                        class="tidekin tidekin--violet"
                        style={{ width: '20px', height: '20px', 'font-size': '10px' }}
                      >
                        F
                      </span>
                      <span>
                        {checkHasDelta()
                          ? isZh()
                            ? '暖玻璃状态岛 & 灵动岛 · 核验来源 2/5 · 0:24'
                            : 'Status Island & Dynamic Island · Verifying sources 2/5 · 0:24'
                          : isZh()
                            ? '本次定时触发无增量 · 已 0 Token 静默跳过'
                            : 'No upstream changes · Skipped silently at 0 tokens'}
                      </span>
                    </div>
                  </div>
                </Show>

                <Show when={stepIdx() === 2}>
                  <div class="sc-scene sc-fade-in">
                    <div class="sc-scene-head">
                      <span class="tag-pill tag-pill--success">
                        {isZh() ? 'iOS 灵动岛 · 脱敏实时进展' : 'iOS Dynamic Island · Sanitized'}
                      </span>
                      <button
                        type="button"
                        class={`mini-btn ${briefDelivered() ? '' : 'mini-btn--primary'}`}
                        onClick={() => setBriefDelivered(!briefDelivered())}
                      >
                        {briefDelivered()
                          ? isZh()
                            ? '已归档并推送飞书 · 重置'
                            : 'Archived & Sent · Reset'
                          : isZh()
                            ? '一键审批并外发'
                            : 'Approve & Deliver'}
                      </button>
                    </div>
                    <div class="sc-dynamic-island">
                      <div class="sc-dynamic-island__left">
                        <span
                          class="tidekin tidekin--violet"
                          style={{ width: '26px', height: '26px', 'font-size': '11px' }}
                        >
                          F
                        </span>
                        <div>
                          <div class="sc-di-title">{isZh() ? '晨间情报简报' : 'Morning Market Digest'}</div>
                          <div class="sc-di-sub">
                            {briefDelivered()
                              ? isZh()
                                ? '已归档资料库并送达飞书 · 5/5'
                                : 'Saved to Library & delivered to Feishu · 5/5'
                              : isZh()
                                ? '等待你确认终稿后外发 · 4/5'
                                : 'Waiting for your approval to publish · 4/5'}
                          </div>
                        </div>
                      </div>
                      <div class="sc-di-wave" aria-hidden="true">
                        <span />
                        <span />
                        <span />
                      </div>
                    </div>
                  </div>
                </Show>
              </Match>

              {/* 4. FAMILY & WECHAT */}
              <Match when={props.scenarioId === 'family-wechat'}>
                <Show when={stepIdx() === 0}>
                  <div class="sc-scene sc-fade-in">
                    <div class="sc-scene-head">
                      <span class="tag-pill">
                        <ShieldIcon size={12} />
                        {isZh() ? '切换视角体验 4 层宿主 ACL' : 'Switch view to test 4-Layer ACL'}
                      </span>
                      <div style={{ display: 'inline-flex', gap: '6px' }}>
                        <button
                          type="button"
                          class={`mini-btn ${aclView() === 'owner' ? 'mini-btn--primary' : ''}`}
                          onClick={() => setAclView('owner')}
                        >
                          {isZh() ? '管理员电脑视角' : 'Owner Desktop'}
                        </button>
                        <button
                          type="button"
                          class={`mini-btn ${aclView() === 'family' ? 'mini-btn--primary' : ''}`}
                          onClick={() => setAclView('family')}
                        >
                          {isZh() ? '家人手机视角' : 'Family Phone'}
                        </button>
                      </div>
                    </div>

                    <div class="sc-acl-grid">
                      <div class="sc-acl-item is-visible">
                        <span class="tidekin tidekin--sage">H</span>
                        <div>
                          <strong>{isZh() ? '家庭生活管家' : 'Home Concierge'}</strong>
                          <span>{isZh() ? '已授权 · 成员独立私有会话' : 'Granted · Isolated member chats'}</span>
                        </div>
                        <span class="tag-pill tag-pill--success">{isZh() ? '可用' : 'Visible'}</span>
                      </div>

                      <div class={`sc-acl-item ${aclView() === 'family' ? 'is-masked' : 'is-visible'}`}>
                        <span class="tidekin tidekin--cobalt">W</span>
                        <div>
                          <strong>{isZh() ? '研发与财务私密助手' : 'Private Work & Finance BOT'}</strong>
                          <span>
                            {aclView() === 'family'
                              ? isZh()
                                ? '宿主 4 层 ACL 彻底隐藏 · 对访客不存在'
                                : 'Hidden by 4-layer Host ACL · Does not exist for guests'
                              : isZh()
                                ? '仅管理员可见 · 访问本机代码与 Vault'
                                : 'Owner-only · Accesses local repos & Vault'}
                          </span>
                        </div>
                        <span class={`tag-pill ${aclView() === 'family' ? 'tag-pill--warning' : ''}`}>
                          {aclView() === 'family' ? (isZh() ? '已隔离' : 'Blocked') : isZh() ? '管理员' : 'Owner'}
                        </span>
                      </div>
                    </div>
                  </div>
                </Show>

                <Show when={stepIdx() !== 0}>
                  <div class="sc-scene sc-fade-in">
                    <div class="sc-scene-head">
                      <span class="tag-pill tag-pill--success">
                        <span class="conn-dot conn-dot--lan" />
                        {isZh() ? 'mDNS 局域网 4ms 直连' : 'mDNS LAN 4ms Direct'}
                      </span>
                      <span class="tag-pill tag-pill--accent">
                        <UsersIcon size={12} />
                        {isZh() ? '个人微信双向图文已连' : 'WeChat Full-Duplex Active'}
                      </span>
                    </div>

                    <div class="sc-wechat-flow">
                      <div class="sc-wechat-bubble sc-wechat-bubble--user">
                        {isZh()
                          ? '【父母在微信发来食材照片】冰箱剩番茄、鸡蛋、豆腐，晚饭怎么做清淡点？'
                          : '[Photo sent in WeChat] Leftover tomatoes, eggs & tofu — light dinner ideas?'}
                      </div>
                      <div class="sc-wechat-bubble sc-wechat-bubble--bot">
                        {isZh()
                          ? '推荐「番茄炖嫩豆腐 + 葱花滑蛋」，少油少盐，20 分钟搞定。需要我把详细步骤发出来吗？'
                          : 'Try braised tomato tofu + soft scrambled eggs — low oil, 20 mins. Want the step-by-step recipe?'}
                      </div>
                      <div class="sc-quota-bar">
                        <span>
                          {isZh() ? '高危动作自动回流管理员手机确认' : 'Risky tools delegate back to Owner phone'}
                        </span>
                        <span class="tag-pill">{isZh() ? '零云端账号 · 独立月预算' : 'Zero cloud accounts'}</span>
                      </div>
                    </div>
                  </div>
                </Show>
              </Match>

              {/* 5. CONTENT & KNOWLEDGE */}
              <Match when={props.scenarioId === 'content-knowledge'}>
                <Show when={stepIdx() === 0}>
                  <div class="sc-scene sc-fade-in">
                    <div class="sc-scene-head">
                      <span class="tag-pill">ep42-interview.notes.md</span>
                      <span class="tag-pill tag-pill--accent">
                        [04:18] {isZh() ? '双轨音频已定位' : 'Audio Jump Ready'}
                      </span>
                    </div>
                    <div class="sc-audio-bar">
                      <span class="sc-audio-play">▶</span>
                      <div class="sc-audio-wave" aria-hidden="true">
                        <For each={[14, 24, 18, 30, 22, 12, 28, 26, 16, 29, 20, 14, 24, 18, 22, 16]}>
                          {(h, idx) => <span class={idx() < 7 ? 'is-played' : ''} style={{ height: `${h}px` }} />}
                        </For>
                      </div>
                      <span class="sc-num">04:18 / 48:12</span>
                    </div>
                    <div class="sc-md-preview">
                      <p>
                        {isZh() ? (
                          <>
                            「真正的工具不应该绑架你的文件格式」— 与既有笔记{' '}
                            <span class="sc-wikilink">[[本地优先思考#核心原则]]</span> 形成强呼应。
                          </>
                        ) : (
                          <>
                            “Tools should never hold your plain files hostage” — links directly to{' '}
                            <span class="sc-wikilink">[[local-first-notes#principles]]</span>.
                          </>
                        )}
                      </p>
                    </div>
                  </div>
                </Show>

                <Show when={stepIdx() === 1}>
                  <div class="sc-scene sc-fade-in">
                    <div class="sc-scene-head">
                      <span class="tag-pill tag-pill--accent">
                        {isZh() ? '内联 AI Diff 改写 · 逐块确认' : 'Inline AI Diff · Per-Hunk'}
                      </span>
                      <div style={{ display: 'inline-flex', gap: '6px' }}>
                        <button
                          type="button"
                          class={`mini-btn ${diffAccepted() ? '' : 'mini-btn--primary'}`}
                          onClick={() => setDiffAccepted(!diffAccepted())}
                        >
                          {diffAccepted()
                            ? isZh()
                              ? '已采纳 · 点此撤销'
                              : 'Accepted · Undo'
                            : isZh()
                              ? '采纳本段 Diff'
                              : 'Accept Hunk'}
                        </button>
                        <button type="button" class="mini-btn" onClick={() => setTtsPlaying(!ttsPlaying())}>
                          {ttsPlaying()
                            ? isZh()
                              ? '朗读 1.25× ⏸'
                              : 'TTS 1.25× ⏸'
                            : isZh()
                              ? '试听朗读 ▶'
                              : 'Read Aloud ▶'}
                        </button>
                      </div>
                    </div>

                    <div class="sc-diff-box">
                      <Show
                        when={!diffAccepted()}
                        fallback={
                          <div class="sc-diff-line sc-diff-line--clean">
                            {isZh()
                              ? '所有草稿与录音都留在你自己的文件夹里，AI 只在你需要时悄然出手。'
                              : 'Every draft and recording stays in your own folder — AI steps in only when invited.'}
                          </div>
                        }
                      >
                        <div class="sc-diff-line sc-diff-line--del">
                          -{' '}
                          {isZh()
                            ? '这是一个非常强大且革命性的 AI 写作系统，它可以帮你把所有东西都自动整理好。'
                            : 'This is a super powerful revolutionary AI writing platform that automatically handles everything.'}
                        </div>
                        <div class="sc-diff-line sc-diff-line--add">
                          +{' '}
                          {isZh()
                            ? '所有草稿与录音都留在你自己的文件夹里，AI 只在你需要时悄然出手。'
                            : 'Every draft and recording stays in your own folder — AI steps in only when invited.'}
                        </div>
                      </Show>
                    </div>
                  </div>
                </Show>

                <Show when={stepIdx() === 2}>
                  <div class="sc-scene sc-fade-in">
                    <div class="sc-scene-head">
                      <span class="tag-pill tag-pill--success">
                        {isZh() ? '2× 视网膜主题长图已就绪' : '2× Editorial Long-Image Ready'}
                      </span>
                      <span class="tag-pill">HTML / PDF / PNG</span>
                    </div>
                    <div class="sc-share-card">
                      <div class="sc-share-card__eyebrow">
                        {isZh() ? '精选对话长图预览' : 'Selected Transcript Export'}
                      </div>
                      <p>
                        {isZh()
                          ? '在纯本地 Markdown 中完成结构、引文与校稿；需要分享时，两步导出统一暖石排版的 2× 高清长图，自动附双潮搭手落款。'
                          : 'Draft, cite, and proofread in plain local Markdown — then export a unified Stone-themed 2× PNG with the Clasp Tide footer in two clicks.'}
                      </p>
                      <div class="sc-share-card__foot">
                        <span>TideHand · Stone Editorial</span>
                        <span>2× Retina PNG</span>
                      </div>
                    </div>
                  </div>
                </Show>
              </Match>

              {/* 6. HARDWARE & 3D LAB */}
              <Match when={props.scenarioId === 'hardware-lab'}>
                <Show when={stepIdx() === 0}>
                  <div class="sc-scene sc-fade-in">
                    <div class="sc-scene-head">
                      <span class="tag-pill tag-pill--accent">
                        <CpuIcon size={12} />
                        enclosure-v4.stl · 118×74×32 mm
                      </span>
                      <button type="button" class="mini-btn" onClick={() => setMeshRotating(!meshRotating())}>
                        {meshRotating()
                          ? isZh()
                            ? '暂停旋转'
                            : 'Pause Orbit'
                          : isZh()
                            ? '旋转 3D 线框'
                            : 'Orbit 3D Mesh'}
                      </button>
                    </div>

                    <div class="sc-hw-grid">
                      <div class="sc-stl-viewport">
                        <svg
                          class={`sc-stl-svg ${meshRotating() ? 'is-orbiting' : ''}`}
                          viewBox="0 0 180 140"
                          aria-label="Offline 3D STL wireframe preview"
                        >
                          <polygon
                            points="90,16 150,46 90,76 30,46"
                            fill="var(--accent-wash)"
                            stroke="var(--action)"
                            stroke-width="1.4"
                          />
                          <polygon
                            points="30,46 90,76 90,122 30,92"
                            fill="none"
                            stroke="var(--line-strong)"
                            stroke-width="1.3"
                          />
                          <polygon
                            points="150,46 90,76 90,122 150,92"
                            fill="none"
                            stroke="var(--action)"
                            stroke-width="1.4"
                          />
                          <line x1="90" y1="16" x2="90" y2="122" stroke="var(--line-strong)" stroke-dasharray="3 3" />
                          <line x1="30" y1="46" x2="150" y2="92" stroke="var(--tide-stroke)" stroke-width="1" />
                        </svg>
                        <span class="sc-stl-meta">tidehand-viewer:// · 14.2k tris · Offline</span>
                      </div>

                      <div class="sc-pcb-viewport">
                        <div class="sc-pane-label">revB.kicad_pcb · 4-Layer</div>
                        <svg viewBox="0 0 180 96" class="sc-pcb-svg" aria-label="KiCad board traces">
                          <rect
                            x="10"
                            y="10"
                            width="160"
                            height="76"
                            rx="8"
                            fill="none"
                            stroke="var(--status-success)"
                            stroke-width="1.3"
                          />
                          <path d="M 28 30 H 72 L 88 46 H 146" fill="none" stroke="var(--action)" stroke-width="1.6" />
                          <path
                            d="M 28 58 H 64 L 80 70 H 138"
                            fill="none"
                            stroke="var(--status-info)"
                            stroke-width="1.5"
                          />
                          <circle cx="28" cy="30" r="3.5" fill="var(--action)" />
                          <circle cx="146" cy="46" r="3.5" fill="var(--action)" />
                          <circle cx="28" cy="58" r="3.5" fill="var(--status-info)" />
                          <circle cx="138" cy="70" r="3.5" fill="var(--status-info)" />
                          <rect
                            x="78"
                            y="34"
                            width="24"
                            height="24"
                            rx="3"
                            fill="var(--surface)"
                            stroke="var(--line-strong)"
                            stroke-width="1.4"
                          />
                        </svg>
                        <span class="sc-stl-meta">
                          {isZh() ? 'FTS5 已索引板层与封装' : 'Layers & nets indexed in FTS5'}
                        </span>
                      </div>
                    </div>
                  </div>
                </Show>

                <Show when={stepIdx() === 1}>
                  <div class="sc-scene sc-fade-in">
                    <div class="sc-scene-head">
                      <span class="tag-pill tag-pill--warning">
                        <LockIcon size={11} />
                        02-Datasheets/ · immutableDirs
                      </span>
                      <span class="tag-pill tag-pill--accent">
                        {isZh() ? 'BOM 审查发现 2 处隐患' : '2 BOM Warnings Flagged'}
                      </span>
                    </div>
                    <div class="sc-tree">
                      <div class="sc-tree-row is-locked">
                        <span>C14 · 10µF 0603 · 16V (12V rail)</span>
                        <span class="tag-pill tag-pill--warning">
                          {isZh() ? '降额不足 → 换 25V [p.19]' : 'Upgrade to 25V [p.19]'}
                        </span>
                      </div>
                      <div class="sc-tree-row">
                        <span>U2 · STM32G431CBU6 · UFQFPN48</span>
                        <span class="tag-pill tag-pill--success">
                          {isZh() ? '封装与引脚核验通过' : 'Footprint verified'}
                        </span>
                      </div>
                      <div class="sc-tree-row is-active">
                        <span>L1 · 4.7µH · Isat 1.8A</span>
                        <span class="tag-pill tag-pill--warning">
                          {isZh() ? '峰值接近饱和 → 建议 ≥2.5A' : 'Near Isat → use >=2.5A'}
                        </span>
                      </div>
                    </div>
                  </div>
                </Show>

                <Show when={stepIdx() === 2}>
                  <div class="sc-scene sc-fade-in">
                    <div class="sc-scene-head">
                      <span class="tag-pill tag-pill--success">
                        <span class="conn-dot conn-dot--lan" />
                        Trusted LAN · 192.168.1.48:7125
                      </span>
                      <span class="tag-pill">
                        <LockIcon size={11} />
                        {isZh() ? 'Vault 内存注入密钥' : 'Vault Header Injected'}
                      </span>
                    </div>

                    <div class="sc-printer-card">
                      <div class="sc-printer-card__top">
                        <strong>Voron 2.4 · enclosure-v4.gcode</strong>
                        <span class="sc-num" style={{ color: 'var(--action)', 'font-weight': 700 }}>
                          68%
                        </span>
                      </div>
                      <div class="sc-bar">
                        <span class="sc-bar__fill" style={{ width: '68%' }} />
                      </div>
                      <div class="sc-printer-metrics">
                        <span>{isZh() ? '喷头 210°C / 210°C' : 'Nozzle 210°C / 210°C'}</span>
                        <span>{isZh() ? '热床 60°C / 60°C' : 'Bed 60°C / 60°C'}</span>
                        <span>{isZh() ? '剩余 24 分钟' : 'ETA 24m'}</span>
                      </div>
                    </div>
                  </div>
                </Show>
              </Match>
            </Switch>
          </div>

          {/* Right: Structured Story & Guardrail Inspector */}
          <div class="sc-inspector">
            <div class="sc-inspector__step-badge">{currentStep().tabLabel}</div>
            <h3 class="sc-inspector__title">{currentStep().headline}</h3>
            <p class="sc-inspector__desc">{currentStep().detail}</p>

            <ul class="sc-inspector__list">
              <For each={currentStep().highlights}>
                {(item) => (
                  <li>
                    <span class="sc-check-dot">
                      <CheckIcon size={11} />
                    </span>
                    <span>{item}</span>
                  </li>
                )}
              </For>
            </ul>

            <div class="sc-inspector__foot">
              <div class="sc-inspector__kv">
                <span class="sc-inspector__k">{props.deliverableLabel}</span>
                <span class="sc-inspector__v">{currentStep().primaryArtifact}</span>
              </div>
              <div class="sc-inspector__kv">
                <span class="sc-inspector__k">{props.safetyLabel}</span>
                <span class="sc-inspector__v">{currentStep().guardrailNote}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
