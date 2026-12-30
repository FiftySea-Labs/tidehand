export interface ProjectSnippetField {
  from: number;
  to: number;
  type: 'text' | 'date' | 'title' | 'author';
  name: string;
  defaultValue?: string;
  required?: boolean;
}

export interface ProjectSnippet {
  id: string;
  name: string;
  text: string;
  updatedAt: number;
  revision?: number;
  sourceRelPath?: string;
  category?: string;
  starred?: boolean;
  fields?: ProjectSnippetField[];
}

export const PROJECT_SNIPPETS_CAPABILITY = 'project-snippets-v1';
export const PROJECT_SNIPPETS_V2 = 'project-snippets-v2';
export const PROJECT_SNIPPET_MAX_NAME = 80;
export const PROJECT_SNIPPET_MAX_TEXT = 12_000;
export const PROJECT_SNIPPET_MAX_COUNT = 64;

function boundary(body: string, at: number) {
  return (
    Number.isInteger(at) &&
    at >= 0 &&
    at <= body.length &&
    !(at && /[\uD800-\uDBFF]/.test(body[at - 1]!) && /[\uDC00-\uDFFF]/.test(body[at] ?? ''))
  );
}

/** Each nonempty label is part of the readable fallback for clients without field support. */
export function validSnippetFields(body: string, fields: unknown): fields is ProjectSnippetField[] {
  if (!Array.isArray(fields) || fields.length > 64) return false;
  let end = 0;
  for (const field of fields) {
    if (
      !field ||
      !boundary(body, field.from) ||
      !boundary(body, field.to) ||
      field.from < end ||
      field.from >= field.to ||
      !['date', 'title', 'author', 'text'].includes(field.type) ||
      typeof field.name !== 'string' ||
      !field.name.trim() ||
      field.name.length > 80 ||
      /[\r\n]/.test(field.name) ||
      (field.defaultValue !== undefined &&
        (typeof field.defaultValue !== 'string' ||
          field.defaultValue.length > 512 ||
          /[\r\n]/.test(field.defaultValue))) ||
      (field.required !== undefined && typeof field.required !== 'boolean') ||
      /[\r\n\x60]/.test(body.slice(field.from, field.to))
    )
      return false;
    end = field.to;
  }
  return true;
}

export interface SnippetCursor {
  name: string;
  from: number;
  to: number;
}

export interface FilledSnippet {
  text: string;
  cursors: SnippetCursor[];
  missing: number[];
}

/** No interpolation of Markdown or expressions. Only user-designated ranges are replaced. */
export function fillProjectSnippet(
  snippet: Pick<ProjectSnippet, 'text' | 'fields'>,
  context: { title: string; date: string; values?: ReadonlyArray<string | undefined> },
): FilledSnippet | undefined {
  const { fields = [], text: body } = snippet;
  if (!validSnippetFields(body, fields)) return;
  let text = '';
  let end = 0;
  const cursors: SnippetCursor[] = [];
  const missing: number[] = [];
  for (const [i, field] of fields.entries()) {
    const value =
      context.values?.[i] ??
      field.defaultValue ??
      (field.type === 'title' ? context.title : field.type === 'date' ? context.date : '');
    if (field.required && !value.trim()) missing.push(i);
    text += body.slice(end, field.from);
    cursors.push({ name: field.name, from: text.length, to: text.length + value.length });
    text += value;
    end = field.to;
  }
  return { text: text + body.slice(end), cursors, missing };
}

export function snippetContext(path: string, now = new Date()) {
  const title =
    path
      .split('/')
      .pop()
      ?.replace(/\.(md|markdown)$/i, '') ?? '';
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
  return { title, date };
}
