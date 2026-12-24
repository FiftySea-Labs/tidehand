import { InboxPage } from './inbox/InboxPage';
export { isPending } from './live-types';

/**
 * Desktop Operations Inbox (`/inbox`) entry point.
 * Delegates to the Unified Inbox flat triage workspace while preserving `isPending` export.
 */
export function DesktopAttention(props: {
  bots?: ReadonlyArray<{ id: string; name: string; archived?: boolean }>;
  remoteActive?: boolean;
  onClose?: () => void;
}) {
  return <InboxPage bots={props.bots} remoteActive={props.remoteActive} onClose={props.onClose} />;
}
