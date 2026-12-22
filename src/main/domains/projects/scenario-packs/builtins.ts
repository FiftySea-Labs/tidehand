import { PROJECT_MANIFEST_SCHEMA_VERSION } from '../../../../shared/projects';
import { SCENARIO_PACK_SCHEMA_VERSION, type ScenarioPackManifestV1 } from '../../../../shared/scenario-packs';
import { BUILTIN_KNOWLEDGE_SCENARIO_PACKS } from './builtins-knowledge';

const INVESTING_PROJECT_MD = [
  '# Investment Research Project',
  '',
  '## Workspace Structure',
  '- `00-Inbox/`: Quick captures, clipped links, screenshots, and raw ideas.',
  '- `01-Briefings/`: Daily pre-market and post-market digests.',
  '- `02-Targets/`: One thesis note per ticker with YAML frontmatter (`title`, `rating`, `position`, `updated`).',
  '- `04-Research/`: Original earnings releases and broker PDFs (AI read-only; write sibling `*.notes.md` with `[p.N]` anchors).',
  '- `05-Journal/`: Trade ledger (`trades.csv`) and periodic decision reviews.',
  '',
  '## Research & Discipline Guidelines',
  '- Always separate verified facts (with file path and `[p.N]` citations) from assumptions and market sentiment.',
  '- Never fabricate quotes, financial metrics, or filing dates; state clearly when fresh market data is needed.',
  '- Never mutate original source PDFs inside `04-Research/`; persist structured summaries in sibling `*.notes.md` files.',
  '',
  '<!-- tidehand:user-rules-start -->',
  '## Your own rules',
  '- Add your position sizing limits, stop-loss discipline, and preferred valuation framework here.',
  '<!-- tidehand:user-rules-end -->',
  '',
].join('\n');

const MAKER_PROJECT_MD = [
  '# Hardware & 3D Printing Project',
  '',
  '## Workspace Structure',
  '- `00-Inbox/`: Workbench photos (solder joints, SMD markings, first-layer checks) and quick ideas.',
  '- `01-Datasheets/`: Original MCU, sensor, and IC PDFs (AI read-only; write sibling `*.notes.md` with `[p.N]` pinout/spec anchors).',
  '- `02-PCB/`: Schematics, PCB layouts (`.kicad_sch`, `.kicad_pcb`), Gerbers, and board revision notes.',
  '- `03-CAD/`: Parametric CAD scripts (`.scad`, CadQuery `.py`), `.stl`/`.3mf`/`.step` exports, and sliced `.gcode`.',
  '- `04-Firmware/`: MCU source code (`.c`, `.cpp`, `.h`, `.ino`, `platformio.ini`) and bring-up notes.',
  '- `05-BOM-Logs/`: Bill of Materials (`bom.csv`), sourcing notes, and 3D print tuning logs.',
  '',
  '## Engineering & Safety Guidelines',
  '- Always cite exact datasheet pages (`[p.N]`) when referencing pinouts, absolute maximum ratings, or power budgets.',
  '- Never mutate original files inside `01-Datasheets/`; write pinout summaries and errata in sibling `*.notes.md` files.',
  '- Double-check voltage domains (3.3V vs 5V), clearance tolerances (0.2-0.3mm FDM fit), and thermal margins before fabrication.',
  '',
  '<!-- tidehand:user-rules-start -->',
  '## Your own rules',
  '- Add your fab house rules (trace/space, via size), preferred printer profiles, and filament notes here.',
  '<!-- tidehand:user-rules-end -->',
  '',
].join('\n');

const SOFTWARE_PROJECT_MD = [
  '# Software Engineering Project',
  '',
  '## Workspace Structure',
  '- `docs/`: Architecture specs, ADRs, incident retrospectives, and release checklists.',
  '',
  '## Engineering Guidelines',
  '- Read relevant design documents and existing tests before proposing changes.',
  '- Keep diffs focused, verify with automated checks, and summarize root causes clearly.',
  '',
  '<!-- tidehand:user-rules-start -->',
  '## Your own rules',
  '- Add repository conventions, test commands, and review checklists here.',
  '<!-- tidehand:user-rules-end -->',
  '',
].join('\n');

