import {
  cleanViewport,
  inspectScreenshot,
  reviewMs,
  screenshotWindow,
} from '../capture/fixture-screenshot';
import {
  pngPrefix,
  screenshotCommand,
  type ScreenshotUpdate,
} from '../core/contracts';

type Binding = {
  id: string;
  tabId: number;
  documentId: string;
  page: number;
  expires: number;
};
type Image = Awaited<ReturnType<typeof cleanViewport>>;
type Candidate = {
  token: string;
  target: Binding;
  port: chrome.runtime.Port;
  windowId?: number;
  image?: Image;
  controller: AbortController;
  expires: number;
  timer?: ReturnType<typeof setTimeout>;
};

export const screenshotPopup = 'screenshot.html';

export class Screenshots {
  private current?: Candidate;
  private nextCapture = performance.now() + 1000;

  constructor(
    private readonly sessions: {
      run: (task: () => Promise<void>) => Promise<unknown>;
      target: () => Promise<
        { binding: Binding; attached: boolean } | undefined
      >;
      attach: (
        target: Binding,
        image: Image,
        signal: AbortSignal,
      ) => Promise<boolean>;
    },
  ) {}

  private send(port: chrome.runtime.Port, message: ScreenshotUpdate) {
    try {
      port.postMessage(message);
    } catch {
      if (this.current?.port === port) this.clear();
    }
  }

  private clear() {
    const candidate = this.current;
    if (!candidate) return;
    this.current = undefined;
    candidate.controller.abort();
    candidate.image = undefined;
    clearTimeout(candidate.timer);
    void inspectScreenshot(candidate.target, candidate.token, 'remove');
  }

  invalidate() {
    const port = this.current?.port;
    this.clear();
    if (port) this.send(port, { type: 'cleared' });
  }

  changed(message: unknown, sender: chrome.runtime.MessageSender) {
    const candidate = this.current;
    if (
      !candidate ||
      sender.tab?.id !== candidate.target.tabId ||
      sender.frameId !== 0 ||
      sender.documentId !== candidate.target.documentId
    )
      return false;
    if (
      typeof message !== 'object' ||
      message === null ||
      !('type' in message) ||
      message.type !== 'fixture-screenshot-changed' ||
      !('token' in message) ||
      message.token !== candidate.token
    )
      return false;
    this.invalidate();
    return true;
  }

  connect(port: chrome.runtime.Port) {
    const sender = port.sender;
    if (port.name !== 'screenshot') return;
    if (
      sender?.id !== chrome.runtime.id ||
      sender.tab ||
      (sender.frameId !== undefined && sender.frameId !== 0) ||
      sender.url !== chrome.runtime.getURL(screenshotPopup)
    ) {
      port.disconnect();
      return;
    }
    let open = true;
    let popupWindow: number | undefined;
    let busy = false;
    port.onDisconnect.addListener(() => {
      open = false;
      if (this.current?.port === port) this.clear();
    });
    const run = (work: () => Promise<void>) => {
      if (busy) return;
      busy = true;
      void this.sessions
        .run(async () => {
          if (open) await work();
        })
        .catch(() => {
          if (open)
            this.send(port, {
              type: 'error',
              message: 'Could not complete the screenshot action.',
            });
        })
        .finally(() => {
          busy = false;
        });
    };
    port.onMessage.addListener((message: unknown) => {
      const parsed = screenshotCommand.safeParse(message);
      if (!parsed.success) return;
      const command = parsed.data;
      if (command.type === 'open') {
        if (popupWindow !== undefined) return;
        run(async () => {
          const popups = await chrome.runtime.getContexts({
            contextTypes: ['POPUP'],
            documentUrls: [chrome.runtime.getURL(screenshotPopup)],
            documentIds: sender.documentId ? [sender.documentId] : undefined,
            frameIds: [0],
          });
          if (!open) return;
          if (popups.length !== 1) {
            port.disconnect();
            return;
          }
          popupWindow = command.windowId;
          const target = await this.sessions.target();
          if (open)
            this.send(port, {
              type: 'ready',
              attached: target?.attached ?? false,
            });
        });
        return;
      }
      const windowId = popupWindow;
      if (windowId === undefined) return;
      if (command.type === 'discard') {
        if (this.current?.port === port) this.clear();
        this.send(port, { type: 'cleared' });
        return;
      }
      run(() =>
        command.type === 'capture'
          ? this.capture(port, windowId, () => open)
          : this.confirm(port, command.candidateId),
      );
    });
  }

