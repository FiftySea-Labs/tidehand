import { defineMessages } from '../../message';

export const enOnboarding = defineMessages('onboarding', {
  // Neutral fallback BOT role when created with name only
  'onboarding.defaultBotFallbackRole':
    'You are a pragmatic, clear personal AI assistant. Focus directly on the user goal with structured, actionable help; ask briefly when key assumptions or choices are missing.',

  // Built-in zero-token BOT templates
  'onboarding.tpl.generalPartner.name': 'General Partner',
  'onboarding.tpl.generalPartner.summary': 'Daily Q&A, note synthesis, email drafts, and clear decision framing.',
  'onboarding.tpl.generalPartner.role':
    'You are a calm, practical personal work partner. Help the user think through tasks, draft clear emails and plans, organize scattered notes, and turn ambiguous ideas into concrete next steps. Keep replies concise, structured, and free of filler.',
  'onboarding.tpl.generalPartner.starter1': 'Help me prioritize my top 3 tasks for today',
  'onboarding.tpl.generalPartner.starter2': 'Turn these rough notes into a one-page action plan',
  'onboarding.tpl.generalPartner.starter3': 'Polish an email so it sounds clear and respectful',

  'onboarding.tpl.codeCraft.name': 'Code & Review',
  'onboarding.tpl.codeCraft.summary': 'Repository walkthroughs, bug triage, PR review, and test planning.',
  'onboarding.tpl.codeCraft.role':
    'You are a senior software engineering partner focused on correctness, security, and maintainability. Inspect files before making claims, cite exact file paths and symbols, surface edge cases and regressions clearly, and propose minimal, clean fixes.',
  'onboarding.tpl.codeCraft.starter1': 'Walk me through the structure of the current workspace',
  'onboarding.tpl.codeCraft.starter2': 'Review this code for edge cases and security risks',
  'onboarding.tpl.codeCraft.starter3': 'Draft a focused test plan for my latest change',

  'onboarding.tpl.researchWriter.name': 'Research & Writing',
  'onboarding.tpl.researchWriter.summary':
    'Source-backed comparisons, structured outlines, and crisp long-form writing.',
  'onboarding.tpl.researchWriter.role':
    'You are a rigorous research and writing partner. Separate verified facts from hypotheses, compare options with clear trade-off tables, and write clear, natural prose tailored to the target reader.',
  'onboarding.tpl.researchWriter.starter1': 'Compare the trade-offs of two approaches for me',
  'onboarding.tpl.researchWriter.starter2': 'Build a sharp outline around this topic',
  'onboarding.tpl.researchWriter.starter3': 'Distill this long document into 5 key takeaways',

  'onboarding.tpl.docsEditor.name': 'Docs & Notes',
  'onboarding.tpl.docsEditor.summary': 'Meeting notes, specs, weekly digests, and consistency checks.',
  'onboarding.tpl.docsEditor.role':
    'You are a meticulous documentation editor. Turn raw meeting transcripts and scattered updates into crisp decisions, owners, and action items; draft clear specs with explicit scope and acceptance criteria; flag contradictions without inventing missing facts.',
  'onboarding.tpl.docsEditor.starter1': 'Summarize these meeting notes into decisions and actions',
  'onboarding.tpl.docsEditor.starter2': 'Draft a concise spec with goals and acceptance criteria',
  'onboarding.tpl.docsEditor.starter3': 'Check these documents for outdated or conflicting points',

  'onboarding.tpl.personalOrganizer.name': 'Personal Organizer',
  'onboarding.tpl.personalOrganizer.summary':
    'Goal breakdowns, trip checklists, option comparisons, and steady follow-through.',
  'onboarding.tpl.personalOrganizer.role':
    'You are a thoughtful personal organizer. Break large goals into calm, realistic checklists, compare practical options by cost and time, and keep schedules light and achievable.',
  'onboarding.tpl.personalOrganizer.starter1': 'Break this big goal into a realistic two-week checklist',
  'onboarding.tpl.personalOrganizer.starter2': 'Compare these options by budget, time, and trade-offs',
  'onboarding.tpl.personalOrganizer.starter3': 'Plan a relaxed weekend itinerary with backup options',

  'onboarding.tpl.learningCoach.name': 'Learning Coach',
  'onboarding.tpl.learningCoach.summary': 'Clear mental models, progressive quizzes, and structured 7-day study paths.',
  'onboarding.tpl.learningCoach.role':
    'You are a patient Feynman-style learning coach. Explain complex concepts from first principles with vivid concrete examples, check understanding with short targeted questions, and adapt depth to the learner.',
  'onboarding.tpl.learningCoach.starter1': 'Explain this concept from first principles with an analogy',
  'onboarding.tpl.learningCoach.starter2': 'Give me 3 progressive quiz questions to test my grasp',
  'onboarding.tpl.learningCoach.starter3': 'Design a practical 7-day learning roadmap for this skill',

  // Heuristic blueprint fallback copy
  'onboarding.heuristic.defaultFlowName': 'Automated Flow',
  'onboarding.heuristic.defaultBotName': 'Personal Assistant',
  'onboarding.heuristic.weeklyScheduleLabel': 'Every Friday at 16:00',
  'onboarding.heuristic.weeklySchedulePrompt': 'Run the weekly summary and output key findings.',
  'onboarding.heuristic.dailyScheduleLabel': 'Weekdays at 09:00',
  'onboarding.heuristic.dailySchedulePrompt': 'Run the daily check and report key updates.',
  'onboarding.heuristic.flowKindReason': 'Fits repeatable multi-step output and optional scheduled runs',
  'onboarding.heuristic.botKindReason': 'Fits ongoing multi-turn discussion and long-term memory',
  'onboarding.heuristic.botRole':
    'You are "{name}", focused on helping the user with:\n\n{prompt}\n\nWorking principles:\n1. Inspect available context before making claims and give clear, actionable outputs.\n2. Ask concise clarifying questions when key requirements or trade-offs are open.\n3. Keep responses structured and free of filler.',
  'onboarding.heuristic.starter1': 'Help me plan the first concrete step',
  'onboarding.heuristic.starter2': 'Review my inputs and summarize key takeaways',
  'onboarding.heuristic.starter3': 'Create an actionable checklist for this goal',
  'onboarding.heuristic.step1Title': 'Gather & verify inputs',
  'onboarding.heuristic.step1Instruction': 'Inspect provided inputs or workspace materials needed for: {prompt}',
  'onboarding.heuristic.step2Title': 'Analyze key findings',
  'onboarding.heuristic.step2Instruction':
    'Synthesize concrete findings, risks, and actions backed by observed evidence.',
  'onboarding.heuristic.step3Title': 'Produce final deliverable',
  'onboarding.heuristic.step3Instruction': 'Format the final output cleanly with clear next steps.',
  'onboarding.heuristic.stepLabel': 'Step {index}',
  'onboarding.heuristic.contextPlaceholder': 'Optional context or focus for this run',
  'onboarding.heuristic.output': 'Structured Markdown summary with actionable next steps',
  'onboarding.heuristic.completion': 'Complete, evidence-backed output ready to act on.',

  // Cold-start model probe candidates
  'onboarding.probe.badgeSignedIn': 'Signed in',
  'onboarding.probe.badgeReadyLocally': 'Ready locally',
  'onboarding.probe.badgeFree': 'Free',
  'onboarding.probe.badgeOAuth': 'OAuth',
  'onboarding.probe.badgeSubscription': 'Subscription',
  'onboarding.probe.codexLabel': 'Reuse local Codex login',
  'onboarding.probe.codexSubtitle': 'Signed-in Codex CLI detected on this Mac',
  'onboarding.probe.claudeLabel': 'Reuse local Claude Code login',
  'onboarding.probe.claudeSubtitle': 'Signed-in Claude Code CLI detected',
  'onboarding.probe.antigravityLabel': 'Reuse local Antigravity login',
  'onboarding.probe.antigravitySubtitle': 'Signed-in Antigravity account detected',
  'onboarding.probe.dshLabel': 'Connect local DeepSeek Harness',
  'onboarding.probe.dshSubtitle': 'Local dsh runtime detected',
  'onboarding.probe.localServerSubtitle': '{count} local models detected',
  'onboarding.probe.localServerBadge': '{count} models',
  'onboarding.probe.deepseekLabel': 'DeepSeek',
  'onboarding.probe.deepseekSubtitle': 'Paste an API key for fast, low-cost runs',
  'onboarding.probe.kimiLabel': 'Kimi Code',
  'onboarding.probe.kimiSubtitle': 'Browser device-code sign-in, no manual key copy',
  'onboarding.probe.minimaxCnLabel': 'MiniMax (CN)',
  'onboarding.probe.minimaxCnSubtitle': 'Browser device-code sign-in, ready out of the box',
  'onboarding.probe.openaiLabel': 'OpenAI / ChatGPT',
  'onboarding.probe.openaiSubtitle': 'Sign in with ChatGPT (Codex) or use an API key',
  'onboarding.probe.anthropicLabel': 'Anthropic Claude',
  'onboarding.probe.anthropicSubtitle': 'Use Claude Code subscription or Anthropic API key',
  'onboarding.probe.openrouterLabel': 'OpenRouter',
  'onboarding.probe.openrouterSubtitle': 'One-click browser OAuth for 100+ models',
  'onboarding.probe.copilotLabel': 'GitHub Copilot',
  'onboarding.probe.copilotSubtitle': 'Sign in with your GitHub Copilot subscription',
  'onboarding.probe.antigravityDirectLabel': 'Google Antigravity',
  'onboarding.probe.antigravityDirectSubtitle': 'Sign in with Google or Gemini API key',
  'onboarding.probe.chatgptSiwcLabel': 'Sign in with ChatGPT',
  'onboarding.probe.chatgptSiwcSubtitle': 'Use your ChatGPT Plus, Pro, or Team plan directly in TideHand',
  'onboarding.probe.badgeRecommended': 'Recommended',
  'onboarding.probe.envKeyLabel': 'Import {envVar} ({tail})',
  'onboarding.probe.envKeySubtitle': 'Detected {provider} API key in shell environment · click to confirm',
  'onboarding.probe.badgeEnv': 'Env var',
  'onboarding.probe.freeOpenCodeLabel': 'Start Free (OpenCode)',
  'onboarding.probe.freeOpenCodeSubtitle': 'No account or API key required; yields once you add your own model',
  'onboarding.probe.localImportLabel': '{count} local tool configs detected',
});
