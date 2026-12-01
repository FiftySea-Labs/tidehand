import type { TransportLink } from './transport';
import type { RemoteLane } from './types';

export const BULK_HIGH_WATER_BYTES = 512 * 1024;
export const MAX_CONTROL_WINDOW = 64;

export interface ScheduledItem {
  id: string;
  lane: RemoteLane;
  data: string;
  transferId?: string;
  /** True when the control item requires peer ack and should re-flush on route switch. */
  reliable?: boolean;
}

/**
 * Dual-lane priority scheduler preventing head-of-line blocking (M02).
 *
 * - `control` frames always preempt `bulk` chunks and maintain a bounded
 *   reliable re-flush buffer so switching between LAN and Relay never drops
 *   unacknowledged interactive commands or approvals.
 * - `bulk` chunks dispatch only when the control queue is empty and the
 *   underlying socket's bufferedAmount is below BULK_HIGH_WATER_BYTES (512 KiB).
 */
export class DualLaneScheduler {
  private link: TransportLink | null = null;
  private cleanups: Array<() => void> = [];
  private readonly controlQueue: ScheduledItem[] = [];
  private readonly bulkQueue: ScheduledItem[] = [];
  private readonly unackedControl = new Map<string, ScheduledItem>();
  private readonly seenIds = new Set<string>();
  private readonly seenOrder: string[] = [];
  private readonly maxSeenIds: number;

  constructor(options?: { maxSeenIds?: number }) {
    this.maxSeenIds = options?.maxSeenIds ?? 1024;
  }

  get activeMode() {
    return this.link?.mode ?? null;
  }

  get pendingControlCount(): number {
    return this.controlQueue.length;
  }

  get pendingBulkCount(): number {
    return this.bulkQueue.length;
  }

  get unackedControlCount(): number {
    return this.unackedControl.size;
  }

  /**
   * Attaches a new active transport link (e.g. during LAN <-> Relay handoff)
   * and re-enqueues any unacknowledged reliable control frames at the head.
   */
  attachLink(next: TransportLink): void {
    this.detachLink(false);
    this.link = next;
    this.cleanups.push(next.onDrain(() => this.pump()));
    this.cleanups.push(next.onOpen(() => this.pump()));

    if (this.unackedControl.size > 0) {
      const replay = [...this.unackedControl.values()];
      this.controlQueue.unshift(...replay);
    }
    this.pump();
  }

  detachLink(closeExisting = true): void {
    for (const off of this.cleanups) off();
    this.cleanups = [];
    const prev = this.link;
    this.link = null;
    if (closeExisting && prev) prev.close(1000, 'route_switched');
  }

  enqueue(item: ScheduledItem): boolean {
    if (item.lane === 'control') {
      if (this.controlQueue.length + this.unackedControl.size >= MAX_CONTROL_WINDOW) {
        return false;
      }
      this.controlQueue.push(item);
    } else {
      this.bulkQueue.push(item);
    }
    this.pump();
    return true;
  }

  /** Marks a reliable control message as acknowledged by the peer. */
  acknowledge(id: string): void {
    this.unackedControl.delete(id);
  }

  /** Deduplicates inbound message IDs across route switches (at-most-once delivery). */
  acceptInboundId(id: string): boolean {
    if (this.seenIds.has(id)) return false;
    this.seenIds.add(id);
    this.seenOrder.push(id);
    while (this.seenOrder.length > this.maxSeenIds) {
      const evicted = this.seenOrder.shift();
      if (evicted) this.seenIds.delete(evicted);
    }
    return true;
  }

  /** Cancels all queued bulk chunks belonging to a specific transferId. */
  cancelTransfer(transferId: string): number {
    let removed = 0;
    for (let i = this.bulkQueue.length - 1; i >= 0; i--) {
      if (this.bulkQueue[i]!.transferId === transferId) {
        this.bulkQueue.splice(i, 1);
        removed++;
      }
    }
    return removed;
  }

  pump(): void {
    const link = this.link;
    if (!link) return;

    // 1. Always drain control lane first with absolute preemption.
    while (this.controlQueue.length > 0) {
      const next = this.controlQueue.shift()!;
      if (next.reliable) {
        this.unackedControl.set(next.id, next);
      }
      try {
        link.send('control', next.data);
      } catch {
        this.controlQueue.unshift(next);
        return;
      }
    }

    // 2. Dispatch bulk lane only when control queue is empty and socket buffer is healthy.
    while (this.controlQueue.length === 0 && this.bulkQueue.length > 0) {
      if (link.bufferedAmount() >= BULK_HIGH_WATER_BYTES) return;
      const next = this.bulkQueue.shift()!;
      try {
        link.send('bulk', next.data);
      } catch {
        this.bulkQueue.unshift(next);
        return;
      }
    }
  }
}
