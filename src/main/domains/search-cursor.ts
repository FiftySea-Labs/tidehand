import { createHash } from 'node:crypto';

/** Re-evaluate visibility for every page. The cursor is only a position in a specific result set. */
export function searchCursor(context: unknown, cursor?: string) {
  const key = createHash('sha256').update(JSON.stringify(context)).digest('base64url');
  const at = (offset: number) => key + '.' + offset;
  const offset = cursor ? Number(cursor.split('.')[1]) : 0;
  const stale = !!cursor && (!Number.isSafeInteger(offset) || offset < 0 || cursor !== at(offset));
  return { offset, stale, at };
}
