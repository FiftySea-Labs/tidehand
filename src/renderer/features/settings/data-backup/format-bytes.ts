import { formatCompactBytes } from '@tidehand/i18n';

export function formatStorageBytes(bytes: number): string {
  if (bytes >= 1024 ** 4) return `${(bytes / 1024 ** 4).toFixed(2)} TB`;
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  return formatCompactBytes(bytes, { mbDecimals: 2 });
}
