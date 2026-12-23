import { zhCNAttention } from './catalogs/zh-CN/attention';
import { zhCNCommon } from './catalogs/zh-CN/common';
import { zhCNControlActions } from './catalogs/zh-CN/control-actions';
import { zhCNDomain } from './catalogs/zh-CN/domain';
import { zhCNErrors } from './catalogs/zh-CN/errors';
import { zhCNFormat } from './catalogs/zh-CN/format';
import { zhCNInbox } from './catalogs/zh-CN/inbox';
import { zhCNOnboarding } from './catalogs/zh-CN/onboarding';
import { zhCNPresets } from './catalogs/zh-CN/presets';
import { zhCNSchedule } from './catalogs/zh-CN/schedule';

export const zhCNSharedCatalog = {
  ...zhCNCommon,
  ...zhCNAttention,
  ...zhCNControlActions,
  ...zhCNDomain,
  ...zhCNPresets,
  ...zhCNErrors,
  ...zhCNSchedule,
  ...zhCNFormat,
  ...zhCNInbox,
  ...zhCNOnboarding,
} as const;
