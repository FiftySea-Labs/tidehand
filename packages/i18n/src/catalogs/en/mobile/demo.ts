import { defineMessages } from '../../../message';

export const enMobileDemo = defineMessages('mobile.demo', {
  'mobile.demo.bannerLabel': 'Demo Mode · Sample data',
  'mobile.demo.connectMacAction': 'Connect your Mac',
  'mobile.demo.connectMacShort': 'Connect Mac',
  'mobile.demo.exitAction': 'Exit demo',
  'mobile.demo.exitConfirmMessage':
    'Leave Demo Mode and return to the Mac pairing screen? Sample interactions are not saved.',
  'mobile.demo.exitConfirmTitle': 'Exit Demo Mode?',
  'mobile.demo.hostAlias': 'Demo Mac',
  'mobile.demo.requiresMacMessage': 'This action requires a paired Mac. Connect your Mac in TideHand to run it.',
  'mobile.demo.settingsCardBadge': 'Demo Mode',
  'mobile.demo.settingsCardDesc':
    'Exploring offline sample BOTs, Flows, and approvals. Connect your Mac anytime to control your real workspace.',
  'mobile.demo.settingsCardTitle': 'Local sample workspace',
  'mobile.demo.settingsGroupWorkspace': 'Sample workspace',

  // Groups & Entities
  'mobile.demo.botGroupWork': 'Work & Delivery',
  'mobile.demo.flowGroupDaily': 'Daily Automation',

  // Bot 1: Weekly Brief
  'mobile.demo.botBriefName': 'Weekly Brief Assistant',
  'mobile.demo.botBriefRole': 'Project notes & weekly brief',
  'mobile.demo.botBriefSummary': 'Summarizes milestones, metrics, and next-week priorities',
  'mobile.demo.botBriefPreview': 'Compiled 3 key highlights and the metrics table ready to share.',
  'mobile.demo.botBriefPrompt1': 'Condense this week into 3 executive bullets',
  'mobile.demo.botBriefPrompt2': 'List top risks to coordinate next week',
  'mobile.demo.botBriefSessTitle': 'Q2 Week 14 Progress Summary',
  'mobile.demo.botBriefMsg1': 'Organize this week milestones and key metrics into a scannable table.',
  'mobile.demo.botBriefMsg2':
    'Here is this week summary table:\n\n| Module | Progress | Highlight |\n| --- | --- | --- |\n| Mobile Onboarding | Completed | 3-step guide + 8-char short code |\n| Offline Demo Mode | Ready | Interactive sample workspace |\n| Relay Handshake | Verified | LAN direct first + E2EE fallback |\n\n### Next Week Priorities\n1. Run end-to-end iOS TestFlight verification.\n2. Polish tablet split-view layout details.',

  // Bot 2: Code Review
  'mobile.demo.botReviewName': 'Code Review Assistant',
  'mobile.demo.botReviewRole': 'PR checks & release verification',
  'mobile.demo.botReviewSummary': 'Audits diffs locally and asks approval before sensitive commands',
  'mobile.demo.botReviewPreview': 'Waiting for approval to run local tests and build release notes',
  'mobile.demo.botReviewPrompt1': 'Check for missed edge cases in this diff',
  'mobile.demo.botReviewPrompt2': 'Summarize user-facing release highlights',
  'mobile.demo.botReviewSessTitle': 'Pre-release Check · mobile-onboarding',
  'mobile.demo.botReviewMsg1': 'Check the pairing flow changes and run the local test suite.',
  'mobile.demo.botReviewMsg2':
    'I audited the pairing protocol and UI changes. Before running the local workspace test command, please confirm the approval request below.',

  // Bot 3: Morning Digest
  'mobile.demo.botDigestName': 'Morning Digest Assistant',
  'mobile.demo.botDigestRole': 'Scheduled daily research digest',
  'mobile.demo.botDigestSummary': 'Delivers curated daily highlights every morning at 09:00',
  'mobile.demo.botDigestPreview': 'Today 09:00 digest: 3 industry highlights ready to read.',
  'mobile.demo.botDigestPrompt1': 'Expand on highlight #2 with key takeaways',
  'mobile.demo.botDigestPrompt2': 'Adjust tomorrow digest topics',
  'mobile.demo.botDigestSessTitle': 'Daily Scheduled Briefings',
  'mobile.demo.botDigestTriggerLabel': 'Daily 09:00 Digest',
  'mobile.demo.botDigestMsg1':
    '### Morning Digest · 09:00\n\n- **Local-first AI workflows** continue to prioritize zero-cloud credential custody.\n- **Visual DAG pipelines** let repeatable multi-step jobs run deterministically.\n- **Mobile approvals** keep human oversight one tap away when running sensitive tools.',

  // Group Chat
  'mobile.demo.groupName': 'Release Readiness Room',
  'mobile.demo.groupDesc': 'Multi-BOT room coordinating briefs and code checks',
  'mobile.demo.groupSessTitle': 'v1.2 Release Dry Run',
  'mobile.demo.groupUserLabel': 'You',
  'mobile.demo.groupMsg1': 'Let us verify the release checklist before shipping.',
  'mobile.demo.groupMsg2': 'Release highlights and migration notes are ready to share.',
  'mobile.demo.groupMsg3': 'Security checks passed; waiting on one final test run approval.',
  'mobile.demo.groupReply': 'Got "{preview}" — synced with the review group. (Demo group reply)',

  // Flows & Schedules
  'mobile.demo.flowDigestName': 'Daily Briefing Pipeline',
  'mobile.demo.flowDigestGoal': 'Collect workspace updates, synthesize highlights, and deliver a morning brief.',
  'mobile.demo.flowDigestStep1Title': 'Collect updates',
  'mobile.demo.flowDigestStep1Inst': 'Read recent notes and open milestones.',
  'mobile.demo.flowDigestStep2Title': 'Filter priorities',
  'mobile.demo.flowDigestStep2Inst': 'Highlight blockers and schedule-sensitive items.',
  'mobile.demo.flowDigestStep3Title': 'Draft brief',
  'mobile.demo.flowDigestStep3Inst': 'Format a concise 3-part Markdown summary.',
  'mobile.demo.flowDigestStep4Title': 'Deliver summary',
  'mobile.demo.flowDigestStep4Inst': 'Post the final digest to the Morning Digest Assistant.',
  'mobile.demo.flowDigestRunSummary':
    '### Daily Briefing · Completed\n\nAll 4 steps succeeded with 3 key updates synthesized for your morning review.',
  'mobile.demo.flowAuditName': 'Release Pre-flight Audit',
  'mobile.demo.flowAuditGoal': 'Check target branch diff, run unit checks, and draft release notes.',
  'mobile.demo.flowAuditInputLabel': 'Target branch',
  'mobile.demo.flowAuditStep1Title': 'Inspect diff',
  'mobile.demo.flowAuditStep1Inst': 'Scan modified files and API contracts.',
  'mobile.demo.flowAuditStep2Title': 'Verify tests',
  'mobile.demo.flowAuditStep2Inst': 'Run unit and protocol test suites.',
  'mobile.demo.flowAuditStep3Title': 'Generate notes',
  'mobile.demo.flowAuditStep3Inst': 'Compile user-facing release summary.',
  'mobile.demo.flowRunStepDone': 'Completed (demo)',
  'mobile.demo.flowRunCompleted':
    '### {name} · Run Completed\n\nAll {count} steps completed in Demo Mode ({seconds}s). Connect your Mac to run real tools and schedules.',
  'mobile.demo.scheduleName': 'Weekday 09:00 Briefing',

  // Approvals & Inbox
  'mobile.demo.approvalTitle': 'Run local test suite',
  'mobile.demo.approvalSummary': 'pnpm test:mobile · Read-only verification in repo/mobile-app',
  'mobile.demo.inboxSuggestTitle': 'Add nightly release-check schedule',
  'mobile.demo.inboxSuggestSummary': 'Run Release Pre-flight Audit automatically on weekdays at 18:30.',
  'mobile.demo.inboxResolvedTitle': 'Daily 09:00 Morning Digest delivered',
  'mobile.demo.inboxResolvedSummary': 'Included 3 curated highlights',
  'mobile.demo.approvedSummary': 'Approved in Demo Mode',
  'mobile.demo.declinedSummary': 'Declined in Demo Mode',
  'mobile.demo.approvedFollowUp':
    'Approval received! Simulated test suite completed: `12 passed, 0 failed`, ready for release.',
  'mobile.demo.declinedFollowUp': 'Command cancelled — no workspace changes were made.',

  // Usage & Capabilities
  'mobile.demo.usageBriefLabel': 'Weekly Brief Assistant (Demo)',
  'mobile.demo.usageReviewLabel': 'Code Review Assistant (Demo)',
  'mobile.demo.usageDigestLabel': 'Daily Briefing Pipeline (Demo)',
  'mobile.demo.mcpGitName': 'Git Workspace (Demo)',
  'mobile.demo.mcpNotesName': 'Local Notes (Demo)',
  'mobile.demo.skillBriefName': 'Structured Weekly Brief',
  'mobile.demo.skillBriefDesc': 'Formats highlights, metrics, and priorities (demo)',
  'mobile.demo.skillReviewName': 'Release Readiness Checklist',
  'mobile.demo.skillReviewDesc': 'Verifies tests, edge cases, and release notes (demo)',

  // Sample Projects (projects-v1 Demo Showcase)
  'mobile.demo.projectLaunchName': 'Q2 Release Launchpad',
  'mobile.demo.projectLaunchRoadmapTitle': 'Q2 Launch Roadmap',
  'mobile.demo.projectLaunchRoadmapBody':
    '# Q2 Launch Roadmap\n\n> Read-only Demo Mode preview. Connect your Mac to edit local project files and collaborate with BOTs.\n\n| Milestone | Status | Owner |\n| --- | --- | --- |\n| Mobile Onboarding | Completed | Weekly Brief Assistant |\n| Offline Demo Mode | Ready | Code Review Assistant |\n| Projects Remote Sync | Verified | Release Readiness Room |\n\n## Upcoming Checkpoints\n- [x] Verify LAN direct pairing and E2EE relay fallback\n- [x] Ship unified iPhone & iPad navigation shell\n- [ ] Complete final TestFlight sign-off',
  'mobile.demo.projectLaunchNotesTitle': 'Weekly Launch Sync Notes',
  'mobile.demo.projectLaunchNotesBody':
    '# Weekly Launch Sync Notes\n\n## Key Decisions\n- Keep all project files and credentials strictly local on Mac.\n- Surface pending tool approvals in both chat and Unified Inbox.\n\n## Follow-ups\n1. Share Q2 Week 14 summary table with stakeholders.\n2. Confirm weekday 09:00 briefing schedule before rollout.',
  'mobile.demo.projectLaunchMemory':
    'Focus on Q2 release milestones, mobile onboarding readiness, and concise stakeholder updates.',
  'mobile.demo.projectNotesName': 'Architecture & Research Notes',
  'mobile.demo.projectNotesMainTitle': 'Local-First Architecture Notes',
  'mobile.demo.projectNotesMainBody':
    '# Local-First Architecture Notes\n\n## Core Principles\n- **Zero cloud custody**: Models, keys, files, and memory remain on your Mac.\n- **Direct LAN first**: Mobile connects over local Wi-Fi before falling back to the encrypted relay.\n\n## Open Questions\n- Benchmark large Markdown tables on compact 393pt screens.\n- Review read-only remote project grant defaults.',
  'mobile.demo.projectNotesRoadmapTitle': 'Research Backlog',
  'mobile.demo.projectNotesRoadmapBody':
    '# Research Backlog\n\n1. Evaluate lightweight local embedding models for offline note search.\n2. Document multi-BOT delegation handoff patterns for engineering projects.',
  'mobile.demo.projectNotesMemory':
    'Track architecture notes, protocol trade-offs, and research findings with concise Markdown summaries.',

  // Interactive Simulator Replies
  'mobile.demo.newChatTitle': 'New Demo Chat',
  'mobile.demo.simThinking': 'Reviewing sample context and drafting reply…',
  'mobile.demo.simToolName': 'read_demo_notes',
  'mobile.demo.replyReview':
    'Received "{preview}".\n\nThis simulated stream previews how the Code Review Assistant replies on mobile. Once connected to your Mac, it reads your local repository, runs real checks, and asks for one-tap approval before sensitive commands.',
  'mobile.demo.replyDigest':
    'Expanded notes for "{preview}":\n\n1. **Accountless privacy**: Chats, files, and provider keys stay strictly on your Mac.\n2. **Always reachable**: Review scheduled digests, trigger Flows, and follow up right from your phone.',
  'mobile.demo.replyDefault':
    'Here is a sample response for "{preview}":\n\n- **Current mode**: Offline Demo Mode (zero API usage or network calls).\n- **After connecting your Mac**: Run your own models, local tools, MCP servers, and Flows directly from this screen.',
});
