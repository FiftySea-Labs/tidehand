import { translateForDesktop } from '@tidehand/i18n/desktop';
import { registerDesktopTranslator } from '@tidehand/i18n/desktop-lazy';

// Pre-register desktop translators synchronously in jsdom test runs so component tests
// do not need async priming boilerplate before asserting translated labels.
registerDesktopTranslator('en', translateForDesktop('en'));
registerDesktopTranslator('zh-CN', translateForDesktop('zh-CN'));
