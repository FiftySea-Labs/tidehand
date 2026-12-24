import type { renameSync } from 'node:fs';
import { HostError, type Item, type ObjectRef, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import type { RemoteAclStore } from '../../remote/acl';
import { object, text } from '../common';
import type { SkillOrigin } from '../skill-files';

export const SKILLS_TABLE = STORE_TABLES.skills;
export const CAPABILITY_REFS_TABLE = STORE_TABLES.capability_refs;
export const SKILL_OPTOUTS_TABLE = STORE_TABLES.skill_optouts;
export const SKILL_SETTINGS_TABLE = 'skill_settings';

export type Skill = Item & {
  version: number;
  name: string;
  description?: string;
  path: string;
  root: string;
  origin?: 'managed' | 'linked' | 'shared_home';
  enabled: boolean;
  status: string;
  contentDigest: string;
  sourceUrl?: string;
  updatedAt: number;
};

export type Binding = Item & {
  skillId: string;
  executor: ObjectRef;
  required: boolean;
};

export type SkillOptOut = Item & {
  executor: ObjectRef;
  skillId: string;
  disabledAt: number;
};

export interface ResolvedSkillTarget {
  id: string;
  version: number;
  name: string;
  origin: SkillOrigin;
  enabled: boolean;
  status: string;
  readOnly: boolean;
}

export interface ResolvedExecutorSkill {
  id: string;
  version: number;
  name: string;
  description?: string;
  path: string;
  root: string;
  origin: SkillOrigin;
  sourceLabel?: string;
  sourceUrl?: string;
  enabled: boolean;
  status: string;
  content: string;
  files: string[];
}

export interface CreateSkillsOptions {
  dataRoot?: string;
  aclStore?: RemoteAclStore;
  fetchImpl?: typeof fetch;
  watchEnabled?: boolean;
  onHotReload?: (skillId: string) => void;
  /** Optional override for `~/.agents/skills` (used in tests). */
  sharedHomeDir?: string;
  /** Optional home directory override for local discovery (used in tests). */
  homeDir?: string;
  /** Optional override for built-in `resources/system-skills` source directory (used in tests). */
  systemSkillsSourceDir?: string;
  /** Optional OS platform override for testing platform-gated System Skills. */
  platform?: NodeJS.Platform;
  /** Optional rename implementation override for atomic swap rollback tests. */
  renameImpl?: typeof renameSync;
  /** Optional OS Trash callback (Electron `shell.trashItem`) used when removing managed Skills. */
  trashItem?: (targetPath: string) => Promise<void>;
}

export const bindingKey = (skillId: string, executor: ObjectRef) => skillId + ':' + executor.kind + ':' + executor.id;

export const skillOptOutKey = (executor: ObjectRef, skillId: string) => `${executor.kind}:${executor.id}:${skillId}`;

export function executorRef(value: unknown): ObjectRef {
  const input = object(value, 'executor');
  if (input.kind !== 'bot' && input.kind !== 'flow') {
    throw new HostError('INVALID_FIELD', { field: 'executor.kind' });
  }
  return { kind: input.kind, id: text(input.id, 'executor.id', 200) };
}

export function checkExecutor(store: Store, executor: ObjectRef) {
  const row = store.get(executor.kind === 'bot' ? STORE_TABLES.bots : STORE_TABLES.flows, executor.id);
  if (!row || row.archived === true) throw new HostError('EXECUTOR_UNAVAILABLE');
  return row;
}
