import { defineMessages } from '../../message';

export const enPresets = defineMessages('presets', {
  'presets.appIcon.default': 'Classic',
  'presets.appIcon.porcelain': 'Porcelain',
  'presets.appIcon.abyssal': 'Abyssal',
  'presets.appIcon.coral': 'Coral',
  'presets.appIcon.copper': 'Copper',
  'presets.appIcon.glass': 'Glass',
  'presets.appIcon.blueprint': 'Line',
  'presets.settingsPlace.overview.title': 'Overview',
  'presets.settingsPlace.overview.summary':
    'System health gaps, models, runtimes, channels, remote access, usage summary, and quick actions.',
  'presets.settingsPlace.overview.keywords': 'overview,home,status,health,summary,dashboard,console,check',
  'presets.settingsPlace.general.title': 'General',
  'presets.settingsPlace.general.summary':
    'Interface language, desktop background/sleep behavior, and launch at login.',
  'presets.settingsPlace.general.keywords':
    'general,language,chinese,english,background,sleep,awake,keep awake,always,login,startup,tray',
  'presets.settingsPlace.appearance.title': 'Appearance',
  'presets.settingsPlace.appearance.summary':
    'Light/Dark/Auto mode, theme presets, custom themes, accent color, Clasp Tide app icon, font size, layout density, contrast, reduced motion, fonts, chat width/style, and sidebar vibrancy.',
  'presets.settingsPlace.appearance.keywords':
    'appearance,theme,dark,light,auto,color,accent,coral,stone,slate,sage,paper,icon,app icon,font,size,density,compact,spacious,contrast,motion,vibrancy,chat width,bubble',
  'presets.settingsPlace.notifications.title': 'Notifications',
  'presets.settingsPlace.notifications.summary':
    'Desktop notification toggles for approvals, run completion, run failure, sound, and summary previews.',
  'presets.settingsPlace.notifications.keywords': 'notification,notifications,alert,alerts,sound,mute,summarize',
  'presets.settingsPlace.shortcuts.title': 'Keyboard Shortcuts',
  'presets.settingsPlace.shortcuts.summary':
    'Customize, disable, or reset global desktop keyboard shortcuts for search, sidebar, inspector, and host switching.',
  'presets.settingsPlace.shortcuts.keywords': 'shortcut,shortcuts,keyboard,hotkey,keybinding,keymap',
  'presets.settingsPlace.models.title': 'Models & Providers',
  'presets.settingsPlace.models.summary':
    'Model provider connections, API keys, OAuth sign-in, model catalog, pricing, and default model selection.',
  'presets.settingsPlace.models.keywords':
    'model,models,provider,providers,api key,oauth,openai,anthropic,claude,codex,deepseek,ollama,lm studio,magpie,gemini,antigravity,pricing',
  'presets.settingsPlace.routes.title': 'Model Routes',
  'presets.settingsPlace.routes.summary':
    'Multi-provider fallback routes, account pools, smart routing rules, and cross-provider handoff policy.',
  'presets.settingsPlace.routes.keywords': 'route,routes,routing,fallback,pool,handoff',
  'presets.settingsPlace.runtimes.title': 'Runtimes & CLI Tools',
  'presets.settingsPlace.runtimes.summary':
    'Installed versions, update checks, source switching, and updates for AI harnesses (Codex, Claude, Antigravity, OpenCode, Pi) and supporting tools (Python, uv, Node.js, CUA, Sherpa-ONNX).',
  'presets.settingsPlace.runtimes.keywords':
    'runtime,runtimes,cli,harness,codex,claude,antigravity,opencode,pi,python,uv,node,cua,sherpa,version,update,upgrade,toolchain',
  'presets.settingsPlace.voice.title': 'Voice & Dictation',
  'presets.settingsPlace.voice.summary':
    'Local speech-to-text dictation engine, microphone permissions, hotwords, and text-to-speech playback.',
  'presets.settingsPlace.voice.keywords': 'voice,dictation,microphone,mic,speech,tts,whisper',
  'presets.settingsPlace.usage.title': 'Usage & Analytics',
  'presets.settingsPlace.usage.summary':
    'Token consumption, estimated API cost, subscription quota tracking, and CSV/JSON usage export.',
  'presets.settingsPlace.usage.keywords': 'usage,tokens,cost,billing,quota,analytics',
  'presets.settingsPlace.skills.title': 'Skills',
  'presets.settingsPlace.skills.summary':
    'Local skill directories, GitHub skill installation, and skill enablement across BOTs and Flows.',
  'presets.settingsPlace.skills.keywords': 'skill,skills,plugin',
  'presets.settingsPlace.mcp.title': 'Apps & Tools',
  'presets.settingsPlace.mcp.summary':
    'MCP servers, app catalog, web search engine, built-in browser, computer use, and local API.',
  'presets.settingsPlace.mcp.keywords':
    'mcp,server,servers,integration,integrations,app,apps,tool,tools,oauth,search,browser,computer use,local api',
  'presets.settingsPlace.browser.title': 'Built-in Browser & Profiles',
  'presets.settingsPlace.browser.summary':
    'Built-in Chromium browser toggle, isolated Profiles (Default / Own / Named), localhost access policy, domain allowlist, and human takeover controls.',
  'presets.settingsPlace.browser.keywords': 'browser,profile,profiles,chromium,playwright,web,cookie,login,localhost',
  'presets.settingsPlace.channels.title': 'Channels & Webhooks',
  'presets.settingsPlace.channels.summary':
    'Direct Feishu, Telegram, Slack, Discord, DingTalk, WeCom channels and inbound webhook triggers.',
  'presets.settingsPlace.channels.keywords':
    'channel,channels,im,feishu,lark,telegram,slack,discord,dingtalk,wecom,webhook,webhooks',
  'presets.settingsPlace.remote.title': 'Remote Access & Devices',
  'presets.settingsPlace.remote.summary':
    'Mobile companion pairing QR codes, paired devices, M18 family sharing ACL, LAN discovery, and E2EE relay server settings.',
  'presets.settingsPlace.remote.keywords': 'remote,mobile,phone,pair,pairing,qr,device,devices,acl,family,relay,lan',
  'presets.settingsPlace.permissions.title': 'Permissions & Security',
  'presets.settingsPlace.permissions.summary':
    'Chat remote content privacy, authorized folders, saved approval rules, and encrypted secret vault.',
  'presets.settingsPlace.permissions.keywords':
    'permission,permissions,approval,sandbox,folder,folders,security,privacy,remote content,vault,secret',
  'presets.settingsPlace.data.title': 'Data & Backups',
  'presets.settingsPlace.data.summary':
    'Local data directory, default BOT workspaces folder, portable ZIP export/import, and workspace snapshots.',
  'presets.settingsPlace.data.keywords':
    'data,storage,folder,workspace,backup,backups,snapshot,restore,export,import,zip,portable',
  'presets.settingsPlace.updates.title': 'Updates & About',
  'presets.settingsPlace.updates.summary':
    'Current app version, Git commit, update checks, automatic downloads, idle auto-install, and release channel.',
  'presets.settingsPlace.updates.keywords': 'update,updates,upgrade,version,about,commit,channel,beta,stable,release',
  'presets.settingsPlace.diagnostics.title': 'Diagnostics & Logs',
  'presets.settingsPlace.diagnostics.summary':
    'Application health, logs, crash dumps, logging preferences, and diagnostic bundle export.',
  'presets.settingsPlace.diagnostics.keywords': 'diagnostics,log,logs,debug,crash,health,trace',
  'presets.providerGuidance.bedrock.summary':
    'Connect directly to Amazon Bedrock using your local AWS profile/credentials, AWS access keys, or a Bedrock API key.',
  'presets.providerGuidance.bedrock.credentialNote':
    'Supports ~/.aws/credentials profiles, AWS IAM access keys (stored encrypted), or AWS_BEARER_TOKEN_BEDROCK.',
  'presets.providerGuidance.bedrockEu.summary':
    'Connect directly to Amazon Bedrock (EU) using your local AWS profile/credentials, AWS access keys, or a Bedrock API key.',
  'presets.providerGuidance.bedrockEu.credentialNote':
    'Supports ~/.aws/credentials profiles, AWS IAM access keys (stored encrypted), or AWS_BEARER_TOKEN_BEDROCK.',
  'presets.providerGuidance.azure.summary':
    'Replace <resource> with your Azure AI Foundry resource name and provide your Azure API key.',
  'presets.providerGuidance.azure.credentialNote': 'Uses OpenAI Responses v1 endpoint with API key authentication.',
  'presets.providerGuidance.vertex.summary':
    'Connect directly to Google Vertex AI using Application Default Credentials (ADC), a Service Account JSON file, or a Vertex API key.',
  'presets.providerGuidance.vertex.credentialNote':
    'Supports gcloud ADC, GOOGLE_APPLICATION_CREDENTIALS JSON path, or API key with project and location.',
  'presets.providerGuidance.magpie.summary':
    'Connect to your local Magpie AI gateway to access pooled subscriptions, API keys, and routing groups through one provider.',
  'presets.providerGuidance.magpie.credentialNote':
    'Start Magpie or run magpie serve (default port 3425). No API key is needed on this machine.',
  'presets.providerGuidance.ollama.summary': 'Connect to a local Ollama server running on this Mac without an API key.',
  'presets.providerGuidance.ollama.credentialNote': 'Ensure Ollama is running locally (default port 11434).',
  'presets.providerGuidance.lmstudio.summary':
    'Connect to LM Studio’s local OpenAI-compatible server without an API key.',
  'presets.providerGuidance.lmstudio.credentialNote': 'Enable Local Server in LM Studio (default port 1234).',
  'presets.providerGuidance.vllm.summary': 'Connect to a local vLLM OpenAI-compatible endpoint.',
  'presets.providerGuidance.vllm.credentialNote': 'Default port 8000; no API key required for local loopback.',
  'presets.providerGuidance.unsupportedFallback':
    'Native cloud signing protocol required by this provider is not bundled yet.',
  'presets.oauth.xai': 'Sign in with SuperGrok',
  'presets.oauth.openrouter': 'Sign in with OpenRouter',
  'presets.oauth.githubCopilot': 'Sign in with GitHub Copilot',
  'presets.oauth.minimaxGlobal': 'Sign in with MiniMax',
  'presets.oauth.minimaxCn': 'Sign in with MiniMax CN',
  'presets.oauth.kimiCode': 'Sign in with Kimi Code',
  'presets.oauth.nous': 'Sign in with Nous Hermes',
  'presets.dictation.sensevoice.summary':
    'Recommended for Chinese/English mixed speech, <150ms local latency, built-in punctuation.',
  'presets.dictation.sensevoice.languages': 'zh / en / yue / ja / ko',
  'presets.dictation.parakeet.summary': 'High-accuracy English dictation for technical terms and fast speech.',
  'presets.dictation.parakeet.languages': 'en',
  'presets.dictation.whisper.summary': 'Broad 99-language offline coverage.',
  'presets.dictation.whisper.languages': '99 languages',
  'presets.appCatalog.notion.name': 'Notion',
  'presets.appCatalog.notion.tagline': 'Pages, databases, and workspace search',
  'presets.appCatalog.linear.name': 'Linear',
  'presets.appCatalog.linear.tagline': 'Issues, cycles, triage, and project updates',
  'presets.appCatalog.feishuDocs.name': 'Feishu',
  'presets.appCatalog.feishuDocs.tagline': 'Cloud documents, messages, and groups',
  'presets.appCatalog.figma.name': 'Figma',
  'presets.appCatalog.figma.tagline': 'Design files, frames, and component specs',
  'presets.appCatalog.github.name': 'GitHub',
  'presets.appCatalog.github.tagline': 'Repositories, pull requests, issues, and code',
  'presets.appCatalog.github.patLabel': 'Personal Access Token',
  'presets.appCatalog.atlassian.name': 'Atlassian',
  'presets.appCatalog.atlassian.tagline': 'Jira issues and Confluence knowledge base',
  'presets.appCatalog.appleApps.name': 'Apple Apps',
  'presets.appCatalog.appleApps.tagline': 'Mail, Calendar, Notes, Reminders, Contacts on this Mac',
  'presets.appCatalog.vercel.name': 'Vercel',
  'presets.appCatalog.vercel.tagline': 'Deployments, projects, and runtime logs',
  'presets.appCatalog.supabase.name': 'Supabase',
  'presets.appCatalog.supabase.tagline': 'Databases, migrations, and project config',
  'presets.appCatalog.sentry.name': 'Sentry',
  'presets.appCatalog.sentry.tagline': 'Error tracking, stack traces, and releases',
  'presets.appCatalog.cloudflareDocs.name': 'Cloudflare Docs',
  'presets.appCatalog.cloudflareDocs.tagline': 'Official Workers, Pages, and platform docs',
  'presets.appCatalog.context7.name': 'Context7',
  'presets.appCatalog.context7.tagline': 'Up-to-date library and framework documentation',
  'presets.flowTemplate.codeRiskAudit.name': 'Code & Change Risk Audit',
  'presets.flowTemplate.codeRiskAudit.description':
    'Review recent changes in a bound workspace directory and rank findings by severity.',
  'presets.flowTemplate.weeklyDigest.name': 'Weekly Workspace Digest',
  'presets.flowTemplate.weeklyDigest.description':
    'Synthesize documents and notes in the workspace into a concise weekly update.',
  'presets.flowTemplate.docsFreshness.name': 'Docs Freshness Check',
  'presets.flowTemplate.docsFreshness.description':
    'Scan workspace documentation for stale dates, broken assumptions, or contradictions.',
  'presets.flowTemplate.topicRadar.name': 'Topic Intelligence Radar',
  'presets.flowTemplate.topicRadar.description':
    'Track key updates around a chosen topic and deliver an opinionated digest only when meaningful news appears.',
  'presets.cua.screenRecording': 'Screen Recording (capture desktop screenshots)',
  'presets.cua.accessibility': 'Accessibility (read UI tree & send click/keyboard input)',
  'presets.scenarioPack.blank.name': 'Blank folder',
  'presets.scenarioPack.blank.description': 'Bind any existing local folder with zero directory scaffolding.',
  'presets.scenarioPack.investing.name': 'Investment Research',
  'presets.scenarioPack.investing.description':
    'Thesis tracking, AI-protected 04-Research PDF vault, trade journal CSV, quick actions, and approval-gated automations.',
  'presets.scenarioPack.investing.botName': 'Research Analyst',
  'presets.scenarioPack.investing.botRole':
    'Discipline-first investment research assistant. Separate verified filing facts with [p.N] citations from assumptions, maintain thesis notes under 02-Targets, and never mutate original PDFs in 04-Research.',
  'presets.scenarioPack.makerHardware.name': 'Hardware & 3D Printing',
  'presets.scenarioPack.makerHardware.description':
    'Electronics, PCB, firmware, and 3D printing workspace with protected datasheets, BOM table, print tuning logs, and workbench capture.',
  'presets.scenarioPack.makerHardware.botName': 'Hardware Lab Partner',
  'presets.scenarioPack.makerHardware.botRole':
    'Practical electronics, PCB, embedded firmware, and 3D printing engineer. Cite datasheet [p.N] pages for pinouts and limits, check clearances and voltage domains carefully, and help generate parametric CAD and firmware.',
  'presets.scenarioPack.softwareEngineering.name': 'Software Engineering',
  'presets.scenarioPack.softwareEngineering.description':
    'Non-intrusive Git repository workspace with docs tracking, architecture reviews, and engineering-focused assistant defaults.',
  'presets.scenarioPack.softwareEngineering.botName': 'Engineering Partner',
  'presets.scenarioPack.softwareEngineering.botRole':
    'Staff software engineer focused on clean modular abstractions, root-cause debugging, security invariants, and automated tests.',
  'presets.scenarioPack.academicResearch.name': 'Academic Research',
  'presets.scenarioPack.academicResearch.description':
    'Literature vault with AI-protected 01-Papers PDFs, citation tracking table, experiment logs, and manuscript workspace.',
  'presets.scenarioPack.academicResearch.botName': 'Research Fellow',
  'presets.scenarioPack.academicResearch.botRole':
    'Rigorous academic research assistant skilled in PDF paper synthesis, LaTeX/KaTeX notation, experiment logging, and citation-backed writing.',
  'presets.scenarioPack.contentStudio.name': 'Content Studio',
  'presets.scenarioPack.contentStudio.description':
    'Topic calendar, interview material inbox, drafting studio, and multi-format HTML/PDF/slide deliverables.',
  'presets.scenarioPack.contentStudio.botName': 'Editorial Partner',
  'presets.scenarioPack.contentStudio.botRole':
    'Sharp editorial collaborator for structuring outlines, distilling interview transcripts, and polishing clear, reader-first deliverables.',
  'presets.scenarioPack.personalOps.name': 'Personal Ops & Learning',
  'presets.scenarioPack.personalOps.description':
    'Lightweight inbox, weekly planning checklists, evergreen knowledge notes, and periodic reviews.',
  'presets.scenarioPack.personalOps.botName': 'Personal Companion',
  'presets.scenarioPack.personalOps.botRole':
    'Calm, structured personal planning and learning assistant helping triage inbox notes, track priorities, and run weekly reflections.',
  'presets.scenarioPack.academicResearch.mode.research.label': 'Thesis & Papers',
  'presets.scenarioPack.academicResearch.mode.research.description':
    'Protected paper PDFs, literature synthesis table, experiment logs, and manuscript writing.',
  'presets.scenarioPack.academicResearch.mode.semester.label': 'Semester Courses & Exams',
  'presets.scenarioPack.academicResearch.mode.semester.description':
    'Adds multi-course folders, assignment DDL tracker, mistake flashcards, and Socratic coaching.',
  'presets.scenarioPack.contentStudio.mode.editorial.label': 'Articles & Scripts',
  'presets.scenarioPack.contentStudio.mode.editorial.description':
    'Editorial calendar, interview materials, drafts, and multi-format deliverables.',
  'presets.scenarioPack.contentStudio.mode.novel.label': 'Long-Form Fiction & Novel',
  'presets.scenarioPack.contentStudio.mode.novel.description':
    'Adds World Bible, Character sheets, Foreshadowing CSV, numbered Chapters, and single-writer continuity memory.',
  'presets.scenarioPack.personalOps.mode.ops.label': 'Planning & Knowledge',
  'presets.scenarioPack.personalOps.mode.ops.description':
    'Inbox triage, weekly priorities, evergreen notes, and weekly reflections.',
  'presets.scenarioPack.personalOps.mode.journal.label': 'Daily Journal & Reflections',
  'presets.scenarioPack.personalOps.mode.journal.description':
    'Adds YYYY/YYYY-MM daily diary archive, 1-click Today entry, zero-LLM mood/energy log, and gentle evening check-in.',
  'presets.scenarioPack.action.captureNote': 'Capture note',
  'presets.scenarioPack.action.premarketScan': 'Pre-market scan',
  'presets.scenarioPack.action.digestResearchPdf': 'Digest research PDF',
  'presets.scenarioPack.action.logTradeReview': 'Log trade review',
  'presets.scenarioPack.action.captureBenchNote': 'Capture bench note',
  'presets.scenarioPack.action.extractPinoutSpecs': 'Extract pinout & specs',
  'presets.scenarioPack.action.auditBomSourcing': 'Audit BOM & sourcing',
  'presets.scenarioPack.action.logPrintTuning': 'Log 3D print tuning',
  'presets.scenarioPack.action.draftDesignSpec': 'Draft design spec',
  'presets.scenarioPack.action.reviewRecentDiff': 'Review recent diff',
  'presets.scenarioPack.action.diagnoseIssue': 'Diagnose issue',
  'presets.scenarioPack.action.captureResearchNote': 'Capture research note',
  'presets.scenarioPack.action.summarizePaperPdf': 'Summarize paper PDF',
  'presets.scenarioPack.action.compareLiteratureNotes': 'Compare literature notes',
  'presets.scenarioPack.action.addAssignmentDdl': 'Add assignment DDL',
  'presets.scenarioPack.action.quizWeakMistakes': 'Quiz weak mistakes',
  'presets.scenarioPack.action.captureMaterial': 'Capture material',
  'presets.scenarioPack.action.outlineFromMaterials': 'Outline from materials',
  'presets.scenarioPack.action.editorialPolish': 'Editorial polish',
  'presets.scenarioPack.action.newNovelChapter': 'New chapter',
  'presets.scenarioPack.action.continuityCheck': 'Continuity check',
  'presets.scenarioPack.action.quickCapture': 'Quick capture',
  'presets.scenarioPack.action.planThisWeek': 'Plan this week',
  'presets.scenarioPack.action.weeklyReview': 'Weekly review',
  'presets.scenarioPack.action.todaysJournal': "Today's journal",
  'presets.scenarioPack.action.quickMoodLog': 'Quick mood log',
  'presets.scenarioPack.action.monthlyReflection': 'Monthly reflection',
  'presets.scenarioPack.field.assignment': 'Assignment',
  'presets.scenarioPack.field.course': 'Course',
  'presets.scenarioPack.field.dueDate': 'Due date',
  'presets.scenarioPack.field.priority': 'Priority',
  'presets.scenarioPack.field.requirementsNotes': 'Requirements / notes',
  'presets.scenarioPack.field.mood': 'Mood',
  'presets.scenarioPack.field.energyScale': 'Energy (1-5)',
  'presets.scenarioPack.field.whatHappenedThoughts': 'What happened / thoughts',
  'presets.scenarioPack.flow.batchPaperExtraction.name': 'Batch Paper Extraction Matrix',
  'presets.scenarioPack.flow.batchPaperExtraction.description':
    'Map across PDFs in 01-Papers/ with isolated context per paper, then reduce into a structured comparison matrix in 02-Notes/.',
  'presets.scenarioPack.flow.batchChapterContinuity.name': 'Batch Chapter Continuity Audit',
  'presets.scenarioPack.flow.batchChapterContinuity.description':
    'Audit chapters in 04-Chapters/ in parallel against canon memory, world bible, and foreshadowing, then compile a unified continuity report.',
  'presets.scenarioPack.flow.literatureComparisonMatrix.name': 'Literature Comparison Matrix',
  'presets.scenarioPack.flow.literatureComparisonMatrix.description':
    'Synthesize recent papers in 01-Papers and 02-Notes into a structured comparison table.',
  'presets.scenarioPack.flow.examReviewMistakeQuiz.name': 'Exam Review & Mistake Quiz',
  'presets.scenarioPack.flow.examReviewMistakeQuiz.description':
    'Compile core course concepts and weak mistakes into a Socratic exam prep quiz.',
  'presets.scenarioPack.flow.novelChapterEditorialLoop.name':
    'Outline → Draft → Human Review → Continuity Check → Polish',
  'presets.scenarioPack.flow.novelChapterEditorialLoop.description':
    'Structured chapter drafting and canon-safe editorial loop with explicit human review gate.',
  'presets.scenarioPack.flow.monthlyReflectionThemeDigest.name': 'Monthly Reflection & Theme Digest',
  'presets.scenarioPack.flow.monthlyReflectionThemeDigest.description':
    'Synthesize a month of daily journal entries into recurring themes, energy shifts, and grounded highlights.',
});
