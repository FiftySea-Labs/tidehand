import { For, Show, createSignal } from 'solid-js';
import { COPY, type Lang } from '../../data/copy';
import { CheckIcon, LockIcon, ShieldIcon, UsersIcon } from '../Icons';

interface Props {
  lang: Lang;
}

type NetMode = 'lan' | 'overlay' | 'relay' | 'zero';
type MemberRole = 'owner' | 'partner' | 'parents';

export default function EverywhereFamilyLab(props: Props) {
  const c = () => COPY[props.lang].s5;
  const isZh = () => props.lang === 'zh';

  // 5A: Network mode
  const [netMode, setNetMode] = createSignal<NetMode>('lan');

  // 5B: Family sharing member perspective
  const [member, setMember] = createSignal<MemberRole>('partner');

  // 5C: Full-duplex IM interactive demo (WeChat QR + Streaming Progress Card with Stop button)
  const [imState, setImState] = createSignal<'streaming' | 'approved' | 'isolated'>('streaming');
  const [showQrCapture, setShowQrCapture] = createSignal(false);

  const memberView = () => {
    const m = member();
    if (m === 'owner') {
      return {
        badge: isZh() ? 'Owner（本机管理员）' : 'Owner (Host Admin)',
        bots: isZh()
          ? ['图谱架构师（私密）', 'Q4 投研工作间（项目）', '家庭旅行助手（共享）', '长辈健康助手（专属）']
          : [
              'Atlas Architect (Private)',
              'Q4 Portfolio (Project)',
              'Home Concierge (Shared)',
              'Health Helper (Dedicated)',
            ],
        acl: isZh()
          ? [
              '全部 BOT、项目、Flow、Vault 与远程更新宿主权限',
              '接收来自家庭成员设备的高危审批请求',
              '管理成员预算、短码配对与随时撤销设备证书',
            ]
          : [
              'Full access to BOTs, Projects, Flows, Vault & Remote Host Updates',
              'Receives delegated tool approvals from family devices',
              'Controls per-member quotas, short-code pairing & instant revocation',
            ],
        budget: isZh() ? '无限制 · 宿主直控' : 'Unlimited · Host admin',
      };
    }
    if (m === 'partner') {
      return {
        badge: isZh() ? 'Family · 伴侣 iPhone / 平板' : 'Family · Partner Phone / Pad',
        bots: isZh()
          ? ['家庭旅行助手（仅见自己会话）', '灵感写作伙伴（专属 BOT）', '家庭账本（受控项目）']
          : ['Home Concierge (Isolated chats)', 'Writing Partner (Dedicated BOT)', 'Family Budget (Scoped Project)'],
        acl: isZh()
          ? [
              '管理员私密 BOT、记忆引用回执、本机文件与 Vault 完全隐藏',
              '共享 BOT 历史严格按成员隔离，远程更新宿主仅限管理员',
              '工具高危审批自动转交管理员把关，屏蔽宿主 MCP/CUA',
            ]
          : [
              'Owner private BOTs, memory receipts, host files & Vault strictly hidden',
              'Shared BOT history isolated privately; Remote Host Update stays Owner-only',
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
            '扫码或输 8 位短码 30 秒开聊，无需懂 API Key 或云端账号',
            '极简界面仅展示 2 个已授权助手，支持离线 Demo 预习',
            '不推送管理员的开发/工作类定时通知，安静无打扰',
          ]
        : [
            '30-second QR or 8-char short-code pair — zero API keys or accounts',
            'Clean view shows only 2 granted BOTs with zero clutter',
            'Quiet notifications — no work schedule spam',
          ],
      budget: isZh() ? '月度 $5 软上限 · 安全无忧' : '$5/mo soft cap · Zero surprises',
    };
  };

  const imChannels = () =>
    isZh()
      ? ['个人微信', '飞书 / Lark', '企业微信 AI Bot', '钉钉 Stream', 'Telegram', 'Slack Socket', 'Discord']
      : ['Personal WeChat', 'Feishu / Lark', 'WeCom AI Bot', 'DingTalk Stream', 'Telegram', 'Slack Socket', 'Discord'];

  return (
    <div class="s5-stack">
      {/* 5A: mDNS LAN / Overlay / E2EE Seamless Migration / Zero-Official-Traffic Interactive Topology */}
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
          <div style={{ 'max-width': '580px' }}>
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
              <span>{isZh() ? 'mDNS 局域网' : 'mDNS LAN'}</span>
            </button>
            <button
              type="button"
              class={`seg-btn ${netMode() === 'overlay' ? 'is-active' : ''}`}
              onClick={() => setNetMode('overlay')}
            >
              <span class="conn-dot conn-dot--lan" />
              <span>Tailscale / IPv6</span>
            </button>
            <button
              type="button"
              class={`seg-btn ${netMode() === 'relay' ? 'is-active' : ''}`}
              onClick={() => setNetMode('relay')}
            >
              <span class="conn-dot conn-dot--relay" />
              <span>{isZh() ? 'E2EE 中继' : 'E2EE Relay'}</span>
            </button>
            <button
              type="button"
              class={`seg-btn ${netMode() === 'zero' ? 'is-active' : ''}`}
              onClick={() => setNetMode('zero')}
            >
              <span class="conn-dot conn-dot--offline" />
              <span>{isZh() ? '免域名自建' : 'Auto-TLS IP'}</span>
            </button>
          </div>
        </div>

        <div class="topology-svg-wrap">
          <svg
            viewBox="0 0 920 155"
            style={{ width: '100%', height: 'auto', 'min-height': '125px' }}
            aria-label="Network topology"
          >
            {/* Direct LAN / Overlay Line */}
            <path
              d="M 210 78 L 710 78"
              fill="none"
              stroke={netMode() === 'lan' || netMode() === 'overlay' ? 'var(--status-success)' : 'var(--line)'}
              stroke-width={netMode() === 'lan' || netMode() === 'overlay' ? '2.4' : '1.2'}
              stroke-dasharray={netMode() === 'lan' || netMode() === 'overlay' ? '' : '5 5'}
            />
            {/* Relay Arc */}
            <path
              d="M 210 78 Q 460 12 710 78"
              fill="none"
              stroke={
                netMode() === 'relay' ? 'var(--status-info)' : netMode() === 'zero' ? 'var(--action)' : 'var(--line)'
              }
              stroke-width={netMode() === 'relay' || netMode() === 'zero' ? '2.2' : '1.1'}
              stroke-dasharray={netMode() === 'lan' || netMode() === 'overlay' ? '4 4' : ''}
            />

            {/* Traveling Signal Pulse */}
            <circle
              r="5"
              fill={
                netMode() === 'lan' || netMode() === 'overlay'
                  ? 'var(--status-success)'
                  : netMode() === 'relay'
                    ? 'var(--status-info)'
                    : 'var(--action)'
              }
            >
              <animateMotion
                dur={netMode() === 'lan' ? '1.3s' : netMode() === 'overlay' ? '1.6s' : '2.2s'}
                repeatCount="indefinite"
                path={netMode() === 'lan' || netMode() === 'overlay' ? 'M 210 78 L 710 78' : 'M 210 78 Q 460 12 710 78'}
              />
            </circle>

            {/* Left Node: Desktop Host */}
            <g transform="translate(20, 38)">
              <rect width="190" height="80" rx="16" fill="var(--surface)" stroke="var(--line-strong)" />
              <text x="18" y="34" fill="var(--text)" font-size="14" font-weight="600">
                {isZh() ? 'Mac / Windows 宿主' : 'Mac / Windows Host'}
              </text>
              <text x="18" y="56" fill="var(--muted)" font-size="11.5">
                Dual-stack IPv4/IPv6 · Ed25519
              </text>
            </g>

            {/* Middle Node: Relay */}
            <g transform="translate(352, 16)" opacity={netMode() === 'lan' || netMode() === 'overlay' ? '0.45' : '1'}>
              <rect
                width="216"
                height="50"
                rx="14"
                fill="var(--surface)"
                stroke={
                  netMode() === 'relay' ? 'var(--status-info)' : netMode() === 'zero' ? 'var(--action)' : 'var(--line)'
                }
              />
              <text x="108" y="22" text-anchor="middle" fill="var(--text)" font-size="12" font-weight="600">
                {netMode() === 'zero'
                  ? isZh()
                    ? '裸 IP:port 自动 TLS（SPKI 固定）'
                    : 'Bare IP:port Auto-TLS (SPKI)'
                  : isZh()
                    ? 'relay.tidehand.app（可无感迁移）'
                    : 'relay.tidehand.app (Zero re-pair)'}
              </text>
              <text x="108" y="39" text-anchor="middle" fill="var(--muted)" font-size="10.5">
                {netMode() === 'zero'
                  ? isZh()
                    ? '0 字节发往 *.tidehand.app'
                    : '0 bytes to *.tidehand.app'
                  : 'X25519 + AES-256-GCM'}
              </text>
            </g>

            {/* Route Status Pill */}
            <g transform="translate(356, 96)">
              <rect width="208" height="30" rx="15" fill="var(--surface)" stroke="var(--line)" />
              <text x="104" y="19" text-anchor="middle" fill="var(--text-secondary)" font-size="11.5" font-weight="500">
                {netMode() === 'lan'
                  ? isZh()
                    ? '● mDNS 绿点直连 · ~4ms'
                    : '● mDNS LAN Direct · ~4ms'
                  : netMode() === 'overlay'
                    ? isZh()
                      ? '● Tailscale / EasyTier / IPv6 直连'
                      : '● Tailscale / EasyTier / IPv6'
                    : netMode() === 'relay'
                      ? isZh()
                        ? '● 蓝点 E2EE 密文 · 无感迁移'
                        : '● E2EE Sealed · Seamless Cutover'
                      : isZh()
                        ? '● 私有自建 · 零官方流量'
                        : '● Self-Hosted · 0 Official Traffic'}
              </text>
            </g>

            {/* Right Node: Paired Devices */}
            <g transform="translate(710, 38)">
              <rect width="190" height="80" rx="16" fill="var(--surface)" stroke="var(--line-strong)" />
              <text x="18" y="34" fill="var(--text)" font-size="14" font-weight="600">
                iOS · Android · Pad
              </text>
              <text x="18" y="56" fill="var(--muted)" font-size="11.5">
                {isZh() ? '8 位短码配对 · 离线 Demo' : '8-char Code · Offline Demo'}
              </text>
            </g>
          </svg>
        </div>

        {/* Live Activities, Media & Remote Host Updates Strip */}
        <div class="live-presence-strip">
          <div class="live-presence-copy">
            <strong style={{ 'font-size': '15px' }}>{c().liveTitle}</strong>
            <p style={{ margin: '4px 0 0', 'font-size': '13.5px', color: 'var(--text-secondary)' }}>{c().liveDesc}</p>
          </div>
          <div class="live-presence-cards">
            <div class="live-activity-pill">
              <span class="tidekin tidekin--violet" style={{ width: '26px', height: '26px', 'font-size': '11px' }}>
                F
              </span>
              <div style={{ 'min-width': 0, flex: 1 }}>
                <div style={{ 'font-size': '12px', 'font-weight': 600 }}>
                  {isZh() ? '晨间情报简报 · 3/5' : 'Morning Digest · 3/5'}
                </div>
                <div style={{ 'font-size': '11px', color: 'var(--muted)' }}>
                  {isZh() ? '核验引文来源（脱敏自然语言）' : 'Checking citations (sanitized copy)'}
                </div>
              </div>
              <span class="tag-pill tag-pill--accent">iOS / Android</span>
            </div>
            <div class="chip-row">
              <span class="tag-pill tag-pill--success">
                {isZh() ? '50 MiB 加密视频转码' : '50 MiB H.264 transcode'}
              </span>
              <span class="tag-pill">{isZh() ? '手机远程更新电脑宿主' : 'Mobile Remote Host Update'}</span>
              <span class="tag-pill">{isZh() ? '位置分享（城市/精准）' : 'City / Precise Location'}</span>
            </div>
          </div>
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
                  {isZh() ? '该手机 / 平板可见的助手与项目：' : 'BOTs & Projects visible on this device:'}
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

      {/* 5C: Personal WeChat & 7 Full-Duplex Outbound IM Channels */}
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
              <strong>{isZh() ? '全双工 IM · 实时进度与停止卡' : 'Full-Duplex IM · Streaming & Stop'}</strong>
              <span class="tag-pill tag-pill--success">{isZh() ? '双向图文文件' : '2-way media'}</span>
            </div>

            <div class="wechat-bubble wechat-bubble--bot">
              {isZh()
                ? '【运行中 · 脱敏进度】港湾审查官正在生成周报 PDF 并校验数据…\n支持：飞书 / Telegram / Slack / Discord / 企微 [■ 停止运行]\n微信审批请回复数字：1 允许 · 2 拒绝'
                : '[Streaming · Redacted] Harbor Reviewer is rendering weekly-brief.pdf…\nFeishu / Telegram / Slack / Discord / WeCom: [■ Stop run]\nWeChat approval: reply 1 Allow · 2 Deny'}
            </div>

            <Show when={imState() === 'approved'}>
              <div class="wechat-bubble wechat-bubble--user">1</div>
              <div class="wechat-bubble wechat-bubble--bot">
                <span class="tag-pill tag-pill--success tag-pill--wrap">
                  <CheckIcon size={12} />
                  {isZh()
                    ? '已同步至桌面收件箱并回传 weekly-brief.pdf'
                    : 'Synced with Desktop Inbox & delivered weekly-brief.pdf'}
                </span>
              </div>
            </Show>

            <Show when={imState() === 'isolated'}>
              <div class="wechat-bubble wechat-bubble--bot">
                <span class="tag-pill tag-pill--warning tag-pill--wrap">
                  <LockIcon size={12} />
                  {isZh()
                    ? '检测到桌面端插话 · 已自动撤回本轮外部 IM 外发资格防泄密'
                    : 'Desktop intervened · Outbound IM revoked to protect privacy'}
                </span>
              </div>
            </Show>

            <div class="chip-row" style={{ 'margin-top': '4px' }}>
              <button type="button" class="mini-btn mini-btn--primary" onClick={() => setImState('approved')}>
                {isZh() ? '回复 "1" 审批并收文件' : 'Reply "1" & receive file'}
              </button>
              <button type="button" class="mini-btn" onClick={() => setImState('isolated')}>
                {isZh() ? '模拟桌面端插话（防串台）' : 'Test desktop intervention lock'}
              </button>
              <Show when={imState() !== 'streaming'}>
                <button type="button" class="mini-btn" onClick={() => setImState('streaming')}>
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
