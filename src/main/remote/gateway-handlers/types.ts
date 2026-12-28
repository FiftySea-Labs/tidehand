import type { Data, HostResponse, Store } from '../../../shared/host';
import type { PrincipalAclPolicy, PrincipalUsageReader, RemoteAclEnforcer, RemoteAclStore } from '../acl';
import type { RemoteClientKind } from '../devices';
import type { RemoteEventBus } from '../event-bus';
import type { RemotePushService } from '../push';
import type { AttachmentPreviewService } from '../attachment-preview';
import type { RemoteTransferManager } from '../transfer';

export interface RemoteDeviceContext {
  deviceId: string;
  deviceName: string;
  platform: string;
  clientKind?: RemoteClientKind;
  principalId?: string;
  transportMode?: 'lan' | 'overlay' | 'relay';
  capabilities?: ReadonlySet<string>;
  /** Per-connection ownership token so stale session teardown never evicts a newer migrated session. */
  sessionToken?: symbol;
}

export interface GatewayNativeActionContext {
  store: Store;
  dataRoot?: string;
  aclStore: RemoteAclStore;
  aclEnforcer: RemoteAclEnforcer;
  eventBus: RemoteEventBus;
  transferManager: RemoteTransferManager;
  attachmentPreview: AttachmentPreviewService;
  readArtifactBytes?: (runId: string, artifactId: string) => { name: string; mimeType?: string; bytes: Buffer };
  readAttachmentBytes?: (
    attachmentId: string,
    owner?: { kind: 'bot' | 'flow'; id: string },
  ) => { name: string; mimeType: string; bytes: Buffer; owner: { kind: 'bot' | 'flow'; id: string } };
  pushService?: RemotePushService;
  readPrincipalUsage?: PrincipalUsageReader;
  now: () => number;
  getSyncRevision: () => number;
  getSyncEpoch?: () => string;
  invokeHostAction: (action: string, input?: Data) => Promise<HostResponse>;
  buildEnrichedHostSummary: (policy: PrincipalAclPolicy) => Record<string, unknown>;
  buildAuthoritativeOrigin: (device: RemoteDeviceContext, policy: PrincipalAclPolicy) => Data;
  computePayloadEtag: (value: unknown) => string;
  negotiatedCapabilities: (deviceId: string) => Set<string>;
  notifyAclChanged: (principalId?: string) => void;
  onRelayMigrationAck?: (
    deviceId: string,
    ack: {
      revision: number;
      status: 'applied' | 'blocked';
      reason?: 'PINNED_TRANSPORT_UNAVAILABLE' | 'INVALID_ENDPOINT';
    },
  ) => void;
}

export type GatewayNativeActionHandler = (
  ctx: GatewayNativeActionContext,
  input: Data,
  device: RemoteDeviceContext,
  policy: PrincipalAclPolicy,
  action: string,
) => Promise<HostResponse | undefined>;
