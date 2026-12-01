export type ScheduleFrequency = 'once' | 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'interval' | 'cron';

export interface ScheduleSummaryInput {
  frequency: ScheduleFrequency;
  date?: string;
  time?: string;
  weekday?: number;
  minute?: number;
  dayOfMonth?: number;
  intervalMinutes?: number;
  cronExpr?: string;
}

const WEEKDAYS_EN = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Compact bilingual human-readable formatter for all TideHand schedule frequencies
 * and standard 5-field cron expressions (zero external locale bloat).
 */
export function formatScheduleHuman(input: ScheduleSummaryInput, lang: 'en' | 'zh-CN'): string {
  const zh = lang === 'zh-CN';
  const time = input.time ?? '09:00';

  switch (input.frequency) {
    case 'once':
      return zh ? `一次性 · ${input.date ?? ''} ${time}` : `Once on ${input.date ?? ''} at ${time}`;
    case 'hourly': {
      const m = pad2(input.minute ?? 0);
      return zh ? `每小时第 ${m} 分` : `Every hour at :${m}`;
    }
    case 'daily':
      return zh ? `每天 ${time}` : `Daily at ${time}`;
    case 'weekdays':
      return zh ? `工作日（周一至周五）${time}` : `Weekdays at ${time}`;
    case 'weekly': {
      const idx = Math.max(0, Math.min(6, input.weekday ?? 1));
      return zh ? `每${WEEKDAYS_ZH[idx]} ${time}` : `Every ${WEEKDAYS_EN[idx]} at ${time}`;
    }
    case 'monthly': {
      const day = input.dayOfMonth ?? 1;
      return zh ? `每月 ${day} 日 ${time}` : `Monthly on day ${day} at ${time}`;
    }
    case 'interval': {
      const mins = input.intervalMinutes ?? 60;
      if (mins % 60 === 0) {
        const hrs = mins / 60;
        return zh ? `每隔 ${hrs} 小时` : `Every ${hrs} hour${hrs > 1 ? 's' : ''}`;
      }
      return zh ? `每隔 ${mins} 分钟` : `Every ${mins} minutes`;
    }
    case 'cron':
      return formatCronHuman(input.cronExpr ?? '', lang);
  }
}

export function formatCronHuman(expr: string, lang: 'en' | 'zh-CN'): string {
  const zh = lang === 'zh-CN';
  const trimmed = expr.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return trimmed || '—';
  const [mi, hr, dom, mo, dow] = parts;

  if (mi.startsWith('*/') && hr === '*' && dom === '*' && mo === '*' && dow === '*') {
    const n = mi.slice(2);
    return zh ? `每 ${n} 分钟` : `Every ${n} minutes`;
  }
  if (/^\d+$/.test(mi) && hr.startsWith('*/') && dom === '*' && mo === '*' && dow === '*') {
    const n = hr.slice(2);
    return zh ? `每 ${n} 小时第 ${pad2(Number(mi))} 分` : `Every ${n} hours at :${pad2(Number(mi))}`;
  }
  if (/^\d+$/.test(mi) && hr === '*' && dom === '*' && mo === '*' && dow === '*') {
    return zh ? `每小时第 ${pad2(Number(mi))} 分` : `Every hour at :${pad2(Number(mi))}`;
  }
  if (/^\d+$/.test(mi) && /^\d+$/.test(hr) && mo === '*') {
    const clock = `${pad2(Number(hr))}:${pad2(Number(mi))}`;
    if (dom === '*' && dow === '*') return zh ? `每天 ${clock}` : `Daily at ${clock}`;
    if (dom === '*' && dow === '1-5') return zh ? `工作日 ${clock}` : `Weekdays at ${clock}`;
    if (dom === '*' && /^[0-7]$/.test(dow)) {
      const idx = Number(dow) === 7 ? 0 : Number(dow);
      return zh ? `每${WEEKDAYS_ZH[idx]} ${clock}` : `Every ${WEEKDAYS_EN[idx]} at ${clock}`;
    }
    if (/^\d+$/.test(dom) && dow === '*') {
      return zh ? `每月 ${dom} 日 ${clock}` : `Monthly on day ${dom} at ${clock}`;
    }
  }
  return zh ? `Cron · ${trimmed}` : `Cron · ${trimmed}`;
}
