/**
 * Pure countdown formatter for ephemeral pairing QR / URI expiration (M04 / P2-3).
 */
export interface PairCountdownState {
  remainingSec: number;
  expired: boolean;
  label: string;
}

export function formatPairCountdown(expiresAtMs: number | undefined, nowMs = Date.now()): PairCountdownState | null {
  if (typeof expiresAtMs !== 'number' || !Number.isFinite(expiresAtMs) || expiresAtMs <= 0) {
    return null;
  }
  const diffMs = expiresAtMs - nowMs;
  if (diffMs <= 0) {
    return { remainingSec: 0, expired: true, label: '00:00' };
  }
  const remainingSec = Math.ceil(diffMs / 1000);
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return {
    remainingSec,
    expired: false,
    label: `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`,
  };
}
