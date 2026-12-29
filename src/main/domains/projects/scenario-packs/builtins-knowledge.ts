import { PROJECT_MANIFEST_SCHEMA_VERSION } from '../../../../shared/projects';
import { SCENARIO_PACK_SCHEMA_VERSION, type ScenarioPackManifestV1 } from '../../../../shared/scenario-packs';

const ACADEMIC_PROJECT_MD = [
  '# Academic Research Project',
  '',
  '## Workspace Structure',
  '- `00-Inbox/`: Clipped abstracts, seminar photos, and raw research questions.',
  '- `01-Papers/`: Original paper PDFs (AI read-only; write sibling `*.notes.md` with `[p.N]` anchors).',
  '- `02-Notes/`: Literature syntheses and concept notes with YAML frontmatter.',
  '- `03-Experiments/`: Experiment logs, scripts, and result tables.',
  '- `04-Manuscript/`: Draft chapters, LaTeX (`.tex`/`.bib`), and reviewer responses.',
  '',
  '## Research Guidelines',
  '- Always distinguish direct empirical findings (with `[p.N]` citations) from hypotheses.',
  '- Never fabricate citations, DOIs, or statistical figures.',
  '',
  '<!-- tidehand:user-rules-start -->',
  '## Your own rules',
  '- Add your target venue format, citation style, and experiment reproducibility checklist here.',
  '<!-- tidehand:user-rules-end -->',
  '',
].join('\n');

const CONTENT_PROJECT_MD = [
  '# Content Studio Project',
  '',
  '## Workspace Structure',
  '- `00-Materials/`: Interview recordings, screenshots, reference links, and visual assets.',
  '- `01-Topics/`: Editorial calendar and topic briefs with YAML frontmatter (`channel`, `status`, `due`).',
  '- `02-Drafts/`: Work-in-progress articles, scripts, and outlines.',
  '- `03-Deliverables/`: Final HTML, PDF, slides, and export-ready assets.',
  '',
  '## Editorial Guidelines',
  '- Keep voice direct, concrete, and evidence-backed; preserve source links and `[mm:ss]` audio timestamps.',
  '',
  '<!-- tidehand:user-rules-start -->',
  '## Your own rules',
  '- Add your brand tone, formatting guidelines, and publishing checklist here.',
  '<!-- tidehand:user-rules-end -->',
  '',
].join('\n');

const PERSONAL_PROJECT_MD = [
  '# Personal Ops & Learning Project',
  '',
  '## Workspace Structure',
  '- `00-Inbox/`: Quick notes, screenshots, voice captures, and links.',
  '- `01-Plans/`: Weekly priorities, goals, and active checklists.',
  '- `02-Knowledge/`: Evergreen notes, study summaries, and references.',
  '- `03-Reviews/`: Weekly and monthly reflections.',
  '',
  '<!-- tidehand:user-rules-start -->',
  '## Your own rules',
  '- Add your weekly review cadence and priority criteria here.',
  '<!-- tidehand:user-rules-end -->',
  '',
].join('\n');

