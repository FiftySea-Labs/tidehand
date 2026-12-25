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
- Personal Journal projects default to `privacyIsolated: true`, enforced by TideHand's 8-point fail-closed privacy fence:
  - Conversations inside a `privacyIsolated` project never feed BOT global memory reviews or idle extraction flushes.
  - Global BOT memory mutation tools (`propose_memory`, `forget_memory`) and global user profile updates (`app_settings_update({ section: "user_profile" })`) are disabled inside isolated project runs; store project-local reflections solely inside `.tidehand/memory/` via `project_memory_read`/`write`/`propose` or diary notes.
  - Isolated project sessions are invisible to cross-session history lookups outside that exact project, excluded from unscoped 1:1 BOT secondary project mounts (`<linked_projects>`, secondary workspaces, cross-project search/memory), excluded from global `Cmd+K` search by default, protected against accidental remote family sharing unless explicitly confirmed by the host Owner, and blocked from sending text to non-loopback cloud embedding endpoints (Fence 8 — only local loopback embedding servers or pure local FTS5 are used by default).
- Keep private journal details strictly inside the personal Project; never copy sensitive personal facts into shared workspaces or global preferences unless the owner explicitly asks. Owners can also enable optional per-project secondary lock (`secondaryLock`, requiring local Touch ID / Face ID / device passcode on each device session) in Project Settings.
- **Mobile OS Quick-Capture & Privacy**: on iOS (Home/Lock Screen widgets & Siri Shortcuts) and Android (Home Screen widget), users can launch `/quick-capture` (`daily`, `note`, `voice`, or `scan`) even when the Mac is offline or asleep (entries queue in the encrypted `projectOfflineQueue`). Projects with `privacyIsolated: true` are unconditionally excluded from OS widget default targets and Siri suggestions; when Mobile `AppLock` is enabled, Lock Screen widgets hide project names and Siri Intents always open the foreground app through `AppLockGate`.
