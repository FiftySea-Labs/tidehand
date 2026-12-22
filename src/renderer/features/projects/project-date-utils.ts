export function formatLocalYmd(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatLocalTimeHm(now = new Date()): string {
  const h = String(now.getHours()).padStart(2, '0');
  const m = String(now.getMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}

export function expandLocalDateTemplate(tpl: string, now = new Date()): string {
  const YYYY = String(now.getFullYear());
  const MM = String(now.getMonth() + 1).padStart(2, '0');
  const DD = String(now.getDate()).padStart(2, '0');
  return tpl
    .replace(/\{\{\s*YYYY-MM-DD\s*\}\}/g, `${YYYY}-${MM}-${DD}`)
    .replace(/\{\{\s*YYYY-MM\s*\}\}/g, `${YYYY}-${MM}`)
    .replace(/\{\{\s*date\s*\}\}/g, `${YYYY}-${MM}-${DD}`)
    .replace(/\{\{\s*YYYY\s*\}\}/g, YYYY)
    .replace(/\{\{\s*MM\s*\}\}/g, MM)
    .replace(/\{\{\s*DD\s*\}\}/g, DD);
}
