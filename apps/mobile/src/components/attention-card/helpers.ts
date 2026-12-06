import type { AttentionIconName } from '@tidehand/remote-protocol';
import type { ReiconName } from '../Reicon';

export function extractLegacyOptions(details?: Record<string, unknown>): string[] {
  const raw = details?.options ?? details?.choices;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object' && typeof (item as { label?: unknown }).label === 'string') {
        return (item as { label: string }).label;
      }
      return '';
    })
    .filter((v) => v.length > 0);
}

export function mapMobileAttentionIcon(icon: AttentionIconName, highRisk: boolean): ReiconName {
  if (highRisk) return 'shieldAlert';
  switch (icon) {
    case 'terminal':
      return 'fileCode';
    case 'file':
      return 'fileText';
    case 'plug':
      return 'layers';
    case 'globe':
      return 'globe';
    case 'monitor':
      return 'sidebar';
    case 'send':
      return 'send';
    case 'server':
      return 'database';
    case 'key':
      return 'lock';
    case 'sliders':
      return 'sliders';
    case 'bot':
      return 'bots';
    case 'swap':
      return 'flows';
    case 'help':
      return 'alertCircle';
    default:
      return 'shieldCheck';
  }
}
