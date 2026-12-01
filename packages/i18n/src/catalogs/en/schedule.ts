import { defineMessages } from '../../message';

export const enSchedule = defineMessages('schedule', {
  'schedule.weekday.short.0': 'Sun',
  'schedule.weekday.short.1': 'Mon',
  'schedule.weekday.short.2': 'Tue',
  'schedule.weekday.short.3': 'Wed',
  'schedule.weekday.short.4': 'Thu',
  'schedule.weekday.short.5': 'Fri',
  'schedule.weekday.short.6': 'Sat',
  'schedule.human.once': 'Once on {date} at {time}',
  'schedule.human.hourly': 'Every hour at :{minute}',
  'schedule.human.daily': 'Daily at {time}',
  'schedule.human.weekdays': 'Weekdays at {time}',
  'schedule.human.weekly': 'Every {weekday} at {time}',
  'schedule.human.monthly': 'Monthly on day {day} at {time}',
  'schedule.human.intervalHours': { one: 'Every {count} hour', other: 'Every {count} hours' },
  'schedule.human.intervalMinutes': { one: 'Every {count} minute', other: 'Every {count} minutes' },
  'schedule.human.cronMinutes': { one: 'Every {count} minute', other: 'Every {count} minutes' },
  'schedule.human.cronHoursAtMinute': {
    one: 'Every {count} hour at :{minute}',
    other: 'Every {count} hours at :{minute}',
  },
  'schedule.human.cronWeekdays': 'Weekdays at {time}',
  'schedule.human.cronRaw': 'Cron · {expr}',
  'schedule.human.fallback': 'Scheduled',
});
