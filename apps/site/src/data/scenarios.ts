/**
 * Authoritative bilingual user-scenario data deck for TideHand / 搭把手.
 *
 * Every scenario is grounded strictly in shipped TideHand capabilities and
 * built-in Project Scenario Packs (`src/main/domains/projects/scenario-packs/builtins.ts`).
 */

import type { Lang } from './copy';

export const SCENARIO_IDS = [
  'software-engineering',
  'research-investing',
  'automation-briefings',
  'family-wechat',
  'content-knowledge',
  'hardware-lab',
] as const;

export type ScenarioId = (typeof SCENARIO_IDS)[number];
export type ScenarioIconKey = 'terminal' | 'book' | 'flow' | 'users' | 'pen' | 'cpu';
export type ScenarioTone = 'cobalt' | 'amber' | 'violet' | 'sage' | 'coral' | 'slate';

export interface ScenarioMetric {
  value: string;
  label: string;
}

export interface ScenarioPreviewStep {
  id: string;
  tabLabel: string;
  statusTag: string;
  headline: string;
  detail: string;
  primaryArtifact: string;
  guardrailNote: string;
  highlights: [string, string, string];
}

export interface ScenarioBeforeAfter {
  tag: string;
  before: string;
  after: string;
}

export interface ScenarioWorkflowMoment {
  stepNum: string;
  momentTitle: string;
  triggerLabel: string;
  promptExample: string;
  howItWorks: string;
  deliverable: string;
  safetyBoundary: string;
}

export interface ScenarioQuickstart {
  packTitle: string;
  packDetail: string;
  routingTitle: string;
  routingDetail: string;
  permissionTitle: string;
  permissionDetail: string;
  devicesTitle: string;
  devicesDetail: string;
}

export interface ScenarioContent {
  id: ScenarioId;
  icon: ScenarioIconKey;
  tone: ScenarioTone;
  chipLabel: string;
  chipHint: string;
  shortSummary: string;
  seoTitle: string;
  seoDescription: string;
  eyebrow: string;
  headline: string;
  lead: string;
  persona: string;
  modesUsed: string;
  devices: string;
  metrics: [ScenarioMetric, ScenarioMetric, ScenarioMetric];
  mobileCapture: string;
  mobileCaptureAlt: string;
  previewSteps: [ScenarioPreviewStep, ScenarioPreviewStep, ScenarioPreviewStep];
  beforeAfter: [ScenarioBeforeAfter, ScenarioBeforeAfter, ScenarioBeforeAfter];
  moments: ScenarioWorkflowMoment[];
  quickstart: ScenarioQuickstart;
  ctaTitle: string;
  ctaLead: string;
}

export interface ScenariosUiCopy {
  hubTitle: string;
  hubDescription: string;
  hubEyebrow: string;
  hubHeadline: string;
  hubLead: string;
  backHome: string;
  allUseCases: string;
  exploreScenario: string;
  downloadCta: string;
  quickstartCta: string;
  stageEyebrow: string;
  stageTitle: string;
  stageLead: string;
  stageInteractiveHint: string;
  compareEyebrow: string;
  compareTitle: string;
  beforeLabel: string;
  afterLabel: string;
  workflowEyebrow: string;
  workflowTitle: string;
  workflowLead: string;
  copyPromptLabel: string;
  copiedPromptLabel: string;
  howItWorksLabel: string;
  deliverableLabel: string;
  safetyLabel: string;
  quickstartEyebrow: string;
  quickstartTitle: string;
  quickstartLead: string;
  quickstartStepLabels: [string, string, string, string];
  otherScenariosEyebrow: string;
  otherScenariosTitle: string;
  personaLabel: string;
  modesLabel: string;
  devicesLabel: string;
}

export const SCENARIOS_UI: Record<Lang, ScenariosUiCopy> = {
  en: {
    hubTitle: 'Use Cases — TideHand',
    hubDescription:
      'Explore how TideHand adapts to software engineering, investment & academic research, automated briefings, family sharing & WeChat, content studios, and hardware labs — all 100% local-first.',
    hubEyebrow: 'Built for Real Daily Work',
    hubHeadline: 'One calm local workspace. Six ways people actually use it.',
    hubLead:
      'Pick the workflow closest to your day. Every scenario below runs directly on your Mac or Windows machine using TideHand’s shipped BOTs, Folder Projects, Visual Flows, and encrypted mobile pairing.',
    backHome: 'Home',
    allUseCases: 'Use Cases',
    exploreScenario: 'Explore workflow',
    downloadCta: 'Download TideHand',
    quickstartCta: '3-minute starter recipe',
    stageEyebrow: 'Inside the Workspace',
    stageTitle: 'See how a real task flows end-to-end.',
    stageLead:
      'Click through the three moments below to inspect the exact tools, outputs, and safety guardrails at work.',
    stageInteractiveHint: 'Interactive studio preview — switch steps below',
    compareEyebrow: 'Why Switch',
    compareTitle: 'Less glue work. Zero cloud surrender.',
    beforeLabel: 'Before',
    afterLabel: 'With TideHand',
    workflowEyebrow: 'A Day in Your Workflow',
    workflowTitle: 'Copy a real prompt and run it on your own machine.',
    workflowLead:
      'Concrete moments you can try minutes after installing — complete with real deliverables and local guardrails.',
    copyPromptLabel: 'Copy prompt',
    copiedPromptLabel: 'Copied',
    howItWorksLabel: 'Behind the scenes',
    deliverableLabel: 'Deliverable',
    safetyLabel: 'Guardrail',
    quickstartEyebrow: '3-Minute Setup',
    quickstartTitle: 'Start this workflow right after install.',
    quickstartLead:
      'Every setting below is built into TideHand out of the box — no glue scripts or cloud subscriptions required.',
    quickstartStepLabels: [
      '01 · Starter Pack',
      '02 · Model Routing',
      '03 · Permission Policy',
      '04 · Companion Devices',
    ],
    otherScenariosEyebrow: 'Keep Exploring',
    otherScenariosTitle: 'See what else TideHand handles locally.',
    personaLabel: 'Best for',
    modesLabel: 'Workspace modes',
    devicesLabel: 'Devices',
  },
  zh: {
    hubTitle: '使用场景 — 搭把手（TideHand）',
    hubDescription:
      '从真实用户场景出发了解搭把手（TideHand）：研发与代码协作、投研与学术深研、自动情报与工作流、家庭共享与微信随行、内容创作与知识库、硬件创客与 3D 实验室。',
    hubEyebrow: '从真实日常出发',
    hubHeadline: '一套冷静的本地工作台，六种即刻上手的真实用法。',
    hubLead:
      '选择最贴近你每天工作的场景。以下每一种用法都 100% 基于搭把手已上线能力——直接跑在你的 Mac 或 Windows 本机，数据与密钥永不离手。',
    backHome: '首页',
    allUseCases: '使用场景',
    exploreScenario: '进入场景详情',
    downloadCta: '下载搭把手开始使用',
    quickstartCta: '查看 3 分钟落地清单',
    stageEyebrow: '真实工作区演练',
    stageTitle: '看一个真实任务如何在本机一气呵成。',
    stageLead: '点击下方三个关键阶段，直观查看搭把手的界面联动、本地产物与安全护栏。',
    stageInteractiveHint: '桌面端实时交互微剧场 — 点击下方步骤切换',
    compareEyebrow: '解决核心痛点',
    compareTitle: '少做来回搬运，不交出数据主权。',
    beforeLabel: '以往方式',
    afterLabel: '使用搭把手',
    workflowEyebrow: '真实一天的工作流',
    workflowTitle: '复制一条真实指令，装上就能在本机跑起来。',
    workflowLead: '每一段都是开箱可试的真实工作流：看清幕后协作方式、最终落盘产物以及兜底安全边界。',
    copyPromptLabel: '复制指令',
    copiedPromptLabel: '已复制',
    howItWorksLabel: '幕后协作',
    deliverableLabel: '本地产物',
    safetyLabel: '安全边界',
    quickstartEyebrow: '3 分钟落地清单',
    quickstartTitle: '装完打开，按这四步就能跑通整套场景。',
    quickstartLead: '以下能力全部内置在搭把手安装包中，无需额外编写胶水脚本或注册云端账号。',
    quickstartStepLabels: ['01 · 起步场景包', '02 · 智能路由组合', '03 · 权限与安全边界', '04 · 协同端与通道'],
    otherScenariosEyebrow: '探索更多用法',
    otherScenariosTitle: '白天工作、晚上生活，看看搭把手还能帮你做什么。',
    personaLabel: '适合人群',
    modesLabel: '涉及模式',
    devicesLabel: '协同设备',
  },
};

