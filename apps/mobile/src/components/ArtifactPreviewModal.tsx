import type { MobileLanguage } from '../i18n';
import { RichMessageContent } from './RichMessageContent';
import { SimpleMediaPreviewModal, type MobileArtifactPreviewPayload } from './rich-content/SimpleMediaPreviewModal';

export type { MobileArtifactPreviewPayload };

/**
 * Multi-format artifact preview modal supporting images/SVG, zero-egress HTML,
 * iOS PDF, rendered/source Markdown, syntax-highlighted code/JSON/CSV, and system share.
 */
export function ArtifactPreviewModal(props: {
  payload: MobileArtifactPreviewPayload | null;
  language: MobileLanguage;
  onClose: () => void;
}) {
  return (
    <SimpleMediaPreviewModal
      payload={props.payload}
      language={props.language}
      onClose={props.onClose}
      renderMarkdown={(text, language) => <RichMessageContent text={text} language={language} />}
    />
  );
}
