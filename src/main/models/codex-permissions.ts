import { HostError, type Data } from '../../shared/host';
import { record } from './types';

const profile = 'tidehand-restricted';

export function codexThreadPermissions(cwd: string) {
  return {
    approvalPolicy: 'never',
    permissions: profile,
    config: {
      default_permissions: profile,
      ['permissions.' + profile]: {
        filesystem: { ':root': 'deny', [cwd]: 'read' },
        network: { enabled: false },
      },
    },
  };
}

export function assertCodexThreadPermissions(response: Data) {
  if (
    record(response.activePermissionProfile).id !== profile ||
    (Array.isArray(response.instructionSources) && response.instructionSources.length > 0)
  ) {
    throw new HostError('MODEL_SESSION_ISOLATION_UNVERIFIED');
  }
}
