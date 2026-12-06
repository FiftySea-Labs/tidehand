/**
 * Authoritative bilingual copy deck for the TideHand / 搭把手 landing page.
 *
 * Strictly adheres to public open-source boundaries:
 * positive product positioning and architectural comparison only.
 */

import { TESTFLIGHT_URL } from './releases';

export type Lang = 'en' | 'zh';

export interface SiteCopy {
  lang: Lang;
  brandName: string;
  title: string;
  description: string;
  nav: {
    features: string;
    workflows: string;
    everywhere: string;
    security: string;
    docs: string;
    download: string;
    switchLangLabel: string;
    switchLangHref: string;
  };
  hero: {
    badge: string;
    h1Parts: [string, string, string];
    subtitle: string;
    primaryCta: string;
    secondaryCta: string;
    trustItems: string[];
    stageTabs: [string, string, string];
  };
  s2: {
    eyebrow: string;
    title: string;
    lead: string;
    launchpadLabel: string;
    launchpadPlaceholder: string;
    createBtn: string;
    createdBadge: string;
    presets: Array<{
      id: string;
      chip: string;
      prompt: string;
      kind: string;
      name: string;
      schedule: string;
      policy: string;
      model: string;
      summary: string;
    }>;
    routingTitle: string;
    simulateBtn: string;
    resetRouteBtn: string;
    routingPillars: Array<{
      title: string;
      desc: string;
    }>;
  };
  s3: {
    eyebrow: string;
    title: string;
    lead: string;
    botsHeading: string;
    botsPoints: Array<{ title: string; desc: string }>;
    flowsHeading: string;
    flowsPoints: Array<{ title: string; desc: string }>;
  };
  s4: {
    eyebrow: string;
    title: string;
    lead: string;
    inboxTitle: string;
    inboxDesc: string;
    settingsTitle: string;
    settingsDesc: string;
    memoryTitle: string;
    memoryDesc: string;
    extTitle: string;
    extDesc: string;
  };
  s5: {
    eyebrow: string;
    title: string;
    lead: string;
    networkTitle: string;
    networkDesc: string;
    familyEyebrow: string;
    familyTitle: string;
    familyDesc: string;
    familyBullets: Array<{ title: string; desc: string }>;
    imEyebrow: string;
    imTitle: string;
    imDesc: string;
    imSafetyNote: string;
  };
  s6: {
    eyebrow: string;
    title: string;
    lead: string;
    cols: [string, string, string, string];
    rows: Array<[string, string, string, string]>;
  };
  s7: {
    eyebrow: string;
    title: string;
    lead: string;
    pillars: Array<{
      title: string;
      desc: string;
      linkLabel: string;
      href: string;
    }>;
  };
  s8: {
    eyebrow: string;
    title: string;
    lead: string;
  };
  s9: {
    eyebrow: string;
    title: string;
    lead: string;
  };
  footer: {
    tagline: string;
    cols: Array<{
      title: string;
      links: Array<{ label: string; href: string; external?: boolean }>;
    }>;
    copyright: string;
  };
}

