const { existsSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

/**
 * Localized macOS TCC usage descriptions staged into `Contents/Resources/<locale>.lproj/InfoPlist.strings`
 * during electron-builder `afterPack` so system permission prompts match the user's macOS language.
 */
const MAC_PERMISSION_LOCALES = {
  en: {
    NSMicrophoneUsageDescription: 'TideHand uses the microphone for local and cloud voice dictation.',
    NSScreenCaptureUsageDescription:
      'TideHand uses screen recording when you explicitly enable macOS computer use tools.',
    NSAppleEventsUsageDescription:
      'TideHand uses macOS automation to interact with local apps you explicitly authorize.',
    NSLocalNetworkUsageDescription:
      'TideHand uses the local network to connect your paired mobile device over encrypted LAN transport.',
    NSCalendarsFullAccessUsageDescription:
      'TideHand reads and creates calendar events when you ask a BOT or Flow to manage your schedule.',
    NSCalendarsWriteOnlyAccessUsageDescription:
      'TideHand adds events to your calendar when you ask a BOT or Flow to schedule them.',
    NSCalendarsUsageDescription: 'TideHand accesses your calendars when you ask a BOT or Flow to manage your schedule.',
    NSRemindersFullAccessUsageDescription:
      'TideHand reads and creates reminders when you ask a BOT or Flow to track tasks.',
    NSRemindersUsageDescription: 'TideHand accesses your reminders when you ask a BOT or Flow to track tasks.',
    NSContactsUsageDescription:
      'TideHand accesses Contacts only when you ask a BOT or Flow to look up or update contact details.',
    NSDesktopFolderUsageDescription:
      'TideHand accesses files on your Desktop when you authorize a workspace or ask a BOT to work with them.',
    NSDocumentsFolderUsageDescription:
      'TideHand accesses files in your Documents folder when you authorize a workspace or ask a BOT to work with them.',
    NSDownloadsFolderUsageDescription:
      'TideHand accesses files in your Downloads folder when you authorize a workspace or ask a BOT to work with them.',
  },
  'zh-Hans': {
    NSMicrophoneUsageDescription: '搭把手使用麦克风进行本地和云端语音听写。',
    NSScreenCaptureUsageDescription: '仅在你明确开启 macOS 桌面操控工具时，搭把手才会使用屏幕录制。',
    NSAppleEventsUsageDescription: '搭把手使用 macOS 自动化与你明确授权的本地应用交互（如日历、提醒事项、备忘录等）。',
    NSLocalNetworkUsageDescription: '搭把手使用局域网与你配对的移动设备建立加密直连。',
    NSCalendarsFullAccessUsageDescription: '当你让 BOT 或 Flow 查看或创建日程时，搭把手需要访问你的日历。',
    NSCalendarsWriteOnlyAccessUsageDescription: '当你让 BOT 或 Flow 添加日程时，搭把手需要向你的日历写入事件。',
    NSCalendarsUsageDescription: '当你让 BOT 或 Flow 管理日程时，搭把手需要访问你的日历。',
    NSRemindersFullAccessUsageDescription: '当你让 BOT 或 Flow 查看或创建待办时，搭把手需要访问你的提醒事项。',
    NSRemindersUsageDescription: '当你让 BOT 或 Flow 管理待办时，搭把手需要访问你的提醒事项。',
    NSContactsUsageDescription: '仅当你让 BOT 或 Flow 查找或更新联系人时，搭把手才会访问通讯录。',
    NSDesktopFolderUsageDescription: '当你授权桌面目录或让 BOT 处理桌面文件时，搭把手需要访问你的桌面文件夹。',
    NSDocumentsFolderUsageDescription: '当你授权文稿目录或让 BOT 处理文稿文件时，搭把手需要访问你的文稿文件夹。',
    NSDownloadsFolderUsageDescription: '当你授权下载目录或让 BOT 处理下载文件时，搭把手需要访问你的下载文件夹。',
  },
};

function escapeStringsValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function serializeInfoPlistStrings(entries) {
  return `${Object.entries(entries)
    .map(([key, val]) => `"${key}" = "${escapeStringsValue(val)}";`)
    .join('\n')}\n`;
}

async function stageMacPermissionLocales(context) {
  if (context?.electronPlatformName !== 'darwin') return;
  const productFilename = context.packager?.appInfo?.productFilename ?? 'TideHand';
  const resourcesDir = join(context.appOutDir, `${productFilename}.app`, 'Contents', 'Resources');
  if (!existsSync(resourcesDir)) return;
  for (const [locale, entries] of Object.entries(MAC_PERMISSION_LOCALES)) {
    const lprojDir = join(resourcesDir, `${locale}.lproj`);
    mkdirSync(lprojDir, { recursive: true });
    writeFileSync(join(lprojDir, 'InfoPlist.strings'), serializeInfoPlistStrings(entries), 'utf8');
  }
}

module.exports = stageMacPermissionLocales;
module.exports.MAC_PERMISSION_LOCALES = MAC_PERMISSION_LOCALES;
module.exports.serializeInfoPlistStrings = serializeInfoPlistStrings;
