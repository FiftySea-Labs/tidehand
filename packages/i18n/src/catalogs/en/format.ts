import { defineMessages } from '../../message';

export const enFormat = defineMessages('format', {
  'format.fileSize.bytes': '{size} B',
  'format.fileSize.kilobytes': '{size} KB',
  'format.fileSize.megabytes': '{size} MB',
  'format.fileSize.gigabytes': '{size} GB',
  'format.duration.ms': '{value} ms',
  'format.duration.seconds': '{value}s',
  'format.duration.minutes': '{minutes}m',
  'format.duration.minutesSeconds': '{minutes}m {seconds}s',
  'format.duration.hours': '{hours}h',
  'format.duration.hoursMinutes': '{hours}h {minutes}m',
  'format.relative.justNow': 'Just now',
  'format.relative.minutesAgo': { one: '{count} minute ago', other: '{count} minutes ago' },
  'format.relative.inMinutes': { one: 'in {count} minute', other: 'in {count} minutes' },
  'format.relative.hoursAgo': { one: '{count} hour ago', other: '{count} hours ago' },
  'format.relative.inHours': { one: 'in {count} hour', other: 'in {count} hours' },
  'format.list.separator': ', ',
  'format.list.pair': '{first} and {second}',
  'format.list.last': '{items}, and {last}',
});
