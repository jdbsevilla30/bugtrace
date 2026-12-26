import { chromium, expect, test, type CDPSession } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fixtureOrigin, fixturePath } from '../lib/probe';

interface Reply {
  id?: number;
  result?: unknown;
  error?: { message: string };
}

function browserPipe(input: Writable, output: Readable) {
  let sequence = 0;
  let buffer = '';
  const listeners = new Map<number, (reply: Reply) => void>();
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    buffer += chunk;
    let boundary = buffer.indexOf('\0');
    while (boundary >= 0) {
      const reply = JSON.parse(buffer.slice(0, boundary)) as Reply;
      buffer = buffer.slice(boundary + 1);
      if (reply.id !== undefined) listeners.get(reply.id)?.(reply);
      boundary = buffer.indexOf('\0');
    }
  });
  return (sessionId?: string): CDPSession['send'] =>
    ((method: string, params?: unknown) => {
      const id = ++sequence;
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(id);
          reject(new Error(`Timed out waiting for ${method}`));
        }, 7000);
        listeners.set(id, (reply) => {
          clearTimeout(timer);
          listeners.delete(id);
          if (reply.error)
            reject(new Error(`${method}: ${reply.error.message}`));
          else resolve(reply.result);
        });
        input.write(JSON.stringify({ id, sessionId, method, params }) + '\0');
      });
    }) as CDPSession['send'];
}

for (const phase of ['feasibility', 'session'] as const) {
  test(`${phase}: an unattached worker idles out and wakes on fixture evidence`, async () => {
    const stable = process.env.BUGTRACE_CHROME_STABLE === '1';
    const executable = stable
      ? process.env.BUGTRACE_CHROME_EXE
      : chromium.executablePath();
    if (!executable)
      throw new Error(
        'Set BUGTRACE_CHROME_EXE for the Chrome Stable idle test.',
      );
    const profile = await mkdtemp(join(tmpdir(), 'bugtrace-idle-'));
    const browser = spawn(
      executable,
      [
        '--remote-debugging-pipe',
        '--enable-unsafe-extension-debugging',
        '--no-first-run',
        '--no-default-browser-check',
        `--user-data-dir=${profile}`,
        ...(stable ? [] : ['--headless']),
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
    );
    const closed = once(browser, 'exit');
    const input = browser.stdio[3];
    const output = browser.stdio[4];
    if (!(input instanceof Writable) || !(output instanceof Readable))
      throw new Error('Chrome debugging pipe unavailable.');
    const pipe = browserPipe(input, output);
    const send = pipe();

    try {
      const { product } = await send('Browser.getVersion');
      console.log(`Idle check in ${product}`);
      const { id } = await send('Extensions.loadUnpacked', {
        path: resolve(
          phase === 'session'
            ? '.output/chrome-mv3'
            : '.output/feasibility/chrome-mv3',
        ),
      });
      const uiUrl = `chrome-extension://${id}/${phase === 'session' ? 'session' : 'probe'}.html`;
      const fixtureUrl = fixtureOrigin + fixturePath;
      const ui = await send('Target.createTarget', { url: uiUrl });
      const fixture = await send('Target.createTarget', { url: fixtureUrl });
      const { sessionId: uiSession } = await send('Target.attachToTarget', {
        targetId: ui.targetId,
        flatten: true,
      });
      const { sessionId: fixtureSession } = await send(
        'Target.attachToTarget',
        {
          targetId: fixture.targetId,
          flatten: true,
        },
      );

      function evaluate(expression: string, sessionId: string) {
        return pipe(sessionId)('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
        });
      }

      await expect
        .poll(async () => {
          const result = await evaluate(
            'document.documentElement.dataset.bugtrace',
            fixtureSession,
          );
          return result.result.value;
        })
        .toBe('bugtrace-phase-0');
      const status = async () =>
        (
          await evaluate(
            phase === 'session'
              ? "chrome.runtime.sendMessage({ type: 'status' })"
              : "chrome.runtime.sendMessage('status')",
            uiSession,
          )
        ).result.value;
      if (phase === 'session') expect((await status()).active).toBeUndefined();
      else await expect.poll(status).toMatchObject({ active: false });
      await send('Target.activateTarget', { targetId: fixture.targetId });
      const { targetInfos } = await send('Target.getTargets', {
        filter: [{ type: 'tab' }],
      });
      const tab = targetInfos.find((target) => target.url === fixtureUrl);
      if (!tab) throw new Error('Fixture tab target unavailable.');
      await send('Extensions.triggerAction', { id, targetId: tab.targetId });
      await expect
        .poll(status)
        .toMatchObject(
          phase === 'session'
            ? { active: { eventCount: 0 } }
            : { active: true, counts: { start: 1 } },
        );
      const before = await status();

      // Inspect targets from the browser without attaching a debugger to the worker.
      const workerUrl = `chrome-extension://${id}/background.js`;
      const workerRunning = async () => {
        const { targetInfos } = await send('Target.getTargets', {
          filter: [{ type: 'service_worker' }],
        });
        return targetInfos.some((target) => target.url === workerUrl);
      };
      expect(await workerRunning()).toBe(true);
      await expect
        .poll(workerRunning, { timeout: 55_000, intervals: [2000] })
        .toBe(false);

      if (phase === 'session') {
        const result = await evaluate(
          `(async () => {
        const [tab] = await chrome.tabs.query({url: ${JSON.stringify(fixtureUrl)}});
        const [response] = await chrome.scripting.executeScript({
          target: {tabId: tab.id, frameIds: [0]},
          func: (sessionId) => chrome.runtime.sendMessage({
            type: 'evidence', bridgeVersion: 1, sessionId, batchSeq: 1,
            dropped: 0, entries: [{kind: 'console', payload: {level: 'log', argumentCount: 1}}]
          }),
          args: [${JSON.stringify(before.active.id)}],
        });
        return response.result;
      })()`,
          uiSession,
        );
        expect(result.result.value).toMatchObject({
          state: 'committed',
          through: 1,
        });
      } else {
        await evaluate("console.log('synthetic-wake')", fixtureSession);
      }
      // Observe the page-triggered wake before asking the worker for status.
      await expect.poll(workerRunning).toBe(true);
      await expect.poll(status).toMatchObject(
        phase === 'session'
          ? {
              active: {
                id: before.active.id,
                eventCount: 1,
                coverage: { 'worker-restart': null },
              },
            }
          : { active: true, counts: { console: 1, start: 1 } },
      );
      expect((await status()).worker).not.toBe(before.worker);
    } finally {
      await send('Browser.close').catch(() => browser.kill());
      await closed;
      await rm(profile, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      });
    }
  });
}
