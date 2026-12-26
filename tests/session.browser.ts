import { chromium, expect, test, type Page } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  limits,
  reportSchema,
  type BridgeBatch,
  type Command,
  type Report,
} from '../lib/core/contracts';
import { fixtureOrigin, fixturePath } from '../lib/probe';

const fixtureUrl = fixtureOrigin + fixturePath;

async function launch(profile: string) {
  const stable = process.env.BUGTRACE_CHROME_STABLE === '1';
  const context = await chromium.launchPersistentContext(profile, {
    channel: stable ? 'chrome' : 'chromium',
    headless: !stable,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-unsafe-extension-debugging'],
  });
  try {
    const cdp = await context.browser()!.newBrowserCDPSession();
    const { id } = await cdp.send('Extensions.loadUnpacked', {
      path: resolve('.output/chrome-mv3'),
    });
    const ui = await context.newPage();
    await ui.goto(`chrome-extension://${id}/session.html`);
    const send = (command: Command) =>
      ui.evaluate((value) => chrome.runtime.sendMessage(value), command);
    const status = () => send({ type: 'status' });
    const history = () => send({ type: 'history' });
    const report = (sessionId: string): Promise<Report> =>
      send({ type: 'report', sessionId });
    async function action(page: Page) {
      await page.bringToFront();
      const { targetInfos } = await cdp.send('Target.getTargets', {
        filter: [{ type: 'tab' }],
      });
      const target = targetInfos.find(({ url }) => url === page.url());
      if (!target) throw new Error('Missing tab target');
      await cdp.send('Extensions.triggerAction', {
        id,
        targetId: target.targetId,
      });
    }
    async function start() {
      const fixture = await context.newPage();
      await fixture.goto(fixtureUrl);
      await action(fixture);
      await expect.poll(status).toMatchObject({ active: { eventCount: 0 } });
      const sessionId: string = (await status()).active.id;
      return { fixture, sessionId };
    }
    async function batch(fixture: Page, message: BridgeBatch, frameId = 0) {
      return ui.evaluate(
        async ({ url, message, frameId }) => {
          const [tab] = await chrome.tabs.query({ url });
          if (tab?.id === undefined)
            throw new Error('No grant for test target');
          const [response] = await chrome.scripting.executeScript({
            target: { tabId: tab.id, frameIds: [frameId] },
            func: (payload) =>
              chrome.runtime.sendMessage(payload).catch(() => undefined),
            args: [message],
          });
          return response?.result;
        },
        { url: fixture.url(), message, frameId },
      );
    }
    return {
      cdp,
      context,
      ui,
      action,
      start,
      batch,
      send,
      status,
      history,
      report,
    };
  } catch (error) {
    await context.close();
    throw error;
  }
}

function evidence(
  sessionId: string,
  batchSeq: number,
  count = 1,
  dropped = 0,
): BridgeBatch {
  return {
    type: 'evidence',
    bridgeVersion: 1,
    sessionId,
    batchSeq,
    dropped,
    entries: Array.from({ length: count }, () => ({
      kind: 'console',
      payload: { level: 'log', argumentCount: 1 },
    })),
  };
}

