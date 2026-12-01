import { en, type MobileMessageKey } from './en';
import { zhCN } from './zh-CN';

export type MobileLanguage = 'en' | 'zh-CN';

export const mobileDictionaries: Record<MobileLanguage, Record<MobileMessageKey, string>> = {
  en,
  'zh-CN': zhCN,
};

export function translateMobile(lang: MobileLanguage, key: MobileMessageKey): string {
  return mobileDictionaries[lang][key] ?? en[key];
}

export { en, zhCN, type MobileMessageKey };
