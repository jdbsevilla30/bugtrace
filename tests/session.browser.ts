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
    expect(await app.batch(fixture, evidence(sessionId, 2))).toEqual({
      state: 'inactive',
    });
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

test('BT-02, BT-04 and BT-05 capture structural diagnostics, reattach and tear down without storing secrets', async () => {
  const app = await launch('');
  try {
    const fixture = await app.context.newPage();
    await fixture.addInitScript(() => {
      const replacement = function (this: unknown, value: unknown) {
        if (value === 'synthetic-console-throw-secret') throw value;
        return { receiver: this, value };
      };
      console.info = replacement as typeof console.info;
      Object.assign(window, {
        originalConsole: {
          debug: console.debug,
          log: console.log,
          info: console.info,
          warn: console.warn,
          error: console.error,
        },
      });
    });
    await fixture.goto(
      fixtureUrl + '?synthetic-query-secret#synthetic-fragment-secret',
    );
    await fixture.evaluate(() => {
      const frame = document.createElement('iframe');
      frame.src = '/frame';
      document.body.append(frame);
    });
    const frame = await fixture
      .locator('iframe')
      .elementHandle()
      .then((element) => element?.contentFrame());
    if (!frame) throw new Error('Fixture frame unavailable');
    await frame.waitForLoadState();
    const viewport = await fixture.evaluate(() => ({
      viewportWidth: innerWidth,
      viewportHeight: innerHeight,
      devicePixelRatio,
    }));
    const earliestStart = Date.now();
    await app.action(fixture);
    await expect.poll(app.status).toMatchObject({ active: { eventCount: 0 } });
    const active = (await app.status()).active;
    const relayInstalled = () =>
      app.ui.evaluate(async (url) => {
        const [tab] = await chrome.tabs.query({ url });
        if (tab?.id === undefined) throw new Error('Capture tab unavailable');
        const [relay] = await chrome.scripting.executeScript({
          target: { tabId: tab.id, frameIds: [0] },
          func: () => '__bugtraceStopRelay' in globalThis,
        });
        return relay?.result;
      }, fixtureUrl + '*');
    expect(await relayInstalled()).toBe(true);
    const activeLease = await app.ui.evaluate(() =>
      chrome.storage.session.get(),
    );
    expect(activeLease).toEqual({
      recordingLease: {
        id: active.id,
        tabId: expect.any(Number),
        documentId: expect.any(String),
        page: 1,
        expires: active.startedAt + limits.durationMs,
      },
    });

    // Call the console directly so the five test calls produce only console events.
    const preserved = await fixture.evaluate(() => {
      const object = new Proxy(
        {},
        {
          get() {
            throw new Error('synthetic-argument-getter-secret');
          },
          getPrototypeOf() {
            throw new Error('synthetic-argument-prototype-secret');
          },
        },
      );
      const oldLog = (
        window as unknown as { originalConsole: { log: typeof console.log } }
      ).originalConsole.log;
      oldLog('synthetic-pre-hook-reference-secret');
      console.debug();
      console.log('synthetic-console-secret', object);
      const receiver = {};
      const result = Reflect.apply(console.info, receiver, [
        object,
      ]) as unknown as { receiver: unknown; value: unknown };
      console.warn(...Array(300).fill('synthetic-argument-count-secret'));
      console.error('synthetic-console-error-secret');
      try {
        console.info('synthetic-console-throw-secret');
      } catch (error) {
        return (
          result.receiver === receiver &&
          result.value === object &&
          error === 'synthetic-console-throw-secret'
        );
      }
      return false;
    });
    expect(preserved).toBe(true);
    await frame.evaluate(() => {
      console.error('synthetic-child-frame-secret');
    });

    await fixture.locator('#exception').click();
    await fixture.locator('#rejection').click();
    await fixture.locator('#sensitive').click();
    await fixture.locator('input[type=password]').click();
    await fixture
      .locator('input[type=text]')
      .fill('synthetic-edited-value-secret');
    await fixture.locator('#form button').click();
    await fixture.locator('#spa').click();
    await fixture.evaluate(() => {
      history.replaceState({}, '', location.href);
      document
        .querySelector('#form')!
        .dispatchEvent(
          new SubmitEvent('submit', { bubbles: true, cancelable: true }),
        );
      document
        .querySelector('#marker')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
      window.dispatchEvent(
        new ErrorEvent('error', {
          message: 'synthetic-untrusted-error-secret',
        }),
      );
    });
    await expect
      .poll(async () => (await app.status()).active?.eventCount)
      .toBe(16);

    await fixture.reload();
    await expect
      .poll(async () => (await app.status()).active?.eventCount)
      .toBe(17);
    await fixture.evaluate(() => console.log('synthetic-reload-secret'));
    await expect
      .poll(async () => (await app.status()).active?.eventCount)
      .toBe(18);
    const ownershipBeforeStop = await fixture.evaluate(() => {
      const originals = (
        window as unknown as { originalConsole: typeof console }
      ).originalConsole;
      const wrapped = console.log !== originals.log;
      const pageWarn = () => {};
      console.warn = pageWarn;
      Object.assign(window, { pageWarn, retainedWrapper: console.log });
      return wrapped;
    });
    expect(ownershipBeforeStop).toBe(true);

    await app.send({ type: 'stop', sessionId: active.id });
    expect(await relayInstalled()).toBe(false);
    const report = reportSchema.parse(await app.report(active.id));
    expect(report).toMatchObject({
      startedAt: active.startedAt,
      endReason: 'stopped',
      environment: {
        ...viewport,
        browser: expect.stringMatching(/^(chrome|chromium)$/),
        os: { win32: 'windows', darwin: 'mac', linux: 'linux' }[
          process.platform as 'win32' | 'darwin' | 'linux'
        ],
      },
      coverage: { reinjecting: null },
    });
    expect(report.startedAt).toBeGreaterThanOrEqual(earliestStart);
    expect(report.startedAt).toBeLessThanOrEqual(Date.now());
    expect(
      report.events
        .filter(({ kind }) => kind === 'console')
        .map(({ page, payload }) => [page, payload]),
    ).toEqual([
      [1, { level: 'debug', argumentCount: 0 }],
      [1, { level: 'log', argumentCount: 2 }],
      [1, { level: 'info', argumentCount: 1 }],
      [1, { level: 'warn', argumentCount: 255 }],
      [1, { level: 'error', argumentCount: 1 }],
      [1, { level: 'info', argumentCount: 1 }],
      [2, { level: 'log', argumentCount: 1 }],
    ]);
    expect(
      report.events
        .filter(({ kind }) => kind === 'exception')
        .map(({ payload }) => payload),
    ).toEqual([
      {
        type: 'uncaught',
        category: 'error',
        line: expect.any(Number),
        column: expect.any(Number),
      },
      { type: 'unhandled-rejection', category: 'error' },
    ]);
    expect(
      report.events
        .filter(({ kind }) => kind === 'interaction')
        .map(({ payload }) => payload),
    ).toEqual([
      { action: 'click', element: 'button' },
      { action: 'click', element: 'button' },
      { action: 'click', element: 'button' },
      { action: 'click', element: 'input' },
      { action: 'click', element: 'button' },
      { action: 'submit', element: 'form' },
      { action: 'click', element: 'button' },
    ]);
    expect(
      report.events.filter(({ kind }) => kind === 'navigation'),
    ).toMatchObject([
      { page: 1, source: 'page', payload: { type: 'same-document', route: 2 } },
      {
        page: 2,
        source: 'browser',
        payload: { type: 'full-document', route: 3 },
      },
    ]);

    expect(
      await fixture.evaluate(() => {
        const page = window as unknown as {
          originalConsole: typeof console;
          pageWarn: typeof console.warn;
          retainedWrapper: typeof console.log;
          __bugtraceStopMain?: () => void;
        };
        page.retainedWrapper('synthetic-retained-wrapper-secret');
        return (
          !page.__bugtraceStopMain &&
          console.warn === page.pageWarn &&
          (['debug', 'log', 'info', 'error'] as const).every(
            (level) => console[level] === page.originalConsole[level],
          )
        );
      }),
    ).toBe(true);
    await fixture.locator('#error').click();
    await fixture.locator('#form button').click();
    const storage = await app.ui.evaluate(async () => ({
      session: await chrome.storage.session.get(),
      local: await chrome.storage.local.get(),
      sync: await chrome.storage.sync.get(),
    }));
    expect(storage.session).toEqual({});
    const tables = await database(app.ui, 'counts');
    expect(tables.events).toEqual(report.events);
    expect(tables.attachments).toEqual([]);
    expect(
      JSON.stringify({ report, tables, storage, activeLease }),
    ).not.toMatch(/synthetic-|127\.0\.0\.1|bugtrace-fixture|fixture\.js/);
  } finally {
    await app.context.close();
  }
});

test('diagnostic console bursts stay bounded and report known overflow', async () => {
  const app = await launch('');
  try {
    const fixture = await app.context.newPage();
    await fixture.addInitScript(() => {
      console.log = () => {};
    });
    await fixture.goto(fixtureUrl);
    await app.action(fixture);
    await expect.poll(app.status).toMatchObject({ active: { eventCount: 0 } });
    await fixture.evaluate(() => {
      for (let index = 0; index < 10_000; index++)
        console.log('synthetic-overflow-secret');
    });
    await expect.poll(app.status).toMatchObject({
      active: {
        eventCount: limits.pending,
        coverage: { overflow: 10_000 - limits.pending },
      },
    });
    const { id } = (await app.status()).active;
    await app.send({ type: 'stop', sessionId: id });
    const report = await app.report(id);
    expect(report.events).toHaveLength(limits.pending);
    expect(JSON.stringify(report)).not.toContain('synthetic-overflow-secret');
  } finally {
    await app.context.close();
  }
});
