import { chromium, expect, type CDPSession, type Page } from '@playwright/test';
import { resolve } from 'node:path';
import type { BridgeBatch, Command, Report } from '../lib/core/contracts';
import { fixtureOrigin, fixturePath } from '../lib/probe';

export const fixtureUrl = fixtureOrigin + fixturePath;

export async function openPopup(cdp: CDPSession, action: () => Promise<void>) {
  await action();
  let targetId: string | undefined;
  await expect
    .poll(async () => {
      const { targetInfos } = await cdp.send('Target.getTargets');
      targetId = targetInfos.find(({ url }) =>
        url.endsWith('/popup.html'),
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
    width: () => evaluate<number>('document.documentElement.clientWidth'),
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

export async function launch(
  profile: string,
  viewport?: { width: number; height: number },
) {
  const stable = process.env.BUGTRACE_CHROME_STABLE === '1';
  const context = await chromium.launchPersistentContext(profile, {
    channel: stable ? 'chrome' : 'chromium',
    headless: !stable,
    ...(viewport ? { viewport, deviceScaleFactor: 1 } : {}),
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-unsafe-extension-debugging'],
  });
  try {
    const cdp = await context.browser()!.newBrowserCDPSession();
    const { id } = await cdp.send('Extensions.loadUnpacked', {
      path: resolve(
        process.env.BUGTRACE_EXTENSION_PATH ?? '.output/chrome-mv3',
      ),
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
    const popup = (page: Page) => openPopup(cdp, () => action(page));
    async function startRecording(page: Page) {
      const controls = await popup(page);
      await controls.ready('Start recording');
      await controls.click('Start recording');
      await controls.ready('Stop recording');
      await controls.close();
      await controls.closed();
    }
    async function start() {
      const fixture = await context.newPage();
      await fixture.goto(fixtureUrl);
      await startRecording(fixture);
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
      popup,
      startRecording,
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
