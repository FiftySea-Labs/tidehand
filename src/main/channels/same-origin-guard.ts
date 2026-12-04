/**
 * Enforces the Same-Origin Outbound Isolation invariant for external IM runs.
 *
 * When an IM-originated turn is running in a session, any non-IM intervention
 * (Desktop chat input, Mobile input, steered message, schedule, or local API)
 * entering that same session immediately revokes external IM outbound
 * eligibility for all active IM runs in that session so private replies never
 * leak to external chats.
 */
export class SameOriginOutboundGuard {
  private readonly activeBySession = new Map<string, Set<string>>();
  private readonly sessionByRun = new Map<string, string>();
  private readonly revokedRuns = new Set<string>();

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
   * Returns the list of revoked IM `runId`s (for optional audit logging).
   */
  revokeSession(sessionId: string): string[] {
    const active = this.activeBySession.get(sessionId);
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
