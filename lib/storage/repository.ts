import Dexie, { type Table } from 'dexie';
import {
  addCoverage,
  encodedBytes,
  limits,
  pngPrefix,
  reportSummarySchema,
  type BridgeBatch,
  type Coverage,
  type CoverageReason,
  type EndReason,
  type Environment,
  type Evidence,
  type Report,
} from '../core/contracts';

export const databaseName = 'bugtrace';
export const databaseVersion = 1;
const draftSlot = 'recording';

interface Session {
  id: string;
  slot?: typeof draftSlot;
  state: 'pending' | 'active' | 'final';
  startedAt: number;
  endedAt?: number;
  endReason?: EndReason;
  environment: Environment;
  coverage: Coverage;
  eventCount: number;
  eventBytes: number;
  payloadBytes: number;
  page: number;
  route: number;
  batchSeq: number;
  rateSecond: number;
  rateCount: number;
  image?: Extract<Evidence, { kind: 'screenshot' }>['payload'];
}
export type SessionStatus = Pick<
  Session,
  'id' | 'state' | 'startedAt' | 'eventCount' | 'coverage' | 'endReason'
>;
type Attachment = { id: string; sessionId: string; png: Blob };

function status(row: Session): SessionStatus {
  const { id, state, startedAt, eventCount, coverage, endReason } = row;
  return { id, state, startedAt, eventCount, coverage, endReason };
}

function summary(row: Session) {
  return reportSummarySchema.parse({
    formatVersion: 1,
    sessionId: row.id,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    endReason: row.endReason,
    environment: row.environment,
    coverage: row.coverage,
  });
}

export class Repository {
  private readonly db: Dexie;
  private readonly sessions: Table<Session, string>;
  private readonly events: Table<Evidence, [string, number]>;
  private readonly attachments: Table<Attachment, string>;

  constructor(
    name = databaseName,
    private readonly now = Date.now,
  ) {
    this.db = new Dexie(name);
    this.db.version(databaseVersion).stores({
      sessions: 'id,&slot,[state+endedAt]',
      events: '[sessionId+seq],sessionId',
      attachments: 'id,&sessionId',
    });
    this.sessions = this.db.table('sessions');
    this.events = this.db.table('events');
    this.attachments = this.db.table('attachments');
  }

  draft() {
    return this.sessions.where('slot').equals(draftSlot).first();
  }

  async create(id: string, environment: Environment) {
    const startedAt = this.now();
    await this.sessions.add({
      id,
      slot: draftSlot,
      state: 'pending',
      startedAt,
      environment,
      coverage: {},
      eventCount: 0,
      eventBytes: 0,
      payloadBytes: 0,
      page: 1,
      route: 1,
      batchSeq: 0,
      rateSecond: 0,
      rateCount: 0,
    });
    return startedAt;
  }

  async activate(id: string) {
    return this.db.transaction('rw', this.sessions, async () => {
      const row = await this.sessions.get(id);
      if (row?.state !== 'pending')
        throw new Error('Pending draft unavailable');
      row.state = 'active';
      await this.sessions.put(row);
      return status(row);
    });
  }

  async recordCoverage(
    id: string,
    reason: CoverageReason,
    dropped: number | null,
  ) {
    await this.db.transaction('rw', this.sessions, async () => {
      const row = await this.sessions.get(id);
      if (!row || row.state === 'final') return;
      row.coverage = addCoverage(row.coverage, reason, dropped);
      await this.sessions.put(row);
    });
  }

  private eventFields(row: Session, now: number) {
    return {
      schemaVersion: 1 as const,
      sessionId: row.id,
      seq: row.eventCount + 1,
      elapsedMs: Math.min(limits.durationMs, Math.max(0, now - row.startedAt)),
      page: row.page,
    };
  }

  private append(row: Session, event: Evidence, events: Evidence[]) {
    const bytes = encodedBytes(event);
    if (
      row.eventCount >= limits.events ||
      row.eventBytes + bytes > limits.eventBytes
    )
      return false;
    events.push(event);
    row.eventCount++;
    row.eventBytes += bytes;
    return true;
  }

  private atLimit(row: Session) {
    return (
      row.eventCount >= limits.events || row.eventBytes >= limits.eventBytes
    );
  }