  private valid(candidate: Candidate) {
    return (
      this.current === candidate &&
      Date.now() < candidate.expires &&
      Date.now() < candidate.target.expires
    );
  }

  private async stillTarget(
    candidate: Candidate,
    operation: 'check' | 'unmark' = 'check',
  ) {
    return (
      this.valid(candidate) &&
      (await screenshotWindow(candidate.target.tabId, candidate.windowId)) !==
        undefined &&
      (await inspectScreenshot(
        candidate.target,
        candidate.token,
        operation,
      )) === true &&
      this.valid(candidate)
    );
  }

  private async capture(
    port: chrome.runtime.Port,
    popupWindow: number,
    open: () => boolean,
  ) {
    if (this.current) {
      this.send(port, {
        type: 'error',
        message: 'Finish the current screenshot review first.',
      });
      return;
    }
    const state = await this.sessions.target();
    if (!open()) return;
    if (!state || state.attached) {
      this.send(port, {
        type: 'error',
        message: 'This recording cannot accept a screenshot.',
      });
      return;
    }
    const candidate: Candidate = {
      token: crypto.randomUUID(),
      target: state.binding,
      port,
      controller: new AbortController(),
      expires: Date.now() + 4000,
    };
    this.current = candidate;
    const fail = (message: string) => {
      if (this.current !== candidate) return;
      this.clear();
      this.send(port, {
        type: 'error',
        message: `Screenshot refused. ${message}`,
      });
    };
    candidate.timer = setTimeout(() => fail('Capture timed out.'), 4000);
    try {
      const windowId = await screenshotWindow(
        candidate.target.tabId,
        popupWindow,
      );
      if (windowId === undefined || !this.valid(candidate))
        return fail(
          'Use the BugTrace fixture in a focused, non-split Chrome tab.',
        );
      candidate.windowId = windowId;
      const colors = Array.from(
        crypto.getRandomValues(new Uint32Array(6)),
        (value) => value & 0xffffff,
      );
      const stamp = await inspectScreenshot(
        candidate.target,
        candidate.token,
        'stamp',
        colors,
      );
      if (!stamp || stamp === true || !(await this.stillTarget(candidate)))
        return fail(
          'The fixture changed, is offscreen, or contains a sensitive surface.',
        );
      if (performance.now() < this.nextCapture) {
        this.clear();
        this.send(port, {
          type: 'error',
          message: 'Wait one second before capturing again.',
        });
        return;
      }
      this.nextCapture = performance.now() + 1000;
      const raw = await chrome.tabs.captureVisibleTab(windowId, {
        format: 'png',
      });
      if (!(await this.stillTarget(candidate, 'unmark')))
        return fail('The fixture changed during capture.');
      const image = await cleanViewport(raw, stamp, colors);
      const png =
        pngPrefix + new Uint8Array(await image.png.arrayBuffer()).toBase64();
      if (!(await this.stillTarget(candidate)))
        return fail('The fixture changed during capture.');
      candidate.image = image;
      candidate.expires = Date.now() + reviewMs;
      clearTimeout(candidate.timer);
      candidate.timer = setTimeout(() => {
        if (this.current === candidate) this.invalidate();
      }, reviewMs);
      this.send(port, {
        type: 'preview',
        candidateId: candidate.token,
        png,
        expires: candidate.expires,
      });
    } catch {
      fail(
        'Chrome did not return a PNG that matches the fixture within the size limits.',
      );
    } finally {
      if (this.current !== candidate)
        void inspectScreenshot(candidate.target, candidate.token, 'remove');
    }
  }

  private async confirm(port: chrome.runtime.Port, token: string) {
    const candidate = this.current;
    if (
      !candidate?.image ||
      candidate.port !== port ||
      candidate.token !== token
    ) {
      this.send(port, { type: 'cleared' });
      return;
    }
    const image = candidate.image;
    try {
      const { target } = candidate;
      if (
        (await this.stillTarget(candidate)) &&
        (await this.sessions.attach(target, image, candidate.controller.signal))
      ) {
        this.send(port, { type: 'attached' });
      } else {
        this.send(port, { type: 'cleared' });
      }
    } catch {
      this.send(port, {
        type: 'error',
        message: 'Could not save the screenshot. Check recording status.',
      });
    } finally {
      if (this.current === candidate) this.clear();
    }
  }
}
