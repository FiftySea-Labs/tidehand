import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  PROJECT_DEFAULT_INSTRUCTIONS_FILE,
  PROJECT_MANIFEST_SCHEMA_VERSION,
  type ProjectAutomationsManifestV1,
  type ProjectManifestV1,
  type ProjectQuickAction,
} from '../../../shared/projects';
import {
  readProjectAutomations,
  readProjectManifest,
  resolveInstructionsFileName,
  writeFileAtomicChecked,
  writeProjectAutomations,
  writeProjectManifest,
} from './manifest';

export interface ProjectTemplateSummary {
  id: 'blank' | 'investing-v1';
  version: number;
  name: string;
  description: string;
  defaultImmutableDirs: string[];
  defaultInboxDir?: string;
  actions: ProjectQuickAction[];
}

const INVESTING_ACTIONS: ProjectQuickAction[] = [
  {
    id: 'capture-inbox',
    label: 'Capture note',
    icon: 'plus',
    kind: 'capture_modal',
    targetDir: '00-Inbox',
  },
  {
    id: 'premarket-scan',
    label: 'Pre-market scan',
    icon: 'sparkles',
    kind: 'prompt_bot',
    promptTemplate:
      'Review 01-Briefings and active theses in 02-Targets, highlight material overnight moves or thesis catalysts, and summarize actionable focus items.',
  },
  {
    id: 'digest-research-pdf',
    label: 'Digest research PDF',
    icon: 'filePdf',
    kind: 'prompt_bot',
    promptTemplate:
      'Inspect the latest PDF under 04-Research and create or update its sibling *.notes.md with [p.N] page anchors and thesis impact.',
  },
  {
    id: 'log-trade-journal',
    label: 'Log trade review',
    icon: 'fileSheet',
    kind: 'prompt_bot',
    promptTemplate:
      'Review my latest entry in 05-Journal/trades.csv against my thesis discipline and ask clarifying questions before appending a concise post-trade note.',
  },
];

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

const INVESTING_TRADES_CSV = 'Date,Ticker,Side,Qty,Price,Currency,ThesisRef,Notes\n';

const INVESTING_AUTOMATIONS_SEED: ProjectAutomationsManifestV1 = {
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
};

const TEMPLATES: readonly ProjectTemplateSummary[] = [
  {
    id: 'blank',
    version: 1,
    name: 'Blank folder',
    description: 'Bind any existing local folder with zero directory scaffolding.',
    defaultImmutableDirs: [],
    actions: [],
  },
  {
    id: 'investing-v1',
    version: 1,
    name: 'Investment Research',
    description:
      'Structured investment research folder with thesis tracking, AI-protected 04-Research PDF vault, trade journal CSV, quick actions, and approval-gated automations.',
    defaultImmutableDirs: ['04-Research'],
    defaultInboxDir: '00-Inbox',
    actions: INVESTING_ACTIONS,
  },
];

export function listProjectTemplates(): ProjectTemplateSummary[] {
  return TEMPLATES.map((tpl) => ({
    ...tpl,
    defaultImmutableDirs: [...tpl.defaultImmutableDirs],
    actions: tpl.actions.map((a) => ({ ...a })),
  }));
}

/**
 * Non-destructively scaffolds a selected Project template into `rootPath`.
 * Never overwrites pre-existing user files or manifests; automations written from
 * templates start strictly in `pending_consent` until explicitly approved by the owner.
 */
export function scaffoldProjectTemplate(params: {
  rootPath: string;
  templateId?: string;
  projectName: string;
  icon?: string;
  color?: string;
  immutableDirs?: string[];
}): { templateVersion?: number; createdFiles: string[]; createdDirs: string[] } {
  const createdFiles: string[] = [];
  const createdDirs: string[] = [];
  const existingManifest = readProjectManifest(params.rootPath);

  if (params.templateId !== 'investing-v1') {
    if (!existingManifest.exists) {
      const instructionsFile = resolveInstructionsFileName(params.rootPath);
      const manifestData: Omit<ProjectManifestV1, 'schemaVersion'> = {
        name: params.projectName,
        ...(params.icon ? { icon: params.icon } : {}),
        ...(params.color ? { color: params.color } : {}),
        instructionsFile,
        ...(params.immutableDirs && params.immutableDirs.length > 0 ? { immutableDirs: params.immutableDirs } : {}),
      };
      writeProjectManifest(params.rootPath, manifestData);
      createdFiles.push('.tidehand/project.json');
    }
    return { createdFiles, createdDirs };
  }

  const dirs = ['00-Inbox', '01-Briefings', '02-Targets', '04-Research', '05-Journal'];
  for (const rel of dirs) {
    const abs = join(params.rootPath, rel);
    if (!existsSync(abs)) {
      mkdirSync(abs, { recursive: true });
      createdDirs.push(rel);
    }
  }

  const instructionsFile = resolveInstructionsFileName(params.rootPath);
  const instructionsAbs = join(params.rootPath, instructionsFile);
  if (!existsSync(instructionsAbs) && instructionsFile === PROJECT_DEFAULT_INSTRUCTIONS_FILE) {
    writeFileAtomicChecked(instructionsAbs, INVESTING_PROJECT_MD);
    createdFiles.push(instructionsFile);
  }

  const tradesAbs = join(params.rootPath, '05-Journal', 'trades.csv');
  if (!existsSync(tradesAbs)) {
    writeFileAtomicChecked(tradesAbs, INVESTING_TRADES_CSV);
    createdFiles.push('05-Journal/trades.csv');
  }

  const mergedImmutable = [...new Set(['04-Research', ...(params.immutableDirs ?? [])])];
  if (!existingManifest.exists) {
    writeProjectManifest(params.rootPath, {
      name: params.projectName,
      ...(params.icon ? { icon: params.icon } : {}),
      ...(params.color ? { color: params.color } : {}),
      templateId: 'investing-v1',
      templateVersion: 1,
      instructionsFile,
      inboxDir: '00-Inbox',
      assetsDir: 'assets',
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
      immutableDirs: mergedImmutable,
      actions: INVESTING_ACTIONS,
    });
    createdFiles.push('.tidehand/project.json');
  } else if (
    existingManifest.data &&
    !existingManifest.corruptError &&
    !existingManifest.readOnlyHigherVersion &&
    (!existingManifest.data.immutableDirs || existingManifest.data.immutableDirs.length === 0)
  ) {
    writeProjectManifest(
      params.rootPath,
      {
        ...existingManifest.data,
        immutableDirs: mergedImmutable,
      },
      existingManifest.sha256,
    );
  }

  const existingAutos = readProjectAutomations(params.rootPath);
  if (!existingAutos.exists) {
    writeProjectAutomations(params.rootPath, INVESTING_AUTOMATIONS_SEED);
    createdFiles.push('.tidehand/automations.json');
  }

  return { templateVersion: 1, createdFiles, createdDirs };
}
