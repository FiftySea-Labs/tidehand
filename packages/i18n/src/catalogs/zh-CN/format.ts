import type { ExactTranslation } from '../../message';
import type { enFormat } from '../en/format';

export const zhCNFormat: ExactTranslation<typeof enFormat> = {
  'format.fileSize.bytes': '{size} B',
  'format.fileSize.kilobytes': '{size} KB',
  'format.fileSize.megabytes': '{size} MB',
  'format.fileSize.gigabytes': '{size} GB',
  'format.duration.ms': '{value} 毫秒',
  'format.duration.seconds': '{value} 秒',
  'format.duration.minutes': '{minutes} 分钟',
  'format.duration.minutesSeconds': '{minutes} 分 {seconds} 秒',
  'format.duration.hours': '{hours} 小时',
  'format.duration.hoursMinutes': '{hours} 小时 {minutes} 分',
  'format.relative.justNow': '刚刚',
  'format.relative.minutesAgo': { other: '{count} 分钟前' },
  'format.relative.inMinutes': { other: '{count} 分钟后' },
  'format.relative.hoursAgo': { other: '{count} 小时前' },
  'format.relative.inHours': { other: '{count} 小时后' },
  'format.list.separator': '、',
  'format.list.pair': '{first}和{second}',
  'format.list.last': '{items}和{last}',
};
