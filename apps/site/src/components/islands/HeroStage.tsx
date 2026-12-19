import { For, Show, createSignal, onCleanup, onMount } from 'solid-js';
import type { Lang } from '../../data/copy';
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  FlowIcon,
  FolderIcon,
  GlobeIcon,
  InboxIcon,
  LockIcon,
  PlayIcon,
  SearchIcon,
  SparkleIcon,
  UndoIcon,
} from '../Icons';

interface Props {
  lang: Lang;
}

type StageMode = 'bot' | 'project' | 'flow' | 'inbox';

export default function HeroStage(props: Props) {
  const isZh = () => props.lang === 'zh';
  const [mode, setMode] = createSignal<StageMode>('bot');
  const [outlineOpen, setOutlineOpen] = createSignal(false);
  const [activeSection, setActiveSection] = createSignal(0);
  const [reasoningOpen, setReasoningOpen] = createSignal(false);
  const [memoryReceiptOpen, setMemoryReceiptOpen] = createSignal(false);
  const [islandExpanded, setIslandExpanded] = createSignal(false);
  const [browserDocked, setBrowserDocked] = createSignal(false);

  // Project live demo state
  const [projectFile, setProjectFile] = createSignal<'thesis' | 'research'>('thesis');

  // Flow live demo state
  const [flowStep, setFlowStep] = createSignal<number>(4);
  const [flowRunning, setFlowRunning] = createSignal(false);
  const [flowBranch, setFlowBranch] = createSignal<'yes' | 'no'>('yes');
  let flowTimer: ReturnType<typeof setInterval> | undefined;

  // Inbox live demo state (4-tier Pending: Your call / Needs a fix / Suggestions / Unread replies)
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
      titleEn: 'DeepSeek balance low · 1 paused BOT',
      titleZh: 'DeepSeek 余额不足 · 影响 1 个助手',
      subEn: 'Step-relayed to Claude fallback · Safe to dismiss or top up',
      subZh: '已步级接力至 Claude 备选路由 · 可一键处理或充值',
      status: 'pending' as 'pending' | 'settling' | 'done',
    },
    {
      id: 'sug-1',
      group: 'suggest' as const,
      titleEn: 'Skill refinement drafted: release-notes-check',
      titleZh: '已草拟技能改进建议：release-notes-check',
      subEn: 'Auto-learned after 2 fixes · Review diff before applying',
      subZh: '基于 2 次纠偏自动提炼 · 审核 Diff 后生效',
      status: 'pending' as 'pending' | 'settling' | 'done',
    },
    {
      id: 'unread-1',
      group: 'unread' as const,
      titleEn: 'Morning Market Digest finished · 5 cited updates',
      titleZh: '晨间情报简报已完成 · 附 5 条引用来源',
      subEn: 'Unread reply · Batch mark read with 5s ⌘Z Undo',
      subZh: '未读回复 · 支持一键全部已读与 5 秒 ⌘Z 撤销',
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
      ? ['1. 架构评估与本地边界', '2. 零知识 E2EE 与 mDNS 直连', '3. 性能压测与结论']
      : ['1. Local-First Architecture', '2. Zero-Knowledge E2EE & mDNS', '3. Latency Benchmarks'];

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
            aria-selected={mode() === 'project'}
            class={`seg-btn ${mode() === 'project' ? 'is-active' : ''}`}
            onClick={() => setMode('project')}
          >
            <FolderIcon size={14} />
            <span>{isZh() ? '02 · 文件夹项目' : '02 · Folder Projects'}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode() === 'flow'}
            class={`seg-btn ${mode() === 'flow' ? 'is-active' : ''}`}
            onClick={() => setMode('flow')}
          >
            <FlowIcon size={14} />
            <span>{isZh() ? '03 · 可视化 Flow' : '03 · Visual Flow'}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode() === 'inbox'}
            class={`seg-btn ${mode() === 'inbox' ? 'is-active' : ''}`}
            onClick={() => setMode('inbox')}
          >
            <InboxIcon size={14} />
            <span>{isZh() ? '04 · 统一收件箱' : '04 · Unified Inbox'}</span>
            <Show when={pendingCount() > 0}>
              <span class="coral-badge">{pendingCount()}</span>
            </Show>
          </button>
        </div>
        <span class="hero-stage-hint">{isZh() ? '可点击交互体验真实细节' : 'Interactive preview — click inside'}</span>
      </div>

      {/* Warm Glass Top Status Island floating subtly above Desktop chrome */}
      <div class="hero-island-anchor">
        <button
          type="button"
          class={`status-island-pill ${islandExpanded() ? 'is-open' : ''}`}
          onClick={() => setIslandExpanded(!islandExpanded())}
        >
          <span class="tidekin tidekin--violet" style={{ width: '18px', height: '18px', 'font-size': '9.5px' }}>
            F
          </span>
          <span class="status-island-pill__name">{isZh() ? '晨间情报简报' : 'Morning Digest'}</span>
          <span class="status-island-pill__sep">·</span>
          <span class="status-island-pill__activity">{isZh() ? '核验引用来源 2/5' : 'Verifying citations 2/5'}</span>
          <span class="status-island-pill__time">0:24</span>
          <span class="status-island-pill__rail" />
        </button>
        <Show when={islandExpanded()}>
          <div class="status-island-popover">
            <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', gap: '8px' }}>
              <strong style={{ 'font-size': '12.5px' }}>
                {isZh() ? 'Top Status Island · 暖玻璃状态岛' : 'Top Status Island · Warm Glass'}
              </strong>
              <span class="tag-pill tag-pill--success">{isZh() ? '点击展开 · 脱敏文案' : 'Click to expand'}</span>
            </div>
            <div style={{ 'font-size': '12px', color: 'var(--text-secondary)' }}>
              {isZh()
                ? '不泄露原始参数 JSON 与本机路径，聚焦当前会话自动静默；高危审批始终路由回主窗口确认。'
                : 'Sanitized human-readable activity (zero raw JSON), auto-quiet on focused chat, and main-window routing for high-risk approvals.'}
            </div>
          </div>
        </Show>
      </div>

      <div
        ref={shellRef}
        class="hero-stage-shell"
        style={{
          transform: `rotateX(${scrollTilt()}deg) scale(${1 - scrollTilt() * 0.006})`,
        }}
      >
        <div class={`app-chrome ${mode() === 'inbox' || mode() === 'project' ? 'app-chrome--two-col' : ''}`}>
          {/* Left Sidebar (Updated to latest Clasp Tide top-left + BOTs/Flows/Projects + slim footer) */}
          <aside class="app-sidebar">
            <div class="app-sidebar__top">
              <div style={{ display: 'inline-flex', 'align-items': 'center', gap: '8px' }}>
                <div class="mac-dots">
                  <span />
                  <span />
                  <span />
                </div>
                <img
                  src="/brand/mark-light.svg"
                  alt=""
                  class="brand-mark brand-mark--light"
                  style={{ width: '17px', height: '17px' }}
                />
                <img
                  src="/brand/mark-dark.svg"
                  alt=""
                  class="brand-mark brand-mark--dark"
                  style={{ width: '17px', height: '17px' }}
                />
              </div>
              <div class="sidebar-top-icons">
                <span title="Search ⌘K">
                  <SearchIcon size={13} />
                </span>
                <button
                  type="button"
                  class={`sidebar-icon-btn ${mode() === 'inbox' ? 'is-active' : ''}`}
                  onClick={() => setMode('inbox')}
                  aria-label="Inbox"
                >
                  <InboxIcon size={13} />
                  <Show when={pendingCount() > 0}>
                    <span class="sidebar-dot-badge">{pendingCount()}</span>
                  </Show>
                </button>
              </div>
            </div>

            <div class="sidebar-tabs sidebar-tabs--three">
              <span class={mode() === 'bot' ? 'is-active' : ''} onClick={() => setMode('bot')}>
                {isZh() ? '助手' : 'BOTs'}
              </span>
              <span class={mode() === 'project' ? 'is-active' : ''} onClick={() => setMode('project')}>
                {isZh() ? '项目' : 'Projects'}
              </span>
              <span class={mode() === 'flow' ? 'is-active' : ''} onClick={() => setMode('flow')}>
                {isZh() ? '流程' : 'Flows'}
              </span>
            </div>

            <div class={`sidebar-item ${mode() === 'bot' ? 'is-active' : ''}`} onClick={() => setMode('bot')}>
              <span class="tidekin tidekin--cobalt">A</span>
              <div class="sidebar-item__meta">
                <div class="sidebar-item__title">{isZh() ? '图谱架构师' : 'Atlas Architect'}</div>
                <div class="sidebar-item__sub">{isZh() ? 'mDNS 与子代理评审…' : 'mDNS & subagent review…'}</div>
              </div>
            </div>

            <div class={`sidebar-item ${mode() === 'project' ? 'is-active' : ''}`} onClick={() => setMode('project')}>
              <span class="tidekin tidekin--flow tidekin--coral">
                <FolderIcon size={13} />
              </span>
              <div class="sidebar-item__meta">
                <div class="sidebar-item__title">{isZh() ? 'Q4 投研工作间' : 'Q4 Portfolio'}</div>
                <div class="sidebar-item__sub">{isZh() ? '本地目录 · 原件已锁' : 'Local folder · Protected'}</div>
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

            {/* Latest slim bare-at-rest sidebar footer */}
            <div class="sidebar-slim-footer">
              <span>{isZh() ? 'Workspace ⌄' : 'Workspace ⌄'}</span>
              <span>{isZh() ? '设置' : 'Settings'}</span>
            </div>
          </aside>

          {/* Center Primary Workspace */}
          <div class="app-main">
            {/* MODE 01: BOT WORKSPACE */}
            <Show when={mode() === 'bot'}>
              <div class="app-main__header">
                <span class="tag-pill">
                  <span class="conn-dot conn-dot--lan" />
                  {isZh() ? '本机 SQLite · 500K 上下文' : 'Local SQLite · 500K ctx'}
                </span>
                <div class="entity-pill">
                  <span class="tidekin tidekin--cobalt" style={{ width: '20px', height: '20px', 'font-size': '10px' }}>
                    A
                  </span>
                  <span>{isZh() ? '图谱架构师' : 'Atlas Architect'}</span>
                </div>
                <button
                  type="button"
                  class={`mini-btn ${browserDocked() ? 'mini-btn--primary' : ''}`}
                  onClick={() => setBrowserDocked(!browserDocked())}
                >
                  <GlobeIcon size={12} />
                  <span>
                    {browserDocked()
                      ? isZh()
                        ? '分屏浏览器已停靠'
                        : 'Browser Docked'
                      : isZh()
                        ? '分屏浏览器'
                        : 'Split Browser'}
                  </span>
                </button>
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
                  {isZh() ? (
                    <>
                      对比 <span class="inline-mention">@lan-server.ts</span> 的 mDNS
                      直连与零知识中继延迟，派两个子代理并行核查。
                    </>
                  ) : (
                    <>
                      Compare <span class="inline-mention">@lan-server.ts</span> mDNS LAN vs relay latency using two
                      read-only subagents.
                    </>
                  )}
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
                          ? '▾ 已派生 2 个临时子代理（researcher · reviewer）· 耗时 1.9s'
                          : '▸ 已派生 2 个临时子代理（researcher · reviewer）· 点击展开'
                        : reasoningOpen()
                          ? '▾ Spawned 2 ephemeral subagents (researcher · reviewer) · 1.9s'
                          : '▸ Spawned 2 ephemeral subagents (researcher · reviewer) · expand'}
                    </span>
                  </button>
                  <Show when={reasoningOpen()}>
                    <div style={{ 'margin-top': '6px', color: 'var(--text-secondary)' }}>
                      {isZh()
                        ? '子代理以只读工作区权限并行核验 _tidehand._tcp mDNS 广播、Tailscale 探测与 X25519 握手，未修改任何文件。'
                        : 'Subagents ran under monotonic read-only profile: verified _tidehand._tcp mDNS, Tailscale discovery, and X25519 handshake.'}
                    </div>
                  </Show>
                </div>

                <div class="editorial-prose">
                  <h4>{sections()[activeSection()]}</h4>
                  <p>
                    {isZh()
                      ? '同一 Wi-Fi 下通过原生 mDNS 自动发现宿主机并毫秒直连（~4ms）；外出自动无缝切至 E2EE 中继，支持无感迁移至自建节点且无需重新配对。'
                      : 'Native mDNS discovers your paired host on Wi-Fi (~4ms RTT). Stepping away shifts seamlessly to X25519 + AES-256-GCM relay — with make-before-break migration when switching relays.'}
                  </p>
                  <Show
                    when={!browserDocked()}
                    fallback={
                      <div class="mini-code" style={{ 'border-color': 'var(--action)' }}>
                        {isZh()
                          ? '[主窗口分屏浏览器已停靠] http://localhost:4321 · 人工接管可一键切换 · 独立弹出不断 CDP'
                          : '[Split Browser Dock active] http://localhost:4321 · One-click Human Takeover · Detach live without reload'}
                      </div>
                    }
                  >
                    <div class="mini-code">
                      {`LAN (mDNS): 4ms  |  Tailscale/IPv6: 14ms  |  E2EE Relay: 38ms\nSelf-host: --auto-tls bare IP:port (SPKI pinned)`}
                    </div>
                  </Show>
                </div>

                {/* Inline Memory Read Receipt Rail */}
                <div class="reasoning-rail" style={{ 'border-left-color': 'var(--line)' }}>
                  <button
                    type="button"
                    class="reasoning-rail__toggle"
                    onClick={() => setMemoryReceiptOpen(!memoryReceiptOpen())}
                  >
                    <span>
                      {isZh()
                        ? memoryReceiptOpen()
                          ? '▾ 已引用 3 条记忆（访客自动剥离 · 点击原地编辑）'
                          : '▸ 已引用 3 条记忆 · 点击查看回执'
                        : memoryReceiptOpen()
                          ? '▾ Referenced 3 memories (stripped for guests · edit in place)'
                          : '▸ Referenced 3 memories · inspect receipt'}
                    </span>
                  </button>
                  <Show when={memoryReceiptOpen()}>
                    <div style={{ 'margin-top': '5px', color: 'var(--text-secondary)', 'font-size': '12px' }}>
                      {isZh()
                        ? '① 偏好 Cloudflare Workers 自建中继 · ② 默认 10% 配额保留水位 · ③ 生产环境禁止未审批写操作'
                        : '1. Prefer self-hosted CF Workers relay · 2. 10% subscription quota reserve · 3. Confirm prod writes'}
                    </div>
                  </Show>
                </div>

                <div class="command-dock">
                  <span style={{ display: 'inline-flex', 'align-items': 'center', gap: '6px', 'min-width': 0 }}>
                    <span class="tag-pill">@</span>
                    <span class="tag-pill">/</span>
                    <span class="tag-pill tag-pill--accent">
                      {isZh() ? '临时 /model: Claude 4.5 ×' : 'Temp: Claude 4.5 ×'}
                    </span>
                  </span>
                  <button type="button" class="dock-send" aria-label="Send">
                    <ArrowUpIcon size={14} />
                  </button>
                </div>
              </div>
            </Show>

            {/* MODE 02: FOLDER-BACKED PROJECTS */}
            <Show when={mode() === 'project'}>
              <div class="app-main__header">
                <div class="seg-control" style={{ padding: '2px' }}>
                  <span class="seg-btn is-active" style={{ padding: '4px 10px', 'font-size': '12px' }}>
                    {isZh() ? '主页' : 'Home'}
                  </span>
                  <span class="seg-btn" style={{ padding: '4px 10px', 'font-size': '12px' }}>
                    {isZh() ? '流程' : 'Flows'}
                  </span>
                  <span class="seg-btn" style={{ padding: '4px 10px', 'font-size': '12px' }}>
                    {isZh() ? '定时' : 'Schedules'}
                  </span>
                </div>
                <div class="entity-pill">
                  <FolderIcon size={13} />
                  <span>~/Research/Q4-Portfolio</span>
                </div>
                <span class="tag-pill tag-pill--success">
                  {isZh() ? '.tidehand/ 零侵入' : 'Zero-intrusion .tidehand/'}
                </span>
              </div>

              <div class="hero-project-grid">
                <div class="hero-project-rail">
                  <div
                    style={{ 'font-size': '11.5px', 'font-weight': 600, color: 'var(--muted)', 'margin-bottom': '6px' }}
                  >
                    {isZh() ? '文件 | 对话' : 'Files | Conversations'}
                  </div>
                  <button
                    type="button"
                    class={`hero-file-row ${projectFile() === 'thesis' ? 'is-active' : ''}`}
                    onClick={() => setProjectFile('thesis')}
                  >
                    <span>thesis-2026.md</span>
                    <span class="tag-pill">{isZh() ? '可直编' : 'Editable'}</span>
                  </button>
                  <button
                    type="button"
                    class={`hero-file-row ${projectFile() === 'research' ? 'is-active' : ''}`}
                    onClick={() => setProjectFile('research')}
                  >
                    <span>04-Research/q4.pdf</span>
                    <span class="tag-pill tag-pill--warning">
                      <LockIcon size={10} />
                      {isZh() ? '原件保护' : 'Immutable'}
                    </span>
                  </button>
                  <div class="hero-file-row" style={{ opacity: 0.78, cursor: 'default' }}>
                    <span>04-Research/q4.notes.md</span>
                    <span class="tag-pill tag-pill--accent">{isZh() ? 'AI 伴读' : 'Notes'}</span>
                  </div>
                  <div class="hero-file-row" style={{ opacity: 0.78, cursor: 'default' }}>
                    <span>holdings.csv</span>
                    <span class="tag-pill">SHA-256</span>
                  </div>
                </div>

                <div class="hero-project-pane">
                  <Show
                    when={projectFile() === 'thesis'}
                    fallback={
                      <>
                        <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center' }}>
                          <strong style={{ 'font-size': '13.5px' }}>04-Research/q4.pdf + q4.notes.md</strong>
                          <span class="tag-pill tag-pill--warning">
                            <LockIcon size={11} />
                            immutableDirs
                          </span>
                        </div>
                        <p style={{ margin: 0, 'font-size': '12.5px', color: 'var(--text-secondary)' }}>
                          {isZh()
                            ? '原始研报目录已启用硬保护：AI 工具无法改写原件，所有摘录与关键结论自动沉淀至同级 *.notes.md 伴读笔记，并同步至项目共享记忆。'
                            : 'Source directory is hard-protected by immutableDirs: AI tools never overwrite originals and write summaries to sibling *.notes.md while updating Project Shared Memory.'}
                        </p>
                      </>
                    }
                  >
                    <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center' }}>
                      <strong style={{ 'font-size': '13.5px' }}>thesis-2026.md</strong>
                      <span class="tag-pill tag-pill--success">
                        {isZh() ? 'SHA-256 冲突锁 · 手机可轻编辑' : 'SHA-256 lock · Mobile editable'}
                      </span>
                    </div>
                    <p style={{ margin: 0, 'font-size': '12.5px', color: 'var(--text-secondary)' }}>
                      {isZh()
                        ? '左侧直编 Markdown 与 CSV，右侧分屏或悬浮对话随时引用项目内文件；同步进目录的定时任务须经管理员 SHA-256 批准后方可执行。'
                        : 'Edit Markdown & CSV in place beside split or floating chat. Synced automations stay frozen until owner SHA-256 sign-off; browse and edit remotely over E2EE on iPhone & iPad.'}
                    </p>
                  </Show>
                  <div class="mini-code" style={{ 'margin-top': 'auto' }}>
                    {isZh()
                      ? '项目共享记忆（单写者）· 已绑定 2 个助手 + 1 个群聊 · 远程 ACL 隐藏宿主机绝对路径'
                      : 'Single-writer Project Shared Memory · 2 bound BOTs + 1 group · E2EE remote ACL'}
                  </div>
                </div>
              </div>
            </Show>

            {/* MODE 03: VISUAL FLOW */}
            <Show when={mode() === 'flow'}>
              <div class="app-main__header">
                <div class="seg-control" style={{ padding: '2px' }}>
                  <span class="seg-btn is-active" style={{ padding: '4px 10px', 'font-size': '12px' }}>
                    {isZh() ? '画布' : 'Canvas'}
                  </span>
                  <span class="seg-btn" style={{ padding: '4px 10px', 'font-size': '12px' }}>
                    {isZh() ? '运行记录' : 'Runs'}
                  </span>
                  <span class="seg-btn" style={{ padding: '4px 10px', 'font-size': '12px' }}>
                    {isZh() ? 'AI 编排抽屉' : 'AI Builder'}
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
                  <path
                    d="M 148 122 C 175 122, 175 122, 200 122"
                    class={`flow-edge ${flowStep() >= 1 ? 'is-lit' : ''}`}
                  />
                  <path
                    d="M 332 122 C 358 122, 358 122, 382 122"
                    class={`flow-edge ${flowStep() >= 2 ? 'is-lit' : ''}`}
                  />
                  <path
                    d="M 492 108 C 516 108, 516 62, 536 62"
                    class={`flow-edge ${flowStep() >= 3 && flowBranch() === 'yes' ? 'is-lit' : ''}`}
                  />
                  <path
                    d="M 492 136 C 516 136, 516 184, 536 184"
                    class={`flow-edge flow-edge--no ${flowStep() >= 3 && flowBranch() === 'no' ? 'is-lit' : ''}`}
                  />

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
                      {isZh() ? '1. 预检与抓取' : '1. Guard & Gather'}
                    </text>
                    <text x="12" y="46" fill="var(--muted)" font-size="10">
                      {isZh() ? '零 Token checkScript' : '0-token checkScript'}
                    </text>
                  </g>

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
                      {isZh() ? '持久化断点 · 引文' : 'Checkpointed · cited'}
                    </text>
                  </g>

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
                      {isZh() ? '3. 确定性门禁' : '3. Quality Gate'}
                    </text>
                    <text x="12" y="46" fill="var(--muted)" font-size="10">
                      conditionExpr &gt;= 85
                    </text>
                  </g>

                  <text x="503" y="80" fill="var(--status-success)" font-size="10.5" font-weight="600">
                    Yes
                  </text>
                  <text x="504" y="168" fill="var(--status-warning)" font-size="10.5" font-weight="600">
                    No
                  </text>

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

            {/* MODE 04: UNIFIED INBOX (4-TIER PENDING + HANDLED) */}
            <Show when={mode() === 'inbox'}>
              <div class="app-main__header">
                <div class="seg-control" style={{ padding: '2px' }}>
                  <span class="seg-btn is-active" style={{ padding: '4px 11px', 'font-size': '12px' }}>
                    {isZh() ? `待处理 (${pendingCount()})` : `Pending (${pendingCount()})`}
                  </span>
                  <span class="seg-btn" style={{ padding: '4px 11px', 'font-size': '12px' }}>
                    {isZh() ? '已处理审计' : 'Handled'}
                  </span>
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
                                    : item.group === 'suggest'
                                      ? 'tag-pill--info'
                                      : ''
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
                                  : item.group === 'suggest'
                                    ? isZh()
                                      ? '建议'
                                      : 'Suggestion'
                                    : isZh()
                                      ? '未读回复'
                                      : 'Unread reply'}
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
                                : item.group === 'unread'
                                  ? isZh()
                                    ? '标为已读'
                                    : 'Mark read'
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
          <Show when={mode() !== 'inbox' && mode() !== 'project'}>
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
                <span class="inspector-k">{isZh() ? '智能路由' : 'Smart route'}</span>
                <span class="inspector-v">{isZh() ? '10% 配额水位保护' : '10% quota reserve'}</span>
              </div>
              <div class="inspector-row">
                <span class="inspector-k">{isZh() ? '权限策略' : 'Policy'}</span>
                <span class="inspector-v">{isZh() ? '工作区自动 · 沙箱' : 'Workspace Auto'}</span>
              </div>
              <div class="inspector-row">
                <span class="inspector-k">{isZh() ? '子代理槽位' : 'Subagents'}</span>
                <span class="inspector-v">{isZh() ? '最多 6 路隔离' : 'Up to 6 ephemeral'}</span>
              </div>
              <div class="inspector-row">
                <span class="inspector-k">{isZh() ? '应用与技能' : 'Apps & Skills'}</span>
                <span class="inspector-v">3 MCP · 6 Skills</span>
              </div>
              <div class="inspector-row">
                <span class="inspector-k">{isZh() ? '移动协同' : 'Paired Mobile'}</span>
                <span class="inspector-v" style={{ display: 'inline-flex', 'align-items': 'center', gap: '6px' }}>
                  <span class="conn-dot conn-dot--lan" />
                  mDNS 4ms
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

      {/* Paired iPhone Live Floating Card with Dynamic Island Live Activity */}
      <div class="hero-phone-float">
        <div class="phone-dynamic-island">
          <span class="phone-di-dot" />
          <span class="phone-di-label">
            {mode() === 'flow'
              ? isZh()
                ? '简报 4/5'
                : 'Digest 4/5'
              : mode() === 'project'
                ? isZh()
                  ? '项目已同步'
                  : 'Project Live'
                : isZh()
                  ? '图谱架构师'
                  : 'Atlas Live'}
          </span>
          <span class="phone-di-wave" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
        </div>
        <div class="phone-conn-bar">
          <span style={{ display: 'inline-flex', 'align-items': 'center', gap: '6px' }}>
            <span class="conn-dot conn-dot--lan" />
            <span>{isZh() ? 'mDNS 局域网直连' : 'LAN · mDNS'}</span>
          </span>
          <span style={{ color: 'var(--muted)' }}>{isZh() ? '灵动岛实时活动' : 'Live Activity'}</span>
        </div>
        <div class="phone-msg">
          {mode() === 'project'
            ? isZh()
              ? '手机与 iPad 可直接轻编辑项目内 Markdown/CSV，并查看定时任务健康状态。'
              : 'Browse & light-edit Project Markdown/CSV over E2EE from iPhone, iPad, or Android.'
            : mode() === 'flow'
              ? isZh()
                ? '晨间情报简报已完成第 4/5 步，锁屏实时更新进度并支持一键审批。'
                : 'Morning Digest at step 4/5 on your Lock Screen — tap to approve or inspect.'
              : isZh()
                ? 'iOS 灵动岛与 Android 实时更新同步状态，并支持手机端远程更新电脑宿主。'
                : 'Live on Dynamic Island & Android Live Updates — even update your desktop host remotely.'}
        </div>
        <div class="phone-pill-row">
          <span>{isZh() ? '审批' : 'Approve'}</span>
          <span>{isZh() ? '项目' : 'Projects'}</span>
          <span>{isZh() ? '远程更新' : 'Host OTA'}</span>
        </div>
      </div>
    </div>
  );
}