export const SCENARIOS: Record<Lang, Record<ScenarioId, ScenarioContent>> = {
  en: {
    'software-engineering': {
      id: 'software-engineering',
      icon: 'terminal',
      tone: 'cobalt',
      chipLabel: 'Software Engineering',
      chipHint: 'Subagents, Split Browser, PTY & safe PR review',
      shortSummary:
        'Review PRs with parallel read-only subagents, verify localhost live inside the Split Browser & PTY dock, and keep every repo and secret local.',
      seoTitle: 'Software Engineering & Local Code Collaboration — TideHand',
      seoDescription:
        'Turn any local repository into a calm AI engineering studio with ephemeral subagents, sandboxed shell, Split Browser & PTY terminal, Git Savepoints, and Outbound MCP.',
      eyebrow: 'Use Case · Built-in Software Engineering Pack',
      headline: 'Turn your local repo into a calm, auditable engineering partner.',
      lead: 'Spawn parallel subagents to audit auth and tests, verify fixes live in the docked Split Browser and PTY terminal, and keep every diff, key, and quota floor under your own roof.',
      persona: 'Indie builders, full-stack engineers & tech leads',
      modesUsed: 'BOTs · Dynamic Subagents · Folder Projects · Split Browser & PTY',
      devices: 'Mac · Windows · iPhone / Android remote approvals',
      metrics: [
        { value: '1–6', label: 'Parallel ephemeral subagents per turn' },
        { value: '10%', label: 'Subscription quota floor stops silent overage' },
        { value: '0 B', label: 'Source code uploaded to third-party agent clouds' },
      ],
      mobileCapture: '/captures/overview-en.png',
      mobileCaptureAlt: 'TideHand engineering console and runtime overview',
      previewSteps: [
        {
          id: 'subagents',
          tabLabel: '01 · Parallel Subagent Audit',
          statusTag: '2 read-only subagents · 1.9s',
          headline: 'Spawn focused specialists without cluttering your sidebar',
          detail:
            'Your lead Engineering Partner dispatches isolated reviewer and test-hunter subagents on the current diff under monotonic read-only profiles — returning exact line-level risks in one calm brief.',
          primaryArtifact: 'PR #418 Auth & Regression Brief (3 findings · 0 files mutated)',
          guardrailNote: 'Monotonic read-only profile · Zero persistent BOT clutter',
          highlights: [
            'Spawns 1–6 ephemeral specialists with dedicated model slots',
            'Inline @src/auth/ chips cite exact repo paths at the caret',
            'Step-relay failover switches Claude → Codex cleanly on 429/5xx',
          ],
        },
        {
          id: 'split-browser',
          tabLabel: '02 · Split Browser & PTY Verify',
          statusTag: 'localhost:4321 · CDP attached',
          headline: 'Watch dev servers and inspect UI fixes side-by-side',
          detail:
            'Run tests in the isolated PTY terminal (⌘`) and open the live app inside the resizable right-side Split Browser Dock. Toggle Human Takeover for OAuth logins or detach the window without losing CDP.',
          primaryArtifact: 'Verified fix screenshot + 42/42 passing Vitest specs',
          guardrailNote: 'workspace_auto offline sandbox shell · Vault secrets never in chat',
          highlights: [
            'Persistent Chromium profile docked directly beside chat',
            'One-click Human Takeover for logins, 2FA & payment walls',
            'Automatic Git Savepoint snapshot before multi-file edits',
          ],
        },
        {
          id: 'inbox-approve',
          tabLabel: '03 · Single-Review Push & Mobile Handoff',
          statusTag: 'Inbox Pending · High-risk gate',
          headline: 'Step away and approve the release from your phone',
          detail:
            'Routine edits run smoothly inside your sandboxed workspace, while high-impact actions like git push or migrations queue in Unified Inbox for individual sign-off — reachable over E2EE from iPhone or Android.',
          primaryArtifact: 'Signed-off release/v0.2.4 push + handled audit record',
          guardrailNote: 'High-risk actions enforce single review · Full Access still protects Keychain',
          highlights: [
            'Unified Inbox groups Approvals, Fixes & Unread replies cleanly',
            'Live Activity on iOS / Android tracks long test suites on Lock Screen',
            'Expose BOTs & memory to Claude Code / Cursor via Outbound MCP',
          ],
        },
      ],
      beforeAfter: [
        {
          tag: 'Review & Context',
          before:
            'Copy-pasting stack traces across browser tabs while cloud coding agents burn through paid overage silently.',
          after:
            'Bind your local folder directly, cite @files inline, protect subscription pools with a 10% quota reserve floor, and relay 5xx/429 errors without losing confirmed steps.',
        },
        {
          tag: 'Browser & Terminal Loop',
          before:
            'Juggling three terminal windows and a headless browser that dies the moment a login page or captcha appears.',
          after:
            'Dock the persistent Chromium browser and PTY terminal (⌘`) right inside TideHand — take over manually in one click, then hand control right back.',
        },
        {
          tag: 'Safety & Tooling',
          before:
            'All-or-nothing auto-approval that makes you nervous about prod scripts, SSH keys, or macOS Keychain access.',
          after:
            'Workspace Auto runs routine commands in an offline OS sandbox while zero-floor protections lock out Keychains, OAuth tokens, and unapproved pushes — with Git Savepoints ready.',
        },
      ],
      moments: [
        {
          stepNum: '01',
          momentTitle: 'Before merging a risky pull request',
          triggerLabel: 'BOT + Dynamic Subagents',
          promptExample:
            'Inspect @src/main/auth/ and our latest diff. Spawn two read-only subagents: one for privilege-escalation paths, one for missing edge-case tests. Summarize concrete fixes first.',
          howItWorks:
            'TideHand spawns two ephemeral subagents in parallel with read-only permissions, merges their findings into an editorial document with jumpable headings, and keeps your sidebar spotless.',
          deliverable: 'Structured security & test-gap checklist with file:line citations',
          safetyBoundary: 'Read-only subagent profile; zero files modified until you say go',
        },
        {
          stepNum: '02',
          momentTitle: 'Reproducing a layout or API regression locally',
          triggerLabel: 'Split Browser Dock + PTY (⌘`)',
          promptExample:
            'Start the local dev server in the workspace terminal, open http://localhost:4321 in the Split Browser, verify the dark-mode header at 1280px and 375px, and capture before/after screenshots.',
          howItWorks:
            'The built-in persistent browser docks right beside the transcript so you watch clicks and layout checks live, and can press Take Over at any second without restarting CDP.',
          deliverable: 'Verified UI patch + side-by-side screenshots saved to workspace',
          safetyBoundary: 'Workspace Auto sandbox + automatic Git Savepoint before edits',
        },
        {
          stepNum: '03',
          momentTitle: 'Sharing context with Claude Code, Cursor, or Codex',
          triggerLabel: 'Outbound MCP Server',
          promptExample:
            'Save our architecture decision and rollback steps into Project Shared Memory so my external IDE agent can query it over local Outbound MCP.',
          howItWorks:
            'Enable TideHand’s loopback Outbound MCP server once in Settings to expose scoped BOTs, memories, Projects, and Flows to external local AI tools with zero Vault exposure.',
          deliverable: 'Single-writer Project Shared Memory queryable from any local IDE agent',
          safetyBoundary: 'Loopback-only, opt-in, scope-gated 8 tools, zero Vault secrets exposed',
        },
      ],
      quickstart: {
        packTitle: 'Software Engineering Pack (`software-engineering-v1`)',
        packDetail:
          'Bind your repository folder in Projects to unlock Design Doc, PR Review, and Bug Triage quick actions plus a dedicated Engineering Partner BOT.',
        routingTitle: 'Claude / ChatGPT SIWC + Local Fallback',
        routingDetail:
          'Pair your coding subscription with a pay-as-you-go API key or local Ollama, and set a 10% Quota Reserve Floor to avoid surprise overage.',
        permissionTitle: 'Workspace Auto + Git Savepoints',
        permissionDetail:
          'Auto-runs in-workspace reads, edits, and offline-sandboxed tests while routing network commands and git pushes to Unified Inbox.',
        devicesTitle: 'Mac / Windows Host + Mobile Live Activity',
        devicesDetail:
          'Monitor long build or refactor runs from iPhone/Android Lock Screen and approve release gates remotely over X25519 E2EE.',
      },
      ctaTitle: 'Bring calm rigor back to your local dev loop.',
      ctaLead:
        'Download TideHand free under Apache-2.0 — connect the models you already pay for and bind your first repo in under a minute.',
    },

    'research-investing': {
      id: 'research-investing',
      icon: 'book',
      tone: 'amber',
      chipLabel: 'Research & Investing',
      chipHint: 'Immutable PDFs, [p.N] notes & iPad light editing',
      shortSummary:
        'Keep original filings and papers locked read-only, jump bidirectionally between PDF pages and *.notes.md, extract tables with Vision, and review on iPad.',
      seoTitle: 'Investment & Academic Research Workspace — TideHand',
      seoDescription:
        'Bind any local research folder with immutableDirs source protection, zero-CDN PDF.js [p.N] citations, Vision table extraction, shared project memory, and E2EE iPad editing.',
      eyebrow: 'Use Case · Investing & Academic Research Packs',
      headline: 'Keep originals untouched. Turn dense PDFs into living research.',
      lead: 'Bind your existing research folder with zero intrusion: lock filings and papers read-only, extract financial tables and [p.N] citations into companion *.notes.md, and keep reading on iPad over E2EE.',
      persona: 'Equity analysts, independent investors, graduate researchers & scholars',
      modesUsed: 'Folder Projects · PDF.js Deep Reader · Vision OCR · Scheduled Briefs',
      devices: 'Mac · Windows · iPad Split-View · iPhone / Android',
      metrics: [
        { value: '100%', label: 'Original filings protected by immutableDirs' },
        { value: '[p.N]', label: 'Bidirectional PDF page citation jumps' },
        { value: '0 CDN', label: 'Zero-egress offline PDF.js & KaTeX math' },
      ],
      mobileCapture: '/captures/library-en.png',
      mobileCaptureAlt: 'TideHand Workspace Library and research documents',
      previewSteps: [
        {
          id: 'immutable',
          tabLabel: '01 · Zero-Intrusion Folder Lock',
          statusTag: 'immutableDirs · Read-only sources',
          headline: 'Drop filings & papers in — AI can never overwrite them',
          detail:
            'Point TideHand at ~/Research/Q4-Portfolio or ~/Papers/2026. Lightweight manifests live in .tidehand/ while source folders stay hard-locked via immutableDirs; every AI summary writes cleanly to sibling *.notes.md.',
          primaryArtifact: '04-Research/q4-10k.pdf (locked) → q4-10k.notes.md (synced)',
          guardrailNote: 'Hard immutableDirs enforcement · SQLite FTS5 stays out of cloud-sync folders',
          highlights: [
            'Bind existing Obsidian, Dropbox, or iCloud folders without moving files',
            'YAML Frontmatter turns folder notes into filterable smart tables',
            'Full-project FTS5 + pinyin search finds quotes in milliseconds',
          ],
        },
        {
          id: 'pdf-vision',
          tabLabel: '02 · PDF [p.N] & Vision Table Extract',
          statusTag: 'PDF.js · Vision OCR active',
          headline: 'Verify every claim with one-click page jumps',
          detail:
            'Read dense 120-page filings and academic papers side-by-side with companion notes. Clip exact passages, run Vision OCR on complex scanned tables, and click any [p.14] anchor to verify the source page.',
          primaryArtifact: 'Extracted Q4 segment margin CSV + 6 verified [p.N] citations',
          guardrailNote: 'Offline PDF.js & KaTeX rendering — confidential filings never leave your machine',
          highlights: [
            'Bidirectional [p.N] citation jump between PDF canvas and notes',
            'Vision OCR turns scanned charts & balance sheets into clean Markdown/CSV',
            'Single-writer Project Shared Memory remembers thesis assumptions across chats',
          ],
        },
        {
          id: 'ipad-sync',
          tabLabel: '03 · Pre-Market Brief & iPad Reading',
          statusTag: 'E2EE iPad Split-View · SHA-256 lock',
          headline: 'Approve daily briefs and annotate thesis notes on the couch',
          detail:
            'Scheduled Flows summarize newly dropped PDFs or pre-market watchlists only after owner SHA-256 sign-off. Open the exact same Project on iPad or iPhone to browse PDFs, light-edit thesis.md, and ask follow-ups.',
          primaryArtifact: 'Pre-market watchlist brief + updated thesis-2026.md (SHA-256 safe)',
          guardrailNote: 'Synced automations stay frozen until owner SHA-256 approval',
          highlights: [
            'Browse project trees & light-edit Markdown/CSV up to 1 MiB on Mobile/iPad',
            'SHA-256 conflict locking prevents accidental overwrites across devices',
            'Export polished thesis memos directly to clean HTML or PDF',
          ],
        },
      ],
      beforeAfter: [
        {
          tag: 'Source Integrity',
          before:
            'Uploading proprietary filings or unpublished manuscripts to third-party PDF chat sites that lose exact page provenance.',
          after:
            'Keep every PDF on your own disk under immutableDirs protection, with offline PDF.js rendering and clickable [p.N] citations anchored in sibling *.notes.md.',
        },
        {
          tag: 'Fragmented Notes',
          before:
            'Key thesis metrics scattered across 15 disconnected chat threads that forget what you concluded last week.',
          after:
            'Single-writer Project Shared Memory and YAML Frontmatter tables unify every holding, paper, and trade journal inside one searchable local directory.',
        },
        {
          tag: 'Mobile Continuity',
          before: 'Research stays trapped on your desktop until you manually export copies to read on a tablet.',
          after:
            'Open the live Project folder on iPad or iPhone over zero-knowledge E2EE, read PDFs, edit Markdown/CSV with conflict locks, and chat with the bound Research Analyst.',
        },
      ],
      moments: [
        {
          stepNum: '01',
          momentTitle: 'When a 120-page annual report or paper drops',
          triggerLabel: 'Folder Project + PDF.js + Vision OCR',
          promptExample:
            'Read @04-Research/q4-earnings.pdf using page rendering for the segment tables. Write a structured companion note to q4-earnings.notes.md with [p.N] citations for every revenue driver and risk factor.',
          howItWorks:
            'TideHand reads the locked PDF locally, invokes Vision table extraction on dense financial grids, and saves an auditable Markdown companion note linked directly to the original pages.',
          deliverable: 'q4-earnings.notes.md with clickable [p.N] anchors & clean Markdown tables',
          safetyBoundary: '04-Research/ locked by immutableDirs; original PDF is strictly read-only',
        },
        {
          stepNum: '02',
          momentTitle: 'Synthesizing across ten papers or holdings',
          triggerLabel: 'FTS5 Search + Frontmatter Tables',
          promptExample:
            'Search across all *.notes.md in this Project for margin guidance changes and methodology caveats. Update @holdings.csv and propose two additions to Project Shared Memory.',
          howItWorks:
            'Local FTS5 scans every note in milliseconds, edits holdings.csv with SHA-256 conflict checks and per-hunk diff history, and routes memory updates through single-writer governance.',
          deliverable: 'Cross-source comparison table + tracked CSV diff + shared memory update',
          safetyBoundary: 'AI Change Timeline supports per-hunk undo; specialist proposals review in Inbox',
        },
        {
          stepNum: '03',
          momentTitle: 'Before market open or lab seminar',
          triggerLabel: 'Approved Schedule + iPad E2EE',
          promptExample:
            'Every weekday at 8:00 AM, check for newly added PDFs in 04-Research/ and summarize any ticker updates on my watchlist into a 5-bullet brief.',
          howItWorks:
            'A quiet schedule watches for real changes (staying silent when nothing changed) and delivers the concise digest to your Desktop Inbox and iPhone/iPad simultaneously.',
          deliverable: 'Dated pre-market or literature digest saved inside the Project',
          safetyBoundary: 'Owner SHA-256 automation sign-off + quiet-when-unchanged zero-noise guard',
        },
      ],
      quickstart: {
        packTitle: 'Investment Research (`investing-v1`) or Academic (`academic-research-v1`)',
        packDetail:
          'Creates clean inbox, immutable sources, notes, and journal folders with pre-wired PDF digest & watchlist quick actions.',
        routingTitle: 'Long-Context Reasoning + Vision Model',
        routingDetail:
          'Use a high-accuracy reasoning model for synthesis with 500K soft-cap auto-compaction and a Vision-capable route for scanned tables.',
        permissionTitle: 'Workspace Auto + `immutableDirs`',
        permissionDetail:
          'Mark your filings/papers directory immutable so AI freely writes sibling *.notes.md while originals remain mathematically untouchable.',
        devicesTitle: 'Desktop Studio + iPad Split-View',
        devicesDetail:
          'Pair your iPad via QR or 8-char code to read PDFs, edit Markdown notes, and share web links directly into your Project inboxDir.',
      },
      ctaTitle: 'Build a research library that compounds for years.',
      ctaLead: 'Plain local files, verified page citations, and zero vendor lock-in — ready in one download.',
    },

    'automation-briefings': {
      id: 'automation-briefings',
      icon: 'flow',
      tone: 'violet',
      chipLabel: 'Automated Briefings',
      chipHint: 'Visual DAG Flows, 0-token guards & Live Activities',
      shortSummary:
        'Turn recurring monitoring and weekly reports into visual DAG Flows with zero-token pre-checks, approval gates, and live Lock Screen progress.',
      seoTitle: 'Automated Briefings & Visual DAG Flows — TideHand',
      seoDescription:
        'Build auditable multi-step AI Flows conversationally with zero-token checkScript guards, Yes/No quality loops, Top Status Island, iOS Live Activities, and IM delivery.',
      eyebrow: 'Use Case · Visual DAG Flows & AI Flow Builder',
      headline: 'Automate recurring briefs without burning tokens or trust.',
      lead: 'Describe a recurring workflow once in the AI Flow Builder drawer. TideHand skips empty runs at zero token cost, pauses for your sign-off before publishing, and streams live progress to your Status Island and Lock Screen.',
      persona: 'Product managers, operators, founders & market watchers',
      modesUsed: 'Visual DAG Flows · AI Flow Builder · Unified Inbox · Workspace Library',
      devices: 'Mac · Windows · iOS Dynamic Island · Android Live Updates · 7 IM Apps',
      metrics: [
        { value: '0 tok', label: 'Empty schedule ticks skipped via checkScript' },
        { value: '2/5', label: 'Determinate DAG step progress on Lock Screen' },
        { value: '7 IMs', label: 'WeChat, Feishu, Slack, Telegram, Discord & more' },
      ],
      mobileCapture: '/captures/flow-canvas-en.png',
      mobileCaptureAlt: 'TideHand Visual DAG Flow canvas',
      previewSteps: [
        {
          id: 'flow-builder',
          tabLabel: '01 · Conversational DAG Design',
          statusTag: 'AI Flow Builder · Step Diff',
          headline: 'Edit multi-step pipelines in plain language beside the canvas',
          detail:
            'Click any step on the full-bleed DAG canvas and ask the AI Flow Builder drawer to add parallel fetch branches, a deterministic quality gate, or an approval checkpoint — with visual step diffs and one-click version rollback.',
          primaryArtifact: 'Morning Market Digest v3 (5 steps · parallel gather + Yes/No gate)',
          guardrailNote: 'Versioned Flow definitions · One-click rollback · Durable step checkpoints',
          highlights: [
            'Parallel branches, loop back-edges & typed answerSpec outputs',
            'Deterministic conditionExpr evaluates scores without extra LLM calls',
            'Step-level checkpoints resume cleanly without re-running past nodes',
          ],
        },
        {
          id: 'zero-token',
          tabLabel: '02 · Zero-Token Guard & Live Island',
          statusTag: 'checkScript · Warm Glass Island',
          headline: 'Skip empty ticks for free; watch active runs quietly',
          detail:
            'An owner-approved checkScript verifies whether anything actually changed before waking a model. When a run fires, your Desktop Top Status Island and iOS Dynamic Island show calm human-readable progress (2/5) — zero raw JSON.',
          primaryArtifact: '4 silent skipped runs · 1 live run tracked at 2/5 steps (0:24)',
          guardrailNote: 'Sanitized human-readable telemetry · Auto-quiet when viewing active chat',
          highlights: [
            'Zero-token pre-run guard eliminates wasted cron spend',
            'Warm Glass Top Status Island expands strictly on click',
            'iOS Live Activities & Android Live Updates work with zero GMS',
          ],
        },
        {
          id: 'approve-ship',
          tabLabel: '03 · Inbox Sign-Off, Library & IM Push',
          statusTag: 'Approval Gate → Library + Feishu/Slack',
          headline: 'Approve once; archive locally and notify your channel',
          detail:
            'Before any brief leaves your machine, the Flow pauses at an explicit approval checkpoint in Unified Inbox. Approve with one click to archive the report in Workspace Library and deliver a clean summary to Feishu, Slack, Telegram, or WeChat.',
          primaryArtifact: 'Archived PDF/Markdown brief + verified IM delivery receipt',
          guardrailNote: 'Same-origin IM isolation · Explicit per-schedule push opt-in',
          highlights: [
            'Unified Library indexes reports, charts, Office docs & videos',
            'Streaming progress cards with Stop buttons on team IM channels',
            'Public Webhook Relay triggers Flows safely with zero open ports',
          ],
        },
      ],
      beforeAfter: [
        {
          tag: 'Cron Waste & Noise',
          before:
            'Scheduled AI agents wake up every hour, burn API credits summarizing "nothing new", and spam your chat history.',
          after:
            'Owner-approved checkScript guards skip empty ticks at 0 tokens, and silentByDefault collapses quiet check-ins so you only hear when something matters.',
        },
        {
          tag: 'Black-Box Runs',
          before:
            'Cloud automation tools hide which prompt failed, swallow partial work, and force you to re-run from scratch.',
          after:
            'Full visual DAG traces in Flow Runs inspect every step input, duration, and output — with durable checkpoints and one-click version rollback.',
        },
        {
          tag: 'Uncontrolled Publishing',
          before:
            'Either you manually copy-paste every report into Slack/WeChat, or let an unattended bot post unreviewed hallucinations.',
          after:
            'Drop a native Approval node before delivery: review the finished artifact in Unified Inbox (or on your phone), then release it in one tap.',
        },
      ],
      moments: [
        {
          stepNum: '01',
          momentTitle: '08:30 AM — Competitor & release radar',
          triggerLabel: 'Visual Flow + checkScript',
          promptExample:
            'Create a weekday 8:30 AM Flow: run a zero-token checkScript against these 4 RSS/release feeds; if new entries exist, synthesize a 5-bullet executive brief, verify every link, pause for my approval, then save to Library and post to Feishu.',
          howItWorks:
            'TideHand drafts the complete 5-node DAG in the canvas with explicit guardrails, durable checkpoints, and a pre-configured Inbox sign-off step.',
          deliverable: 'Reusable versioned Flow + daily archived brief in Workspace Library',
          safetyBoundary: 'Explicit approval checkpoint before any external IM delivery',
        },
        {
          stepNum: '02',
          momentTitle: 'Mid-day — External webhook triage',
          triggerLabel: 'Zero-Knowledge Webhook Relay',
          promptExample:
            'Bind a Webhook trigger to my Incident Triage Flow so incoming alerts classify severity via a fast model, enrich logs in parallel, and only ping me on P0/P1.',
          howItWorks:
            'Cloudflare-compatible zero-knowledge Webhook Relay wakes your local Flow without exposing your home IP or opening firewall ports.',
          deliverable: 'Triaged incident brief with P0/P1 escalation card in Unified Inbox',
          safetyBoundary: 'Encrypted relay payload · Local host executes strictly under Flow policy',
        },
        {
          stepNum: '03',
          momentTitle: 'Friday 4:30 PM — Automated weekly wrap-up',
          triggerLabel: 'Temporary Schedule (endAt) + Library',
          promptExample:
            'Set up a temporary Friday 4:30 PM weekly rollup through the end of Q4 that gathers this week’s Library notes and commits into a shareable team update.',
          howItWorks:
            'Temporary schedules automatically close out after endAt with a zero-LLM closure note and tidy up after 7 days while preserving all generated reports.',
          deliverable: 'Weekly Markdown + HTML report ready to copy or share as a 2× long image',
          safetyBoundary: 'Auto-expiring schedule with merged occurrence & trial audit trail',
        },
      ],
      quickstart: {
        packTitle: 'AI Flow Builder + Starter Flow Templates',
        packDetail:
          'Open the Flows tab, describe your routine in one sentence, and inspect the generated DAG before running your first trial.',
        routingTitle: 'Fast Model (Gather) + Reasoning Model (Synthesize)',
        routingDetail:
          'Assign fast, low-cost models to fetch/classify nodes and reserve your best reasoning model for final synthesis.',
        permissionTitle: 'Ask / Workspace Auto + Approval Node',
        permissionDetail:
          'Keep read/gather steps automatic inside your workspace and add a native Approval gate before any external write or IM send.',
        devicesTitle: 'Desktop Status Island + Mobile Live Activities + IM',
        devicesDetail:
          'Follow live step ratios (e.g. 2/5) on macOS Top Status Island and iOS/Android Lock Screen, and optionally push results to 7 IM channels.',
      },
      ctaTitle: 'Put your weekly busywork on auditable autopilot.',
      ctaLead:
        'Visual DAGs, zero-token guards, and local-first privacy — download TideHand and run your first Flow today.',
    },

    'family-wechat': {
      id: 'family-wechat',
      icon: 'users',
      tone: 'sage',
      chipLabel: 'Family & WeChat',
      chipHint: 'One host at home, 4-layer ACL & WeChat QR',
      shortSummary:
        'Configure AI models once on your home computer. Family members scan a QR code on phone, tablet, or Personal WeChat to use their own isolated BOTs.',
      seoTitle: 'Family AI Sharing & Personal WeChat Companion — TideHand',
      seoDescription:
        'Share one local Mac or Windows TideHand host safely with family phones, tablets, and Personal WeChat — with 4-layer default-deny Host ACL, isolated chats, and member budgets.',
      eyebrow: 'Use Case · Household Sharing & 7 Full-Duplex IMs',
      headline: 'Set up AI once at home. Let your whole family use it effortlessly.',
      lead: 'No cloud accounts, no extra per-seat subscriptions, no API keys to explain to parents. Pair phones and tablets by QR code — or connect Personal WeChat in 10 seconds — while 4-layer Host ACL keeps your work completely invisible.',
      persona: 'Tech-savvy partners, parents & families sharing one home computer',
      modesUsed: 'Dedicated Family BOTs · 4-Layer Host ACL · Personal WeChat · LAN / E2EE',
      devices: '1 Home Mac / Windows Host → Multiple iPhones, iPads, Androids & WeChat',
      metrics: [
        { value: '1 Host', label: 'Serves every family phone & tablet at home' },
        { value: '4-Layer', label: 'Default-deny Host ACL isolates work & keys' },
        { value: '10 s', label: 'Personal WeChat QR connect — no public IP' },
      ],
      mobileCapture: '/captures/weixin-qr-en.png',
      mobileCaptureAlt: 'TideHand Personal WeChat QR connection and mobile sharing',
      previewSteps: [
        {
          id: 'acl-boundary',
          tabLabel: '01 · 4-Layer Host ACL Isolation',
          statusTag: 'Default-Deny · Owner vs Guest',
          headline: 'Your work stays strictly yours; family gets clean simplicity',
          detail:
            'Create dedicated BOTs like Home Concierge, Travel Planner, or Homework Tutor and grant them to specific paired devices. Enforced inside your host: private work BOTs, personal memories, Vault secrets, and host files never exist for guests.',
          primaryArtifact: 'Partner Device: 2 granted BOTs · 0 work files visible · $10/mo cap',
          guardrailNote: 'Memory read receipts stripped for guests · Host MCP/CUA blocked',
          highlights: [
            'Per-member isolated conversation histories even on shared BOTs',
            'Per-member daily token or monthly USD spend budgets',
            'Scoped Project sharing with per-member excludedSubdirs hiding',
          ],
        },
        {
          id: 'lan-wechat',
          tabLabel: '02 · mDNS Wi-Fi Direct & WeChat QR',
          statusTag: 'LAN 4ms · Personal WeChat Full-Duplex',
          headline: 'Instant on home Wi-Fi; reachable in WeChat anywhere',
          detail:
            'At home, paired phones auto-discover your desktop over mDNS (green dot, ~4ms). Stepping outside switches seamlessly to X25519 E2EE relay (blue dot). Parents who prefer WeChat can simply send voice notes, photos, or questions directly in chat.',
          primaryArtifact: 'Photo of fridge ingredients → 3 dinner recipes + shopping checklist',
          guardrailNote: 'Same-Origin Isolation: Desktop/Mobile replies never leak to WeChat',
          highlights: [
            'Zero cloud accounts or complex configuration for family members',
            'Bidirectional photos & workspace files over Personal WeChat',
            'Try Offline Demo Mode on Mobile immediately before pairing',
          ],
        },
        {
          id: 'owner-gate',
          tabLabel: '03 · Owner-Guarded Approvals & Updates',
          statusTag: 'Owner Phone Sign-Off · Remote Host OTA',
          headline: 'Stay in quiet control from your own pocket',
          detail:
            'If a family BOT ever requests a sensitive tool action, approval routes straight to the Owner’s desktop or phone — never the guest’s screen. You can even update your home desktop host remotely from your phone.',
          primaryArtifact: 'Owner-approved safe action + remote host update complete',
          guardrailNote: 'Remote host updates & permission widening remain strictly Owner-only',
          highlights: [
            'High-risk approvals always delegate back to Owner devices',
            'Zero raw API keys or passwords ever leave your host Keychain/Vault',
            'Self-host your own relay on Docker, CF Workers, or bare IP Auto-TLS',
          ],
        },
      ],
      beforeAfter: [
        {
          tag: 'Cost & Setup Friction',
          before:
            'Paying $20/month per family member or walking parents through VPNs, cloud accounts, and model pickers.',
          after:
            'Configure your models once on one home Mac or Windows PC. Family scans a QR code or messages Personal WeChat and starts chatting immediately.',
        },
        {
          tag: 'Privacy Boundaries',
          before:
            'Sharing one login exposes all your work chats, personal memories, and sensitive files to everyone in the household.',
          after:
            'Default-deny 4-layer Host ACL strictly separates each member’s chats, hides ungranted BOTs/folders, strips memory receipts, and enforces spend caps.',
        },
        {
          tag: 'Staying Connected',
          before:
            'Self-hosted web UIs break the moment you leave home Wi-Fi or require port-forwarding and domain certificates.',
          after:
            'Auto-discovers over mDNS on home Wi-Fi and switches seamlessly to zero-knowledge E2EE relay outside — zero port forwarding needed.',
        },
      ],
      moments: [
        {
          stepNum: '01',
          momentTitle: 'Weekend trip planning with your partner on iPad',
          triggerLabel: 'Shared Family BOT + Scoped Project',
          promptExample:
            'Plan a relaxed 4-day Kyoto itinerary with kid-friendly restaurants, train transfers, and rainy-day backups. Save the checklist into our shared Family-Trips folder.',
          howItWorks:
            'Your partner chats from their iPhone or iPad with the granted Travel BOT; notes land cleanly in the shared trip folder while your private work folders remain completely hidden.',
          deliverable: 'Shared kyoto-itinerary.md readable & editable by both partners on Mobile',
          safetyBoundary: 'Scoped Project access + excludedSubdirs keeps unrelated directories invisible',
        },
        {
          stepNum: '02',
          momentTitle: 'Parents sending a photo via Personal WeChat',
          triggerLabel: 'Personal WeChat QR · Full-Duplex Media',
          promptExample:
            '[Send photo of medicine label or appliance manual in WeChat] Explain the dosage instructions and precautions in simple, large-print bullet points.',
          howItWorks:
            'Full-duplex WeChat integration receives the image directly on your home host, runs your configured vision model locally/directly, and replies clearly in the same chat.',
          deliverable: 'Clear, calm step-by-step reply right inside WeChat',
          safetyBoundary: 'Same-Origin Isolation + zero cloud storage of family photos on TideHand servers',
        },
        {
          stepNum: '03',
          momentTitle: 'Keeping home AI reliable while you travel',
          triggerLabel: 'E2EE Relay + Remote Host Update',
          promptExample:
            'Check my home desktop’s quota balance and update TideHand Desktop remotely from my phone when a new release arrives.',
          howItWorks:
            'As Owner, you monitor model balances, switch relays seamlessly without re-pairing family phones, and trigger signed Desktop host updates right from Mobile.',
          deliverable: 'Up-to-date home host with uninterrupted family access',
          safetyBoundary: 'Owner-only remote host OTA + offline RSA-SHA256 signature verification',
        },
      ],
      quickstart: {
        packTitle: 'Personal Ops (`personal-ops-v1`) + Dedicated Family BOTs',
        packDetail:
          'Create 1–2 friendly BOTs (e.g. Home Concierge, Study Helper) with custom living avatars so family recognizes each helper at a glance.',
        routingTitle: 'ChatGPT SIWC / Claude + Everyday Fast Pool',
        routingDetail:
          'Route everyday family questions to a fast, affordable model pool and cap per-member monthly usage in Host ACL settings.',
        permissionTitle: 'Ask Mode + 4-Layer Default-Deny Host ACL',
        permissionDetail:
          'Grant only selected BOTs and folders to each paired phone/tablet; keep host shell, MCP, CUA, and Vault strictly Owner-only.',
        devicesTitle: 'QR Pairing + Personal WeChat Connect',
        devicesDetail:
          'Install TideHand on iOS (TestFlight) or Android (APK) for QR pairing, and scan the inline QR code in Settings → Channels for Personal WeChat.',
      },
      ctaTitle: 'Give everyone at home calm, private AI — from one computer.',
      ctaLead:
        'Zero cloud accounts, zero per-seat markup, 100% open source. Download Desktop & Mobile to pair in under a minute.',
    },

    'content-knowledge': {
      id: 'content-knowledge',
      icon: 'pen',
      tone: 'coral',
      chipLabel: 'Content & Knowledge',
      chipHint: 'Live Markdown, audio [mm:ss], AI Diff & 2× share',
      shortSummary:
        'Write in plain Markdown with [[wiki-links]], transcribe long interviews with [mm:ss] jumps, rewrite selections with inline AI diffs, and export 2× long images.',
      seoTitle: 'Content Studio & Local Knowledge Base — TideHand',
      seoDescription:
        'Turn a local Markdown folder into a distraction-free AI writing studio with Obsidian-style Live Preview, long-audio transcription, FTS5 search, inline AI diff rewrite, Read Aloud TTS, and 2x long-image sharing.',
      eyebrow: 'Use Case · Content Studio & Personal Knowledge Packs',
      headline: 'Write in plain local Markdown. Let AI edit beside you, never over you.',
      lead: 'Keep every draft, interview recording, and evergreen note in your own folder. Edit with Live Preview and [[wiki-links]], transcribe hour-long audio into clickable [mm:ss] notes, rewrite highlighted paragraphs with per-hunk diffs, and share 2× editorial long images.',
      persona: 'Newsletter authors, podcasters, technical writers & lifelong learners',
      modesUsed: 'Folder Projects · Live Preview Editor · Audio Transcription · Read Aloud TTS',
      devices: 'Mac · Windows · iPhone & iPad capture & share sheet',
      metrics: [
        { value: '[mm:ss]', label: 'Clickable timestamps from long audio notes' },
        { value: '2× PNG', label: 'Themed editorial long-image export' },
        { value: '100%', label: 'Plain .md files — zero proprietary lock-in' },
      ],
      mobileCapture: '/captures/memory-en.png',
      mobileCaptureAlt: 'TideHand editorial workspace and memory companion',
      previewSteps: [
        {
          id: 'live-markdown',
          tabLabel: '01 · Live Preview & Audio [mm:ss]',
          statusTag: 'CodeMirror 6 · Dual-track transcription',
          headline: 'From messy voice memos and clippings to structured outlines',
          detail:
            'Drop interview audio or mobile OS share-sheet clips straight into your inbox folder. Dual-track transcription generates timestamped [mm:ss] companion notes while [[wiki-link#heading]] completion connects ideas across your archive.',
          primaryArtifact: 'ep42-interview.notes.md (48m audio · 12 clickable [mm:ss] clips)',
          guardrailNote: 'Host-isolated drafts + SHA-256 conflict lock · Zero cloud vendor lock-in',
          highlights: [
            'Read | Live Preview | Split | Source modes with outline TOC & backlinks',
            'Multi-image, PDF & HTML paste with relative asset bundling',
            'Full-project FTS5 + pinyin search across notes, frontmatter & transcripts',
          ],
        },
        {
          id: 'inline-diff',
          tabLabel: '02 · Inline AI Diff & Voice Proofing',
          statusTag: 'Inline Rewrite · Local Neural TTS',
          headline: 'Tighten prose with surgical diffs and listen back aloud',
          detail:
            'Highlight any stiff paragraph to invoke inline AI rewrite — inspect exact green/red word diffs and accept or revert per hunk. Then hit Read Aloud (zero-setup System voice, local Kokoro/Matcha neural TTS, or BYOK Cloud TTS) to hear pacing flaws immediately.',
          primaryArtifact: 'article-draft.md · 3 accepted hunks · 1 reverted · 1.25× TTS check',
          guardrailNote: 'Per-hunk AI Change Timeline undo · Voice dictation keeps failed audio for retry',
          highlights: [
            'Editorial Partner BOT matches your tone via auto-saved style memories',
            'Local neural TTS runs offline at 0.75×–2.0× speed with lookahead playback',
            'Native interactive GFM tables, KaTeX math & offline Mermaid diagrams',
          ],
        },
        {
          id: 'publish-share',
          tabLabel: '03 · HTML / PDF & 2× Long-Image Share',
          statusTag: 'Multi-message Select · Clasp Tide Footer',
          headline: 'Export cleanly to web, newsletter, or social feeds',
          detail:
            'Preview standalone HTML drafts directly on stage, export crisp Rich Text / HTML / PDF documents, or select key conversation exchanges to render a themed 2× retina long-image PNG ready for social sharing.',
          primaryArtifact: 'newsletter-issue-19.pdf + themed 2× social long-image PNG',
          guardrailNote: 'Personal locations & private A2UI metadata automatically stripped on export',
          highlights: [
            'Consistent Stone Light/Dark 2× PNG long-image renderer on Desktop & Mobile',
            'Direct HTML file preview with bounded same-folder CSS/JS/image bundling',
            'Capture stray sparks anytime via ⌘⇧Space Mini Dock or iOS Share Sheet',
          ],
        },
      ],
      beforeAfter: [
        {
          tag: 'Voice & Style Loss',
          before:
            'Asking a chatbot to "rewrite the whole post" flattens your voice and forces you to hunt down what it changed.',
          after:
            'Select only the paragraph you want sharpened: inline AI Diff shows exact insertions and deletions with per-hunk revert, backed by your style memories.',
        },
        {
          tag: 'Scattered Source Material',
          before: 'Podcast audio in one app, web clips in another, drafts in a cloud doc that breaks when offline.',
          after:
            'Everything lives in one plain local folder with [mm:ss] audio transcripts, [[wiki-links]], FTS5 search, and direct Mobile share-sheet drops.',
        },
        {
          tag: 'Publishing Friction',
          before: 'Screenshotting messy chat bubbles or fighting broken Markdown tables when sharing insights online.',
          after:
            'Export clean HTML/PDF directly or generate a unified themed 2× editorial long-image PNG in two clicks on Desktop or Mobile.',
        },
      ],
      moments: [
        {
          stepNum: '01',
          momentTitle: 'Turning a 45-minute interview into an outline',
          triggerLabel: 'Audio Transcription + Content Studio Pack',
          promptExample:
            'Transcribe @01-Inbox/founder-chat.m4a with [mm:ss] timestamps, pull the 5 sharpest counter-intuitive quotes, and draft a 3-section essay outline linking back to our earlier [[local-first-notes]].',
          howItWorks:
            'TideHand transcribes the long audio locally/directly into a timestamped companion note, connects existing wiki-links via FTS5 search, and opens the draft right in Live Preview.',
          deliverable: 'Timestamped transcript + wiki-linked essay outline in 02-Drafts/',
          safetyBoundary: 'Original audio untouched in inbox; every draft stays plain local Markdown',
        },
        {
          stepNum: '02',
          momentTitle: 'Polishing a dense section without losing your voice',
          triggerLabel: 'Inline AI Diff + Read Aloud TTS',
          promptExample:
            'Tighten this selected section by 25% for clarity while preserving concrete technical examples and my understated editorial tone. Keep all Markdown links intact.',
          howItWorks:
            'Inline AI Edit proposes a surgical diff right inside CodeMirror 6 so you accept or reject line by line, then listen back via offline neural TTS at 1.25× speed.',
          deliverable: 'Refined draft with full per-hunk undo history',
          safetyBoundary: 'No silent overwrites; SHA-256 conflict lock protects external editor changes',
        },
        {
          stepNum: '03',
          momentTitle: 'Capturing ideas on the go from iPhone or Mac',
          triggerLabel: '⌘⇧Space Mini Dock + Mobile Share Sheet',
          promptExample:
            'File this clipped article into 01-Inbox/ with YAML tags for topic and status, and remind me to weave it into Friday’s weekly review.',
          howItWorks:
            'Use macOS ⌘⇧Space Mini Dock from any app or the iOS/Android OS Share Sheet to drop links, photos, or voice notes directly into your Project inboxDir.',
          deliverable: 'Tagged Markdown clipping + Frontmatter smart table entry',
          safetyBoundary: 'Encrypted E2EE sync to your own machine; zero third-party note cloud',
        },
      ],
      quickstart: {
        packTitle: 'Content Studio (`content-studio-v1`) or Personal Ops',
        packDetail:
          'Sets up Inbox, Materials, Drafts, and Published folders with Outline, Polish, and Weekly Review quick actions.',
        routingTitle: 'Editorial Writing Model + Local Whisper / TTS',
        routingDetail:
          'Use your favorite writing model for drafting/diffing alongside local neural TTS (Kokoro / Matcha) for zero-cost audio proofing.',
        permissionTitle: 'Workspace Auto + Auto-Save Style Memories',
        permissionDetail:
          'Let your Editorial Partner remember formatting rules automatically (with batch Undo & "Referenced N memories" receipts).',
        devicesTitle: 'Desktop Editor + Mobile Share-Sheet Capture',
        devicesDetail:
          'Drop inspiration straight from Safari, WeChat, or Camera into your Project inboxDir from iPhone or Android.',
      },
      ctaTitle: 'Own every word you write — and love the craft again.',
      ctaLead: 'Plain Markdown, inline AI diffs, and offline audio/TTS in one calm Apache-2.0 workspace.',
    },

    'hardware-lab': {
      id: 'hardware-lab',
      icon: 'cpu',
      tone: 'slate',
      chipLabel: 'Hardware & 3D Lab',
      chipHint: 'Offline STL/KiCad viewer & Trusted LAN 3D printer',
      shortSummary:
        'Preview STL/OBJ meshes and KiCad/Gerber boards offline, lock component datasheets read-only, audit BOMs, and bridge LAN 3D printers safely.',
      seoTitle: 'Hardware Engineering, PCB & 3D Printing Lab — TideHand',
      seoDescription:
        'A truly local-first AI workbench for makers and hardware engineers: offline 3D STL/OBJ & KiCad/Gerber viewers, datasheet companion notes, BOM review, and Trusted LAN 3D printer bridging.',
      eyebrow: 'Use Case · Built-in Hardware & 3D Printing Pack',
      headline: 'Preview 3D meshes, audit PCBs, and talk to your LAN workbench — all locally.',
      lead: 'Cloud AI cannot touch your local 3D printer, serial bench, or proprietary Gerber files. TideHand binds your hardware folder with offline STL/KiCad viewers, read-only datasheet companion notes, and owner-allowlisted Trusted LAN bridges.',
      persona: '3D printing enthusiasts, embedded / PCB engineers & hardware makers',
      modesUsed: 'Folder Projects · 3D & KiCad Viewers · Trusted LAN Bridge · Vault',
      devices: 'Mac · Windows · LAN Printers (Moonraker/OctoPrint) · Mobile Lock Screen',
      metrics: [
        { value: 'STL+PCB', label: 'Offline isolated 3D Mesh & KiCad viewers' },
        { value: 'LAN', label: 'Owner-allowlisted Trusted LAN printer bridge' },
        { value: '0 Cloud', label: 'Proprietary CAD, Gerbers & lab keys stay local' },
      ],
      mobileCapture: '/captures/launchpad-en.png',
      mobileCaptureAlt: 'TideHand local workbench and hardware lab overview',
      previewSteps: [
        {
          id: 'cad-viewer',
          tabLabel: '01 · Offline 3D Mesh & KiCad Viewer',
          statusTag: 'tidehand-viewer:// · Zero egress',
          headline: 'Inspect STL enclosures and KiCad boards right beside chat',
          detail:
            'Open STL/OBJ 3D meshes and KiCad/Gerber layouts directly inside isolated zero-egress viewer plugins. Pluggable CAD/EDA extractors index bounding boxes, layer counts, and net metadata into FTS5 so both Desktop and Mobile can search hardware files effortlessly.',
          primaryArtifact: 'enclosure-v4.stl (118×74×32 mm · 14.2k tris) + revB.kicad_pcb',
          guardrailNote: 'Isolated tidehand-viewer:// sandbox · Zero proprietary CAD uploaded',
          highlights: [
            'Built-in Hardware & 3D Printing Scenario Pack (`maker-hardware-v1`)',
            'CAD & EDA sidecar extractor surfaces dimensions & footprints in search',
            'Review bom.csv & print-log.csv in place with SHA-256 conflict locks',
          ],
        },
        {
          id: 'datasheet-bom',
          tabLabel: '02 · Datasheet Companion Notes & BOM Audit',
          statusTag: 'immutableDirs · Pinout & BOM Check',
          headline: 'Lock component datasheets; cross-check pinouts & BOMs',
          detail:
            'Keep MCU, regulator, and sensor PDF datasheets hard-locked under immutableDirs. Your Hardware Lab Partner extracts absolute maximum ratings, pin tables, and footprint mismatches into sibling *.notes.md and flags BOM conflicts before you order boards.',
          primaryArtifact: 'stm32g4-datasheet.notes.md + 2 flagged BOM voltage-rating mismatches',
          guardrailNote: 'Original datasheets & Gerber exports strictly read-only via immutableDirs',
          highlights: [
            'Vision PDF extraction reads dense electrical characteristic tables accurately',
            'Auto-summarize newly dropped datasheets on schedule after owner sign-off',
            'Single-writer shared memory tracks board revision errata across chats',
          ],
        },
        {
          id: 'lan-printer',
          tabLabel: '03 · Trusted LAN 3D Printer & Lock Screen',
          statusTag: 'Trusted LAN · Vault Headers · Live Activity',
          headline: 'Bridge Moonraker / OctoPrint safely on your local network',
          detail:
            'Allowlist exact local scheme+host+port endpoints (such as your Klipper/Moonraker or OctoPrint printer) in Trusted LAN settings while storing API keys in the encrypted Vault. Track print telemetry and log test runs straight from your phone Lock Screen.',
          primaryArtifact: 'Voron 2.4 · 210°C / 60°C · 68% complete · ETA 24m (logged)',
          guardrailNote: 'Exact host:port allowlist · Cloud metadata IPs & cross-origin redirects blocked',
          highlights: [
            'Zero-touch Vault injects printer API keys without pasting them in chat',
            'Optional Hardware Bench & Serial/CAD MCP pack for lab instruments',
            'Non-owner guest devices remain strictly blocked from LAN hardware endpoints',
          ],
        },
      ],
      beforeAfter: [
        {
          tag: 'Local Hardware Reach',
          before:
            'Cloud agents cannot reach local Moonraker/OctoPrint printers, serial benches, or inspect STL and KiCad files.',
          after:
            'Run right on your workshop Mac or Windows PC with offline 3D/KiCad viewers and owner-allowlisted Trusted LAN MCP bridges.',
        },
        {
          tag: 'Datasheet & BOM Errors',
          before:
            'Hunting through 800-page MCU PDFs at midnight and discovering a wrong footprint or voltage rating only after PCBs arrive.',
          after:
            'Lock datasheets in immutableDirs, extract electrical tables with [p.N] citations, and cross-audit bom.csv against schematics before ordering.',
        },
        {
          tag: 'Lab Security',
          before: 'Hardcoding printer API keys in shell scripts or opening local lab devices to the public internet.',
          after:
            'Exact host:port Trusted LAN allowlists + encrypted Vault headers keep everything strictly inside your LAN with zero public exposure.',
        },
      ],
      moments: [
        {
          stepNum: '01',
          momentTitle: 'Before exporting Gerbers & ordering a PCB batch',
          triggerLabel: 'KiCad Viewer + BOM Review + Datasheets',
          promptExample:
            'Cross-check @03-PCB/bom.csv against the power-rail notes in @02-Datasheets/buck-reg.notes.md. Flag any capacitor voltage derating below 2× or footprint mismatches.',
          howItWorks:
            'Your Hardware Lab Partner reads the CSV table and extracted datasheet companion notes locally, producing an actionable pre-fab checklist with [p.N] references.',
          deliverable: 'Pre-fabrication BOM & derating audit saved to 04-Reviews/',
          safetyBoundary: 'Datasheets & release Gerbers protected by immutableDirs',
        },
        {
          stepNum: '02',
          momentTitle: 'Iterating on a 3D-printed enclosure fit',
          triggerLabel: '3D Mesh Viewer + Print Test Log',
          promptExample:
            'Inspect @01-CAD/enclosure-v4.stl metadata, compare wall clearance against our last failure in @05-Logs/print-tests.csv, and suggest PETG slicer adjustments.',
          howItWorks:
            'The CAD metadata extractor surfaces dimensions and mesh stats directly to the BOT while you orbit the STL model offline inside TideHand’s viewer.',
          deliverable: 'Updated print-tests.csv log entry + calibrated print parameter notes',
          safetyBoundary: 'Offline isolated viewer sandbox; zero CAD geometry sent to external clouds',
        },
        {
          stepNum: '03',
          momentTitle: 'Monitoring a 6-hour print from another room',
          triggerLabel: 'Trusted LAN Printer Bridge + Mobile Live Activity',
          promptExample:
            'Check my allowlisted Moonraker printer status every 20 minutes; stay silent while temperatures and progress stay nominal, and alert my phone immediately if it pauses or finishes.',
          howItWorks:
            'An owner-allowlisted Trusted LAN endpoint queries your printer using Vault-injected headers and delivers quiet-when-unchanged updates to your phone.',
          deliverable: 'Completion alert + logged print duration & filament usage',
          safetyBoundary: 'Owner-only Trusted LAN allowlist + Vault headers + zero-exposure LAN boundary',
        },
      ],
      quickstart: {
        packTitle: 'Hardware & 3D Printing Pack (`maker-hardware-v1`)',
        packDetail:
          'Scaffolds CAD, Datasheets (`immutableDirs`), PCB/BOM, and Print Logs with recommended 3D Mesh, KiCad, and Printer Bridge plugins.',
        routingTitle: 'Vision-Enabled Reasoning Model + Local Fallback',
        routingDetail:
          'Enable Vision for schematic/datasheet table reading and pair with a fast model for routine log checks.',
        permissionTitle: 'Workspace Auto + Trusted LAN Allowlist + Vault',
        permissionDetail:
          'Allowlist only exact LAN printer/instrument endpoints and store their API keys directly in the encrypted Vault.',
        devicesTitle: 'Workshop Desktop + Mobile Lock Screen Monitor',
        devicesDetail:
          'Inspect CAD metadata on Desktop and follow long prints or lab runs on iOS Dynamic Island / Android Live Updates.',
      },
      ctaTitle: 'Finally, an AI workbench built for physical things too.',
      ctaLead:
        'Offline CAD/PCB previews, locked datasheets, and safe LAN hardware bridges — free and Apache-2.0 open source.',
    },
  },

  zh: {
    'software-engineering': {
      id: 'software-engineering',
      icon: 'terminal',
      tone: 'cobalt',
      chipLabel: '研发与代码协作',
      chipHint: '动态子代理、分屏浏览器、PTY 与安全审批',
      shortSummary:
        '派临时只读子代理并行审查 PR 与单测，在主窗口分屏浏览器和 PTY 终端原地验收，代码、密钥与配额水位全程掌控在本机。',
      seoTitle: '研发与代码协作场景 — 搭把手（TideHand）',
      seoDescription:
        '把本地代码仓库变成冷静可控的 AI 研发工作台：支持动态临时子代理、离线沙箱 Shell、分屏浏览器与 PTY 终端、Git 快照回滚、配额水位保护与 Outbound MCP。',
      eyebrow: '使用场景 · 内置软件工程场景包',
      headline: '把代码库变成常驻研发搭档，审查、验收、自动化全在本机闭环。',
      lead: '按需派生只读子代理并行查越权与漏测，在主窗口分屏浏览器和 PTY 终端实时验收 localhost，代码、密钥与订阅配额水位始终留在你自己手里。',
      persona: '独立开发者、全栈 / 后端工程师、技术负责人',
      modesUsed: 'BOT 对话 · 动态子代理 · 文件夹项目 · 分屏浏览器 & PTY',
      devices: 'Mac · Windows · iPhone / Android 远程审批与进度监控',
      metrics: [
        { value: '1–6 路', label: '单轮按需派生临时隔离子代理' },
        { value: '10%', label: '配额保留水位拒绝静默烧超额费' },
        { value: '0 字节', label: '源码绝不托管至第三方代理云端' },
      ],
      mobileCapture: '/captures/overview-zh.png',
      mobileCaptureAlt: '搭把手研发设置与总控台',
      previewSteps: [
        {
          id: 'subagents',
          tabLabel: '01 · 并行子代理深度审查',
          statusTag: '2 路只读子代理 · 1.9s',
          headline: '按需派专家查漏洞与单测，用完即散不污染侧边栏',
          detail:
            '主研发助手针对当前 Diff 自动派生「安全审查」与「边界单测」两路临时子代理，严格遵守只读最小权限，汇总为一份带精确文件行号的编辑式审查简报。',
          primaryArtifact: 'PR #418 鉴权与回归审查报告（定位 3 处隐患 · 零误改）',
          guardrailNote: '只读权限单调收紧 · 子代理独立模型槽位',
          highlights: [
            '单次派生 1–6 路隔离专家，不留冗余持久化 BOT',
            '输入框行内原子化 @src/auth/ 芯片精准引用路径',
            '遇 429 / 5xx 自动原地重试并步级接力至备选模型',
          ],
        },
        {
          id: 'split-browser',
          tabLabel: '02 · 分屏浏览器 × PTY 原地验收',
          statusTag: 'localhost:4321 · CDP 不断连',
          headline: '左边聊改动，右边实时看服务日志与页面渲染',
          detail:
            '在独立用户 PTY 终端（⌘`）跑通测试，在主窗口右侧停靠的持久化 Chromium 分屏浏览器直接验收页面；遇到登录墙或 2FA 一键人工接管，也能随时独立弹出不丢 CDP 会话。',
          primaryArtifact: '深浅色视觉验收截图 + 42/42 Vitest 绿灯通过',
          guardrailNote: '工作区自动离线沙箱 Shell · 密钥走零触碰 Vault',
          highlights: [
            '持久化浏览器直接停靠在对话旁，支持一键人工接管',
            '改代码前自动创建 Git Savepoint，随时整批回滚',
            '默认 500K 软上限上下文自动压缩，长重构不丢重点',
          ],
        },
        {
          id: 'inbox-approve',
          tabLabel: '03 · 高危单审与手机远程放行',
          statusTag: '统一收件箱 · 高危逐条把关',
          headline: '日常改动自动闭环，推送发布由你最后拍板',
          detail:
            '工作区内的读改测顺滑自动完成，而 git push、数据库迁移等高风险动作自动进入统一收件箱（⌘⇧I）强制逐条单审——哪怕离开工位，也能在手机端端到端加密确认。',
          primaryArtifact: '已审批 release/v0.2.4 推送 + 完整已处理审计轨迹',
          guardrailNote: '高危动作强制单审 · 即便完全访问也死守系统钥匙串',
          highlights: [
            '统一收件箱归集审批、异常修复与未读回复，支持 5 秒 ⌘Z 撤销',
            '长跑单测与构建进度实时同步至 iOS 灵动岛与 Android 锁屏',
            '开启本机 Outbound MCP，让 Claude Code / Cursor 共享记忆与项目',
          ],
        },
      ],
      beforeAfter: [
        {
          tag: '审查与成本失控',
          before: '在多个网页聊天窗口来回复制报错，云端编程代理一旦超额就静默扣高额 API 账单。',
          after:
            '直接绑定本地仓库并支持行内 @文件引用；为订阅池设好 10% 配额保留水位，触线自动平滑切至备选路由或本地模型。',
        },
        {
          tag: '验收链路割裂',
          before: '终端、浏览器和聊天窗口来回切屏，无头浏览器一碰登录态或验证码就直接卡死报错。',
          after: '主窗口右侧直接停靠持久化分屏浏览器与独立 PTY 终端（⌘`），随时一键人工接管再无缝交还 AI。',
        },
        {
          tag: '安全感缺失',
          before: '要么全自动放权提心吊胆怕删库泄密钥，要么每条 ls 都要弹窗点确认让人抓狂。',
          after:
            '工作区自动模式在离线系统沙箱内顺滑执行常规命令，同时零底线锁死钥匙串与高危外连，改动自带 Git 快照兜底。',
        },
      ],
      moments: [
        {
          stepNum: '01',
          momentTitle: '合并高风险 PR 前的最后一道防线',
          triggerLabel: 'BOT + 动态临时子代理',
          promptExample:
            '检查 @src/main/auth/ 与当前分支 Diff，派生两个只读子代理：一个专门排查越权与鉴权回归，一个查缺失的边界单测，先输出带行号的结论清单。',
          howItWorks:
            '搭把手并行启动两路只读子代理深度扫描，完成后将结构化报告汇总在无气泡编辑画布中，你可以点击悬浮目录快速核对每一条建议。',
          deliverable: '带文件行号与修复建议的安全 & 测试缺口报告',
          safetyBoundary: '子代理强制只读权限，未获确认前零文件写入',
        },
        {
          stepNum: '02',
          momentTitle: '复现并验收一个棘手的前端样式或接口 Bug',
          triggerLabel: '分屏浏览器 + 独立 PTY 终端',
          promptExample:
            '在工作区终端启动本地开发服务，在右侧分屏浏览器打开 http://localhost:4321，分别核查 1280px 桌面和 375px 手机在深浅色下的顶栏对齐，并附对比截图。',
          howItWorks:
            '内置 Chromium 浏览器直接停靠在对话右侧，整个点击、切换主题和截图过程实时可见；需要你手动扫码或登录时一键接管不断会话。',
          deliverable: '已验证代码补丁 + 修复前后对比截图',
          safetyBoundary: '工作区离线沙箱执行 + 多文件修改前自动建 Git 快照',
        },
        {
          stepNum: '03',
          momentTitle: '让 Claude Code、Cursor 与搭把手共享研发记忆',
          triggerLabel: '本机 Outbound MCP 服务',
          promptExample:
            '把今天定下的鉴权改造方案与回滚清单写入项目共享记忆，方便我在 Cursor / Claude Code 里通过本机 Outbound MCP 直接查询。',
          howItWorks:
            '在设置中开启默认关闭的本机回环 Outbound MCP，即可按权限向外部本地 AI 编程工具暴露搭把手的记忆、项目与流程，同时绝不暴露任何 Vault 密钥。',
          deliverable: '跨工具可检索的单写者项目共享记忆',
          safetyBoundary: '仅限本机回环访问、显式开关授权、零 Vault 密钥暴露',
        },
      ],
      quickstart: {
        packTitle: '选用「软件工程」场景包（`software-engineering-v1`）',
        packDetail: '在项目中绑定本地代码仓库，自动装配设计文档起草、变更审查与 Bug 排查快捷动作及专属研发搭档 BOT。',
        routingTitle: 'Claude / ChatGPT 套餐直登 + 10% 配额保留',
        routingDetail: '主力推理套餐搭配按量 API Key 或本机 Ollama，开启 10% 配额水位与自动步级接力，长重构稳如磐石。',
        permissionTitle: '工作区自动（离线沙箱）+ Git 快照',
        permissionDetail: '仓内读写与单测自动放行，联网脚本、仓外路径与 git push 自动入收件箱逐条确认。',
        devicesTitle: '桌面主机 + 手机实时活动 & 远程审批',
        devicesDetail: '离开电脑时在 iPhone / Android 锁屏盯测试进度，高危发布动作通过端到端加密在手机一秒确认。',
      },
      ctaTitle: '把本地研发的掌控感与流畅度，一起找回来。',
      ctaLead: 'Apache-2.0 全栈开源，直连你已有的模型订阅或 API Key，一分钟绑定你的第一个代码库。',
    },

    'research-investing': {
      id: 'research-investing',
      icon: 'book',
      tone: 'amber',
      chipLabel: '投研与学术深研',
      chipHint: '原件硬保护、PDF [p.N] 伴读与 iPad 轻编辑',
      shortSummary:
        '把本地研报与论文文件夹升级为活的工作间：原始 PDF 硬锁只读、点击 [p.N] 精准回跳页码、Vision 提取财报表格，外出用 iPad 随时接着看。',
      seoTitle: '投研与学术深研场景 — 搭把手（TideHand）',
      seoDescription:
        '零侵入绑定本地研报与学术论文文件夹：immutableDirs 原件保护、离线 PDF.js [p.N] 双向引用、Vision 表格提取、项目共享记忆与 iPad 端到端远程轻编辑。',
      eyebrow: '使用场景 · 内置投资研究 / 学术研究场景包',
      headline: '原件永远只读，研报自动伴读，把研究文件夹变成活的投研工作间。',
      lead: '零侵入绑定你电脑里的研报或论文目录：原始 PDF 靠 immutableDirs 硬锁不改，AI 提取的表格与摘录带 [p.N] 页码落盘为 *.notes.md，在 iPad 和手机上同样流畅查阅与轻编辑。',
      persona: '投研分析师、个人投资者、研究生与高校科研学者',
      modesUsed: '文件夹项目 · PDF.js 深度伴读 · Vision 表格提取 · 定时简报',
      devices: 'Mac · Windows · iPad 双栏分屏 · iPhone / Android',
      metrics: [
        { value: '100%', label: '原始研报与论文受 immutableDirs 硬锁' },
        { value: '[p.N]', label: '伴读笔记与 PDF 原文双向精准跳转' },
        { value: '零外联', label: '全离线 PDF.js 与本地 KaTeX 数学排版' },
      ],
      mobileCapture: '/captures/library-zh.png',
      mobileCaptureAlt: '搭把手工作区资料库与研究文档预览',
      previewSteps: [
        {
          id: 'immutable',
          tabLabel: '01 · 零侵入目录与原件锁',
          statusTag: 'immutableDirs · 原件绝不改写',
          headline: '绑定现有研报目录，所有原始文件纹丝不动',
          detail:
            '直接绑定 ~/Research/Q4-Portfolio 或论文库：仅写入轻量 .tidehand/ 配置，活跃 SQLite 检索库留在宿主机防云盘冲突；原始资料目录设好 immutableDirs 后，AI 永远只在旁侧生成 *.notes.md 伴读笔记。',
          primaryArtifact: '04-Research/q4-10k.pdf（只读锁）→ q4-10k.notes.md（伴读）',
          guardrailNote: '工具层硬拦截原件改写 · 兼容 iCloud / Dropbox / Obsidian 目录',
          highlights: [
            '零迁移成本：你的文件依然是标准 PDF、Markdown 与 CSV',
            'YAML Frontmatter 属性自动聚合成可筛选的智能研究表格',
            '全项目 FTS5 + 拼音检索，毫秒定位跨年研报里的关键段落',
          ],
        },
        {
          id: 'pdf-vision',
          tabLabel: '02 · PDF [p.N] 伴读与 Vision 提表',
          statusTag: 'PDF.js · Vision OCR 已就绪',
          headline: '每一条数据结论，都能一键跳回原文那一页核验',
          detail:
            '左侧看百页年报或学术论文，右侧写伴读笔记：选中原文一键摘录，对复杂财报或扫描图表调用 Vision 精准还原成 Markdown/CSV 表格，点击任意 [p.14] 直接滚回原页复核。',
          primaryArtifact: '提取分部毛利率 CSV + 6 条可点击 [p.N] 原文引证',
          guardrailNote: '全离线 PDF.js 与 KaTeX 渲染，机密研报与未发表论文绝不上云',
          highlights: [
            'PDF 原文 ↔ 伴生笔记双向 [p.N] 页码锚点跳转',
            'Vision 表格识别轻松啃下复杂跨页财报与实验数据表',
            '单写者项目共享记忆跨会话牢记核心投资假设与跟踪指标',
          ],
        },
        {
          id: 'ipad-sync',
          tabLabel: '03 · 盘前定时简报 × iPad 随时轻编辑',
          statusTag: 'iPad 双栏 E2EE · SHA-256 防冲突',
          headline: '通勤与沙发上打开 iPad，继续读研报、改逻辑',
          detail:
            '同步进目录的新研报自动摘要与盘前观察清单，须经你本人 SHA-256 批准后静默运行；外出用 iPad 或手机通过端到端加密直连家里的电脑，看 PDF、轻编辑 thesis.md 并随时追问专属研究员。',
          primaryArtifact: '盘前观察清单简报 + 手机更新后的 thesis-2026.md',
          guardrailNote: '目录同步的自动化默认冻结，须管理员 SHA-256 审批才激活',
          highlights: [
            '手机与 iPad 支持浏览项目树并轻编辑 1 MiB 内 Markdown / CSV',
            'SHA-256 冲突锁与三方 Diff 杜绝多端编辑互相覆盖',
            '研究成果一键导出排版精良的 HTML 或 PDF 备忘录',
          ],
        },
      ],
      beforeAfter: [
        {
          tag: '机密与溯源痛点',
          before: '把内部研报或未发表论文传到云端 PDF 聊天网站，既担心数据泄露，AI 生成的结论还找不到原页码。',
          after:
            'PDF 100% 留在你本地磁盘并由 immutableDirs 硬保护，伴读笔记里每条核心论据都附可点击的 [p.N] 原文页码锚点。',
        },
        {
          tag: '观点支离破碎',
          before: '十几轮聊天后，上周刚核实过的估值假设和财报口径散落在旧对话里，下次还要重新喂一遍。',
          after:
            '单写者「项目共享记忆」+ YAML 属性智能表把每家公司、每篇文献的结论沉淀在同一目录中，越用越懂你的框架。',
        },
        {
          tag: '跨端阅读割裂',
          before: '研究资料全锁在书房电脑里，想在 iPad 或通勤路上翻研报、补两条灵感还得手动导来导去。',
          after: 'iPad 与手机端原生设有「项目」顶层标签，端到端加密直连宿主目录，随时看 PDF、提表格、改笔记、问助手。',
        },
      ],
      moments: [
        {
          stepNum: '01',
          momentTitle: '刚拿到一份 120 页年报或顶会论文',
          triggerLabel: '文件夹项目 + PDF.js + Vision OCR',
          promptExample:
            '阅读 @04-Research/q4-earnings.pdf，对分部营收与现金流表格启用页面视觉识别，把核心驱动力、风险点与表格整理到 q4-earnings.notes.md，每条结论附 [p.N] 页码引用。',
          howItWorks:
            '搭把手在本地读取被保护的 PDF，对复杂表格调用 Vision 精准还原，并把带双向页码跳转的伴读笔记直接落盘在同级目录。',
          deliverable: '可点击回跳原文的 q4-earnings.notes.md 与干净 Markdown 财报数据',
          safetyBoundary: '04-Research/ 受 immutableDirs 硬锁保护，PDF 原件绝对只读',
        },
        {
          stepNum: '02',
          momentTitle: '横向对比十份研报或文献的方法与口径',
          triggerLabel: 'FTS5 全库检索 + 智能表格',
          promptExample:
            '在当前项目的所有 *.notes.md 中检索毛利率指引变化与分歧假设，更新 @holdings.csv，并向项目共享记忆提议新增两条核心跟踪指标。',
          howItWorks:
            '本地 FTS5 毫秒扫完所有伴读笔记，带 SHA-256 冲突锁与变更时间线更新 CSV，并通过单写者机制把共享记忆建议稳妥送入收件箱。',
          deliverable: '横向对比综述 + 可按块撤销的 CSV 变更 + 共享记忆更新',
          safetyBoundary: 'AI 变更时间线支持逐块回滚，专家助手修改共享记忆须经审批',
        },
        {
          stepNum: '03',
          momentTitle: '开盘前或组会前的静默情报刷新',
          triggerLabel: 'SHA-256 审批定时任务 + iPad 端到端查看',
          promptExample:
            '每个工作日早 8:00 检查 04-Research/ 是否有新落盘的 PDF，若有则自动提炼 5 条要点并同步更新观察清单；无新增时保持静默不打扰。',
          howItWorks:
            '经你批准的定时任务只在真有新文件时产出简报，早晨打开 iPad 或手机即可一屏看完并顺手在笔记里记下今日策略。',
          deliverable: '按日期归档的盘前 / 文献速览简报',
          safetyBoundary: '管理员 SHA-256 显式审批 + 无变化默认静默零噪音',
        },
      ],
      quickstart: {
        packTitle: '选用「投资研究（`investing-v1`）」或「学术研究（`academic-research-v1`）」',
        packDetail: '一键建好收件箱、只读资料区、伴读笔记与交易/实验日志目录，内置 PDF 摘要与观察清单快捷动作。',
        routingTitle: '长上下文推理模型 + 支持视觉的表格模型',
        routingDetail: '深度综合交给高推理模型（500K 自动压缩），复杂财报与公式截图配合 Vision 路由精准提取。',
        permissionTitle: '工作区自动 + `immutableDirs` 原件保护',
        permissionDetail: '把原始研报/论文文件夹设为只读保护区，AI 只能自由书写旁路 *.notes.md，彻底杜绝误改原件。',
        devicesTitle: '桌面深度阅读 + iPad 双栏 / 手机系统分享直投',
        devicesDetail: '扫码配对 iPad，随时在浏览器或微信把看到的好文章通过系统分享菜单直接投递进项目的 inboxDir。',
      },
      ctaTitle: '搭一套陪你复利十年的个人研究工作间。',
      ctaLead: '纯本地文件、可溯源页码引用、全端加密同步——下载搭把手，一分钟绑定你的研究文件夹。',
    },

    'automation-briefings': {
      id: 'automation-briefings',
      icon: 'flow',
      tone: 'violet',
      chipLabel: '自动情报与工作流',
      chipHint: '可视化 DAG、零 Token 预检与灵动岛盯进度',
      shortSummary:
        '把每周必做的行业追踪、日报周报变成可视化 DAG 流程：零 Token 预检防空转，外发前自动审批，锁屏实时看步骤进度。',
      seoTitle: '自动情报与可视化 Flow 工作流场景 — 搭把手（TideHand）',
      seoDescription:
        '用 AI Flow Builder 对话搭建可视化 DAG 自动化流程：零 Token checkScript 预检、Yes/No 质量闭环、顶部状态岛与 iOS 灵动岛实时监控、资料库归档与 7 大 IM 推送。',
      eyebrow: '使用场景 · 可视化 DAG Flow 与 AI 编排抽屉',
      headline: '让重复的情报搜集与周报自动运转，却绝不乱烧 Token 或失控外发。',
      lead: '在全画布 Flow 旁用一句话调出多步骤 DAG：无更新时靠预检脚本零 Token 静默跳过，发布前插入人工审批门禁，运行中在桌面暖玻璃状态岛和手机灵动岛一眼掌握 2/5 真实进度。',
      persona: '产品经理、行业观察者、运营与效率进阶用户',
      modesUsed: '可视化 DAG Flow · AI Flow Builder · 统一收件箱 · 工作区资料库',
      devices: 'Mac · Windows · iOS 灵动岛 · Android 实时更新 · 7 大 IM 通道',
      metrics: [
        { value: '0 Token', label: 'checkScript 预检跳过空转周期' },
        { value: '2 / 5', label: '锁屏灵动岛实时展示确切步骤进度' },
        { value: '7 大通道', label: '微信、飞书、企微、钉钉、Slack 等直达' },
      ],
      mobileCapture: '/captures/flow-canvas-zh.png',
      mobileCaptureAlt: '搭把手可视化 DAG Flow 编排画布',
      previewSteps: [
        {
          id: 'flow-builder',
          tabLabel: '01 · 对话式可视化编排',
          statusTag: 'AI Flow Builder · 步骤 Diff',
          headline: '不用手写 JSON，指着画布节点说话就能改流程',
          detail:
            '在可视化 DAG 画布里选中任意节点，直接在右侧 AI Flow Builder 抽屉提出修改——加并行抓取支线、加确定性质量门禁或回环补采，实时展示步骤 Diff 并支持一键回滚历史版本。',
          primaryArtifact: '晨间情报简报 v3（5 节点 · 并行采集 + Yes/No 闭环）',
          guardrailNote: '版本化流程定义 · 一键回滚 · 步骤级持久化断点',
          highlights: [
            '原生支持并行分支、循环回边与结构化 answerSpec 输出',
            '确定性 conditionExpr 门禁零模型开销判定达标与否',
            '步骤断点持久化，中途异常续跑绝不重做已完成节点',
          ],
        },
        {
          id: 'zero-token',
          tabLabel: '02 · 零 Token 预检 × 暖玻璃状态岛',
          statusTag: 'checkScript · 脱敏实时进度',
          headline: '没新动态一分不花；真跑起来，一眼看清到哪一步',
          detail:
            '经你批准的 checkScript 先用本地脚本核对数据源是否有增量，无更新直接零 Token 跳过；触发运行时，桌面顶部 Warm Glass 状态岛与手机灵动岛同步播报脱敏自然语言进度（2/5），绝不暴露原始 JSON。',
          primaryArtifact: '本周零 Token 跳过 4 次空轮询 · 本次运行实时 2/5（0:24）',
          guardrailNote: '聚焦当前会话自动静默 · 绝不泄露参数 JSON 或本机路径',
          highlights: [
            '零 Token 预检守卫彻底告别定时任务空转烧费',
            '桌面状态岛点击才展开，零误触悬浮打扰',
            'Android 实时更新零 GMS 依赖，iOS 灵动岛与息屏同样清晰',
          ],
        },
        {
          id: 'approve-ship',
          tabLabel: '03 · 收件箱把关、资料库归档与 IM 推送',
          statusTag: '人工审批门禁 → 资料库 + 飞书/微信',
          headline: '审批通过才外发，产出自动沉淀可随时复查',
          detail:
            '流程走到外发前自动停在人工审批节点，你在统一收件箱或手机端预览终稿并一键放行——成品自动归档至工作区资料库（支持 Markdown/PDF/Office/图表预览），并附带停止卡与投递回执推送给指定聊天群。',
          primaryArtifact: '已归档简报文件 + 飞书 / 微信投递回执',
          guardrailNote: '同源外发隔离 · 仅显式勾选通道才会对外发送',
          highlights: [
            '工作区统一资料库自动沉淀文档、表格、图表与视频产物',
            '团队 IM 渠道支持带停止按钮的流式进度卡片',
            '公网零知识 Webhook 中继免开端口承接外部事件触发',
          ],
        },
      ],
      beforeAfter: [
        {
          tag: '定时空转烧费',
          before: '普通定时 Agent 每小时准点唤醒大模型，花了一堆额度只为了回复一句「今天暂无更新」。',
          after: '经审批的 checkScript 在模型启动前零 Token 预检，叠加无变化默认静默策略，省钱又清静。',
        },
        {
          tag: '黑盒跑飞难排查',
          before: '云端自动化脚本一旦卡在某一步就彻底黑盒，报错后只能整条重跑、难以复现。',
          after: 'Flow Runs 主从审计完整记录每个节点的耗时、输入与产物，自带持久化断点与版本回滚。',
        },
        {
          tag: '外发心惊胆战',
          before: '要么每天手动复制粘贴发群里，要么放任机器人把未经核验的幻觉直接发给老板或客户。',
          after: '在 Flow 外发前拖入一个人工审批节点：手机或桌面一秒过目放行，既省事又稳妥。',
        },
      ],
      moments: [
        {
          stepNum: '01',
          momentTitle: '工作日 08:30 — 行业动态与竞品发版晨报',
          triggerLabel: '可视化 Flow + checkScript',
          promptExample:
            '帮我建一个工作日早 8:30 运行的 Flow：先用零 Token checkScript 检查这 4 个发版源有没有更新，有更新就提炼 5 条重点并核对来源链接，暂停等我审批，通过后归档资料库并推送到飞书。',
          howItWorks:
            'AI Flow Builder 自动在画布生成 5 节点 DAG，配好预检脚本、质量分支与审批门禁，你可以当场试跑并查看每步轨迹。',
          deliverable: '可复用版本化 Flow + 每日自动归档的带引用晨报',
          safetyBoundary: '外发前强制经过人工审批节点，确认才触达外部群聊',
        },
        {
          stepNum: '02',
          momentTitle: '白天任意时刻 — 外部事件自动分拣',
          triggerLabel: '零知识 Webhook 中继',
          promptExample:
            '给我的「异常告警分拣」Flow 绑定一个公网 Webhook：收到事件后先用轻量模型判定优先级，并行拉取相关日志，只有 P0/P1 才立刻推到我手机。',
          howItWorks: '零知识 Webhook 中继无需公网 IP 或路由器映射，加密唤醒本地 Flow 执行分拣，噪音全部过滤在本机。',
          deliverable: '结构化告警诊断简报 + P0/P1 收件箱置顶提醒',
          safetyBoundary: '载荷端到端转发，所有执行严守 Flow 本机权限档位',
        },
        {
          stepNum: '03',
          momentTitle: '周五 16:30 — 阶段性项目周报自动收口',
          triggerLabel: '临时定时（endAt）+ 资料库',
          promptExample:
            '创建一个截止到本季度末的临时周五 16:30 任务：汇总本周资料库里的进展记录和提交清单，生成一版团队周报草稿放到收件箱等我审阅。',
          howItWorks:
            '带到期时间的临时定时任务在 endAt 后自动停用并留下零 LLM 收口记录，7 天后自动清理计划项而永久保留历史产物。',
          deliverable: '本周进展 Markdown / HTML 报告，支持一键生成 2× 长图分享',
          safetyBoundary: '自动到期防遗忘空跑，完整保留试跑与触发审计记录',
        },
      ],
      quickstart: {
        packTitle: '打开「流程（Flows）」× AI Flow Builder 抽屉',
        packDetail: '无需背节点语法，直接说出触发时机、处理步骤与交付渠道，实时预览画布并点「试跑」验证。',
        routingTitle: '极速采集模型 + 深度提炼模型分层路由',
        routingDetail: '抓取与格式整理交给低价高速模型，最终观点提炼与事实核验再调用主力推理模型，成本直降。',
        permissionTitle: '工作区自动 + 显式审批节点',
        permissionDetail: '读数与生成草稿全自动运行，凡涉及对外发布或写生产系统一律加一道人工审批门禁。',
        devicesTitle: '桌面顶部状态岛 + 手机灵动岛 + 飞书 / 微信',
        devicesDetail: '开启桌面状态岛与移动端实时活动，随时一眼确认进度，可选配置 7 大免公网 IP 聊天通道。',
      },
      ctaTitle: '把重复劳动交给 Flow，把判断力留给自己。',
      ctaLead: '可视化编排、零 Token 预检与锁屏实时进度——立即下载搭把手，跑通你的第一条自动化流。',
    },

    'family-wechat': {
      id: 'family-wechat',
      icon: 'users',
      tone: 'sage',
      chipLabel: '家庭共享与微信随行',
      chipHint: '一台电脑全家共用、4 层隔离与微信扫码直连',
      shortSummary:
        '家里一台电脑配好一次模型，伴侣和父母用手机、平板扫码或直接在个人微信里使用专属 AI，工作资料与密钥 100% 不可见。',
      seoTitle: '家庭共享与个人微信 AI 助手场景 — 搭把手（TideHand）',
      seoDescription:
        '一台 Mac 或 Windows 宿主安全共享给全家人：4 层默认拒绝 Host ACL 严格隔离私密工作、成员独立会话与配额预算、mDNS 局域网直连、个人微信 10 秒扫码全双工。',
      eyebrow: '使用场景 · 家庭共享 ACL 与 7 大全双工 IM',
      headline: '家里一台电脑配好一次，伴侣和父母打开手机或微信就能用上专属 AI。',
      lead: '不用每人注册云账号、不用重复买多份订阅，更不用教长辈折腾 API Key。手机平板扫码配对，或者 10 秒扫码连上个人微信，同时由宿主 4 层权限彻底隔离你的私密工作。',
      persona: '为伴侣、父母或全家人搭建安全顺手 AI 的极客与家长',
      modesUsed: '专属家庭 BOT · 4 层宿主 ACL · 个人微信扫码 · 局域网 / E2EE',
      devices: '1 台家用 Mac / Windows → 多台 iPhone / iPad / Android / 个人微信',
      metrics: [
        { value: '1 台宿主', label: '支撑全家手机、平板与微信随时调用' },
        { value: '4 层隔离', label: '宿主默认拒绝，私密工作与密钥不可见' },
        { value: '10 秒', label: '个人微信内嵌二维码直连，免公网 IP' },
      ],
      mobileCapture: '/captures/weixin-qr-zh.png',
      mobileCaptureAlt: '搭把手个人微信扫码直连与家庭共享',
      previewSteps: [
        {
          id: 'acl-boundary',
          tabLabel: '01 · 4 层宿主 ACL 权限隔离',
          statusTag: '默认拒绝 · 管理员 vs 家庭成员',
          headline: '你的工作严格保密，家人界面干净清爽零干扰',
          detail:
            '在桌面端建好「家庭生活管家」「旅行规划师」或「学习辅导」等专属 BOT 并授权给对应成员。4 层 ACL 在宿主机强制执行：你的工作 BOT、个人记忆回执、本机文件与 Vault 密钥对访客完全不存在。',
          primaryArtifact: '伴侣手机：仅见 2 个授权助手 · 0 工作文件可见 · 月预算可控',
          guardrailNote: '访客自动剥离记忆引用回执 · 默认屏蔽宿主全局 MCP / CUA',
          highlights: [
            '同一共享 BOT 下，每位成员的聊天记录依然严格私有隔离',
            '支持按成员设定每日 Token 或月度美元预算上限',
            '共享项目可按成员配置 excludedSubdirs 隐藏私密子目录',
          ],
        },
        {
          id: 'lan-wechat',
          tabLabel: '02 · 局域网绿点直连 × 个人微信全双工',
          statusTag: 'mDNS 4ms 直连 · 微信图文双向',
          headline: '在家连 Wi-Fi 毫秒响应，出门和长辈直接发微信',
          detail:
            '回到家同 Wi-Fi 下手机通过原生 mDNS 自动绿点直连（~4ms），外出无缝切换 X25519 端到端加密蓝点中继；父母习惯用微信，直接在微信发菜品照片、药盒说明书或语音转文字即可收到清晰回复。',
          primaryArtifact: '微信发冰箱食材照片 → 3 道家常菜谱 + 采购清单',
          guardrailNote: '同源外发铁律：你在桌面/手机插话，立即撤回该轮外部微信外发',
          highlights: [
            '家人端零云账号、零模型配置，扫码或输 8 位短码即用',
            '个人微信支持双向收发图片与工作区文件，免服务器免公网 IP',
            '未配对电脑前，手机端也可直接进入离线 Demo 模式抢先体验',
          ],
        },
        {
          id: 'owner-gate',
          tabLabel: '03 · 高危回流管理员 × 手机远程更新宿主',
          statusTag: '管理员把关 · 远程更新电脑',
          headline: '家人在用，你在口袋里从容护航',
          detail:
            '若家庭助手触发了需要确认的工具动作，审批卡自动回流至管理员的桌面或手机，绝不把高风险按钮丢给长辈误点；出差在外还能直接用手机远程优雅更新家里电脑的搭把手版本。',
          primaryArtifact: '管理员手机一键审批 + 远程完成家用桌面端更新',
          guardrailNote: '远程更新宿主与权限放宽严格仅限管理员，签名校验防篡改',
          highlights: [
            '高危操作始终回流管理员设备确认，家人放心用不怕点错',
            'API Key 与密码全程锁在本机钥匙串与加密 Vault 中',
            '支持 Docker / CF Workers / 裸 IP 自动 TLS 自建家庭专属中继',
          ],
        },
      ],
      beforeAfter: [
        {
          tag: '订阅费与上手门槛',
          before: '给全家人每人买一份月费订阅开销大，还要教父母注册账号、切网络、选模型，用两次就放弃。',
          after: '只需在你电脑配一次模型套餐。伴侣扫 App 二维码、父母直接发个人微信，零门槛立刻用上顶级模型。',
        },
        {
          tag: '隐私混在一起',
          before: '把自己的账号借给家人共用，工作机密对话、个人记忆和电脑文件全暴露在同一个列表里。',
          after: '宿主 4 层默认拒绝 ACL 彻底划清边界：成员只能看到授权助手和自己的历史对话，记忆回执自动剥离。',
        },
        {
          tag: '外网连接折腾',
          before: '折腾开源 WebUI 要配内网穿透、买域名、管证书，一出家门就连不上。',
          after: '在家自动 mDNS 局域网直连，出门无缝切至零知识 E2EE 中继，支持无感换中继且无需重新配对。',
        },
      ],
      moments: [
        {
          stepNum: '01',
          momentTitle: '周末和伴侣在 iPad 上一起规划家庭出游',
          triggerLabel: '共享家庭 BOT + 受控共享项目',
          promptExample:
            '帮我们排一份轻松的 4 天京都亲子行程，包含少排队餐厅、交通换乘和雨天备选，把最终清单保存到我们共享的 Family-Trips 文件夹。',
          howItWorks:
            '伴侣在自己手机或 iPad 上直接对话旅行助手，攻略落盘在双方共享的旅行目录里，而你的其他工作目录完全不可见。',
          deliverable: '手机与 iPad 随时可看可改的 kyoto-itinerary.md 行程清单',
          safetyBoundary: '受控项目共享 + excludedSubdirs，私密目录全链路隐身',
        },
        {
          stepNum: '02',
          momentTitle: '父母在微信里随手拍一张说明书或体检单',
          triggerLabel: '个人微信扫码 · 双向图文通道',
          promptExample:
            '【微信发送药盒或家电面板照片】请用大白话、分点说清楚每天怎么吃、有哪些禁忌，顺便提醒我需要问医生什么问题。',
          howItWorks:
            '全双工个人微信通道直接把图片送回你家里电脑调用视觉模型，几秒后在同一微信窗口给出通俗易懂的分点解答。',
          deliverable: '微信内直接呈现的清晰通俗解答（零 App 切换成本）',
          safetyBoundary: '同源隔离防串流，家庭照片直连所选模型商，不存任何第三方中转库',
        },
        {
          stepNum: '03',
          momentTitle: '出差在外顺手维护家里的 AI 宿主',
          triggerLabel: 'E2EE 远程管理 + 手机更新宿主',
          promptExample: '查看家里电脑的模型剩余配额与家庭成员本月用量，有新版桌面端时直接从手机发起远程更新。',
          howItWorks:
            '管理员身份自带远程配额看板与远程更新桌面宿主能力，家人无感享受到最新功能，全程经 RSA-SHA256 签名校验。',
          deliverable: '持续在线、额度清晰、版本最新的家庭 AI 中枢',
          safetyBoundary: '远程宿主管控严格仅限管理员本人，访客设备完全不可见',
        },
      ],
      quickstart: {
        packTitle: '「个人事务（`personal-ops-v1`）」+ 新建 1–2 个家庭专属 BOT',
        packDetail: '为「生活管家」「出行助手」选上温馨的人物或伙伴活体头像，让家人一眼认出每位帮手。',
        routingTitle: 'ChatGPT 套餐直登 / 主力模型 + 轻量日常池',
        routingDetail: '日常问答自动走性价比高、响应快的模型池，并在成员管理中设好个人每日/月度预算上限。',
        permissionTitle: '询问模式 + 4 层默认拒绝 Host ACL',
        permissionDetail: '仅向家庭成员勾选开放专属 BOT 和共享目录，系统命令行、MCP、桌面控制与密钥库严格仅限管理员。',
        devicesTitle: '手机 / 平板扫码配对 + 个人微信内嵌二维码',
        devicesDetail:
          '家人装上 iOS TestFlight 或 Android 签名 APK 扫码配对；长辈直接在「设置 → 通道」扫个人微信二维码即可开聊。',
      },
      ctaTitle: '让全家人零门槛用上安全私密的 AI，从一台电脑开始。',
      ctaLead: '免费开源、无需多份云端订阅——下载电脑端与手机端，一分钟完成家庭配对。',
    },

    'content-knowledge': {
      id: 'content-knowledge',
      icon: 'pen',
      tone: 'coral',
      chipLabel: '内容创作与知识库',
      chipHint: 'Live Markdown、长音频 [mm:ss]、AI 改写与长图',
      shortSummary:
        '把本地 Markdown 目录变成专注创作室：双链实时编辑、长音频转录带 [mm:ss] 跳转、选段 AI Diff 改写、神经语音朗读校稿与 2× 主题长图分享。',
      seoTitle: '内容创作与本地知识库场景 — 搭把手（TideHand）',
      seoDescription:
        '用搭把手打造本地优先内容工作室：Obsidian 级 Live Preview Markdown、[[双链]]、长音频 [mm:ss] 转录、FTS5 拼音检索、选段 AI 内联 Diff 改写、神经语音朗读与 2x 长图导出。',
      eyebrow: '使用场景 · 内置内容工作室 / 个人知识场景包',
      headline: '在纯本地 Markdown 里沉静写作，让 AI 站在你身旁打磨，而非替你失真改写。',
      lead: '所有草稿、访谈录音与常青笔记都留在你自己的文件夹。支持 [[双链]] 实时预览、长音频转录点击 [mm:ss] 回听、划选段落做精确 AI Diff 润色，最后听一遍神经语音朗读，一键导出精美 2× 长图或 PDF。',
      persona: '专栏作者、播客 / 视频创作者、技术写作者与知识管理者',
      modesUsed: '文件夹项目 · Live Preview 编辑器 · 音频转录 · 神经语音朗读',
      devices: 'Mac · Windows · iPhone / iPad 系统分享直投收集',
      metrics: [
        { value: '[mm:ss]', label: '长音频双轨转录一键回跳定位' },
        { value: '2× 长图', label: '统一石质主题多选长图高清导出' },
        { value: '100%', label: '纯本地 .md 文件，永无平台锁死' },
      ],
      mobileCapture: '/captures/memory-zh.png',
      mobileCaptureAlt: '搭把手编辑式写作工作区与记忆面板',
      previewSteps: [
        {
          id: 'live-markdown',
          tabLabel: '01 · 实时双链 × 长音频 [mm:ss]',
          statusTag: 'CodeMirror 6 · 双轨音频转录',
          headline: '把零散灵感和一小时访谈录音，秒变结构化素材库',
          detail:
            '把播客录音、手机分享进来的网页摘录直接丢进素材目录：长音频自动双轨转录出带 [mm:ss] 跳转芯片的伴读文字，写作时输入 `[[` 自动补全已有笔记与标题锚点，双向反链一目了然。',
          primaryArtifact: 'ep42-访谈.notes.md（48 分钟录音 · 12 处 [mm:ss] 金句）',
          guardrailNote: '宿主隔离持久化草稿 + SHA-256 防冲突，断网照常写',
          highlights: [
            '阅读 / 实时预览 / 分屏 / 源码四模式，带大纲目录与反向链接',
            '支持多图、PDF、HTML 粘贴与相对路径本地图片内联预览',
            '全项目 FTS5 + 拼音检索，中英文与 Frontmatter 标签瞬间命中',
          ],
        },
        {
          id: 'inline-diff',
          tabLabel: '02 · 划选 AI 内联 Diff × 语音朗读校稿',
          statusTag: '局部 Diff 改写 · 本地神经 TTS',
          headline: '只改你想动的那一段，再戴上耳机听一遍节奏',
          detail:
            '选中拗口段落唤起内联 AI 改写，直接在编辑器里呈现红绿精确差异，按块决定采纳或退回；写完点一下「朗读」（支持零配置系统语音、离线 Kokoro/Matcha 神经语音或 BYOK 云端语音），耳朵立刻听出多余废话。',
          primaryArtifact: '专栏终稿.md · 采纳 3 处 Diff · 退回 1 处 · 1.25× 语音审校',
          guardrailNote: 'AI 变更时间线支持逐块撤回 · 语音听写失败保留音频一键重试',
          highlights: [
            '文风偏好自动沉淀至可追溯记忆，附「已引用 N 条记忆」回执',
            '离线神经语音支持 0.75×–2.0× 变速与预加载流畅朗读',
            '原生交互式 GFM 表格编辑、离线 KaTeX 公式与 Mermaid 图表',
          ],
        },
        {
          id: 'publish-share',
          tabLabel: '03 · HTML / PDF 与 2× 主题长图分发',
          statusTag: '多消息精选 · 双潮搭手落款',
          headline: '从本机草稿到公众号、小红书、Newsletter 一步到位',
          detail:
            'HTML 交互草稿可直接在舞台预览并热重载，Markdown 支持一键导出富文本 / HTML / PDF；灵感碰撞的精彩问答更能多选生成高颜值 2× 视网膜主题长图 PNG，桌面与手机样式完全一致。',
          primaryArtifact: 'newsletter-第19期.pdf + 2× 暖石主题社交长图 PNG',
          guardrailNote: '分享导出自动剥离个人位置与内部协议标记，绝不穿帮',
          highlights: [
            '桌面端支持预览复制/保存 PNG，手机端直呼系统分享面板',
            '本地 HTML 直接渲染并安全打包同目录相对 CSS/JS/图片',
            '任意应用按 ⌘⇧Space 迷你坞或手机系统分享随时抓灵感入库',
          ],
        },
      ],
      beforeAfter: [
        {
          tag: '越改越不像自己',
          before: '把整篇文章丢给聊天机器人「帮我润色」，结果AI味十足，还看不清到底篡改了哪几句。',
          after: '只划选需要收紧的段落做内联 AI Diff 改写，逐块确认增删并随时回退，同时靠文风记忆守住你的个人腔调。',
        },
        {
          tag: '素材散落各处',
          before: '录音转写在一个 App、网页剪藏在另一个 App、提纲在云文档里，写稿时到处翻找还怕断网。',
          after: '所有音频伴读、双链笔记、图片画廊与草稿都在一个本地文件夹里，拼音检索与手机系统分享直投一气呵成。',
        },
        {
          tag: '排版与分享折腾',
          before: '想把一段精彩对话或长文发给朋友，只能手动截好几张参差不齐的聊天气泡图拼起来。',
          after: '直接多选生成 2× 主题编辑风长图，或一键导出干净的富文本 / HTML / PDF，体面又省心。',
        },
      ],
      moments: [
        {
          stepNum: '01',
          momentTitle: '把一场 45 分钟播客访谈整理成深度稿大纲',
          triggerLabel: '长音频转录 + 内容工作室场景包',
          promptExample:
            '转录 @01-Inbox/嘉宾对谈.m4a 并生成带 [mm:ss] 时间戳的伴读笔记，挑出 5 句最有反常识洞察的原话，结合我之前的 [[本地优先思考]] 拟一份三段式文章提纲。',
          howItWorks:
            '搭把手自动完成长音频带时间戳转录，通过 FTS5 关联既有双链笔记，在实时预览编辑器里给出结构清晰的大纲草稿。',
          deliverable: '带 [mm:ss] 可点击回听的访谈笔记 + 双链文章提纲',
          safetyBoundary: '原始音频原封不动保留，所有输出均为纯本地标准 Markdown',
        },
        {
          stepNum: '02',
          momentTitle: '打磨成稿，既去冗词又不丢个人味道',
          triggerLabel: '内联 AI Diff + 本地神经语音朗读',
          promptExample:
            '把选中的这一小节篇幅压缩 25%，保留具体案例与克制冷静的叙述节奏，不要使用夸张营销感叹词，保持所有链接不动。',
          howItWorks:
            '内联改写以精确红绿 Diff 呈现在当前段落中，逐块确认后用本机神经语音 1.25× 朗读一遍，像听播客一样听出语病。',
          deliverable: '节奏利落的定稿 + 可追溯逐块撤销记录',
          safetyBoundary: '绝不静默覆盖原文，SHA-256 冲突锁兼容外部编辑器同步打开',
        },
        {
          stepNum: '03',
          momentTitle: '通勤或刷手机时随手抓一条灵感进库',
          triggerLabel: '⌘⇧Space 迷你坞 + 手机系统分享',
          promptExample:
            '把刚分享进来的这篇资料归档到 01-Inbox/，补上主题与状态 YAML 标签，并排进本周五的写作复盘清单。',
          howItWorks:
            '电脑任意界面按 ⌘⇧Space 唤起迷你坞，或在 iPhone / Android 直接用系统「分享」把图文投递到项目 inboxDir。',
          deliverable: '带结构化标签的本地剪藏卡片 + 智能表格条目',
          safetyBoundary: '端到端加密直送你自己的电脑文件夹，告别第三方笔记会员捆绑',
        },
      ],
      quickstart: {
        packTitle: '选用「内容工作室（`content-studio-v1`）」或「个人事务与学习」',
        packDetail: '自动建好灵感箱、素材区、草稿区与成稿区，预置提纲生成、稿件润色与每周复盘快捷动作。',
        routingTitle: '擅长文笔的主力模型 + 离线神经语音 TTS',
        routingDetail: '写作与局部润色用文风最契合的模型，朗读校稿开启内置离线 Kokoro / Matcha 神经语音零成本随时听。',
        permissionTitle: '工作区自动 + 记忆自动落盘（带回执）',
        permissionDetail: '你的排版习惯与禁用词偏好自动沉淀为可追溯记忆，每条回复可展开检查或一键批量撤销。',
        devicesTitle: '桌面沉浸写作 + 手机分享直投 & 2× 长图分享',
        devicesDetail: '随时在手机端收集素材、预览或轻编辑草稿，双端一键导出统一风格的高清长图。',
      },
      ctaTitle: '你写下的每一个字，都应该完全属于你。',
      ctaLead: '纯本地 Markdown、局部 AI Diff 与离线语音校稿——立即下载搭把手，开启沉静创作。',
    },

    'hardware-lab': {
      id: 'hardware-lab',
      icon: 'cpu',
      tone: 'slate',
      chipLabel: '硬件创客与 3D 实验室',
      chipHint: '离线 STL/KiCad 预览与局域网 3D 打印机桥接',
      shortSummary:
        '离线直看 3D STL 模型与 KiCad 电路板，锁死器件 Datasheet 原件并自动伴读，核对 BOM 与打印日志，通过局域网白名单安全联动 3D 打印机。',
      seoTitle: '硬件创客、PCB 与 3D 打印实验室场景 — 搭把手（TideHand）',
      seoDescription:
        '真正为本地物理世界打造的 AI 硬件工作台：离线 3D Mesh（STL/OBJ）与 KiCad/Gerber 预览器、器件手册原件保护与伴读、BOM 审查、Trusted LAN 3D 打印机桥接与手机锁屏监控。',
      eyebrow: '使用场景 · 内置硬件与 3D 打印场景包',
      headline: '看 3D 模型、审电路板、连局域网打印机——云端做不到的硬件工作台，在本机闭环。',
      lead: '纯云端 AI 碰不到你书房里的 3D 打印机、串口台，也不敢放心上传核心 Gerber 工程。搭把手直接绑定本地硬件目录，内置离线 STL / KiCad 预览、只读器件手册伴读与管理员白名单 Trusted LAN 桥接。',
      persona: '3D 打印玩家、嵌入式 / PCB 工程师与硬件创客',
      modesUsed: '文件夹项目 · 3D & KiCad 预览插件 · Trusted LAN · 加密 Vault',
      devices: 'Mac · Windows · 局域网 3D 打印机（Moonraker/OctoPrint）· 手机锁屏',
      metrics: [
        { value: 'STL+PCB', label: '隔离离线 3D 模型与 KiCad / Gerber 预览' },
        { value: 'LAN 直连', label: '管理员白名单安全桥接局域网设备' },
        { value: '0 上云', label: '核心结构件、电路图与实验密钥全留本机' },
      ],
      mobileCapture: '/captures/launchpad-zh.png',
      mobileCaptureAlt: '搭把手本地硬件工作台与快捷创建',
      previewSteps: [
        {
          id: 'cad-viewer',
          tabLabel: '01 · 离线 3D 模型 × KiCad 预览',
          statusTag: 'tidehand-viewer:// · 零外联沙箱',
          headline: '结构件 STL 与 PCB 板图直接在对话旁顺畅检视',
          detail:
            '通过隔离沙箱预览插件离线查看 STL / OBJ 三维模型与 KiCad / Gerber 电路板；可插拔 CAD/EDA 元数据提取器自动把外形尺寸、三角面数和板层信息送入 FTS5，电脑与手机端都能直接检索硬件参数。',
          primaryArtifact: 'enclosure-v4.stl（118×74×32 mm · 14.2k 面）+ revB.kicad_pcb',
          guardrailNote: '零外联 tidehand-viewer:// 沙箱，绝不上传专有结构与板图',
          highlights: [
            '内置「硬件与 3D 打印」场景包（`maker-hardware-v1`）开箱即用',
            'CAD/EDA 提取器让模型尺寸与封装信息在双端直接可查',
            '原地编辑 bom.csv 与 print-log.csv，自带 SHA-256 冲突锁',
          ],
        },
        {
          id: 'datasheet-bom',
          tabLabel: '02 · 器件手册伴读 × 打板前 BOM 审查',
          statusTag: 'immutableDirs · 引脚与耐压核查',
          headline: '锁死 Datasheet 原件，赶在打板前揪出封装与降额隐患',
          detail:
            'MCU、电源芯片与传感器 PDF 手册严守 immutableDirs 原件保护；硬件实验搭档自动把极限参数、引脚定义和注意事项沉淀为同级 *.notes.md，并在投产前交叉核对 bom.csv 的耐压降额与封装匹配。',
          primaryArtifact: 'stm32g4-datasheet.notes.md + 揪出 2 处电容耐压裕量不足',
          guardrailNote: '原始手册与发板 Gerber 严锁只读，AI 仅在旁侧输出评审笔记',
          highlights: [
            'Vision 视觉识别精准读取复杂电气特性表与封装尺寸图',
            '新丢入目录的器件手册可经审批自动生成伴读摘要',
            '单写者项目共享记忆持续追踪各版硬件 Errata 与飞线记录',
          ],
        },
        {
          id: 'lan-printer',
          tabLabel: '03 · 局域网白名单 3D 打印机 × 锁屏盯进度',
          statusTag: 'Trusted LAN · Vault 密钥 · 灵动岛',
          headline: '零公网暴露直连 Moonraker / OctoPrint，手机锁屏随时看温控',
          detail:
            '在设置里为局域网 Klipper/Moonraker 或 OctoPrint 录入精确的 scheme+host+port 白名单，API Key 走零触碰加密 Vault 注入请求头；手机锁屏实时接收打印温度、进度与异常告警，结束自动写入测试日志。',
          primaryArtifact: 'Voron 2.4 · 喷头 210°C / 热床 60°C · 进度 68%（剩余 24m）',
          guardrailNote: '精确 host:port 白名单 · 拦截云元数据 IP、跨源重定向与访客调用',
          highlights: [
            'API Key 留在加密 Vault 内存注入，绝不以明文出现在对话历史',
            '可选装 3D 打印机桥接与硬件实验台 / 串口 MCP 运行时包',
            '家庭共享访客与外部群聊默认彻底隔离局域网硬件设备',
          ],
        },
      ],
      beforeAfter: [
        {
          tag: '云端触不到物理设备',
          before: '网页版 AI 既看不到你本地的 STL / KiCad 文件，更无法安全对接内网里的 3D 打印机和串口实验台。',
          after:
            '搭把手直接跑在实验室电脑本机，内置离线 3D / KiCad 预览器，并通过管理员白名单 Trusted LAN 安全桥接局域网设备。',
        },
        {
          tag: '打板返工成本高',
          before: '深夜翻几百页英文芯片手册眼花缭乱，直到板子寄回焊接时才发现封装画错或电容耐压不够。',
          after: '器件手册放进 immutableDirs 自动生成带 [p.N] 页码的伴读笔记，打板前一键交叉审查 BOM 与电源轨参数。',
        },
        {
          tag: '内网安全隐患',
          before: '为了远程盯打印把内网设备直接映射公网，或者把打印机 API Key 明文写进脚本里。',
          after: '精确 host:port 白名单 + 零触碰 Vault 加密注入，搭配 E2EE 手机推送，零公网端口暴露照样随时掌控。',
        },
      ],
      moments: [
        {
          stepNum: '01',
          momentTitle: '发板打样前的 BOM 与电源轨自检',
          triggerLabel: 'KiCad 预览 + BOM 审查 + 器件手册伴读',
          promptExample:
            '对照 @02-Datasheets/buck-reg.notes.md 里的电气参数，逐项核查 @03-PCB/bom.csv：标出所有耐压降额不足 2 倍的电容、封装不匹配料号和建议替换的常用物料。',
          howItWorks:
            '硬件实验搭档结合本地 CSV 表格与带页码引用的手册伴读笔记做交叉核算，生成可直接勾选确认的发板前检查单。',
          deliverable: '04-Reviews/发板前BOM核查.md（含 [p.N] 手册出处）',
          safetyBoundary: '器件手册与生产 Gerber 受 immutableDirs 硬保护，零误改风险',
        },
        {
          stepNum: '02',
          momentTitle: '反复微调 3D 打印外壳装配公差',
          triggerLabel: '离线 3D Mesh 预览 + 打印测试日志',
          promptExample:
            '结合 @01-CAD/enclosure-v4.stl 的尺寸元数据与 @05-Logs/print-tests.csv 上次翘边记录，给出这次 PETG 切片的墙厚、补偿与热床温度调整建议，并新增一条测试日志。',
          howItWorks:
            'CAD 元数据提取器把包围盒与网格信息直接交给助手，同时你在右侧离线旋转检视 STL 模型，实验参数规范沉淀进 CSV。',
          deliverable: '校准后的打印参数建议 + 更新后的 print-tests.csv 记录',
          safetyBoundary: '全离线沙箱渲染三维模型，专有结构件绝不外传云端',
        },
        {
          stepNum: '03',
          momentTitle: '离开工作台后盯着一场 6 小时的长打印',
          triggerLabel: 'Trusted LAN 打印机桥接 + 手机锁屏更新',
          promptExample:
            '每 20 分钟查询一次已加白名单的 Moonraker 打印机状态：温控和进度正常时保持静默，若出现暂停、热失控告警或打印完成，立刻推送到我手机并记录耗材与耗时。',
          howItWorks:
            '宿主通过精确白名单与 Vault 密钥安全查询内网打印机，正常时零打扰，关键节点第一时间通过端到端加密直达你的手机锁屏。',
          deliverable: '打印异常/完成即时提醒 + 自动落盘的耗时与耗材日志',
          safetyBoundary: '仅管理员可用 Trusted LAN，严禁外部群聊与访客触发',
        },
      ],
      quickstart: {
        packTitle: '选用「硬件与 3D 打印」场景包（`maker-hardware-v1`）',
        packDetail:
          '自动建好 CAD、只读 Datasheets、PCB/BOM 与打印日志目录，并推荐一键启用 3D Mesh、KiCad 与打印机桥接插件。',
        routingTitle: '支持视觉的推理模型 + 轻量巡检模型',
        routingDetail: '读芯片手册图表和原理图调用 Vision 推理模型，局域网定时状态巡检走轻量高速模型。',
        permissionTitle: '工作区自动 + Trusted LAN 白名单 + Vault',
        permissionDetail: '在设置中仅放行精确的内网打印机/仪表 host:port，密钥直接存入本机加密 Vault。',
        devicesTitle: '工作台电脑 + 手机锁屏实时活动',
        devicesDetail: '桌面端检视 3D 模型与电路板，离开工位后用 iOS 灵动岛或 Android 实时更新盯长耗时打印。',
      },
      ctaTitle: '终于有一套真正懂硬件与本地实验台的 AI 工作区。',
      ctaLead: '离线 3D / KiCad 预览、只读手册伴读与安全局域网设备桥接——免费下载、Apache-2.0 开源。',
    },
  },
};

export function getScenarioHref(lang: Lang, id: ScenarioId): string {
  return lang === 'zh' ? `/zh/use-cases/${id}/` : `/use-cases/${id}/`;
}

export function getUseCasesIndexHref(lang: Lang): string {
  return lang === 'zh' ? '/zh/use-cases/' : '/use-cases/';
}

export function getScenarioList(lang: Lang): ScenarioContent[] {
  return SCENARIO_IDS.map((id) => SCENARIOS[lang][id]);
}
