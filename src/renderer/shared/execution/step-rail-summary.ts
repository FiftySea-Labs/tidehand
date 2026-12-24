import type { RunStep } from '../../../shared/host';

export type SettledStepCategory = 'read' | 'edit' | 'shell' | 'web';

export interface SettledStepCategoryCount {
  category: SettledStepCategory;
  count: number;
}

function classifyText(text: string): SettledStepCategory | 'other' {
  const normalized = text
    .toLowerCase()
    .replace(/[_./-]+/g, ' ')
    .trim();
  if (!normalized) return 'other';
  if (/\b(web|fetch|browse|http|url)\b/.test(normalized)) return 'web';
  if (/\b(shell|bash|exec|terminal|command|cmd)\b/.test(normalized)) return 'shell';
  if (/\b(write|edit|patch|create|delete|save|apply)\b/.test(normalized)) return 'edit';
  if (/\b(read|grep|glob|find|list|search|inspect|stat|view)\b/.test(normalized)) return 'read';
  return 'other';
}

function classifyStep(step: RunStep): SettledStepCategory | 'other' {
  // Classify authoritative tool name first so filenames in `label` (e.g. `shell-tool.ts`)
  // never hijack read-only steps into shell/edit categories.
  const byName = classifyText(step.name ?? '');
  if (byName !== 'other') return byName;
  return classifyText(step.label ?? '');
}

const CATEGORY_ORDER: readonly SettledStepCategory[] = ['read', 'edit', 'shell', 'web'];

/**
 * Classifies and aggregates recognized tool categories from settled run steps
 * so the collapsed step rail can display a concise localized semantic hint.
 */
export function summarizeSettledStepCategories(steps: readonly RunStep[]): SettledStepCategoryCount[] {
  if (steps.length === 0) return [];
  const counts = new Map<SettledStepCategory, number>();
  for (const step of steps) {
    const cat = classifyStep(step);
    if (cat === 'other') continue;
    counts.set(cat, (counts.get(cat) ?? 0) + 1);
  }
  const result: SettledStepCategoryCount[] = [];
  for (const category of CATEGORY_ORDER) {
    const count = counts.get(category);
    if (count) result.push({ category, count });
  }
  return result.slice(0, 3);
}
