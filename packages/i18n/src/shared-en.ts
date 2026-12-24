import { enAttention } from './catalogs/en/attention';
import { enCommon } from './catalogs/en/common';
import { enControlActions } from './catalogs/en/control-actions';
import { enDomain } from './catalogs/en/domain';
import { enErrors } from './catalogs/en/errors';
import { enFormat } from './catalogs/en/format';
import { enInbox } from './catalogs/en/inbox';
import { enOnboarding } from './catalogs/en/onboarding';
import { enPresets } from './catalogs/en/presets';
import { enSchedule } from './catalogs/en/schedule';

export const enSharedCatalog = {
  ...enCommon,
  ...enAttention,
  ...enControlActions,
  ...enDomain,
  ...enPresets,
  ...enErrors,
  ...enSchedule,
  ...enFormat,
  ...enInbox,
  ...enOnboarding,
} as const;
