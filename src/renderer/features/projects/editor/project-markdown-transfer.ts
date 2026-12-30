import { type MarkdownTransferSelection, planMarkdownTransfer } from '@tidehand/composer-kit';
import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import { inspectMarkdownSelection } from '../../../../shared/markdown-selection';
import { invoke } from '../../../app/host';
import { toast } from '../../../ui/toast';

/** The host enforces exclusions before lookup. Never promote a history or filename-search hit to an exact match. */
export async function checkTransferPaths(projectId: string, paths: readonly string[], current: () => boolean) {
  const verified = new Set<string>();
  // Keep unusually large selections bounded and leave any remaining destinations unverified.
  const pending = paths.slice(0, 64);
  async function checkNext() {
    while (pending.length && current()) {
      const query = pending.shift()!;
      try {
        const result = await invoke<{ found: boolean; relPath?: string; source?: string }>('projects.files.resolve', {
          projectId,
          query,
        });
        if (result.found && result.source === 'project_exact' && result.relPath === query) verified.add(query);
      } catch {
        // Missing, denied and inaccessible destinations share the same non-disclosing fallback.
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, pending.length) }, checkNext));
  return verified;
}

export function transferWarnings(t: DesktopTranslate, concerns: MarkdownTransferSelection['unresolved']) {
  const labels = {
    anchor: 'desktop.projects.transferAnchor',
    partial: 'desktop.projects.transferPartial',
    definition: 'desktop.projects.transferDefinition',
    unverified: 'desktop.projects.transferUnverified',
    wiki: 'desktop.projects.transferWiki',
  } as const;
  return [...new Set(concerns.map(({ reason }) => t(labels[reason])))].join(' ');
}

export function warnAboutLiteralSnippet(t: DesktopTranslate, text: string, targetPath: string) {
  const selection = inspectMarkdownSelection(text);
  const plan = planMarkdownTransfer(undefined, targetPath, selection, { readablePaths: new Set() });
  if (plan.unresolved.length) toast.info(t('desktop.projects.transferSnippet'));
}