async function database(
  page: Page,
  operation:
    | 'collision'
    | 'clear-collision'
    | 'seed-retention'
    | 'counts'
    | 'seed-budget'
    | 'seed-rate'
    | 'seed-limit',
  sessionId = '',
) {
  return page.evaluate(
    async ({ operation, sessionId, limits }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('bugtrace');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        const transaction = db.transaction(
          ['sessions', 'events', 'attachments'],
          'readwrite',
        );
        const complete = new Promise<void>((resolve, reject) => {
          transaction.oncomplete = () => resolve();
          transaction.onabort = () => reject(transaction.error);
        });
        const sessions = transaction.objectStore('sessions');
        const events = transaction.objectStore('events');
        const attachments = transaction.objectStore('attachments');
        if (operation === 'collision') events.add({ sessionId, seq: 3 });
        if (operation === 'clear-collision') events.delete([sessionId, 3]);
        if (operation === 'seed-rate' || operation === 'seed-limit') {
          const read = sessions.get(sessionId);
          read.onsuccess = () =>
            sessions.put({
              ...read.result,
              ...(operation === 'seed-rate'
                ? {
                    rateSecond: Math.floor(Date.now() / 1000) + 60,
                    rateCount: limits.eventsPerSecond,
                  }
                : {
                    rateSecond: 0,
                    rateCount: 0,
                    eventBytes: limits.eventBytes - 1,
                  }),
            });
        }
        if (operation === 'seed-retention' || operation === 'seed-budget') {
          const now = Date.now();
          const budget = operation === 'seed-budget';
          for (let index = 0; index < (budget ? 3 : 28); index++) {
            const id = crypto.randomUUID();
            const endedAt =
              now -
              (index === 0 && !budget
                ? limits.retentionMs + 300_000
                : (100 - index) * 1000);
            sessions.add({
              id,
              state: 'final',
              endedAt,
              startedAt: endedAt - 2000,
              endReason: 'stopped',
              coverage: {},
              environment: {
                browser: null,
                os: null,
                viewportWidth: null,
                viewportHeight: null,
                devicePixelRatio: null,
              },
              eventCount: 1,
              payloadBytes: budget ? 20 * 1024 ** 2 : 1000,
            });
            events.add({ sessionId: id, seq: 1 });
            attachments.add({
              sessionId: id,
              id: crypto.randomUUID(),
              png: new Blob(['synthetic attachment']),
            });
          }
        }
        const sessionRows = sessions.getAll();
        const eventRows = events.getAll();
        const imageRows = attachments.getAll();
        await complete;
        return {
          sessions: sessionRows.result,
          events: eventRows.result,
          attachments: imageRows.result,
        };
      } finally {
        db.close();
      }
    },
    { operation, sessionId, limits },
  );
}

test('BT-01 serializes Start and Stop, rebinds reloads and preserves evidence on tab exits', async () => {
  const app = await launch('');
  try {
    const { fixture, sessionId } = await app.start();
    await app.action(fixture);
    await app.action(fixture);
    expect((await app.status()).active.id).toBe(sessionId);
    expect(await app.history()).toEqual([]);
    expect(await app.batch(fixture, evidence(sessionId, 1))).toMatchObject({
      state: 'committed',
      through: 1,
    });
    expect(await app.batch(fixture, evidence(sessionId, 1))).toMatchObject({
      state: 'committed',
      through: 1,
    });
    expect(await app.batch(fixture, evidence(sessionId, 3))).toMatchObject({
      state: 'out-of-order',
      expected: 2,
    });

    await fixture.reload();
    await expect
      .poll(async () => (await app.status()).active?.eventCount)
      .toBe(2);
    expect(await app.batch(fixture, evidence(sessionId, 1))).toMatchObject({
      state: 'committed',
      through: 1,
    });
    await Promise.all([
      app.send({ type: 'stop', sessionId }),
      app.send({ type: 'stop', sessionId }),
    ]);
    expect(await app.history()).toHaveLength(1);
    const report = reportSchema.parse(await app.report(sessionId));
    expect(report.endReason).toBe('stopped');
    expect(report.coverage.reinjecting).toBeNull();
    expect(
      report.events.map(({ seq, page, kind }) => [seq, page, kind]),
    ).toEqual([
      [1, 1, 'console'],
      [2, 2, 'navigation'],
      [3, 2, 'console'],
    ]);
    expect(await app.batch(fixture, evidence(sessionId, 2))).toBeNull();
    await fixture.close();

    const next = await app.start();
    await app.send({ type: 'stop', sessionId });
    expect((await app.status()).active.id).toBe(next.sessionId);
    await app.batch(next.fixture, evidence(next.sessionId, 1));
    await next.fixture.close();
    await expect
      .poll(() => app.report(next.sessionId))
      .toMatchObject({ endReason: 'tab-closed', events: [{ seq: 1 }] });

    const across = await app.start();
    await app.batch(across.fixture, evidence(across.sessionId, 1));
    await across.fixture.locator('#cross-origin').click();
    await expect
      .poll(() => app.report(across.sessionId))
      .toMatchObject({
        endReason: expect.stringMatching(/^(origin-changed|access-lost)$/),
        events: [{ seq: 1 }],
      });
  } finally {
    await app.context.close();
  }
});

