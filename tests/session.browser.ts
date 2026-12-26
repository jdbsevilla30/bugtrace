import {
  chromium,
  expect,
  test,
  type CDPSession,
  type Page,
} from '@playwright/test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  limits,
  reportSchema,
  type BridgeBatch,
  type Command,
  type Report,
} from '../lib/core/contracts';
import { fixtureOrigin, fixturePath } from '../lib/probe';

const fixtureUrl = fixtureOrigin + fixturePath;

async function openScreenshotPopup(
  cdp: CDPSession,
  action: () => Promise<void>,
) {
  await action();
  let targetId: string | undefined;
  await expect
    .poll(async () => {
      const { targetInfos } = await cdp.send('Target.getTargets');
      targetId = targetInfos.find(({ url }) =>
        url.endsWith('/screenshot.html'),
      )?.targetId;
      return targetId;
    })
    .toBeDefined();
  const { sessionId } = await cdp.send('Target.attachToTarget', {
    targetId: targetId!,
    flatten: false,
  });
  let sequence = 0;

  // Playwright does not expose a Page for the toolbar popup. Use a CDP session
  // for the real popup so its trusted clicks and disconnect behavior are exercised.
  function dispatch<T>(method: string, params: object): Promise<T> {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          finish(undefined, new Error(`Popup command timed out: ${method}`)),
        3000,
      );
      function finish(result?: T, error?: unknown) {
        clearTimeout(timer);
        cdp.off('Target.receivedMessageFromTarget', receive);
        if (error) reject(error);
        else resolve(result!);
      }
      function receive(event: { sessionId: string; message: string }) {
        if (event.sessionId !== sessionId) return;
        const response = JSON.parse(event.message) as {
          id?: number;
          result?: T;
          error?: unknown;
        };
        if (response.id === id) finish(response.result, response.error);
      }
      cdp.on('Target.receivedMessageFromTarget', receive);
      void cdp
        .send('Target.sendMessageToTarget', {
          sessionId,
          message: JSON.stringify({ id, method, params }),
        })
        .catch((error: unknown) => finish(undefined, error));
    });
  }

  async function evaluate<T>(expression: string) {
    const reply = await dispatch<{
      result: { value: T };
      exceptionDetails?: unknown;
    }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
    });
    if (reply.exceptionDetails) throw new Error('Popup evaluation failed');
    return reply.result.value;
  }

  const button = (name: string) =>
    `Array.from(document.querySelectorAll('button')).find(button => button.textContent === ${JSON.stringify(name)} && !button.disabled)`;
  const exists = async () =>
    (await cdp.send('Target.getTargets')).targetInfos.some(
      (target) => target.targetId === targetId,
    );
  return {
    text: () => evaluate<string>("document.body?.innerText ?? ''"),
    image: () =>
      evaluate<string | undefined>('document.querySelector("img")?.src'),
    ready: async (name: string) =>
      expect
        .poll(() =>
          evaluate<string>(
            `${button(name)} ? ${JSON.stringify(name)} : (document.body?.innerText ?? '')`,
          ),
        )
        .toBe(name),
    async click(name: string) {
      const { x, y } = await evaluate<{ x: number; y: number }>(
        `(() => { const { x, y, width, height } = (${button(name)}).getBoundingClientRect(); return { x: x + width / 2, y: y + height / 2 }; })()`,
      );
      for (const type of ['mousePressed', 'mouseReleased']) {
        await dispatch('Input.dispatchMouseEvent', {
          type,
          x,
          y,
          button: 'left',
          clickCount: 1,
        });
      }
    },
    close: () => cdp.send('Target.closeTarget', { targetId: targetId! }),
    exists,
    closed: () => expect.poll(exists).toBe(false),
  };
}

