import { For, Show, createMemo, createSignal } from 'solid-js';
import { COPY, type Lang } from '../../data/copy';
import { CheckIcon, GlobeIcon, LockIcon, SearchIcon, TerminalIcon, UndoIcon } from '../Icons';

interface Props {
  lang: Lang;
}

export default function CraftBento(props: Props) {
  const c = () => COPY[props.lang].s4;
  const isZh = () => props.lang === 'zh';

  // Cell 1: Unified Inbox (Pending: Your call / Needs a fix / Suggestions / Unread replies)
  const [focusIdx, setFocusIdx] = createSignal(0);
  const [safeDone, setSafeDone] = createSignal(false);
  const [approved, setApproved] = createSignal(false);

  // Cell 2: Ambient Desktop (Top Status Island / ⌘⇧Space Mini Dock / ⌘K & SVG Usage)
  const [desktopTab, setDesktopTab] = createSignal<'island' | 'dock' | 'cmdk'>('island');
  const [islandOpen, setIslandOpen] = createSignal(true);
  const [query, setQuery] = createSignal('');
  const cmdItems = () => [
    {
      label: isZh() ? '个人微信通道 · 扫码绑定' : 'Personal WeChat · QR setup',
      keys: 'weixin wechat 微信 通道 channel',
      tag: isZh() ? '设置 → 通道' : 'Settings → Channels',
    },
    {
      label: isZh() ? '顶部状态岛 · 聚焦静默开关' : 'Top Status Island · Quiet on focused route',
      keys: 'island 状态岛 悬浮 shortcut 快捷键',
      tag: isZh() ? '设置 → 通用' : 'Settings → General',
    },
    {
      label: isZh() ? '智能路由 · 配额保留水位 10%' : 'Smart Routing · 10% quota reserve floor',
      keys: 'moxing model route reserve 智能路由 配额 模型',
      tag: isZh() ? '设置 → 模型' : 'Settings → Models',
    },
    {
      label: isZh() ? '家庭共享 · 成员 ACL 与项目授权' : 'Family Sharing · Principal ACL & Projects',
      keys: 'jiating family acl project 家庭 项目 共享 权限',
      tag: isZh() ? '设置 → 远程与手机' : 'Settings → Remote',
    },
  ];
  const filteredCmds = createMemo(() => {
    const q = query().trim().toLowerCase();
    if (!q) return cmdItems().slice(0, 3);
    return cmdItems().filter((i) => i.label.toLowerCase().includes(q) || i.keys.includes(q));
  });

  // Cell 3: Auto-Save Memory, Read Receipts & Auto Skill Learning
  const [essentialKb, setEssentialKb] = createSignal(6.8);
  const [overflowCount, setOverflowCount] = createSignal(1);
  const [batchUndone, setBatchUndone] = createSignal(false);
  const [receiptOpen, setReceiptOpen] = createSignal(false);

  function addMemoryEntry() {
    if (essentialKb() >= 7.6) {
      setOverflowCount((n) => n + 1);
      setEssentialKb(7.4);
    } else {
      setEssentialKb((kb) => Number((kb + 0.9).toFixed(1)));
    }
  }

  // Cell 4: Integrated Workbench & Open Extensibility (5 tabs)
  const [extTab, setExtTab] = createSignal<'browser' | 'terminal' | 'vault' | 'a2ui' | 'cua'>('browser');
  const [browserDetached, setBrowserDetached] = createSignal(false);
  const [seats, setSeats] = createSignal(4);
  const cloudCost = () => seats() * 25;

  return (
    <div class="bento-grid">
      {/* Cell 1: Unified Inbox (Wide) */}
      <article class="card spotlight-card bento-cell bento-cell--wide">
        <div>
          <h3>{c().inboxTitle}</h3>
          <p class="bento-cell__desc">{c().inboxDesc}</p>
        </div>

        <div class="inbox-list">
          <div
            class={`inbox-row ${focusIdx() === 0 ? 'is-focused' : ''} ${approved() ? 'is-settling' : ''}`}
            onClick={() => setFocusIdx(0)}
          >
            <div>
              <span class="tag-pill tag-pill--warning" style={{ 'margin-bottom': '4px' }}>
                {isZh() ? '等你决定 · 强制单审' : 'Your call · Individual review'}
              </span>
              <div class="inbox-row__title">
                {isZh() ? '运行 pnpm db:migrate（生产配置只读核验）' : 'Run pnpm test:e2e against staging fixture'}
              </div>
            </div>
            <button
              type="button"
              class="mini-btn mini-btn--primary"
              onClick={(e) => {
                e.stopPropagation();
                setApproved(!approved());
              }}
            >
              <Show when={approved()} fallback={<span>{isZh() ? '批准' : 'Approve'}</span>}>
                <CheckIcon size={12} />
                <span>{isZh() ? '已处理' : 'Done'}</span>
              </Show>
            </button>
          </div>

          <div
            class={`inbox-row ${focusIdx() === 1 ? 'is-focused' : ''} ${safeDone() ? 'is-settling' : ''}`}
            onClick={() => setFocusIdx(1)}
          >
            <div>
              <span class="tag-pill tag-pill--info" style={{ 'margin-bottom': '4px' }}>
                {isZh() ? '建议 + 未读回复 · 批量已读 + 5s 撤销' : 'Suggestions & Unread · Batch + 5s Undo'}
              </span>
              <div class="inbox-row__title">
                {isZh()
                  ? '2 条定时巡检未读回复 + 1 条自动提炼技能建议'
                  : '2 unread schedule replies + 1 drafted Skill refinement'}
              </div>
            </div>
            <button
              type="button"
              class="mini-btn"
              onClick={(e) => {
                e.stopPropagation();
                setSafeDone(!safeDone());
              }}
            >
              <Show when={safeDone()} fallback={<span>{isZh() ? '全部已读 / 归档' : 'Mark all read'}</span>}>
                <UndoIcon size={12} />
                <span>{isZh() ? '撤销 ⌘Z' : 'Undo ⌘Z'}</span>
              </Show>
            </button>
          </div>
        </div>
      </article>

      {/* Cell 2: Top Status Island, Floating Mini Dock & ⌘K Console (Narrow) */}
      <article class="card spotlight-card bento-cell bento-cell--narrow">
        <div>
          <h3>{c().desktopTitle}</h3>
          <p class="bento-cell__desc">{c().desktopDesc}</p>
        </div>

        <div class="chip-row">
          <button
            type="button"
            class={`preset-chip ${desktopTab() === 'island' ? 'is-active' : ''}`}
            onClick={() => setDesktopTab('island')}
          >
            {isZh() ? '状态岛' : 'Status Island'}
          </button>
          <button
            type="button"
            class={`preset-chip ${desktopTab() === 'dock' ? 'is-active' : ''}`}
            onClick={() => setDesktopTab('dock')}
          >
            ⌘⇧Space
          </button>
          <button
            type="button"
            class={`preset-chip ${desktopTab() === 'cmdk' ? 'is-active' : ''}`}
            onClick={() => setDesktopTab('cmdk')}
          >
            ⌘K & Usage
          </button>
        </div>

        <Show when={desktopTab() === 'island'}>
          <div class="bento-island-demo">
            <button
              type="button"
              class={`status-island-pill ${islandOpen() ? 'is-open' : ''}`}
              onClick={() => setIslandOpen(!islandOpen())}
              style={{ width: '100%', 'justify-content': 'space-between' }}
            >
              <span style={{ display: 'inline-flex', 'align-items': 'center', gap: '7px', 'min-width': 0 }}>
                <span class="tidekin tidekin--cobalt" style={{ width: '18px', height: '18px', 'font-size': '9.5px' }}>
                  A
                </span>
                <span class="status-island-pill__name">{isZh() ? '图谱架构师' : 'Atlas Architect'}</span>
                <span class="status-island-pill__activity">{isZh() ? '运行单测中' : 'Running unit tests'}</span>
              </span>
              <span class="status-island-pill__time">0:18</span>
            </button>

            <Show when={islandOpen()}>
              <div class="blueprint-preview" style={{ padding: '12px 14px', gap: '6px' }}>
                <div
                  style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', gap: '8px' }}
                >
                  <span style={{ 'font-size': '12px', 'font-weight': 600 }}>
                    {isZh() ? '点击展开详情面板（非误触悬停）' : 'Click-to-expand detail panel'}
                  </span>
                  <span class="tag-pill tag-pill--success">{isZh() ? '3.5s 完成回执' : '3.5s receipt'}</span>
                </div>
                <div style={{ 'font-size': '12px', color: 'var(--text-secondary)' }}>
                  {isZh()
                    ? '低/中风险可原地审批或中止运行；高危审批强制跳回主窗口；聚焦本会话自动静默。'
                    : 'Stop runs or approve low/medium actions inline; high-risk routes to main window; auto-quiet when already focused.'}
                </div>
              </div>
            </Show>
          </div>
        </Show>

        <Show when={desktopTab() === 'dock'}>
          <div class="blueprint-preview" style={{ padding: '14px', gap: '8px' }}>
            <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center' }}>
              <strong style={{ 'font-size': '13px' }}>{isZh() ? '全局悬浮迷你坞' : 'Floating Quick Mini Dock'}</strong>
              <span class="tag-pill tag-pill--accent">⌘⇧Space</span>
            </div>
            <p style={{ margin: 0, 'font-size': '12.5px', color: 'var(--text-secondary)' }}>
              {isZh()
                ? '在任意前台应用按下快捷键即在当前屏幕唤起：切换助手、发送文字或粘贴截图、回看近 20 条消息，按 Esc 瞬返原应用焦点。'
                : 'Summon on the active display from any app: switch BOTs, send text or pasted images, skim the latest 20 messages, and press Esc to restore focus.'}
            </p>
          </div>
        </Show>

        <Show when={desktopTab() === 'cmdk'}>
          <div class="cmdk-box">
            <div class="cmdk-input-row">
              <SearchIcon size={14} />
              <input
                type="text"
                aria-label="Command palette search"
                placeholder={isZh() ? '试试输入 weixin / 状态岛 / 配额…' : 'Try typing wechat, island, reserve…'}
                value={query()}
                onInput={(e) => setQuery(e.currentTarget.value)}
              />
              <span class="tag-pill">⌘K</span>
            </div>
            <div class="cmdk-results">
              <For each={filteredCmds()}>
                {(item) => (
                  <button type="button" class="cmdk-item" onClick={() => setQuery(item.label.slice(0, 6))}>
                    <span style={{ 'font-weight': 500 }}>{item.label}</span>
                    <span style={{ 'font-size': '11px', color: 'var(--muted)' }}>{item.tag}</span>
                  </button>
                )}
              </For>
            </div>
          </div>
        </Show>
      </article>

      {/* Cell 3: Auto-Save Memory, Read Receipts & Skill Learning (Narrow) */}
      <article class="card spotlight-card bento-cell bento-cell--narrow">
        <div>
          <h3>{c().memoryTitle}</h3>
          <p class="bento-cell__desc">{c().memoryDesc}</p>
        </div>

        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
          <div style={{ display: 'flex', 'justify-content': 'space-between', 'font-size': '12.5px' }}>
            <strong>{isZh() ? '常驻 Essential 水位' : 'Always-on Essential'}</strong>
            <span style={{ 'font-family': 'var(--font-mono)' }}>{essentialKb().toFixed(1)} / 8.0 KB</span>
          </div>
          <div class="memory-bar">
            <div class="memory-bar__fill" style={{ width: `${Math.min(100, (essentialKb() / 8) * 100)}%` }} />
          </div>

          <button
            type="button"
            class="mini-btn"
            style={{ 'justify-content': 'space-between', width: '100%' }}
            onClick={() => setReceiptOpen(!receiptOpen())}
          >
            <span>{isZh() ? '▸ 回复内联回执：已引用 3 条记忆' : '▸ Inline receipt: Referenced 3 memories'}</span>
            <span style={{ 'font-size': '11px', color: 'var(--muted)' }}>{receiptOpen() ? '−' : '+'}</span>
          </button>

          <Show when={receiptOpen()}>
            <div
              style={{
                'font-size': '12px',
                color: 'var(--text-secondary)',
                'padding-left': '8px',
                'border-left': '1.5px solid var(--action)',
              }}
            >
              {isZh()
                ? '可原地编辑、暂停或删除引用记忆；共享访客会话自动剥离。空闲 15 分钟后自动汇总技能改进草案至收件箱。'
                : 'Inspect, edit, pause, or delete memories in place (strictly stripped for guests). Idle flush drafts Skill refinements into Inbox.'}
            </div>
          </Show>

          <div class="chip-row">
            <span class="tag-pill tag-pill--success">{isZh() ? '高置信自动落盘' : 'Auto-save'}</span>
            <span class="tag-pill">
              {isZh() ? `溢流归档: ${overflowCount()} 条` : `Overflowed: ${overflowCount()}`}
            </span>
          </div>
          <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap', 'margin-top': '2px' }}>
            <button type="button" class="mini-btn" onClick={addMemoryEntry}>
              {isZh() ? '+ 测试满额溢流' : '+ Test overflow'}
            </button>
            <button type="button" class="mini-btn mini-btn--primary" onClick={() => setBatchUndone(!batchUndone())}>
              <UndoIcon size={12} />
              <span>
                {batchUndone()
                  ? isZh()
                    ? '已整批复原'
                    : 'Batch restored'
                  : isZh()
                    ? '整批撤销自动整理'
                    : 'Undo batch'}
              </span>
            </button>
          </div>
        </div>
      </article>

      {/* Cell 4: Integrated Workbench & Open Extensibility (Wide) */}
      <article class="card spotlight-card bento-cell bento-cell--wide">
        <div>
          <h3>{c().extTitle}</h3>
          <p class="bento-cell__desc">{c().extDesc}</p>
        </div>

        <div class="chip-row">
          <button
            type="button"
            class={`preset-chip ${extTab() === 'browser' ? 'is-active' : ''}`}
            onClick={() => setExtTab('browser')}
          >
            {isZh() ? '分屏内嵌浏览器' : 'Split Browser Dock'}
          </button>
          <button
            type="button"
            class={`preset-chip ${extTab() === 'terminal' ? 'is-active' : ''}`}
            onClick={() => setExtTab('terminal')}
          >
            {isZh() ? 'PTY 终端与后台服务' : 'PTY & Dev Servers'}
          </button>
          <button
            type="button"
            class={`preset-chip ${extTab() === 'vault' ? 'is-active' : ''}`}
            onClick={() => setExtTab('vault')}
          >
            {isZh() ? '零触碰 Vault & MCP' : 'Zero-Touch Vault & MCP'}
          </button>
          <button
            type="button"
            class={`preset-chip ${extTab() === 'a2ui' ? 'is-active' : ''}`}
            onClick={() => setExtTab('a2ui')}
          >
            Google A2UI v0.9
          </button>
          <button
            type="button"
            class={`preset-chip ${extTab() === 'cua' ? 'is-active' : ''}`}
            onClick={() => setExtTab('cua')}
          >
            macOS CUA
          </button>
        </div>

        <div class="blueprint-preview">
          <Show when={extTab() === 'browser'}>
            <div
              style={{
                display: 'flex',
                'justify-content': 'space-between',
                'align-items': 'center',
                gap: '10px',
                'flex-wrap': 'wrap',
              }}
            >
              <strong style={{ 'font-size': '13.5px', display: 'inline-flex', 'align-items': 'center', gap: '6px' }}>
                <GlobeIcon size={14} />
                {browserDetached()
                  ? isZh()
                    ? '已无损弹出至独立窗口（页面与 CDP 会话不断开）'
                    : 'Detached to standalone window (zero reload, live CDP kept)'
                  : isZh()
                    ? '主窗口右侧可调分屏停靠 · 一键人工接管'
                    : 'Resizable Main-Window Split Dock · One-Click Human Takeover'}
              </strong>
              <button type="button" class="mini-btn" onClick={() => setBrowserDetached(!browserDetached())}>
                {browserDetached()
                  ? isZh()
                    ? '重新停靠主窗口'
                    : 'Re-dock to window'
                  : isZh()
                    ? '无损独立弹出'
                    : 'Detach live'}
              </button>
            </div>
            <p style={{ margin: 0, 'font-size': '13px', color: 'var(--text-secondary)' }}>
              {isZh()
                ? '持久化命名 Profile 与本机 Cookie 导入；遇登录墙或验证码一键人工接管，或直接用加密 Vault 自动填密，绝不在聊天框索要密码。'
                : 'Persistent named profiles with cookie import; toggle Human Takeover on login walls/CAPTCHAs or fill saved Vault credentials without ever pasting passwords into chat.'}
            </p>
          </Show>

          <Show when={extTab() === 'terminal'}>
            <div
              style={{
                display: 'flex',
                'justify-content': 'space-between',
                'align-items': 'center',
                gap: '10px',
                'flex-wrap': 'wrap',
              }}
            >
              <strong style={{ 'font-size': '13.5px', display: 'inline-flex', 'align-items': 'center', gap: '6px' }}>
                <TerminalIcon size={14} />
                {isZh()
                  ? '后台服务状态胶囊 × 独立用户 PTY 终端（⌘`）'
                  : 'Background Services Collar × Isolated User PTY (⌘`)'}
              </strong>
              <span class="tag-pill tag-pill--accent">http://localhost:4321 ↗</span>
            </div>
            <p style={{ margin: 0, 'font-size': '13px', color: 'var(--text-secondary)' }}>
              {isZh()
                ? 'AI 启动的开发服务常驻输入框上方胶囊，展示实时耗时、尾日志、停止按钮与本地预览链接（直开分屏浏览器）；桌面端亦内置与 AI 工具严格隔离的交互式 PTY 终端。'
                : 'Long-lived dev servers dock in the composer collar with live elapsed time, tail logs, Stop controls, and clickable local URLs that open straight in the Split Browser — alongside a strictly user-only PTY terminal.'}
            </p>
          </Show>

          <Show when={extTab() === 'vault'}>
            <div
              style={{
                display: 'flex',
                'justify-content': 'space-between',
                'align-items': 'center',
                gap: '10px',
                'flex-wrap': 'wrap',
              }}
            >
              <strong style={{ 'font-size': '13.5px', display: 'inline-flex', 'align-items': 'center', gap: '6px' }}>
                <LockIcon size={14} />
                {isZh()
                  ? '零触碰加密保险库（Vault）× Opt-out MCP Apps'
                  : 'Zero-Touch Encrypted Vault × Opt-out MCP Apps'}
              </strong>
              <span class="tag-pill tag-pill--success">{isZh() ? '仅内存注入 · 零落盘' : 'In-memory only'}</span>
            </div>
            <p style={{ margin: 0, 'font-size': '13px', color: 'var(--text-secondary)' }}>
              {isZh()
                ? '缺少 API Key 或密码时弹出受控加密保存卡（request_secret_handoff），通过 vaultHeaders / vaultEnv 仅在内存使用；公网 HTTP MCP 一键审批接入，支持 MCP Apps（ui://）视图。'
                : 'Missing keys open a secure Vault handoff card consumed in-memory via vaultHeaders / vaultEnv — never pasted in chat. One-click public HTTP MCP setup plus native MCP Apps (ui://).'}
            </p>
          </Show>

          <Show when={extTab() === 'a2ui'}>
            <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', gap: '12px' }}>
              <strong style={{ 'font-size': '13.5px' }}>
                {isZh() ? 'A2UI 对话内交互卡片 · 家庭共享成本试算' : 'Interactive A2UI Card · Family Seat Estimator'}
              </strong>
              <span class="tag-pill tag-pill--success">
                {isZh() ? '纯净提交胶囊 · 零 JSON 泄漏' : 'Clean human pills · Zero JSON'}
              </span>
            </div>
            <label style={{ display: 'flex', 'align-items': 'center', gap: '12px', 'font-size': '13px' }}>
              <span>{isZh() ? `家庭成员数：${seats()} 人` : `Household members: ${seats()}`}</span>
              <input
                type="range"
                min="1"
                max="6"
                value={seats()}
                onInput={(e) => setSeats(Number(e.currentTarget.value))}
                style={{ flex: 1, 'accent-color': 'var(--action)' }}
              />
            </label>
            <div style={{ display: 'flex', gap: '16px', 'font-size': '13px', 'flex-wrap': 'wrap' }}>
              <span>
                {isZh() ? '典型云端按席位：' : 'Typical per-seat cloud: '}
                <strong style={{ color: 'var(--muted)' }}>${cloudCost()}/mo</strong>
              </span>
              <span>
                {isZh() ? '搭把手一台电脑共享：' : 'TideHand 1-desktop share: '}
                <strong style={{ color: 'var(--status-success)' }}>
                  {isZh() ? '$0 额外席位费' : '$0 extra seats'}
                </strong>
              </span>
            </div>
          </Show>

          <Show when={extTab() === 'cua'}>
            <strong style={{ 'font-size': '13.5px' }}>
              {isZh()
                ? 'macOS 辅助功能优先操控 · 零底线敏感应用保护'
                : 'Accessibility-First macOS CUA · Zero-Floor Protection'}
            </strong>
            <p style={{ margin: 0, 'font-size': '13px', color: 'var(--text-secondary)' }}>
              {isZh()
                ? '默认关闭且按需开启，支持一次性只读截屏（capture_screen）；系统钥匙串、密码管理器与系统设置受强保护，家庭共享成员设备永久禁用。'
                : 'Opt-in at machine scope with lightweight read-only capture_screen; macOS Keychains, password managers, and System Settings stay guarded, and non-owner devices never access CUA.'}
            </p>
          </Show>
        </div>
      </article>
    </div>
  );
}
