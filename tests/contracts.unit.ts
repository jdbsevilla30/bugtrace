import { describe, expect, it, vi } from 'vitest';
import {
  addCoverage,
  commandSchema,
  eventSchema,
  limits,
  parseBatch,
  projectConsole,
} from '../lib/core/contracts';
import { EvidenceBuffer, type BatchReply } from '../lib/core/evidence-buffer';

const id = '0c4f2784-fc58-4bf8-aeaa-fd21c5529d1e';
const fields = {
  schemaVersion: 1,
  sessionId: id,
  seq: 1,
  elapsedMs: 0,
  page: 1,
};

describe('evidence contracts', () => {
  it.each([
    {
      kind: 'console',
      source: 'page',
      payload: { level: 'warn', argumentCount: 0 },
    },
    {
      kind: 'exception',
      source: 'page',
      payload: { type: 'uncaught', line: 2, column: 1 },
    },
    {
      kind: 'interaction',
      source: 'page',
      payload: { action: 'submit', element: 'form' },
    },
    {
      kind: 'navigation',
      source: 'browser',
      payload: { type: 'full-document', route: 2 },
    },
    {
      kind: 'request',
      source: 'browser',
      payload: {
        method: 'GET',
        resource: 'script',
        outcome: 'failed',
        durationMs: null,
        status: null,
      },
    },
    {
      kind: 'screenshot',
      source: 'browser',
      payload: { attachmentId: id, width: 1, height: 1, bytes: 1 },
    },
    {
      kind: 'coverage',
      source: 'session',
      payload: { reason: 'worker-restart', dropped: null },
    },
  ])('validates $kind and refuses extra data', (variant) => {
    expect(eventSchema.safeParse({ ...fields, ...variant }).success).toBe(true);
    expect(
      eventSchema.safeParse({ ...fields, ...variant, documentId: id }).success,
    ).toBe(false);
    expect(
      eventSchema.safeParse({
        ...fields,
        ...variant,
        payload: { ...variant.payload, url: 'https://fixture.invalid/secret' },
      }).success,
    ).toBe(false);
    expect(
      eventSchema.safeParse({ ...fields, ...variant, elapsedMs: -1 }).success,
    ).toBe(false);
  });

  it('caps console projection and keeps unknown gaps distinct from known drops', () => {
    expect(projectConsole('info', 5000)).toEqual({
      kind: 'console',
      payload: { level: 'info', argumentCount: 255 },
    });
    expect(projectConsole('info', -1)).toEqual({
      kind: 'console',
      payload: { level: 'info', argumentCount: 0 },
    });
    let coverage = addCoverage({}, 'worker-restart', null);
    coverage = addCoverage(coverage, 'overflow', 2);
    expect(addCoverage(coverage, 'overflow', 3)).toEqual({
      'worker-restart': null,
      overflow: 5,
    });
  });

  it('separates the strict bridge and command schemas', () => {
    const batch = {
      type: 'evidence',
      bridgeVersion: 1,
      sessionId: id,
      batchSeq: 1,
      entries: [projectConsole('log', 1)],
      dropped: 0,
    };
    expect(parseBatch(batch)).toEqual(batch);
    expect(
      parseBatch({
        ...batch,
        entries: Array(limits.batch + 1).fill(batch.entries[0]),
      }),
    ).toBeUndefined();
    expect(
      parseBatch({ ...batch, entries: [{ kind: 'request', payload: {} }] }),
    ).toBeUndefined();
    expect(parseBatch({ ...batch, batchSeq: 0 })).toBeUndefined();
    expect(parseBatch({ type: 'stop', sessionId: id })).toBeUndefined();
    expect(commandSchema.safeParse(batch).success).toBe(false);
  });
});

describe('document producer buffer', () => {
  it('caps a 10,000-event burst, tracks drops and retries the same batch', async () => {
    const buffer = new EvidenceBuffer(id, 1000, () => 10);
    for (let index = 0; index < 10_000; index++)
      buffer.offer(projectConsole('log', index));
    expect(buffer.batchReady).toBe(true);
    const send = vi
      .fn<(batch: unknown) => Promise<BatchReply>>()
      .mockRejectedValueOnce(new Error('Lost acknowledgement'))
      .mockResolvedValueOnce({ state: 'retry' })
      .mockResolvedValueOnce({ state: 'committed', through: 1 });
    await buffer.flush(send);
    await buffer.flush(send);
    await buffer.flush(send);
    const first = send.mock.calls[0]?.[0];
    expect(first).toMatchObject({
      batchSeq: 1,
      dropped: 10_000 - limits.pending,
    });
    expect(
      send.mock.calls.slice(0, 3).every(([batch]) => batch === first),
    ).toBe(true);
    for (let seq = 2; seq <= 4; seq++) {
      send.mockResolvedValueOnce({ state: 'committed', through: seq });
      await buffer.flush(send);
    }
    await buffer.flush(send);
    expect(send).toHaveBeenCalledTimes(6);
    expect(send.mock.calls[5]?.[0]).toMatchObject({
      batchSeq: 4,
      entries: Array(limits.batch).fill(expect.anything()),
      dropped: 0,
    });
  });

  it('allows one in-flight send and discards pending evidence at expiry', async () => {
    let now = 0;
    const buffer = new EvidenceBuffer(id, 1000, () => now);
    buffer.offer(projectConsole('log', 1));
    let acknowledge: (reply: BatchReply) => void = () => {};
    const send = vi.fn(
      () =>
        new Promise<BatchReply>((resolve) => {
          acknowledge = resolve;
        }),
    );
    const pending = buffer.flush(send);
    await buffer.flush(send);
    expect(send).toHaveBeenCalledTimes(1);
    acknowledge({ state: 'committed', through: 1 });
    await pending;
    now = 1000;
    buffer.offer(projectConsole('log', 2));
    await buffer.flush(send);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