const BUILTIN_PACK_LIST: ScenarioPackManifestV1[] = [
  {
    schemaVersion: SCENARIO_PACK_SCHEMA_VERSION,
    id: 'blank',
    version: 1,
    category: 'general',
    name: 'Blank folder',
    nameKey: 'presets.scenarioPack.blank.name',
    description: 'Bind any existing local folder with zero directory scaffolding.',
    descriptionKey: 'presets.scenarioPack.blank.description',
    icon: 'folder',
    color: 'coral',
    scaffold: {
      directories: [],
      immutableDirs: [],
      actions: [],
    },
    source: 'builtin',
  },
  {
    schemaVersion: SCENARIO_PACK_SCHEMA_VERSION,
    id: 'investing-v1',
    version: 1,
    category: 'investing',
    name: 'Investment Research',
    nameKey: 'presets.scenarioPack.investing.name',
    description:
      'Structured investment research folder with thesis tracking, AI-protected 04-Research PDF vault, trade journal CSV, quick actions, and approval-gated automations.',
    descriptionKey: 'presets.scenarioPack.investing.description',
    icon: 'chart',
    color: 'sage',
    scaffold: {
      directories: ['00-Inbox', '01-Briefings', '02-Targets', '04-Research', '05-Journal'],
      immutableDirs: ['04-Research'],
      inboxDir: '00-Inbox',
      assetsDir: 'assets',
      instructionsMarkdown: INVESTING_PROJECT_MD,
      seedFiles: [
        {
          relPath: '05-Journal/trades.csv',
          content: 'Date,Ticker,Side,Qty,Price,Currency,ThesisRef,Notes\n',
        },
      ],
      propertySchemas: {
        '02-Targets': {
          fields: [
            { key: 'ticker', type: 'text' },
            {
              key: 'status',
              type: 'select',
              options: ['tracking', 'watching', 'holding', 'closed'],
              defaultValue: 'tracking',
            },
            { key: 'rating', type: 'select', options: ['high', 'medium', 'watch', 'pass'], defaultValue: 'watch' },
            { key: 'position', type: 'text' },
            { key: 'tags', type: 'tags' },
            { key: 'updated', type: 'date', autoTouchOnSave: true },
          ],
        },
      },
      actions: [
        {
          id: 'capture-inbox',
          label: 'Capture note',
          labelKey: 'presets.scenarioPack.action.captureNote',
          icon: 'plus',
          kind: 'capture_modal',
          targetDir: '00-Inbox',
        },
        {
          id: 'premarket-scan',
          label: 'Pre-market scan',
          labelKey: 'presets.scenarioPack.action.premarketScan',
          icon: 'sparkles',
          kind: 'prompt_bot',
          promptTemplate:
            'Review 01-Briefings and active theses in 02-Targets, highlight material overnight moves or thesis catalysts, and summarize actionable focus items.',
        },
        {
          id: 'digest-research-pdf',
          label: 'Digest research PDF',
          labelKey: 'presets.scenarioPack.action.digestResearchPdf',
          icon: 'filePdf',
          kind: 'prompt_bot',
          promptTemplate:
            'Inspect the latest PDF under 04-Research and create or update its sibling *.notes.md with [p.N] page anchors and thesis impact.',
        },
        {
          id: 'log-trade-journal',
          label: 'Log trade review',
          labelKey: 'presets.scenarioPack.action.logTradeReview',
          icon: 'fileSheet',
          kind: 'prompt_bot',
          promptTemplate:
            'Review my latest entry in 05-Journal/trades.csv against my thesis discipline and ask clarifying questions before appending a concise post-trade note.',
        },
      ],
    },
    automations: {
      schemaVersion: PROJECT_MANIFEST_SCHEMA_VERSION,
      schedules: [
        {
          key: 'premarket-watchlist-brief',
          name: 'Pre-market watchlist brief',
          cron: '15 8 * * 1-5',
          silentByDefault: true,
          target: 'lead_bot',
          instruction:
            'Check active tickers in 02-Targets for overnight news, earnings releases, or material price moves. Stay silent if nothing material occurred; otherwise append a concise digest to 01-Briefings/.',
        },
      ],
      watchers: [
        {
          key: 'research-pdf-companion-notes',
          name: 'Auto-summarize new research PDFs',
          kind: 'file_added',
          relativePath: '04-Research',
          glob: '**/*.pdf',
          cooldownSeconds: 180,
          silentByDefault: false,
          instruction:
            'A new PDF arrived in 04-Research. Extract key financial figures, guidance changes, and risks into a sibling *.notes.md file with [p.N] page references without modifying the original PDF.',
        },
      ],
    },
    recommendedBot: {
      botTemplateId: 'research-writer',
      name: 'Research Analyst',
      nameKey: 'presets.scenarioPack.investing.botName',
      role: 'Discipline-first investment research assistant. Separate verified filing facts with [p.N] citations from assumptions, maintain thesis notes under 02-Targets, and never mutate original PDFs in 04-Research.',
      roleKey: 'presets.scenarioPack.investing.botRole',
      avatarPresetId: 'telescope',
      allowShell: true,
      allowWebSearch: true,
    },
    recommendedPlugins: [
      {
        id: 'mcp-market-data',
        kind: 'mcp',
        name: 'Market & Filings Data MCP',
        reason: 'Fetch real-time quotes, financials, and filings directly inside research turns.',
        optional: true,
      },
    ],
    source: 'builtin',
  },
  {
    schemaVersion: SCENARIO_PACK_SCHEMA_VERSION,
    id: 'maker-hardware-v1',
    version: 1,
    category: 'hardware',
    name: 'Hardware & 3D Printing',
    nameKey: 'presets.scenarioPack.makerHardware.name',
    description:
      'Electronics, PCB, firmware, and 3D printing workspace with protected datasheets, BOM table, print tuning logs, and workbench capture.',
    descriptionKey: 'presets.scenarioPack.makerHardware.description',
    icon: 'cpu',
    color: 'amber',
    scaffold: {
      directories: ['00-Inbox', '01-Datasheets', '02-PCB', '03-CAD', '04-Firmware', '05-BOM-Logs'],
      immutableDirs: ['01-Datasheets'],
      inboxDir: '00-Inbox',
      assetsDir: 'assets',
      instructionsMarkdown: MAKER_PROJECT_MD,
      seedFiles: [
        {
          relPath: '05-BOM-Logs/bom.csv',
          content: 'Designator,Part,Value,Footprint,SupplierPN,Qty,UnitPrice,Notes\n',
        },
      ],
      propertySchemas: {
        '05-BOM-Logs': {
          fields: [
            {
              key: 'filament',
              type: 'select',
              options: ['PLA', 'PETG', 'ABS', 'ASA', 'TPU', 'Resin'],
              defaultValue: 'PLA',
            },
            { key: 'nozzleTemp', type: 'number' },
            { key: 'bedTemp', type: 'number' },
            { key: 'layerHeight', type: 'number' },
            { key: 'toleranceMm', type: 'number' },
            {
              key: 'result',
              type: 'select',
              options: ['Pass', 'Warping', 'Stringing', 'LayerShift', 'FitIssue'],
              defaultValue: 'Pass',
            },
            { key: 'updated', type: 'date', autoTouchOnSave: true },
          ],
        },
        '02-PCB': {
          fields: [
            { key: 'rev', type: 'text' },
            { key: 'layers', type: 'number', defaultValue: 2 },
            {
              key: 'status',
              type: 'select',
              options: ['Design', 'DRC-Checked', 'Ordered', 'BringUp', 'Verified'],
              defaultValue: 'Design',
            },
            { key: 'updated', type: 'date', autoTouchOnSave: true },
          ],
        },
      },
      actions: [
        {
          id: 'capture-workbench',
          label: 'Capture bench note',
          labelKey: 'presets.scenarioPack.action.captureBenchNote',
          icon: 'plus',
          kind: 'capture_modal',
          targetDir: '00-Inbox',
        },
        {
          id: 'digest-datasheet',
          label: 'Extract pinout & specs',
          labelKey: 'presets.scenarioPack.action.extractPinoutSpecs',
          icon: 'filePdf',
          kind: 'prompt_bot',
          promptTemplate:
            'Inspect the latest PDF under 01-Datasheets (using renderPages for pinout diagrams and application circuits) and create or update its sibling *.notes.md with [p.N] citations.',
        },
        {
          id: 'review-bom',
          label: 'Audit BOM & sourcing',
          labelKey: 'presets.scenarioPack.action.auditBomSourcing',
          icon: 'fileSheet',
          kind: 'prompt_bot',
          promptTemplate:
            'Review 05-BOM-Logs/bom.csv for missing footprints, voltage/package mismatches, single-source risks, and summarize estimated unit cost.',
        },
        {
          id: 'log-print-test',
          label: 'Log 3D print tuning',
          labelKey: 'presets.scenarioPack.action.logPrintTuning',
          icon: 'sparkles',
          kind: 'prompt_bot',
          promptTemplate:
            'Ask me about my latest 3D print result (material, temperatures, fit tolerance, any defects) and save a structured print tuning record under 05-BOM-Logs/.',
        },
      ],
    },
    automations: {
      schemaVersion: PROJECT_MANIFEST_SCHEMA_VERSION,
      schedules: [],
      watchers: [
        {
          key: 'datasheet-companion-notes',
          name: 'Auto-summarize new component datasheets',
          kind: 'file_added',
          relativePath: '01-Datasheets',
          glob: '**/*.pdf',
          cooldownSeconds: 180,
          silentByDefault: false,
          instruction:
            'A new datasheet arrived in 01-Datasheets. Extract pinout summary, operating voltage/current limits, bus interfaces, and typical application notes into a sibling *.notes.md file with [p.N] citations without modifying the PDF.',
        },
      ],
    },
    recommendedBot: {
      botTemplateId: 'code-craft',
      name: 'Hardware Lab Partner',
      nameKey: 'presets.scenarioPack.makerHardware.botName',
      role: 'Practical electronics, PCB, embedded firmware, and 3D printing engineer. Cite datasheet [p.N] pages for pinouts and limits, check clearances and voltage domains carefully, and help generate parametric CAD (OpenSCAD/CadQuery) and firmware.',
      roleKey: 'presets.scenarioPack.makerHardware.botRole',
      avatarPresetId: 'pocket-bot',
      allowShell: true,
      allowWebSearch: true,
    },
    recommendedPlugins: [
      {
        id: 'tidehand.viewer.3d-mesh',
        kind: 'viewer',
        name: '3D Mesh Viewer (STL / OBJ)',
        reason: 'Inspect 3D models offline with bounding-box dimensions.',
        optional: true,
      },
      {
        id: 'tidehand.viewer.eda-kicad',
        kind: 'viewer',
        name: 'KiCad & Gerber Viewer',
        reason: 'Inspect PCB copper layers, schematics, and Gerbers offline.',
        optional: true,
      },
      {
        id: 'tidehand.extractor.cad-eda',
        kind: 'extractor',
        name: 'CAD & EDA Metadata Extractor',
        reason: 'Index STL dimensions, G-code slicer metrics, and KiCad board summaries.',
        optional: true,
      },
      {
        id: 'tidehand.mcp.3d-printer',
        kind: 'mcp',
        name: '3D Printer LAN Bridge (Moonraker / OctoPrint)',
        reason: 'Monitor print progress and webcam snapshots with approval-gated controls.',
        optional: true,
      },
      {
        id: 'tidehand.mcp.hardware-bench',
        kind: 'mcp',
        name: 'Hardware Bench & Serial/CAD Bridge',
        reason: 'List USB serial ports and invoke local CAD/EDA CLIs without Full Access shell.',
        optional: true,
      },
    ],
    requiresLanGuidance: true,
    source: 'builtin',
  },
  {
    schemaVersion: SCENARIO_PACK_SCHEMA_VERSION,
    id: 'software-engineering-v1',
    version: 1,
    category: 'software',
    name: 'Software Engineering',
    nameKey: 'presets.scenarioPack.softwareEngineering.name',
    description:
      'Non-intrusive Git repository workspace with docs tracking, architecture reviews, and code-focused assistant defaults.',
    descriptionKey: 'presets.scenarioPack.softwareEngineering.description',
    icon: 'layers',
    color: 'cobalt',
    scaffold: {
      directories: ['docs'],
      immutableDirs: [],
      assetsDir: 'assets',
      instructionsMarkdown: SOFTWARE_PROJECT_MD,
      actions: [
        {
          id: 'draft-design-doc',
          label: 'Draft design spec',
          labelKey: 'presets.scenarioPack.action.draftDesignSpec',
          icon: 'feather',
          kind: 'prompt_bot',
          promptTemplate:
            'Help me draft a concise technical design document under docs/ covering requirements, module contracts, failure handling, and acceptance criteria.',
        },
        {
          id: 'review-recent-changes',
          label: 'Review recent diff',
          labelKey: 'presets.scenarioPack.action.reviewRecentDiff',
          icon: 'sparkles',
          kind: 'prompt_bot',
          promptTemplate:
            'Inspect recent uncommitted or branch changes in this workspace and review for correctness, edge cases, security boundaries, and test coverage.',
        },
        {
          id: 'triage-bug',
          label: 'Diagnose issue',
          labelKey: 'presets.scenarioPack.action.diagnoseIssue',
          icon: 'plus',
          kind: 'prompt_bot',
          promptTemplate:
            'Help me reproduce and isolate a bug in this repository. Ask for symptoms/logs first, then trace root cause before editing.',
        },
      ],
    },
    recommendedBot: {
      botTemplateId: 'code-craft',
      name: 'Engineering Partner',
      nameKey: 'presets.scenarioPack.softwareEngineering.botName',
      role: 'Staff software engineer focused on clean modular abstractions, root-cause debugging, security invariants, and deterministic automated tests.',
      roleKey: 'presets.scenarioPack.softwareEngineering.botRole',
      avatarPresetId: 'pocket-bot',
      allowShell: true,
    },
    source: 'builtin',
  },
  ...BUILTIN_KNOWLEDGE_SCENARIO_PACKS,
];

export const BUILTIN_SCENARIO_PACKS: readonly ScenarioPackManifestV1[] = Object.freeze(BUILTIN_PACK_LIST);
