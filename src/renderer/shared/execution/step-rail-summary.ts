import type { RunStep } from '../../../shared/host';

export type SettledStepCategory = 'read' | 'edit' | 'shell' | 'web';

export interface SettledStepCategoryCount {
  category: SettledStepCategory;
  count: number;
}

function classifyStep(step: RunStep): SettledStepCategory | 'other' {
  const raw = `${step.name ?? ''} ${step.label ?? ''}`.toLowerCase().replace(/[_./-]+/g, ' ');
  if (/\b(shell|bash|exec|terminal|command|cmd)\b/.test(raw)) return 'shell';
  if (/\b(write|edit|patch|create|delete|save|apply)\b/.test(raw)) return 'edit';
  if (/\b(read|grep|glob|find|list|search|inspect|stat|view)\b/.test(raw)) return 'read';
  if (/\b(web|fetch|browse|http|url)\b/.test(raw)) return 'web';
  return 'other';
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
