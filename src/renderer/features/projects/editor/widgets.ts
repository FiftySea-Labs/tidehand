import {
  parseGfmTable,
  repairMermaidSource,
  serializeGfmTable,
  type ParsedGfmTable,
  type TableColumnAlign,
} from '@tidehand/composer-kit';
import { type EditorView, WidgetType } from '@codemirror/view';
import katex from 'katex';

export interface LivePreviewWidgetLabels {
  loadRemoteImage?: string;
  addRow?: string;
  addCol?: string;
  removeRow?: string;
  removeCol?: string;
  editSource?: string;
  renderingDiagram?: string;
}

export interface LivePreviewImageResolver {
  resolveProjectImage: (rawHref: string) => Promise<{ url: string; name: string } | null>;
  allowRemoteImages?: () => boolean;
  onOpenImageLightbox?: (url: string, alt: string) => void;
}

function findNodeRangeAtDom(
  view: EditorView,
  dom: HTMLElement,
  fallbackText?: string,
): { from: number; to: number } | null {
  try {
    const pos = view.posAtDOM(dom);
    if (fallbackText) {
      const slice = view.state.doc.sliceString(pos, Math.min(view.state.doc.length, pos + fallbackText.length));
      if (slice === fallbackText) return { from: pos, to: pos + fallbackText.length };
      // Search nearby lines if `posAtDOM` returned the start of the line.
      const line = view.state.doc.lineAt(pos);
      const searchEnd = Math.min(view.state.doc.length, line.from + fallbackText.length + 128);
      const windowStr = view.state.doc.sliceString(line.from, searchEnd);
      const idx = windowStr.indexOf(fallbackText);
      if (idx >= 0) return { from: line.from + idx, to: line.from + idx + fallbackText.length };
    }
    return { from: pos, to: pos };
  } catch {
    return null;
  }
}

export class CheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly onToggle?: (from: number, to: number, checked: boolean) => void,
  ) {
    super();
  }

  override eq(other: CheckboxWidget): boolean {
    return this.checked === other.checked;
  }

  override toDOM(view: EditorView): HTMLElement {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = this.checked;
    box.className = 'cm-lp-checkbox';
    box.disabled = view.state.readOnly;
    box.setAttribute('aria-label', 'Toggle task');
    box.addEventListener('mousedown', (e) => {
      e.preventDefault();
      if (view.state.readOnly) return;
      try {
        const pos = view.posAtDOM(box);
        const line = view.state.doc.lineAt(pos);
        const m = line.text.match(/\[([ xX])\]/);
        if (!m || m.index === undefined) return;
        const from = line.from + m.index;
        const to = from + 3;
        if (this.onToggle) {
          this.onToggle(from, to, !this.checked);
          return;
        }
        const nextText = this.checked ? '[ ]' : '[x]';
        view.dispatch({
          changes: { from, to, insert: nextText },
        });
      } catch {
        // Ignore stale DOM lookup.
      }
    });
    return box;
  }

  override ignoreEvent(): boolean {
    return false;
  }
}

export class HorizontalRuleWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }

  override toDOM(): HTMLElement {
    const hr = document.createElement('hr');
    hr.className = 'cm-lp-hr';
    return hr;
  }
}

export class LinkWidget extends WidgetType {
  constructor(
    readonly target: string,
    readonly label: string,
    readonly isWiki: boolean,
    readonly onOpen?: (target: string) => void,
  ) {
    super();
  }

  override eq(other: LinkWidget): boolean {
    return this.target === other.target && this.label === other.label && this.isWiki === other.isWiki;
  }

  override toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = this.isWiki ? 'cm-lp-wikilink' : 'cm-lp-link';
    span.textContent = this.label;
    span.title = `${this.target} (⌘/Ctrl + Click)`;
    span.addEventListener('mousedown', (e) => {
      if (e.metaKey || e.ctrlKey) {
        e.preventDefault();
        e.stopPropagation();
        this.onOpen?.(this.target);
      }
    });
    return span;
  }

  override ignoreEvent(): boolean {
    return false;
  }
}

