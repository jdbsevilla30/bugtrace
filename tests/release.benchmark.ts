import { expect, test, type Page } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { cpus, platform, release } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { limits, reportSchema, type BridgeBatch } from '../lib/core/contracts';
import { fixtureUrl, launch, openScreenshotPopup } from './session-harness';

const viewport = { width: 1280, height: 900 };
const seed = 0x5eed2026;
const pairs = 20;
const warmups = 5;
type App = Awaited<ReturnType<typeof launch>>;
type Workload = 'normal' | 'burst';
type Ack = { sent: number; committed: number; count: number; dropped: number };

async function paired<T>(
  measure: (recording: boolean, pair: number) => Promise<T>,
  count = pairs,
) {
  const results = [];
  for (let pair = 0; pair < warmups + count; pair++) {
    const hostLoad = hostLoadSample();
    const first = pair % 2 === 1;
    const a = await measure(first, pair);
    const b = await measure(!first, pair);
    results.push({
      pair,
      warmup: pair < warmups,
      hostCpuPercent: hostLoad(),
      idle: first ? b : a,
      recording: first ? a : b,
    });
    if ((pair + 1) % 5 === 0)
      console.log(`Completed ${pair + 1}/${warmups + count} pairs`);
  }
  return results;
}

async function observeAcks(app: App, fixture: Page) {
  await app.ui.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url });
    await chrome.scripting.executeScript({
      target: { tabId: tab!.id! },
      func: () => {
        const original = chrome.runtime.sendMessage.bind(chrome.runtime);
        // Use the same clock as the fixture. The worker replies after the IDB
        // transaction resolves, so the acknowledgement is an upper bound.
        chrome.runtime.sendMessage = (async (batch: BridgeBatch) => {
          const sent = performance.now();
          const reply = await original(batch);
          if (batch.type === 'evidence' && reply?.state === 'committed') {
            const ack: Ack = {
              sent,
              committed: performance.now(),
              count: batch.entries.length,
              dropped: batch.dropped,
            };
            window.dispatchEvent(
              new CustomEvent('bugtrace-benchmark-ack', {
                detail: JSON.stringify(ack),
              }),
            );
          }
          return reply;
        }) as typeof chrome.runtime.sendMessage;
      },
    });
  }, fixture.url());
}

