import { limits, type BridgeBatch, type BridgeEntry } from './contracts';

export type BatchReply =
  | { state: 'committed'; through: number; finalized?: boolean }
  | { state: 'retry' | 'inactive' | 'out-of-order' | 'rejected' }
  | { error: string };

/** One buffer per bound document. Producers schedule flush at flushMs or a full batch. */
export class EvidenceBuffer {
  private readonly pending: BridgeEntry[] = [];
  private dropped = 0;
  private sequence = 1;
  private retry?: BridgeBatch;
  private sending = false;
  private closed = false;

  constructor(
    private readonly sessionId: string,
    private readonly expires: number,
    private readonly now = Date.now,
  ) {}

  offer(entry: BridgeEntry) {
    if (this.closed || this.now() >= this.expires) return;
    if (this.pending.length < limits.pending) this.pending.push(entry);
    else this.dropped = Math.min(this.dropped + 1, 0x7fffffff);
  }

  get batchReady() {
    return this.pending.length >= limits.batch;
  }

  get hasWork() {
    return Boolean(this.retry || this.pending.length || this.dropped);
  }

  get isClosed() {
    return this.closed;
  }

  close() {
    this.closed = true;
    this.pending.length = 0;
    this.retry = undefined;
    this.dropped = 0;
  }

  async flush(send: (batch: BridgeBatch) => Promise<BatchReply>) {
    if (this.now() >= this.expires) this.close();
    if (this.closed || this.sending) return;
    if (!this.retry) {
      if (!this.pending.length && !this.dropped) return;
      this.retry = {
        type: 'evidence',
        bridgeVersion: 1,
        sessionId: this.sessionId,
        batchSeq: this.sequence,
        entries: this.pending.splice(0, limits.batch),
        dropped: this.dropped,
      };
      this.dropped = 0;
    }
    this.sending = true;
    try {
      const reply = await send(this.retry);
      if (
        'state' in reply &&
        reply.state === 'committed' &&
        reply.through === this.sequence
      ) {
        this.retry = undefined;
        this.sequence++;
        if (reply.finalized) this.close();
      } else if (!('state' in reply) || reply.state !== 'retry') {
        this.close();
      }
    } catch {
      // A disconnected worker may have committed before the reply was lost.
      // Retry the identical batch so the repository can acknowledge it once.
    } finally {
      this.sending = false;
    }
  }
}
