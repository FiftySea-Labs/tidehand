const WARM_SNAPSHOT_TTL_MS = 2500;
export function tryReadWarmSnapshotSlice(
  warmSnapshotByHost: Map<string, { fetchedAt: number; data: Record<string, unknown> }>,
  now: () => number,
  hostId: string,
  action: string,
  input: Record<string, unknown>,
): { hit: true; value: unknown } | { hit: false } {
  if (Object.keys(input).length > 0) return { hit: false };
  const cached = warmSnapshotByHost.get(hostId);
  if (!cached) return { hit: false };
  if (now() - cached.fetchedAt > WARM_SNAPSHOT_TTL_MS) {
    warmSnapshotByHost.delete(hostId);
    return { hit: false };
  }
  const data = cached.data;
  if (action === 'attention.list' && Array.isArray(data.attentions)) return { hit: true, value: data.attentions };
  if (action === 'botGroups.list' && Array.isArray(data.botGroups)) return { hit: true, value: data.botGroups };
  if (action === 'flowGroups.list' && Array.isArray(data.flowGroups)) return { hit: true, value: data.flowGroups };
  if (action === 'sidebarPrefs.get' && data.sidebarPrefs !== undefined) return { hit: true, value: data.sidebarPrefs };
  if (action === 'groupChats.list' && Array.isArray(data.groupChats)) return { hit: true, value: data.groupChats };
  return { hit: false };
}