async function emit(
  fixture: Page,
  workload: Workload,
  expectAcks: boolean,
  normalCount = 300,
) {
  return fixture.evaluate(
    async ({ workload, expectAcks, normalCount }) => {
      const count = workload === 'normal' ? normalCount : 10_000;
      const marks: number[] = [];
      const acks: Ack[] = [];
      const levels = ['debug', 'log', 'info', 'warn', 'error'] as const;
      const receive = (event: Event) =>
        acks.push(JSON.parse((event as CustomEvent<string>).detail));
      window.addEventListener('bugtrace-benchmark-ack', receive);
      try {
        const start = performance.now();
        for (let index = 0; index < count; index++) {
          if (workload === 'normal') {
            await new Promise((resolve) =>
              setTimeout(
                resolve,
                Math.max(0, start + (index + 1) * 20 - performance.now()),
              ),
            );
          }
          marks.push(performance.now());
          console[
            workload === 'normal' ? levels[index % levels.length]! : 'log'
          ]('synthetic-benchmark', index);
        }
        const completionMs = performance.now() - start;
        if (expectAcks) {
          const deadline = performance.now() + 5000;
          while (
            acks.reduce((total, ack) => total + ack.count + ack.dropped, 0) <
            count
          ) {
            if (performance.now() > deadline)
              throw new Error('Evidence acknowledgements did not drain');
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        }
        return { completionMs, marks, acks };
      } finally {
        window.removeEventListener('bugtrace-benchmark-ack', receive);
      }
    },
    { workload, expectAcks, normalCount },
  );
}

async function stop(app: App, sessionId: string) {
  await app.send({ type: 'stop', sessionId });
  return reportSchema.parse(await app.report(sessionId));
}

async function recordingRun(
  app: App,
  workload: Workload,
  recording: boolean,
  cpu: boolean,
) {
  const active = recording ? await app.start() : undefined;
  const fixture = active?.fixture ?? (await app.context.newPage());
  try {
    if (!active) await fixture.goto(fixtureUrl);
    await fixture.bringToFront();
    const cdp = cpu ? await app.context.newCDPSession(fixture) : undefined;
    if (cdp) await cdp.send('Performance.enable');
    async function rendererTaskMs() {
      const metrics = (await cdp?.send('Performance.getMetrics'))?.metrics;
      return (
        (metrics?.find(({ name }) => name === 'TaskDuration')?.value ?? 0) *
        1000
      );
    }

    if (active && !cpu) await observeAcks(app, fixture);
    const before = await rendererTaskMs();
    const { completionMs, marks, acks } = await emit(
      fixture,
      workload,
      Boolean(active && !cpu),
    );
    const rendererMs = (await rendererTaskMs()) - before;
    if (cpu) {
      if (active) await stop(app, active.sessionId);
      return { completionMs, rendererMs };
    }
    if (!active) return { completionMs };

    const report = await stop(app, active.sessionId);
    const drops =
      (report.coverage.overflow ?? 0) + (report.coverage['rate-limit'] ?? 0);
    expect(report.events.length + drops).toBe(marks.length);
    const eventBytes = report.events.reduce(
      (total, event) => total + Buffer.byteLength(JSON.stringify(event)),
      0,
    );
    expect(eventBytes).toBeLessThanOrEqual(limits.eventBytes);

    const ingestToAckMs: number[] = [];
    let accounted = 0;
    let queueHighWater = 0;
    for (const ack of acks) {
      const offered =
        marks.filter((mark) => mark <= ack.sent).length - accounted;
      queueHighWater = Math.max(queueHighWater, offered - ack.dropped);
      for (const mark of marks.slice(accounted, accounted + ack.count))
        ingestToAckMs.push(ack.committed - mark);
      accounted += ack.count + ack.dropped;
    }
    expect(queueHighWater).toBeLessThanOrEqual(limits.pending);
    if (workload === 'normal') expect(drops).toBe(0);
    else {
      expect(queueHighWater).toBe(limits.pending);
      expect(report.coverage.overflow).toBeGreaterThan(0);
      await app.action(fixture);
      await expect
        .poll(app.status)
        .toMatchObject({ active: { eventCount: 0 } });
      const nextId: string = (await app.status()).active.id;
      expect(nextId).not.toBe(active.sessionId);
      await app.batch(fixture, consoleBatch(active.sessionId, 1, 1));
      await fixture.evaluate(() => console.info('synthetic-next-session'));
      await expect
        .poll(app.status)
        .toMatchObject({ active: { eventCount: 1 } });
      const next = await stop(app, nextId);
      expect(next.events).toHaveLength(1);
      expect(next.events[0]).toMatchObject({
        kind: 'console',
        payload: { level: 'info' },
      });
    }
    return {
      completionMs,
      ingestToAckMs,
      drops,
      coverage: report.coverage,
      eventBytes,
      queueHighWater,
      events: report.events.length,
    };
  } finally {
    await fixture.close();
  }
}

function consoleBatch(
  sessionId: string,
  batchSeq: number,
  count: number,
): BridgeBatch {
  return {
    type: 'evidence',
    bridgeVersion: 1,
    sessionId,
    batchSeq,
    dropped: 0,
    entries: Array.from({ length: count }, () => ({
      kind: 'console',
      payload: { level: 'log', argumentCount: 2 },
    })),
  };
}

async function nearLimitReport(app: App) {
  const { fixture, sessionId } = await app.start();
  try {
    await fixture.evaluate(
      ({ seed }) => {
        // A detached canvas creates a deterministic, secret-free texture. The
        // fixture itself only displays the texture as a CSS background.
        const canvas = document.createElement('canvas');
        canvas.width = 1000;
        canvas.height = 550;
        const ctx = canvas.getContext('2d', { alpha: false })!;
        const image = ctx.createImageData(canvas.width, canvas.height);
        let state = seed;
        for (let i = 0; i < image.data.length; i += 4) {
          state ^= state << 13;
          state ^= state >>> 17;
          state ^= state << 5;
          image.data[i] = state & 255;
          image.data[i + 1] = (state >>> 8) & 255;
          image.data[i + 2] = (state >>> 16) & 255;
          image.data[i + 3] = 255;
        }
        ctx.putImageData(image, 0, 0);
        const texture = document.createElement('div');
        texture.style.cssText = `position:fixed;left:150px;bottom:10px;width:${canvas.width}px;height:${canvas.height}px;background-image:url(${canvas.toDataURL()})`;
        document.body.append(texture);
      },
      { seed },
    );
    // Build 1,999 console rows through the real worker, below its per-second
    // rate cap. Confirming the screenshot then finalizes at exactly 2,000.
    const total = limits.events - 1;
    let batchSeq = 0;
    for (let offset = 0; offset < total; offset += limits.batch) {
      if (batchSeq && batchSeq % 7 === 0) await delay(1050);
      const result = await app.batch(
        fixture,
        consoleBatch(
          sessionId,
          ++batchSeq,
          Math.min(total - offset, limits.batch),
        ),
      );
      expect(result).toMatchObject({ state: 'committed', through: batchSeq });
    }
    expect((await app.status()).active.eventCount).toBe(total);

    const popup = await openScreenshotPopup(app.cdp, () => app.action(fixture));
    await popup.ready('Capture fixture');
    await popup.click('Capture fixture');
    await popup.ready('Attach screenshot');
    await popup.click('Attach screenshot');
    await expect.poll(popup.text).toContain('Screenshot attached');
    await popup.close();
    await popup.closed();

    const report = reportSchema.parse(await app.report(sessionId));
    expect(report.events).toHaveLength(limits.events);
    expect(report.image?.bytes).toBeGreaterThanOrEqual(
      limits.attachmentBytes * 0.9,
    );
    expect(report.image?.bytes).toBeLessThanOrEqual(limits.attachmentBytes);
    const { bytes, width, height } = report.image!;
    return { sessionId, bytes, width, height, events: report.events.length };
  } finally {
    await fixture.close();
  }
}

async function reportRun(
  app: App,
  sessionId: string,
  recording: boolean,
  pair: number,
) {
  const active = recording ? await app.start() : undefined;
  const fixture = active?.fixture ?? (await app.context.newPage());
  const controls = await app.context.newPage();
  try {
    if (!recording) await fixture.goto(fixtureUrl);
    const timedFixture = emit(fixture, 'normal', false, 100);
    await controls.goto(app.ui.url());
    const history = controls.getByRole('list', { name: 'Saved reports' });
    // Each earlier run is deleted, so only the benchmark report remains.
    const link = history.getByRole('button');
    await expect(link).toHaveCount(1);
    const image = controls.getByRole('img', {
      name: 'Approved fixture screenshot',
    });
    const openAt = performance.now();
    await link.click();
    await expect(controls.getByText('2000 of 2000 saved events')).toBeVisible();
    await expect(
      controls.getByRole('button', { name: 'Export HTML' }),
    ).toBeEnabled();
    await image.evaluate((element: HTMLImageElement) => element.decode());
    const openMs = performance.now() - openAt;

    const exports = { HTML: 0, JSON: 0 };
    const formats =
      pair % 2 ? (['JSON', 'HTML'] as const) : (['HTML', 'JSON'] as const);
    for (const format of formats) {
      const start = performance.now();
      const pending = controls.waitForEvent('download');
      await controls.getByRole('button', { name: `Export ${format}` }).click();
      expect(await (await pending).path()).toBeTruthy();
      exports[format] = performance.now() - start;
    }

    await timedFixture;
    if (active) {
      await stop(app, active.sessionId);
      await app.send({ type: 'delete', sessionId: active.sessionId });
    }
    expect(
      (await app.history()).map((row: { sessionId: string }) => row.sessionId),
    ).toEqual([sessionId]);
    return { openMs, htmlMs: exports.HTML, jsonMs: exports.JSON };
  } finally {
    await controls.close();
    await fixture.close();
  }
}

function hostLoadSample() {
  const times = cpus().map(({ times }) => times);
  const total = times.reduce(
    (sum, cpu) => sum + cpu.user + cpu.nice + cpu.sys + cpu.idle + cpu.irq,
    0,
  );
  const idle = times.reduce((sum, cpu) => sum + cpu.idle, 0);
  return () => {
    const remaining = cpus().map(({ times }) => times);
    const elapsed =
      remaining.reduce(
        (sum, cpu) => sum + cpu.user + cpu.nice + cpu.sys + cpu.idle + cpu.irq,
        0,
      ) - total;
    const idleElapsed =
      remaining.reduce((sum, cpu) => sum + cpu.idle, 0) - idle;
    return elapsed > 0 ? 100 * (1 - idleElapsed / elapsed) : null;
  };
}

async function save(name: string, app: App, result: object) {
  const { product } = await app.cdp.send('Browser.getVersion');
  await writeFile(
    test.info().outputPath(`${name}.json`),
    JSON.stringify(
      {
        node: process.version,
        os: `${platform()} ${release()}`,
        cpu: cpus()[0]?.model,
        browser: product,
        commit: execFileSync('git', ['rev-parse', 'HEAD'], {
          encoding: 'utf8',
        }).trim(),
        viewport,
        seed,
        pairs,
        warmups,
        ...result,
      },
      null,
      2,
    ),
  );
}

for (const workload of ['normal', 'burst'] as const) {
  test(`recording benchmark: ${workload}`, async () => {
    const app = await launch('', viewport);
    try {
      const runs = await paired((recording) =>
        recordingRun(app, workload, recording, false),
      );
      await save(workload, app, { runs });
      const renderer = await paired(
        (recording) => recordingRun(app, workload, recording, true),
        5,
      );
      await save(`${workload}-renderer`, app, {
        measuredPairs: 5,
        runs: renderer,
      });
    } finally {
      await app.context.close();
    }
  });
}

test('large report benchmark', async () => {
  const app = await launch('', viewport);
  try {
    const report = await nearLimitReport(app);
    console.log(
      `Approved PNG: ${report.bytes} bytes at ${report.width} × ${report.height}`,
    );
    const runs = await paired((recording, pair) =>
      reportRun(app, report.sessionId, recording, pair),
    );
    await save('large-report', app, { report, runs });
  } finally {
    await app.context.close();
  }
});