export class MathWidget extends WidgetType {
  constructor(
    readonly latex: string,
    readonly displayMode: boolean,
  ) {
    super();
  }

  override eq(other: MathWidget): boolean {
    return this.latex === other.latex && this.displayMode === other.displayMode;
  }

  override toDOM(): HTMLElement {
    const el = document.createElement(this.displayMode ? 'div' : 'span');
    el.className = this.displayMode ? 'cm-lp-math-block' : 'cm-lp-math-inline';
    try {
      katex.render(this.latex, el, {
        displayMode: this.displayMode,
        throwOnError: true,
        strict: 'ignore',
      });
    } catch {
      el.classList.add('is-fallback');
      el.textContent = this.displayMode ? `$$\n${this.latex}\n$$` : `$${this.latex}$`;
    }
    return el;
  }
}

const EXTERNAL_HTTP_RE = /^https?:\/\//i;

export class ImagePreviewWidget extends WidgetType {
  constructor(
    readonly rawHref: string,
    readonly alt: string,
    readonly title: string,
    readonly blockMode: boolean,
    readonly resolver?: LivePreviewImageResolver,
    readonly labels?: LivePreviewWidgetLabels,
  ) {
    super();
  }

  override eq(other: ImagePreviewWidget): boolean {
    return (
      this.rawHref === other.rawHref &&
      this.alt === other.alt &&
      this.title === other.title &&
      this.blockMode === other.blockMode
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement(this.blockMode ? 'div' : 'span');
    wrap.className = this.blockMode ? 'cm-lp-img-block' : 'cm-lp-img-inline';
    wrap.title = this.title || this.alt || this.rawHref;

    const focusRawSource = () => {
      const found = findNodeRangeAtDom(view, wrap);
      if (found) {
        view.dispatch({ selection: { anchor: found.from } });
        view.focus();
      }
    };

    const mountImg = (src: string, label: string) => {
      wrap.textContent = '';
      const img = document.createElement('img');
      img.src = src;
      img.alt = label;
      img.loading = 'lazy';
      img.decoding = 'async';
      img.className = 'cm-lp-img';
      img.addEventListener('click', (e) => {
        if (e.altKey) {
          focusRawSource();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        this.resolver?.onOpenImageLightbox?.(src, label);
      });
      img.onerror = () => {
        wrap.textContent = '';
        const miss = document.createElement('span');
        miss.className = 'cm-lp-img-fallback';
        miss.textContent = `![${label || this.rawHref}]`;
        wrap.appendChild(miss);
      };
      wrap.appendChild(img);
      if (this.blockMode && (this.alt || this.rawHref)) {
        const cap = document.createElement('span');
        cap.className = 'cm-lp-img-caption';
        cap.textContent = this.alt || this.rawHref;
        cap.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          focusRawSource();
        });
        wrap.appendChild(cap);
      }
    };

    if (this.rawHref.startsWith('data:image/') || this.rawHref.startsWith('blob:')) {
      mountImg(this.rawHref, this.alt);
      return wrap;
    }

    if (EXTERNAL_HTTP_RE.test(this.rawHref)) {
      if (this.resolver?.allowRemoteImages?.()) {
        mountImg(this.rawHref, this.alt);
        return wrap;
      }
      const gate = document.createElement('span');
      gate.className = 'cm-lp-img-gate';
      const txt = document.createElement('span');
      txt.textContent = this.alt || this.rawHref;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cm-lp-img-gate-btn';
      btn.textContent = this.labels?.loadRemoteImage ?? 'Load';
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        mountImg(this.rawHref, this.alt);
      });
      gate.append(txt, btn);
      wrap.appendChild(gate);
      return wrap;
    }

    const placeholder = document.createElement('span');
    placeholder.className = 'cm-lp-img-loading';
    placeholder.textContent = this.alt || this.rawHref;
    wrap.appendChild(placeholder);

    if (this.resolver) {
      void this.resolver.resolveProjectImage(this.rawHref).then((resolved) => {
        if (!wrap.isConnected) return;
        if (!resolved) {
          placeholder.className = 'cm-lp-img-fallback';
          placeholder.textContent = `![${this.alt || this.rawHref}]`;
          return;
        }
        mountImg(resolved.url, this.alt || resolved.name);
      });
    }

    return wrap;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

