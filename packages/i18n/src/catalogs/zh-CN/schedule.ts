import type { ExactTranslation } from '../../message';
import type { enSchedule } from '../en/schedule';

export const zhCNSchedule: ExactTranslation<typeof enSchedule> = {
  'schedule.weekday.short.0': '周日',
  'schedule.weekday.short.1': '周一',
  'schedule.weekday.short.2': '周二',
  'schedule.weekday.short.3': '周三',
  'schedule.weekday.short.4': '周四',
  'schedule.weekday.short.5': '周五',
  'schedule.weekday.short.6': '周六',
  'schedule.human.once': '一次性 · {date} {time}',
  'schedule.human.hourly': '每小时第 {minute} 分',
  'schedule.human.daily': '每天 {time}',
  'schedule.human.weekdays': '工作日（周一至周五）{time}',
  'schedule.human.weekly': '每{weekday} {time}',
  'schedule.human.monthly': '每月 {day} 日 {time}',
  'schedule.human.intervalHours': { other: '每隔 {count} 小时' },
  'schedule.human.intervalMinutes': { other: '每隔 {count} 分钟' },
  'schedule.human.cronMinutes': { other: '每 {count} 分钟' },
  'schedule.human.cronHoursAtMinute': { other: '每 {count} 小时第 {minute} 分' },
  'schedule.human.cronWeekdays': '工作日 {time}',
  'schedule.human.cronRaw': 'Cron · {expr}',
  'schedule.human.fallback': '定时任务',
};