test('BT-10 rejects oversized batches, bounds burst ingest and rolls back a failed write', async () => {
  const app = await launch('');
  try {
    const { fixture, sessionId } = await app.start();
    expect(
      await app.batch(fixture, evidence(sessionId, 1, limits.batch + 1)),
    ).toEqual({ state: 'rejected' });

    const forged = evidence(sessionId, 1);
    const entry = forged.entries[0];
    if (entry?.kind !== 'console') throw new Error('Expected a console entry');
    Object.assign(entry.payload, { raw: 'synthetic-console-secret' });
    expect(await app.batch(fixture, forged)).toEqual({ state: 'rejected' });
    expect(
      await app.batch(fixture, evidence(sessionId, 1, 1, 9968)),
    ).toMatchObject({ state: 'committed' });
    expect(await app.status()).toMatchObject({
      active: { eventCount: 1, coverage: { overflow: 9968 } },
    });

    await database(app.ui, 'collision', sessionId);
    const failed = await app.batch(fixture, evidence(sessionId, 2, 2));
    expect(failed).toMatchObject({
      error: expect.stringContaining('local storage failed'),
    });
    const rolledBack = await database(app.ui, 'clear-collision', sessionId);
    expect(rolledBack.events).toMatchObject([{ sessionId, seq: 1 }]);
    expect(rolledBack.sessions).toMatchObject([
      { eventCount: 1, batchSeq: 1, state: 'final' },
    ]);
    const report = await app.report(sessionId);
    expect(report).toMatchObject({
      endReason: 'storage-failure',
      coverage: { 'storage-failure': null },
      events: [{ seq: 1 }],
    });
    expect(JSON.stringify(report)).not.toContain('synthetic-console-secret');
  } finally {
    await app.context.close();
  }
});

test('BT-10 records rate-limit drops and finalizes at the event byte limit', async () => {
  const app = await launch('');
  try {
    const { fixture, sessionId } = await app.start();
    await app.batch(fixture, evidence(sessionId, 1));
    await database(app.ui, 'seed-rate', sessionId);
    expect(
      await app.batch(fixture, evidence(sessionId, 2, limits.batch)),
    ).toMatchObject({ state: 'committed', through: 2 });
    expect(await app.status()).toMatchObject({
      active: { eventCount: 1, coverage: { 'rate-limit': limits.batch } },
    });
    await database(app.ui, 'seed-limit', sessionId);
    expect(await app.batch(fixture, evidence(sessionId, 3))).toMatchObject({
      state: 'committed',
      through: 3,
      finalized: true,
    });
    expect(await app.report(sessionId)).toMatchObject({
      endReason: 'recording-limit',
      coverage: { 'rate-limit': limits.batch, 'recording-limit': 1 },
      events: [{ seq: 1 }],
    });
  } finally {
    await app.context.close();
  }
});

test('BT-10 retries a failed finalization and keeps the earlier commit', async () => {
  const app = await launch('');
  try {
    const { fixture, sessionId } = await app.start();
    await app.batch(fixture, evidence(sessionId, 1));
    const worker = app.context
      .serviceWorkers()
      .find((item) => item.url().endsWith('/background.js'));
    if (!worker)
      throw new Error('Background worker is unavailable for fault injection');
    await worker.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      let failures = 2;
      IDBObjectStore.prototype.put = function (value, key) {
        if (
          this.name === 'sessions' &&
          value.state === 'final' &&
          failures > 0
        ) {
          failures--;
          throw new DOMException(
            'Synthetic quota failure',
            'QuotaExceededError',
          );
        }
        return put.call(this, value, key);
      };
    });
    expect(await app.send({ type: 'stop', sessionId })).toMatchObject({
      error: expect.stringContaining('retry'),
    });
    expect((await database(app.ui, 'counts')).sessions).toMatchObject([
      { id: sessionId, state: 'active', eventCount: 1 },
    ]);
    expect(await app.status()).toMatchObject({
      last: {
        id: sessionId,
        state: 'final',
        endReason: 'storage-failure',
        eventCount: 1,
      },
    });
    expect(await app.report(sessionId)).toMatchObject({ events: [{ seq: 1 }] });
  } finally {
    await app.context.close();
  }
});

