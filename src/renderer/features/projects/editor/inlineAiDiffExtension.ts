import { StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, WidgetType } from '@codemirror/view';

export interface InlineAiDiffPayload {
  from: number;
  to: number;
  originalText: string;
  proposedText: string;
  loading?: boolean;
  error?: string;
}

export const setInlineAiDiffEffect = StateEffect.define<InlineAiDiffPayload | null>();

export interface InlineAiDiffLabels {
  rewriting?: string;
  accept?: string;
  retry?: string;
  discard?: string;
}

export interface InlineAiDiffActions {
  onAccept: (payload: InlineAiDiffPayload) => void;
  onReject: () => void;
  onRetry: () => void;
  labels?: InlineAiDiffLabels;
}

class InlineAiSuggestionWidget extends WidgetType {
  constructor(
    readonly payload: InlineAiDiffPayload,
    readonly actions: InlineAiDiffActions,
  ) {
    super();
  }

  override eq(other: InlineAiSuggestionWidget): boolean {
    return (
      this.payload.from === other.payload.from &&
      this.payload.to === other.payload.to &&
      this.payload.proposedText === other.payload.proposedText &&
      this.payload.loading === other.payload.loading &&
      this.payload.error === other.payload.error
    );
  }

  override toDOM(): HTMLElement {
    const card = document.createElement('div');
    card.className = 'cm-ai-diff-card';

    const body = document.createElement('div');
    body.className = 'cm-ai-diff-body';
    if (this.payload.loading) {
      body.classList.add('is-loading');
      body.textContent = this.payload.proposedText || this.actions.labels?.rewriting || 'Rewriting selection…';
    } else if (this.payload.error) {
      body.classList.add('is-error');
      body.textContent = this.payload.error;
    } else {
      body.textContent = this.payload.proposedText;
    }

    const footer = document.createElement('div');
    footer.className = 'cm-ai-diff-actions';

    if (!this.payload.loading && !this.payload.error && this.payload.proposedText) {
      const acceptBtn = document.createElement('button');
      acceptBtn.type = 'button';
      acceptBtn.className = 'cm-ai-diff-btn is-primary';
      acceptBtn.textContent = this.actions.labels?.accept ?? 'Accept (⌘↵)';
      acceptBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.actions.onAccept(this.payload);
      });
      footer.appendChild(acceptBtn);
    }

    if (!this.payload.loading) {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'cm-ai-diff-btn';
      retryBtn.textContent = this.actions.labels?.retry ?? 'Retry';
      retryBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.actions.onRetry();
      });
      footer.appendChild(retryBtn);
    }

    const rejectBtn = document.createElement('button');
    rejectBtn.type = 'button';
    rejectBtn.className = 'cm-ai-diff-btn';
    rejectBtn.textContent = this.actions.labels?.discard ?? 'Discard (Esc)';
    rejectBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.actions.onReject();
    });
    footer.appendChild(rejectBtn);

    card.append(body, footer);
    return card;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

/**
 * CodeMirror 6 non-destructive inline AI rewrite Diff field:
 * highlights `[from, to]` in `--diff-del-bg` strikethrough and renders the proposed replacement
 * right below the selection with Accept / Retry / Discard controls.
 */
export function createInlineAiDiffExtension(actions: InlineAiDiffActions): {
  extension: Extension;
  stateField: StateField<InlineAiDiffPayload | null>;
} {
  const stateField = StateField.define<InlineAiDiffPayload | null>({
    create: () => null,
    update(value, tr) {
      for (const eff of tr.effects) {
        if (eff.is(setInlineAiDiffEffect)) {
          return eff.value;
        }
      }
      if (value && tr.docChanged) {
        // Clear pending diff if user manually edits the document to avoid stale offsets.
        return null;
      }
      return value;
    },
  });

  const decosField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(_prev, tr) {
      const payload = tr.state.field(stateField);
      if (!payload) return Decoration.none;
      const from = Math.max(0, Math.min(payload.from, tr.state.doc.length));
      const to = Math.max(from, Math.min(payload.to, tr.state.doc.length));
      const list = [];
      if (to > from) {
        list.push(Decoration.mark({ class: 'cm-ai-diff-del' }).range(from, to));
      }
      list.push(
        Decoration.widget({
          widget: new InlineAiSuggestionWidget(payload, actions),
          side: 1,
          block: true,
        }).range(to),
      );
      return Decoration.set(list, true);
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  return {
    extension: [stateField, decosField],
    stateField,
  };
}
