import { InboxPage } from './inbox/InboxPage';
export { isPending } from './live-types';

/**
 * Desktop Operations Inbox (`/inbox`) entry point.
 * Delegates to the Unified Inbox flat triage workspace while preserving `isPending` export.
 */
export function DesktopAttention(props: { remoteActive?: boolean; onClose?: () => void }) {
  return <InboxPage remoteActive={props.remoteActive} onClose={props.onClose} />;
}