test('BT-07 and BT-10 recover finalized and interrupted evidence across a browser restart', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'bugtrace-phase1-'));
  try {
    const before = await launch(profile);
    let stoppedId: string;
    let interruptedId: string;
    try {
      const stopped = await before.start();
      stoppedId = stopped.sessionId;
      await before.batch(stopped.fixture, evidence(stoppedId, 1));
      await before.send({ type: 'stop', sessionId: stoppedId });
      await stopped.fixture.close();
      const interrupted = await before.start();
      interruptedId = interrupted.sessionId;
      expect(
        await before.batch(interrupted.fixture, evidence(interruptedId, 1)),
      ).toMatchObject({ state: 'committed' });
      // Lose the browser process without letting tab-close handlers finalize the draft.
      await Promise.all([
        before.context.waitForEvent('close'),
        before.cdp.send('Browser.crash').catch(() => {}),
      ]);
    } finally {
      await before.context.close().catch(() => {});
    }
    const after = await launch(profile);
    try {
      expect(await after.report(stoppedId)).toMatchObject({
        endReason: 'stopped',
        events: [{ seq: 1 }],
      });
      expect(await after.report(interruptedId)).toMatchObject({
        endReason: 'interrupted',
        events: [{ seq: 1 }],
      });
      expect(await after.history()).toHaveLength(2);
      await after.send({ type: 'delete', sessionId: stoppedId });
      expect(await after.history()).toHaveLength(1);
      expect((await database(after.ui, 'counts')).events).toMatchObject([
        { sessionId: interruptedId },
      ]);
    } finally {
      await after.context.close();
    }
  } finally {
    await rm(profile, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  }
});

test('BT-07 prunes expired and over-budget history with its events and attachments', async () => {
  const app = await launch('');
  try {
    await app.status();
    const seeded = await database(app.ui, 'seed-retention');
    const remaining = await app.history();
    expect(remaining).toHaveLength(limits.reports);
    const earliest = seeded.sessions
      .sort((a, b) => a.endedAt - b.endedAt)
      .slice(0, 3);
    for (const row of earliest)
      expect(
        remaining.some(
          (item: { sessionId: string }) => item.sessionId === row.id,
        ),
      ).toBe(false);
    const tables = await database(app.ui, 'counts');
    for (const table of [tables.events, tables.attachments]) {
      expect(table).toHaveLength(limits.reports);
      for (const row of earliest)
        expect(table.some((item) => item.sessionId === row.id)).toBe(false);
    }
    await app.send({ type: 'delete', sessionId: remaining[0].sessionId });
    expect((await database(app.ui, 'counts')).attachments).toHaveLength(
      limits.reports - 1,
    );
    await app.send({ type: 'delete-all' });
    expect(await database(app.ui, 'counts')).toEqual({
      sessions: [],
      events: [],
      attachments: [],
    });

    const budget = await database(app.ui, 'seed-budget');
    const oldest = budget.sessions.sort((a, b) => a.endedAt - b.endedAt)[0];
    const kept = await app.history();
    expect(kept).toHaveLength(2);
    expect(
      kept.some((row: { sessionId: string }) => row.sessionId === oldest.id),
    ).toBe(false);
    expect((await database(app.ui, 'counts')).attachments).toHaveLength(2);
  } finally {
    await app.context.close();
  }
});
