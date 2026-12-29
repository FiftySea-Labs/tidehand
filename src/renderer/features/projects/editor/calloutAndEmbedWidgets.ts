/**
 * Obsidian-compatible Callout (`> [!NOTE]- Title`) and `![[embed]]` transclusion widgets
 * for TideHand's CodeMirror 6 Live Preview editor.
 */

import { WidgetType } from '@codemirror/view';

const CALLOUT_TONES: Record<string, 'info' | 'tip' | 'warning' | 'danger' | 'neutral'> = {
  note: 'info',
  info: 'info',
  todo: 'info',
  abstract: 'info',
  summary: 'info',
  tip: 'tip',
  hint: 'tip',
  important: 'tip',
  success: 'tip',
  check: 'tip',
  warning: 'warning',
  caution: 'warning',
  attention: 'warning',
  question: 'warning',
  faq: 'warning',
  danger: 'danger',
  error: 'danger',
  bug: 'danger',
  failure: 'danger',
  quote: 'neutral',
  cite: 'neutral',
  example: 'neutral',
};

export interface ParsedCalloutHeader {
  kind: string;
  tone: 'info' | 'tip' | 'warning' | 'danger' | 'neutral';
  fold?: '+' | '-';
  title: string;
}

export function parseCalloutHeaderLine(lineText: string): ParsedCalloutHeader | null {
  const m = /^\s*>\s*\[!([a-zA-Z]+)\]([+-])?(?:\s+(.*))?$/.exec(lineText);
  if (!m?.[1]) return null;
  const kind = m[1].toLowerCase();
  const tone = CALLOUT_TONES[kind] ?? 'neutral';
  const fold = m[2] === '+' || m[2] === '-' ? m[2] : undefined;
  const title = (m[3] ?? '').trim() || kind.charAt(0).toUpperCase() + kind.slice(1);
  return { kind, tone, fold, title };
}

export class CalloutHeaderWidget extends WidgetType {
  constructor(
    readonly parsed: ParsedCalloutHeader,
    readonly bodyLines: readonly string[],
  ) {
    super();
  }

  eq(other: CalloutHeaderWidget): boolean {
    return (
      this.parsed.kind === other.parsed.kind &&
      this.parsed.title === other.parsed.title &&
      this.parsed.fold === other.parsed.fold &&
      this.bodyLines.join('\n') === other.bodyLines.join('\n')
    );
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = `cm-lp-callout is-${this.parsed.tone}`;

    const head = document.createElement('div');
    head.className = 'cm-lp-callout-head';

    const dot = document.createElement('span');
    dot.className = `cm-lp-callout-dot is-${this.parsed.tone}`;
    head.appendChild(dot);

    const titleEl = document.createElement('span');
    titleEl.className = 'cm-lp-callout-title';
    titleEl.textContent = this.parsed.title;
    head.appendChild(titleEl);

    let collapsed = this.parsed.fold === '-';
    const bodyEl = document.createElement('div');
    bodyEl.className = 'cm-lp-callout-body';
    for (const line of this.bodyLines) {
      const p = document.createElement('div');
      p.className = 'cm-lp-callout-line';
      p.textContent = line;
      bodyEl.appendChild(p);
    }

    if (this.parsed.fold) {
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'cm-lp-callout-toggle';
      toggle.textContent = collapsed ? '▸' : '▾';
      bodyEl.style.display = collapsed ? 'none' : '';
      toggle.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        collapsed = !collapsed;
        toggle.textContent = collapsed ? '▸' : '▾';
        bodyEl.style.display = collapsed ? 'none' : '';
      });
      head.appendChild(toggle);
    }

    wrap.appendChild(head);
    if (this.bodyLines.length > 0) wrap.appendChild(bodyEl);
    return wrap;
  }

  ignoreEvent(event: Event): boolean {
    return (
      event.type === 'mousedown' && Boolean((event.target as HTMLElement | null)?.closest('.cm-lp-callout-toggle'))
    );
  }
}

export type EmbedNoteResolver = (
  target: string,
  heading?: string,
) => Promise<{ relPath: string; title: string; excerpt: string } | null>;

const EMBED_CACHE_TTL_MS = 30_000;
const embedNoteCache = new Map<
  string,
  { value: { relPath: string; title: string; excerpt: string } | null; cachedAt: number }
>();

export class EmbedNoteWidget extends WidgetType {
  constructor(
    readonly cacheScopeKey: string,
    readonly target: string,
    readonly heading: string | undefined,
    readonly resolver: EmbedNoteResolver | undefined,
    readonly onOpenLink?: (target: string) => void,
  ) {
    super();
  }

  eq(other: EmbedNoteWidget): boolean {
    return this.cacheScopeKey === other.cacheScopeKey && this.target === other.target && this.heading === other.heading;
  }

  toDOM(): HTMLElement {
    const box = document.createElement('div');
    box.className = 'cm-lp-embed-note';

    const head = document.createElement('div');
    head.className = 'cm-lp-embed-head';
    const titleSpan = document.createElement('span');
    titleSpan.className = 'cm-lp-embed-title';
    titleSpan.textContent = this.heading ? `${this.target} › ${this.heading}` : this.target;
    head.appendChild(titleSpan);

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'cm-lp-embed-open';
    openBtn.textContent = '↗';
    openBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.onOpenLink?.(this.heading ? `${this.target}#${this.heading}` : this.target);
    });
    head.appendChild(openBtn);
    box.appendChild(head);

    const body = document.createElement('div');
    body.className = 'cm-lp-embed-body';
    body.textContent = '…';
    box.appendChild(body);

    const cacheKey = `${this.cacheScopeKey}::${this.target}::${this.heading ?? ''}`;
    const apply = (res: { relPath: string; title: string; excerpt: string } | null) => {
      if (!box.isConnected) return;
      if (!res) {
        body.textContent = `[[${this.target}]]`;
        body.classList.add('is-missing');
        return;
      }
      titleSpan.textContent = this.heading ? `${res.title} › ${this.heading}` : res.title;
      body.textContent = res.excerpt || '(Empty note)';
    };

    const cached = embedNoteCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < EMBED_CACHE_TTL_MS) {
      apply(cached.value);
    } else if (this.resolver) {
      void this.resolver(this.target, this.heading)
        .then((res) => {
          if (embedNoteCache.size > 120) embedNoteCache.clear();
          embedNoteCache.set(cacheKey, { value: res, cachedAt: Date.now() });
          apply(res);
        })
        .catch(() => apply(null));
    }

    return box;
  }

  ignoreEvent(event: Event): boolean {
    return event.type === 'mousedown' && Boolean((event.target as HTMLElement | null)?.closest('.cm-lp-embed-open'));
  }
}
