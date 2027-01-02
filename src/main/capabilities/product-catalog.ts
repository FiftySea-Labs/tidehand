import { avatarPresets, avatarStylePacks } from '@tidehand/avatar-kit';
import { readSystemSkillReference } from '../skills/system-skill-references';

export interface ProductCapabilityEntry {
  key: string;
  title: string;
  oneLiner: string;
  detail: string;
}

export interface ProductHelpEntry {
  key: string;
  title: string;
  summary: string;
  content: string;
  aliases: readonly string[];
}

/**
 * Authoritative on-demand product facts for `app_capabilities({ scope: "product" })`.
 */
export const PRODUCT_CAPABILITIES: readonly ProductCapabilityEntry[] = [
  {
    key: 'about-tidehand',
    title: 'About TideHand',
    oneLiner:
      'Open-source local-first AI assistant with Desktop, Mobile, Relay, BOTs, Visual Flows, Built-in Browser, Skills, and Vault.',
    detail:
      'TideHand (Chinese name: 搭把手) is a local-first open-source AI assistant running across Desktop (macOS/Windows/Linux), Mobile (iOS/Android), and an optional end-to-end encrypted Relay. Users connect their own AI model providers or CLI runtimes directly, organize work into persistent BOTs and reusable visual DAG Flows, and keep credentials isolated in an encrypted host Vault.',
  },
  {
    key: 'permissions-and-trust',
    title: 'Permission Policies & Full Access Mode',
    oneLiner:
      'Three tiers per BOT/Flow (ask, workspace_auto, trusted / Full access); AI can tighten permissions but only the owner can widen them.',
    detail:
      'Each BOT or Flow runs under ask (read-only inside bound workspace; confirm writes/shell), workspace_auto (default: auto-allow in-workspace file ops, trusted read-only MCP tools, and routine in-workspace shell commands when an OS-enforced offline sandbox is active; confirm network-intent shell, Vault env, high-risk commands, outside/sensitive/skill paths, or non-sandboxed platforms), or trusted (displayed as Full access: interactive owner 1:1 BOT runs, the isolated owner lane of active native multi-BOT group chats, interactive writable Flows, and owner IM DMs pass straight through without application-layer path/shell blacklists—allowing host file ops, unsandboxed shell, background terminals, unclassified native CLI tools, MCP apps, browser, and, in 1:1 BOT and Flow runs, desktop control and screen capture—while still honoring explicit capability toggles, Plan Mode, `.tidehand/`/`immutableDirs`, OS TCC prompts, privilege escalation guards, pinned Flow child privilege drift, untrusted workspace skills, and explicit Flow approval checkpoints; meanwhile unattended schedules/Flows, Plan Mode, read-only Flows, `ask`, `workspace_auto`, group guest lanes, external IM group chats, and non-owner sessions remain strictly isolated with full host-state, Keychain, runtime token, and OS sandbox protection). Controlled Shell defaults ON (opt-out per BOT/Flow in Inspector -> Apps & Skills). AI tools enforce a one-way ratchet and can never widen permissions; inside native multi-BOT group chats, owner and non-owner turns run in separate isolated lanes (`botCursors`/`botCompactions` vs `guestBotCursors`/`guestBotCompactions`, separate harness sessions, and untrusted `"trust":"guest"` framing for guest transcript rows), desktop control (`cua_*`) still requires confirmation and `capture_screen` remains 1:1-only, while group guest lanes, external group chats, and non-owner sessions never inherit Full access. Use open_settings_link({ scope: "executor_inspector", section: "permissions" }) to switch policies or section: "capabilities" for Controlled Shell.',
  },
  {
    key: 'computer-use',
    title: 'Computer Use (macOS Desktop Automation)',
    oneLiner:
      'Controlled macOS desktop automation via cua-driver (cua_* tools), opt-in globally in Settings -> Apps -> Local.',
    detail:
      'Computer Use enables desktop window inspection, accessibility-tree queries, clicks, typing, and hotkeys on macOS via cua-driver. It is disabled by default at machine scope and requires both enabling the toggle in Settings -> Apps -> Local and granting macOS Accessibility and Screen Recording permissions. Under ask and workspace_auto modes, mutating actions and sensitive apps (Keychain, password managers, System Settings) require explicit confirmation; under owner Full access (`trusted`) mode, enabled 1:1 BOTs and Flows operate Computer Use and screen capture without routine popups, while native multi-BOT group chats keep desktop control confirmation active and exclude `capture_screen`. Shell GUI-input workarounds (osascript keystroke/click, cliclick) are blocked while Computer Use is off. Always check app_capabilities({ scope: "runtime", capabilityId: "computer_use" }) before assuming availability.',
  },
  {
    key: 'built-in-browser',
    title: 'Built-in Persistent Browser & Main-Window Split Dock',
    oneLiner:
      'Persistent-profile Chromium browser (browser_* tools) with an inline main-window split dock, seamless detach/re-dock, snapshot refs, Vault secret fill, and interactive human handoff.',
    detail:
      'TideHand includes a built-in Chromium browser with persistent named profiles managed in Settings -> Apps -> Local. On Desktop, it opens directly inside a resizable right-side main-window split dock (with DOM tabs, URL bar, one-click Human Takeover toggle, seamless detach to a standalone window without reloading or dropping CDP sessions, DPI zoom scaling, and automatic modal occlusion snapshot cover). Prefer connected authenticated MCP integrations when reading or updating supported services instead of automating their web UI. Use browser_open, browser_snapshot, browser_screenshot (supporting optional format="png"|"jpeg" and quality=1..100, with automatic JPEG compression when captures exceed 4.5 MiB and viewport fallback if fullPage stalls), browser_tabs (supporting single tabId or batch tabIds close), browser_evaluate (with structured JS error summaries), and browser_act (preferring snapshot refs r<rev>:e<N> over CSS selectors). On login walls, captchas, or payment screens, call browser_handoff for human takeover or browser_fill_secret for saved Vault entries instead of asking for passwords in chat.',
  },
  {
    key: 'skills',
    title: 'Local & Workspace Skills',
    oneLiner:
      'Reusable SKILL.md instruction folders active by default (opt-out per BOT/Flow), readable progressively via read_skill and read_skill_file, with optional auto-suggested Skill refinements.',
    detail:
      'Skills are folders containing SKILL.md (up to 128 KB on disk) and optional scripts, templates, or reference files (packages up to 50 MB / 1,000 files). Workspace skills (.agents/skills or .claude/skills) and enabled global skills are exposed as a compact catalog index (with Unicode-safe 160-code-point per-skill description truncation and aggregate startup description budgets) and loaded on demand via read_skill (supporting startLine/endLine pagination for large manifests and returning rootPath in interactive owner runs so bundled Skill scripts and isolated runtime dependencies such as uv venv / pip install can run under normal permission policy — direct passthrough in interactive owner Full access trusted, approval-gated in ask/workspace_auto, while preserving strict host-state isolation for non-owner, group, unattended, Plan Mode, ask, and workspace_auto runs) and read_skill_file (with post-compaction Skill reload guards so compacted Claude sessions never follow stale pre-compaction skill text). Use create_skill / update_skill / bind_skill for local managed Skills, search_skill_registry / install_skill for complete remote Skill packages from ClawHub, skills.sh, or GitHub (downloading full archives with scripts and POSIX executable bits preserved, escalating to high-risk confirmation when scripts are present, pinning bundleDigest, reporting runtime dependency hints, and supporting one-click Undo), or open_settings_link({ scope: "settings", page: "skills" }) for deletions (moving managed Skill folders to OS Trash while preserving linked folders), visual browsing, or managing auto-suggested Skill improvements (which trigger after owner 1:1 corrections, tool recoveries, or smooth multi-step workflows following a 15-minute idle flush, reject drafts that trigger Vault/secret redaction or introduce new [REDACTED]/••• placeholders, and land in Inbox for review without auto-applying).',
  },
  {
    key: 'flows-vs-schedules',
    title: 'Schedules vs Visual Flows',
    oneLiner:
      'Use schedule_create for reminders and recurring checks; use create_flow for reusable parameterized multi-step DAG pipelines.',
    detail:
      'Schedules (schedule_create / schedule_update / schedule_complete, schedule-archive-v1) run recurring checks, reminders, or digests on a BOT or Flow, with optional endAt expiration and maxRuns (1..1000) limits: completed one-shot schedules and exhausted recurring schedules drain active runs and pending approvals before automatically archiving with localized reason tags (preserving run history permanently for Duplicate, Reschedule, or trial reruns), while failed, blocked, or offline-missed one-shot/final schedules stay in the Active list with an issue badge and auto-archive once a manual rerun succeeds. Schedules also include 5-minute cold-start grace for one-shot rules, automatic failure-alert clearing after recovery or trial runs, unattended readiness checks, quiet-when-unchanged (silentByDefault) controls with L1 consecutive check-in collapsing, explicit opt-in per-schedule external IM push targets with channel session mirroring and delivery receipts, one-shot catchUp, per-schedule model overrides, and merged occurrence/trial history across Desktop and Mobile. Flows (create_flow / update_flow) define reusable parameterized multi-step DAGs with parallel branches, bounded Map-Reduce `kind: "map"` batch nodes (up to 50 workspace glob files or upstream JSON array items at 1–4 concurrency with isolated context, mid-batch quota guards, and valid JSON handoff to Reduce), loop back-edges, zero-token deterministic conditionExpr gates and pre-run guards, per-Flow model/MCP/Skills/notification controls, typed answerSpec outputs, and visual run traces inspectable from both Flow Runs and global Run History.',
  },
  {
    key: 'vault-and-mcp',
    title: 'Encrypted Vault, MCP & External IM Channels',
    oneLiner:
      'Zero-touch encrypted secret handoff (request_secret_handoff), one-click public MCP setup (request_mcp_setup), owner-approved trusted LAN endpoints, and external IM text/file delivery (channel_list_targets, channel_send_message, channel_send_file).',
    detail:
      'Never ask users to paste passwords, API keys, or tokens into chat. Check saved entry names with vault_list, call request_secret_handoff to let the owner save missing secrets directly into the encrypted Vault, and consume them via http_request (vaultHeaders, HTTPS only unless an owner-approved Trusted LAN endpoint explicitly enables allowVaultHeaders) or run_shell (vaultEnv, in-memory only). Owners may explicitly allowlist exact local-network scheme+host+port endpoints (trustedLan.list/save/delete) under Settings -> Permissions -> Access & Grants (open_settings_link({ scope: "settings", page: "permissions", target: "permissions.trustedLan" })) for LAN devices such as 3D printers or lab bench services while keeping cloud metadata IPs, cross-origin redirects, non-owners, and external group runs strictly blocked. Host-global file viewer plugins, CLI/MCP tool packs, and custom scenario pack library imports are managed under Settings -> Apps & MCP -> Extensions (open_settings_link({ scope: "settings", page: "mcp", target: "mcp.projectExtensions" })). TideHand also masks registered Vault and MCP secrets (plus common provider keys, Bearer tokens, and PEM private keys) as [REDACTED] across all model engines during streaming text/reasoning, step notes, Flow DAG outputs, and persisted run snapshots. For public HTTP(S) MCP servers, call request_mcp_setup to pre-fill an owner approval card. To expose TideHand BOTs, memories, Projects, and Flows to external local AI agents (Claude Code, Cursor, Codex, Antigravity) over loopback Streamable HTTP MCP or the zero-dependency tidehand-mcp.mjs stdio shim, guide the owner to Settings -> Remote Access -> Outbound MCP Server via open_settings_link({ scope: "settings", page: "remote", target: "remote.outboundMcp" }) (off by default, scope-gated 8 tools, zero Vault exposure, fail-closed unattended safety floor). For external IM delivery (Feishu, Personal WeChat, Telegram, Slack Socket Mode, Discord Gateway v10, DingTalk Stream/Webhook, WeCom AI Bot WS/Webhook), always call channel_list_targets first to check authorized targets and capabilities (supportsMedia, supportsThread, supportsStreamingEdit, supportsStopButton, supportsReactions, maxTextChars), then use channel_send_message for text or channel_send_file for authorized workspace files/images on media-capable channels. Long-running turns on Feishu, Telegram, Slack, Discord, and WeCom display redacted streaming progress posts with requester/owner-authorized Stop buttons and automatic startup orphan cleanup, while external IM approval cards escape triple-backtick code fences and fail-closed disable Allow actions whenever payloads exceed single-message channel budgets.',
  },
  {
    key: 'settings-control',
    title: 'Product Settings & Deep Links',
    oneLiner:
      'Inspect runtime readiness and control options via app_capabilities, apply safe reversible edits with Undo, and deep-link owner-only switches.',
    detail:
      'Safe preference changes (appearance, language, notifications, shortcuts, global user profile, current BOT profile/one-way tightening) apply directly with persistent SQLite Undo under Workspace Auto and Full Access (`trusted`) modes. Higher-impact changes (desktop behavior including `sleepPreventionMode` off/during_runs/always in Settings -> General, model switch, enabling/binding MCP or Skills) require confirmation under ask/workspace_auto and auto-apply under owner Full Access (`trusted`) mode (while privilege escalation still requires confirmation). Owner-only settings (API keys, Computer Use, Browser, remote pairing, permission widening) are surfaced via clickable open_settings_link rows. External `tidehand://` deep links also support prefill-only `tidehand://ask?prompt=...&botId=...&projectId=...` (never auto-sends), safe relative-path `tidehand://project/<id>[/file?path=<relPath>]`, and strict Streamable HTTP-only `tidehand://mcp/install?name=<name>&config=<base64>` (prefills Settings -> MCP with an untrusted-link review notice; strictly rejects stdio, credentials/headers/env, SSE, and private/metadata hosts; never saves or connects until Owner explicitly clicks Save).',
  },
  {
    key: 'rich-media-and-previews',
    title: 'Rich Media, SVG & Unified File Previews',
    oneLiner:
      'Inline image & video attachments, pinch-zoom multi-image lightbox, pixel-validated image delivery, local KaTeX typography, full on-demand Mermaid diagrams, static SVG/HTML/Chart previews, pluggable System/Local/Cloud Read Aloud & failed-dictation replay, and unified Office/PDF/code inspection across Desktop and Mobile.',
    detail:
      'Attachments delivered via attach_file render inline for images and video cards across Desktop and Mobile (including group chats) with pixel-decode validation on read_image and attach_file to block corrupt raster outputs. Built-in read-only Office inspection includes docs_inspect_pdf, docs_read_sheet, docs_read_docx (Word headings, paragraphs, tables, comments, footnotes), docs_read_pptx (presentation-ordered slides, tables, speaker notes, embedded image counts), and docs_read_epub (DRM-free EPUB 2/3 metadata, TOC, and chapter-paginated structured Markdown). Over Remote/Relay connections, hosts supporting attachment-preview-v1 and video-preview-v1 serve cached on-demand bounded image previews (<= 450 KiB single-frame inline JPEG/alpha-preserving PNG) and video poster thumbnails for chat tiles, AI-generated images, and Workspace Library cards while preserving byte-exact originals on demand (View original in Mobile Lightbox, Save/Share/Export, and Desktop full preview/annotation), and transcode iOS-incompatible videos (such as .webm/.mkv recordings) or large videos on demand into cached faststart 720p H.264 MP4 streams with immediate Mobile playback modal progress, cancellation, and local disk cache hits. Mobile photo and video uploads support up to 50 MiB over chunked E2EE transfers (matching local Host storage), automatically resizing oversized photos to 2048px (preserving scrolling-screenshot legibility and PNG sharpness) and applying medium-quality iOS video export unless the "Send original photos" toggle is enabled under Mobile Settings -> Device capabilities. Static SVG fences default to direct visual preview while interactive HTML/SVG artifacts and saved `.html`/`.htm` files (up to 4 MiB locally with bounded same-folder relative CSS/JS/image bundling and an ephemeral per-file toggle for HTTPS static CDN assets) run inside zero-egress sandboxes with host theme tokens and dynamic height. Desktop and Mobile share unified in-app previews for cross-platform zero-egress PDF (Android and iOS), HTTP Range-streamed in-app video playback (MP4/MOV/WebM/MKV up to 50 MiB across chat attachments, Flow artifacts, Library, and Desktop workspace files), focal-point pinch-zoom multi-image lightboxes, spreadsheets (XLSX/CSV/TSV), DOCX, PPTX, Markdown, HTML, SVG, code, workspace-relative Markdown images, inline charts, true local KaTeX math typography (Tier 1 zero-WebView React Native MathML + 12 bundled KaTeX fonts for inline and standard display formulas with Tier 2 offline katex.cgz escalation for complex environments), and full offline Mermaid rendering (Tier 1 native SVG fast path plus a single lazily-mounted offscreen mermaid.cgz worker that caches high-DPI PNGs for 60fps list scrolling and pinch-zoom lightbox inspection). On Desktop, the BOT Inspector Files tab provides a full-height lazy-loaded collapsible workspace tree with 12-kind file icons, sorting, live visibility-gated watching, unified multi-format preview and lightweight text editing, `@` composer citation and drag-to-cite, Finder reveal/external open, inline create/rename, and confirmed move-to-Trash safety. Across both Desktop (local & cross-host remote) and Mobile (over `workspace-preview-v1` with graceful legacy-host fallback), clicking inline local file link chips (including bare filenames resolved via session history or bounded unique BFS, `:line-endLine` / `#L` anchors, `file://`, and `sandbox:/`) or sent `@file` / `@dir` mention chips in 1:1 BOT chats, Multi-BOT Group Chats (attributed to each message’s `senderBotId`), Side Questions, and Project-embedded conversations opens an in-app multi-format preview (Markdown, line-numbered code with `:line` highlight jump, images/SVG, PDF, video, audio, zero-egress bundled HTML, XLSX/CSV/TSV, DOCX, PPTX, EPUB, Desktop macOS Quick Look, and Mobile 10–50 MiB confirmed E2EE chunked downloads with host-isolated disk caching and system Share), while Project conversations prioritize opening in-project files directly in the Project stage (including subdirectory bare-filename resolution via `projects.files.resolve` and Mobile offline cache hits) and fall back to an `Outside project` read-only modal without disturbing unsaved edits. Desktop Read Aloud supports zero-setup System speech, on-demand local neural TTS (sherpa-onnx with Kokoro v1.1 / Matcha ZH+EN), and BYOK Cloud TTS (OpenAI-compatible /v1/audio/speech and ElevenLabs) with Web Audio lookahead playback, 0.75x–2.0x speed control, prev/next chunk stepping, and long Project document reading (YAML frontmatter and wiki-link cleaning up to 200k chars); Mobile Read Aloud supports persisted 0.75x–2.0x speed, prev/next stepping, background/screen-off playback, and Project document listening via the global L3 speech bar; failed voice dictation retains a single-source main-process PCM buffer with silence filtering, 10-minute active TTL eviction, local audio replay, and one-click Local/Cloud cross-engine retry. Long desktop transcripts (> 36 messages) automatically virtualize via @tanstack/virtual-core while preserving unread-start anchoring (opening unread conversations at the first unread reply with a quiet L1 unread divider, and already-read conversations at the bottom), linear rendering of consecutive scheduled reports, search jumps, TurnNavRail navigation, and cross-row text selection.',
  },
  {
    key: 'smart-routes-and-resilience',
    title: 'Smart Routing, Quota Reserve Floor, Single-Step Retries & Step-Relay Failover',
    oneLiner:
      'Custom routes and provider pools support optional quota reserve floors (reservePercent), automatic cross-provider switching, transient 5xx retries, and Pi step-relay failover.',
    detail:
      'Smart Routes (modelRoute, providerRoute, and automatic account pools) support an optional Minimum quota reserve (reservePercent, integer 1..99, recommended 10%): once a subscription source’s tightest active quota window drops to or below the reserve floor, routing skips it (returning MODEL_QUOTA_BELOW_RESERVE if all sources hit the floor) and routes to the next eligible subscription or pay-as-you-go API key without silently burning paid overage; nested providerRoute + accountPool routes enforce the stricter Math.max reserve. Enabling "Switch sources automatically" (autoFallback) on a custom Smart Route directly authorizes cross-provider switching and bounded history handoff without a separate global handoff toggle (system automatic pools still confirm cross-provider switches by default). During multi-step Pi runs, TideHand retries transient upstream HTTP 500/502/503/529 and pre-output SSE server errors in place before failing a step, performs a bounded Pi-to-Pi step relay to the next route candidate while preserving confirmed external mutations without re-executing them (staying fail-closed if a mutating tool is still in flight), and automatically aborts degenerate periodic text/reasoning repetition loops (MODEL_REPETITION_LOOP_DETECTED, without false-positiving on long JSON arrays, YAML lists, or Markdown tables) while injecting a one-shot next-turn recovery hint. Slow streaming tool calls (> 1s) across Pi and Claude surface ephemeral live preparing progress on Desktop and Mobile without persisting premature steps; Claude Code repeated compaction thrashing ("Autocompact is thrashing") is classified as context_too_long and automatically resets the native CLI session handle so the next message continues cleanly in a fresh session. Long-context models above 500K tokens default to a 500K auto-compaction soft cap (400K watermark at 0.8) unless Extended context is enabled per BOT in the Runtime inspector or context meter popover. New MiniMax API-Key connections default to OpenAI Chat (/v1), while MiniMax OAuth connections use the Anthropic endpoint (/anthropic). External IM channels (Feishu, Telegram, and WeChat) support bidirectional photo and file attachments.',
  },
  {
    key: 'projects',
    title: 'Folder-Backed Projects (Desktop, Mobile & iPad)',
    oneLiner:
      'Bind any local folder as a Project uniting files, full-featured BOT/Group Chat, Flows, FTS5 search, PDF.js deep reading, fine-grained sharing, and single-writer shared memory.',
    detail:
      'Project chats reuse supplied instructions and memory. Use read_file for PROJECT.md and project_memory_read for the index, a topic or metadata only (listOnly). In private foreground owner project chats with Full access, simple project memory reads may return scoped data with shellExecuted=false without running a terminal command. Exact terminal diagnostics (requireShell=true) and mixed commands retain shell policy. Approval cards distinguish protected project files from credential paths and network permission from intended use. High-risk approval applies once. Cards show a local deadline. Project memory results are not paged or replayed, including after context compaction. Memory file links are refused. Ordinary documents containing protocol examples keep normal paging. A changed project binding invalidates the previous turn. Start a fresh call to refresh them. ' +
      'Projects let users bind any local directory with zero intrusion (storing lightweight JSON manifests and shared memory under .tidehand/ while keeping live SQLite FTS5 indexes, thumbnails, and PDF/CAD/EDA sidecars strictly inside host dataRoot for cloud-sync safety), and support declarative multi-scenario Scenario Packs (`projects.templates.list`, `projects.templates.apply`, `projects.templates.exportPack`, `projects.templates.importPack`, `projects.templates.deletePack`, `projects.readiness.get` — including Blank, Investment Research, Hardware & 3D Printing, Software Engineering, Academic Research (with optional Semester Courses focus mode), Content Studio (with optional Long-Form Fiction focus mode), and Personal Ops (with optional Daily Journal focus mode) — with declarative document templates (`{{date}}`/`{{seq}}`/`open_or_append`), zero-LLM structured capture forms, recommended Lead BOT creation, Studio L1 readiness guidance, non-destructive post-creation apply, sanitized pack export/import, an extensible unified FileFormatRegistry supporting engineering/CAD/EDA/scientific text formats and UTF-8 text-fallback probing, on-demand isolated `tidehand-viewer://` Viewer Plugins such as the offline 3D Mesh Viewer and KiCad/Gerber Viewer, pluggable Sidecar Extractors for STL/G-code/KiCad FTS5 metadata surfaced on Desktop and Mobile, and installable Tool/Device MCP Runtime Packs such as 3D Printer LAN Bridge, Hardware Bench & Serial Bridge, and Academic Citation & Literature Bridge v2 (`arxiv_search`, `arxiv_get_paper`, `doi_resolve`, `parse_and_verify_bib`, `format_bibtex_entry` with strict HTTPS allowlist and receipt-based upgrade detection), plus declarative Scenario Pack `flows[]` / `overlayFlows[]` blueprints materialized idempotently into bound project Flows and Flow-targeted workspace watchers (`targetKind: "flow"`, `targetFlowId`) gated by Owner SHA-256 consent). On Desktop, Projects feature customizable Project Identity (12 icons × 8 semantic tones with lead-BOT cutout), a top-bar Project Switcher, a Project Studio landing canvas, a unified Home | Flows | Schedules header with spring-gliding indicators, a resizable live-watched Files | Conversations | Checklist rail with a file type picker, stable expanded directories during Relay refreshes, tab context menus for opening saved files in a new window or split pane, revealing paths and closing multiple tabs and drag-and-drop import/move/chat-mention, full-project FTS5 + pinyin + YAML frontmatter search (`project_search` / `projects.search` / Cmd+P / Cmd+Shift+F / global Cmd+K), CodeMirror 6 editing with Obsidian-style Live Preview (Read | Live Preview | Split | Source, Cmd+S, host-isolated persistent drafts with opt-in Auto-Save, 3-way conflict Diff modal, project-relative inline & Read-mode image rendering with lightbox, interactive GFM table editing, multi-line KaTeX math, Mermaid preview, `/` slash commands, `[[wiki-link#heading]]` completion & anchor jump, backlinks, Read/Edit outline TOC, multi-image/PDF/HTML paste, inline AI Diff rewrite via `projects.files.aiInlineEdit`, and Rich Text / HTML / PDF export), lossless YAML AST Properties editing and bidirectional smart folder tables, cached image galleries with on-demand Vision OCR (safe-merging `<!-- tidehand:ocr-start -->` blocks without overwriting manual `.notes.md` notes) and multi-select batch OCR (`projects.files.analyzeImagesBatch` under `projects-v7` supporting per-image notes or a single merged study note), dual-track long-audio and video-track transcription into sentence-level timestamped [mm:ss] companion notes (with macOS native /usr/bin/afconvert zero-ffmpeg fallback, local sherpa-onnx token timestamps, Cloud verbose_json with automatic HTTP 400 fallback, .opus alignment, and live transcription progress), zero-CDN PDF.js deep reading with [p.N] bidirectional citation jump, text selection clips, Vision table extraction (`docs_inspect_pdf` with `renderPages`), and scanned PDF detection + chunked page OCR (`projects.files.ocrPdfPages` under `projects-v7` persisting host-only `ocr-pages.json` sidecars into FTS5 without modifying immutable source PDFs), plus direct full-stage HTML file rendering (`Preview | Split | Source` with zero-Base64 per-view `tidehand-artifact://` local asset streaming on Desktop, on-demand E2EE asset loading on Remote Desktop, two-tier `html-preview-v2` host adaptive image optimization + pure-JS progressive E2EE asset hydration on Mobile/iPad, live hot-reload, quiet L1 external-CDN and local-asset notices with ephemeral per-file HTTPS static-asset opt-in, structured L2 error fallback, and full-asset HTML-to-PDF export), streaming video/Office previews, and enhanced CSV editing. Project conversations reuse the full streaming chat engine (step rails, inline L3 approvals, A2UI forms, rich @ mentions, attachments) in split, magnetic floating, or minimized modes with automatic Soft-Handoff session rollover and cross-directory topic-shift nudges; the Desktop Project Left Rail Conversations tab matches BOT SessionPopover parity with title/file/message-body search, 4-way status filter pills (`All | Running | Needs you | Archived`) with counts, multi-member & current-file scoping, Pinned & recency grouping, collapsible `Automation & source records`, 6-state runtime dots, hover `···` & right-click context menus (Stop, Pin, Rename, Read/Unread, Compact, Export Markdown, Save to project note, Save as Flow, Open in BOT/Group, Open referenced file, Archive with Undo toast, Delete with impact preview), empty-conversation creation guards, and redundant empty-chat cleanup. Live filesystem watching hot-refreshes clean files, warns non-destructively on external edit conflicts, and auto-pauses drifted synced automations (which require explicit owner SHA-256 approval). AI Change Timelines support full Diff inspection and per-hunk undo, while host-local File History snapshots (`projects.files.history.list`/`diff`/`restore` under `projects-v4`) preserve manual text edits strictly inside `dataRoot`, and renaming or moving project files/folders automatically rewrites matching `[[wiki-links]]` and relative Markdown links (skipping code blocks, ambiguous bare stems, `immutableDirs`, and `excludedSubdirs`) while keeping `pinnedFiles` in sync; bound BOTs read shared memory with `project_memory_read`, the Lead BOT updates it directly with `project_memory_write`, and specialist BOTs/Group Chats propose updates via `project_memory_propose` into the Unified Inbox without bypassing Single-Writer protection. Owners can share projects with paired principals (`view_only` / `collaborate` over `projects-v1`, `projects-v2`, & `projects-v3`) with per-member `excludedSubdirs` (invisible across files, tools, search, and events) and `isolated` vs `shared` conversation modes, and on Mobile/iPad users get direct top-level access via the Projects bottom tab on Phone and Navigation Rail on iPad (`Cmd+3`), Owner-only remote project creation with host folder browsing (`projects-v3`: `projects.hostDirs.list`/`create` + starter templates) and scoped per-project sharing management (`projects.sharing.list`/`update`), Project Identity badges, spring-gliding tabs, Phone conversation history bottom sheet (with timestamps, Pinned/Today/Last 7 days/Earlier grouping, debounced message-body search, Current file & multi-member filters, Reicon action panel supporting Save to project note, Open in BOT/Group, Open referenced file, Mark read, Archive with 5s Undo toast, and empty-chat cleanup), iPad hardware keyboard shortcuts (`Cmd+S`, `Cmd+E`, `Cmd+W`, `Cmd+[`/`]`, `Cmd+F`, `Cmd+B`/`I`, `Cmd+Shift+E`, `Cmd+J`, `Cmd+Shift+L`, without closing documents on bare `Escape`), full streaming chat with project-scoped `@` file mentions (`composer.mentionCatalog` with `projectId`), all 6 Studio quick-action dispatchers, unified expandable Pinned folders & files across iPad and Phone (with iPad inline expandable file tree where tapping a folder expands/collapses in place and folder views open via `Open folder view`, Phone clickable per-segment path breadcrumbs with persistent pinned strip in subfolders, and 12-kind file icons), iPad multi-document tabs with symmetric `‹ / ›` history navigation, hierarchical single-line `42pt` document breadcrumb header (default full-width stage on iPad across `>= 700pt` with a 4-state `full | minimized | floating | split` reading assistant featuring a corner-snapping dynamic 6-state minimized pill, a `120Hz` draggable/resizable L3 magnetic floating BOT window with keyboard avoidance, an embedded `Member / Active conversation` header bar, UI-thread draggable dividers across the collapsible `Files | Conversations | Checklist` left rail / slide-over `700–899pt` drawer, right Split chat, Dual-Document comparison, and PDF companion-notes split, top-bar `Home | Flows | Schedules` navigation with full-stage 4-view folder boards, collapsible right Document Context Rail, Daily Journal prev/next & task-carryover bar, persisted multi-document tabs, centered Quick Open modal, automatic last-active project resume, and distraction-free Zen Mode; immersive full-viewport document stage on Phone), default 1.5s auto-save for Markdown and HTML with in-place manual save, compact `[Live Preview | Read | Split | Source]` mode selector (defaulting editable Markdown to Live Preview on iPad with remembered preference, frameless block-level Live Preview, two-column Split view on iPad, and keyboard-docked Reicon formatting rail with `+ Insert` blocks/snippets and out-of-flow `[[wiki-link]]` completion), zero-placeholder / single-line collapsed Frontmatter properties, Cross-device reading sync inside `···`, zero-shift unified selection actions across Read and Edit modes (Quote in chat, Fact-check, AI inline edit, Extract to new note with optional `[[wiki-link]]` replacement, Append to today’s journal, and Copy Markdown), full-project file & conversation search with global search project/file routing, Gallery thumbnail grid, Image lightbox + Vision OCR, `expo-video` audio playback (`≤30 MiB`), in-app AAC-LC `.m4a` voice/lecture recording (with crash-safe drafts, online chunked upload + optional auto-transcribe, and encrypted offline queueing via `projectOfflineQueue`), & host audio transcription with live progress and clickable per-line `[mm:ss]` transcript playback highlighting, Project document Read Aloud (persisted 0.75x–2.0x speed + background/screen-off playback), video/Office (XLSX/DOCX/PPTX)/direct interactive HTML (`MobileProjectHtmlView` with relative-asset bundling, `Preview | Source | Edit` & ephemeral HTTPS static-asset opt-in)/highlighted code/sortable CSV previews, PDF outline/fullscreen/AI table extraction, AI inline edit with LCS diff review, Markdown outline TOC/find/`[[wiki-link]]` completion & clickable navigation/Markdown & HTML export, per-hunk AI diff revert, full Owner Project Settings (identity, lead BOT, directory picker for `inboxDir`/`immutableDirs`/Move, entity link/unlink, multi-file shared memory & in-project proposal approval, config export/import, archive/delete, FTS5 reindex), Flow input runs & Schedule cards with human-readable cadence, `>` detail affordance, Owner-gated `/schedules/:id` routing, and Schedule editor/filters, direct OS share-sheet drops into the project root (or configurable `inboxDir`), persistent AES-encrypted offline capture queueing (supporting offline shares, daily note append via idempotent `projects.files.append` under `projects-v5`, and reconnect FIFO flushing), and ACL-version-fenced offline reading for cached text notes and downloaded PDFs. Under `projects-v6`, Projects add zero-extra-I/O cross-file word counts (`projects.files.wordCountSummary` with `word_target` progress bars and O(1) `listDir` counts), multi-chapter Compile Export to `.md`/`.html`/`.pdf`/`.docx`/`.epub` (valid EPUB 3 with byte-0 STORE `mimetype`, strict XHTML5, local image packaging, and `nav.xhtml` + `toc.ncx` via `projects.files.compileExport` & Desktop `compileExportSave` with per-chapter relative image rebasing, code-fence-safe `[[wiki-links]]`, TOC, and page breaks), distraction-free Desktop Zen Mode (`Cmd+Alt+F` / `Ctrl+Alt+F` with lossless panel restoration and safe Escape gating), and generic index-backed Calendar & Narrative Timeline folder views (`projects.files.listTimeline` with `defaultView` / `dateField` manifest defaults for `01-Daily`, `02-Assignments`, and `04-Chapters`, Month Grid vs Chronological Timeline toggles across Desktop and Mobile, and client-local per-folder view-mode/sub-mode/date-field memory scoped by host, project, and folder without mutating project files). Projects also include zero-dep EPUB 2/3 chapter-paginated reading (`projects.files.preview` with `chapter?: number`) and full-book FTS5 indexing via host-local sidecars, host-local PDF sidecar normalized `[0..1]` coordinate highlights & notes (`projects-v8`: `projects.files.pdfAnnotations.list` / `upsert` / `delete` with 5 Editorial colors, zero mutation of `immutableDirs` source PDFs, SHA-256 rename persistence, and optional idempotent `<!-- tidehand:hl:<id> -->` sync to `<pdf>.notes.md`) across Desktop and Mobile, dynamic `documentTemplates` New-File menus on Desktop and Mobile (including 1-tap empty-filename daily journal creation), localized built-in Scenario Pack Flow blueprints, in-place `.xlsx` cell & formula editing (`projects-v9`: `projects.spreadsheet.readSheet` / `readCell` / `editCell` powered by an isolated 192 MiB heap-capped `@betteroffice/xlsx` WASM worker process with 60s idle auto-reclaim preserving styles/sheets/column widths, recalculating intra-sheet & cross-sheet dependent formulas, recording reversible host-local binary File History snapshots, and enforcing `immutableDirs`/`excludedSubdirs`/collaborate ACL across Desktop formula-bar and Mobile bottom-sheet editors with graceful read-only fallback for `.xls`/oversized/encrypted files), and an optional Owner-only client-local per-project `secondaryLock` gate (Desktop Touch ID / `LAContext` / local passcode via `appLock.verifyLocalAuth`, Mobile `LocalAuthentication`). Under `projects-v10`, Projects add an opt-in per-project Enable daily journal toggle (`manifest.dailyNote.enabled`, default off on ordinary/blank projects) with one-click Today’s Journal (`Cmd+Shift+D` on Desktop, header action on Mobile), template-backed calendar creation, prev/next daily navigation and optional 1-click unfinished task carryover (`projects.journal.openOrCreate`/`neighbors`/`rolloverTasks`), read-only `.obsidian/` config interop (`daily-notes.json`, `templates.json`, `app.json`), inline nested `#tags` + frontmatter `aliases` + cross-file Markdown Tasks (`projects.tasks.list`/`toggle`), default Live Preview editing for `.md` files (with remembered preference), create-on-click unresolved `[[links]]`, hover previews, foldable Callouts and `![[embeds]]`, `/template`/`/time`/`/link`/empty-line `/ai` slash commands, `#tag` autocomplete, Desktop multi-tabs + `Cmd+[/]` history + dual-document split + unified right Context Rail (`projects.files.context`/`linkMention`: Outline, Backlinks, Outgoing Links, Unlinked Mentions, Related Notes) + left-rail Checklist with Tasks and Tags + `Cmd+P` explicit create selection + `Cmd+K` project commands, and full Mobile parity (`focusModes` in project creation, template-aware Quick Actions, and custom `dailyNote.pathTemplate` in Quick Capture and Incoming Share).',
  },
  {
    key: 'project-offline-handoff',
    title: 'Offline project drafts and reading handoff',
    oneLiner: 'Save Markdown on mobile, check pending writes and resume reading on another device.',
    detail:
      'In Mobile Projects, use Files → + in a known writable directory and save on device. Open Manage sync in Projects tools, Files or Quick Capture to continue a draft, pause it, compare a collision with the host or save under a new name. Template requests need online confirmation. Check uncertain writes before removal, especially on older hosts. A host with project-write-receipts-v1 can confirm completed operations. Reading handoff is disabled by default. On supported hosts enable it per project under Cross-device reading sync from Manage sync or the document `···` menu on Desktop, Mobile, and iPad. Explicitly share a saved reading position and select Continue reading on the other device. Up to 20 positions are kept for seven days per identity and project. Disabling clears positions. Locked and privacy-isolated projects are excluded.',
  },
  {
    key: 'desktop-app-lock-and-privacy-isolation',
    title: 'Desktop Whole-App Lock & Project Privacy Isolation',
    oneLiner:
      'Main-process authoritative Desktop App Lock (macOS Touch ID / Apple Watch / login password + cross-platform scrypt passcode) with uninterrupted background host, plus Owner-only Project privacyIsolated 8-point isolation fence.',
    detail:
      'Desktop App Lock (Settings -> General -> App Lock, CmdOrCtrl+Alt+L to lock immediately) locks all primary desktop windows, enables window content protection, hides Top Status Island / Quick Mini Dock / Browser Dock, defers deep links, blocks DevTools and non-allowlisted IPC with APP_LOCKED, and redacts OS desktop notification previews while keeping the background host, schedules, Relay, paired mobile clients, and IM channels running uninterrupted. Unlock supports macOS native LAContext (Touch ID, Apple Watch, and macOS login password), Touch ID fallback, and a cross-platform salted scrypt local passcode with exponential backoff after 5 failed attempts (zero safeStorage/Keychain access on cold start). Projects also support an Owner-only privacyIsolated flag (enabled by default for Personal Ops -> Daily Journal mode) enforced by an 8-point fail-closed fence: excluded from BOT global memory reviews and idle extraction, blocks propose_memory/forget_memory and global user_profile mutations (while keeping project-local .tidehand/memory/ tools working), restricts cross-session history lookups to the same project, hides isolated projects from unscoped 1:1 BOT secondary mounts/manifests/search/memory, excludes isolated project files/sessions/messages from global Cmd+K search by default, blocks remote family sharing on both projects.sharing.update and remote.savePrincipal unless explicitly confirmed by the host Owner, and blocks outbound cloud embedding requests unless using a local loopback embedding server or explicitly overridden.',
  },
  {
    key: 'local-hybrid-semantic-search',
    title: 'Local Hybrid Semantic Search (FTS5 + Local Int8 Vectors)',
    oneLiner:
      'Optional host-local SQLite Int8 vector index layered onto FTS5 with Reciprocal Rank Fusion (RRF) across Project files, BOT memories, and cross-session history.',
    detail:
      'Configure Semantic Search locally under Settings -> Models -> Semantic search (open_settings_link({ scope: "settings", page: "models", target: "models.semanticSearch" })) by reusing an existing OpenAI-compatible or Google Gemini connection, connecting a local loopback embedding server (Ollama, LM Studio, Magpie, llama.cpp, vLLM), or providing a custom endpoint with a keychain-stored API key. Embeddings are stored exclusively inside host workspace.sqlite as Int8-quantized vectors (never inside user project folders), indexed asynchronously after commit with secret scrubbing and sensitive-path skipping, and combined with FTS5 lexical rankings via RRF across project_search, memory_search, and session_history_search with a 1500ms query timeout and silent FTS5 fallback. Privacy-isolated projects never send chunks or queries to non-loopback cloud embedding endpoints by default (Fence 8).',
  },
  {
    key: 'shared-approval-readonly-waiting',
    title: 'Shared Approval Read-Only Waiting & Server-Side Redaction',
    oneLiner:
      'Non-approving shared members see a calm L1 read-only waiting bar with category-level server-side redaction, zero approval Push/Live Activity/Inbox badge noise, and requester-only stop-loss cancellation.',
    detail:
      'Under Host ACL family and collaborator sharing, a single main-process authority evaluator (`evaluateAttentionAccess`) governs approval visibility, response rights, Inbox inclusion, push delivery, and session badges. Whenever a viewing principal lacks authority to approve a paused tool call (including `delegate_to_owner`, `none`, read-only grants, or another principal’s run under self-scoped approval policies), the host rebuilds the attention payload from a strict allowlist containing only a coarse action category (stripping commands, paths, diffs, URLs, destinations, and raw arguments), blocks `attention.getFullPayload` with `ACL_FORBIDDEN`, redacts waiting tool-step inputs, excludes the item from Unified Inbox, badge counts, Push notifications, and Mobile Live Activity `attention` alerts (keeping the requester’s own active run in a calm `running` state), and renders a frameless L1 waiting bar on Desktop and Mobile with live settled transitions (`approved`, `denied`, `cancelled`, `expired`). If the waiting request was initiated by that writable member, the bar offers a requester-only `Cancel request` stop-loss action (`attention.cancelRequest`) that aborts the pending run (or root run for bubbled child runs), retracts the admin approval card, and unblocks queued turns without exposing any approval semantics.',
  },
  {
    key: 'core-chat-power-pack',
    title:
      'Core Chat Power-User Pack (Pre-Compaction, Auto-Archive, Queue Controls, Cross-Engine Rewind & Unsent Drafts)',
    oneLiner:
      'Opt-in background silent pre-compaction, 14-day / 50-chat soft-cap auto-archive, queued message pause/resume & merge, cross-engine rewind handoff, and unsent non-secret form draft preservation.',
    detail:
      'Background silent pre-compaction (behavior.backgroundPreCompaction, default OFF, opt-in via Settings -> General or the Desktop ContextGauge popover) silently prepares a compaction summary via configured auxiliary models (falling back to the session model) after 20s idle at >= 65% context usage using a bounded 256-record streaming history reader so real compaction completes instantaneously. Idle session soft-cap auto-archive (behavior.idleSessionAutoArchive, default ON) archives unprotected settled conversations idle > 14 days or oldest settled chats beyond 50 active per BOT/Project without blocking new chats, strictly protecting pinned, focused, running, queued, pending-attention, active-followup, active-fork-source, and active-schedule sessions while keeping all archived chats restorable. Queued follow-up messages default to queueing on both Desktop and Mobile during active 1:1 BOT replies (primary `clock` Queue button -> `conversations.send`, paired with an explicit adjacent Steer button -> `runs.steerActive`, supporting Antigravity 1.5.0+ ACP concurrent `session/prompt` mid-turn steering with sequential prompt settlement and a frameless L1 live-steer indicator at the bottom of long streaming replies while keeping plain-text direct `ask_user` replies immediate) and support per-item Pause/Resume (runs.queue.pause / runs.queue.resume, cleanly skipping paused items during dispatch), Promote-to-Steer with fallback queue retention (runs.promoteQueuedToSteer), and Multi-Item Merge (runs.queue.merge, combining texts, attachments, and @ mentions) across Host, Desktop, and Mobile. Rewinding or editing-and-resending earlier than a model/engine switch boundary drops incompatible native CLI session handles, synthesizes a bounded secret-redacted <rewind_handoff> of surviving prior turns, and dispatches cleanly on the active engine. On Desktop, non-secret text answers typed into A2UI forms or ask_user cards are retained in a bounded 50-card in-memory LRU store when a card closes unsent (Stop, new message, newer card, or disconnect — cleared on explicit Dismiss/X or submit) and displayed read-only with a Copy button while strictly excluding password, secret, and Vault fields.',
  },
  {
    key: 'desktop-in-app-updates',
    title: 'Desktop & Android In-App Resumable Auto-Updates & Mirror Failover',
    oneLiner:
      'Signed resumable in-app updates via ota.tidehand.app (with same-hash GitHub Releases breakpoint failover), pause/resume controls, differential baseline pre-warming, sidebar badge & L3 update modal, local when-idle draining, and silent install on quit.',
    detail:
      'Packaged Desktop builds check for updates 15s after launch, every 1 hour, and 30 minutes after wake from sleep, defaulting to the unified read-only Cloudflare R2 static mirror (`https://ota.tidehand.app/desktop`, sharing the private `tidehand-mobile-updates` bucket and supporting RFC 9110 HTTP Range 206 + strong-ETag `If-Range`) with automatic GitHub Releases failover. Downloads repair Electron `net.ClientRequest` idle timeouts (60s watchdog), prioritize `.blockmap` incremental deltas when a verified baseline exists, and automatically persist full transfers in `<updaterCacheDir>/resume-staging/` (`.part` + `.meta.json`) across pauses, network drops, system sleep, mirror-to-GitHub failover (preserving partial bytes via shared SHA-512), and app restarts before SHA-512 verification and zero-network handoff into `pending/update-info.json`. Ready, downloading, or paused updates surface via a calm bare-at-rest sidebar footer badge (respecting `Skip this version`), system tray shortcut, L3 Software Update modal and Settings -> Updates & About with bytes/speed/ETA, `Incremental`/`Resumed` indicators, Pause/Resume controls, local `Update when idle` drain controls, remote Owner pause/resume over `host-update-v1`, and macOS `Move to Applications`. `Install updates automatically on quit` (`installOnQuit`, default ON) silently completes staged updates on normal exit when idle. On direct-install Android APK builds (excluding Google Play AABs), native Kotlin `ResumableApkDownloader` + `TideHandUpdateDownloadService` (`dataSync`) deliver strict `206 Content-Range` breakpoint resume across backgrounding, restarts, and R2-to-GitHub failover with cached verified APK reuse, cellular >50 MiB confirmation, and notification Pause/Resume controls.',
  },
  {
    key: 'data-backup-storage-and-migration',
    title: 'Custom Snapshot Location, Full Local Backups, Storage Overview & Cross-Machine Migration',
    oneLiner:
      'Configurable snapshot folder persisted outside SQLite, v2 verified backups with deduplicated attachments and managed skills, storage overview with one-click VACUUM space reclaim, and streaming encrypted `.thbackup` cross-machine migration archives.',
    detail:
      'Under Settings -> Data & Backup (open_settings_link({ scope: "settings", page: "data", target: "data.workspaceBackups" })), Desktop users can inspect live storage breakdown across Database, Attachments, Backups, Runtimes & Cache, and BOT Workspaces, reclaim SQLite freelist/WAL space via one-click VACUUM, and configure a custom snapshot storage folder persisted in `<userDataDir>/backup-location.json` (discoverable by the Startup Recovery Window even when workspace.sqlite is damaged). Custom directory validation blocks `<dataRoot>`, `<userAssetsRoot>`, and OS system directories, isolates non-empty folders inside a `TideHand Backups/` subfolder, prompts whether to move existing snapshots or save only new ones, falls back to `<dataRoot>/backups` on automatic pre-migration snapshots if an external drive is unplugged, and keeps `pre-restore-*` archives on `<dataRoot>` to prevent cross-volume `EXDEV` failures. Snapshot v2 backs up `workspace.sqlite` (`VACUUM INTO` + `PRAGMA quick_check`), indexed artifacts, SHA256-deduplicated chat attachments (`_blobs/` with mark-and-sweep GC), managed skills, turn-changes, browser screenshots, plugins, custom themes, local preferences, and opt-in default BOT workspaces on manual backups, verified with `SHA256SUMS` before restore and pruned by dual count (10) + byte budget (`max(1.5x DB, 3 GiB)`). Cross-machine migration (`.thbackup`) streams full workspaces to disk with optional passphrase-encrypted `AES-256-GCM` + `scrypt` secret portability (re-encrypting into the destination OS Keychain on import), rewrites `userAssetsRoot` path prefixes, and strips machine-bound remote pairings and App Lock.',
  },
];