const MAX_WIDGET_TABLE_ROWS = 100;
const MAX_WIDGET_TABLE_COLS = 20;

// Preserves keyboard cell navigation across TablePreviewWidget DOM re-mounts on Tab / Enter commits.
let pendingTableFocus: { row: number; col: number; expiresAt: number } | null = null;

export class TablePreviewWidget extends WidgetType {
  constructor(
    readonly rawMarkdown: string,
    readonly readOnly: boolean,
    readonly labels?: LivePreviewWidgetLabels,
  ) {
    super();
  }

  override eq(other: TablePreviewWidget): boolean {
    return this.rawMarkdown === other.rawMarkdown && this.readOnly === other.readOnly;
  }

  override toDOM(view: EditorView): HTMLElement {
    const parsed = parseGfmTable(this.rawMarkdown);
    const wrap = document.createElement('div');
    wrap.className = 'cm-lp-table-wrap';

    const focusRawSource = () => {
      const found = findNodeRangeAtDom(view, wrap, this.rawMarkdown);
      if (found) {
        view.dispatch({ selection: { anchor: found.from } });
        view.focus();
      }
    };

    if (!parsed || parsed.rows.length > MAX_WIDGET_TABLE_ROWS || parsed.headers.length > MAX_WIDGET_TABLE_COLS) {
      const pre = document.createElement('pre');
      pre.className = 'cm-lp-table-fallback';
      pre.textContent = this.rawMarkdown;
      pre.addEventListener('click', focusRawSource);
      wrap.appendChild(pre);
      return wrap;
    }

    const inputs: HTMLInputElement[][] = [];

    // Snapshot live DOM input values so toolbar mutations (+Row/+Col/Align) never discard uncommitted edits.
    const snapshotCurrentTable = (): ParsedGfmTable => ({
      headers: parsed.headers.map((h, ci) => inputs[0]?.[ci]?.value ?? h),
      alignments: [...parsed.alignments],
      rows: parsed.rows.map((r, ri) => r.map((cell, ci) => inputs[ri + 1]?.[ci]?.value ?? cell)),
    });

    const commitTable = (next: ParsedGfmTable, nextFocus?: { row: number; col: number }) => {
      if (this.readOnly || view.state.readOnly) return;
      const serialized = serializeGfmTable(next);
      if (serialized === this.rawMarkdown) {
        if (nextFocus) {
          const target = inputs[nextFocus.row]?.[nextFocus.col];
          target?.focus();
          target?.select();
        }
        return;
      }
      const range = findNodeRangeAtDom(view, wrap, this.rawMarkdown);
      if (!range) return;
      if (nextFocus) {
        pendingTableFocus = { row: nextFocus.row, col: nextFocus.col, expiresAt: Date.now() + 300 };
      }
      view.dispatch({
        changes: { from: range.from, to: range.to, insert: serialized },
      });
    };

    const toolbar = document.createElement('div');
    toolbar.className = 'cm-lp-table-bar';

    const makeBtn = (label: string, onClick: () => void) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cm-lp-table-btn';
      btn.textContent = label;
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onClick();
      });
      return btn;
    };

    if (!this.readOnly) {
      toolbar.append(
        makeBtn(this.labels?.addRow ?? '+ Row', () => {
          const cur = snapshotCurrentTable();
          commitTable({
            ...cur,
            rows: [...cur.rows, cur.headers.map(() => '')],
          });
        }),
        makeBtn(this.labels?.addCol ?? '+ Col', () => {
          const cur = snapshotCurrentTable();
          commitTable({
            headers: [...cur.headers, `Column ${cur.headers.length + 1}`],
            alignments: [...cur.alignments, 'left'],
            rows: cur.rows.map((r) => [...r, '']),
          });
        }),
      );
      if (parsed.rows.length > 0) {
        toolbar.append(
          makeBtn(this.labels?.removeRow ?? '- Row', () => {
            const cur = snapshotCurrentTable();
            commitTable({ ...cur, rows: cur.rows.slice(0, -1) });
          }),
        );
      }
      if (parsed.headers.length > 1) {
        toolbar.append(
          makeBtn(this.labels?.removeCol ?? '- Col', () => {
            const cur = snapshotCurrentTable();
            commitTable({
              headers: cur.headers.slice(0, -1),
              alignments: cur.alignments.slice(0, -1),
              rows: cur.rows.map((r) => r.slice(0, -1)),
            });
          }),
        );
      }
    }

    toolbar.append(makeBtn(this.labels?.editSource ?? 'Source', focusRawSource));
    wrap.appendChild(toolbar);

    const scroller = document.createElement('div');
    scroller.className = 'cm-lp-table-scroll';
    const table = document.createElement('table');
    table.className = 'cm-lp-table';

    const colCount = parsed.headers.length;

    const cycleAlign = (colIdx: number) => {
      const cur = snapshotCurrentTable();
      const order: TableColumnAlign[] = ['left', 'center', 'right'];
      const curAlign = cur.alignments[colIdx] ?? 'left';
      const nextAlign = order[(order.indexOf(curAlign) + 1) % order.length]!;
      commitTable({
        ...cur,
        alignments: cur.alignments.map((a, idx) => (idx === colIdx ? nextAlign : a)),
      });
    };

    const attachCellInput = (
      cellEl: HTMLTableCellElement,
      rowIdx: number,
      colIdx: number,
      value: string,
      isHeader: boolean,
    ) => {
      const align = parsed.alignments[colIdx] ?? 'left';
      cellEl.style.textAlign = align;
      const input = document.createElement('input');
      input.type = 'text';
      input.className = isHeader ? 'cm-lp-table-input is-head' : 'cm-lp-table-input';
      input.style.textAlign = align;
      input.value = value;
      input.readOnly = this.readOnly;
      let navigatedByKey = false;
      input.addEventListener('blur', () => {
        if (navigatedByKey) {
          navigatedByKey = false;
          return;
        }
        if (this.readOnly || input.value === value) return;
        commitTable(snapshotCurrentTable());
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Tab') {
          e.preventDefault();
          const totalRows = inputs.length;
          const flat = rowIdx * colCount + colIdx + (e.shiftKey ? -1 : 1);
          if (flat >= 0 && flat < totalRows * colCount) {
            navigatedByKey = true;
            commitTable(snapshotCurrentTable(), {
              row: Math.floor(flat / colCount),
              col: flat % colCount,
            });
          }
        } else if (e.key === 'Enter') {
          e.preventDefault();
          navigatedByKey = true;
          if (rowIdx + 1 < inputs.length) {
            commitTable(snapshotCurrentTable(), { row: rowIdx + 1, col: colIdx });
          } else {
            commitTable(snapshotCurrentTable());
            input.blur();
          }
        } else if (e.key === 'Escape') {
          e.preventDefault();
          navigatedByKey = true;
          input.value = value;
          input.blur();
          view.focus();
        }
      });
      if (!inputs[rowIdx]) inputs[rowIdx] = [];
      inputs[rowIdx]![colIdx] = input;
      cellEl.appendChild(input);
    };

    const thead = document.createElement('thead');
    const headTr = document.createElement('tr');
    parsed.headers.forEach((header, ci) => {
      const th = document.createElement('th');
      const box = document.createElement('div');
      box.className = 'cm-lp-table-th-inner';
      attachCellInput(th, 0, ci, header, true);
      if (!this.readOnly) {
        const alignBtn = document.createElement('button');
        alignBtn.type = 'button';
        alignBtn.className = 'cm-lp-table-align-btn';
        const align = parsed.alignments[ci] ?? 'left';
        alignBtn.textContent = align === 'center' ? '≡' : align === 'right' ? '⇥' : '⇤';
        alignBtn.title = `Align (${align})`;
        alignBtn.addEventListener('mousedown', (e) => {
          e.preventDefault();
          e.stopPropagation();
          cycleAlign(ci);
        });
        box.append(th.firstChild as Node, alignBtn);
        th.appendChild(box);
      }
      headTr.appendChild(th);
    });
    thead.appendChild(headTr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    parsed.rows.forEach((row, ri) => {
      const tr = document.createElement('tr');
      row.forEach((cell, ci) => {
        const td = document.createElement('td');
        attachCellInput(td, ri + 1, ci, cell, false);
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    scroller.appendChild(table);
    wrap.appendChild(scroller);

    // Restore cell focus when re-mounted right after a Tab / Enter commit.
    if (pendingTableFocus && Date.now() <= pendingTableFocus.expiresAt) {
      const { row, col } = pendingTableFocus;
      pendingTableFocus = null;
      queueMicrotask(() => {
        const nextInput = inputs[row]?.[col];
        if (nextInput?.isConnected) {
          nextInput.focus();
          nextInput.select();
        }
      });
    }

    return wrap;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

let mermaidSeq = 0;
let initializedMermaidTheme: string | null = null;
const MERMAID_CACHE_LIMIT = 48;
const mermaidSvgCache = new Map<string, string>();

function setCachedMermaidSvg(key: string, svg: string): void {
  mermaidSvgCache.delete(key);
  mermaidSvgCache.set(key, svg);
  while (mermaidSvgCache.size > MERMAID_CACHE_LIMIT) {
    const oldest = mermaidSvgCache.keys().next().value;
    if (!oldest) break;
    mermaidSvgCache.delete(oldest);
  }
}

export class MermaidCodeWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly labels?: LivePreviewWidgetLabels,
  ) {
    super();
  }

  override eq(other: MermaidCodeWidget): boolean {
    return this.source === other.source;
  }

  override toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-lp-mermaid-wrap';

    const focusRawSource = () => {
      const found = findNodeRangeAtDom(view, wrap);
      if (found) {
        view.dispatch({ selection: { anchor: found.from } });
        view.focus();
      }
    };

    const header = document.createElement('div');
    header.className = 'cm-lp-mermaid-bar';
    const label = document.createElement('span');
    label.textContent = 'Mermaid';
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'cm-lp-table-btn';
    editBtn.textContent = this.labels?.editSource ?? 'Source';
    editBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      focusRawSource();
    });
    header.append(label, editBtn);

    const stage = document.createElement('div');
    stage.className = 'cm-lp-mermaid-stage';
    stage.textContent = this.labels?.renderingDiagram ?? 'Rendering diagram…';
    stage.addEventListener('dblclick', focusRawSource);

    wrap.append(header, stage);

    const themeName = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'neutral';
    const cacheKey = `${themeName}\u0000${this.source}`;

    const mountSvgString = (svgText: string) => {
      const parser = new DOMParser();
      const svgDoc = parser.parseFromString(svgText, 'image/svg+xml');
      const svgEl = svgDoc.querySelector('svg');
      if (svgEl) {
        stage.textContent = '';
        stage.appendChild(document.importNode(svgEl, true));
      } else {
        stage.textContent = this.source;
      }
    };

    const cached = mermaidSvgCache.get(cacheKey);
    if (cached) {
      mountSvgString(cached);
      return wrap;
    }

    const renderId = `cm-mermaid-${++mermaidSeq}`;
    const fixed = repairMermaidSource(this.source);

    void import('mermaid')
      .then(async (mod) => {
        const mermaid = mod.default;
        if (initializedMermaidTheme !== themeName) {
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            theme: themeName,
          });
          initializedMermaidTheme = themeName;
        }
        const rendered = await mermaid.render(renderId, fixed.repaired);
        setCachedMermaidSvg(cacheKey, rendered.svg);
        if (!stage.isConnected) return;
        mountSvgString(rendered.svg);
      })
      .catch(() => {
        if (!stage.isConnected) return;
        const pre = document.createElement('pre');
        pre.className = 'cm-lp-table-fallback';
        pre.textContent = this.source;
        stage.textContent = '';
        stage.appendChild(pre);
      });

    return wrap;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}