  async rebind(id: string, page: number) {
    return this.db.transaction(
      'rw',
      this.sessions,
      this.events,
      this.attachments,
      async () => {
        const row = await this.sessions.get(id);
        if (!row || row.state !== 'active' || page !== row.page + 1)
          throw new Error('Document binding unavailable');
        row.page = page;
        row.route++;
        row.batchSeq = 0;
        row.coverage = addCoverage(row.coverage, 'reinjecting', null);
        const now = this.now();
        const events: Evidence[] = [];
        const appended = this.append(
          row,
          {
            ...this.eventFields(row, now),
            kind: 'navigation',
            source: 'browser',
            payload: { type: 'full-document', route: row.route },
          },
          events,
        );
        const limit = !appended || this.atLimit(row);
        if (events.length) await this.events.bulkAdd(events);
        if (limit) {
          row.coverage = addCoverage(
            row.coverage,
            'recording-limit',
            appended ? 0 : 1,
          );
          await this.finish(row, 'recording-limit', now);
        } else {
          await this.sessions.put(row);
        }
        return limit ? status(row) : undefined;
      },
    );
  }

  async ingest(batch: BridgeBatch, page: number) {
    return this.db.transaction(
      'rw',
      this.sessions,
      this.events,
      this.attachments,
      async () => {
        const row = await this.sessions.get(batch.sessionId);
        if (!row || row.state !== 'active' || page !== row.page)
          return { state: 'inactive' } as const;
        if (batch.batchSeq <= row.batchSeq)
          return { state: 'committed', through: row.batchSeq } as const;
        if (batch.batchSeq !== row.batchSeq + 1)
          return { state: 'out-of-order', expected: row.batchSeq + 1 } as const;

        const now = this.now();
        if (now - row.startedAt >= limits.durationMs) {
          await this.finish(row, 'expired', now);
          return { state: 'inactive', terminal: status(row) } as const;
        }
        const second = Math.max(row.rateSecond, Math.floor(now / 1000));
        if (second > row.rateSecond) {
          row.rateSecond = second;
          row.rateCount = 0;
        }
        const allowed = Math.min(
          batch.entries.length,
          limits.eventsPerSecond - row.rateCount,
        );
        row.rateCount += allowed;
        if (allowed < batch.entries.length)
          row.coverage = addCoverage(
            row.coverage,
            'rate-limit',
            batch.entries.length - allowed,
          );
        if (batch.dropped)
          row.coverage = addCoverage(row.coverage, 'overflow', batch.dropped);

        const events: Evidence[] = [];
        for (const entry of batch.entries.slice(0, allowed)) {
          const fields = this.eventFields(row, now);
          const event: Evidence =
            entry.kind === 'navigation'
              ? {
                  ...fields,
                  source: 'page',
                  kind: 'navigation',
                  payload: { type: 'same-document', route: row.route + 1 },
                }
              : { ...fields, source: 'page', ...entry };
          if (!this.append(row, event, events)) break;
          if (entry.kind === 'navigation') row.route++;
        }
        row.batchSeq = batch.batchSeq;
        if (events.length) await this.events.bulkAdd(events);
        const limit = events.length < allowed || this.atLimit(row);
        if (limit) {
          row.coverage = addCoverage(
            row.coverage,
            'recording-limit',
            allowed - events.length,
          );
          await this.finish(row, 'recording-limit', now);
        } else {
          await this.sessions.put(row);
        }
        return {
          state: 'committed',
          through: row.batchSeq,
          terminal: limit ? status(row) : undefined,
        } as const;
      },
    );
  }

  private async finish(row: Session, reason: EndReason, now: number) {
    row.state = 'final';
    delete row.slot;
    row.endedAt = Math.max(row.startedAt, now);
    row.endReason = reason;
    if (reason === 'storage-failure' || reason === 'adapter-unavailable')
      row.coverage = addCoverage(row.coverage, reason, null);
    row.payloadBytes =
      encodedBytes(summary(row)) +
      row.eventBytes +
      (row.image?.bytes ?? 0) +
      encodedBytes(row.image ?? null) +
      2 +
      Math.max(0, row.eventCount - 1);
    await this.sessions.put(row);
    await this.pruneInTransaction(now);
  }