/**
 * Concise UI navigation guides for `app_capabilities({ scope: "help" })`.
 */
export const PRODUCT_HELP_DOCS: readonly ProductHelpEntry[] = [
  {
    key: 'entity-avatars',
    title: 'BOT and Flow avatars',
    summary: 'Choose a companion or Flow badge on Desktop and Mobile.',
    aliases: ['avatar', 'avatars', 'profile photo', 'emoji', '头像', '助手头像', '流程图标', 'people', '人物', '职业'],
    content: [
      'Open the BOT or Flow editor and select its avatar. Browse 216 BOT companions and 120 Flow badges across five style packs (Default, Editorial Ink, Origami, Bauhaus, and Signal). Default includes 152 companions in 13 groups and 88 badges in seven groups. Open People in Default to choose from 24 professions such as engineer, teacher, nurse, pilot and violinist. BOTs use transparent portraits and Flows show the same people inside rounded badges. You can also shuffle within the active style pack, use an emoji or initial, or choose a photo.',
      'Reset restores the same default used for older profiles. New BOTs and Flows get an unused preset when available. Changing a Flow avatar keeps the current Flow version.',
      'Automatic assignment includes archived BOTs. On a shared host, members can edit their own dedicated BOT avatar when authorized. Use an updated client to choose a new avatar.',
      'Preview Editorial Ink, Origami, Bauhaus, and Signal by hovering or focusing a tile with the keyboard on Desktop, or selecting it on Mobile. Look for nods, moving folds, shifting geometric shapes, and sweeping gauges. Flow symbols move inside a stationary frame.',
      'Focused BOT and Flow avatars gently breathe while idle (BOTs also blink and glance softly), pinned tiles breathe softly in the dock, and hovering or poking an idle avatar gives a brief response. Expressions and symbols show live activity, small marks call out waiting, completion, and errors, and Reduce Motion in Appearance switches all avatars to static poses.',
      'BOT preset IDs for create_bot and update_bot',
      ...avatarStylePacks('bot').map(
        ({ id }) =>
          `${id}: ${avatarPresets('bot', id)
            .map((preset) => preset.id)
            .join(', ')}`,
      ),
    ].join('\n'),
  },
  {
    key: 'permissions-switch',
    title: 'Switching BOT / Flow Permission Policy (Ask / Workspace Auto / Full Access)',
    summary:
      'Where to switch a BOT or Flow between Ask, Workspace Auto (workspace_auto), and Full Access (trusted), and where to opt out of Controlled Shell.',
    aliases: ['permission', 'trusted', 'full access', 'ask', 'shell', '权限', '完全访问', '高信任', '命令行'],
    content: [
      '1. Click the permission pill in the bottom toolbar of the BOT chat composer (applies to all chats and schedules of that BOT), or open the right-hand BOT/Flow Inspector (Cmd+I / Ctrl+I) -> Runtime -> Permission Policy.',
      '2. Selecting Full Access (`trusted`) opens an explicit confirmation dialog (including active schedule impact) because it auto-allows enabled tools—including non-Keychain host file reads/writes, managed Skills and BOT workspaces (physically separated under `~/.local/share/tidehand/{skills,bots}` on macOS/Linux Desktop or `<dataDir>/assets/{skills,bots}` on Server/Windows), unsandboxed shell and background terminals, MCP apps, browser, desktop control, and screen capture—for owner runs (keeping macOS Keychains, TideHand internal host state (`workspace.sqlite*`, `master.key`, backups, runtimes), runtime OAuth/ACP tokens, privilege-escalation, OS permission prompts, pinned Flow child drift guards, and group/non-owner/unattended isolation strictly protected).',
      '3. Controlled Shell is enabled by default (opt-out) for both BOTs and Flows. To disable or re-enable it for a specific BOT or Flow, open Inspector -> Apps & Skills -> Controlled Shell.',
      '4. Optional AI Auto-Review under Workspace Auto (`Settings -> Permissions -> AI grants & rules -> AI Auto-Review`, default OFF, owner-UI only) uses configured `role-defaults.auxiliary` lightweight models to evaluate eligible routine approvals for interactive owner turns while strictly preserving all zero-floor hard-denies, safety floors, high-risk/credential prompt-each-time confirmations, privacy-isolated loopback restrictions, post-review TOCTOU guards, and fail-closed fallback to human approval cards when no auxiliary model is available or quota is exhausted.',
      'Note: Switching to Full Access requires owner access on the local desktop host (or an owner remote session when remote privilege elevation is enabled by the host).',
    ].join('\n'),
  },
  {
    key: 'computer-use-setup',
    title: 'Enabling Computer Use & macOS Permissions',
    summary:
      'How to enable Computer Use, install cua-driver, and grant macOS Accessibility and Screen Recording permissions.',
    aliases: ['computer', 'cua', 'accessibility', 'screen recording', '电脑控制', '录屏', '辅助功能'],
    content: [
      '1. Open Settings -> Apps -> Local Capabilities -> Computer Use (or click the open_settings_link row pointing to local.computerUse).',
      '2. Install the verified cua-driver runtime if prompted, then toggle Computer Use on.',
      '3. On macOS, open Settings -> Permissions -> System permissions (or follow the on-page checklist) to grant Accessibility, Screen Recording, Automation, and any other required macOS TCC permissions.',
      '4. Once ready, Computer Use tools (cua_*) are automatically available to BOTs on the next turn unless opted out in the BOT Inspector. For one-off read-only screenshots without enabling full Computer Use, owner 1:1 BOT turns can use capture_screen with Screen Recording permission and one-time confirmation.',
    ].join('\n'),
  },
  {
    key: 'browser-setup',
    title: 'Built-in Browser Split Dock & Persistent Profiles',
    summary:
      'How to enable Built-in Browser, use the main-window split dock, detach windows, manage persistent profiles, and handle logins.',
    aliases: ['browser', 'dock', 'split', 'profile', 'login', '浏览器', '分屏', '登录'],
    content: [
      '1. Open Settings -> Apps -> Local Capabilities -> Built-in Browser to enable the browser or create named persistent profiles for separate accounts.',
      '2. Inside a BOT workspace on Desktop, click the globe icon in the top-right header (or any "Open in Embedded Browser" chip) to open the resizable right-side split dock without leaving the conversation; toggle Take over to sign in manually or click Detach to pop out the same live tabs into a standalone window without losing cookies or CDP state.',
      '3. Bind a specific profile or disable Browser per BOT/Flow inside its right-hand Inspector -> Capabilities.',
    ].join('\n'),
  },
  {
    key: 'skills-management',
    title: 'Installing and Managing Skills',
    summary: 'How to install Skills from local folders, ZIP archives, GitHub, or registries, and opt-out per BOT.',
    aliases: ['skill', 'install', 'zip', 'github', '技能', '安装'],
    content: [
      '1. Open Settings -> Skills to browse curated/registry Skills, install from GitHub or a local .zip archive, or enable ~/.agents/skills sync.',
      '2. Enabled Skills are active across all BOTs by default (opt-out model). To disable a specific Skill for one BOT, open BOT Inspector -> Apps & Skills.',
      '3. Inside a 1:1 owner BOT chat, the assistant can also author or update managed Skills directly using create_skill and update_skill with owner confirmation, and background auto-learning can draft optional Skill suggestions into Inbox after corrections, tool recoveries, or smooth multi-step workflows (following a 15-minute idle flush).',
      '4. Settled owner 1:1 BOT replies also display a collapsed "Referenced N memories" inline receipt rail on Desktop and Mobile so owners can inspect, edit, pause, or delete referenced memories in place via memory.get (strictly stripped for guests and shared sessions without memory access).',
      '5. Background memory extraction defaults to auto-saving high-confidence memories into the on-demand searchable tier with one-click batch undo while keeping user-edited/pinned updates, ask-mode BOTs, and opt-in suggest-only BOTs in Inbox (collapsed per BOT with edit-before-apply on Desktop and Mobile). Switch between Auto-save, Ask first, or Off per BOT in Desktop Memory -> Review settings or Mobile BOT Inspector -> Memory.',
    ].join('\n'),
  },
  {
    key: 'mac-first-task',
    title: 'Getting started on a new Mac workspace',
    summary: 'Write your first request, try a local sample, or connect your own model.',
    aliases: [
      'Mac onboarding',
      'first task',
      'connect a model',
      'first launch',
      '首次使用',
      '连接模型',
      '周报示例',
      '新手引导',
    ],
    content: [
      'In the main Mac window, start with a request or preview the built-in weekly update. The sample works offline. Use the top right controls to change language or connect an existing host. Use + for templates or manual creation.',
      'Continue to choose a detected service, a subscription, an API key, or OpenCode Zen. Check the provider and data notice before agreeing to send. A local sign-in can use cloud quota. Returning from sign-in leaves the request ready for review. Enter credentials only in the connection form.',
      'Save a draft on this Mac to resume later. Sending a one-time request creates a regular BOT with a private conversation. Its first answer uses only the submitted text, with tools disabled. After a successful weekly update, review and save a weekly schedule if desired.',
      'Creating a BOT or a Flow opens an editable plan. Without a model you can prepare it locally and save without running or scheduling it. When connected, first execution and schedules require an explicit choice.',
      'A locally saved first request can be restored for review or cleared from the workspace. Restoring a draft does not send it. If a project already owns the folder, open that project instead of creating another assistant.',
    ].join('\n'),
  },
  {
    key: 'mobile-pairing',
    title: 'Pairing Mobile App (QR Code, Short Pairing Code & Demo Mode)',
    summary:
      'How to connect the TideHand mobile app to your Mac via QR code or 8-character short pairing code, or explore offline Demo Mode.',
    aliases: [
      'mobile',
      'pair',
      'qr',
      'short code',
      'demo',
      'onboarding',
      'ipad',
      '手机',
      '配对',
      '配对码',
      '演示模式',
      '新手引导',
    ],
    content: [
      'On first launch, swipe through a five-page introduction or tap Skip to open Connect your Mac. The weekly report illustrates group chat, scheduled Flows and approvals. Neither practice choice sends a message, saves a real draft or schedules work. Tap the globe to switch between English and Simplified Chinese, or choose Explore Demo Mode on the first or last page. Returning unpaired users can replay the introduction using the page indicators. Adding a Mac and opening pairing links go directly to pairing.',
      'On your phone or tablet, tap Pairing help for the Mac setup steps. Only Scan QR code requests camera access. If unavailable, use Enter pairing code.',
      '1. On the target computer, open Settings -> Remote Access (or call open_settings_link({ scope: "settings", page: "remote" })), enable remote access, and click Pair new device.',
      '2. The pairing dialog shows a QR code, an 8-character short pairing code (XXXX-XXXX), and a Copy link button for pairing another computer. Scan the QR code or tap Enter pairing code on mobile (the input sheet auto-detects both 8-character short codes and full tidehand://pair links, with an optional custom relay or LAN address override) or paste the pairing link on another desktop client. Once paired on Desktop, switch between This Mac and paired remote computers from the top-left sidebar host switcher (Cmd+Shift+H / Ctrl+Shift+H) or the compact remote-host chip beside the expand button when the sidebar is collapsed.',
      '3. Verify the 6-digit confirmation code matches on both devices, then click Allow on the target computer to issue an end-to-end encrypted Ed25519 device certificate.',
      '4. For faster off-network owner access, TideHand hosts listen dual-stack (IPv4/IPv6), auto-discover Tailscale and EasyTier virtual LANs, support opt-in public IPv6 direct access (Android/Desktop direct, iOS via custom wss:// domain), and support custom self-hosted relays (both domain HTTPS and domainless bare IP:port via --auto-tls SPKI pinning with optional --register-secret admission control) or wss:// tunnel endpoints. Switching relays migrates already-paired devices automatically without re-pairing (make-before-break E2EE cutover, direct-handshake convergence, and an auto-closing 15-minute migration bridge for offline devices, disabled in LAN-only mode). On the same Wi-Fi, mobile automatically discovers paired hosts via native mDNS (_tidehand._tcp, strictly allowlisted to paired fingerprints and RFC1918/link-local IPv4s, active only in foreground Wi-Fi) and seamlessly upgrades Relay connections back to direct LAN.',
      '5. If mobile struggles to reconnect on weak networks or behind a proxy, open Mobile Settings -> Diagnostics and tap Check network connectivity to run a read-only HTTPS/WSS/direct/DoH self-check with actionable guidance.',
      '6. Without a Mac nearby, mobile users can tap Explore Demo Mode on the unpaired screen to preview sample BOTs, Flows, approvals, and read-only settings offline without affecting paired host credentials.',
      '7. Mobile also supports Live Activities on iOS 16.2+ (Dynamic Island & Lock Screen) and Android Live Updates (API 36 promoted progress bar with silent status fallback on Android 8-15, zero GMS dependency) displaying each BOT/Flow’s real avatar (all 336 preset vector artworks, custom uploaded photos, and emojis, while preserving lock-screen privacy redaction). Tap a running Flow’s activity to return to that run. Configure Live Activities under Mobile Settings -> Notifications. Mobile also supports per-device localized E2EE push banners (minimalist entity Title, task/context Subtitle showing host name only when paired with multiple Macs, Markdown-stripped and prefix-deduped Body, plus BOT/Flow avatar display via iOS Communication Notifications and Android large icons), direct image/file paste inside the BOT chat input, photo/video/file uploads up to 50 MiB over E2EE chunks, fast progressive remote image previews & video poster thumbnails with on-demand H.264 MP4 video transcoding (including .webm recordings) and live download progress/cancellation, and a Send original photos toggle under Mobile Settings -> Device capabilities.',
      '8. Paired Owners (and scoped members explicitly granted Remote Host Updates under Advanced & High-Risk Permissions) can check, download, and trigger graceful desktop host app updates directly from Mobile Settings -> Host (or tap the host version row under Mobile Settings -> Updates & About) over LAN, Overlay, or Relay (`host-update-v1`). Updates pause new scheduled runs while draining active workloads before restarting (with a two-step force-restart confirmation fallback), keep a calm restarting transition state while the host reboots, and automatically verify the new host version upon reconnect.',
      '9. Mobile supports native partial text selection and extended selection actions across iOS and Android: long-press directly on settled chat prose or code blocks to drag selection handles and invoke Copy, Quote excerpt, Ask side question (with Explain / Summarize / Translate quick actions), or Share from the native menu, or open Select text (first item in 1:1 More ⋯, Group Chat action bar, and Project/Artifact/Diff preview headers) for seamless cross-paragraph, cross-list, and cross-code-block selection with a bottom action dock.',
      '10. Mobile incoming OS sharing (iOS Share Sheet / Android Share Intent) opens a single deduplicated Send-to picker with image thumbnails, removable file attachments, expandable text previews, multi-host switching when multiple Macs are paired, and per-host customizable Pinned destinations (pin, unpin, and reorder writable Projects and BOTs inline or from the Pinned destinations sheet).',
      '11. For household and close-collaborator sharing, open Settings -> Remote Access -> Paired devices -> Permissions on the host desktop to assign presets (Family, Collaborator, Read-Only, or Custom), copy base permissions from an existing member (automatically stripping high-risk flags), configure personal dedicated BOT creation slots, 3-state workspace access (Off / Browse & Diff / Browse & Undo own changes), member-isolated personal + Owner-shared memories, safe bound Skills, personal scoped schedules, and automatic 80% monthly soft quota warnings. High-risk opt-ins (Sandboxed Shell via macOS Seatbelt, Own high-risk L1 approvals, Virtual LAN / Tailscale direct endpoints, Delegated Flow/Schedule/Project/Group management, Remote host updates, and Tier 2 isolation-breaking Unsandboxed Shell or Trusted auto-approval) are default-off, require explicit Tier 1 / Tier 2 confirmation dialogs, and are recorded in the remote audit log while keeping Tier D host-local settings, API keys, Secrets Vault, and Owner personal profile permanently locked to the host Owner.',
      'On phone or tablet, a new blank Markdown note opens ready to edit. Use Sync beside file search for recent work, handoff and offline conflicts. Compare both versions and choose a new name to keep both. When offline storage fills, earlier unsent work is retained. Keep the new input and retry after syncing. In Quick Capture, open the affected project to inspect unsynced items, retry, share a copy, or confirm removal. On desktop, if a project file changes externally, recover the local edits from the recovery copy after reloading. Resolve the comparison before saving or leaving. Unlock protected projects before opening queued records. File approval identifies both the file and recipient, even without a message. Select an existing BOT on hosts without dedicated creation support.',
    ].join('\n'),
  },
  {
    key: 'unified-inbox',
    title: 'Unified Inbox (Pending, Unread Replies & Handled)',
    summary:
      'Review approvals, failures, suggestions, and unread BOT/group replies together inside one prioritized Pending list across Desktop and Mobile.',
    aliases: [
      'inbox',
      'pending',
      'unread',
      'attention',
      'mark read',
      'reply failed',
      'retry',
      '待处理',
      '收件箱',
      '未读',
      '全部已读',
      '回复失败',
      '没有回复',
      '重试',
    ],
    content: [
      '1. Open Inbox from the top-left sidebar icon (Cmd+Shift+I / Ctrl+Shift+I on Desktop), the top-bar Inbox icon on Phone (BOTs, Flows, and Projects tabs), or the Inbox destination in the iPad Navigation Rail (Cmd+Shift+I).',
      '2. Inbox uses two tabs: Pending (showing all waiting items and unread replies together) and Handled (recent audit trail with Restore/Rollback).',
      '3. Pending is ordered strictly by urgency: Your call (approvals, inputs, handoffs, pairing) -> Needs a fix (failures, auth/channel issues) -> Suggestions & follow-ups -> Unread replies.',
      '4. Clear unread replies by opening the conversation (auto-marks read while the window/app is active in the foreground), tapping Mark read, swiping left on Mobile, clicking Mark all read on the Unread replies section header, or multi-selecting non-high-risk and unread items together (with 5-second Undo).',
      '5. Outer navigation badges show a numeric count when urgent items (Your call / Needs a fix) need attention, and a quiet indicator dot when only unread replies are waiting.',
      '6. Interactive ask_user prompts support per-question isSecret masking (zero plaintext storage, excluded from chat-box direct reply) and optional nonBlocking mode paired with withdraw_ask_user to cancel obsolete pending questions.',
      '7. In a one-to-one BOT chat, closing a failure card or dismissing it in Inbox clears the alert. If the last prompt is unanswered, Desktop and Mobile keep a short Reply failed or Reply interrupted line. Choose Retry there to try the original prompt and attachments again when permitted. To reopen the full card, select Restore under Handled.',
      '8. Missing approval details disable approval and saved rules on desktop and mobile, consecutive decision cards arm a 500ms post-decision and card-swap anti-misclick guard, and truncated external IM approval cards hide Allow actions fail-closed. Inspect the original conversation or decline. Lock-screen actions recheck the current request, permissions and risk. Delegated waiting cards are read-only. On paired personal devices, Sessions can display up to 150 cached active conversations for up to 24 hours. BOTs, Sessions and Projects share authorized metadata and recent messages. Offline search covers cached names and titles, and verified recent messages open read-only. Shared conversations hide the transcript and last-message snippets on disconnect. Retry after reconnecting. Opening a missing conversation never selects another target. From Sessions, check the archive filter when searching, retry failed loads, and stop the specific active task on its conversation. Manual unread persists until reopening. Export saves to the selected destination. To copy text, choose the copy action explicitly.',
    ].join('\n'),
  },
  {
    key: 'flow-builder-drawer',
    title: 'AI Flow Builder Drawer in Visual Flow Canvas',
    summary:
      'Edit Flows conversationally beside the canvas with selected-step context, step diffs, and one-click rollback.',
    aliases: ['flow builder', 'ai edit', 'canvas', 'rollback', '流程编排', 'AI 编排', '画布编辑'],
    content: [
      '1. Open any Flow in Canvas view on Desktop and click the collapsed AI Edit trigger to open the collapsible Flow Builder drawer.',
      '2. Selecting a step on the canvas automatically passes that step as context so instructions target it directly.',
      '3. Edits run through update_flow without creating a hidden BOT, highlight modified steps on the canvas, and show a step-level diff with one-click Undo backed by flows.rollbackVersion.',
      '4. Provide a non-empty instruction before running a prompt step. Resolve save errors and retry the save before running. Schedule limits and previews use the selected schedule timezone. Use whole-number run limits from 1 to 1000 or leave the field blank.',
    ].join('\n'),
  },
  {
    key: 'agent-core-tools',
    title: 'Background Commands, Workspace PTY Terminal, Zero-Token Schedule Guards & Deliverables',
    summary:
      'Use host-managed background terminals with composer status capsules and local URL chips, an on-demand interactive workspace PTY terminal, sandboxed checkScript schedule guards, BYOK image generation, local PDF rendering, and HTML preview self-check.',
    aliases: [
      'terminal',
      'pty',
      'background command',
      'dev server',
      'checkScript',
      'generate_image',
      'pdf',
      'html_preview',
      'side task',
      '后台终端',
      '后台命令',
      '交互终端',
      '生图',
      '预检脚本',
    ],
    content: [
      '1. Background terminals (terminal_start / terminal_read / terminal_write / terminal_stop) run long-lived builds or dev servers under the same Controlled Shell approval, Seatbelt sandbox, and vaultEnv redaction rules; pass keepAliveAfterRun: true for session-scoped dev servers (up to 4 per session). Active background commands appear in the composer collar with live elapsed duration, 8-line tail output, 5-minute stall hints, Stop controls, and clickable local service URL chips that open directly in the Embedded Browser dock.',
      '2. On Desktop, users can also open an on-demand interactive workspace PTY terminal drawer (Mod+` or the workspace header terminal button) powered by @lydell/node-pty and @xterm/xterm; it is strictly isolated from AI tools and runs only local user shell input.',
      '3. Scheduled BOTs support an owner-approved zero-token preRunGuard (mode: "check_script" under <workspace>/scripts/) to skip empty ticks without waking a model, plus schedule_report_failure for structured upstream failure alerts.',
      '4. generate_image reuses configured OpenAI, Google Gemini, or xAI API keys directly with pixel validation and inline attachment delivery; docs_render_pdf and html_preview render local PDFs and headless layout/console self-checks.',
      '5. session_history_search supports listing recent turns without a query, session_history_read supports includeWorkSteps for redacted tool step recall, and start_side_task supports readOnly mode paired with message_side_task follow-ups.',
    ].join('\n'),
  },
  {
    key: 'dynamic-subagents',
    title: 'Ephemeral Dynamic Subagents, Side Threads & Cross-BOT Delegation',
    summary:
      'Spawn temporary specialist subagents with custom roles and narrowed tools without creating persistent BOTs, run resumable background side threads, or delegate to dedicated workspace BOTs.',
    aliases: [
      'subagent',
      'run_subagent',
      'dynamic subagent',
      'side task',
      'delegate_to_bot',
      'start_bot_task',
      'subagent model',
      '子代理',
      '动态子代理',
      '临时子代理',
      '并行支线',
      '多助手协作',
    ],
    content: [
      '1. Dynamic Subagents (run_subagent): spawn 1 to 6 ephemeral specialist runs with built-in presets (researcher, reviewer, planner, worker) or ad-hoc role + instructions + toolProfile (none, web_only, workspace_read, research, workspace_write, inherit), optional allowedTools/disallowedTools, expectedDeliverables, isolation (auto/inherit/worktree), baseRef, and optional heterogeneous host harness/model/routeId routing (claude, codex, antigravity, opencode, pi, acp-plugin) respecting Reserve Floor limits. Subagents run in isolated context without creating persistent BOTs or chat sessions, deterministically inherit the redacted verbatim user prompt and project immutableDirs constraints, run zero-token delivery verification with up to 1 L0 silent rework for hard defects, release active concurrency slots while waiting on approval/input (4 running / 10 total cap), coalesce rapid async sibling completions over a 2-second window with typing deferral, automatically provision serialized .worktree/sub-<id> Git worktrees on >= 2 concurrent write subagents (with safe .worktreeinclude + APFS CoW/symlink node_modules hydration, zero-token preflightBranchSync conflict detection, empty worktree auto-cleanup, Git shadow savepoint Squash/--no-ff merge, primary dirty-file collision protection, and sibling conflict re-preflight under subagent-worktree-v1), and support in-conversation drill-down and unified L2 diff/merge cards on Desktop (SubagentDrilldownDrawer, SubagentWorktreeSummaryCard, Esc to return) and Mobile (SubagentStepsSheet).',
      '2. Background Side Threads (start_side_task / message_side_task): launch up to 4 concurrent resumable background copies of the same BOT (sharing concurrency slots with run_subagent) with full BOT persona and multi-turn steer/queue/resume follow-ups.',
      '3. Persistent Specialist BOTs (delegate_to_bot / start_bot_task / create_bot / manage_group_chat): use persistent BOTs when a role needs long-term memory, its own workspace folder, schedules, or external IM channels. Native Multi-BOT group chats route unmentioned messages to the Lead BOT, run multi-member triggers in parallel, isolate owner and non-owner execution lanes (separate cursors, compactions, and harness sessions with transparent sharing summaries), enable BOT-to-BOT `@mention` relay by default (`allowHandoff: true`, `maxHops` 2–5, default 4, hard ceiling 5) with Markdown noise stripping, controlled same-round return synthesis (max 2 turns/BOT/round), per-hop ACL/quota enforcement, live single-line step progress, and in-place L2 failure cards with pre-failure steps plus Unified Inbox retry.',
      '4. Model Routing: configure the Subagent and Auxiliary slots in Settings -> Models -> Defaults to route subagent_default and fast tiers independently from the primary conversation model while preserving reasoning effort, or explicitly target any ready host harness/model/routeId per subagent task.',
    ].join('\n'),
  },
  {
    key: 'conversation-model-override',
    title: 'Temporary Per-Conversation Model Switching',
    summary:
      'Switch models for a single BOT conversation from the chat composer without changing the BOT default, sibling chats, or schedules.',
    aliases: [
      'temporary model',
      'session model',
      'model override',
      'switch model',
      '临时切换模型',
      '临时模型',
      '对话模型',
    ],
    content: [
      '1. Use the model trigger in the Desktop or Mobile chat composer (or type /model) to set a temporary model override for the active conversation only (conversations.setModelOverride). This never changes the BOT default model, sibling sessions, new conversations, forks, or recurring schedules. Start fresh conversations quickly via the session switcher popover, Mod+Shift+O, ⌘K, Quick Dock, or sidebar menu on Desktop, via the trailing squarePen header capsule or + sheet on Mobile, or by splitting a queued message via runs.splitQueuedToNewSession without interrupting background runs or losing per-session drafts; conversations automatically progress from localized defaults to instant sanitized placeholders and post-turn-1 AI titles (with manual rename protection and on-demand conversations.regenerateTitle / groupChats.sessions.regenerateTitle, toggleable in Settings -> General).',
      '2. When a temporary override is active, the composer displays a subtle highlighted model pill with one-click reset to default (× on Desktop; on Mobile, a dedicated top Current Model & Scope Dock cleanly separated above the search bar and list, alongside an optional "Set as BOT default" action and single-row inline reasoning effort / Fast controls). The Mobile model picker opens Favorites-first whenever starred models exist (syncing owner favorites and recents bidirectionally with the desktop host via model-picker-prefs-v1 across direct models, smart routes, and auto-merged provider pools, while falling back to host-isolated local preferences for non-owner shared members and legacy hosts), collapses the top dock during phone search for single-tap result selection without dismissing the keyboard first, and lets users star or unstar any model directly from row-trailing star controls.',
      '3. To change the BOT permanent default across all new chats and schedules, use the Model row in the right Inspector (Desktop) or BOT Info (Mobile).',
      '4. If a temporarily selected model later becomes unavailable or hits quota limits, the inline turn error card offers a one-click "Reset to default & retry" action without silently sending prompts to another provider.',
    ].join('\n'),
  },
  {
    key: 'composer-shortcuts',
    title: 'Composer Quick Commands (/) & Context Mentions (@)',
    summary:
      'Trigger / commands, enabled Skills, and 8-kind @ context references by clicking or typing across Desktop and Mobile.',
    aliases: ['slash', 'mention', 'composer', 'shortcut', '快捷命令', '引用上下文', '输入框'],
    content: [
      '1. On Desktop (1:1 BOT chats and Multi-BOT Group Chats), click the bare-at-rest @ or / buttons beside the composer (or choose them from the + menu) or type @ / @-fullwidth anywhere and / (or Chinese dunhao) at message start.',
      '2. On Mobile, tap the input to focus and use the compact / and @ triggers in the focused status strip above the capsule, or tap + to open the grouped bottom sheet (3-column Camera/Photos/Files media tiles, conditional clipboard image paste when an image is on the clipboard, a Quick input section for / and @, and a single-row Share location action with City/Precise pills). You can also send a location-only message without typing text; sent private 1:1 messages show a quiet clickable location attribution row beneath the user bubble on both Mobile and Desktop to open Maps navigation (city-level shares never transmit or store coordinates, while precise shares support exact Maps navigation).',
      '3. Clicking / while the draft already has text opens a synthetic command palette without erasing the draft: picking a Skill attaches it to the top tray, and running non-destructive commands (/plan, /model, /compact, /export, /side, /help) keeps existing draft text intact.',
      '4. Clicking @ or / again toggles the palette closed and cleans up any bare sigil; the palette header also provides a quick @ / mode switch.',
    ].join('\n'),
  },
  {
    key: 'global-shortcuts-and-overlay',
    title: 'Global Shortcuts, Top Status Island & Floating Mini Dock',
    summary:
      'Summon a floating Mini Dock from any app, monitor active runs on the Top Status Island, and customize system-wide hotkeys in Settings.',
    aliases: [
      'global shortcut',
      'mini dock',
      'quick dock',
      'status island',
      'floating window',
      '全局快捷键',
      '悬浮窗',
      '状态岛',
      '快速唤起',
    ],
    content: [
      '1. Press Mod+Shift+Space (customizable or disableable in Settings -> Shortcuts under Summon Quick Mini Dock) from any foreground app to toggle the floating Mini Dock on the current display, switch BOTs, send text or pasted images, inspect the latest 20 messages, jump to the main window, or press Esc to dismiss and return focus to your previous app. Press Option+Shift+S / Alt+Shift+S (Screen Ask, customizable in Settings -> Shortcuts and gated by Desktop App Lock) on macOS to capture an interactive screen region directly into Mini Dock ready to type or annotate/crop (including ellipse, Shift-snapped line, auto-increment numbered badges, 6 ink colors, 3 stroke weights, mark selection/move/resize, hold-H/Eye temporary hide, Copy/Save with marks, and "Send annotated region only" high-resolution cropping with normalized original-image coordinates). Inside the desktop window, use the leftmost Activity Rail (default order: BOTs, Flows, Projects, Sessions, Schedules, Inbox, plus `···` for Runs, Library, and New Window — drag-reorderable and freely movable in/out of `···`, with optically calibrated 22px icons, right-anchored hover tooltips displaying destination names/live status/shortcuts, and spring-gliding active selection with outline-to-filled icon feedback) paired with the collapsible Context List (the Sessions tab aggregates 1:1 BOT, Group Chat, and Project conversations into collapsible, per-host persisted Needs you, Pinned, Recent (5 rows by default, expandable to 20), and Workspaces zones with entity color/avatar anchors, role-aware de-duplicated snippets, effective model/route labels, live inline filtering, and Enter/⌘K handoff to global search, while iPhone provides a 5-tab bar [BOT, Flows, Projects, Sessions, Settings] and iPad provides a synced Sessions Master pane right after Projects with top-bar new-session creation and unified Filter/Display & Session Action sheets; the Context List auto-collapses on standalone views and inside Projects to prevent double sidebars), press Cmd+\\ / Ctrl+\\ to toggle the Context List, Cmd+, / Ctrl+, for Settings, or Cmd+1..9 / Ctrl+1..9 outside text inputs to jump directly to the 1st–9th pinned sidebar entity.',
      '2. Top Status Island (enabled by default; toggle in Settings -> General along with "Hide while viewing the active chat", or optionally bind Toggle Top Status Island in Settings -> Shortcuts) renders a compact Warm Glass adaptive pill (156–268px × 34px) at top-center showing the entity avatar, sanitized human-readable activity (zero raw JSON), elapsed time or Flow step progress, and a 3.5-second completion receipt. It stays click-through outside the pill bounds, expands on click (never on accidental hover) into a 352px detail panel to stop runs or approve/deny low- and medium-risk approvals inline (while high-risk approvals always route to the main window), and automatically stays quiet when TideHand is already focused on the sole running conversation.',
      '3. While recording a shortcut in Settings -> Shortcuts, TideHand temporarily suspends active global shortcuts so existing hotkeys never misfire during capture, rejects OS-reserved or modifier-less global shortcuts, and flags hotkeys already occupied by another app.',
    ].join('\n'),
  },
  {
    key: 'projects-guide',
    title: 'Using Folder-Backed Projects',
    summary:
      'Bind local folders as Projects to combine files, full-featured BOT/Group chats, Flows, FTS5 search, PDF deep reading, fine-grained sharing, and single-writer memory across Desktop and Mobile.',
    aliases: ['project', 'projects', 'folder workspace', '项目', '文件夹项目', '投资研究'],
    content: [
      '1. Add a Project from the + menu on Desktop or Mobile by picking any local folder and a lead BOT. The host automatically inspects the chosen directory (`projects.inspectDirectory`): ordinary folders open in New Project mode (blank binding or starter Scenario Pack), folders that already contain `.tidehand/project.json` or local removal history switch automatically into Import Existing Project mode (prefilling name, icon, color, privacy isolation, and previous lead BOT while skipping template scaffolding to prevent duplicate Flows and optionally reclaiming local historical conversations and PDF annotations), and folders matching an archived Project prompt 1-click Restore instead of creating a duplicate. Both Desktop and Mobile surface a collapsible Archived Projects section with 1-click restore, unify project removal copy ("Remove project") with an inline "Archive instead" option, and permanently preserve privacy isolation on sessions detached from removed `privacyIsolated` projects. Configure default capture folder (inboxDir), auto-rollover, sharing permissions, and excludedSubdirs in Project Settings.',
      '2. Opening Projects on Desktop resumes the last active project for the current host automatically. Desktop Projects open and restore files and folder views with chat minimized. Click the bottom-right assistant (Cmd/Ctrl+.) to open right-side Split chat by default (remembering your last manually chosen Split or Floating layout) and switch or create sessions directly from the conversation pill in the chat header. Drag the floating chat window by blank header space. Checklist collects Markdown checkboxes (with live task filtering) and tags. Save changes to documents and companion notes before toggling tasks. During a desktop project visit each chat keeps its own draft and pasted content. Selection prompts append to the draft. Immediate PDF actions use the lead BOT with the source file and leave the draft intact. Creating the first session keeps its draft and follow-up messages together across project tabs. If two drafts exist because a new conversation was opened before the first acknowledgment, use Switch draft above the composer to choose one without sending. A failed send restores an untouched draft in its original conversation even after switching drafts. The header, composer and /new share navigation checks. Changing host or permissions cancels pending delivery under the old access. Hidden chat does not mark messages read. Desktop and Mobile Schedules manage project automations with visual frequency presets and bound BOT selection. Mobile Demo Mode reads sample project conversations locally without using the paired host cache. In progress excludes historical successes on updated hosts. A focused composer can suggest a new chat when the reading reference changes folders after eight messages with a clear previous focus. Stay silences suggestions for that folder during this chat visit. Open Markdown, CSV (switching between Table view and Source with Undo-able row/column edits), wide YAML Frontmatter folder tables, image galleries (with Images/All filters and Vision OCR), audio recordings (with [mm:ss] transcription), or PDFs (switching PDF, PDF + Notes, and auto-saved companion Notes from the single-row file header with [p.N] citation jump and text-selection clipping) with optional split or draggable floating chat.',
      '3. Protect source material directories (such as 04-Research) via immutableDirs so AI tools never overwrite originals and write companion *.notes.md summaries instead. Workspaces are session-scoped with a Primary + Secondary dual-workspace model for Owner 1:1 chats: Project-scoped sessions always use that Project folder as Primary (with the BOT own directory mounted as Secondary), while unscoped BOT-list sessions keep the BOT own directory as Primary (with all bound active Projects mounted as Secondary and summarized in a lightweight `<linked_projects>` manifest). Owner reads across Secondary workspaces proceed directly, while explicit absolute-path writes follow the BOT permission policy (`workspace_auto` prompts, `trusted` auto-writes) and always enforce `.tidehand/` and `immutableDirs` across all active projects via canonical project-root path anchoring (so non-project paths such as `~/.tidehand` and strictly read-only shell commands in private interactive Owner `trusted` runs proceed without false prompts, while writes, deletions, symlinks, or unverified dynamic commands targeting any active project `.tidehand/` or `immutableDirs` always require high-risk confirmation identifying the protected project target). Bound BOTs search project files via `project_search` (accepting optional `projectId` from unscoped chats) and read shared memory via `project_memory_read`; inside Project sessions the Lead BOT writes shared memory directly via `project_memory_write`, while specialist BOTs and Group Chats propose updates via `project_memory_propose` for owner approval in the Unified Inbox. Project-scoped runs automatically trigger post-run incremental FTS5 reindexing and directory refresh broadcasts (including ACP/external tool writes), `attach_file` deliverables inside a project back-link onto the session file reference history, clicking `file://` or relative project file links inside Desktop and Mobile Project chats opens the file or folder directly in-app (falling back to path copy for external targets), and every AI file change set supports full Diff inspection and per-hunk undo.',
      '4. On Mobile and iPad, open Projects from the top-level navigation (BOTs -> Flows -> Projects; iPad automatically resumes the last active project for the current host with an All projects overview switcher action) to chat with full streaming/A2UI/approval support, deep-read PDFs with [p.N] jumps, single-row `PDF | Split | Notes` header switching, resizable split width, and 1.5s auto-saved companion notes, edit Markdown in frameless Live Preview (default on iPad with remembered mode preference), Split (on iPad), or Source mode with default auto-save, single-line collapsed document properties, and a keyboard-docked formatting rail, browse an inline expandable `Files | Conversations | Checklist` left rail (collapsible via `Cmd+\\` or presented as a slide-over drawer at `700–899pt`, with UI-thread draggable dividers and double-tap reset) alongside unified expandable Pinned folders & files, persisted multi-document tabs with long-press actions and side-by-side dual-document comparison (`>= 1024pt`), Cmd+[/] history, hierarchical breadcrumbs, top-bar `Home | Flows | Schedules` navigation, full-stage 4-view folder boards (`List | Table | Gallery | Calendar`), collapsible right Document Context Rail (`Cmd+Shift+O`: Outline, Backlinks, Outgoing Links, Unlinked Mentions, Related Notes), Daily Journal prev/next & carryover bar, CSV `Table | Source` switching, centered Quick Open modal (`Cmd+K`), distraction-free Zen Mode (`Esc`), and 4-state reading chat (`full | minimized | floating | split` with a dynamic 6-state minimized pill, draggable/resizable L3 magnetic floating BOT window, and embedded `Member / Active conversation` header bar) on iPad (or immersive full-height document screens with clickable segmented path bars on Phone), invoke zero-shift selection actions across Read and Edit modes (Quote in chat, Fact-check, AI inline edit, Extract to new note, Append to today’s journal, Copy Markdown), browse cached content offline (automatically purged on ACL changes), scan multi-page documents or whiteboards via the Project + menu (iOS VisionKit/PDFKit or Android ML Kit with automatic zero-GMS camera fallback, supporting optional batch OCR and offline staging), or capture directly from OS-level iOS Home/Lock Screen widgets, Siri Shortcuts (App Intents), Android Home widgets, and share sheets into `/quick-capture` with encrypted offline queuing (excluding `privacyIsolated` projects from widget defaults, hiding Lock Screen project names when AppLock is enabled, and clearing widget snapshots on host unpair or ACL changes).',
      '5. On desktop, Cmd/Ctrl+P opens files by path, name or pinyin (showing right-aligned parent paths for duplicate names and cycling modes with Tab). Append :42 for a line or press Enter with an empty query to return to the previous file. Cmd/Ctrl+Shift+F searches source lines. All also finds conversations. Explicitly select Create and verify its path. In the left file tree, pinned folders and pinned files share one collapsible Pinned section where pinned folders expand in place; clicking any folder row expands or collapses it without leaving the active document (choose Open folder view from the folder menu or Alt+Click to open wide List, Table, Gallery, or Calendar folder views controlled from the header mode pill). Hierarchical header breadcrumbs browse sibling files and folders level by level, reveal the folder in the tree, or create a note there. Save selected folders under Search scope (20 local scopes per project, 12 folders per scope). Scopes narrow searches without changing write destinations or batch selection. Choose Whole project to exit. Find project commands under Cmd/Ctrl+K and customize them in Settings → Shortcuts. Sessions → Search message history keeps archive filters and opens the matching message. Retry partial results before drawing conclusions.',
      '6. Use /meeting and /excerpt or Insert snippet in a Markdown document. Select multiple lines to convert them into a table with the first row as its header. Pinned files stay open when other tabs are retired. Keep a selection in this window or explicitly save it to My project snippets on the host. Use the same identity and project on a paired device to insert or remove it. Numbered chapters belong in New, where the host assigns a sequence. Local chapter capture accepts a title and optional body. Mobile offers meeting notes and excerpt actions in the editor and a destination picker for ordinary new files.',
      '7. On Desktop, editable Markdown auto-saves by default, switches between Live Preview, Read (Cmd/Ctrl+E), Split, and Source from the compact mode pill, and groups Zen Mode, Read aloud, Add property, File history, Auto-save toggle, Related conversations, Export, Cross-device reading sync, and Reveal in Finder under the document ··· menu. Right-click selected text across Read, Live Preview, Split, or Source without shifting page layout to Quote in chat (Cmd/Ctrl+Shift+L), Fact-check, run inline AI rewrites (Cmd/Ctrl+J), organize lines, save a snippet, or choose Extract to new note to preview the destination. The command list and project shortcut settings include Copy current document and New from clipboard. Uncertain transfers retain the source. File activity cannot undo only the destination of a selection move. Review changed snippets before deleting them. Local conflict copies follow confirmed moves. Save edits before sharing your current reading line under Cross-device reading sync. Recent file activity in the project switcher lets you clear positions or turn off restoring verified tabs and cursors. Choose Keep both or supply a name in the move preview. Compatible hosts check the destination and linked files before undoing eligible appends and moves. Batch undo runs in reverse and stops on outside edits. The original is kept unless you choose to replace it with a wiki link after creation. Keep partial links intact. Review unresolved relative references and the exact destination before creating or appending. A template name collision with new body text requires another name. In a journal-enabled project, Add to today’s journal sends the selection to Highlights as a quote and keeps the current file open. These actions require an updated host.',
      '8. In Desktop Markdown use / to search snippets and templates. Select a field label in Save snippet to add fields. Tab and Shift+Tab navigate fields, Esc finishes. Mobile uses Previous field, Next field and Done. On compatible hosts, edit, categorize or favorite private snippets and save a separate copy if a revision changed. New supports copying the current draft and explicit clipboard import. Preview line edits or drag sibling headings in the outline. Append to or Move to previews a target document and section. Check the write status after a disconnect and keep the source until confirmed.',
      '9. On Desktop, select the file type under search to filter Files or search results. Right-click a tab or press Shift+F10 to open the saved file in a new window or side pane, reveal it, copy its path or close tabs. New file windows open the saved copy and keep their own tabs and drafts. If the host changes during startup, reopen the file on the intended host. Close Other Tabs keeps the targeted tab. Close All Tabs affects this project in the current window. Resolve unsaved changes before closing.',
      '10. On phone and tablet, tap the current file type in Projects → Files to choose another type or reset to All. A filtered folder can have no matches and still contain other files. Search covers the project separately. An unchanged desktop editor and the side preview follow saved changes from other devices. In a narrow tablet pane the file type picker also offers sorting. Review conflicting changes and choose Save copy to preserve both versions.',
    ].join('\n'),
  },
];

