import { defineMessages } from '../../../message';

export const enMobileMedia = defineMessages('mobile', {
  'mobile.media.saveToPhotosAction': 'Save to Photos',
  'mobile.media.savedToPhotos': 'Saved to Photos',
  'mobile.media.savePhotoPermissionDenied': 'Photos permission is required to save images.',
  'mobile.media.savePhotoFailed': 'Could not save image to Photos.',
  'mobile.media.viewOriginal': 'View original',
  'mobile.media.viewOriginalWithSize': 'View original · {size}',
  'mobile.media.loadingOriginal': 'Loading original…',
  'mobile.media.loadOriginalFailed': 'Could not load original image.',
  'mobile.media.pdfLoading': 'Loading PDF…',
  'mobile.media.pdfLoadFailed': 'Unable to render this PDF in-app. Use Share to open it externally.',
  'mobile.media.pdfTooLarge': 'This PDF exceeds the 30 MB in-app preview limit. Use Share to open it externally.',
  'mobile.media.pdfPasswordRequired': 'This PDF is password-protected.',
  'mobile.media.pdfIncorrectPassword': 'Incorrect password. Please try again.',
  'mobile.media.pdfPasswordPlaceholder': 'Enter PDF password',
  'mobile.media.pdfUnlock': 'Unlock',
  'mobile.media.pdfSearchPlaceholder': 'Search in PDF…',
  'mobile.media.expandFullscreen': 'Expand fullscreen',
  'mobile.media.videoBuffering': 'Buffering…',
  'mobile.media.videoPreparing': 'Preparing video…',
  'mobile.media.downloadingFile': 'Downloading…',
  'mobile.media.downloadingPercent': 'Downloading {percent}%',
  'mobile.media.downloadingProgressBytes': 'Downloading {percent}% · {downloaded} / {total}',
  'mobile.media.videoUnsupportedFormatIos':
    'This video format isn’t natively supported on iOS. Update the Mac host for automatic playback, or use Share to open it externally.',
  'mobile.media.videoLoadFailed': 'Unable to play this video in-app. Retry or use Share to open it externally.',
  'mobile.media.videoNativeModuleUnavailable':
    'In-app video playback requires a newer app build. Use Share to open this video externally.',
});
