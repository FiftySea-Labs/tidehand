/**
 * Enforces the Same-Origin Outbound Isolation invariant for external IM runs.
 *
 * When an IM-originated turn is running in a session, any non-IM intervention
 * (Desktop chat input, Mobile input, steered message, schedule, or local API)
 * entering that same session immediately revokes external IM outbound
 * eligibility for all active IM runs in that session so private replies never
 * leak to external chats.
 */
const MAX_TRACKED_NON_IM_SESSIONS = 2000;

export class SameOriginOutboundGuard {
  private readonly activeBySession = new Map<string, Set<string>>();
  private readonly sessionByRun = new Map<string, string>();
  private readonly revokedRuns = new Set<string>();
  // Monotonic timestamp of the latest non-IM intervention per session (LRU capped at 2,000).
  private readonly lastNonImActivityBySession = new Map<string, number>();

  trackRun(sessionId: string, runId: string): void {
    const cleanSession = sessionId.trim();
    const cleanRun = runId.trim();
    if (!cleanSession || !cleanRun) return;
    let set = this.activeBySession.get(cleanSession);
    if (!set) {
      set = new Set();
      this.activeBySession.set(cleanSession, set);
    }
    set.add(cleanRun);
    this.sessionByRun.set(cleanRun, cleanSession);
  }

  /**
   * Called whenever a non-IM actor writes to or starts a run in `sessionId`.
   * Records a persistent session revocation watermark (for async wakeups created later)
   * and returns the list of currently active IM `runId`s revoked immediately.
   */
  revokeSession(sessionId: string, now = Date.now()): string[] {
    const clean = sessionId.trim();
    if (!clean) return [];
    const prev = this.lastNonImActivityBySession.get(clean) ?? 0;
    this.lastNonImActivityBySession.delete(clean);
    this.lastNonImActivityBySession.set(clean, Math.max(prev, now));
    if (this.lastNonImActivityBySession.size > MAX_TRACKED_NON_IM_SESSIONS) {
      const oldest = this.lastNonImActivityBySession.keys().next().value;
      if (oldest) this.lastNonImActivityBySession.delete(oldest);
    }

    const active = this.activeBySession.get(clean);
    if (!active || active.size === 0) return [];
    const revoked: string[] = [];
    for (const runId of active) {
      if (!this.revokedRuns.has(runId)) {
        this.revokedRuns.add(runId);
        revoked.push(runId);
      }
    }
    return revoked;
  }

  canDeliver(runId: string): boolean {
    return !this.revokedRuns.has(runId);
  }

  canDeliverForSession(sessionId: string, originStartedAt: number, runId?: string): boolean {
    if (runId && this.revokedRuns.has(runId)) return false;
    const clean = sessionId.trim();
    if (!clean) return true;
    const lastNonIm = this.lastNonImActivityBySession.get(clean);
    if (lastNonIm !== undefined && lastNonIm >= originStartedAt) return false;
    return true;
  }

  releaseRun(runId: string): void {
    const sessionId = this.sessionByRun.get(runId);
    if (sessionId) {
      const set = this.activeBySession.get(sessionId);
      set?.delete(runId);
      if (set && set.size === 0) this.activeBySession.delete(sessionId);
      this.sessionByRun.delete(runId);
    }
    this.revokedRuns.delete(runId);
  }
}
