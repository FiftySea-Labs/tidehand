import { defineTranslation } from '../../../message';
import { enMobileMedia } from '../../en/mobile/media';

export const zhCNMobileMedia = defineTranslation(enMobileMedia, {
  'mobile.media.saveToPhotosAction': '保存到相册',
  'mobile.media.savedToPhotos': '已保存到相册',
  'mobile.media.savePhotoPermissionDenied': '需要相册权限才能保存图片。',
  'mobile.media.savePhotoFailed': '保存图片到相册失败。',
  'mobile.media.viewOriginal': '查看原图',
  'mobile.media.viewOriginalWithSize': '查看原图 · {size}',
  'mobile.media.loadingOriginal': '正在加载原图…',
  'mobile.media.loadOriginalFailed': '原图加载失败。',
  'mobile.media.pdfLoading': '正在加载 PDF…',
  'mobile.media.pdfLoadFailed': '无法在应用内渲染此 PDF，可通过“分享”使用其他应用打开。',
  'mobile.media.pdfTooLarge': '此 PDF 超过 30 MB 应用内预览上限，请通过“分享”打开。',
  'mobile.media.pdfPasswordRequired': '此 PDF 受密码保护。',
  'mobile.media.pdfIncorrectPassword': '密码不正确，请重试。',
  'mobile.media.pdfPasswordPlaceholder': '输入 PDF 密码',
  'mobile.media.pdfUnlock': '解锁',
  'mobile.media.pdfSearchPlaceholder': '在 PDF 中搜索…',
  'mobile.media.expandFullscreen': '全屏查看',
  'mobile.media.videoBuffering': '正在缓冲…',
  'mobile.media.videoPreparing': '正在准备视频…',
  'mobile.media.downloadingFile': '正在下载…',
  'mobile.media.downloadingPercent': '正在下载 {percent}%',
  'mobile.media.downloadingProgressBytes': '正在下载 {percent}% · {downloaded} / {total}',
  'mobile.media.videoUnsupportedFormatIos':
    'iOS 暂不支持原生播放此视频格式。升级 Mac 宿主后可自动转码播放，或先通过“分享”用其他应用打开。',
  'mobile.media.videoLoadFailed': '无法在应用内播放此视频，请重试或通过“分享”打开。',
  'mobile.media.videoNativeModuleUnavailable': '当前安装包暂不支持内置视频播放，请更新应用或通过“分享”打开。',
});