  async attachScreenshot(
    id: string,
    page: number,
    { png, width, height }: { png: Blob; width: number; height: number },
    signal: AbortSignal,
  ) {
    let cancel: (() => void) | undefined;
    return this.db
      .transaction(
        'rw',
        this.sessions,
        this.events,
        this.attachments,
        async (transaction) => {
          if (signal.aborted) return { saved: false };
          cancel = () => {
            if (transaction.active) transaction.abort();
          };
          signal.addEventListener('abort', cancel, { once: true });
          const row = await this.sessions.get(id);
          const now = this.now();
          if (
            row?.state !== 'active' ||
            row.page !== page ||
            row.image ||
            now - row.startedAt >= limits.durationMs
          )
            return { saved: false };

          const image = {
            attachmentId: crypto.randomUUID(),
            width,
            height,
            bytes: png.size,
          };
          const events: Evidence[] = [];
          if (
            !this.append(
              row,
              {
                ...this.eventFields(row, now),
                kind: 'screenshot',
                source: 'browser',
                payload: image,
              },
              events,
            )
          )
            return { saved: false };

          row.image = image;
          await this.attachments.add({
            id: image.attachmentId,
            sessionId: id,
            png,
          });
          await this.events.bulkAdd(events);
          const terminal = this.atLimit(row);
          if (terminal) {
            row.coverage = addCoverage(row.coverage, 'recording-limit', 0);
            await this.finish(row, 'recording-limit', now);
          } else await this.sessions.put(row);
          return { saved: true, terminal: terminal ? status(row) : undefined };
        },
      )
      .catch((error: unknown) => {
        if (
          signal.aborted &&
          error instanceof Error &&
          error.name === 'AbortError'
        )
          return { saved: false };
        throw error;
      })
      .finally(() => {
        if (cancel) signal.removeEventListener('abort', cancel);
      });
  }

  async finalize(id: string, reason: EndReason) {
    return this.db.transaction(
      'rw',
      this.sessions,
      this.events,
      this.attachments,
      async () => {
        const row = await this.sessions.get(id);
        if (!row) return;
        if (row.state !== 'final') await this.finish(row, reason, this.now());
        return status(row);
      },
    );
  }

  async finalizedStatus(id?: string) {
    const row = id
      ? await this.sessions.get(id)
      : await this.finalized().last();
    if (row?.state === 'final') return status(row);
  }

  private finalized() {
    return this.sessions
      .where('[state+endedAt]')
      .between(['final', 0], ['final', Dexie.maxKey], true, true);
  }

  private async remove(ids: string[]) {
    if (!ids.length) return;
    await this.events.where('sessionId').anyOf(ids).delete();
    await this.attachments.where('sessionId').anyOf(ids).delete();
    await this.sessions.bulkDelete(ids);
  }

  private async pruneInTransaction(now: number) {
    const rows = await this.finalized().toArray();
    let bytes = rows.reduce((total, row) => total + row.payloadBytes, 0);
    let remaining = rows.length;
    const evict: string[] = [];
    for (const row of rows) {
      if (
        row.endedAt! > now - limits.retentionMs &&
        remaining <= limits.reports &&
        bytes <= limits.reportBytes
      )
        break;
      evict.push(row.id);
      remaining--;
      bytes -= row.payloadBytes;
    }
    await this.remove(evict);
  }

  private maintain<T>(read: () => Promise<T>) {
    return this.db.transaction(
      'rw',
      this.sessions,
      this.events,
      this.attachments,
      async () => {
        await this.pruneInTransaction(this.now());
        return read();
      },
    );
  }

  prune() {
    return this.maintain(async () => {});
  }

  history() {
    return this.maintain(async () =>
      (await this.finalized().reverse().toArray()).map(summary),
    );
  }

  async report(id: string): Promise<Report | undefined> {
    const result = await this.maintain(async () => {
      const row = await this.sessions.get(id);
      if (row?.state !== 'final') return;
      const events = await this.events
        .where('[sessionId+seq]')
        .between([id, 1], [id, limits.events], true, true)
        .toArray();
      const attachment =
        row.image && (await this.attachments.get(row.image.attachmentId));
      const png =
        attachment?.sessionId === id &&
        attachment.png.type === 'image/png' &&
        attachment.png.size === row.image?.bytes
          ? attachment.png
          : undefined;
      const report: Report = {
        ...summary(row),
        events,
        ...(row.image ? { image: row.image } : {}),
      };
      return { report, png };
    });
    if (!result) return;
    const { report, png } = result;
    if (report.image && png)
      report.image.png =
        pngPrefix + new Uint8Array(await png.arrayBuffer()).toBase64();
    return report;
  }

  async deleteReports(id?: string) {
    await this.db.transaction(
      'rw',
      this.sessions,
      this.events,
      this.attachments,
      async () => {
        const rows = id
          ? [await this.sessions.get(id)]
          : await this.finalized().toArray();
        await this.remove(
          rows.flatMap((row) => (row?.state === 'final' ? [row.id] : [])),
        );
      },
    );
  }
}