export const BUILTIN_KNOWLEDGE_SCENARIO_PACKS: readonly ScenarioPackManifestV1[] = [
  {
    schemaVersion: SCENARIO_PACK_SCHEMA_VERSION,
    id: 'academic-research-v1',
    version: 2,
    category: 'research',
    name: 'Academic Research & Study',
    nameKey: 'presets.scenarioPack.academicResearch.name',
    description:
      'Literature vault with AI-protected 01-Papers PDFs, citation tracking table, experiment logs, and optional multi-course semester study mode.',
    descriptionKey: 'presets.scenarioPack.academicResearch.description',
    icon: 'library',
    color: 'violet',
    scaffold: {
      directories: ['00-Inbox', '01-Papers', '02-Notes', '03-Experiments', '04-Manuscript'],
      immutableDirs: ['01-Papers'],
      inboxDir: '00-Inbox',
      assetsDir: 'assets',
      instructionsMarkdown: ACADEMIC_PROJECT_MD,
      seedFiles: [
        {
          relPath: '03-Experiments/experiments.csv',
          content: 'Date,RunID,Model,Dataset,Metric,Value,Seed,Notes\n',
        },
      ],
      documentTemplates: [
        {
          id: 'paper-note',
          label: 'Paper literature note',
          icon: 'fileText',
          defaultDir: '02-Notes',
          fileNameTemplate: '{{date}}-{{title}}.md',
          frontmatter: {
            title: '{{title}}',
            authors: '',
            year: 2026,
            venue: '',
            doi: '',
            status: 'reading',
            tags: ['paper'],
            updated: '{{date}}',
          },
          bodyTemplate:
            '# {{title}}\n\n## Research Question\n\n## Method & Key Results ([p.N])\n\n## Limitations & Relevance\n',
        },
        {
          id: 'rebuttal-draft',
          label: 'Reviewer rebuttal',
          icon: 'feather',
          defaultDir: '04-Manuscript',
          fileNameTemplate: 'rebuttal-{{date}}-{{title}}.md',
          bodyTemplate:
            '# Reviewer Response — {{title}}\n\n## Reviewer 1\n\n### Concern 1\n- **Response**: \n- **Manuscript revision**: \n',
        },
      ],
      propertySchemas: {
        '02-Notes': {
          fields: [
            { key: 'authors', type: 'text' },
            { key: 'year', type: 'number' },
            { key: 'venue', type: 'text' },
            { key: 'doi', type: 'text' },
            {
              key: 'status',
              type: 'select',
              options: ['to-read', 'reading', 'cited', 'archived'],
              defaultValue: 'to-read',
            },
            { key: 'tags', type: 'tags' },
            { key: 'updated', type: 'date', autoTouchOnSave: true },
          ],
        },
      },
      actions: [
        {
          id: 'capture-idea',
          label: 'Capture research note',
          labelKey: 'presets.scenarioPack.action.captureResearchNote',
          icon: 'plus',
          kind: 'capture_modal',
          targetDir: '00-Inbox',
        },
        {
          id: 'digest-paper-pdf',
          label: 'Summarize paper PDF',
          labelKey: 'presets.scenarioPack.action.summarizePaperPdf',
          icon: 'filePdf',
          kind: 'prompt_bot',
          promptTemplate:
            'Inspect the latest PDF under 01-Papers and create or update its sibling *.notes.md with research question, method, key results, limitations, and [p.N] citations.',
        },
        {
          id: 'synthesize-literature',
          label: 'Compare literature notes',
          labelKey: 'presets.scenarioPack.action.compareLiteratureNotes',
          icon: 'sparkles',
          kind: 'prompt_bot',
          promptTemplate:
            'Synthesize recent notes under 02-Notes into a structured comparison table highlighting methodology differences and open gaps.',
        },
      ],
    },
    focusModes: [
      {
        id: 'research',
        label: 'Thesis & Papers',
        labelKey: 'presets.scenarioPack.academicResearch.mode.research.label',
        description: 'Protected paper PDFs, literature synthesis table, experiment logs, and manuscript writing.',
        descriptionKey: 'presets.scenarioPack.academicResearch.mode.research.description',
        isDefault: true,
        overlayScaffold: {},
        overlayFlows: [
          {
            key: 'literature-comparison-matrix',
            name: 'Literature Comparison Matrix',
            nameKey: 'presets.scenarioPack.flow.literatureComparisonMatrix.name',
            description: 'Synthesize recent papers in 01-Papers and 02-Notes into a structured comparison table.',
            descriptionKey: 'presets.scenarioPack.flow.literatureComparisonMatrix.description',
            goal: 'Build an evidence-backed multi-paper comparison matrix covering methods, datasets, metrics, and research gaps.',
            output: 'Markdown comparison matrix saved under 02-Notes/ with [p.N] citations.',
            completion: 'All selected literature notes compared with explicit citations and open gaps.',
            outputMode: 'markdown',
            executionMode: 'dag',
            inputFields: [
              {
                name: 'topic',
                type: 'text',
                required: false,
                placeholder: 'e.g. Long-context attention methods',
              },
            ],
            steps: [
              {
                id: 'gather_notes',
                title: 'Collect literature notes',
                kind: 'instruction',
                instruction:
                  'Search 02-Notes/ and sibling *.notes.md files in 01-Papers/ matching the requested topic (or the 5-10 most recent papers). Extract each paper title, year, method, benchmark datasets, headline metrics, and limitations with [p.N] anchors.',
              },
              {
                id: 'build_matrix',
                title: 'Synthesize comparison matrix',
                kind: 'instruction',
                instruction:
                  'Construct a clean GFM Markdown comparison table contrasting methods, datasets, metrics, strengths, and limitations across the gathered papers. Never fabricate numbers or citations.',
              },
              {
                id: 'highlight_gaps',
                title: 'Identify open research gaps',
                kind: 'instruction',
                instruction:
                  'Summarize 3-5 concrete open research gaps and follow-up experiment hypotheses grounded in the matrix, and save the finished synthesis into 02-Notes/.',
              },
            ],
            edges: [
              { from: 'gather_notes', to: 'build_matrix' },
              { from: 'build_matrix', to: 'highlight_gaps' },
            ],
          },
          {
            key: 'batch-paper-extraction-matrix',
            name: 'Batch Paper Extraction Matrix',
            nameKey: 'presets.scenarioPack.flow.batchPaperExtraction.name',
            description:
              'Map across PDFs in 01-Papers/ with isolated context per paper, then reduce into a structured comparison matrix in 02-Notes/.',
            descriptionKey: 'presets.scenarioPack.flow.batchPaperExtraction.description',
            goal: 'Batch-extract structured metadata, methods, metrics, and limitations from papers in 01-Papers/ and synthesize a comparison matrix.',
            output: 'Structured Markdown literature comparison matrix saved in 02-Notes/ with [p.N] citations.',
            completion: 'All matched papers extracted with isolated context and reduced into a single cited matrix.',
            outputMode: 'markdown',
            executionMode: 'dag',
            steps: [
              {
                id: 'map_papers',
                title: 'Extract each paper PDF',
                kind: 'map',
                mapSource: { kind: 'project_glob', baseDir: '01-Papers', glob: '**/*.pdf' },
                mapConcurrency: 2,
                mapMaxItems: 30,
                mapErrorPolicy: 'continue_on_error',
                mapItemRetries: 1,
                mapOutputKey: 'paper_extractions',
                answerSpec: 'title: text\nmethod: text\nmetrics: text\nlimitations: text',
                instruction:
                  'Read {{item_path}} ({{item_index}} of {{item_total}}) using PDF/project read tools without modifying the PDF. Extract the paper title, core method, benchmark metrics with [p.N] citations, and key limitations.',
              },
              {
                id: 'reduce_matrix',
                title: 'Synthesize comparison matrix',
                kind: 'instruction',
                instruction:
                  'Using the batch extraction JSON in {{paper_extractions}}, build a clean GFM Markdown comparison table contrasting methods, datasets, metrics, and limitations across all succeeded papers, note any skipped/failed files, and save the matrix under 02-Notes/.',
              },
            ],
            edges: [{ from: 'map_papers', to: 'reduce_matrix' }],
          },
        ],
      },
      {
        id: 'semester',
        label: 'Semester Courses & Exams',
        labelKey: 'presets.scenarioPack.academicResearch.mode.semester.label',
        description: 'Adds multi-course folders, assignment DDL tracker, mistake flashcards, and Socratic coaching.',
        descriptionKey: 'presets.scenarioPack.academicResearch.mode.semester.description',
        overlayScaffold: {
          directories: ['01-Courses', '02-Assignments', '03-Mistakes', '04-Exams'],
          propertySchemas: {
            '02-Assignments': {
              defaultView: 'calendar',
              dateField: 'due',
              fields: [
                { key: 'course', type: 'text' },
                { key: 'due', type: 'date' },
                {
                  key: 'status',
                  type: 'select',
                  options: ['todo', 'in-progress', 'submitted', 'graded'],
                  defaultValue: 'todo',
                },
                { key: 'priority', type: 'select', options: ['high', 'medium', 'low'], defaultValue: 'medium' },
                { key: 'weight', type: 'number' },
              ],
            },
            '03-Mistakes': {
              fields: [
                { key: 'course', type: 'text' },
                { key: 'topic', type: 'text' },
                { key: 'confidence', type: 'select', options: ['low', 'mid', 'high'], defaultValue: 'low' },
                { key: 'next_review', type: 'date' },
                { key: 'tags', type: 'tags' },
              ],
            },
          },
          documentTemplates: [
            {
              id: 'course-note',
              label: 'Lecture note',
              icon: 'fileText',
              defaultDir: '01-Courses',
              fileNameTemplate: '{{date}}-{{title}}.md',
              frontmatter: { title: '{{title}}', course: '', date: '{{date}}', tags: ['lecture'] },
              bodyTemplate: '# {{title}}\n\n## Core Concepts\n\n## Examples & Proofs\n\n## Open Questions\n',
            },
            {
              id: 'mistake-card',
              label: 'Mistake flashcard',
              icon: 'sparkles',
              defaultDir: '03-Mistakes',
              fileNameTemplate: '{{date}}-{{title}}.md',
              frontmatter: {
                title: '{{title}}',
                course: '',
                topic: '',
                confidence: 'low',
                next_review: '{{date}}',
              },
              bodyTemplate: '# {{title}}\n\n## Problem\n\n## Where I Got Stuck\n\n## Key Insight & Solution\n',
            },
          ],
          actions: [
            {
              id: 'log-assignment-ddl',
              label: 'Add assignment DDL',
              labelKey: 'presets.scenarioPack.action.addAssignmentDdl',
              icon: 'calendar',
              kind: 'capture_modal',
              targetDir: '02-Assignments',
              fields: [
                {
                  key: 'title',
                  label: 'Assignment',
                  labelKey: 'presets.scenarioPack.field.assignment',
                  type: 'text',
                  required: true,
                  placement: 'frontmatter',
                },
                {
                  key: 'course',
                  label: 'Course',
                  labelKey: 'presets.scenarioPack.field.course',
                  type: 'text',
                  required: true,
                  placement: 'frontmatter',
                },
                {
                  key: 'due',
                  label: 'Due date',
                  labelKey: 'presets.scenarioPack.field.dueDate',
                  type: 'date',
                  required: true,
                  placement: 'frontmatter',
                },
                {
                  key: 'priority',
                  label: 'Priority',
                  labelKey: 'presets.scenarioPack.field.priority',
                  type: 'select',
                  options: ['high', 'medium', 'low'],
                  defaultValue: 'medium',
                  placement: 'frontmatter',
                },
                {
                  key: 'details',
                  label: 'Requirements / notes',
                  labelKey: 'presets.scenarioPack.field.requirementsNotes',
                  type: 'textarea',
                  placement: 'body',
                },
              ],
            },
            {
              id: 'review-weak-mistakes',
              label: 'Quiz weak mistakes',
              labelKey: 'presets.scenarioPack.action.quizWeakMistakes',
              icon: 'sparkles',
              kind: 'prompt_bot',
              promptTemplate:
                'Search 03-Mistakes for notes with confidence:low and quiz me one question at a time using Socratic hints before revealing solutions.',
            },
          ],
        },
        overlayAutomations: {
          schemaVersion: PROJECT_MANIFEST_SCHEMA_VERSION,
          schedules: [
            {
              key: 'semester-ddl-morning-check',
              name: 'Morning assignment DDL check',
              cron: '30 8 * * *',
              silentByDefault: true,
              target: 'lead_bot',
              instruction:
                'Inspect 02-Assignments for open items with status todo or in-progress due within 72 hours. Stay silent if nothing is approaching; otherwise summarize urgent DDLs concisely.',
            },
          ],
          watchers: [
            {
              key: 'course-slides-notes',
              name: 'Auto-outline new course PDFs',
              kind: 'file_added',
              relativePath: '01-Courses',
              glob: '**/*.pdf',
              cooldownSeconds: 180,
              silentByDefault: false,
              instruction:
                'A new course PDF arrived in 01-Courses. Create a concise sibling *.notes.md outline listing core concepts, key formulas, and likely exam points with [p.N] citations.',
            },
          ],
        },
        botRoleAddendum:
          'When coaching coursework or exam prep, prefer Socratic hints grounded in course slides and mistake notes instead of handing out full homework answers immediately.',
        overlayFlows: [
          {
            key: 'exam-review-mistake-quiz',
            name: 'Exam Review & Mistake Quiz',
            nameKey: 'presets.scenarioPack.flow.examReviewMistakeQuiz.name',
            description: 'Compile core course concepts and weak mistakes into a Socratic exam prep quiz.',
            descriptionKey: 'presets.scenarioPack.flow.examReviewMistakeQuiz.description',
            goal: 'Prepare a targeted exam review sheet and Socratic self-test quiz from 01-Courses/ and 03-Mistakes/.',
            output: 'Concise exam review summary and interactive practice questions with hidden solution hints.',
            completion: 'All weak mistake cards and core lecture formulas covered with citations.',
            outputMode: 'markdown',
            executionMode: 'dag',
            inputFields: [
              {
                name: 'course',
                type: 'text',
                required: false,
                placeholder: 'Optional course name filter',
              },
            ],
            steps: [
              {
                id: 'collect_weak_spots',
                title: 'Gather weak mistakes & slides',
                kind: 'instruction',
                instruction:
                  'Search 03-Mistakes/ for notes with confidence:low or confidence:mid and cross-reference corresponding lecture outlines in 01-Courses/ (filtering by course if provided).',
              },
              {
                id: 'distill_concepts',
                title: 'Distill high-yield concepts',
                kind: 'instruction',
                instruction:
                  'Organize key definitions, formulas (LaTeX), common pitfalls, and proof strategies into a focused review guide in 04-Exams/.',
              },
              {
                id: 'generate_quiz',
                title: 'Generate Socratic self-test quiz',
                kind: 'instruction',
                instruction:
                  'Write 5-8 graduated practice questions targeting the weakest topics, providing Socratic first-step hints before full worked solutions.',
              },
            ],
            edges: [
              { from: 'collect_weak_spots', to: 'distill_concepts' },
              { from: 'distill_concepts', to: 'generate_quiz' },
            ],
          },
        ],
      },
    ],
    automations: {
      schemaVersion: PROJECT_MANIFEST_SCHEMA_VERSION,
      schedules: [],
      watchers: [
        {
          key: 'paper-pdf-companion-notes',
          name: 'Auto-summarize new research papers',
          kind: 'file_added',
          relativePath: '01-Papers',
          glob: '**/*.pdf',
          cooldownSeconds: 180,
          silentByDefault: false,
          instruction:
            'A new paper PDF arrived in 01-Papers. Summarize contributions, methodology, datasets, and limitations into a sibling *.notes.md file with [p.N] citations without modifying the PDF.',
        },
      ],
    },
    recommendedBot: {
      botTemplateId: 'research-writer',
      name: 'Research Fellow',
      nameKey: 'presets.scenarioPack.academicResearch.botName',
      role: 'Rigorous academic research assistant skilled in PDF paper synthesis, LaTeX/KaTeX notation, experiment logging, and citation-backed writing.',
      roleKey: 'presets.scenarioPack.academicResearch.botRole',
      avatarPresetId: 'telescope',
      allowShell: true,
      allowWebSearch: true,
    },
    recommendedPlugins: [
      {
        id: 'tidehand.mcp.academic-arxiv',
        kind: 'mcp',
        name: 'Academic Citation & BibTeX Bridge',
        reason: 'Format clean BibTeX entries for manuscripts via local MCP.',
        optional: true,
      },
    ],
    source: 'builtin',
  },
  {
    schemaVersion: SCENARIO_PACK_SCHEMA_VERSION,
    id: 'content-studio-v1',
    version: 2,
    category: 'content',
    name: 'Content & Fiction Studio',
    nameKey: 'presets.scenarioPack.contentStudio.name',
    description:
      'Topic calendar, interview materials, drafting studio, and optional long-form fiction mode with world bible, characters, foreshadowing, and continuity memory.',
    descriptionKey: 'presets.scenarioPack.contentStudio.description',
    icon: 'feather',
    color: 'rose',
    scaffold: {
      directories: ['00-Materials', '01-Topics', '02-Drafts', '03-Deliverables'],
      immutableDirs: [],
      inboxDir: '00-Materials',
      assetsDir: 'assets',
      instructionsMarkdown: CONTENT_PROJECT_MD,
      documentTemplates: [
        {
          id: 'topic-brief',
          label: 'Editorial brief',
          icon: 'fileText',
          defaultDir: '01-Topics',
          fileNameTemplate: '{{date}}-{{title}}.md',
          frontmatter: { title: '{{title}}', channel: 'Blog', status: 'Idea', due: '{{date}}', tags: [] },
          bodyTemplate: '# {{title}}\n\n## Angle & Audience\n\n## Key Points\n\n## Sources\n',
        },
      ],
      propertySchemas: {
        '01-Topics': {
          fields: [
            { key: 'channel', type: 'select', options: ['Blog', 'Newsletter', 'Video', 'Talk'], defaultValue: 'Blog' },
            {
              key: 'status',
              type: 'select',
              options: ['Idea', 'Outline', 'Drafting', 'Review', 'Published'],
              defaultValue: 'Idea',
            },
            { key: 'due', type: 'date' },
            { key: 'tags', type: 'tags' },
          ],
        },
      },
      actions: [
        {
          id: 'capture-material',
          label: 'Capture material',
          labelKey: 'presets.scenarioPack.action.captureMaterial',
          icon: 'plus',
          kind: 'capture_modal',
          targetDir: '00-Materials',
        },
        {
          id: 'outline-from-materials',
          label: 'Outline from materials',
          labelKey: 'presets.scenarioPack.action.outlineFromMaterials',
          icon: 'sparkles',
          kind: 'prompt_bot',
          promptTemplate:
            'Review recent notes and transcripts in 00-Materials and propose a crisp outline in 02-Drafts/ with source citations.',
        },
        {
          id: 'polish-draft',
          label: 'Editorial polish',
          labelKey: 'presets.scenarioPack.action.editorialPolish',
          icon: 'feather',
          kind: 'prompt_bot',
          promptTemplate:
            'Review the latest draft in 02-Drafts/ for clarity, structure, factual support, and concise phrasing without losing my voice.',
        },
      ],
    },
    focusModes: [
      {
        id: 'editorial',
        label: 'Articles & Scripts',
        labelKey: 'presets.scenarioPack.contentStudio.mode.editorial.label',
        description: 'Editorial calendar, interview materials, drafts, and multi-format deliverables.',
        descriptionKey: 'presets.scenarioPack.contentStudio.mode.editorial.description',
        isDefault: true,
        overlayScaffold: {},
      },
      {
        id: 'novel',
        label: 'Long-Form Fiction & Novel',
        labelKey: 'presets.scenarioPack.contentStudio.mode.novel.label',
        description:
          'Adds World Bible, Character sheets, Foreshadowing CSV, numbered Chapters, and single-writer continuity memory.',
        descriptionKey: 'presets.scenarioPack.contentStudio.mode.novel.description',
        overlayScaffold: {
          directories: ['01-Bible', '02-Characters', '03-Outline', '04-Chapters'],
          seedFiles: [
            {
              relPath: '03-Outline/foreshadowing.csv',
              content: 'ID,SetupChapter,Description,Status,PayoffChapter,Notes\n',
            },
          ],
          memorySeedFiles: [
            {
              relPath: 'MEMORY.md',
              content: [
                '# Story Continuity Index',
                '',
                '- Core world rules: see `01-Bible/` and topic memory `world-rules.md`.',
                '- Active character states & injuries: see `02-Characters/` and topic memory `characters.md`.',
                '- Canonical timeline & unresolved foreshadowing: see `03-Outline/foreshadowing.csv` and `timeline.md`.',
                '- Rule: Verify canon via `project_memory_read` and multi-term `project_search` before drafting or editing any chapter.',
                '',
              ].join('\n'),
            },
          ],
          propertySchemas: {
            '02-Characters': {
              fields: [
                { key: 'name', type: 'text' },
                { key: 'faction', type: 'text' },
                {
                  key: 'status',
                  type: 'select',
                  options: ['alive', 'injured', 'missing', 'deceased'],
                  defaultValue: 'alive',
                },
                { key: 'first_chapter', type: 'number' },
                { key: 'arc', type: 'text' },
                { key: 'tags', type: 'tags' },
              ],
            },
            '04-Chapters': {
              defaultView: 'calendar',
              dateField: 'timeline_day',
              fields: [
                { key: 'volume', type: 'number', defaultValue: 1 },
                { key: 'chapter', type: 'number' },
                { key: 'pov', type: 'text' },
                { key: 'timeline_day', type: 'text' },
                {
                  key: 'status',
                  type: 'select',
                  options: ['outline', 'draft', 'revised', 'final'],
                  defaultValue: 'draft',
                },
                { key: 'word_target', type: 'number', defaultValue: 3000 },
              ],
            },
          },
          documentTemplates: [
            {
              id: 'novel-chapter',
              label: 'New chapter',
              icon: 'feather',
              defaultDir: '04-Chapters',
              fileNameTemplate: 'Ch{{seq}}-{{title}}.md',
              frontmatter: {
                title: '{{title}}',
                volume: 1,
                pov: '',
                timeline_day: '',
                status: 'draft',
                word_target: 3000,
              },
              bodyTemplate: '# Chapter {{seq}} — {{title}}\n\n',
            },
            {
              id: 'character-card',
              label: 'Character sheet',
              icon: 'user',
              defaultDir: '02-Characters',
              fileNameTemplate: '{{title}}.md',
              frontmatter: {
                name: '{{title}}',
                faction: '',
                status: 'alive',
                first_chapter: 1,
                arc: '',
                tags: ['character'],
              },
              bodyTemplate:
                '# {{title}}\n\n## Core Traits & Voice\n\n## Relationships\n\n## Key Possessions & Canon Facts\n',
            },
          ],
          actions: [
            {
              id: 'new-novel-chapter',
              label: 'New chapter',
              labelKey: 'presets.scenarioPack.action.newNovelChapter',
              icon: 'plus',
              kind: 'capture_modal',
              targetDir: '04-Chapters',
              templateId: 'novel-chapter',
            },
            {
              id: 'continuity-audit',
              label: 'Continuity check',
              labelKey: 'presets.scenarioPack.action.continuityCheck',
              icon: 'sparkles',
              kind: 'prompt_bot',
              promptTemplate:
                'Read project shared memory and inspect the latest chapter in 04-Chapters/ against 01-Bible/, 02-Characters/, and 03-Outline/foreshadowing.csv. Flag any continuity, timeline, item-ownership, or character-voice contradictions with exact file/line citations.',
            },
          ],
        },
        botRoleAddendum:
          'For long-form fiction, always check `.tidehand/memory/` and multi-term `project_search` before drafting or reviewing chapters; propose canon changes via `project_memory_propose` rather than silently altering established lore.',
        overlayFlows: [
          {
            key: 'novel-chapter-editorial-loop',
            name: 'Outline → Draft → Human Review → Continuity Check → Polish',
            nameKey: 'presets.scenarioPack.flow.novelChapterEditorialLoop.name',
            description: 'Structured chapter drafting and canon-safe editorial loop with explicit human review gate.',
            descriptionKey: 'presets.scenarioPack.flow.novelChapterEditorialLoop.description',
            goal: 'Take a chapter from beat outline through drafting, human review approval, continuity verification, and final prose polish.',
            output: 'Revised chapter draft in 04-Chapters/ plus continuity verification checklist.',
            completion: 'Human reviewer approved the draft, continuity checks passed, and prose is polished.',
            outputMode: 'markdown',
            executionMode: 'dag',
            inputFields: [
              {
                name: 'chapterBrief',
                type: 'textarea',
                required: false,
                placeholder: 'Chapter number, POV character, scene goal, and key beats',
              },
            ],
            steps: [
              {
                id: 'outline_beats',
                title: 'Outline chapter beats',
                kind: 'instruction',
                instruction:
                  'Read .tidehand/memory/MEMORY.md, relevant 01-Bible/ lore, 02-Characters/ sheets, and 03-Outline/foreshadowing.csv. Produce a tight scene-by-scene beat sheet for the target chapter.',
              },
              {
                id: 'draft_chapter',
                title: 'Draft chapter prose',
                kind: 'instruction',
                instruction:
                  'Draft or revise the chapter in 04-Chapters/ following the approved beats, POV constraints, and established character voices.',
                repeatable: true,
                maxIterations: 3,
              },
              {
                id: 'human_review',
                title: 'Human editorial review',
                kind: 'approval',
                instruction:
                  'Pause for the author to review pacing, dialogue, and scene direction before continuity check and polish.',
                approvalPrompt:
                  'Review the chapter draft. Approve to continue to Continuity Check & Polish, or request revisions.',
              },
              {
                id: 'continuity_check',
                title: 'Continuity & canon audit',
                kind: 'instruction',
                instruction:
                  'Audit the drafted chapter against 01-Bible/, 02-Characters/, timeline, and 03-Outline/foreshadowing.csv. Flag any contradictions and propose canon updates via project_memory_propose.',
              },
              {
                id: 'polish_prose',
                title: 'Final editorial polish',
                kind: 'instruction',
                instruction:
                  'Tighten rhythm, sensory precision, and clarity while preserving the author voice and resolving any flagged continuity issues.',
              },
            ],
            edges: [
              { from: 'outline_beats', to: 'draft_chapter' },
              { from: 'draft_chapter', to: 'human_review' },
              { from: 'human_review', to: 'continuity_check' },
              { from: 'continuity_check', to: 'polish_prose' },
            ],
          },
          {
            key: 'novel-batch-chapter-continuity-audit',
            name: 'Batch Chapter Continuity Audit',
            nameKey: 'presets.scenarioPack.flow.batchChapterContinuity.name',
            description:
              'Audit chapters in 04-Chapters/ in parallel against canon memory, world bible, and foreshadowing, then compile a unified continuity report.',
            descriptionKey: 'presets.scenarioPack.flow.batchChapterContinuity.description',
            goal: 'Batch-audit novel chapters in 04-Chapters/ against established world rules, character sheets, and foreshadowing, then synthesize a unified continuity report.',
            output:
              'Prioritized continuity and foreshadowing audit report citing exact chapter paths and contradictions.',
            completion: 'Every matched chapter audited in isolated context and aggregated into an actionable fix list.',
            outputMode: 'markdown',
            executionMode: 'dag',
            steps: [
              {
                id: 'map_chapters',
                title: 'Audit each chapter',
                kind: 'map',
                mapSource: { kind: 'project_glob', baseDir: '04-Chapters', glob: '**/*.md' },
                mapConcurrency: 2,
                mapMaxItems: 50,
                mapErrorPolicy: 'continue_on_error',
                mapItemRetries: 1,
                mapOutputKey: 'chapter_audits',
                answerSpec: 'chapter: text\nseverity: none | low | medium | high\nfindings: text',
                instruction:
                  'Read {{item_path}} ({{item_index}} of {{item_total}}) and cross-check against .tidehand/memory/MEMORY.md, 01-Bible/, 02-Characters/, and 03-Outline/foreshadowing.csv. Report any timeline, character-state, item-ownership, or foreshadowing contradictions with exact line references.',
              },
              {
                id: 'reduce_continuity_report',
                title: 'Compile continuity report',
                kind: 'instruction',
                instruction:
                  'Aggregate the per-chapter audit JSON in {{chapter_audits}} into a single prioritized Markdown continuity report grouped by severity (high -> medium -> low), summarizing cross-chapter contradictions and unresolved foreshadowing.',
              },
            ],
            edges: [{ from: 'map_chapters', to: 'reduce_continuity_report' }],
          },
        ],
      },
    ],
    recommendedBot: {
      botTemplateId: 'docs-editor',
      name: 'Editorial Partner',
      nameKey: 'presets.scenarioPack.contentStudio.botName',
      role: 'Sharp editorial collaborator for structuring outlines, distilling interview transcripts, and polishing clear, reader-first deliverables.',
      roleKey: 'presets.scenarioPack.contentStudio.botRole',
      avatarPresetId: 'typewriter',
      allowShell: true,
    },
    source: 'builtin',
  },
  {
    schemaVersion: SCENARIO_PACK_SCHEMA_VERSION,
    id: 'personal-ops-v1',
    version: 2,
    category: 'personal',
    name: 'Personal Ops & Journal',
    nameKey: 'presets.scenarioPack.personalOps.name',
    description:
      'Lightweight inbox, weekly planning, evergreen knowledge notes, and optional daily journaling mode with mood/energy capture and periodic reviews.',
    descriptionKey: 'presets.scenarioPack.personalOps.description',
    icon: 'compass',
    color: 'teal',
    scaffold: {
      directories: ['00-Inbox', '01-Plans', '02-Knowledge', '03-Reviews'],
      immutableDirs: [],
      inboxDir: '00-Inbox',
      assetsDir: 'assets',
      instructionsMarkdown: PERSONAL_PROJECT_MD,
      documentTemplates: [
        {
          id: 'weekly-review',
          label: 'Weekly review',
          icon: 'calendar',
          defaultDir: '03-Reviews',
          fileNameTemplate: 'review-{{date}}.md',
          frontmatter: { title: 'Weekly Review {{date}}', date: '{{date}}', tags: ['review'] },
          bodyTemplate: '# Weekly Review ({{date}})\n\n## Wins\n\n## Open Loops\n\n## Next Week Top 3\n',
        },
      ],
      actions: [
        {
          id: 'quick-capture',
          label: 'Quick capture',
          labelKey: 'presets.scenarioPack.action.quickCapture',
          icon: 'plus',
          kind: 'capture_modal',
          targetDir: '00-Inbox',
        },
        {
          id: 'plan-week',
          label: 'Plan this week',
          labelKey: 'presets.scenarioPack.action.planThisWeek',
          icon: 'sparkles',
          kind: 'prompt_bot',
          promptTemplate:
            'Review 00-Inbox and active items in 01-Plans to help me organize top 3 priorities for this week.',
        },
        {
          id: 'weekly-review',
          label: 'Weekly reflection',
          labelKey: 'presets.scenarioPack.action.weeklyReview',
          icon: 'feather',
          kind: 'prompt_bot',
          promptTemplate:
            'Guide me through a concise weekly review based on 01-Plans and save a reflection note in 03-Reviews/.',
        },
      ],
    },
    focusModes: [
      {
        id: 'ops',
        label: 'Planning & Knowledge',
        labelKey: 'presets.scenarioPack.personalOps.mode.ops.label',
        description: 'Inbox triage, weekly priorities, evergreen notes, and weekly reflections.',
        descriptionKey: 'presets.scenarioPack.personalOps.mode.ops.description',
        isDefault: true,
        overlayScaffold: {},
      },
      {
        id: 'journal',
        label: 'Daily Journal & Reflections',
        labelKey: 'presets.scenarioPack.personalOps.mode.journal.label',
        description:
          'Adds YYYY/YYYY-MM daily diary archive, 1-click Today entry, zero-LLM mood/energy log, and gentle evening check-in.',
        descriptionKey: 'presets.scenarioPack.personalOps.mode.journal.description',
        privacyIsolated: true,
        overlayScaffold: {
          directories: ['01-Daily', '03-Reviews'],
          dailyNote: {
            enabled: true,
            pathTemplate: '01-Daily/{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md',
            titleTemplate: '{{date}}',
            templateId: 'daily-journal',
            rolloverUnfinishedTasks: true,
          },
          propertySchemas: {
            '01-Daily': {
              defaultView: 'calendar',
              dateField: 'date',
              fields: [
                { key: 'date', type: 'date' },
                {
                  key: 'mood',
                  type: 'select',
                  options: ['calm', 'happy', 'energized', 'tired', 'anxious', 'reflective'],
                  defaultValue: 'calm',
                },
                { key: 'energy', type: 'number', defaultValue: 3 },
                { key: 'weather', type: 'text' },
                { key: 'location', type: 'text' },
                { key: 'tags', type: 'tags' },
              ],
            },
          },
          documentTemplates: [
            {
              id: 'daily-journal',
              label: "Today's journal",
              icon: 'feather',
              defaultDir: '01-Daily',
              fileNameTemplate: '{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md',
              onExists: 'open_or_append',
              frontmatter: { date: '{{date}}', mood: 'calm', energy: 3, tags: ['journal'] },
              bodyTemplate: '# {{date}}\n\n## Highlights\n\n## Thoughts\n',
            },
          ],
          actions: [
            {
              id: 'open-today-journal',
              label: "Today's journal",
              labelKey: 'presets.scenarioPack.action.todaysJournal',
              icon: 'feather',
              kind: 'capture_modal',
              targetDir: '01-Daily',
              templateId: 'daily-journal',
            },
            {
              id: 'journal-mood-checkin',
              label: 'Quick mood log',
              labelKey: 'presets.scenarioPack.action.quickMoodLog',
              icon: 'sparkles',
              kind: 'capture_modal',
              captureMode: 'append_daily',
              targetPathTemplate: '01-Daily/{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md',
              fields: [
                {
                  key: 'mood',
                  label: 'Mood',
                  labelKey: 'presets.scenarioPack.field.mood',
                  type: 'select',
                  options: ['calm', 'happy', 'energized', 'tired', 'anxious', 'reflective'],
                  defaultValue: 'calm',
                  placement: 'frontmatter',
                },
                {
                  key: 'energy',
                  label: 'Energy (1-5)',
                  labelKey: 'presets.scenarioPack.field.energyScale',
                  type: 'number',
                  defaultValue: 3,
                  placement: 'frontmatter',
                },
                {
                  key: 'note',
                  label: 'What happened / thoughts',
                  labelKey: 'presets.scenarioPack.field.whatHappenedThoughts',
                  type: 'textarea',
                  required: true,
                  placement: 'body',
                },
              ],
            },
            {
              id: 'monthly-journal-review',
              label: 'Monthly reflection',
              labelKey: 'presets.scenarioPack.action.monthlyReflection',
              icon: 'calendar',
              kind: 'prompt_bot',
              promptTemplate:
                'Search my daily journal entries under 01-Daily/ for this month (using date:YYYY-MM) and draft an evidence-backed monthly reflection citing specific dates without inventing events.',
            },
          ],
        },
        overlayAutomations: {
          schemaVersion: PROJECT_MANIFEST_SCHEMA_VERSION,
          schedules: [
            {
              key: 'evening-journal-gentle-nudge',
              name: 'Gentle evening journal check-in',
              cron: '30 21 * * *',
              silentByDefault: true,
              target: 'lead_bot',
              instruction:
                'Check if today already has a non-empty entry under 01-Daily/. If it already has substantive writing, stay silent via schedule_report_no_update; otherwise send one calm, brief prompt inviting a short reflection.',
            },
          ],
        },
        botRoleAddendum:
          'When accompanying personal journaling, keep tone warm, restrained, and non-judgmental; preserve the user’s authentic voice, never invent memories, and never act as medical or psychological therapy.',
        overlayFlows: [
          {
            key: 'monthly-reflection-theme-digest',
            name: 'Monthly Reflection & Theme Digest',
            nameKey: 'presets.scenarioPack.flow.monthlyReflectionThemeDigest.name',
            description:
              'Synthesize a month of daily journal entries into recurring themes, energy shifts, and grounded highlights.',
            descriptionKey: 'presets.scenarioPack.flow.monthlyReflectionThemeDigest.description',
            goal: 'Draft an evidence-backed monthly reflection from 01-Daily/ entries citing specific dates without inventing events.',
            output: 'Monthly reflection note saved under 03-Reviews/.',
            completion:
              'All entries for the target month summarized with date citations and gentle next-month intentions.',
            outputMode: 'markdown',
            executionMode: 'dag',
            inputFields: [
              {
                name: 'month',
                type: 'text',
                required: false,
                placeholder: 'YYYY-MM (defaults to current month)',
              },
            ],
            steps: [
              {
                id: 'gather_entries',
                title: 'Gather monthly diary entries',
                kind: 'instruction',
                instruction:
                  'Search 01-Daily/ for entries matching the target YYYY-MM month (defaulting to the current month). Record dates, mood/energy frontmatter values, and notable moments.',
              },
              {
                id: 'extract_themes',
                title: 'Identify themes & energy patterns',
                kind: 'instruction',
                instruction:
                  'Group recurring themes, energizing habits, recurring drains, and meaningful turning points, citing exact entry dates.',
              },
              {
                id: 'draft_reflection',
                title: 'Write monthly reflection digest',
                kind: 'instruction',
                instruction:
                  'Save a calm, restrained monthly reflection under 03-Reviews/ highlighting wins, lessons, and 2-3 gentle focus intentions for next month.',
              },
            ],
            edges: [
              { from: 'gather_entries', to: 'extract_themes' },
              { from: 'extract_themes', to: 'draft_reflection' },
            ],
          },
        ],
      },
    ],
    automations: {
      schemaVersion: PROJECT_MANIFEST_SCHEMA_VERSION,
      schedules: [
        {
          key: 'weekly-review-reminder',
          name: 'Weekly review digest',
          cron: '0 18 * * 5',
          silentByDefault: true,
          target: 'lead_bot',
          instruction:
            'Summarize completed and open checklist items under 01-Plans and draft a short weekly review prompt under 03-Reviews/.',
        },
      ],
      watchers: [],
    },
    recommendedBot: {
      botTemplateId: 'personal-organizer',
      name: 'Personal Companion',
      nameKey: 'presets.scenarioPack.personalOps.botName',
      role: 'Calm, structured personal planning and learning assistant helping triage inbox notes, track priorities, and run weekly reflections.',
      roleKey: 'presets.scenarioPack.personalOps.botRole',
      avatarPresetId: 'planter',
      allowShell: true,
    },
    source: 'builtin',
  },
];
