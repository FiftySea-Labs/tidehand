import { For, Show, createSignal } from 'solid-js';
import type { Lang } from '../../data/copy';
import { ArrowUpIcon, ChevronDownIcon } from '../Icons';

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
            title: '1. 编辑式无气泡长文阅读',
            body: '面对三千字以上的代码架构评审与竞品调研，传统聊天气泡会挤压有效行宽。搭把手把助手正文直接铺展在纯净画布上，配合 4px 栅格与克制行距，让深度阅读像翻阅精心排版的工程文档一样平静。',
          },
          {
            id: 'ch-2',
            title: '2. 超屏悬浮目录胶囊（H1–H4）',
            body: '短回复时界面零多余元素；当长回复滚过视口顶部，左上角自动浮现一颗 30px 轻量胶囊，实时显示你正读到哪一节。点击展开完整章节树秒跳，或一键回到回复开头，电脑、手机与平板原生适配。',
          },
          {
            id: 'ch-3',
            title: '3. 左缘轮次刻度轨与双行预览',
            body: '对话推进到几十轮后，鼠标轻划左缘细刻度轨即可预览每一轮的「提问 + 回答摘要」，不用盲拖滚动条。支持点击跳转、滚轮透传，以及 Fork 分叉试错与 Rewind 回退。',
          },
          {
            id: 'ch-4',
            title: '4. 多 BOT 平等协作与群聊委派',
            body: '没有冗余特权总管层级。把研发、文档与测试助手拉进同一个群聊，用 @ 点名或后台委派并行推进任务，最终交付物自动汇入统一资料库。',
          },
        ]
      : [
          {
            id: 'ch-1',
            title: '1. Editorial, bubble-free long reading',
            body: 'When an assistant produces a 3,000-word architecture review, boxed gray chat bubbles crush reading rhythm. TideHand renders prose, code blocks, and tables directly on the canvas with crisp editorial measure.',
          },
          {
            id: 'ch-2',
            title: '2. Floating H1–H4 outline capsule',
            body: 'Invisible on short answers. The moment a long reply scrolls past the fold, a 30px floating capsule anchors at the top-left showing your active section — click to jump anywhere or hop back to top.',
          },
          {
            id: 'ch-3',
            title: '3. Left-edge turn scrubber rail',
            body: 'Across 40-turn sessions, glide across the quiet left-edge tick rail to preview both prompt and answer summary for every turn — with Fork, Rewind, and Side Questions always one click away.',
          },
          {
            id: 'ch-4',
            title: '4. Flat multi-BOT group chats',
            body: 'Every BOT is equal and independent. Bring specialists into a shared group chat, @-mention or delegate async tasks, and collect every output cleanly in Workspace Library.',
          },
        ];

  const turns = () =>
    isZh()
      ? [
          { q: '对比本地 SQLite 与云端存储的隐私边界', a: '给出 4 层隔离模型与钥匙串保护方案…' },
          { q: '继续，补充长回复阅读和轮次导航设计', a: '双层正交导航：顶部目录胶囊 + 左缘刻度轨…' },
          { q: '家庭共享场景下怎么防止越权？', a: 'Host 侧 4 层 Principal ACL 默认拒绝…' },
          { q: '输出最终验收清单与性能预算', a: 'LCP ≤ 1.5s，移动端首屏 JS ≤ 5KB…' },
        ]
      : [
          { q: 'Compare local SQLite vs cloud storage', a: '4-layer isolation & OS Keychain summary…' },
          { q: 'Add dual-layer navigation for long replies', a: 'Floating H1–H4 capsule + left-edge rail…' },
          { q: 'How does Family ACL prevent cross-access?', a: 'Default-deny Host ACL + isolated sessions…' },
          { q: 'Finalize acceptance & performance budget', a: 'LCP ≤ 1.5s, mobile JS ≤ 5KB gzip…' },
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
        ? '真实 Electron 桌面端画面：全画布 DAG 编排、Yes/No 条件分支与底部 4 动作胶囊'
        : 'Real Electron desktop capture: edge-to-edge DAG Flow with Yes/No branches & bottom authoring pill';
    }
    if (view() === 'runs') {
      return isZh()
        ? '真实 Runs 主从审计视图：左侧运行列表 + 右侧可折叠步骤执行轨迹与结构化结果'
        : 'Real Runs master-detail audit view: run rail + collapsible step trace & structured briefing output';
    }
    return isZh()
      ? '真实 Workspace Library 资料库：BOT 与 Flow 产出物自动沉淀、预览与一键转发'
      : 'Real Workspace Library: every BOT & Flow deliverable archived, previewable, and forwardable';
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
