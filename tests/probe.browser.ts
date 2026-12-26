import { chromium, expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fixtureOrigin, fixturePath } from '../lib/probe';

interface Status {
  active: boolean;
  worker: string;
  counts: Record<string, number>;
}

function networkCounts(status: Status) {
  return ['http-200', 'http-503', 'redirected', 'failed'].map(
    (kind) => status.counts[kind] ?? 0,
  );
}

test('probes the MV3 build with a temporary action grant', async () => {
  const build = resolve(
    process.env.BUGTRACE_PROBE_BUILD ?? '.output/feasibility/chrome-mv3',
  );
  const stable = process.env.BUGTRACE_CHROME_STABLE === '1';
  const context = await chromium.launchPersistentContext('', {
    channel: stable ? 'chrome' : 'chromium',
    headless: !stable && !process.env.BUGTRACE_HEADED,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-unsafe-extension-debugging'],
  });
  try {
    const browser = context.browser();
    if (!browser) throw new Error('Browser CDP session unavailable.');
    const browserCdp = await browser.newBrowserCDPSession();
    const { id } = await browserCdp.send('Extensions.loadUnpacked', {
      path: build,
    });
    const ui = await context.newPage();
    await ui.goto(`chrome-extension://${id}/probe.html`);
    const fixture = await context.newPage();
    await fixture.goto(fixtureOrigin + fixturePath);
    await fixture.bringToFront();
    const send = <T>(command: string): Promise<T> =>
      ui.evaluate((value) => chrome.runtime.sendMessage(value), command);
    const status = () => send<Status>('status');
    const cdp = await context.newCDPSession(fixture);
    const { product } = await cdp.send('Browser.getVersion');
    console.log(product);
    expect(await send('try-without-grant')).toEqual({
      granted: Boolean(process.env.BUGTRACE_PROBE_BUILD),
    });

    const { targetInfos: tabs } = await browserCdp.send('Target.getTargets', {
      filter: [{ type: 'tab' }],
    });
    const fixtureTab = tabs.find((target) => target.url === fixture.url());
    if (!fixtureTab) throw new Error('Fixture tab target unavailable.');
    await browserCdp.send('Extensions.triggerAction', {
      id,
      targetId: fixtureTab.targetId,
    });
    await expect
      .poll(status)
      .toMatchObject({ active: true, counts: { start: 1 } });

    await fixture.locator('#network').click();
    await expect(fixture.locator('#result')).toHaveText(
      'Network cases complete',
    );
    const initialNetwork = networkCounts(await status());
    const observedGap = initialNetwork.every((count) => count === 0);
    if (!observedGap || process.env.BUGTRACE_REQUIRE_NETWORK === '1') {
      expect(initialNetwork).toEqual([4, 1, 1, 1]);
    }
    console.log(
      'Network feasibility:',
      observedGap
        ? 'FAIL: zero webRequest outcomes'
        : 'PASS: 200, 503, redirect and socket close',
    );

    await test.step('check the page bridge, SPA navigation and reload', async () => {
      for (const selector of [
        '#log',
        '#exception',
        '#rejection',
        '#form button',
        '#spa',
      ]) {
        await fixture.locator(selector).click();
      }
      await expect.poll(status).toMatchObject({
        counts: {
          console: 1,
          exception: 1,
          rejection: 1,
          submit: 1,
          spa: 1,
          click: 6,
        },
      });
      await fixture.reload();
      await expect
        .poll(status)
        .toMatchObject({ active: true, counts: { reload: 1 } });
      await fixture.locator('#log').click();
      await expect.poll(status).toMatchObject({ counts: { console: 2 } });
    });

    await test.step('observe allowed HTTP outcomes and exclude child frames and another origin', async () => {
      await fixture.locator('#network').click();
      await expect(fixture.locator('#result')).toHaveText(
        'Network cases complete',
      );
      const afterReload = networkCounts(await status());
      expect(afterReload).toEqual(observedGap ? [0, 0, 0, 0] : [8, 2, 2, 2]);
      const frameResponse = fixture.waitForResponse(
        (response) =>
          response.url() === fixtureOrigin + '/unavailable' &&
          response.frame() !== fixture.mainFrame(),
      );
      await fixture.locator('#frame').click();
      await frameResponse;
      expect(networkCounts(await status())).toEqual(afterReload);
      await fixture.locator('iframe').evaluate((frame) => frame.remove());
    });

    await test.step('review a clean screenshot and refuse changed or sensitive targets', async () => {
      await ui.reload();
      const capture = ui.getByRole('button', { name: 'Capture fixture' });
      // Invoke the extension UI without moving browser focus away from the fixture.
      await capture.evaluate((button: HTMLButtonElement) => button.click());
      const preview = ui.getByRole('img', {
        name: 'Captured fixture viewport',
      });
      await expect(preview).toHaveAttribute('src', /^data:image\/png;base64,/);
      const png = await preview.getAttribute('src');
      const sample = await fixture.locator('#marker').evaluate((marker) => {
        const { x, y, width, height } = marker.getBoundingClientRect();
        return {
          x: Math.round((x + width / 2) * window.devicePixelRatio),
          y: Math.round((y + height / 2) * window.devicePixelRatio),
        };
      });
      const sampledColor = await ui.evaluate(
        async ({ png, point }) => {
          if (!png) return [];
          const image = await createImageBitmap(
            await (await fetch(png)).blob(),
          );
          const canvas = new OffscreenCanvas(1, 1).getContext('2d');
          if (!canvas) return [];
          canvas.drawImage(image, point.x, point.y, 1, 1, 0, 0, 1, 1);
          image.close();
          return Array.from(canvas.getImageData(0, 0, 1, 1).data);
        },
        { png, point: sample },
      );
      expect(sampledColor).toEqual([33, 165, 102, 255]);
      await ui
        .getByRole('button', { name: 'Confirm review' })
        .evaluate((button: HTMLButtonElement) => button.click());
      await expect(ui.getByRole('status')).toHaveText(
        'Fixture image reviewed.',
      );
      await expect(preview).toHaveCount(0);

      await delay(1050);
      expect(await send('capture')).toHaveProperty('png');
      const other = await context.newPage();
      await other.bringToFront();
      expect(await send('review')).toEqual({ reviewed: false });
      await other.close();
      await fixture.bringToFront();
      await delay(1050);
      expect(await send('capture')).toHaveProperty('png');
      await fixture.reload();
      expect(await send('review')).toEqual({ reviewed: false });
      await expect.poll(status).toMatchObject({ counts: { reload: 2 } });
      await fixture.locator('#sensitive').click();
      await delay(1050);
      expect(await send('capture')).toHaveProperty('error');
    });

    await fixture.locator('#cross-origin').click();
    await expect.poll(status).toMatchObject({ active: false });
    expect(await send('try-without-grant')).toEqual({
      granted: Boolean(process.env.BUGTRACE_PROBE_BUILD),
    });
  } finally {
    await context.close();
  }
});
