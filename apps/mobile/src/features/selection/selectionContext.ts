import { createContext } from 'react';
import type { SelectableMenuActionSpec } from 'tidehand-selectable-text';

export interface MobileInlineSelectionContextValue {
  /** Custom OS menu actions injected on iOS UITextView and Android ActionMode. */
  menuActions: readonly SelectableMenuActionSpec[];
  /** Invoked when the user picks a custom menu action on a partial selection inside a message row. */
  onSelectionAction: (actionId: string, selectedText: string) => void;
}

/**
 * Scoped per settled message row so `RichMessageContent`, `HighlightedCodeText`,
 * and `MobileMentionText` can forward native in-place selection actions (`quote`,
 * `side_question`, `share`) back to the owning chat screen without deep prop drilling.
 */
export const MobileInlineSelectionContext = createContext<MobileInlineSelectionContextValue | null>(null);
