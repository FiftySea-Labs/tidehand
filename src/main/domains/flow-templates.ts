import type { Data } from '../../shared/host';

export interface BuiltinFlowTemplate {
  id: string;
  category: 'dev' | 'office' | 'radar';
  name: string;
  nameZh: string;
  description: string;
  descriptionZh: string;
  goal: string;
  steps: Array<{ id: string; instruction: string; required: boolean; kind: 'instruction' }>;
  inputFields: Array<{
    name: string;
    type: 'text' | 'textarea' | 'select' | 'number' | 'boolean' | 'json' | 'file' | 'image' | 'directory';
    required: boolean;
    defaultValue?: unknown;
    placeholder?: string;
    options?: string[];
    multiple?: boolean;
  }>;
  output: string;
  outputMode: 'markdown' | 'json' | 'table';
  completion: string;
  silentWhenNoUpdate?: boolean;
  suggestedCron?: string;
}

/**
 * Curated local-first built-in Flow templates (workspace & public web deliverables only).
 */
export const BUILTIN_FLOW_TEMPLATES: readonly BuiltinFlowTemplate[] = [
  {
    id: 'code-risk-audit',
    category: 'dev',
    name: 'Code & Change Risk Audit',
    nameZh: '代码与改动风险预审',
    description: 'Review recent changes in a bound workspace directory and rank findings by severity.',
    descriptionZh: '检查指定目录或工作区的近期改动，按严重程度输出风险审查清单。',
    goal: 'Inspect target code files and produce an evidence-backed risk review table ordered by severity.',
    steps: [
      {
        id: 's1',
        instruction: 'Read the target files and focus area specified in inputs.',
        required: true,
        kind: 'instruction',
      },
      {
        id: 's2',
        instruction: 'Identify correctness, security, data-loss, and compatibility risks with file/line evidence.',
        required: true,
        kind: 'instruction',
      },
      {
        id: 's3',
        instruction: 'Return a structured JSON array of findings with severity, location, issue, and fix.',
        required: true,
        kind: 'instruction',
      },
    ],
    inputFields: [
      { name: 'targetDir', type: 'directory', required: false, placeholder: 'Select folder to inspect' },
      {
        name: 'focus',
        type: 'select',
        required: true,
        defaultValue: 'all',
        options: ['all', 'security', 'performance', 'correctness'],
      },
      { name: 'notes', type: 'textarea', required: false, placeholder: 'Optional PR diff or context' },
    ],
    output: 'JSON array of findings: [{ severity, location, issue, recommendation }]',
    outputMode: 'table',
    completion: 'Every finding cites concrete file evidence and actionable remediation.',
    silentWhenNoUpdate: false,
    suggestedCron: '0 10 * * 1-5',
  },
  {
    id: 'weekly-workspace-digest',
    category: 'office',
    name: 'Weekly Workspace Digest',
    nameZh: '工作目录周报草稿',
    description: 'Synthesize documents and notes in the workspace into a concise weekly update.',
    descriptionZh: '从工作区文档和记录提炼本周完成、进行中、下周计划与待协调事项。',
    goal: 'Summarize concrete progress from workspace documents into a crisp, ready-to-share weekly report.',
    steps: [
      {
        id: 's1',
        instruction: 'Review provided materials or authorized workspace files.',
        required: true,
        kind: 'instruction',
      },
      {
        id: 's2',
        instruction: 'Group real progress into Completed, In Progress, Next Week, and Blockers.',
        required: true,
        kind: 'instruction',
      },
    ],
    inputFields: [
      {
        name: 'audience',
        type: 'select',
        required: true,
        defaultValue: 'team',
        options: ['team', 'leadership', 'partner'],
      },
      { name: 'highlights', type: 'textarea', required: false, placeholder: 'Optional extra milestones to emphasize' },
      { name: 'includeRisks', type: 'boolean', required: false, defaultValue: true },
    ],
    output: 'Concise Markdown weekly digest with cited source files',
    outputMode: 'markdown',
    completion: 'Contains structured sections backed by real evidence with placeholders where info is missing.',
    silentWhenNoUpdate: false,
    suggestedCron: '0 16 * * 5',
  },
  {
    id: 'docs-freshness-audit',
    category: 'office',
    name: 'Docs Freshness Check',
    nameZh: '文档保鲜体检',
    description: 'Scan workspace documentation for stale dates, broken assumptions, or contradictions.',
    descriptionZh: '定期体检工作区文档，识别过期日期、矛盾描述和待归档条目。',
    goal: 'Audit documentation files and flag outdated or contradictory sections with suggested edits.',
    steps: [
      {
        id: 's1',
        instruction: 'Inspect documentation files in the workspace or target directory.',
        required: true,
        kind: 'instruction',
      },
      {
        id: 's2',
        instruction: 'List stale or conflicting entries categorized as Update, Merge, or Archive.',
        required: true,
        kind: 'instruction',
      },
    ],
    inputFields: [
      { name: 'docsDir', type: 'directory', required: false },
      { name: 'maxItems', type: 'number', required: false, defaultValue: 20 },
    ],
    output: 'JSON array of documentation issues: [{ file, action, reason }]',
    outputMode: 'table',
    completion: 'All flagged items include file path, category, and rationale; report no-update if clean.',
    silentWhenNoUpdate: true,
    suggestedCron: '0 10 1 * *',
  },
  {
    id: 'topic-intelligence-radar',
    category: 'radar',
    name: 'Topic Intelligence Radar',
    nameZh: '主题动态雷达',
    description:
      'Track key updates around a chosen topic and deliver an opinionated digest only when meaningful news appears.',
    descriptionZh: '追踪关注主题的最新实质进展，输出带观点的结构化摘要，无实质更新时静默跳过。',
    goal: 'Collect substantive recent developments on the configured topic and explain why each matters.',
    steps: [
      {
        id: 's1',
        instruction: 'Gather substantive updates on the given topic from provided sources or authorized tools.',
        required: true,
        kind: 'instruction',
      },
      {
        id: 's2',
        instruction: 'Filter out noise and summarize each update with source and impact.',
        required: true,
        kind: 'instruction',
      },
    ],
    inputFields: [
      { name: 'topic', type: 'text', required: true, placeholder: 'e.g. SolidJS, Electron, AI Agents' },
      { name: 'depth', type: 'select', required: false, defaultValue: 'brief', options: ['brief', 'detailed'] },
      { name: 'referenceFile', type: 'file', required: false },
    ],
    output: 'Structured digest with title, source, and why-it-matters commentary',
    outputMode: 'markdown',
    completion: 'Each item is grounded with a source; calls flow_report_no_update if nothing substantive changed.',
    silentWhenNoUpdate: true,
    suggestedCron: '0 9 * * 1-5',
  },
];

