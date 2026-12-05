import { For, Show, createSignal, onCleanup, onMount } from 'solid-js';
import type { Lang } from '../../data/copy';
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  FlowIcon,
  InboxIcon,
  PlayIcon,
  SparkleIcon,
  UndoIcon,
} from '../Icons';

interface Props {
  lang: Lang;
}

type StageMode = 'bot' | 'flow' | 'inbox';

export default function HeroStage(props: Props) {
  const isZh = () => props.lang === 'zh';
  const [mode, setMode] = createSignal<StageMode>('bot');
  const [outlineOpen, setOutlineOpen] = createSignal(false);
  const [activeSection, setActiveSection] = createSignal(0);
  const [reasoningOpen, setReasoningOpen] = createSignal(false);

  // Flow live demo state
  const [flowStep, setFlowStep] = createSignal<number>(4);
  const [flowRunning, setFlowRunning] = createSignal(false);
  const [flowBranch, setFlowBranch] = createSignal<'yes' | 'no'>('yes');
  let flowTimer: ReturnType<typeof setInterval> | undefined;

  // Inbox live demo state
  const [items, setItems] = createSignal([
    {
      id: 'app-1',
      group: 'decide' as const,
      titleEn: 'Approve git push to origin/release-0.2',
      titleZh: '审批推送提交至 origin/release-0.2',
      subEn: 'Harbor Reviewer · High-risk · Individual review enforced',
      subZh: '港湾审查官 · 高风险 · 强制逐条单审',
      status: 'pending' as 'pending' | 'settling' | 'done',
    },
    {
      id: 'fix-1',
      group: 'fix' as const,
      titleEn: 'DeepSeek key expired · 1 paused BOT',
      titleZh: 'DeepSeek 密钥失效 · 影响 1 个助手',
      subEn: 'Auto-switched to Claude fallback · Safe to dismiss or update',
      subZh: '已自动切至 Claude 备选路由 · 可一键更新或忽略',
      status: 'pending' as 'pending' | 'settling' | 'done',
    },
    {
      id: 'sug-1',
      group: 'suggest' as const,
      titleEn: 'Memory auto-tidy archived 2 expired notes',
      titleZh: '记忆自动整理已归档 2 条过期事实',
      subEn: 'Workspace Architect · Batch-eligible · Reversible',
      subZh: '架构助手 · 可批量处理 · 支持整批撤销',
      status: 'pending' as 'pending' | 'settling' | 'done',
    },
  ]);
  const [undoItem, setUndoItem] = createSignal<string | null>(null);
  let undoTimer: ReturnType<typeof setTimeout> | undefined;

  // Scroll-linked gentle perspective flatten (PC only)
  const [scrollTilt, setScrollTilt] = createSignal(3.2);
  let shellRef: HTMLDivElement | undefined;

  onMount(() => {
    const onScroll = () => {
      if (!shellRef) return;
      const rect = shellRef.getBoundingClientRect();
      const progress = Math.min(1, Math.max(0, (window.innerHeight * 0.72 - rect.top) / (window.innerHeight * 0.55)));
      setScrollTilt(Number(((1 - progress) * 3.4).toFixed(2)));
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    onCleanup(() => {
      window.removeEventListener('scroll', onScroll);
      if (flowTimer) clearInterval(flowTimer);
      if (undoTimer) clearTimeout(undoTimer);
    });
  });

  const sections = () =>
    isZh()
      ? ['1. 架构评估与本地边界', '2. 零知识 E2EE 握手协议', '3. 性能压测与结论']
      : ['1. Local-First Architecture', '2. Zero-Knowledge E2EE Handshake', '3. Latency Benchmarks'];

  function runFlowDemo() {
    if (flowTimer) clearInterval(flowTimer);
    setFlowRunning(true);
    setFlowStep(0);
    let step = 0;
    flowTimer = setInterval(() => {
      step += 1;
      setFlowStep(step);
      if (step >= 4) {
        if (flowTimer) clearInterval(flowTimer);
        setFlowRunning(false);
      }
    }, 620);
  }

  function handleInboxAction(id: string) {
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, status: 'settling' } : it)));
    setUndoItem(id);
    if (undoTimer) clearTimeout(undoTimer);
    setTimeout(() => {
      setItems((prev) => prev.map((it) => (it.id === id && it.status === 'settling' ? { ...it, status: 'done' } : it)));
    }, 900);
    undoTimer = setTimeout(() => setUndoItem(null), 5000);
  }

  function undoLast() {
    const id = undoItem();
    if (!id) return;
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, status: 'pending' } : it)));
    setUndoItem(null);
  }

  function resetInbox() {
    setItems((prev) => prev.map((it) => ({ ...it, status: 'pending' })));
    setUndoItem(null);
  }

  const pendingCount = () => items().filter((i) => i.status !== 'done').length;

  return (
    <div class="hero-stage-wrap">
      <div class="hero-stage-toolbar">
        <div class="seg-control" role="tablist" aria-label="Workspace mode">
          <button
            type="button"
            role="tab"
            aria-selected={mode() === 'bot'}
            class={`seg-btn ${mode() === 'bot' ? 'is-active' : ''}`}
            onClick={() => setMode('bot')}
          >
            <SparkleIcon size={14} />
            <span>{isZh() ? '01 · BOT 工作区' : '01 · BOT Workspace'}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode() === 'flow'}
            class={`seg-btn ${mode() === 'flow' ? 'is-active' : ''}`}
            onClick={() => setMode('flow')}
          >
            <FlowIcon size={14} />
            <span>{isZh() ? '02 · 可视化 Flow' : '02 · Visual Flow'}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode() === 'inbox'}
            class={`seg-btn ${mode() === 'inbox' ? 'is-active' : ''}`}
            onClick={() => setMode('inbox')}
          >
            <InboxIcon size={14} />
            <span>{isZh() ? '03 · 统一收件箱' : '03 · Unified Inbox'}</span>
            <Show when={pendingCount() > 0}>
              <span class="coral-badge">{pendingCount()}</span>
            </Show>
          </button>
        </div>
        <span class="hero-stage-hint">{isZh() ? '可点击交互体验真实细节' : 'Interactive preview — click inside'}</span>
      </div>

      <div
        ref={shellRef}
        class="hero-stage-shell"
        style={{
          transform: `rotateX(${scrollTilt()}deg) scale(${1 - scrollTilt() * 0.006})`,
        }}
      >
        <div class={`app-chrome ${mode() === 'inbox' ? 'app-chrome--two-col' : ''}`}>
          {/* Left Sidebar */}
          <aside class="app-sidebar">
            <div class="app-sidebar__top">
              <div class="mac-dots">
                <span />
                <span />
                <span />
              </div>
              <img
                src="/brand/mark-light.svg"
                alt=""
                class="brand-mark brand-mark--light"
                style={{ width: '18px', height: '18px' }}
              />
              <img
                src="/brand/mark-dark.svg"
                alt=""
                class="brand-mark brand-mark--dark"
                style={{ width: '18px', height: '18px' }}
              />
            </div>

            <div class="sidebar-tabs">
              <span class={mode() !== 'flow' ? 'is-active' : ''}>{isZh() ? '助手' : 'BOTs'}</span>
              <span class={mode() === 'flow' ? 'is-active' : ''}>{isZh() ? '流程' : 'Flows'}</span>
            </div>

            <div class={`sidebar-item ${mode() === 'bot' ? 'is-active' : ''}`} onClick={() => setMode('bot')}>
              <span class="tidekin tidekin--cobalt">A</span>
              <div class="sidebar-item__meta">
                <div class="sidebar-item__title">{isZh() ? '图谱架构师' : 'Atlas Architect'}</div>
                <div class="sidebar-item__sub">{isZh() ? 'E2EE 协议与性能评审…' : 'E2EE & latency review…'}</div>
              </div>
            </div>

            <div class="sidebar-item" onClick={() => setMode('bot')}>
              <span class="tidekin tidekin--coral">H</span>
              <div class="sidebar-item__meta">
                <div class="sidebar-item__title">{isZh() ? '港湾审查官' : 'Harbor Reviewer'}</div>
                <div class="sidebar-item__sub">{isZh() ? '正在监听 GitHub PR' : 'Watching PR #142'}</div>
              </div>
            </div>

            <div class={`sidebar-item ${mode() === 'flow' ? 'is-active' : ''}`} onClick={() => setMode('flow')}>
              <span class="tidekin tidekin--flow tidekin--violet">F</span>
              <div class="sidebar-item__meta">
                <div class="sidebar-item__title">{isZh() ? '晨间情报简报' : 'Morning Digest'}</div>
                <div class="sidebar-item__sub">{isZh() ? 'v1 · 5 步 · 成功 42s' : 'v1 · 5 steps · 42s'}</div>
              </div>
            </div>

            <div class="sidebar-item" onClick={() => setMode('bot')}>
              <span class="tidekin tidekin--sage">Q</span>
              <div class="sidebar-item__meta">
                <div class="sidebar-item__title">{isZh() ? '家庭生活管家' : 'Home Concierge'}</div>
                <div class="sidebar-item__sub">{isZh() ? '已共享 · 伴侣手机 / 平板' : 'Shared · Family ACL'}</div>
              </div>
            </div>

            <button type="button" class="sidebar-inbox-pill" onClick={() => setMode('inbox')}>
              <span>{isZh() ? '统一收件箱 ⌘⇧I' : 'Unified Inbox ⌘⇧I'}</span>
              <span class="coral-badge">{pendingCount()}</span>
            </button>
          </aside>

          {/* Center Primary Workspace */}
          <div class="app-main">
            <Show when={mode() === 'bot'}>
              <div class="app-main__header">
                <span class="tag-pill">
                  <span class="conn-dot conn-dot--lan" />
                  {isZh() ? '本机 SQLite · 零云端存储' : 'Local SQLite · Direct to Claude'}
                </span>
                <div class="entity-pill">
                  <span class="tidekin tidekin--cobalt" style={{ width: '20px', height: '20px', 'font-size': '10px' }}>
                    A
                  </span>
                  <span>{isZh() ? '图谱架构师' : 'Atlas Architect'}</span>
                </div>
                <span class="tag-pill">{isZh() ? '多会话 · Fork / Rewind' : 'Multi-session · Fork'}</span>
              </div>

              {/* Floating Outline Capsule */}
              <div class="outline-capsule-wrap">
                <button type="button" class="outline-capsule" onClick={() => setOutlineOpen(!outlineOpen())}>
                  <ArrowUpIcon size={12} />
                  <span>{sections()[activeSection()]}</span>
                  <ChevronDownIcon size={12} />
                </button>
                <Show when={outlineOpen()}>
                  <div class="outline-popover">
                    <For each={sections()}>
                      {(sec, idx) => (
                        <button
                          type="button"
                          class={activeSection() === idx() ? 'is-active' : ''}
                          onClick={() => {
                            setActiveSection(idx());
                            setOutlineOpen(false);
                          }}
                        >
                          {sec}
                        </button>
                      )}
                    </For>
                  </div>
                </Show>
              </div>

              <div class="editorial-stream">
                <div class="user-pill">
                  {isZh()
                    ? '对比局域网直连和零知识中继的延迟表现，并给出自托管建议。'
                    : 'Compare LAN direct vs zero-knowledge relay latency and summarize self-hosting.'}
                </div>

                <div class="reasoning-rail">
                  <button
                    type="button"
                    class="reasoning-rail__toggle"
                    onClick={() => setReasoningOpen(!reasoningOpen())}
                  >
                    <span>
                      {isZh()
                        ? reasoningOpen()
                          ? '▾ 已查阅 3 份本地文件 · 推理耗时 1.8s'
                          : '▸ 已查阅 3 份本地文件 · 点击展开推理轨迹'
                        : reasoningOpen()
                          ? '▾ Inspected 3 local files · 1.8s reasoning'
                          : '▸ Inspected 3 local files · click to expand trace'}
                    </span>
                  </button>
                  <Show when={reasoningOpen()}>
                    <div style={{ 'margin-top': '6px', color: 'var(--text-secondary)' }}>
                      {isZh()
                        ? '已读取 remote-protocol/handshake.ts、lan-server.ts 与 relay-cf/index.ts，验证 X25519 握手与 800ms 局域网竞速逻辑。'
                        : 'Verified X25519 + Ed25519 handshake, 800ms LAN race priority, and zero-official-traffic switch.'}
                    </div>
                  </Show>
                </div>

                <div class="editorial-prose">
                  <h4>{sections()[activeSection()]}</h4>
                  <p>
                    {isZh()
                      ? '同一 Wi-Fi 下手机与平板优先直连电脑宿主机，端到端加密后往返延迟约 4ms；离开局域网自动无缝切至 E2EE 中继，全程无须开放公网端口。'
                      : 'On shared Wi-Fi, TideHand races direct encrypted LAN first (~4ms RTT). Stepping away transitions seamlessly to the zero-knowledge E2EE relay with no port forwarding.'}
                  </p>
                  <div class="mini-code">
                    {`Route: LAN Direct (green) 4ms  |  E2EE Relay (blue) 38ms\nCipher: X25519 + Ed25519 + AES-256-GCM  |  Self-host: docker compose up -d`}
                  </div>
                </div>

                <div class="command-dock">
                  <span>
                    {isZh()
                      ? '输入消息，或用 @ 唤起工具与资料库…'
                      : 'Write a message, or type @ to mention files & BOTs…'}
                  </span>
                  <button type="button" class="dock-send" aria-label="Send">
                    <ArrowUpIcon size={14} />
                  </button>
                </div>
              </div>
            </Show>

            <Show when={mode() === 'flow'}>
              <div class="app-main__header">
                <div class="seg-control" style={{ padding: '2px' }}>
                  <span class="seg-btn is-active" style={{ padding: '4px 10px', 'font-size': '12px' }}>
                    {isZh() ? '画布' : 'Canvas'}
                  </span>
                  <span class="seg-btn" style={{ padding: '4px 10px', 'font-size': '12px' }}>
                    {isZh() ? '运行记录' : 'Runs'}
                  </span>
                </div>
                <div class="entity-pill">
                  <span>{isZh() ? '晨间情报简报' : 'Morning Market Digest'}</span>
                </div>
                <button type="button" class="mini-btn mini-btn--primary" onClick={runFlowDemo}>
                  <PlayIcon size={11} />
                  <span>{flowRunning() ? (isZh() ? '运行中…' : 'Running…') : isZh() ? '运行演示' : 'Run Demo'}</span>
                </button>
              </div>

              <div class="flow-stage">
                <svg class="flow-svg" viewBox="0 0 640 250" aria-label="Visual Flow DAG">
                  {/* Edges */}
                  <path
                    d="M 148 122 C 175 122, 175 122, 200 122"
                    class={`flow-edge ${flowStep() >= 1 ? 'is-lit' : ''}`}
                  />
                  <path
                    d="M 332 122 C 358 122, 358 122, 382 122"
                    class={`flow-edge ${flowStep() >= 2 ? 'is-lit' : ''}`}
                  />
                  {/* Yes branch */}
                  <path
                    d="M 492 108 C 516 108, 516 62, 536 62"
                    class={`flow-edge ${flowStep() >= 3 && flowBranch() === 'yes' ? 'is-lit' : ''}`}
                  />
                  {/* No branch */}
                  <path
                    d="M 492 136 C 516 136, 516 184, 536 184"
                    class={`flow-edge flow-edge--no ${flowStep() >= 3 && flowBranch() === 'no' ? 'is-lit' : ''}`}
                  />

                  {/* Animated Signal Pulse when running */}
                  <Show when={flowRunning()}>
                    <circle r="5" class="flow-pulse">
                      <animateMotion
                        dur="1.8s"
                        repeatCount="indefinite"
                        path={
                          flowBranch() === 'yes'
                            ? 'M 80 122 L 266 122 L 438 122 C 516 108, 516 62, 580 62'
                            : 'M 80 122 L 266 122 L 438 122 C 516 136, 516 184, 580 184'
                        }
                      />
                    </circle>
                  </Show>

                  {/* Node 1 */}
                  <g class="flow-node" transform="translate(18, 88)">
                    <rect
                      width="130"
                      height="68"
                      rx="12"
                      fill="var(--surface)"
                      stroke={flowStep() >= 1 ? 'var(--status-success)' : 'var(--line-strong)'}
                      stroke-width={flowStep() === 0 ? '2' : '1.3'}
                    />
                    <text x="12" y="26" fill="var(--text)" font-size="11.5" font-weight="600">
                      {isZh() ? '1. 抓取信号源' : '1. Gather Signals'}
                    </text>
                    <text x="12" y="46" fill="var(--muted)" font-size="10">
                      {isZh() ? 'RSS · GitHub · 网页' : 'Release notes & RSS'}
                    </text>
                  </g>

                  {/* Node 2 */}
                  <g class="flow-node" transform="translate(200, 88)">
                    <rect
                      width="132"
                      height="68"
                      rx="12"
                      fill="var(--surface)"
                      stroke={
                        flowStep() >= 2
                          ? 'var(--status-success)'
                          : flowStep() === 1
                            ? 'var(--action)'
                            : 'var(--line-strong)'
                      }
                      stroke-width={flowStep() === 1 ? '2' : '1.3'}
                    />
                    <text x="12" y="26" fill="var(--text)" font-size="11.5" font-weight="600">
                      {isZh() ? '2. 提炼结构简报' : '2. Synthesize Brief'}
                    </text>
                    <text x="12" y="46" fill="var(--muted)" font-size="10">
                      {isZh() ? '自动去重与证据评分' : 'Dedupe & cite links'}
                    </text>
                  </g>

                  {/* Node 3 */}
                  <g class="flow-node" transform="translate(382, 88)">
                    <rect
                      width="110"
                      height="68"
                      rx="12"
                      fill="var(--surface)"
                      stroke={
                        flowStep() >= 3
                          ? 'var(--status-success)'
                          : flowStep() === 2
                            ? 'var(--action)'
                            : 'var(--line-strong)'
                      }
                      stroke-width={flowStep() === 2 ? '2' : '1.3'}
                    />
                    <text x="12" y="26" fill="var(--text)" font-size="11.5" font-weight="600">
                      {isZh() ? '3. 质量门禁' : '3. Quality Gate'}
                    </text>
                    <text x="12" y="46" fill="var(--muted)" font-size="10">
                      score &gt;= 85
                    </text>
                  </g>

                  {/* Branch Labels */}
                  <text x="503" y="80" fill="var(--status-success)" font-size="10.5" font-weight="600">
                    Yes
                  </text>
                  <text x="504" y="168" fill="var(--status-warning)" font-size="10.5" font-weight="600">
                    No
                  </text>

                  {/* Node 4A Yes */}
                  <g class="flow-node" transform="translate(536, 30)" onClick={() => setFlowBranch('yes')}>
                    <rect
                      width="94"
                      height="64"
                      rx="12"
                      fill="var(--surface)"
                      stroke={
                        flowBranch() === 'yes' && flowStep() >= 4 ? 'var(--status-success)' : 'var(--line-strong)'
                      }
                      stroke-width={flowBranch() === 'yes' ? '1.8' : '1.2'}
                    />
                    <text x="10" y="25" fill="var(--text)" font-size="11" font-weight="600">
                      {isZh() ? '人工审批' : 'Sign-off'}
                    </text>
                    <text x="10" y="44" fill="var(--muted)" font-size="9.5">
                      {isZh() ? '归档资料库' : 'Save Library'}
                    </text>
                  </g>

                  {/* Node 4B No */}
                  <g class="flow-node" transform="translate(536, 152)" onClick={() => setFlowBranch('no')}>
                    <rect
                      width="94"
                      height="64"
                      rx="12"
                      fill="var(--surface)"
                      stroke={flowBranch() === 'no' && flowStep() >= 4 ? 'var(--status-warning)' : 'var(--line-strong)'}
                      stroke-width={flowBranch() === 'no' ? '1.8' : '1.2'}
                    />
                    <text x="10" y="25" fill="var(--text)" font-size="11" font-weight="600">
                      {isZh() ? '补采证据' : 'Fill Gaps'}
                    </text>
                    <text x="10" y="44" fill="var(--muted)" font-size="9.5">
                      {isZh() ? '回环复检' : 'Loop retry'}
                    </text>
                  </g>
                </svg>

                <div class="flow-bottom-bar">
                  <span class="tag-pill">
                    {isZh() ? '点击右侧分支节点可切换路径' : 'Click Yes / No node to switch branch'}
                  </span>
                  <div class="flow-pill-actions">
                    <button type="button" class="is-cta" onClick={runFlowDemo}>
                      {isZh() ? '▶ 试跑流程' : '▶ Run step trace'}
                    </button>
                    <button type="button" onClick={() => setFlowBranch(flowBranch() === 'yes' ? 'no' : 'yes')}>
                      {isZh() ? `当前分支: ${flowBranch().toUpperCase()}` : `Branch: ${flowBranch().toUpperCase()}`}
                    </button>
                  </div>
                </div>
              </div>
            </Show>

            <Show when={mode() === 'inbox'}>
              <div class="app-main__header">
                <div class="entity-pill">
                  <InboxIcon size={14} />
                  <span>{isZh() ? '统一收件箱 · 扁平直审' : 'Unified Inbox · Flat Triage'}</span>
                </div>
                <button type="button" class="mini-btn" onClick={resetInbox}>
                  {isZh() ? '重置演示条目' : 'Reset demo'}
                </button>
              </div>

              <div class="inbox-list">
                <For each={items()}>
                  {(item) => (
                    <Show when={item.status !== 'done'}>
                      <div class={`inbox-row ${item.status === 'settling' ? 'is-settling' : ''}`}>
                        <div>
                          <div class="inbox-group-label" style={{ 'margin-top': 0, 'margin-bottom': '4px' }}>
                            <span
                              class={`tag-pill ${
                                item.group === 'decide'
                                  ? 'tag-pill--warning'
                                  : item.group === 'fix'
                                    ? 'tag-pill--danger'
                                    : 'tag-pill--info'
                              }`}
                            >
                              {item.group === 'decide'
                                ? isZh()
                                  ? '等你决定'
                                  : 'Your call'
                                : item.group === 'fix'
                                  ? isZh()
                                    ? '需要修复'
                                    : 'Needs a fix'
                                  : isZh()
                                    ? '建议'
                                    : 'Suggestion'}
                            </span>
                          </div>
                          <div class="inbox-row__title">{isZh() ? item.titleZh : item.titleEn}</div>
                          <div class="inbox-row__sub">{isZh() ? item.subZh : item.subEn}</div>
                        </div>

                        <div class="inbox-row__actions">
                          <Show
                            when={item.status !== 'settling'}
                            fallback={
                              <span class="tag-pill tag-pill--success">
                                <CheckIcon size={12} />
                                {isZh() ? '已处理（900ms 缓收）' : 'Handled (900ms grace)'}
                              </span>
                            }
                          >
                            <button
                              type="button"
                              class={`mini-btn ${item.group === 'decide' ? 'mini-btn--primary' : ''}`}
                              onClick={() => handleInboxAction(item.id)}
                            >
                              {item.group === 'decide'
                                ? isZh()
                                  ? '逐条批准'
                                  : 'Approve'
                                : isZh()
                                  ? '确认处理'
                                  : 'Resolve'}
                            </button>
                          </Show>
                        </div>
                      </div>
                    </Show>
                  )}
                </For>

                <Show when={pendingCount() === 0}>
                  <div class="inbox-row" style={{ 'justify-content': 'center', padding: '32px' }}>
                    <span class="tag-pill tag-pill--success">
                      <CheckIcon size={13} />
                      {isZh() ? '收件箱已清空' : 'Inbox zero — all clear'}
                    </span>
                  </div>
                </Show>

                <Show when={undoItem()}>
                  <div class="undo-toast">
                    <span>{isZh() ? '条目已归档，5 秒内可随时撤销' : 'Item archived · reversible for 5s'}</span>
                    <button type="button" onClick={undoLast}>
                      <UndoIcon size={12} />
                      <span>{isZh() ? '撤销 ⌘Z' : 'Undo ⌘Z'}</span>
                    </button>
                  </div>
                </Show>
              </div>
            </Show>
          </div>

          {/* Right Quiet Inspector */}
          <Show when={mode() !== 'inbox'}>
            <aside class="app-inspector">
              <div style={{ 'font-weight': 600, 'font-size': '13.5px' }}>
                {mode() === 'flow'
                  ? isZh()
                    ? 'Flow 概览 · v1'
                    : 'Flow Overview · v1'
                  : isZh()
                    ? '运行与能力'
                    : 'Runtime & Capabilities'}
              </div>

              <div class="inspector-row">
                <span class="inspector-k">{isZh() ? '模型路由' : 'Model route'}</span>
                <span class="inspector-v">Claude 4.5 → Codex</span>
              </div>
              <div class="inspector-row">
                <span class="inspector-k">{isZh() ? '权限策略' : 'Policy'}</span>
                <span class="inspector-v">workspace_auto</span>
              </div>
              <div class="inspector-row">
                <span class="inspector-k">{isZh() ? '记忆水位' : 'Memory'}</span>
                <span class="inspector-v">4.2 / 8.0 KB</span>
              </div>
              <div class="inspector-row">
                <span class="inspector-k">{isZh() ? '应用与技能' : 'Apps & Skills'}</span>
                <span class="inspector-v">3 MCP · 6 Skills</span>
              </div>
              <div class="inspector-row">
                <span class="inspector-k">{isZh() ? '移动协同' : 'Paired Mobile'}</span>
                <span class="inspector-v" style={{ display: 'inline-flex', 'align-items': 'center', gap: '6px' }}>
                  <span class="conn-dot conn-dot--lan" />
                  LAN 4ms
                </span>
              </div>
              <div class="inspector-row">
                <span class="inspector-k">{isZh() ? '家庭共享' : 'Family ACL'}</span>
                <span class="inspector-v">{isZh() ? '2 位成员隔离在线' : '2 members isolated'}</span>
              </div>
            </aside>
          </Show>
        </div>
      </div>

      {/* Paired iPhone Live Floating Card */}
      <div class="hero-phone-float">
        <div class="phone-notch" />
        <div class="phone-conn-bar">
          <span style={{ display: 'inline-flex', 'align-items': 'center', gap: '6px' }}>
            <span class="conn-dot conn-dot--lan" />
            <span>{isZh() ? 'LAN 局域网直连' : 'LAN Connected'}</span>
          </span>
          <span style={{ color: 'var(--muted)' }}>{isZh() ? 'iOS · Android · 平板' : 'iOS · Android · Pad'}</span>
        </div>
        <div class="phone-msg">
          {mode() === 'flow'
            ? isZh()
              ? '晨间情报简报已完成第 4/5 步，等待你在手机或平板上确认发送。'
              : 'Morning Digest reached step 4/5 — ready for one-tap sign-off.'
            : isZh()
              ? '已与电脑端实时同步当前会话与资料库，离开 Wi-Fi 自动切蓝点 E2EE 中继。'
              : 'Live-synced with your desktop. Auto-switches to E2EE relay when you leave Wi-Fi.'}
        </div>
        <div class="phone-pill-row">
          <span>{isZh() ? '就地审批' : 'Approve'}</span>
          <span>{isZh() ? '看资料库' : 'Library'}</span>
          <span>{isZh() ? '家庭共享' : 'Family'}</span>
        </div>
      </div>
    </div>
  );
}
