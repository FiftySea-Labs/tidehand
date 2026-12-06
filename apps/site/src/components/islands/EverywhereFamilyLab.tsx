import { For, Show, createSignal } from 'solid-js';
import { COPY, type Lang } from '../../data/copy';
import { CheckIcon, LockIcon, ShieldIcon, UsersIcon } from '../Icons';

interface Props {
  lang: Lang;
}

type NetMode = 'lan' | 'relay' | 'zero';
type MemberRole = 'owner' | 'partner' | 'parents';

export default function EverywhereFamilyLab(props: Props) {
  const c = () => COPY[props.lang].s5;
  const isZh = () => props.lang === 'zh';

  // 5A: Network mode
  const [netMode, setNetMode] = createSignal<NetMode>('lan');

  // 5B: Family sharing member perspective
  const [member, setMember] = createSignal<MemberRole>('partner');

  // 5C: WeChat interactive demo
  const [wechatState, setWechatState] = createSignal<'waiting' | 'approved' | 'isolated'>('waiting');
  const [showQrCapture, setShowQrCapture] = createSignal(false);

  const memberView = () => {
    const m = member();
    if (m === 'owner') {
      return {
        badge: isZh() ? 'Owner（本机管理员）' : 'Owner (Host Admin)',
        bots: isZh()
          ? ['图谱架构师（私密）', '港湾 PR 审查（私密）', '家庭旅行助手（共享）', '长辈健康助手（专属）']
          : [
              'Atlas Architect (Private)',
              'Harbor PR Review (Private)',
              'Home Concierge (Shared)',
              'Health Helper (Dedicated)',
            ],
        acl: isZh()
          ? [
              '全部 BOT、Flow、资料库与设置完整权限',
              '接收来自家庭成员设备的高危审批请求',
              '管理成员预算与随时撤销配对设备',
            ]
          : [
              'Full access to all BOTs, Flows, Library & Settings',
              'Receives delegated tool approvals from family devices',
              'Controls per-member quotas & instant revocation',
            ],
        budget: isZh() ? '无限制 · 宿主直控' : 'Unlimited · Host admin',
      };
    }
    if (m === 'partner') {
      return {
        badge: isZh() ? 'Family · 伴侣 iPhone / 平板' : 'Family · Partner Phone / Pad',
        bots: isZh()
          ? ['家庭旅行助手（仅见自己会话）', '灵感写作伙伴（专属 BOT）']
          : ['Home Concierge (Isolated chats)', 'Writing Partner (Dedicated BOT)'],
        acl: isZh()
          ? [
              '本机管理员的私密 BOT、私密记忆与本机文件完全隐藏',
              '共享 BOT 对话记录按成员严格隔离',
              '工具高危审批自动转交本机管理员把关，屏蔽宿主 MCP/CUA',
            ]
          : [
              'Owner private BOTs, memories & local files strictly hidden',
              'Shared BOT history isolated privately per member',
              'Risky approvals delegate to Owner; host MCP/CUA blocked',
            ],
        budget: isZh() ? '每日 150K Token 上限 · 零额外订阅费' : '150K tokens/day cap · $0 extra subscription',
      };
    }
    return {
      badge: isZh() ? 'Family · 父母手机 / 平板' : 'Family · Parents Phone / Tablet',
      bots: isZh()
        ? ['长辈生活与健康助手（专属 BOT）', '晨间天气与提醒简报（只读结果）']
        : ['Everyday & Health Helper (Dedicated)', 'Morning Weather Digest (View results)'],
      acl: isZh()
        ? [
            '扫码 30 秒直接开聊，无需懂 API Key 或云端账号',
            '极简界面仅展示 2 个已授权助手，零误操作风险',
            '不推送本机管理员的开发/工作类定时通知，安静无打扰',
          ]
        : [
            '30-second QR pair — zero API keys or accounts required',
            'Clean view shows only 2 granted BOTs with zero clutter',
            'Quiet notifications — no work schedule spam',
          ],
      budget: isZh() ? '月度 $5 软上限 · 安全无忧' : '$5/mo soft cap · Zero surprises',
    };
  };

  const imChannels = () =>
    isZh()
      ? ['个人微信', '飞书', '企业微信', '钉钉', 'Telegram', 'Slack', 'Discord']
      : ['Personal WeChat', 'Feishu / Lark', 'WeCom', 'DingTalk', 'Telegram', 'Slack', 'Discord'];

  return (
    <div class="s5-stack">
      {/* 5A: LAN / E2EE Relay / Zero-Official-Traffic Interactive Topology */}
      <div class="card spotlight-card topology-card">
        <div
          style={{
            display: 'flex',
            'align-items': 'flex-start',
            'justify-content': 'space-between',
            gap: '18px',
            'flex-wrap': 'wrap',
          }}
        >
          <div style={{ 'max-width': '620px' }}>
            <h3 style={{ margin: '0 0 8px', 'font-size': '20px' }}>{c().networkTitle}</h3>
            <p style={{ margin: 0, 'font-size': '14.5px', color: 'var(--text-secondary)' }}>{c().networkDesc}</p>
          </div>
          <div class="seg-control">
            <button
              type="button"
              class={`seg-btn ${netMode() === 'lan' ? 'is-active' : ''}`}
              onClick={() => setNetMode('lan')}
            >
              <span class="conn-dot conn-dot--lan" />
              <span>{isZh() ? '在家 Wi-Fi' : 'Home Wi-Fi'}</span>
            </button>
            <button
              type="button"
              class={`seg-btn ${netMode() === 'relay' ? 'is-active' : ''}`}
              onClick={() => setNetMode('relay')}
            >
              <span class="conn-dot conn-dot--relay" />
              <span>{isZh() ? '外出 5G' : 'On the go'}</span>
            </button>
            <button
              type="button"
              class={`seg-btn ${netMode() === 'zero' ? 'is-active' : ''}`}
              onClick={() => setNetMode('zero')}
            >
              <span class="conn-dot conn-dot--offline" />
              <span>{isZh() ? '零官方流量' : '0 Official Traffic'}</span>
            </button>
          </div>
        </div>

        <div class="topology-svg-wrap">
          <svg
            viewBox="0 0 920 155"
            style={{ width: '100%', height: 'auto', 'min-height': '125px' }}
            aria-label="Network topology"
          >
            {/* Direct LAN Line */}
            <path
              d="M 210 78 L 710 78"
              fill="none"
              stroke={netMode() === 'lan' ? 'var(--status-success)' : 'var(--line)'}
              stroke-width={netMode() === 'lan' ? '2.4' : '1.2'}
              stroke-dasharray={netMode() === 'lan' ? '' : '5 5'}
            />
            {/* Relay Arc */}
            <path
              d="M 210 78 Q 460 12 710 78"
              fill="none"
              stroke={
                netMode() === 'relay' ? 'var(--status-info)' : netMode() === 'zero' ? 'var(--action)' : 'var(--line)'
              }
              stroke-width={netMode() !== 'lan' ? '2.2' : '1.1'}
              stroke-dasharray={netMode() === 'lan' ? '4 4' : ''}
            />

            {/* Traveling Signal Pulse */}
            <circle
              r="5"
              fill={
                netMode() === 'lan'
                  ? 'var(--status-success)'
                  : netMode() === 'relay'
                    ? 'var(--status-info)'
                    : 'var(--action)'
              }
            >
              <animateMotion
                dur={netMode() === 'lan' ? '1.4s' : '2.2s'}
                repeatCount="indefinite"
                path={netMode() === 'lan' ? 'M 210 78 L 710 78' : 'M 210 78 Q 460 12 710 78'}
              />
            </circle>

            {/* Left Node: Desktop Host */}
            <g transform="translate(20, 38)">
              <rect width="190" height="80" rx="16" fill="var(--surface)" stroke="var(--line-strong)" />
              <text x="18" y="34" fill="var(--text)" font-size="14" font-weight="600">
                {isZh() ? 'Mac / Windows 宿主' : 'Mac / Windows Host'}
              </text>
              <text x="18" y="56" fill="var(--muted)" font-size="11.5">
                SQLite · Ed25519 Root
              </text>
            </g>

            {/* Middle Node: Relay */}
            <g transform="translate(362, 16)" opacity={netMode() === 'lan' ? '0.45' : '1'}>
              <rect
                width="196"
                height="50"
                rx="14"
                fill="var(--surface)"
                stroke={
                  netMode() === 'relay' ? 'var(--status-info)' : netMode() === 'zero' ? 'var(--action)' : 'var(--line)'
                }
              />
              <text x="98" y="22" text-anchor="middle" fill="var(--text)" font-size="12" font-weight="600">
                {netMode() === 'zero'
                  ? isZh()
                    ? '你的自建中继（Docker/CF）'
                    : 'Your Self-Hosted Relay'
                  : 'relay.tidehand.app'}
              </text>
              <text x="98" y="39" text-anchor="middle" fill="var(--muted)" font-size="10.5">
                {netMode() === 'zero'
                  ? isZh()
                    ? '0 字节发往 *.tidehand.app'
                    : '0 bytes to *.tidehand.app'
                  : 'X25519 + AES-256-GCM'}
              </text>
            </g>

            {/* Route Status Pill */}
            <g transform="translate(370, 96)">
              <rect width="180" height="30" rx="15" fill="var(--surface)" stroke="var(--line)" />
              <text x="90" y="19" text-anchor="middle" fill="var(--text-secondary)" font-size="11.5" font-weight="500">
                {netMode() === 'lan'
                  ? isZh()
                    ? '● 绿点 LAN 直连 · ~4ms'
                    : '● LAN Direct · ~4ms RTT'
                  : netMode() === 'relay'
                    ? isZh()
                      ? '● 蓝点 E2EE 密文转发'
                      : '● E2EE Sealed Envelope'
                    : isZh()
                      ? '● 纯私有链路 · 零官方外联'
                      : '● Private Relay · 0 Official'}
              </text>
            </g>

            {/* Right Node: Paired Devices */}
            <g transform="translate(710, 38)">
              <rect width="190" height="80" rx="16" fill="var(--surface)" stroke="var(--line-strong)" />
              <text x="18" y="34" fill="var(--text)" font-size="14" font-weight="600">
                iOS · Android · Pad
              </text>
              <text x="18" y="56" fill="var(--muted)" font-size="11.5">
                {isZh() ? '平板双栏 · 桌面互连' : 'Split-View Pad · Desktop'}
              </text>
            </g>
          </svg>
        </div>
      </div>

      {/* 5B: Household / Family Sharing Interactive Perspective Switcher */}
      <div class="family-showcase">
        <div class="family-showcase__bg" aria-hidden="true" />
        <div class="family-showcase__inner">
          <div>
            <div class="eyebrow">{c().familyEyebrow}</div>
            <h3 style={{ margin: '0 0 12px', 'font-size': '28px', 'line-height': 1.18, 'letter-spacing': '-0.025em' }}>
              {c().familyTitle}
            </h3>
            <p style={{ margin: '0 0 22px', 'font-size': '15px', color: 'var(--text-secondary)' }}>{c().familyDesc}</p>

            <div class="feature-points" style={{ gap: '16px' }}>
              <For each={c().familyBullets}>
                {(b) => (
                  <div class="feature-point" style={{ 'padding-top': '14px' }}>
                    <h3 style={{ 'font-size': '15px' }}>{b.title}</h3>
                    <p style={{ 'font-size': '13.5px' }}>{b.desc}</p>
                  </div>
                )}
              </For>
            </div>
          </div>

          <div class="family-demo-panel">
            <div
              style={{
                display: 'flex',
                'align-items': 'center',
                'justify-content': 'space-between',
                gap: '8px',
                'flex-wrap': 'wrap',
              }}
            >
              <span
                style={{
                  display: 'inline-flex',
                  'align-items': 'center',
                  gap: '7px',
                  'font-size': '13px',
                  'font-weight': 600,
                }}
              >
                <UsersIcon size={15} />
                {isZh() ? '切换家庭成员视角' : 'Switch household member view'}
              </span>
              <span class="tag-pill tag-pill--success">{memberView().budget}</span>
            </div>

            <div class="seg-control" style={{ width: '100%', 'justify-content': 'space-between' }}>
              <button
                type="button"
                class={`seg-btn ${member() === 'owner' ? 'is-active' : ''}`}
                style={{ flex: 1, 'justify-content': 'center' }}
                onClick={() => setMember('owner')}
              >
                {isZh() ? '本人 (Owner)' : 'You (Owner)'}
              </button>
              <button
                type="button"
                class={`seg-btn ${member() === 'partner' ? 'is-active' : ''}`}
                style={{ flex: 1, 'justify-content': 'center' }}
                onClick={() => setMember('partner')}
              >
                {isZh() ? '伴侣 (Family)' : 'Partner'}
              </button>
              <button
                type="button"
                class={`seg-btn ${member() === 'parents' ? 'is-active' : ''}`}
                style={{ flex: 1, 'justify-content': 'center' }}
                onClick={() => setMember('parents')}
              >
                {isZh() ? '父母 (Family)' : 'Parents'}
              </button>
            </div>

            <div class="family-phone-grid">
              <div class="acl-box">
                <div style={{ 'font-weight': 600, color: 'var(--text)' }}>{memberView().badge}</div>
                <div style={{ 'font-size': '11.5px', color: 'var(--muted)' }}>
                  {isZh() ? '该手机 / 平板可见的 BOT 列表：' : 'BOTs visible on this device:'}
                </div>
                <For each={memberView().bots}>
                  {(bot) => (
                    <div
                      style={{
                        padding: '7px 10px',
                        'border-radius': '10px',
                        background: 'var(--inspector)',
                        border: '1px solid var(--line)',
                        'font-weight': 500,
                      }}
                    >
                      {bot}
                    </div>
                  )}
                </For>
              </div>

              <div class="acl-box">
                <div style={{ display: 'inline-flex', 'align-items': 'center', gap: '6px', 'font-weight': 600 }}>
                  <ShieldIcon size={14} />
                  <span>{isZh() ? '宿主 4 层 ACL 实时护栏' : 'Host 4-Layer ACL Guardrails'}</span>
                </div>
                <For each={memberView().acl}>
                  {(rule) => (
                    <div
                      style={{
                        display: 'flex',
                        gap: '7px',
                        'align-items': 'flex-start',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <CheckIcon size={13} />
                      <span>{rule}</span>
                    </div>
                  )}
                </For>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 5C: Personal WeChat & 7 Outbound IM Channels */}
      <div class="card spotlight-card im-card">
        <div>
          <div class="eyebrow">{c().imEyebrow}</div>
          <h3 style={{ margin: '0 0 10px', 'font-size': '24px', 'letter-spacing': '-0.02em' }}>{c().imTitle}</h3>
          <p style={{ margin: 0, 'font-size': '14.5px', color: 'var(--text-secondary)' }}>{c().imDesc}</p>

          <div class="im-channels-strip">
            <For each={imChannels()}>
              {(ch, idx) => <span class={`tag-pill ${idx() === 0 ? 'tag-pill--success' : ''}`}>{ch}</span>}
            </For>
          </div>

          <div
            style={{
              padding: '12px 14px',
              'border-radius': '12px',
              background: 'var(--inspector)',
              border: '1px solid var(--line)',
              'font-size': '12.5px',
              color: 'var(--text-secondary)',
              display: 'flex',
              gap: '9px',
              'align-items': 'flex-start',
            }}
          >
            <LockIcon size={15} />
            <span>{c().imSafetyNote}</span>
          </div>

          <div style={{ 'margin-top': '14px' }}>
            <button type="button" class="mini-btn" onClick={() => setShowQrCapture(!showQrCapture())}>
              {showQrCapture()
                ? isZh()
                  ? '收起真实微信扫码绑定截图'
                  : 'Hide real WeChat QR modal'
                : isZh()
                  ? '查看真实微信扫码绑定界面'
                  : 'Inspect real WeChat QR setup'}
            </button>
          </div>
        </div>

        <Show
          when={!showQrCapture()}
          fallback={
            <div class="capture-frame">
              <img
                src={`/captures/weixin-qr-${props.lang}.png`}
                alt={isZh() ? '搭把手个人微信内嵌二维码绑定弹窗' : 'TideHand Personal WeChat inline QR setup modal'}
                loading="lazy"
              />
            </div>
          }
        >
          <div class="wechat-sim">
            <div
              style={{
                display: 'flex',
                'justify-content': 'space-between',
                'align-items': 'center',
                'font-size': '12px',
                color: 'var(--muted)',
              }}
            >
              <strong>{isZh() ? '个人微信 · 官方 iLink 直连演示' : 'Personal WeChat · Live Simulation'}</strong>
              <span class="tag-pill tag-pill--success">{isZh() ? '无需公网 IP' : 'No public IP'}</span>
            </div>

            <div class="wechat-bubble wechat-bubble--bot">
              {isZh()
                ? '【审批请求】港湾审查官希望推送修复分支。\n回复数字：\n1. 允许本次\n2. 拒绝'
                : '[Approval] Harbor Reviewer wants to push fix branch.\nReply with number:\n1. Allow once\n2. Deny'}
            </div>

            <Show when={wechatState() === 'approved'}>
              <div class="wechat-bubble wechat-bubble--user">1</div>
              <div class="wechat-bubble wechat-bubble--bot">
                <span class="tag-pill tag-pill--success tag-pill--wrap">
                  <CheckIcon size={12} />
                  {isZh() ? '已同步至桌面收件箱并放行执行' : 'Synced with Desktop Inbox & executed'}
                </span>
              </div>
            </Show>

            <Show when={wechatState() === 'isolated'}>
              <div class="wechat-bubble wechat-bubble--bot">
                <span class="tag-pill tag-pill--warning tag-pill--wrap">
                  <LockIcon size={12} />
                  {isZh()
                    ? '检测到桌面端插话 · 已自动撤回本轮微信外发资格防泄密'
                    : 'Desktop intervened · Outbound IM revoked to protect privacy'}
                </span>
              </div>
            </Show>

            <div class="chip-row" style={{ 'margin-top': '4px' }}>
              <button type="button" class="mini-btn mini-btn--primary" onClick={() => setWechatState('approved')}>
                {isZh() ? '微信回复 "1" 审批' : 'Reply "1" in WeChat'}
              </button>
              <button type="button" class="mini-btn" onClick={() => setWechatState('isolated')}>
                {isZh() ? '模拟桌面端插话（防串台）' : 'Test desktop intervention lock'}
              </button>
              <Show when={wechatState() !== 'waiting'}>
                <button type="button" class="mini-btn" onClick={() => setWechatState('waiting')}>
                  {isZh() ? '重置' : 'Reset'}
                </button>
              </Show>
            </div>
          </div>
        </Show>
      </div>
    </div>
  );
}
