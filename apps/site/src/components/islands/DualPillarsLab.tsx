import { For, Show, createSignal } from 'solid-js';
import type { Lang } from '../../data/copy';
import { ArrowUpIcon, CheckIcon, ChevronDownIcon, FolderIcon, LockIcon } from '../Icons';

interface ReaderProps {
  lang: Lang;
}

export function ScrollableReaderLab(props: ReaderProps) {
  const isZh = () => props.lang === 'zh';
  const [activeIdx, setActiveIdx] = createSignal(0);
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [hoverTurn, setHoverTurn] = createSignal<number | null>(null);
  let viewportRef: HTMLDivElement | undefined;

  const chapters = () =>
    isZh()
      ? [
          {
            id: 'ch-1',
            title: '1. 编辑式无气泡长文、KaTeX 与 Mermaid',
            body: '面对万字架构评审与数学公式，助手正文、宽表格、本地零外联 KaTeX 数学排版与完整 Mermaid 图表直接呼吸在纯净画布上；支持多选消息导出 2× 主题长图 PNG，以及系统/本机神经语音朗读。',
          },
          {
            id: 'ch-2',
            title: '2. 超屏悬浮目录胶囊（H1–H4）与轮次轨',
            body: '短回复零干扰；当长回复滚过视口顶部，左上角自动浮现 30px 轻量目录胶囊秒跳章节，配合左缘轮次刻度轨悬停预览提问与摘要，长对话（>100 条）自动虚拟化丝滑滚动。',
          },
          {
            id: 'ch-3',
            title: '3. 动态临时子代理（Dynamic Subagents）',
            body: '遇到多维调研或代码审查，可一键派生 1–6 路临时专家子代理（researcher / reviewer / planner / worker），严格遵守最小权限单调收紧，执行完毕自动汇聚结果，不给侧边栏留一堆一次性 BOT。',
          },
          {
            id: 'ch-4',
            title: '4. 多 BOT 平等群聊与原子化 @ / 触发',
            body: '没有冗余特权总管层级。把不同领域助手拉进群聊，在光标处直接插入带图标的 @file、@dir、@skill、@flow 芯片，或一键用 / 唤起命令而不清空已输入草稿。',
          },
        ]
      : [
          {
            id: 'ch-1',
            title: '1. Editorial reading, local KaTeX & Mermaid',
            body: 'Prose, scrollable GFM tables, offline KaTeX math, and full on-demand Mermaid diagrams render directly on the canvas — paired with local/cloud Read Aloud TTS and themed 2× multi-message long-image PNG sharing.',
          },
          {
            id: 'ch-2',
            title: '2. Floating H1–H4 outline & turn rail',
            body: 'Invisible on short answers. Once a long reply scrolls past the fold, a 30px outline capsule anchors at top-left while the left-edge scrubber previews every turn — with virtualized scrolling for huge histories.',
          },
          {
            id: 'ch-3',
            title: '3. Ephemeral dynamic subagents (1–6 parallel)',
            body: 'Spawn temporary specialist subagents (researcher, reviewer, planner, worker) in isolated contexts with monotonic least-privilege tool profiles and dedicated model slots — zero persistent BOT clutter.',
          },
          {
            id: 'ch-4',
            title: '4. Flat multi-BOT groups & inline @ / chips',
            body: 'Every BOT is equal. Insert atomic inline @file, @dir, @skill, and @flow chips directly at the caret across Desktop and Mobile, or open / commands without wiping your current draft.',
          },
        ];

  const turns = () =>
    isZh()
      ? [
          { q: '对比本地 SQLite 与零触碰加密 Vault 的安全边界', a: '密钥仅在内存中注入，绝不落聊天记录…' },
          { q: '派 3 个只读子代理并行审查鉴权与迁移脚本', a: '3 路动态子代理完成核验，附收敛报告…' },
          { q: '把这套研究目录直接绑定为文件夹项目', a: '零侵入 .tidehand/ + immutableDirs 原件锁…' },
          { q: '将结论导出为 2× 暖石主题长图分享给团队', a: '已生成带双潮底栏的高清 PNG 长图…' },
        ]
      : [
          { q: 'Compare local SQLite vs Zero-Touch Vault', a: 'In-memory vaultEnv/vaultHeaders injection…' },
          { q: 'Spawn 3 read-only subagents to audit auth', a: '3 ephemeral subagents settled cleanly…' },
          { q: 'Bind this research directory as a Project', a: 'Zero-intrusion .tidehand/ + immutableDirs…' },
          { q: 'Export summary as a 2× themed long image', a: 'Generated crisp Stone PNG with Clasp Tide footer…' },
        ];

  function onScroll() {
    if (!viewportRef) return;
    const top = viewportRef.scrollTop;
    const els = viewportRef.querySelectorAll<HTMLElement>('[data-chapter]');
    let current = 0;
    els.forEach((el, idx) => {
      if (el.offsetTop - 72 <= top) current = idx;
    });
    setActiveIdx(current);
  }

  function jumpTo(idx: number) {
    setActiveIdx(idx);
    setMenuOpen(false);
    const el = viewportRef?.querySelector<HTMLElement>(`[data-chapter="${idx}"]`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  return (
    <div class="reader-shell">
      <div class="turn-rail" onMouseLeave={() => setHoverTurn(null)}>
        <For each={turns()}>
          {(_, idx) => (
            <button
              type="button"
              aria-label={`Turn ${idx() + 1}`}
              class={`turn-tick ${activeIdx() === idx() ? 'is-active' : ''}`}
              onMouseEnter={() => setHoverTurn(idx())}
              onClick={() => jumpTo(idx())}
            />
          )}
        </For>
        <Show when={hoverTurn() !== null}>
          <div class="turn-preview-pop">
            <div style={{ 'font-size': '11px', color: 'var(--accent)', 'font-weight': 600 }}>
              {isZh() ? `第 ${(hoverTurn() ?? 0) + 1} 轮` : `Turn ${(hoverTurn() ?? 0) + 1}`}
            </div>
            <div style={{ 'font-size': '12.5px', 'font-weight': 600, margin: '3px 0' }}>
              {turns()[hoverTurn() ?? 0].q}
            </div>
            <div style={{ 'font-size': '11.5px', color: 'var(--muted)' }}>{turns()[hoverTurn() ?? 0].a}</div>
          </div>
        </Show>
      </div>

      <div ref={viewportRef} class="reader-viewport" onScroll={onScroll}>
        <div class="reader-sticky-capsule">
          <div class="outline-capsule-wrap" style={{ 'margin-bottom': 0 }}>
            <button type="button" class="outline-capsule" onClick={() => setMenuOpen(!menuOpen())}>
              <ArrowUpIcon size={12} />
              <span>{chapters()[activeIdx()].title}</span>
              <ChevronDownIcon size={12} />
            </button>
            <Show when={menuOpen()}>
              <div class="outline-popover">
                <For each={chapters()}>
                  {(ch, idx) => (
                    <button
                      type="button"
                      class={activeIdx() === idx() ? 'is-active' : ''}
                      onClick={() => jumpTo(idx())}
                    >
                      {ch.title}
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </div>

        <div style={{ 'font-size': '11.5px', color: 'var(--muted)', 'margin-bottom': '14px' }}>
          {isZh()
            ? '↕ 在此框内滚动体验目录实时跟随，或悬停左侧刻度轨'
            : '↕ Scroll inside to test live outline sync, or hover the left rail'}
        </div>

        <For each={chapters()}>
          {(ch, idx) => (
            <div class="reader-section" data-chapter={idx()}>
              <h4>{ch.title}</h4>
              <p>{ch.body}</p>
            </div>
          )}
        </For>
      </div>
    </div>
  );
}

export function ProjectStudioLab(props: ReaderProps) {
  const isZh = () => props.lang === 'zh';
  const [activeFile, setActiveFile] = createSignal<'md' | 'csv' | 'pdf'>('md');
  const [chatLayout, setChatLayout] = createSignal<'split' | 'float'>('split');
  const [automationApproved, setAutomationApproved] = createSignal(false);

  return (
    <div class="project-studio-shell">
      <div class="project-studio-head">
        <div
          style={{
            display: 'inline-flex',
            'align-items': 'center',
            gap: '8px',
            'font-weight': 600,
            'font-size': '13.5px',
          }}
        >
          <FolderIcon size={15} />
          <span>~/Research/Q4-Portfolio</span>
          <span class="tag-pill tag-pill--success">.tidehand/</span>
        </div>
        <div class="seg-control" style={{ padding: '2px' }}>
          <button
            type="button"
            class={`seg-btn ${chatLayout() === 'split' ? 'is-active' : ''}`}
            style={{ padding: '4px 10px', 'font-size': '11.5px' }}
            onClick={() => setChatLayout('split')}
          >
            {isZh() ? '分屏对话' : 'Split Chat'}
          </button>
          <button
            type="button"
            class={`seg-btn ${chatLayout() === 'float' ? 'is-active' : ''}`}
            style={{ padding: '4px 10px', 'font-size': '11.5px' }}
            onClick={() => setChatLayout('float')}
          >
            {isZh() ? '悬浮对话' : 'Floating Chat'}
          </button>
        </div>
      </div>

      <div class={`project-studio-body ${chatLayout() === 'float' ? 'is-floating' : ''}`}>
        {/* Left Files Rail */}
        <div class="project-studio-rail">
          <div
            style={{ 'font-size': '11px', 'font-weight': 600, color: 'var(--muted)', 'text-transform': 'uppercase' }}
          >
            {isZh() ? '项目文件树' : 'Project Files'}
          </div>
          <button
            type="button"
            class={`hero-file-row ${activeFile() === 'md' ? 'is-active' : ''}`}
            onClick={() => setActiveFile('md')}
          >
            <span>thesis-2026.md</span>
            <span class="tag-pill">MD</span>
          </button>
          <button
            type="button"
            class={`hero-file-row ${activeFile() === 'csv' ? 'is-active' : ''}`}
            onClick={() => setActiveFile('csv')}
          >
            <span>holdings.csv</span>
            <span class="tag-pill">CSV</span>
          </button>
          <button
            type="button"
            class={`hero-file-row ${activeFile() === 'pdf' ? 'is-active' : ''}`}
            onClick={() => setActiveFile('pdf')}
          >
            <span>04-Research/10-K</span>
            <span class="tag-pill tag-pill--warning" style={{ padding: '2px 6px' }} title="immutableDirs">
              <LockIcon size={11} />
            </span>
          </button>

          <div class="project-auto-gate">
            <div style={{ 'font-size': '11px', color: 'var(--muted)', 'margin-bottom': '6px' }}>
              {isZh() ? '同步定时任务需 SHA-256 审批' : 'Synced schedule · SHA-256 gate'}
            </div>
            <button
              type="button"
              class={`mini-btn ${automationApproved() ? '' : 'mini-btn--primary'}`}
              style={{ width: '100%', 'justify-content': 'center' }}
              onClick={() => setAutomationApproved(!automationApproved())}
            >
              <Show
                when={automationApproved()}
                fallback={<span>{isZh() ? '批准每周复盘定时' : 'Approve weekly schedule'}</span>}
              >
                <CheckIcon size={12} />
                <span>{isZh() ? '已签名启用' : 'SHA-256 Approved'}</span>
              </Show>
            </button>
          </div>
        </div>

        {/* Center File Presentation */}
        <div class="project-studio-doc">
          <Show when={activeFile() === 'md'}>
            <div
              style={{
                display: 'flex',
                'justify-content': 'space-between',
                'align-items': 'center',
                gap: '8px',
                'flex-wrap': 'wrap',
              }}
            >
              <strong style={{ 'font-size': '13.5px' }}>thesis-2026.md</strong>
              <span class="tag-pill tag-pill--success">{isZh() ? '原地直编 · SHA-256' : 'SHA-256 lock'}</span>
            </div>
            <p style={{ margin: 0, 'font-size': '12.5px', color: 'var(--text-secondary)', 'line-height': 1.55 }}>
              {isZh()
                ? '直接在项目内编辑 Markdown 笔记并实时落盘，手机与 iPad 亦可通过 E2EE 轻编辑（≤ 1 MiB）且不暴露宿主机绝对路径。'
                : 'Edit Markdown directly inside the folder with SHA-256 conflict locking — and light-edit remotely up to 1 MiB from iPhone, iPad, or Android.'}
            </p>
            <div class="mini-code">
              {isZh()
                ? '# Q4 核心假设\n- 现金流覆盖率连续 4 季 > 1.8x\n- 下周复盘引自 @04-Research/10-K.notes.md'
                : '# Q4 Core Thesis\n- Free cash flow coverage > 1.8x for 4 quarters\n- Cross-checked against @04-Research/10-K.notes.md'}
            </div>
          </Show>

          <Show when={activeFile() === 'csv'}>
            <div
              style={{
                display: 'flex',
                'justify-content': 'space-between',
                'align-items': 'center',
                gap: '8px',
                'flex-wrap': 'wrap',
              }}
            >
              <strong style={{ 'font-size': '13.5px' }}>holdings.csv</strong>
              <span class="tag-pill">{isZh() ? '表格编辑' : 'Grid editor'}</span>
            </div>
            <div class="mini-code">
              {`Ticker   Weight   CostBasis   Status\nNVDA     18.5%    112.40      Hold\nMSFT     16.0%    408.10      Add\nSGOV     24.0%    100.32      Reserve`}
            </div>
          </Show>

          <Show when={activeFile() === 'pdf'}>
            <div
              style={{
                display: 'flex',
                'justify-content': 'space-between',
                'align-items': 'center',
                gap: '8px',
                'flex-wrap': 'wrap',
              }}
            >
              <strong style={{ 'font-size': '13.5px' }}>04-Research/10-K.pdf</strong>
              <span class="tag-pill tag-pill--warning">
                <LockIcon size={11} />
                immutableDirs
              </span>
            </div>
            <p style={{ margin: 0, 'font-size': '12.5px', color: 'var(--text-secondary)', 'line-height': 1.55 }}>
              {isZh()
                ? '原始财报所在目录已设为只读保护，AI 绝不会改动原始文件；审阅摘录自动生成同级 10-K.notes.md 伴读笔记并与左侧 PDF 并排对照。'
                : 'Protected by immutableDirs so AI never mutates original filings. Summaries write cleanly into sibling 10-K.notes.md beside the PDF viewer.'}
            </p>
            <div class="mini-code">
              {isZh()
                ? '[伴读笔记 10-K.notes.md] 已提取 3 项风险因子 · 同步至单写者项目共享记忆'
                : '[Companion 10-K.notes.md] Extracted 3 risk factors · Synced to Project Shared Memory'}
            </div>
          </Show>
        </div>

        {/* Right / Floating Chat Pane */}
        <div class={`project-studio-chat ${chatLayout() === 'float' ? 'is-floating-card' : ''}`}>
          <div style={{ 'font-size': '11.5px', 'font-weight': 600, color: 'var(--accent)' }}>
            {chatLayout() === 'float'
              ? isZh()
                ? '悬浮项目对话（可拖拽）'
                : 'Draggable Floating Chat'
              : isZh()
                ? '分屏项目对话'
                : 'Split Project Chat'}
          </div>
          <div style={{ 'font-size': '12px', color: 'var(--text-secondary)', 'line-height': 1.5 }}>
            {isZh()
              ? '已结合项目共享记忆与 @04-Research/10-K.pdf 更新风险章节，原始目录保持零改动。'
              : 'Updated the risk section using Project Shared Memory and @04-Research/10-K.pdf while keeping originals untouched.'}
          </div>
          <div style={{ 'font-size': '11px', color: 'var(--muted)', 'margin-top': 'auto' }}>
            {isZh() ? '绑定助手 · 群聊 · 共享记忆' : 'Bound BOTs · Group · Shared Memory'}
          </div>
        </div>
      </div>
    </div>
  );
}

export function FlowLibraryShowcase(props: ReaderProps) {
  const isZh = () => props.lang === 'zh';
  const [view, setView] = createSignal<'canvas' | 'runs' | 'library'>('canvas');

  const imageSrc = () => {
    if (view() === 'canvas') return `/captures/flow-canvas-${props.lang}.png`;
    if (view() === 'runs') return `/captures/flow-runs-${props.lang}.png`;
    return `/captures/library-${props.lang}.png`;
  };

  const caption = () => {
    if (view() === 'canvas') {
      return isZh()
        ? '真实 Electron 桌面端画面：全画布 DAG、Yes/No 确定性分支与旁侧 AI Flow Builder 对话编排抽屉'
        : 'Real Electron desktop capture: edge-to-edge DAG Flow with Yes/No gates & conversational AI Flow Builder drawer';
    }
    if (view() === 'runs') {
      return isZh()
        ? '真实 Runs 主从审计视图：持久化步骤断点、可折叠执行轨迹与结构化简报结果'
        : 'Real Runs master-detail audit view: durable step checkpoints, collapsible traces & typed outputs';
    }
    return isZh()
      ? '真实 Workspace Library 资料库：Office / PDF / 50 MiB 流式视频与图表统一预览、归档与转发'
      : 'Real Workspace Library: Office, PDF, 50 MiB Range-streamed video & chart deliverables archived in one place';
  };

  return (
    <div style={{ display: 'flex', 'flex-direction': 'column', gap: '14px' }}>
      <div
        style={{
          display: 'flex',
          'align-items': 'center',
          'justify-content': 'space-between',
          'flex-wrap': 'wrap',
          gap: '10px',
        }}
      >
        <div class="seg-control">
          <button
            type="button"
            class={`seg-btn ${view() === 'canvas' ? 'is-active' : ''}`}
            onClick={() => setView('canvas')}
          >
            {isZh() ? 'Flow 画布' : 'Flow Canvas'}
          </button>
          <button
            type="button"
            class={`seg-btn ${view() === 'runs' ? 'is-active' : ''}`}
            onClick={() => setView('runs')}
          >
            {isZh() ? 'Runs 审计' : 'Runs Audit'}
          </button>
          <button
            type="button"
            class={`seg-btn ${view() === 'library' ? 'is-active' : ''}`}
            onClick={() => setView('library')}
          >
            {isZh() ? '资料库 Library' : 'Library'}
          </button>
        </div>
        <span class="tag-pill">{isZh() ? '真实客户端截图' : 'Real App Capture'}</span>
      </div>

      <div class="capture-frame">
        <img src={imageSrc()} alt={caption()} loading="lazy" />
      </div>
      <div style={{ 'font-size': '12.5px', color: 'var(--muted)' }}>{caption()}</div>
    </div>
  );
}
