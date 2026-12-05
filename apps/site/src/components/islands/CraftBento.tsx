import { For, Show, createMemo, createSignal } from 'solid-js';
import { COPY, type Lang } from '../../data/copy';
import { CheckIcon, SearchIcon, UndoIcon } from '../Icons';

interface Props {
  lang: Lang;
}

export default function CraftBento(props: Props) {
  const c = () => COPY[props.lang].s4;
  const isZh = () => props.lang === 'zh';

  // Cell 1: Inbox Keyboard + Batch Triage
  const [focusIdx, setFocusIdx] = createSignal(0);
  const [safeDone, setSafeDone] = createSignal(false);
  const [approved, setApproved] = createSignal(false);

  // Cell 2: ⌘K Search + Batch Model Switch
  const [query, setQuery] = createSignal('');
  const [batchSwitched, setBatchSwitched] = createSignal(false);
  const cmdItems = () => [
    {
      label: isZh() ? '个人微信通道 · 扫码绑定' : 'Personal WeChat · QR setup',
      keys: 'weixin wechat 微信 通道 channel',
      tag: isZh() ? '设置 → 通道' : 'Settings → Channels',
    },
    {
      label: isZh() ? '外观与 7 款 Clasp Tide 图标' : 'Appearance & 7 Clasp Tide icons',
      keys: 'zhuti theme appearance 外观 主题 图标',
      tag: isZh() ? '设置 → 外观' : 'Settings → Appearance',
    },
    {
      label: isZh() ? '智能路由 · 默认模型与限流回退' : 'Smart Routing & quota failover',
      keys: 'moxing model route 智能路由 模型 claude',
      tag: isZh() ? '设置 → 模型' : 'Settings → Models',
    },
    {
      label: isZh() ? '家庭共享 · 成员 ACL 与预算上限' : 'Family Sharing · Principal ACL & budgets',
      keys: 'jiating family acl 家庭 共享 权限',
      tag: isZh() ? '设置 → 远程与手机' : 'Settings → Remote',
    },
  ];
  const filteredCmds = createMemo(() => {
    const q = query().trim().toLowerCase();
    if (!q) return cmdItems().slice(0, 3);
    return cmdItems().filter((i) => i.label.toLowerCase().includes(q) || i.keys.includes(q));
  });

  // Cell 3: Self-Maintaining Memory Overflow & Batch Undo
  const [essentialKb, setEssentialKb] = createSignal(6.8);
  const [overflowCount, setOverflowCount] = createSignal(1);
  const [batchUndone, setBatchUndone] = createSignal(false);

  function addMemoryEntry() {
    if (essentialKb() >= 7.6) {
      setOverflowCount((n) => n + 1);
      setEssentialKb(7.4);
    } else {
      setEssentialKb((kb) => Number((kb + 0.9).toFixed(1)));
    }
  }

  // Cell 4: Open Extensibility Tabs + Live A2UI Calculator
  const [extTab, setExtTab] = createSignal<'a2ui' | 'mcp' | 'browser' | 'cua'>('a2ui');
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
                {isZh() ? '建议 · 支持批处理 + 5s 撤销' : 'Suggestions · Batch + 5s Undo'}
              </span>
              <div class="inbox-row__title">
                {isZh() ? '3 条夜间巡检摘要 + 2 条待审记忆候选' : '3 morning check-ins + 2 memory candidates'}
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
              <Show when={safeDone()} fallback={<span>{isZh() ? '批量归档' : 'Batch archive'}</span>}>
                <UndoIcon size={12} />
                <span>{isZh() ? '撤销 ⌘Z' : 'Undo ⌘Z'}</span>
              </Show>
            </button>
          </div>
        </div>
      </article>

      {/* Cell 2: Settings Overview & ⌘K (Narrow) */}
      <article class="card spotlight-card bento-cell bento-cell--narrow">
        <div>
          <h3>{c().settingsTitle}</h3>
          <p class="bento-cell__desc">{c().settingsDesc}</p>
        </div>

        <div class="cmdk-box">
          <div class="cmdk-input-row">
            <SearchIcon size={14} />
            <input
              type="text"
              aria-label="Command palette search"
              placeholder={isZh() ? '试试输入 weixin / 主题 / 家庭…' : 'Try typing wechat, theme, family…'}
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

        <div style={{ display: 'flex', 'align-items': 'center', 'justify-content': 'space-between', gap: '8px' }}>
          <button type="button" class="mini-btn mini-btn--primary" onClick={() => setBatchSwitched(!batchSwitched())}>
            <Show
              when={batchSwitched()}
              fallback={<span>{isZh() ? '一键批量切 4 个 BOT 模型' : 'Batch switch 4 BOTs → Claude 4.5'}</span>}
            >
              <CheckIcon size={12} />
              <span>{isZh() ? '已切 4/4（可撤销）' : 'Switched 4/4 · Undo'}</span>
            </Show>
          </button>
          <span style={{ 'font-size': '11.5px', color: 'var(--muted)' }}>
            {isZh() ? '支持中英文与拼音' : 'Bilingual + Pinyin'}
          </span>
        </div>
      </article>

      {/* Cell 3: Self-Maintaining Memory (Narrow) */}
      <article class="card spotlight-card bento-cell bento-cell--narrow">
        <div>
          <h3>{c().memoryTitle}</h3>
          <p class="bento-cell__desc">{c().memoryDesc}</p>
        </div>

        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
          <div style={{ display: 'flex', 'justify-content': 'space-between', 'font-size': '12.5px' }}>
            <strong>{isZh() ? '常驻 Essential 预算' : 'Always-on Essential'}</strong>
            <span style={{ 'font-family': 'var(--font-mono)' }}>{essentialKb().toFixed(1)} / 8.0 KB</span>
          </div>
          <div class="memory-bar">
            <div class="memory-bar__fill" style={{ width: `${Math.min(100, (essentialKb() / 8) * 100)}%` }} />
          </div>
          <div class="chip-row">
            <span class="tag-pill tag-pill--accent">{isZh() ? '固定 Pinned 受保护' : 'Pinned protected'}</span>
            <span class="tag-pill">
              {isZh() ? `自动溢流归档: ${overflowCount()} 条` : `Auto-overflowed: ${overflowCount()}`}
            </span>
            <span class="tag-pill tag-pill--success">{isZh() ? '前缀缓存冻结' : 'Prefix cache frozen'}</span>
          </div>
          <div style={{ display: 'flex', gap: '8px', 'flex-wrap': 'wrap', 'margin-top': '4px' }}>
            <button type="button" class="mini-btn" onClick={addMemoryEntry}>
              {isZh() ? '+ 写入新记忆（触发自动溢流）' : '+ Add memory (test overflow)'}
            </button>
            <button type="button" class="mini-btn mini-btn--primary" onClick={() => setBatchUndone(!batchUndone())}>
              <UndoIcon size={12} />
              <span>
                {batchUndone()
                  ? isZh()
                    ? '已整批复原'
                    : 'Batch restored'
                  : isZh()
                    ? '整批撤销昨晚整理'
                    : 'Undo curation batch'}
              </span>
            </button>
          </div>
        </div>
      </article>

      {/* Cell 4: Open Extensibility (Wide) */}
      <article class="card spotlight-card bento-cell bento-cell--wide">
        <div>
          <h3>{c().extTitle}</h3>
          <p class="bento-cell__desc">{c().extDesc}</p>
        </div>

        <div class="chip-row">
          <button
            type="button"
            class={`preset-chip ${extTab() === 'a2ui' ? 'is-active' : ''}`}
            onClick={() => setExtTab('a2ui')}
          >
            Google A2UI v0.9
          </button>
          <button
            type="button"
            class={`preset-chip ${extTab() === 'mcp' ? 'is-active' : ''}`}
            onClick={() => setExtTab('mcp')}
          >
            MCP & MCP Apps
          </button>
          <button
            type="button"
            class={`preset-chip ${extTab() === 'browser' ? 'is-active' : ''}`}
            onClick={() => setExtTab('browser')}
          >
            {isZh() ? '隔离内嵌浏览器' : 'Isolated Browser'}
          </button>
          <button
            type="button"
            class={`preset-chip ${extTab() === 'cua' ? 'is-active' : ''}`}
            onClick={() => setExtTab('cua')}
          >
            macOS Computer Use
          </button>
        </div>

        <div class="blueprint-preview">
          <Show when={extTab() === 'a2ui'}>
            <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', gap: '12px' }}>
              <strong style={{ 'font-size': '13.5px' }}>
                {isZh() ? 'A2UI 对话内交互卡片 · 家庭共享成本试算' : 'Interactive A2UI Card · Family Seat Estimator'}
              </strong>
              <span class="tag-pill tag-pill--success">{isZh() ? '零 Token 实时重算' : '0-token live calc'}</span>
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

          <Show when={extTab() === 'mcp'}>
            <strong style={{ 'font-size': '13.5px' }}>
              {isZh()
                ? 'Opt-out 零繁琐配置 · 内置进程内 Streamable HTTP MCP'
                : 'Opt-out MCP & In-Process Streamable HTTP'}
            </strong>
            <p style={{ margin: 0, 'font-size': '13px', color: 'var(--text-secondary)' }}>
              {isZh()
                ? '启用即对全部 BOT 生效，超出工具预算时自动按需延迟展开 Schema；原生支持官方 MCP Apps（ui://）交互视图。'
                : 'Enabled servers work across BOTs by default with lazy schema expansion when tool budgets grow, plus native MCP Apps (ui://) views.'}
            </p>
          </Show>

          <Show when={extTab() === 'browser'}>
            <strong style={{ 'font-size': '13.5px' }}>
              {isZh()
                ? '每 BOT 独立浏览器 Profile · 一键人工接管'
                : 'Per-BOT Isolated Browser · Instant Human Takeover'}
            </strong>
            <p style={{ margin: 0, 'font-size': '13px', color: 'var(--text-secondary)' }}>
              {isZh()
                ? '支持导入本机浏览器 Cookie，遇到登录墙、验证码或支付页时自动挂起至收件箱，由你接管完成后继续运行。'
                : 'Import existing cookies cleanly; when a login wall or CAPTCHA appears, the run pauses in Inbox so you can take over and resume.'}
            </p>
          </Show>

          <Show when={extTab() === 'cua'}>
            <strong style={{ 'font-size': '13.5px' }}>
              {isZh()
                ? 'macOS 辅助功能优先操控 · 敏感应用黑名单保护'
                : 'Accessibility-First macOS CUA · Sensitive App Denylist'}
            </strong>
            <p style={{ margin: 0, 'font-size': '13px', color: 'var(--text-secondary)' }}>
              {isZh()
                ? '仅在显式授权下操作指定本机应用，默认屏蔽密码管理器、系统设置与银行类窗口，家庭共享非主人设备永久禁用。'
                : 'Operates authorized local apps only, automatically blocking password managers and sensitive windows, and permanently disabled for non-owner family devices.'}
            </p>
          </Show>
        </div>
      </article>
    </div>
  );
}