async function verifyOfflineReport(
  path: string,
  png: string | undefined,
  inspect: (page: Page) => Promise<void>,
) {
  const browser = await chromium.launch();
  try {
    const offline = await browser.newContext({ offline: true });
    const page = await offline.newPage();
    const devtools = await offline.newCDPSession(page);
    const requested: string[] = [];
    const scripts: string[] = [];
    const pageContexts = new Set<number>();
    devtools.on('Network.requestWillBeSent', ({ request }) =>
      requested.push(request.url),
    );
    devtools.on('Runtime.executionContextCreated', ({ context }) => {
      if (context.auxData?.isDefault) pageContexts.add(context.id);
    });
    devtools.on('Runtime.executionContextsCleared', () => pageContexts.clear());
    devtools.on('Debugger.scriptParsed', ({ url, executionContextId }) => {
      if (pageContexts.has(executionContextId)) scripts.push(url);
    });
    await devtools.send('Network.enable');
    await devtools.send('Runtime.enable');
    await devtools.send('Debugger.enable');
    const fileUrl = pathToFileURL(path).href;
    await page.goto(fileUrl, { waitUntil: 'networkidle' });
    expect(scripts).toEqual([]);
    expect(requested).toEqual(png ? [fileUrl, png] : [fileUrl]);
    await inspect(page);
  } finally {
    await browser.close();
  }
}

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
    | 'seed-limit'
    | 'seed-viewer',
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
        if (operation === 'seed-viewer') {
          const id = crypto.randomUUID();
          const png = new Blob(['Synthetic attachment for cascade testing']);
          const read = sessions.get(sessionId);
          read.onsuccess = () =>
            sessions.put({
              ...read.result,
              eventCount: 3,
              image: { attachmentId: id, width: 1, height: 1, bytes: png.size },
            });
          attachments.add({ id, sessionId, png });
          const row = {
            sessionId,
            kind: 'request',
            schemaVersion: 1,
            elapsedMs: 15,
            page: 1,
            source: 'browser',
          };
          events.add({
            ...row,
            seq: 2,
            payload: {
              method: 'GET',
              resource: 'other',
              outcome: 'http',
              status: 503,
              durationMs: 15,
            },
          });
          events.add({
            ...row,
            seq: 3,
            payload: {
              method: 'GET',
              resource: 'other',
              outcome: 'failed',
              status: null,
              durationMs: null,
              failure: 'connection',
            },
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
      const history = after.ui.getByRole('list', { name: 'Saved reports' });
      await expect(history.getByRole('listitem')).toHaveCount(2);
      await database(after.ui, 'seed-viewer', stoppedId);
      await history.getByRole('button', { name: /stopped/ }).click();
      await after.ui.getByLabel('Event kind').selectOption('request');
      const rows = after.ui
        .getByRole('table', { name: 'Timeline' })
        .locator('tbody tr');
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(0)).toContainText('HTTP status503');
      await expect(rows.nth(0)).toContainText('Duration15 ms');
      await expect(rows.nth(1)).toContainText('HTTP statusUnavailable');
      await expect(rows.nth(1)).toContainText('DurationUnavailable');
      await expect(rows.nth(1)).toContainText('Failureconnection');
      await expect(
        after.ui.getByRole('heading', { name: 'Attachment metadata' }),
      ).toBeVisible();

      after.ui.once('dialog', (dialog) => void dialog.accept());
      await after.ui.getByRole('button', { name: 'Delete report' }).click();
      await expect(history.getByRole('listitem')).toHaveCount(1);
      const remaining = await database(after.ui, 'counts');
      expect(remaining.events).toMatchObject([{ sessionId: interruptedId }]);
      expect(remaining.attachments).toEqual([]);

      after.ui.once('dialog', (dialog) => void dialog.accept());
      await after.ui
        .getByRole('button', { name: 'Delete all reports' })
        .click();
      await expect(after.ui.getByText('No saved reports.')).toBeVisible();
      expect(await database(after.ui, 'counts')).toEqual({
        sessions: [],
        events: [],
        attachments: [],
      });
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

test('BT-07 through BT-09 filter and export real evidence as local, inert files', async () => {
  const app = await launch('');
  try {
    const fixture = await app.context.newPage();
    await fixture.goto(
      fixtureUrl + '?synthetic-query-secret#synthetic-fragment-secret',
    );
    await app.action(fixture);
    await expect.poll(app.status).toMatchObject({ active: { eventCount: 0 } });
    const { id: sessionId } = (await app.status()).active;

    await fixture.locator('#log').click();
    await fixture.locator('#exception').click();
    await fixture.locator('#rejection').click();
    await fixture.locator('#sensitive').click();
    await fixture
      .getByLabel('Synthetic password')
      .fill('synthetic-edited-password-secret');
    await fixture
      .getByLabel('Synthetic text field')
      .fill('synthetic-edited-token-secret');
    await fixture.locator('#form button').click();
    await fixture.locator('#spa').click();

    const posted = fixture.waitForRequest(
      (request) => request.method() === 'POST',
    );
    expect(
      await fixture.evaluate(async () => {
        const response = await fetch('/ok?synthetic-request-url-secret', {
          method: 'POST',
          headers: { 'X-Fixture-Canary': 'synthetic-request-header-secret' },
          body: 'synthetic-request-body-secret',
        });
        return response.status;
      }),
    ).toBe(200);
    const request = await posted;
    expect(request.headers()['x-fixture-canary']).toBe(
      'synthetic-request-header-secret',
    );
    expect(request.postData()).toBe('synthetic-request-body-secret');

    const committed = async () => (await app.status()).active?.eventCount;
    await expect.poll(committed).toBeGreaterThanOrEqual(10);
    const beforeReload = await committed();
    await fixture.reload();
    await expect.poll(committed).toBeGreaterThan(beforeReload);
    const opened = app.context.waitForEvent('page');
    await app.action(fixture);
    const controls = await opened;
    await expect(controls.getByText(/^Recording ·/)).toBeVisible();
    await expect(
      controls.getByText('reinjecting', { exact: true }),
    ).toBeVisible();
    await controls.getByRole('button', { name: 'Stop recording' }).click();
    await expect(
      controls.getByText(/^Recording ended \(stopped\)/),
    ).toBeVisible();
    await expect(
      controls.getByRole('heading', { name: 'Report', exact: true }),
    ).toBeVisible();

    const saved = reportSchema.parse(await app.report(sessionId));
    expect(saved.coverage).toMatchObject({ reinjecting: null });
    expect(saved.events.map((event) => event.kind)).toEqual(
      expect.arrayContaining([
        'console',
        'exception',
        'interaction',
        'navigation',
      ]),
    );
    expect(saved.events.some((event) => event.kind === 'request')).toBe(false);
    const storage = await app.ui.evaluate(async () => ({
      session: await chrome.storage.session.get(),
      local: await chrome.storage.local.get(),
      sync: await chrome.storage.sync.get(),
    }));
    const tables = await database(app.ui, 'counts');
    expect(tables.events).toEqual(saved.events);
    expect(tables.attachments).toEqual([]);
    expect(JSON.stringify({ tables, storage })).not.toMatch(
      /synthetic-|127\.0\.0\.1|bugtrace-fixture/,
    );

    const filter = controls.getByLabel('Event kind');
    await filter.selectOption('exception');
    const timeline = controls.getByRole('table', { name: 'Timeline' });
    await expect(timeline.locator('tbody tr')).toHaveCount(2);
    await expect(
      timeline.getByText('unhandled rejection', { exact: true }),
    ).toBeVisible();
    await expect(timeline.getByText('Category', { exact: true })).toHaveCount(
      2,
    );
    await expect(
      timeline.getByText('Unavailable', { exact: true }),
    ).toHaveCount(2);
    await filter.selectOption('request');
    await expect(
      controls.getByText('No events match this filter.'),
    ).toBeVisible();
    await filter.selectOption('all');
    const viewRows = await timeline.locator('tbody tr').allTextContents();

    // A viewer filter changes the screen only. Both downloads still include all evidence.
    await filter.selectOption('console');
    async function exportFile(format: 'HTML' | 'JSON') {
      const exported = controls.waitForEvent('download');
      await controls.getByRole('button', { name: `Export ${format}` }).click();
      const download = await exported;
      const name = `bugtrace-${sessionId}.${format.toLowerCase()}`;
      expect(download.suggestedFilename()).toBe(name);
      const path = test.info().outputPath(name);
      await download.saveAs(path);
      return { path, text: await readFile(path, 'utf8') };
    }
    const json = await exportFile('JSON');
    const html = await exportFile('HTML');
    expect(reportSchema.parse(JSON.parse(json.text))).toEqual(saved);
    expect(JSON.parse(json.text)).toEqual(saved);
    expect(json.text + html.text).not.toMatch(
      /synthetic-|127\.0\.0\.1|bugtrace-fixture/,
    );

    await verifyOfflineReport(html.path, undefined, async (page) => {
      await expect(
        page.getByRole('heading', { name: 'BugTrace report' }),
      ).toBeVisible();
      await expect(
        page.locator('script, iframe, svg, link, form, [src], [href]'),
      ).toHaveCount(0);
      const offlineRows = await page
        .getByRole('table', { name: 'Timeline' })
        .locator('tbody tr')
        .evaluateAll((rows) => rows.map((row) => row.textContent));
      expect(offlineRows).toEqual(viewRows);
      await expect(
        page.getByText('Drop count unknown', { exact: true }),
      ).toBeVisible();
    });

    controls.once('dialog', (dialog) => void dialog.accept());
    await controls.getByRole('button', { name: 'Delete report' }).click();
    await expect(controls.getByText('No saved reports.')).toBeVisible();
    expect(await database(app.ui, 'counts')).toEqual({
      sessions: [],
      events: [],
      attachments: [],
    });
    expect(await readFile(json.path, 'utf8')).toBe(json.text);
    expect(await readFile(html.path, 'utf8')).toBe(html.text);
  } finally {
    await app.context.close();
  }
});

test('BT-06, BT-08 and BT-09 attach only a reviewed fixture PNG and export it offline', async () => {
  const app = await launch('');
  try {
    const { fixture, sessionId } = await app.start();
    const open = () => openScreenshotPopup(app.cdp, () => app.action(fixture));
    async function capture(popup: Awaited<ReturnType<typeof open>>) {
      await popup.ready('Capture fixture');
      await delay(1050);
      await popup.click('Capture fixture');
    }
    const attachments = async () =>
      (await database(app.ui, 'counts')).attachments;

    let popup = await open();
    await capture(popup);
    await popup.ready('Attach screenshot');
    expect(await attachments()).toHaveLength(0);
    await popup.click('Discard');
    await expect.poll(popup.text).toContain('Screenshot discarded');
    expect(await popup.image()).toBeUndefined();
    expect(await attachments()).toHaveLength(0);

    await capture(popup);
    await popup.ready('Attach screenshot');
    await popup.close();
    await popup.closed();
    expect(await attachments()).toHaveLength(0);

    popup = await open();
    await capture(popup);
    await popup.ready('Attach screenshot');
    await fixture.evaluate(() => {
      const field = document.createElement('input');
      field.type = 'password';
      field.value = 'synthetic-review-secret';
      document.body.append(field);
    });
    await expect.poll(popup.text).toContain('Screenshot discarded');
    expect(await popup.image()).toBeUndefined();
    await popup.close();
    await popup.closed();
    await fixture.locator('input').evaluate((field) => field.remove());
    expect(await attachments()).toHaveLength(0);

    popup = await open();
    await capture(popup);
    await popup.ready('Attach screenshot');
    const other = await app.context.newPage();
    await other.bringToFront();
    await popup.closed();
    await other.close();
    expect(await attachments()).toHaveLength(0);

    popup = await open();
    await capture(popup);
    await popup.ready('Attach screenshot');
    const windowId = await app.ui.evaluate(
      async () => (await chrome.windows.create({ focused: true }))?.id,
    );
    expect(windowId).toBeDefined();
    try {
      await expect
        .poll(() =>
          app.ui.evaluate(
            async (id) => (await chrome.windows.get(id!)).focused,
            windowId,
          ),
        )
        .toBe(true);
      await expect
        .poll(
          async () => (await popup.exists()) && Boolean(await popup.image()),
        )
        .toBe(false);
      if (await popup.exists()) {
        await popup.close();
        await popup.closed();
      }
      expect(await attachments()).toHaveLength(0);
    } finally {
      await app.ui.evaluate((id) => chrome.windows.remove(id!), windowId);
    }

    popup = await open();
    await capture(popup);
    await popup.ready('Attach screenshot');
    const priorEvents = (await app.status()).active.eventCount;
    await fixture.reload();
    await expect
      .poll(async () => (await app.status()).active.eventCount)
      .toBeGreaterThan(priorEvents);
    const popupStillOpen = (
      await app.cdp.send('Target.getTargets')
    ).targetInfos.some(({ url }) => url.endsWith('/screenshot.html'));
    if (popupStillOpen) {
      await expect.poll(popup.text).toContain('Screenshot discarded');
      expect(await popup.image()).toBeUndefined();
      await popup.close();
      await popup.closed();
    }
    expect(await attachments()).toHaveLength(0);

    await fixture.locator('#sensitive').click();
    popup = await open();
    await capture(popup);
    await expect.poll(popup.text).toContain('Screenshot refused');
    expect(await popup.image()).toBeUndefined();
    await popup.close();
    await popup.closed();
    await fixture
      .locator('input')
      .evaluateAll((inputs) => inputs.forEach((input) => input.remove()));
    await fixture.evaluate(() => {
      const host = document.createElement('div');
      host.id = 'shadow-frame-host';
      const frame = document.createElement('iframe');
      frame.src = 'http://127.0.0.1:43118/frame';
      host.attachShadow({ mode: 'closed' }).append(frame);
      document.body.append(host);
    });
    popup = await open();
    await capture(popup);
    await expect.poll(popup.text).toContain('Screenshot refused');
    expect(await popup.image()).toBeUndefined();
    await popup.close();
    await popup.closed();
    await fixture
      .locator('#shadow-frame-host')
      .evaluate((host) => host.remove());
    expect(await attachments()).toHaveLength(0);

    const splitViewId = await app.ui.evaluate(async () => {
      const controls = await chrome.tabs.getCurrent();
      const [active] = await chrome.tabs.query({
        active: true,
        windowId: controls?.windowId,
      });
      if (
        controls?.id === undefined ||
        active?.id === undefined ||
        controls.id === active.id
      )
        throw new Error('Split View tabs unavailable');
      return chrome.tabs.createSplit([controls.id, active.id]);
    });
    try {
      popup = await open();
      await capture(popup);
      await expect.poll(popup.text).toContain('Screenshot refused');
      expect(await popup.image()).toBeUndefined();
      await popup.close();
      await popup.closed();
    } finally {
      await app.ui.evaluate((id) => chrome.tabs.unsplit(id), splitViewId);
    }
    expect(await attachments()).toHaveLength(0);

    popup = await open();
    await capture(popup);
    await popup.ready('Attach screenshot');
    const png = await popup.image();
    expect(png).toMatch(/^data:image\/png;base64,iVBORw0KGgo/);
    expect(await attachments()).toHaveLength(0);
    const marker = await fixture.locator('#marker').evaluate((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return {
        x: Math.floor((x + width / 2) * devicePixelRatio),
        y: Math.floor((y + height / 2) * devicePixelRatio),
      };
    });
    const rgba = await app.ui.evaluate(
      async ({ png, marker }) => {
        const image = await createImageBitmap(await (await fetch(png!)).blob());
        const canvas = new OffscreenCanvas(1, 1).getContext('2d')!;
        canvas.drawImage(image, marker.x, marker.y, 1, 1, 0, 0, 1, 1);
        image.close();
        return Array.from(canvas.getImageData(0, 0, 1, 1).data);
      },
      { png, marker },
    );
    expect(rgba).toEqual([33, 165, 102, 255]);
    await popup.click('Attach screenshot');
    await expect.poll(popup.text).toContain('Screenshot attached');
    expect(await attachments()).toHaveLength(1);
    await popup.close();
    await popup.closed();
    popup = await open();
    await expect.poll(popup.text).toContain('Screenshot attached');
    expect(await popup.image()).toBeUndefined();
    const openedControls = app.context.waitForEvent('page');
    await popup.click('Open recording controls');
    await popup.closed();
    const controls = await openedControls;
    await controls.getByRole('button', { name: 'Stop recording' }).click();
    await expect(
      controls.getByRole('img', { name: 'Approved fixture screenshot' }),
    ).toHaveAttribute('src', png!);
    const saved = reportSchema.parse(await app.report(sessionId));
    expect(saved.image?.png).toBe(png);
    expect(
      saved.events.filter(({ kind }) => kind === 'screenshot'),
    ).toHaveLength(1);

    async function download(format: 'HTML' | 'JSON') {
      const pending = controls.waitForEvent('download');
      await controls.getByRole('button', { name: `Export ${format}` }).click();
      const file = await pending;
      const path = test.info().outputPath(file.suggestedFilename());
      await file.saveAs(path);
      return { path, text: await readFile(path, 'utf8') };
    }
    const json = await download('JSON');
    const html = await download('HTML');
    expect(reportSchema.parse(JSON.parse(json.text))).toEqual(saved);
    expect(json.text + html.text).not.toMatch(
      /synthetic-|127\.0\.0\.1|bugtrace-fixture/,
    );

    await verifyOfflineReport(html.path, png, async (page) => {
      const image = page.getByRole('img', {
        name: 'Approved fixture screenshot',
      });
      await expect(image).toHaveAttribute('src', png!);
      expect(
        await image.evaluate((element: HTMLImageElement) => [
          element.naturalWidth,
          element.naturalHeight,
        ]),
      ).toEqual([saved.image?.width, saved.image?.height]);
    });

    controls.once('dialog', (dialog) => void dialog.accept());
    await controls.getByRole('button', { name: 'Delete report' }).click();
    await expect(controls.getByText('No saved reports.')).toBeVisible();
    expect(await database(app.ui, 'counts')).toEqual({
      sessions: [],
      events: [],
      attachments: [],
    });
    expect(await readFile(html.path, 'utf8')).toBe(html.text);
  } finally {
    await app.context.close();
  }
});
