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
    useCases: string;
    features: string;
    projects: string;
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
    scenariosLabel: string;
    scenariosAllLabel: string;
    stageTabs: [string, string, string, string];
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
    reserveBtn: string;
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
    projectsHeading: string;
    projectsPoints: Array<{ title: string; desc: string }>;
    flowsHeading: string;
    flowsPoints: Array<{ title: string; desc: string }>;
  };
  s4: {
    eyebrow: string;
    title: string;
    lead: string;
    inboxTitle: string;
    inboxDesc: string;
    desktopTitle: string;
    desktopDesc: string;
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
    liveTitle: string;
    liveDesc: string;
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
      'A calm, local-first open-source AI workspace for Mac and Windows — uniting BOTs, dynamic subagents, folder-backed Projects, visual Flows, split-dock Browser & Terminal, Live Activities on iOS/Android/Pad, household sharing, and 7 full-duplex IM channels.',
    nav: {
      useCases: 'Use Cases',
      features: 'Features',
      projects: 'Projects',
      workflows: 'Workflows',
      everywhere: 'Everywhere',
      security: 'Security',
      docs: 'Docs',
      download: 'Download',
      switchLangLabel: '中文',
      switchLangHref: '/zh/',
    },
    hero: {
      badge: 'Apache-2.0 · BOTs · Projects · Flows · All Devices',
      h1Parts: ['Chat with BOTs.', 'Automate with Flows.', 'Keep everything yours.'],
      subtitle:
        'A calm, local-first AI workspace for Mac and Windows. Bind any local folder into a Project, spawn ephemeral subagents, automate with visual Flows, share dedicated BOTs with family, and follow live from iOS, Android, Pad, or WeChat.',
      primaryCta: 'Download TideHand',
      secondaryCta: 'Explore on GitHub',
      trustItems: [
        'BOTs, Folder Projects & Visual Flows',
        'macOS Signed & Notarized · Windows x64',
        'iOS Live Activities & Android Live Updates',
        '100% Apache-2.0',
      ],
      scenariosLabel: 'Explore by how you work',
      scenariosAllLabel: 'All 6 use cases',
      stageTabs: ['BOT Workspace', 'Folder Projects', 'Visual Flow', 'Unified Inbox'],
    },
    s2: {
      eyebrow: '1-Minute Start & Model Freedom',
      title: 'Ready in one minute. Locked to no one.',
      lead: 'Try an offline weekly-report sample on first launch, or connect ChatGPT, Claude Code, DeepSeek, local Ollama, and ACP engines — backed by quota reserve floors, step-relay failover, and per-chat /model switching.',
      launchpadLabel: 'First-Launch Workbench',
      launchpadPlaceholder: 'Describe a BOT, Project, or Flow you want to create…',
      createBtn: 'Create workspace item',
      createdBadge: 'Ready in workspace · Undoable',
      presets: [
        {
          id: 'project',
          chip: 'Folder Project',
          prompt: 'Bind ~/Research/Q4-Portfolio as a Project with protected source filings and weekly briefings.',
          kind: 'Project · Zero-Intrusion Folder',
          name: 'Q4 Portfolio Studio',
          schedule: 'Files + Bound BOTs + Shared Memory',
          policy: 'immutableDirs source lock · *.notes.md',
          model: 'Smart Route · 10% quota reserve',
          summary:
            'In-place Markdown/CSV editing, PDF companion notes, SHA-256 approved schedules, and E2EE mobile/iPad light editing.',
        },
        {
          id: 'reviewer',
          chip: 'PR Security Reviewer',
          prompt: 'Review every pull request for auth regressions, SQL injection, and missing tests.',
          kind: 'BOT · Subagent & Worktree Ready',
          name: 'Harbor Reviewer',
          schedule: 'On demand + GitHub Webhook',
          policy: 'workspace_auto · sandboxed shell',
          model: 'Claude Sonnet 4.5 → Codex fallback',
          summary:
            'Spawns ephemeral read-only subagents, runs isolated worktree diffs, and opens local previews in the Split Browser Dock.',
        },
        {
          id: 'digest',
          chip: 'Morning Research Flow',
          prompt: 'Every weekday at 8:30 AM, scan release notes, verify claims, and send a 5-bullet brief.',
          kind: 'Visual Flow · 5-step DAG',
          name: 'Morning Market Digest',
          schedule: 'Mon–Fri 08:30 · Zero-token checkScript',
          policy: 'Approval gate before publishing',
          model: 'Smart Route · Fast + Reasoning pool',
          summary:
            'Zero-token pre-run guard skips empty ticks, Yes/No quality gate loop, durable checkpoints, and Library archiving.',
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
          summary:
            'Scoped strictly to Family principal — private work BOTs, memory receipts, host files, and API keys stay invisible.',
        },
      ],
      routingTitle: 'Smart Routing, Reserve Floors & Step-Relay',
      reserveBtn: 'Hit 10% quota reserve',
      simulateBtn: 'Simulate 429 / 5xx relay',
      resetRouteBtn: 'Restore primary route',
      routingPillars: [
        {
          title: 'Quota reserve floors & zero silent overage',
          desc: 'Set a minimum reserve (e.g. 10%) per subscription pool so routing skips ahead to your next plan or API key before burning paid overage.',
        },
        {
          title: 'Transient 5xx retries & Pi step-relay failover',
          desc: 'Retries upstream 5xx errors in place and hands off multi-step runs to the next candidate without re-running confirmed side effects.',
        },
        {
          title: 'Temporary /model override & 500K context',
          desc: 'Swap models for a single chat without touching BOT defaults or schedules, with a 500K extended-context soft cap and real API balance views.',
        },
      ],
    },
    s3: {
      eyebrow: 'Three Modes of Work',
      title: 'BOTs, Folder Projects, and Visual Flows — one calm workspace.',
      lead: 'Start with a focused chat or spawn ephemeral subagents. Bind any local folder into a Project with protected sources and shared memory. Promote repeatable work into auditable visual DAG Flows.',
      botsHeading: 'Editorial reading, rich media & dynamic subagents',
      botsPoints: [
        {
          title: 'Document-first reading, KaTeX, Mermaid & long-image share',
          desc: 'Prose, wide tables, offline KaTeX math, and full Mermaid diagrams breathe directly on the canvas — with floating H1–H4 outlines, left-edge turn scrubbers, local/cloud voice TTS, and themed 2× long-image PNG sharing.',
        },
        {
          title: 'Dynamic ephemeral subagents & background side threads',
          desc: 'Spawn 1–6 temporary specialists (researcher, reviewer, planner, worker) in isolated contexts with least-privilege tool profiles and dedicated model slots — no persistent BOT clutter.',
        },
        {
          title: 'Flat multi-BOT group chats & inline @ / triggers',
          desc: 'Collaborate across equal BOTs without boss-bot layers. Insert atomic inline @file, @dir, @skill, and @flow chips directly at the caret across Desktop and Mobile.',
        },
      ],
      projectsHeading: 'Folder-backed Projects with zero intrusion',
      projectsPoints: [
        {
          title: 'Bind any local folder — files stay yours',
          desc: 'Lightweight manifests and single-writer Project Shared Memory live in .tidehand/ while SQLite databases stay inside host dataRoot for cloud-sync safety.',
        },
        {
          title: 'Split or floating chat beside live Markdown, CSV & PDFs',
          desc: 'Edit Markdown and CSV in place with SHA-256 conflict locking, read PDFs beside companion notes, and hard-protect source folders via immutableDirs so AI writes sibling *.notes.md instead.',
        },
        {
          title: 'Approved automations & E2EE Mobile / iPad editing',
          desc: 'Synced automations stay frozen until owner SHA-256 sign-off. Browse folders, light-edit Markdown/CSV up to 1 MiB, and chat with bound BOTs from iPhone, iPad, or Android.',
        },
      ],
      flowsHeading: 'Visual DAG Flows, AI Flow Builder & Library',
      flowsPoints: [
        {
          title: 'AI Flow Builder drawer & durable checkpoints',
          desc: 'Edit Flows conversationally right beside the full-bleed DAG canvas with selected-step context, step diffs, one-click version rollback, and durable step checkpointing.',
        },
        {
          title: 'Zero-token schedule guards & Public Webhooks',
          desc: 'Skip empty ticks without waking a model using owner-approved checkScript guards and conditionExpr gates, or trigger Flows via zero-knowledge Webhook Relay.',
        },
        {
          title: 'Unified Workspace Library & rich previews',
          desc: 'Reports, Office docs (DOCX/XLSX/PPTX), PDFs, charts, images, and 50 MiB Range-streamed videos land in one searchable Library — ready to preview or hand off to another BOT.',
        },
      ],
    },
    s4: {
      eyebrow: 'Calm Craftsmanship',
      title: 'Quietly engineered for every day.',
      lead: 'High-frequency friction solved with discipline: an inbox uniting approvals and unread replies, an ambient Warm Glass status island, self-curating memory with read receipts, and an integrated desktop workbench.',
      inboxTitle: 'Unified Inbox: Pending approvals + Unread replies',
      inboxDesc:
        'Your call, Needs a fix, Suggestions, and Unread replies converge in one prioritized Pending queue (⌘⇧I) alongside a Handled audit trail. High-risk actions stay single-review; safe and unread items batch cleanly with 5s ⌘Z Undo and 900ms settle grace.',
      desktopTitle: 'Top Status Island, ⌘⇧Space Mini Dock & ⌘K Console',
      desktopDesc:
        'Track live runs from a click-to-expand Warm Glass pill (auto-quiet while viewing the active chat), summon a floating Mini Dock from any app, or press ⌘K for bilingual/Pinyin search and SVG Usage & Quota analytics.',
      memoryTitle: 'Auto-save memory, read receipts & Skill learning',
      memoryDesc:
        'High-confidence memories auto-save into searchable FTS5 with one-click batch Undo and graceful 8 KB overflow. Settled replies show collapsed "Referenced N memories" read receipts (stripped for guests), and recurring workflow fixes draft Skill refinements in Inbox.',
      extTitle: 'Integrated workbench: Split Browser, PTY Terminal, Vault & A2UI',
      extDesc:
        'Dock the persistent Chromium browser right beside chat (detach live without losing tabs or CDP), monitor dev servers and local URLs with an isolated user PTY terminal (⌘`), save credentials via zero-touch Vault handoff, plus MCP Apps, A2UI v0.9, and macOS CUA.',
    },
    s5: {
      eyebrow: 'Every Device, Family & Chat App',
      title: 'Fast on LAN. Live on your Lock Screen. Shareable at home.',
      lead: 'Pair Mac, Windows, iOS, Android, and split-view tablets over mDNS, Tailscale/EasyTier, or E2EE relay — watch runs on Dynamic Island, update your desktop host remotely from Mobile, share safely with family, or chat via 7 full-duplex IM channels.',
      networkTitle: 'mDNS LAN, Overlay & zero-knowledge E2EE with seamless migration',
      networkDesc:
        'Auto-discovers paired hosts on Wi-Fi via native mDNS (green dot), supports Tailscale/EasyTier and dual-stack IPv6, and switches seamlessly to X25519 + AES-256-GCM relay (blue dot). Switch relays without re-pairing, or self-host on a bare IP:port with Auto-TLS SPKI pinning.',
      liveTitle: 'Lock Screen Live Activities, Remote Host Updates & Offline Demo Mode',
      liveDesc:
        'Follow active BOTs and Flow steps on iOS Dynamic Island & Android Live Updates (zero GMS, sanitized copy — never raw JSON), upload 50 MiB photos/videos with on-demand H.264 transcoding, trigger Owner-only desktop host updates from Mobile, or explore Offline Demo Mode before pairing.',
      familyEyebrow: 'Household Sharing · Host ACL',
      familyTitle: 'One desktop at home. Everyone gets their own BOTs.',
      familyDesc:
        'Set up TideHand and your AI models once on your Mac or Windows PC. Family members install TideHand on their phone or tablet and pair with a QR code or 8-char short code — no cloud accounts, no extra subscriptions, and zero configuration.',
      familyBullets: [
        {
          title: 'Dedicated BOTs, scoped Projects & isolated chats',
          desc: 'Each member sees only the BOTs, Flows, and Projects you explicitly grant. Shared BOT histories stay private per member, and memory read receipts are stripped for guests.',
        },
        {
          title: 'Default-deny 4-layer Host ACL',
          desc: 'Enforced strictly inside your desktop host — private work BOTs, personal memory, host files, Vault secrets, and remote host updates stay Owner-only.',
        },
        {
          title: 'Owner-guarded approvals & budgets',
          desc: 'Risky tool approvals delegate back to your desktop, phone, or tablet, host-level MCP/CUA stays blocked for guests, and per-member token/USD caps keep spend predictable.',
        },
      ],
      imEyebrow: '7 Full-Duplex Outbound IM Channels · No Public IP',
      imTitle: 'Personal WeChat QR connect, plus live streaming progress across 6 team apps.',
      imDesc:
        'Connect Personal WeChat in seconds with an inline QR code, alongside Feishu/Lark, WeCom AI Bot, DingTalk Stream, Telegram, Slack Socket Mode, and Discord Gateway — featuring bidirectional photos/workspace files and live streaming progress cards with Stop buttons.',
      imSafetyNote:
        'Same-Origin Isolation: intervening from Desktop or Mobile immediately revokes outbound IM delivery for that turn, and secrets stay strictly inside the encrypted host Vault.',
    },
    s6: {
      eyebrow: 'Architectural Clarity',
      title: 'Built to stay on your side.',
      lead: 'Modern agent capability without surrendering your files, credentials, model freedom, or license rights.',
      cols: ['Dimension', 'TideHand', 'Managed Cloud Agents', 'Single-Vendor Clients'],
      rows: [
        [
          'Data & secrets',
          '100% local-first SQLite + OS Keychain + Zero-Touch Encrypted Vault; direct to your provider',
          'Chats, files, and tokens stored in vendor cloud',
          'Tied to one cloud account or restricted storage',
        ],
        [
          'Workspace depth',
          'BOTs + Dynamic Subagents + Folder Projects (immutableDirs) + Visual DAG Flows + Split Browser & PTY Terminal',
          'Mostly chat threads or opaque hosted automations',
          'Single-purpose chat or coding silo',
        ],
        [
          'Model freedom',
          'Codex/Pi + ChatGPT SIWC + Claude + 7 OAuth + Local + ACP + Quota Reserve Floors & Step-Relay Failover',
          'Locked to proprietary model pricing or markup proxy',
          'Limited provider list with no quota-floor protection',
        ],
        [
          'Multi-device & live',
          'Mac/Windows + iOS/Android/Pad split-view + Live Activities + mDNS/Tailscale/IPv6 + Seamless Relay Migration + Mobile Host Updates',
          'Cloud-only; unusable without vendor servers',
          'No native mobile/tablet Live Activities or cloud-only relay',
        ],
        [
          'Family sharing',
          'One Mac or Windows host → multiple phones & tablets, per-member BOTs & Projects, isolated chats & budgets (zero cloud accounts)',
          'Requires separate paid seats and cloud accounts per person',
          'Single-user full access or heavy multi-tenant server setup',
        ],
        [
          'Chat app reach',
          'Personal WeChat QR + Feishu, WeCom, DingTalk, Telegram, Slack, Discord — full-duplex media & streaming Stop cards (no public IP)',
          'Limited webhook bots requiring public endpoints',
          'Missing or requires developer app registration',
        ],
        [
          'Safety & control',
          'Ask / Workspace Auto (offline sandbox shell) / Full Access with zero-floor host protections, semantic approvals & Git Savepoints',
          'Opaque container boundaries or limited local access',
          'All-or-nothing auto-execution or approval fatigue',
        ],
        [
          'License & trust',
          'Full-stack Apache-2.0, official Mac (Apple notarized) & Windows installers, bare IP Auto-TLS self-hosting, auditable telemetry',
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
          title: 'Local-first & Zero-Touch Encrypted Vault',
          desc: 'Conversations, memories, and folder Projects live on your machine. Missing passwords or API keys are handed directly into the encrypted host Vault — never pasted into chat or sent to third-party proxies.',
          linkLabel: 'Read PRIVACY.md',
          href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/PRIVACY.md',
        },
        {
          title: 'Zero-floor protections, Host ACL & Git Savepoints',
          desc: 'Choose Ask, Workspace Auto (sandboxed shell), or Full Access per BOT. Even in Full Access, macOS Keychains, internal SQLite DBs, OAuth tokens, immutableDirs sources, and guest devices stay strictly protected.',
          linkLabel: 'Read SECURITY.md',
          href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/docs/SECURITY.md',
        },
        {
          title: 'Zero-knowledge E2EE & bare IP Auto-TLS self-hosting',
          desc: 'Remote links use X25519 + Ed25519 + AES-256-GCM. Self-host with Docker, Cloudflare Workers, or a domainless bare IP:port with Auto-TLS SPKI pinning — and switch relays seamlessly without re-pairing.',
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
      eyebrow: 'Crafted Appearance & Living Avatars',
      title: 'Calm by default. Yours in detail.',
      lead: 'Try TideHand’s five dual-mode neutral palettes, six restrained accents, seven Clasp Tide app icons, and five living avatar style packs (216 BOT companions & 120 Flow badges) — live on this page.',
    },
    s9: {
      eyebrow: 'Get TideHand',
      title: 'Start locally. Scale at your pace.',
      lead: 'Free, Apache-2.0 open source across Mac, Windows, iOS, Android, and tablets — with an offline first-launch sample on Desktop and Offline Demo Mode on Mobile.',
    },
    footer: {
      tagline:
        'A calm, local-first open-source workspace for AI BOTs, folder Projects, visual Flows, and every device you rely on.',
      cols: [
        {
          title: 'Product',
          links: [
            { label: 'Use Cases', href: '/use-cases/' },
            { label: 'Features', href: '#features' },
            { label: 'BOTs, Projects & Flows', href: '#workflows' },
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
      '支持 Mac 与 Windows 的本地优先开源 AI 工作台：融合对话 BOT、动态子代理、文件夹项目（Projects）、可视化 DAG Flow、分屏浏览器与 PTY 终端、iOS/Android 实时活动、一台电脑家庭共享，以及个人微信等 7 大全双工通道。',
    nav: {
      useCases: '使用场景',
      features: '核心特性',
      projects: '项目',
      workflows: '工作流',
      everywhere: '跨端与家庭',
      security: '安全开源',
      docs: '文档',
      download: '立即下载',
      switchLangLabel: 'EN',
      switchLangHref: '/',
    },
    hero: {
      badge: 'Apache-2.0 · BOT · 项目 · Flow · 全端开源',
      h1Parts: ['与 BOT 对话，', '用 Flow 自动化，', '一切尽在本地。'],
      subtitle:
        '运行在 Mac 与 Windows 本机的开源 AI 工作台。把任意本地目录绑定为项目、按需派生动态子代理、用可视化 Flow 自动化日常工作，支持一台电脑全家共享，并在 iOS、Android、平板或微信中实时掌控进度。',
      primaryCta: '下载搭把手',
      secondaryCta: '前往 GitHub',
      trustItems: [
        'BOT · 文件夹项目 · 可视化 Flow',
        'macOS 签名公证 · Windows x64',
        'iOS 实时活动 · Android 实时更新',
        'Apache-2.0 商用友好',
      ],
      scenariosLabel: '按你的使用场景了解搭把手',
      scenariosAllLabel: '查看全部场景',
      stageTabs: ['BOT 工作区', '文件夹项目', '可视化 Flow', '统一收件箱'],
    },
    s2: {
      eyebrow: '一分钟上手 × 模型自由',
      title: '一分钟上手，不被任何模型绑定。',
      lead: '首次打开即可离线试跑周报示例，或直连 ChatGPT、Claude Code、DeepSeek、本机 Ollama 与任意 ACP 引擎——自带配额保留水位、步级接力故障转移，以及单会话临时 /model 切换。',
      launchpadLabel: '首启工作台',
      launchpadPlaceholder: '用一句话描述你想创建的 BOT、文件夹项目或流程…',
      createBtn: '一键生成工作区方案',
      createdBadge: '已就绪 · 支持随时撤销',
      presets: [
        {
          id: 'project',
          chip: '文件夹项目',
          prompt: '把 ~/Research/Q4-Portfolio 绑定为项目，保护原始研报目录并开启每周复盘。',
          kind: 'Project · 零侵入本地目录',
          name: 'Q4 投研工作间',
          schedule: '文件 + 绑定助手 + 项目共享记忆',
          policy: 'immutableDirs 原件保护 · *.notes.md',
          model: '智能路由 · 10% 配额保留水位',
          summary: 'Markdown/CSV 原地编辑、PDF 伴读笔记、SHA-256 审批定时任务，支持手机与 iPad 端到端远程轻编辑。',
        },
        {
          id: 'reviewer',
          chip: 'PR 安全审查助手',
          prompt: '帮我建一个审查每个 PR 鉴权漏洞、SQL 注入与缺失单测的研发助手。',
          kind: 'BOT · 子代理与 Worktree 就绪',
          name: '港湾审查官',
          schedule: '随时对话 + GitHub Webhook 自动触发',
          policy: '工作区自动 · 离线沙箱 Shell',
          model: 'Claude Sonnet 4.5 → Codex 自动回退',
          summary: '按需派生只读临时子代理、在隔离 Worktree 审查 Diff，并在主窗口分屏浏览器直接验收预览。',
        },
        {
          id: 'digest',
          chip: '每日晨间研报 Flow',
          prompt: '每个工作日早 8:30 抓取行业发布动态，核验事实并输出 5 条精炼晨报。',
          kind: '可视化 Flow · 5 节点 DAG',
          name: '晨间情报简报',
          schedule: '工作日 08:30 · 零 Token checkScript 预检',
          policy: '外发前自动插入人工审批节点',
          model: '智能路由 · 极速模型 + 深度推理池',
          summary: '无更新时由预检脚本零 Token 跳过，内置 Yes/No 质量闭环、节点持久化断点与资料库自动归档。',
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
          summary: '严格限定在家庭成员权限内——你的工作 BOT、记忆引用回执、本机文件与 API Key 完全不可见。',
        },
      ],
      routingTitle: '智能路由、配额保留水位与步级接力',
      reserveBtn: '触达 10% 配额水位',
      simulateBtn: '模拟 429 / 5xx 接力',
      resetRouteBtn: '恢复默认主路由',
      routingPillars: [
        {
          title: '配额保留水位（Reserve Floor），拒绝静默烧超额费',
          desc: '为订阅池设置最低留存比例（如 10%），额度触达水位即自动跳过并切至下一个套餐或按量 API Key。',
        },
        {
          title: '瞬时 5xx 原地重试 × Pi 步级接力故障转移',
          desc: '多步执行遇上游 5xx 先原地重试，必要时无缝接力至备选候选模型，并保留已确认的外部副作用绝不重复执行。',
        },
        {
          title: '单会话临时 /model 切换 × 500K 扩展上下文',
          desc: '在输入框随时为当前对话临时换模型，不改动助手默认配置或定时任务；支持 500K 软上限与真实余额展示。',
        },
      ],
    },
    s3: {
      eyebrow: '三种工作方式',
      title: '对话 BOT、文件夹项目与可视化 Flow，合一而平静。',
      lead: '从一次专注对话或临时子代理出发；把任意本地文件夹绑定为带原件保护与共享记忆的项目；把稳定做法沉淀为可审计的可视化 DAG Flow。',
      botsHeading: '编辑式深度阅读、富媒体与动态子代理',
      botsPoints: [
        {
          title: '无气泡长文阅读、本地 KaTeX/Mermaid 与 2× 长图分享',
          desc: '正文、宽表格、零外联本地 KaTeX 数学公式与完整 Mermaid 图表直接呼吸在画布上；自带悬浮 H1–H4 目录与左缘轮次轨、本机/云端语音朗读、听写重放与多选主题长图导出。',
        },
        {
          title: '动态临时子代理（Dynamic Subagents）与并行支线',
          desc: '单次按需派生 1–6 路隔离专家（研究、审查、规划、执行），遵守最小权限单调收紧与独立子代理模型槽位，用完即散不污染侧边栏。',
        },
        {
          title: '平等协作的多 BOT 群聊与行内 @ / 快捷触发',
          desc: '无冗余特权总管层级；在桌面与移动端均支持行内原子化 @file、@dir、@skill、@flow 引用芯片与一键 `/` 命令面板。',
        },
      ],
      projectsHeading: '零侵入文件夹项目（Folder-Backed Projects）',
      projectsPoints: [
        {
          title: '绑定任意本地目录，文件永远属于你',
          desc: '轻量配置与单写者项目共享记忆存于 .tidehand/，活跃 SQLite 数据库严守宿主机 dataRoot，云盘同步安全无冲突。',
        },
        {
          title: '分屏或悬浮对话，旁侧直编 Markdown、CSV 与 PDF 伴读',
          desc: '支持带 SHA-256 冲突锁的原地文本/表格编辑与 PDF 伴读；通过 immutableDirs 硬保护原始资料目录，AI 自动写入旁路 *.notes.md 笔记。',
        },
        {
          title: 'SHA-256 审批自动化 × 手机 / iPad 远程轻编辑',
          desc: '同步进目录的定时任务须经管理员确认后方可执行；外出通过端到端加密在手机与 iPad 浏览项目文件、轻编辑 1 MiB 内文档并随时对话。',
        },
      ],
      flowsHeading: '可视化 DAG Flow、AI 画布编排与资料库',
      flowsPoints: [
        {
          title: 'AI Flow Builder 侧抽屉与持久化断点',
          desc: '在全画布 DAG 旁直接对话修改选中节点，实时展示步骤 Diff 并支持一键版本回滚；内置步骤级持久化断点与 Runs 主从审计。',
        },
        {
          title: '零 Token 预检守卫与公网 Webhook',
          desc: '用经审批的 checkScript 与确定性 conditionExpr 门禁零 Token 跳过空转周期，也可通过零知识 Webhook 中继承接外部事件触发。',
        },
        {
          title: '工作区统一资料库与全格式预览',
          desc: '文档、Office（DOCX/XLSX/PPTX）、零外联 PDF、图表、图片与 50 MiB 分段流式视频自动沉淀至资料库，双端随时预览或转发给下一位助手。',
        },
      ],
    },
    s4: {
      eyebrow: '为每一天打磨的细节',
      title: '把高频痛点，收拢成冷静秩序。',
      lead: '收拢审批与未读回复的统一收件箱、不打扰的顶部暖玻璃状态岛、带引用回执的自维护记忆，以及一体化桌面工作台。',
      inboxTitle: '统一收件箱：待处理审批 × 未读回复一站清零',
      inboxDesc:
        '「等你决定 / 需要修复 / 建议 / 未读回复」按紧急度统一归入 Pending 队列（⌘⇧I），并配「已处理」审计记录。高危动作强制逐条单审，非高危与未读支持批量处理、5 秒 ⌘Z 撤销与 900ms 缓收防误点。',
      desktopTitle: '顶部状态岛、⌘⇧Space 迷你坞与 ⌘K 总控台',
      desktopDesc:
        '顶部 Warm Glass 状态岛一眼掌握脱敏运行进度（聚焦当前会话自动静默），任意应用按 ⌘⇧Space 唤起悬浮迷你坞快速发图文；⌘K 支持中英/拼音直达配置，并配纯 SVG 用量与配额分析。',
      memoryTitle: '自动落盘记忆、引用回执与技能自学习',
      memoryDesc:
        '高置信记忆自动落盘至可检索层且支持整批撤销，8 KB 常驻区满额自动溢流永不报错；每条回复附可折叠「已引用 N 条记忆」回执（访客自动剥离），并从高频纠偏中自动草拟技能改进建议入收件箱。',
      extTitle: '一体化工作台：分屏浏览器、PTY 终端、Vault 与 A2UI',
      extDesc:
        '内嵌持久化 Chromium 浏览器直接在主窗口右侧分屏停靠（随时独立弹出不断会话与 CDP），后台开发服务 URL 一键在分屏预览并配独立用户 PTY 终端（⌘`）；密钥走零触碰 Vault，同时原生支持 MCP Apps、A2UI v0.9 与 macOS CUA。',
    },
    s5: {
      eyebrow: '跨端协同 × 家庭共享 × 全双工 IM',
      title: '局域网直连，锁屏实时掌控，一台电脑全家共享。',
      lead: '通过 mDNS、Tailscale/EasyTier 或零知识中继原生连接 Mac、Windows、iOS、Android 与双栏平板——在灵动岛看进度、用手机远程更新电脑宿主、安全共享给全家人，或通过 7 大全双工聊天软件随时接力。',
      networkTitle: 'mDNS 自动发现 × 虚拟局域网 × 无感中继迁移',
      networkDesc:
        '同 Wi-Fi 下原生 mDNS 自动发现绿点直连，兼容 Tailscale / EasyTier 与双栈 IPv6；外出自动无缝切换 X25519 + AES-256-GCM 蓝点中继。切换中继无需重新配对，自建更支持免域名裸 IP:port 自动 TLS（SPKI 固定）。',
      liveTitle: '锁屏实时活动、手机远程更新宿主与离线 Demo 模式',
      liveDesc:
        'iOS 灵动岛与 Android 实时更新（零 GMS 依赖）以脱敏自然语言展示进度，绝不泄露原始 JSON；支持 50 MiB 图文视频加密上传与按需 H.264 转码、管理员从手机远程优雅更新电脑宿主，无电脑在旁亦可进入离线 Demo 模式体验。',
      familyEyebrow: '家庭内共享 · 宿主 4 层权限隔离',
      familyTitle: '一台桌面端托管，全家人各用专属 BOT。',
      familyDesc:
        '你只需在家里的 Mac 或 Windows 电脑上配好一次模型与工作区。伴侣、父母或家人用手机或平板扫码或输入 8 位短码即可使用专属助手——无需注册云端账号、无需另买订阅、零复杂配置。',
      familyBullets: [
        {
          title: '专属 BOT、受控项目与严格私有会话',
          desc: '每个成员仅见管理员显式授权的 BOT、Flow 与项目；共用助手时对话记录严格按成员隔离，访客自动剥离记忆引用回执。',
        },
        {
          title: '宿主 4 层默认拒绝（Default-Deny）',
          desc: '权限 100% 由电脑宿主强制执行——你的工作私密 BOT、个人记忆、本机文件、Vault 密钥与远程更新宿主严格仅限本机管理员。',
        },
        {
          title: '高危由管理员把关，支持成员独立预算',
          desc: '共享成员触发的工具审批回流至管理员设备把关，默认屏蔽宿主全局 MCP/CUA，还可为每位成员设置每日 Token 或月度上限。',
        },
      ],
      imEyebrow: '7 大全双工免公网 IP 通道',
      imTitle: '个人微信扫码即连，团队通道自带实时进度卡与停止按钮。',
      imDesc:
        '设置页内嵌二维码 10 秒直连个人微信，同时内置飞书/Lark、企业微信 AI Bot、钉钉 Stream、Telegram、Slack Socket 与 Discord Gateway——支持双向图文与工作区文件收发，以及带停止按钮的流式进度卡片。',
      imSafetyNote:
        '同源外发防泄密铁律：桌面或手机插话立即撤回该轮外部 IM 外发资格，密码与 API Key 严格留在宿主加密保险库，绝不经聊天软件明文流转。',
    },
    s6: {
      eyebrow: '架构对比',
      title: '始终站在用户这一边。',
      lead: '兼具现代 AI Agent 的行动力，却不必交出你的文件、密钥、模型选择权与商用自由。',
      cols: ['对比维度', '搭把手（TideHand）', '典型云端托管 Agent', '典型单一厂商封闭客户端'],
      rows: [
        [
          '数据与密钥归属',
          '100% 本地优先 SQLite + 系统钥匙串 + 零触碰加密 Vault，请求直连所选模型商',
          '对话、文件与凭据长期托管在厂商云端',
          '强绑定单一云账号或受限存储',
        ],
        [
          '工作空间深度',
          'BOT 对话 + 动态子代理 + 文件夹项目（immutableDirs）+ 可视化 Flow + 分屏浏览器与 PTY 终端',
          '以单线对话或黑盒托管脚本为主',
          '偏重单一对话或编码孤岛',
        ],
        [
          '模型与路由生态',
          'Codex/Pi + ChatGPT SIWC + Claude + 7 套直登 + 本地模型 + ACP + 配额保留水位与步级接力',
          '绑定自家模型或加价代理',
          '预设模型少，缺少配额水位保护与自动接力',
        ],
        [
          '多端与实时掌控',
          'Mac/Windows + iOS/Android/平板双栏 + 灵动岛/实时更新 + mDNS/Tailscale/IPv6 + 无感中继迁移 + 手机远程更新宿主',
          '强依赖公网云服务，断外网不可用',
          '无原生移动/平板实时活动或仅靠单一云中转',
        ],
        [
          '家庭与多人共享',
          '一台电脑 → 多台手机与平板扫码共用，成员各用专属 BOT 与受控项目、会话隔离与独立预算（零云端账号）',
          '需每人注册账号并按人头付费订阅',
          '仅限单人全权，或需自建重型云端多租户后台',
        ],
        [
          '外部聊天入口',
          '个人微信扫码即连 + 飞书/企微/钉钉/Telegram/Slack/Discord，全双工图文文件与流式停止卡（免公网 IP）',
          '仅支持有限云 Webhook 集成',
          '缺失或需繁琐开放平台开发配置',
        ],
        [
          '权限与安全控制',
          '询问 / 工作区自动（离线沙箱 Shell）/ 完全访问（守住零底线保护）、语义审批卡与 Git 快照回滚',
          '权限边界不透明或云端沙箱受限',
          '无审批全权放行，或频繁弹窗失控',
        ],
        [
          '开源与分发信任',
          '全栈 Apache-2.0 商用友好开源、官方 Mac（Apple 签名公证）与 Windows 包、免域名自动 TLS 自建中继与可审计遥测',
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
          title: '本地优先 × 零触碰加密保险库（Vault）',
          desc: '所有对话、记忆与文件夹项目均存放在你自己的设备中；缺失密码或 API Key 通过受控卡片直接存入本机加密 Vault，绝不在聊天框明文粘贴，也不经第三方代转。',
          linkLabel: '查看 PRIVACY.md',
          href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/PRIVACY.md',
        },
        {
          title: '零底线防护、宿主 ACL 与 Git 快照',
          desc: '按 BOT 灵活设置询问 / 工作区自动（离线沙箱 Shell）/ 完全访问；即便开启完全访问，系统钥匙串、内部 SQLite、OAuth 令牌、immutableDirs 原件与家庭成员设备仍受零底线强保护。',
          linkLabel: '查看 SECURITY.md',
          href: 'https://github.com/FiftySea-Labs/tidehand/blob/main/docs/SECURITY.zh.md',
        },
        {
          title: '零知识 E2EE × 免域名 IP 自动 TLS 自建中继',
          desc: '远程链路全程采用 X25519 + Ed25519 + AES-256-GCM；支持 Docker、Cloudflare Workers 或免域名裸 IP:port 自动 TLS（SPKI 固定）自建中继，切换中继无感迁移无需重新配对。',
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
      eyebrow: '克制的个性化工艺 × 活体头像',
      title: '默认沉静，细节由你。',
      lead: '直接在本页实时试玩搭把手的 5 套双模中性主题、6 种克制强调色、7 款双潮搭手应用图标，以及 5 大风格包 336 款活体头像（216 款 BOT 伙伴 + 120 款 Flow 徽章）。',
    },
    s9: {
      eyebrow: '获取搭把手',
      title: '从本机开始，按你的节奏扩展。',
      lead: '免费、Apache-2.0 全栈开源，覆盖 Mac / Windows 电脑端与 iOS / Android 手机及平板端——桌面首启可离线试跑，手机端支持离线 Demo 模式体验。',
    },
    footer: {
      tagline: '冷静、本地优先的开源 AI 工作台——把对话 BOT、文件夹项目、可视化 Flow 与你和家人的设备自然相连。',
      cols: [
        {
          title: '产品',
          links: [
            { label: '使用场景总览', href: '/zh/use-cases/' },
            { label: '核心特性', href: '#features' },
            { label: 'BOT、项目与 Flow', href: '#workflows' },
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
