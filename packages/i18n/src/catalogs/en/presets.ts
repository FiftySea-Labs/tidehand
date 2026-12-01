import { defineMessages } from '../../message';

export const enPresets = defineMessages('presets', {
  'presets.appIcon.default': 'Classic',
  'presets.appIcon.porcelain': 'Porcelain',
  'presets.appIcon.abyssal': 'Abyssal',
  'presets.appIcon.coral': 'Coral',
  'presets.appIcon.copper': 'Copper',
  'presets.appIcon.glass': 'Glass',
  'presets.appIcon.blueprint': 'Line',
  'presets.settingsPlace.general.title': 'General',
  'presets.settingsPlace.general.summary':
    'Interface language, desktop background/sleep behavior, launch at login, keyboard shortcuts, local data path, and portable export.',
  'presets.settingsPlace.general.keywords':
    'general,language,chinese,english,shortcut,shortcuts,background,sleep,login,startup,data,export,import',
  'presets.settingsPlace.appearance.title': 'Appearance',
  'presets.settingsPlace.appearance.summary':
    'Light/Dark/Auto mode, theme presets, custom themes, accent color, Clasp Tide app icon, font size, layout density, contrast, reduced motion, fonts, chat width/style, and sidebar vibrancy.',
  'presets.settingsPlace.appearance.keywords':
    'appearance,theme,dark,light,auto,color,accent,coral,stone,slate,sage,paper,icon,app icon,font,size,density,compact,spacious,contrast,motion,vibrancy,chat width,bubble',
  'presets.settingsPlace.models.title': 'Models & Providers',
  'presets.settingsPlace.models.summary':
    'Model provider connections, API keys, OAuth sign-in, model catalog, pricing, and default model selection.',
  'presets.settingsPlace.models.keywords':
    'model,models,provider,providers,api key,oauth,openai,anthropic,claude,codex,deepseek,ollama,lm studio,gemini,antigravity,pricing',
  'presets.settingsPlace.routes.title': 'Model Routes',
  'presets.settingsPlace.routes.summary':
    'Multi-provider fallback routes, account pools, smart routing rules, and cross-provider handoff policy.',
  'presets.settingsPlace.routes.keywords': 'route,routes,routing,fallback,pool,handoff',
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
  'presets.settingsPlace.mcp.title': 'MCP Apps & Servers',
  'presets.settingsPlace.mcp.summary':
    'Local stdio and Streamable HTTP MCP servers, OAuth connections, read-only hint trust, and app catalog installation.',
  'presets.settingsPlace.mcp.keywords': 'mcp,server,servers,integration,integrations,app,apps,oauth',
  'presets.settingsPlace.browser.title': 'Built-in Browser & Profiles',
  'presets.settingsPlace.browser.summary':
    'Built-in Chromium browser toggle, isolated Profiles (Default / Own / Named), localhost access policy, domain allowlist, and human takeover controls.',
  'presets.settingsPlace.browser.keywords': 'browser,profile,profiles,chromium,playwright,web,cookie,login,localhost',
  'presets.settingsPlace.channels.title': 'IM Channels',
  'presets.settingsPlace.channels.summary':
    'Direct Feishu, Telegram, Slack, Discord, DingTalk, and WeCom bot channel bindings and credentials.',
  'presets.settingsPlace.channels.keywords': 'channel,channels,im,feishu,lark,telegram,slack,discord,dingtalk,wecom',
  'presets.settingsPlace.remote.title': 'Remote Access & Devices',
  'presets.settingsPlace.remote.summary':
    'Mobile companion pairing QR codes, paired devices, M18 family sharing ACL, LAN discovery, and E2EE relay server settings.',
  'presets.settingsPlace.remote.keywords': 'remote,mobile,phone,pair,pairing,qr,device,devices,acl,family,relay,lan',
  'presets.settingsPlace.permissions.title': 'Permissions & Sandbox',
  'presets.settingsPlace.permissions.summary':
    'Authorized folders, saved approval rules, controlled browser, macOS computer use, and local data security.',
  'presets.settingsPlace.permissions.keywords':
    'permission,permissions,approval,sandbox,folder,folders,browser,computer use,cua,shell,security',
  'presets.settingsPlace.notifications.title': 'Notifications',
  'presets.settingsPlace.notifications.summary':
    'Desktop notification toggles for approvals, run completion, run failure, sound, and summary previews.',
  'presets.settingsPlace.notifications.keywords': 'notification,notifications,alert,alerts,sound,mute,summarize',
  'presets.settingsPlace.diagnostics.title': 'Diagnostics & Updates',
  'presets.settingsPlace.diagnostics.summary':
    'Application logs, crash reports, diagnostic bundle export, and desktop update channel/status.',
  'presets.settingsPlace.diagnostics.keywords': 'diagnostics,log,logs,debug,crash,update,updates,version',
  'presets.providerGuidance.bedrock.summary':
    'Native AWS SigV4 signing is not bundled yet. Use an OpenAI/Anthropic-compatible Bedrock gateway via Custom provider, or configure AWS credentials once native signing lands.',
  'presets.providerGuidance.bedrock.credentialNote':
    'Checks ~/.aws/credentials or AWS_ACCESS_KEY_ID locally (read-only).',
  'presets.providerGuidance.bedrockEu.summary':
    'Native AWS SigV4 signing is not bundled yet. Connect via an OpenAI/Anthropic-compatible Bedrock gateway in Custom provider.',
  'presets.providerGuidance.bedrockEu.credentialNote': 'Checks ~/.aws/credentials locally (read-only).',
  'presets.providerGuidance.azure.summary':
    'Replace <resource> with your Azure AI Foundry resource name and provide your Azure API key.',
  'presets.providerGuidance.azure.credentialNote': 'Uses OpenAI Responses v1 endpoint with API key authentication.',
  'presets.providerGuidance.vertex.summary':
    'Native Google Vertex ADC / OAuth2 token minting and Gemini wire protocol are not bundled yet. Use a compatible OpenAI/Anthropic endpoint via Custom provider.',
  'presets.providerGuidance.vertex.credentialNote':
    'Checks ~/.config/gcloud/application_default_credentials.json locally (read-only).',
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
});
