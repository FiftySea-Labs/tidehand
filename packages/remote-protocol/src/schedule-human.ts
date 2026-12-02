import {
  formatCronHuman,
  formatScheduleHuman,
  type ScheduleFrequency,
  type ScheduleSummaryInput,
} from '@tidehand/i18n/schedule';

export type RemoteScheduleFrequency = ScheduleFrequency;
export type RemoteScheduleSummaryInput = ScheduleSummaryInput;

export function formatRemoteScheduleHuman(
  input: RemoteScheduleSummaryInput | null | undefined,
  lang: 'en' | 'zh-CN',
): string {
  return formatScheduleHuman(input, lang);
}

export function formatRemoteCronHuman(expr: string, lang: 'en' | 'zh-CN'): string {
  return formatCronHuman(expr, lang);
}