function extractBalancedJson(source: string, openChar: '{' | '[', closeChar: '}' | ']'): string | undefined {
  const start = source.indexOf(openChar);
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < source.length; index++) {
    const ch = source[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  return undefined;
}

/**
 * Tolerant JSON extractor (strips markdown code fences and locates balanced JSON object/array).
 * Never throws; returns `undefined` when output is plain prose so UI degrades gracefully to Markdown.
 */
export function extractStructuredJson(raw: string): unknown | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const fencedMatch = /```(?:json|JSON)?\s*\n([\s\S]*?)\n```/.exec(trimmed);
  const candidates: string[] = [];
  if (fencedMatch?.[1]) candidates.push(fencedMatch[1].trim());
  candidates.push(trimmed);

  const firstObj = trimmed.indexOf('{');
  const firstArr = trimmed.indexOf('[');
  if (firstArr >= 0 && (firstObj < 0 || firstArr < firstObj)) {
    const arr = extractBalancedJson(trimmed, '[', ']');
    if (arr) candidates.push(arr);
  } else if (firstObj >= 0) {
    const obj = extractBalancedJson(trimmed, '{', '}');
    if (obj) candidates.push(obj);
  }

  for (const candidate of candidates) {
    if (!candidate.startsWith('{') && !candidate.startsWith('[')) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed !== null && typeof parsed === 'object') return parsed as Data | unknown[];
    } catch {
      // Try next candidate.
    }
  }
  return undefined;
}