export const COPY: Record<Lang, SiteCopy> = {
  en: {
    lang: 'en',
    brandName: 'TideHand',
    title: 'TideHand — Chat with BOTs. Automate with Flows. Keep everything yours.',
    description:
      'A calm, local-first open-source AI workspace for Mac and Windows — with visual Flows, multi-model smart routing, household sharing across phones and tablets (iOS, Android & Pad), and 7 chat channels including WeChat.',
    nav: {
      features: 'Features',
      workflows: 'Workflows',
      everywhere: 'Everywhere',
      security: 'Security',
      docs: 'Docs',
      download: 'Download',
      switchLangLabel: '中文',
      switchLangHref: '/zh/',
    },
    hero: {
      badge: 'Apache-2.0 · macOS · Windows · iOS · Android · Tablets',
      h1Parts: ['Chat with BOTs.', 'Automate with Flows.', 'Keep everything yours.'],
      subtitle:
        'A calm, local-first AI workspace for Mac and Windows. Connect the models you already pay for, share dedicated BOTs with family across phones and tablets, and pick up seamlessly from iOS, Android, Pad, or WeChat.',
      primaryCta: 'Download TideHand',
      secondaryCta: 'Explore on GitHub',
      trustItems: [
        'macOS & Windows Desktop',
        'iOS, Android & Native Tablet Split-View',
        'macOS Signed & Notarized',
        '100% Apache-2.0',
      ],
      stageTabs: ['BOT Workspace', 'Visual Flow', 'Unified Inbox'],
    },
    s2: {
      eyebrow: '1-Minute Start & Model Freedom',
      title: 'Ready in one minute. Locked to no one.',
      lead: 'Describe what you need in one sentence to generate your first BOT or Flow. Bring ChatGPT, Claude Code, DeepSeek, local Ollama models, or any ACP engine — backed by smart routing and automatic failover.',
      launchpadLabel: 'Cold-start Launchpad',
      launchpadPlaceholder: 'Describe a BOT or Flow you want to create…',
      createBtn: 'Create workspace item',
      createdBadge: 'Ready in workspace · Undoable',
      presets: [
        {
          id: 'reviewer',
          chip: 'PR Security Reviewer',
          prompt: 'Review every pull request for auth regressions, SQL injection, and missing tests.',
          kind: 'BOT · Editorial Workspace',
          name: 'Harbor Reviewer',
          schedule: 'On demand + GitHub Webhook',
          policy: 'workspace_auto · shell off',
          model: 'Claude Sonnet 4.5 → Codex fallback',
          summary: 'Isolated worktree access, semantic diff inspection, zero-token starter chips ready on launch.',
        },
        {
          id: 'digest',
          chip: 'Morning Research Flow',
          prompt: 'Every weekday at 8:30 AM, scan release notes, verify claims, and send a 5-bullet brief.',
          kind: 'Visual Flow · 5-step DAG',
          name: 'Morning Market Digest',
          schedule: 'Mon–Fri 08:30 · Quiet hours respected',
          policy: 'Approval gate before publishing',
          model: 'Smart Route · Fast + Reasoning pool',
          summary:
            'Includes Yes/No quality gate loop, version snapshot v1, and automatic archive to Workspace Library.',
        },
        {
          id: 'family',
          chip: 'Family WeChat Helper',
          prompt: 'Create a dedicated travel and recipe assistant my partner can use from phone, tablet, and WeChat.',
          kind: 'Dedicated BOT · Family ACL',
          name: 'Home Concierge',
          schedule: '24/7 via LAN / E2EE & WeChat QR',
          policy: 'Isolated chats · Owner-guarded tools',
          model: 'Sign in with ChatGPT (SIWC)',
          summary: 'Scoped strictly to Family principal — private work BOTs, host files, and API keys stay invisible.',
        },
      ],
      routingTitle: 'Smart Routing & Multi-Engine Core',
      simulateBtn: 'Simulate 429 rate-limit failover',
      resetRouteBtn: 'Restore primary route',
      routingPillars: [
        {
          title: 'Bundled Codex & Pi + Free OpenCode start',
          desc: 'Ships with managed Codex and Pi runtimes out of the box — plus zero-account OpenCode Free so you can test immediately.',
        },
        {
          title: 'Subscriptions you already pay for',
          desc: 'Native Sign in with ChatGPT (SIWC), Claude Code CLI, Antigravity OAuth, and 7 built-in OAuth / Device-Code providers.',
        },
        {
          title: 'Local servers & Unified ACP Registry',
          desc: 'Auto-detects Ollama, LM Studio, vLLM, and llama.cpp, and installs external ACP agents with one click.',
        },
      ],
    },
    s3: {
      eyebrow: 'Two Modes of Work',
      title: 'Conversational depth meets deterministic Flows.',
      lead: 'Start with a focused chat thread. When a workflow proves repeatable, promote it into a visual DAG Flow with version snapshots, auditable runs, and automatic Library archiving.',
      botsHeading: 'Editorial clarity for deep work',
      botsPoints: [
        {
          title: 'Document-first canvas, zero bubble clutter',
          desc: 'Assistant prose, tables, and code breathe directly on the canvas. Run parallel sessions per BOT with Fork, Rewind, and Side Questions.',
        },
        {
          title: 'Dual-layer navigation for 10,000-word answers',
          desc: 'A floating H1–H4 outline capsule appears only when a long reply scrolls past the fold, paired with a left-edge turn scrubber rail across desktop, mobile, and tablets.',
        },
        {
          title: 'Flat, equal multi-BOT group chats',
          desc: 'No rigid boss-bot hierarchy. Mention any BOT in a group chat, delegate background work, and review deliverables in one place.',
        },
      ],
      flowsHeading: 'Turn repeatable work into visual Flows',
      flowsPoints: [
        {
          title: 'Full-bleed DAG canvas & Runs audit',
          desc: 'Author conditional Yes/No branches, auto-tidy layouts without bumping semantic versions, and inspect every run in a master-detail trace stage.',
        },
        {
          title: 'Proactive check-ins & Public Webhooks',
          desc: 'Schedule quiet-hour-aware briefings with auto-backoff when ignored, or trigger Flows externally via zero-knowledge Webhook Relay.',
        },
        {
          title: 'Unified Workspace Library',
          desc: 'Every report, spreadsheet, chart, and image produced by BOTs or Flows lands in one searchable Library — ready to preview or hand off to another BOT.',
        },
      ],
    },
    s4: {
      eyebrow: 'Calm Craftsmanship',
      title: 'Quietly engineered for every day.',
      lead: 'High-frequency friction solved with discipline: an inbox that never lets you blind-approve risk, a settings console that spots gaps instantly, and memory that curates itself reversibly.',
      inboxTitle: 'Unified Inbox with flat batch triage',
      inboxDesc:
        'Approvals, failed turns, missing keys, browser handoffs, and memory suggestions converge in one keyboard-first queue (⌘⇧I). High-risk decisions always require individual review; safe items support batch actions with 5s ⌘Z Undo and a 900ms settle grace.',
      settingsTitle: 'Settings Overview & ⌘K Command Palette',
      settingsDesc:
        'See credential gaps, channel health, runtime updates, and 7-day spend at a glance. Search across English, Chinese, and Pinyin to jump straight to any setting row — or batch-switch all BOTs to a new model in one step.',
      memoryTitle: 'Self-maintaining two-layer memory',
      memoryDesc:
        'Never fails when the 8 KB Essential tier fills — expired and oldest unpinned notes overflow gracefully to Searchable FTS5. Session snapshots freeze prompt prefixes to protect cache hits, and background curation supports one-click row-level batch Undo.',
      extTitle: 'Open extensibility: MCP, A2UI, Skills, Browser & CUA',
      extDesc:
        'Opt-out MCP and MCP Apps (ui://), Google A2UI v0.9 rich interactive cards, hot-reloaded Skills, per-BOT isolated Chromium with cookie import and human takeover, plus macOS Computer Use with sensitive-app denylists.',
    },
    s5: {
      eyebrow: 'Every Device, Family & Chat App',
      title: 'Fast on LAN. Encrypted everywhere. Shareable at home.',
      lead: 'Use TideHand natively across Mac, Windows, iOS, Android, and split-view tablets (iPad & Android Pad) — share one desktop safely with family members — or message your BOTs straight from personal WeChat and 6 more IM channels.',
      networkTitle: 'Seamless LAN direct & zero-knowledge E2EE relay',
      networkDesc:
        'At home or in the office, TideHand connects directly over encrypted LAN (green dot) for millisecond latency and fast transfers. Step outside and it shifts automatically to X25519 + AES-256-GCM relay (blue dot) — official or self-hosted, with a strict zero-official-traffic mode.',
      familyEyebrow: 'Household Sharing · Host ACL',
      familyTitle: 'One desktop at home. Everyone gets their own BOTs.',
      familyDesc:
        'Set up TideHand and your AI models once on your Mac or Windows PC. Family members simply install TideHand on their phone or tablet and scan a QR code — no cloud accounts, no extra subscriptions, and zero configuration.',
      familyBullets: [
        {
          title: 'Dedicated & isolated BOTs per member',
          desc: 'Each family member sees only the BOTs and Flows you explicitly grant. Even on shared BOTs, chats and memory stay private per member.',
        },
        {
          title: 'Default-deny 4-layer Host ACL',
          desc: 'Enforced strictly inside your desktop host — your private work BOTs, personal memory, host files, and API keys remain completely invisible.',
        },
        {
          title: 'Owner-guarded approvals & budgets',
          desc: 'Risky tool approvals route back to your desktop, phone, or tablet, host-level MCP/CUA stays blocked for guests, and per-member token/USD caps keep spend predictable.',
        },
      ],
      imEyebrow: '7 Outbound IM Channels · No Public IP',
      imTitle: 'Personal WeChat QR connect, plus 6 team channels.',
      imDesc:
        'Connect Personal WeChat in seconds by scanning an inline QR code — supporting bidirectional images/files, quoted message context, and numbered card replies (1 / 2) for approvals. Alongside Feishu/Lark, WeCom, DingTalk, Telegram, Slack, and Discord.',
      imSafetyNote:
        'Same-Origin Isolation: intervening from Desktop or Mobile immediately revokes outbound IM delivery for that turn so private thoughts never leak into external chats.',
    },
    s6: {
      eyebrow: 'Architectural Clarity',
      title: 'Built to stay on your side.',
      lead: 'Modern agent capability without surrendering your files, credentials, model freedom, or license rights.',
      cols: ['Dimension', 'TideHand', 'Managed Cloud Agents', 'Single-Vendor Clients'],
      rows: [
        [
          'Data & credentials',
          '100% local-first SQLite + OS Keychain; requests go direct to your provider',
          'Chats, files, and tokens stored in vendor cloud',
          'Tied to one cloud account or restricted runtime',
        ],
        [
          'Workflow depth',
          'BOT chat + Visual DAG Flows + Runs audit + Unified Library',
          'Mostly chat threads or opaque hosted automations',
          'Single-purpose chat or coding silo',
        ],
        [
          'Model freedom',
          'Bundled Codex/Pi + ChatGPT SIWC + Claude + 7 OAuth + Local + ACP Registry + Smart Routing',
          'Locked to proprietary model pricing or markup proxy',
          'Limited provider list with no automatic failover',
        ],
        [
          'Multi-device sync',
          'Mac & Windows + iOS, Android & native tablet split-view + LAN direct (green) / E2EE Relay (blue) + Desktop-to-Desktop',
          'Cloud-only; unusable without vendor servers',
          'No native mobile/tablet support or cloud-relay only',
        ],
        [
          'Family sharing',
          'One Mac or Windows host → multiple phones & tablets, per-member BOTs, isolated chats & budgets (zero cloud accounts)',
          'Requires separate paid seats and cloud accounts per person',
          'Single-user full access or heavy multi-tenant server setup',
        ],
        [
          'Chat app reach',
          'Personal WeChat QR + Feishu, WeCom, DingTalk, Telegram, Slack, Discord (no public IP)',
          'Limited webhook bots requiring public endpoints',
          'Missing or requires developer app registration',
        ],
        [
          'Safety & control',
          'Tiered policies (ask / workspace_auto / trusted), semantic approval cards & Git Savepoints',
          'Opaque container boundaries or limited local access',
          'All-or-nothing auto-execution or approval fatigue',
        ],
        [
          'License & trust',
          'Full-stack Apache-2.0, official Mac (Apple notarized) & Windows installers, auditable zero-surprise telemetry',
          'Closed source',
          'Non-commercial license restrictions or unsigned binaries',
        ],
      ],
    },
    s7: {
      eyebrow: 'Verifiable Security & Open Source',
      title: 'Open source you can actually audit.',
      lead: 'Every layer — desktop host, mobile app, E2EE transport, and relay server — is open under Apache-2.0. Nothing to take on faith.',
      pillars: [
        {
          title: 'Local-first & direct to your model',
          desc: 'Conversations, memories, and workspaces live on your own machine in SQLite. Model requests travel directly from your device to the provider you chose.',
          linkLabel: 'Read PRIVACY.md',
          href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/PRIVACY.md',
        },
        {
          title: 'Tiered approvals, Host ACL & Git Savepoints',
          desc: 'Choose ask, workspace_auto, or trusted per BOT with two-step armed confirmation for destructive actions, automatic Git Savepoints, and 4-layer Host ACL for family devices.',
          linkLabel: 'Read SECURITY.md',
          href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/docs/SECURITY.md',
        },
        {
          title: 'Zero-knowledge E2EE & one-command self-hosting',
          desc: 'Remote sessions use X25519 + Ed25519 + AES-256-GCM. Self-host the relay with Docker or Cloudflare Workers — or enable LAN-only for strictly zero traffic to *.tidehand.app.',
          linkLabel: 'Self-hosted relay guide',
          href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/docs/self-hosted-relay.md',
        },
        {
          title: 'Transparent, opt-out telemetry contract',
          desc: 'Source builds emit strictly 0 bytes. Official signed builds keep crash reports off by default, strip client IPs at the edge, and let you inspect exact JSON payloads in Settings.',
          linkLabel: 'Read TELEMETRY.md',
          href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/TELEMETRY.md',
        },
      ],
    },
    s8: {
      eyebrow: 'Crafted Appearance',
      title: 'Calm by default. Yours in detail.',
      lead: 'Try TideHand’s five dual-mode neutral palettes, six restrained accents, and seven Clasp Tide app icons — live on this page.',
    },
    s9: {
      eyebrow: 'Get TideHand',
      title: 'Start locally. Scale at your pace.',
      lead: 'Free, Apache-2.0 open source across Mac, Windows, iOS, Android, and tablets — ready on your devices in minutes.',
    },
    footer: {
      tagline: 'A calm, local-first open-source workspace for AI BOTs, visual Flows, and every device you rely on.',
      cols: [
        {
          title: 'Product',
          links: [
            { label: 'Features', href: '#features' },
            { label: 'Visual Flows', href: '#workflows' },
            { label: 'Family & Multi-Device', href: '#everywhere' },
            { label: 'Download', href: '#download' },
          ],
        },
        {
          title: 'Resources',
          links: [
            { label: 'Documentation', href: 'https://github.com/FiftySea-Labs/tidehand#readme', external: true },
            {
              label: 'Self-Hosted Relay',
              href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/docs/self-hosted-relay.md',
              external: true,
            },
            {
              label: 'Headless Server',
              href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/docs/self-hosted-server.md',
              external: true,
            },
            { label: 'iOS / iPadOS TestFlight', href: TESTFLIGHT_URL, external: true },
            { label: 'Releases', href: 'https://github.com/FiftySea-Labs/tidehand/releases', external: true },
          ],
        },
        {
          title: 'Trust & Legal',
          links: [
            {
              label: 'Privacy Policy',
              href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/PRIVACY.md',
              external: true,
            },
            {
              label: 'Telemetry Contract',
              href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/TELEMETRY.md',
              external: true,
            },
            {
              label: 'Security Policy',
              href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/docs/SECURITY.md',
              external: true,
            },
            {
              label: 'Apache-2.0 License',
              href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/LICENSE',
              external: true,
            },
          ],
        },
        {
          title: 'Community',
          links: [
            { label: 'GitHub', href: 'https://github.com/FiftySea-Labs/tidehand', external: true },
            {
              label: 'Contributing',
              href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/docs/CONTRIBUTING.md',
              external: true,
            },
            {
              label: 'Code of Conduct',
              href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/docs/CODE_OF_CONDUCT.md',
              external: true,
            },
          ],
        },
      ],
      copyright: '© 2026 TideHand Contributors · Apache-2.0 Open Source',
    },
  },
  zh: {
    lang: 'zh',
    brandName: '搭把手',
    title: '搭把手（TideHand）— 与 BOT 对话，用 Flow 自动化，一切尽在本地。',
    description:
      '支持 Mac 与 Windows 的本地优先开源 AI 工作台：BOT 对话、可视化 DAG Flow、多模型智能路由，一台电脑家庭共享多台手机与平板（iOS / Android / Pad），以及个人微信扫码直连等 7 大通道。',
    nav: {
      features: '核心特性',
      workflows: '工作流',
      everywhere: '跨端与家庭',
      security: '安全开源',
      docs: '文档',
      download: '立即下载',
      switchLangLabel: 'EN',
      switchLangHref: '/',
    },
    hero: {
      badge: 'Apache-2.0 · Mac · Windows · iOS · Android · 平板',
      h1Parts: ['与 BOT 对话，', '用 Flow 自动化，', '一切尽在本地。'],
      subtitle:
        '运行在 Mac 与 Windows 本机的开源 AI 工作台。直连你已有的模型订阅与本地模型，支持一台电脑让全家人各自使用专属 BOT，并随时通过 iOS、Android 手机与平板（iPad / Android Pad）或个人微信无缝接力。',
      primaryCta: '下载搭把手',
      secondaryCta: '前往 GitHub',
      trustItems: [
        '支持 Mac & Windows 电脑端',
        '支持 iOS、Android 与平板双栏适配',
        'macOS 正式签名公证',
        'Apache-2.0 商用友好',
      ],
      stageTabs: ['BOT 工作区', '可视化 Flow', '统一收件箱'],
    },
    s2: {
      eyebrow: '一分钟上手 × 模型自由',
      title: '一分钟上手，不被任何模型绑定。',
      lead: '在空工作区用一句话描述需求，自动生成你的第一个 BOT 或 Flow。支持 ChatGPT 套餐直登、Claude Code、DeepSeek、本机 Ollama 与任意 ACP 引擎，并自带智能路由与限流自动回退。',
      launchpadLabel: '冷启动引导工作台',
      launchpadPlaceholder: '用一句话描述你想创建的 BOT 或自动化流程…',
      createBtn: '一键生成工作区方案',
      createdBadge: '已就绪 · 支持随时撤销',
      presets: [
        {
          id: 'reviewer',
          chip: 'PR 安全审查助手',
          prompt: '帮我建一个审查每个 PR 鉴权漏洞、SQL 注入与缺失单测的研发助手。',
          kind: 'BOT · 编辑式工作区',
          name: '港湾审查官',
          schedule: '随时对话 + GitHub Webhook 自动触发',
          policy: '工作区自动 · 默认禁用危险 Shell',
          model: 'Claude Sonnet 4.5 → Codex 自动回退',
          summary: '支持隔离 Git Worktree 审查、代码 Diff 检视与零 Token 瞬时开场建议。',
        },
        {
          id: 'digest',
          chip: '每日晨间研报 Flow',
          prompt: '每个工作日早 8:30 抓取行业发布动态，核验事实并输出 5 条精炼晨报。',
          kind: '可视化 Flow · 5 节点 DAG',
          name: '晨间情报简报',
          schedule: '工作日 08:30 · 遵守勿扰时段',
          policy: '外发前自动插入人工审批节点',
          model: '智能路由 · 极速模型 + 深度推理池',
          summary: '内置 Yes/No 质量复检闭环、语义版本快照 v1，产出自动归档至工作区资料库。',
        },
        {
          id: 'family',
          chip: '家庭微信生活助手',
          prompt: '给伴侣和家人建一个旅行规划与健康菜谱专属助手，手机、平板 App 和微信都能用。',
          kind: '专属 BOT · 家庭权限隔离',
          name: '家庭生活管家',
          schedule: '局域网直连 / E2EE 加密 + 个人微信扫码',
          policy: '成员会话私有隔离 · 高危由管理员审',
          model: 'ChatGPT 套餐直登（SIWC）',
          summary: '严格限定在家庭成员权限内——你的工作 BOT、私密记忆、本机文件与 API Key 完全不可见。',
        },
      ],
      routingTitle: '多引擎底座与智能路由',
      simulateBtn: '模拟主模型 429 限流回退',
      resetRouteBtn: '恢复默认主路由',
      routingPillars: [
        {
          title: '内置 Codex & Pi + OpenCode 免费破冰',
          desc: '桌面端安装包预置 Codex 与 Pi 运行时，零命令行配置；同时内置免账号 OpenCode 免费模型，打开即跑。',
        },
        {
          title: '直连你已付费的主流订阅',
          desc: '原生支持 Sign in with ChatGPT（SIWC）、Claude Code CLI、Antigravity 与 7 套 OAuth / Device-Code 直登。',
        },
        {
          title: '本机模型自动探测与 ACP Registry',
          desc: '自动发现本机 Ollama、LM Studio、vLLM 与 llama.cpp，并通过统一 ACP v1 一键扩展外部 Agent 生态。',
        },
      ],
    },
    s3: {
      eyebrow: '两种工作模式',
      title: '既有深度对话，也有确定性 Flow 编排。',
      lead: '从一次专注对话出发；当做法沉淀成型，一键转为带分支、版本快照与审计轨迹的可视化 DAG Flow，全部产出物自动收入资料库。',
      botsHeading: '为深度思考而生的编辑式对话',
      botsPoints: [
        {
          title: '无气泡编辑式画布，久看不累',
          desc: '回复、表格与代码块直接呼吸在纯白画布上；单 BOT 支持多会话并行、Fork 分叉对比、Rewind 回退与侧边插问。',
        },
        {
          title: '双层阅读导航，万字长文不迷路',
          desc: '长回复滚过首屏时自动浮现顶部 H1–H4 目录胶囊秒跳章节，配合左缘轮次刻度轨悬停预览提问与摘要，电脑、手机与平板原生适配。',
        },
        {
          title: '平等协作的多 BOT 群聊',
          desc: '无冗余特权总管层级；需要多角色协同时拉进群聊，随时 @ 点名与异步委派后台任务。',
        },
      ],
      flowsHeading: '把可复用的事，沉淀为可视化 Flow',
      flowsPoints: [
        {
          title: '全画布 DAG 编排与 Runs 审计',
          desc: '可视化拖拉连线与 Yes/No 条件分支，一键 Tidy 自动排版且不污染语义版本，每一步执行轨迹清晰可回溯。',
        },
        {
          title: '主动巡检防打扰与公网 Webhook',
          desc: '支持定时巡检与晨间简报（内置勿扰时段、每日额度上限与连续忽略降频），也可通过公网 Webhook 中继接收外部系统触发。',
        },
        {
          title: '工作区统一资料库（Library）',
          desc: '所有 BOT 与 Flow 产出的文档、表格、图表与图片自动汇聚归档，电脑、手机与平板随时预览或一键发给下一个助手继续加工。',
        },
      ],
    },
    s4: {
      eyebrow: '为每一天打磨的细节',
      title: '把高频痛点，收拢成冷静秩序。',
      lead: '严守高危单审的统一收件箱、一眼见缺口的设置总控台、满额不报错且可整批撤销的自维护记忆，与开放标准扩展生态。',
      inboxTitle: '统一收件箱与扁平批处理',
      inboxDesc:
        '审批请求、失败轮次、缺 Key、浏览器接管与记忆建议全部归口（⌘⇧I），按「等你决定 / 需要修复 / 建议」清晰分层。高危审批强制逐条单审，非高危支持批量操作、5 秒 ⌘Z 撤销与 900ms 原地缓收防误点。',
      settingsTitle: '设置概览总控台与 ⌘K 全局命令面板',
      settingsDesc:
        '打开设置一眼看清凭据、通道、运行时更新与近 7 天花费；⌘K 支持中英文与拼音直达任意配置行并高亮定位，还能一键批量切换全部 BOT 的模型。',
      memoryTitle: '自维护两层记忆，永不爆仓且可整批撤销',
      memoryDesc:
        '8 KB 常驻区满额时自动将过期或最旧未固定条目溢流至 Searchable FTS5，绝不写入报错；会话前缀缓存冻结节省 Token，后台定期整理支持行级整批一键撤销。',
      extTitle: '开放扩展生态：MCP、A2UI、Skills、隔离浏览器与电脑操控',
      extDesc:
        '默认 Opt-out 开箱即用的 MCP 与 MCP Apps（ui://）、Google A2UI v0.9 对话内交互卡片、热更新 Skills、按 BOT 隔离的内嵌浏览器（支持导入 Cookie 与人工接管），以及带敏感应用黑名单的 macOS Computer Use。',
    },
    s5: {
      eyebrow: '跨端协同 × 家庭共享 × 7 大 IM',
      title: '局域网直连，出门加密，一台电脑全家共享。',
      lead: '原生覆盖 Mac 与 Windows 电脑端、iOS 与 Android 移动端及平板（iPad / Android Pad）双栏适配；支持一台电脑安全共享给全家人各自使用专属 BOT，也能免公网 IP 直连个人微信与 6 大聊天软件。',
      networkTitle: '局域网绿点直连 × 零知识 E2EE 蓝点中继',
      networkDesc:
        '在家或办公室同 Wi-Fi 下自动走加密局域网直连（绿点），毫秒响应、大文件飞快；出门自动无缝切换至 X25519 + AES-256-GCM 端到端加密中继（蓝点），支持官方节点或 Docker / CF Workers 自建，更有严格 0 官方流量模式。',
      familyEyebrow: '家庭内共享 · 宿主 4 层权限隔离',
      familyTitle: '一台桌面端托管，全家人各用专属 BOT。',
      familyDesc:
        '你只需在家里的电脑（Mac 或 Windows）上配好一次模型与工作区。伴侣、父母或家人用手机或平板装好搭把手扫码即可使用专属助手——无需注册云端账号、无需另买订阅、零复杂配置。',
      familyBullets: [
        {
          title: '多台手机与平板各用专属 BOT，会话严格私有',
          desc: '每个成员只看得到本机管理员显式授权的 BOT 与 Flow；即使共用同一个 BOT，各成员的聊天记录与记忆也默认私有隔离。',
        },
        {
          title: '宿主 4 层默认拒绝（Default-Deny）',
          desc: '权限 100% 由你的电脑宿主强制执行——你的工作私密 BOT、私密记忆、本机文件与 API Key 对其他成员完全不可见。',
        },
        {
          title: '高危由管理员把关，支持成员独立预算',
          desc: '共享成员触发的工具审批默认回流至本机管理员的电脑、手机或平板把关，默认屏蔽宿主全局 MCP/CUA，还可为每位成员设置每日 Token 或月度额度上限。',
        },
      ],
      imEyebrow: '7 大免公网 IP 出站通道',
      imTitle: '个人微信扫码即连，覆盖全部常用聊天软件。',
      imDesc:
        '设置页内嵌二维码，手机微信扫一扫 10 秒直连——支持双向图片与文件、引用历史消息还原上下文，以及回复数字（1 / 2）完成审批答卡。同时内置飞书/Lark、企业微信、钉钉、Telegram、Slack 与 Discord。',
      imSafetyNote:
        '同源外发防泄密铁律：进行中的外部 IM 轮次一旦收到桌面或手机插话，立即撤回该轮外发资格，且密钥类交互严禁在外部聊天软件填写。',
    },
    s6: {
      eyebrow: '架构对比',
      title: '始终站在用户这一边。',
      lead: '兼具现代 AI Agent 的行动力，却不必交出你的文件、密钥、模型选择权与商用自由。',
      cols: ['对比维度', '搭把手（TideHand）', '典型云端托管 Agent', '典型单一厂商封闭客户端'],
      rows: [
        [
          '数据与密钥归属',
          '100% 本地优先 SQLite + 系统钥匙串，请求直连你选择的模型商',
          '对话、文件与凭据长期托管在厂商云端',
          '强绑定单一云账号或受限存储',
        ],
        [
          '工作流深度',
          'BOT 对话 + 可视化 DAG Flow + Runs 审计 + 统一资料库',
          '以单线对话或黑盒托管脚本为主',
          '偏重单一对话或编码孤岛',
        ],
        [
          '模型与引擎生态',
          '内置 Codex/Pi + ChatGPT SIWC + Claude + 7 套直登 + 本地模型 + ACP Registry + 智能路由',
          '绑定自家模型或加价代理',
          '预设模型少，缺少限流自动回退',
        ],
        [
          '多端与远程连接',
          'Mac/Windows + iOS/Android + 平板原生双栏（iPad / Android Pad）+ LAN 绿点直连 / E2EE 蓝点中继 + 桌面互连',
          '强依赖公网云服务，断外网不可用',
          '无原生移动/平板适配或仅靠单一云中转',
        ],
        [
          '家庭与多人共享',
          '一台电脑（Mac/Windows）→ 多台手机与平板扫码共用，成员各用专属 BOT、会话隔离与独立预算（零云端账号）',
          '需每人注册账号并按人头付费订阅',
          '仅限单人全权，或需自建重型云端多租户后台',
        ],
        [
          '外部聊天入口',
          '个人微信扫码即连 + 飞书/企微/钉钉/Telegram/Slack/Discord（免公网 IP）',
          '仅支持有限云 Webhook 集成',
          '缺失或需繁琐开放平台开发配置',
        ],
        [
          '权限与安全控制',
          '三档策略（询问 / 工作区自动 / 高信任）、语义审批卡、高危二次确认与 Git 快照回滚',
          '权限边界不透明或云端沙箱受限',
          '无审批全权放行，或频繁弹窗失控',
        ],
        [
          '开源与分发信任',
          '全栈 Apache-2.0 商用友好开源、官方 Mac（Apple 签名公证）与 Windows 安装包、透明可审计遥测合约',
          '闭源黑盒',
          '非商用协议受限，或未签名包拦截安全弹窗',
        ],
      ],
    },
    s7: {
      eyebrow: '可审计的安全与开源',
      title: '经得起逐行核查的隐私承诺。',
      lead: '从桌面宿主、移动端应用、E2EE 协议到自建中继全部基于 Apache-2.0 开源，每一条安全边界都可在仓库中直接验证。',
      pillars: [
        {
          title: '本地优先，直连你的模型商',
          desc: '所有对话、记忆与工作区文件均存放在你自己的设备 SQLite 中；模型请求从本机直连所选供应商，不经第三方代转或留存。',
          linkLabel: '查看 PRIVACY.md',
          href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/PRIVACY.md',
        },
        {
          title: '分级审批、宿主 ACL 与 Git 快照',
          desc: '按 BOT 灵活设置询问 / 工作区自动 / 高信任策略，高危动作强制两步武装确认，关键改动支持 Git Savepoint，家庭共享受 4 层 Host ACL 严格隔离。',
          linkLabel: '查看 SECURITY.md',
          href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/docs/SECURITY.zh.md',
        },
        {
          title: '零知识 E2EE 与一行命令自建中继',
          desc: '远程链路全程采用 X25519 + Ed25519 + AES-256-GCM 端到端加密；支持 Docker 或 Cloudflare Workers 自建中继，或切换纯局域网实现 0 官方流量。',
          linkLabel: '查看自建中继指南',
          href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/docs/self-hosted-relay.md',
        },
        {
          title: '公开透明的零惊喜遥测合约',
          desc: '源码构建默认发送 0 字节；官方签名包默认关闭崩溃上报、边缘节点实时剥离 IP，并在设置页提供实时 JSON 载荷明文预览与一键关闭。',
          linkLabel: '查看 TELEMETRY.md',
          href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/TELEMETRY.md',
        },
      ],
    },
    s8: {
      eyebrow: '克制的个性化工艺',
      title: '默认沉静，细节由你。',
      lead: '直接在本页实时试玩搭把手的 5 套双模中性主题、6 种克制强调色与 7 款双潮搭手应用图标。',
    },
    s9: {
      eyebrow: '获取搭把手',
      title: '从本机开始，按你的节奏扩展。',
      lead: '免费、Apache-2.0 全栈开源，覆盖 Mac / Windows 电脑端与 iOS / Android 手机及平板端——几分钟内即可运行。',
    },
    footer: {
      tagline: '冷静、本地优先的开源 AI 工作台——把对话 BOT、可视化 Flow 与你和家人的设备自然相连。',
      cols: [
        {
          title: '产品',
          links: [
            { label: '核心特性', href: '#features' },
            { label: '可视化 Flow', href: '#workflows' },
            { label: '跨端与家庭共享', href: '#everywhere' },
            { label: '下载安装', href: '#download' },
          ],
        },
        {
          title: '开发与部署',
          links: [
            {
              label: '使用文档',
              href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/docs/README.zh.md',
              external: true,
            },
            {
              label: '自建零知识中继',
              href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/docs/self-hosted-relay.md',
              external: true,
            },
            {
              label: 'Headless 无头服务',
              href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/docs/self-hosted-server.md',
              external: true,
            },
            { label: 'iOS / iPadOS TestFlight 公测', href: TESTFLIGHT_URL, external: true },
            { label: '版本发布记录', href: 'https://github.com/FiftySea-Labs/tidehand/releases', external: true },
          ],
        },
        {
          title: '隐私与合规',
          links: [
            {
              label: '隐私政策',
              href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/PRIVACY.md',
              external: true,
            },
            {
              label: '遥测透明合约',
              href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/TELEMETRY.md',
              external: true,
            },
            {
              label: '安全披露规范',
              href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/docs/SECURITY.zh.md',
              external: true,
            },
            {
              label: 'Apache-2.0 协议',
              href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/LICENSE',
              external: true,
            },
          ],
        },
        {
          title: '开源社区',
          links: [
            { label: 'GitHub 仓库', href: 'https://github.com/FiftySea-Labs/tidehand', external: true },
            {
              label: '参与贡献',
              href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/docs/CONTRIBUTING.zh.md',
              external: true,
            },
            {
              label: '行为准则',
              href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/docs/CODE_OF_CONDUCT.zh.md',
              external: true,
            },
          ],
        },
      ],
      copyright: '© 2026 TideHand Contributors · Apache-2.0 开源协议',
    },
  },
};