export function findProductCapability(key: string): ProductCapabilityEntry | undefined {
  const clean = key.trim().toLowerCase();
  return PRODUCT_CAPABILITIES.find((entry) => entry.key === clean);
}

function loadSharedSystemHelpDocs(): ProductHelpEntry[] {
  const shared: ProductHelpEntry[] = [];
  const flowDagContent = readSystemSkillReference('tidehand-flow-author', 'references/dag-and-expressions.md');
  if (flowDagContent) {
    shared.push({
      key: 'flow_dag',
      title: 'Flow Visual DAG, Conditions & Typed Answers',
      summary: 'Authoritative schema reference for Flow DAG edges, loops, conditionExpr, and answerSpec.',
      aliases: ['flow', 'dag', 'conditionExpr', 'answerSpec', 'loop', '流程', '分支'],
      content: flowDagContent,
    });
  }
  const themeTokensContent = readSystemSkillReference('tidehand-theme-author', 'references/theme-tokens.md');
  if (themeTokensContent) {
    shared.push({
      key: 'theme_tokens',
      title: 'TideHand Semantic Theme Tokens & Appearance Guide',
      summary: 'Authoritative reference for TideHand dual-mode themes, accents, and WCAG contrast tokens.',
      aliases: ['theme', 'token', 'custom_theme', 'appearance', 'color', 'contrast', '主题', '外观'],
      content: themeTokensContent,
    });
  }
  return shared;
}

export function listAllProductHelpDocs(): ProductHelpEntry[] {
  return [...PRODUCT_HELP_DOCS, ...loadSharedSystemHelpDocs()];
}

export function findProductHelp(key: string): ProductHelpEntry | undefined {
  const clean = key.trim().toLowerCase();
  const normalized = clean === 'dag' ? 'flow_dag' : clean === 'custom_theme' ? 'theme_tokens' : clean;
  return listAllProductHelpDocs().find((entry) => entry.key === normalized);
}

export function searchProductHelp(query?: string): ProductHelpEntry[] {
  const allDocs = listAllProductHelpDocs();
  const clean = query?.trim().toLowerCase() ?? '';
  if (!clean) return allDocs;
  const tokens = clean.split(/[\s,，、/]+/).filter(Boolean);
  return allDocs.filter((doc) => {
    const hay = `${doc.key} ${doc.title} ${doc.summary} ${doc.aliases.join(' ')}`.toLowerCase();
    return tokens.some((tok) => hay.includes(tok));
  });
}
