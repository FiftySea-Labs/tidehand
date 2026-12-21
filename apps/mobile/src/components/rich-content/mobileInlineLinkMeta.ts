import type { ClassifiedInlineLink, InlineLinkKind } from '@tidehand/composer-kit';
import type { MobileTheme } from '../../theme/tokens';
import type { ReiconName } from '../Reicon';
import {
  fileVisualMobileColor,
  fileVisualToMobileIcon,
  githubSubkindToMobileIcon,
  webBrandMobileColor,
} from '../WebBrandIcon';

export function mobileInlineLinkIcon(classified: ClassifiedInlineLink): ReiconName {
  if (classified.githubSubkind) {
    return githubSubkindToMobileIcon(classified.githubSubkind, classified.fileVisualKind);
  }
  if (classified.fileVisualKind) {
    return fileVisualToMobileIcon(classified.fileVisualKind);
  }
  switch (classified.kind) {
    case 'github_pr':
      return 'gitPullRequest';
    case 'github_issue':
      return 'circleDot';
    case 'code_file':
      return 'fileCode';
    case 'doc_file':
      return 'fileText';
    case 'pdf_file':
      return 'filePdf';
    case 'folder':
      return 'folder';
    case 'flow_entity':
      return 'flows';
    case 'mail':
      return 'mail';
    default:
      return 'globe';
  }
}

export function mobileInlineLinkIconColor(classified: ClassifiedInlineLink, theme: MobileTheme): string {
  if (classified.kind === 'github_pr') return theme.colors.success;
  if (classified.kind === 'github_issue') return theme.colors.info;
  if (classified.kind === 'flow_entity') return theme.colors.accent;
  if (classified.fileVisualKind) return fileVisualMobileColor(classified.fileVisualKind, theme);
  if (classified.kind === 'pdf_file') return theme.colors.danger;
  if (classified.webBrand) return webBrandMobileColor(classified.webBrand, theme);
  return theme.colors.muted;
}

export function isMonoLinkKind(kind: InlineLinkKind): boolean {
  return kind === 'code_file' || kind === 'doc_file' || kind === 'pdf_file' || kind === 'folder';
}
