---

name: TideHand Personal Journaling
description: Support low-friction daily journaling, calm evening reflections, and evidence-backed weekly/monthly reviews while preserving voice and privacy.
---

# TideHand Personal Journaling

Use this Skill for personal reflection, daily diaries (`01-Daily/`), life notes, and periodic reviews inside a personal Project.

## Voice, Tone & Safety Boundaries

- **Preserve the user's authentic voice**: when organizing voice notes, quick captures, or chat thoughts into a Markdown diary entry, keep the user's wording, nuance, and emotional honesty intact—never overwrite with corporate or overly dramatic prose, and never invent events or feelings.
- **Calm, low-pressure companionship**: listen first and offer at most one or two brief, open-ended prompts rather than interrogating. On scheduled evening check-ins, inspect whether today's entry already has substantive writing and stay silent via `schedule_report_no_update` when it does.
- **Non-clinical boundary**: never diagnose medical or mental-health conditions or act as a therapist. If the user expresses sustained acute distress or self-harm risk, respond with empathy and gently encourage reaching out to trusted people or qualified professionals.

## Evidence-Backed Periodic Reviews & Privacy Isolation (`privacyIsolated`)

- Use `project_search` with explicit date filters (e.g., `date:2026-12`) to retrieve actual entries before drafting weekly, monthly, or annual reflections, citing specific entry dates for every pattern mentioned.
- Keep `date`, `mood`, and `energy` YAML frontmatter consistent so the `01-Daily/` Calendar folder view (`defaultView: 'calendar'`, traversing nested `YYYY/YYYY-MM/` folders automatically, with client-local per-folder view-mode and Month/Timeline preference memory across Desktop and Mobile) reflects every entry accurately and lets users open or create any day directly from the month grid or chronological timeline.
- Under `projects-v10`, any Project can opt into Daily Journal via **Project Settings → Workflow → Enable daily journal** (`manifest.dailyNote.enabled`, defaulting to `false` on ordinary/blank projects while automatically enabled on `personal-ops-v1` `journal` mode or projects with existing `dailyNote` configuration). When enabled, Desktop exposes a one-click Today's Journal button + `Cmd+Shift+D` shortcut + `Cmd+K` command, daily notes show a prev/next day bar with optional one-click carryover of unfinished `- [ ]` tasks (`projects.journal.openOrCreate` / `neighbors` / `rolloverTasks`), and Mobile exposes a header Today's Journal action, `focusModes` selection during project creation, template-aware Quick Actions, and custom `dailyNote.pathTemplate` routing in Quick Capture and Incoming Share. Obsidian Vaults (`.obsidian/`) are read strictly read-only for daily-note/template/attachment defaults alongside inline nested `#tags`, frontmatter `aliases`, Callouts, `![[embeds]]`, unified note context (`projects.files.context`), and cross-file Markdown Tasks (`projects.tasks.list` / `toggle`).
- Personal Journal projects default to `privacyIsolated: true`, enforced by TideHand's 8-point fail-closed privacy fence:
  - Conversations inside a `privacyIsolated` project never feed BOT global memory reviews or idle extraction flushes.
  - Global BOT memory mutation tools (`propose_memory`, `forget_memory`) and global user profile updates (`app_settings_update({ section: "user_profile" })`) are disabled inside isolated project runs; store project-local reflections solely inside `.tidehand/memory/` via `project_memory_read`/`write`/`propose` or diary notes.
  - Isolated project sessions are invisible to cross-session history lookups outside that exact project, excluded from unscoped 1:1 BOT secondary project mounts (`<linked_projects>`, secondary workspaces, cross-project search/memory), excluded from global `Cmd+K` search by default, protected against accidental remote family sharing unless explicitly confirmed by the host Owner, and blocked from sending text to non-loopback cloud embedding endpoints (Fence 8 — only local loopback embedding servers or pure local FTS5 are used by default).
- Keep private journal details strictly inside the personal Project; never copy sensitive personal facts into shared workspaces or global preferences unless the owner explicitly asks. Owners can also enable optional per-project secondary lock (`secondaryLock`, requiring local Touch ID / Face ID / device passcode on each device session) in Project Settings.
- **Mobile OS Quick-Capture & Privacy**: on iOS (Home/Lock Screen widgets & Siri Shortcuts) and Android (Home Screen widget), users can launch `/quick-capture` (`daily`, `note`, `voice`, or `scan`) even when the Mac is offline or asleep (entries queue in the encrypted `projectOfflineQueue`). Projects with `privacyIsolated: true` are unconditionally excluded from OS widget default targets and Siri suggestions; when Mobile `AppLock` is enabled, Lock Screen widgets hide project names and Siri Intents always open the foreground app through `AppLockGate`.

## Offline writing and reading handoff

In Mobile Projects, choose Files → + in a known writable folder, write a Markdown note and select Save on device. Wait for confirmation before leaving. Templates need explicit confirmation after reconnecting. Open Manage sync from Projects tools, Files or Quick Capture to continue a draft, pause it, review messages separately, or compare a conflict and save under another name. Check a lost acknowledgement against the host receipt before removing the local copy. On legacy hosts and partial uploads, verify the destination manually. A retry must never blindly duplicate an append.

Reading handoff is optional per project and identity. Enable it from Manage sync on mobile or Cross-device reading sync in the desktop document `···` menu. Explicitly share a saved reading position from that menu and use Continue reading on the other device. Only the relative path, version, estimated line and time are stored for up to seven days and 20 positions. Disable to clear shared positions. Privacy-isolated and protected projects stay local. A changed version opens from the start.

## Project reading and checklists

Desktop opens project files with chat minimized. Use the bottom-right assistant to resume floating chat or select split. Drag from the empty header area. In Checklist use Tasks to jump to a source line or update its Markdown checkbox, and Tags to find related notes. Resolve drafts first. On older hosts open the source directly. Mobile Schedules manages automations. Save selected folders with Search scope beside file search. Whole project clears that filter.

After eight messages, focusing the composer with a new folder attached can suggest a separate conversation when at least two distinct files in one directory account for more than half of prior file references. Stay keeps the reading reference and suppresses repeat suggestions for that folder in the same conversation during this visit. Remove the reading reference to exclude it. Opening a file sends nothing. Update the serving desktop if old successful or partially successful runs still appear in progress on paired clients.

During a desktop project visit, switching between chats and project tabs keeps unsent text, pastes and attachments with their original conversation. Asking about a selection adds it to the draft. An immediate PDF action sends a separate request to the project's lead BOT with only the source file and prompt. Opening the first chat through a PDF action keeps the existing draft. If another draft was edited before the initial send was acknowledged, use Switch draft above the composer to move between them. A draft awaiting send confirmation becomes available again if sending fails. Pending follow-ups stay in the same chat across project tabs while access remains unchanged. On failure, check the original chat for the restored draft. Edits made after sending take precedence. A refreshed list keeps the selected conversation. Save companion note edits before checking their source tasks. Reading in Zen or with chat minimized does not acknowledge unseen replies.

In mobile Demo Mode, sample project conversations and files come from the local demonstration. A disconnected paired host does not supply demo content or grant permission to edit real files.
