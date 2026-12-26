import {
  isFixture,
  isFixtureRequest,
  fixtureOrigin,
  marker,
  pageEvidence,
  probeCommand,
} from '@/lib/probe';

interface Lease {
  tabId: number;
  windowId: number;
  documentId: string;
  expires: number;
}

interface ProbeState {
  lease: Lease;
  counts: Record<string, number>;
}

const sessionKey = 'fixtureProbe';
const probePage = chrome.runtime.getURL('probe.html');
const lifetime = 10 * 60_000;

function inspectFixture(expectedMarker: string) {
  return {
    fixture: document.documentElement.dataset.bugtrace === expectedMarker,
    visible: document.visibilityState === 'visible',
    safe:
      !document.fullscreenElement &&
      !document.querySelector(
        'iframe, frame, input, textarea, [contenteditable], object, embed, video, canvas, dialog[open]',
      ),
  };
}

function installRelay(bridge: string, expires: number) {
  const scope = globalThis as typeof globalThis & {
    bugtraceFixtureCleanup?: () => void;
  };
  scope.bugtraceFixtureCleanup?.();
  const controller = new AbortController();
  const send = (kind: string) => {
    if (Date.now() < expires)
      void chrome.runtime.sendMessage({ bridge, kind }).catch(() => {});
  };
  const options = { signal: controller.signal, capture: true };
  window.addEventListener(
    bridge,
    (event) => send((event as CustomEvent<string>).detail),
    options,
  );
  document.addEventListener(
    'click',
    (event) => {
      if (event.isTrusted) send('click');
    },
    options,
  );
  document.addEventListener(
    'submit',
    (event) => {
      if (event.isTrusted) send('submit');
    },
    options,
  );
  const pageNavigation = (window as Window & { navigation?: EventTarget })
    .navigation;
  pageNavigation?.addEventListener(
    'currententrychange',
    () => send('spa'),
    options,
  );
  const timer = window.setTimeout(cleanup, Math.max(0, expires - Date.now()));
  function cleanup() {
    window.clearTimeout(timer);
    controller.abort();
    delete scope.bugtraceFixtureCleanup;
  }
  scope.bugtraceFixtureCleanup = cleanup;
}

function installMain(bridge: string, expires: number) {
  const scope = globalThis as typeof globalThis & {
    bugtraceFixtureCleanup?: () => void;
  };
  scope.bugtraceFixtureCleanup?.();
  const controller = new AbortController();
  const send = (kind: string) => {
    if (Date.now() < expires)
      window.dispatchEvent(new CustomEvent(bridge, { detail: kind }));
  };
  const log = console.log;
  const wrapper: typeof console.log = (...args: unknown[]) => {
    try {
      send('console');
    } catch {
      // The probe must preserve the behavior of the original console call.
    }
    Reflect.apply(log, console, args);
  };
  console.log = wrapper;
  window.addEventListener('error', () => send('exception'), {
    signal: controller.signal,
  });
  window.addEventListener('unhandledrejection', () => send('rejection'), {
    signal: controller.signal,
  });
  const timer = window.setTimeout(cleanup, Math.max(0, expires - Date.now()));
  function cleanup() {
    window.clearTimeout(timer);
    controller.abort();
    if (console.log === wrapper) console.log = log;
    delete scope.bugtraceFixtureCleanup;
  }
  scope.bugtraceFixtureCleanup = cleanup;
}

function uninstall() {
  (
    globalThis as typeof globalThis & { bugtraceFixtureCleanup?: () => void }
  ).bugtraceFixtureCleanup?.();
}

async function validatePng(png: string) {
  const limit = 3_000_000;
  if (!png.startsWith('data:image/png;base64,') || png.length > 4_000_000)
    throw new Error('PNG exceeds the fixture limit.');
  const source = await (await fetch(png)).blob();
  const header = new DataView(await source.slice(0, 24).arrayBuffer());
  if (
    header.byteLength !== 24 ||
    header.getBigUint64(0) !== 0x89504e470d0a1a0an ||
    header.getUint32(12) !== 0x49484452
  ) {
    throw new Error('Invalid PNG header.');
  }
  const width = header.getUint32(16);
  const height = header.getUint32(20);
  if (
    width < 1 ||
    height < 1 ||
    width > 3840 ||
    height > 2160 ||
    source.size > limit
  )
    throw new Error('PNG exceeds the fixture limit.');
  const image = await createImageBitmap(source);
  const canvas = new OffscreenCanvas(width, height);
  try {
    const context = canvas.getContext('2d');
    if (!context || image.width !== width || image.height !== height)
      throw new Error('Invalid PNG dimensions.');
    context.drawImage(image, 0, 0);
  } finally {
    image.close();
  }
  const clean = await canvas.convertToBlob({ type: 'image/png' });
  if (clean.size > limit) throw new Error('PNG exceeds the fixture limit.');
  const bytes = new Uint8Array(await clean.arrayBuffer());
  return `data:image/png;base64,${bytes.toBase64()}`;
}

export default defineBackground(() => {
  const worker = crypto.randomUUID();
  let pending = Promise.resolve();
  let epoch = 0;
  let lastCapture = 0;
  let preview: { png: string; epoch: number; expires: number } | undefined;

  function run<T>(task: () => Promise<T>): Promise<T> {
    const result = pending.then(task);
    pending = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  function invalidate() {
    epoch++;
    if (preview) {
      preview = undefined;
      void chrome.runtime.sendMessage('preview-invalidated').catch(() => {});
    }
  }

  async function read() {
    const state = (await chrome.storage.session.get(sessionKey))[sessionKey] as
      ProbeState | undefined;
    return state && state.lease.expires > Date.now() ? state : undefined;
  }

  async function save(state: ProbeState, kind: string) {
    state.counts[kind] = Math.min(1000, (state.counts[kind] ?? 0) + 1);
    await chrome.storage.session.set({ [sessionKey]: state });
  }

  async function inspect(tabId: number, documentId?: string) {
    const [result] = await chrome.scripting.executeScript({
      target: documentId
        ? { tabId, documentIds: [documentId] }
        : { tabId, frameIds: [0] },
      func: inspectFixture,
      args: [marker],
    });
    return result;
  }

  async function attach(
    tabId: number,
    windowId: number,
    expires: number,
  ): Promise<Lease> {
    const page = await inspect(tabId);
    if (!page?.result?.fixture || !page.documentId)
      throw new Error('Expected the local fixture.');
    const target = { tabId, documentIds: [page.documentId] };
    await chrome.scripting.executeScript({
      target,
      func: installRelay,
      args: [marker, expires],
    });
    await chrome.scripting.executeScript({
      target,
      world: 'MAIN',
      func: installMain,
      args: [marker, expires],
    });
    return { tabId, windowId, documentId: page.documentId, expires };
  }

  async function stop(state: ProbeState) {
    invalidate();
    await chrome.storage.session.remove(sessionKey);
    const { tabId, documentId } = state.lease;
    const target = { tabId, documentIds: [documentId] };
    await Promise.allSettled([
      chrome.scripting.executeScript({ target, func: uninstall }),
      chrome.scripting.executeScript({
        target,
        world: 'MAIN',
        func: uninstall,
      }),
    ]);
    await chrome.action
      .setPopup({ tabId: state.lease.tabId, popup: '' })
      .catch(() => {});
    await chrome.action.setBadgeText({ text: '' });
  }

  chrome.action.onClicked.addListener((tab) => {
    if (!isFixture(tab.url) || tab.id === undefined) return;
    const { id, windowId } = tab;
    void run(async () => {
      const existing = await read();
      if (existing) await stop(existing);
      const lease = await attach(id, windowId, Date.now() + lifetime);
      await save({ lease, counts: {} }, 'start');
      await chrome.action.setPopup({ tabId: id, popup: 'probe.html' });
      await chrome.action.setBadgeText({ text: 'ON' });
    }).catch(console.error);
  });

  chrome.tabs.onUpdated.addListener((tabId, update, tab) => {
    if (
      update.status !== 'loading' &&
      update.status !== 'complete' &&
      !update.url
    )
      return;
    if (update.status === 'loading' || update.url) invalidate();
    void run(async () => {
      const state = await read();
      if (state?.lease.tabId !== tabId) return;
      if (update.status !== 'loading' && !isFixture(tab.url)) {
        await stop(state);
      } else if (update.status === 'complete') {
        const page = await inspect(tabId);
        if (page?.documentId !== state.lease.documentId) {
          state.lease = await attach(tabId, tab.windowId, state.lease.expires);
          await save(state, 'reload');
          await chrome.action.setPopup({ tabId, popup: 'probe.html' });
        }
      }
    }).catch(console.error);
  });

  function retireTab(tabId: number) {
    invalidate();
    void run(async () => {
      const state = await read();
      if (state?.lease.tabId === tabId) await stop(state);
    }).catch(console.error);
  }

  chrome.tabs.onRemoved.addListener(retireTab);
  chrome.tabs.onReplaced.addListener((_added, removed) => retireTab(removed));
  chrome.tabs.onActivated.addListener(invalidate);
  chrome.windows.onFocusChanged.addListener(invalidate);

  const fixtureHost = new URL(fixtureOrigin).hostname;
  const filter = { urls: [`http://${fixtureHost}/*`] };
  function network(
    details: chrome.webRequest.WebRequestDetails,
    outcome: string,
  ) {
    void run(async () => {
      const state = await read();
      if (state && isFixtureRequest(details, state.lease))
        await save(state, outcome);
    }).catch(console.error);
  }
  chrome.webRequest.onCompleted.addListener((details) => {
    const { statusCode } = details;
    network(
      details,
      statusCode === 200 || statusCode === 503
        ? `http-${statusCode}`
        : 'http-other',
    );
  }, filter);
  chrome.webRequest.onErrorOccurred.addListener(
    (details) => network(details, 'failed'),
    filter,
  );
  chrome.webRequest.onBeforeRedirect.addListener(
    (details) => network(details, 'redirected'),
    filter,
  );

  async function stillTarget(lease: Lease, expectedEpoch: number) {
    const [active] = await chrome.tabs.query({
      windowId: lease.windowId,
      active: true,
    });
    const window = await chrome.windows.get(lease.windowId);
    if (
      active?.id !== lease.tabId ||
      active.pendingUrl ||
      !isFixture(active.url) ||
      !window.focused ||
      window.state === 'fullscreen'
    )
      return false;
    const page = await inspect(lease.tabId, lease.documentId).catch(
      () => undefined,
    );
    return (
      epoch === expectedEpoch &&
      Boolean(page?.result?.fixture && page.result.visible && page.result.safe)
    );
  }

  async function capture(state: ProbeState | undefined) {
    if (!state || Date.now() - lastCapture < 1000)
      return { error: 'Capture unavailable.' };
    const startEpoch = epoch;
    try {
      if (!(await stillTarget(state.lease, startEpoch)))
        return { error: 'Target is unavailable or has a sensitive surface.' };
      lastCapture = Date.now();
      const png = await validatePng(
        await chrome.tabs.captureVisibleTab(state.lease.windowId, {
          format: 'png',
        }),
      );
      if (!(await stillTarget(state.lease, startEpoch)))
        return { error: 'Target changed during capture.' };
      const candidate = {
        png,
        epoch: startEpoch,
        expires: Date.now() + 15_000,
      };
      preview = candidate;
      setTimeout(() => {
        if (preview === candidate) invalidate();
      }, 15_000);
      return { png };
    } catch {
      return { error: 'Chrome could not capture the target.' };
    }
  }

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name === 'preview' && port.sender?.url === probePage) {
      const candidate = preview;
      port.onDisconnect.addListener(() => {
        if (preview && preview === candidate) invalidate();
      });
    }
  });

  chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return;
    if (sender.url === probePage) {
      const command = probeCommand.safeParse(message);
      if (!command.success) return;
      void run(async () => {
        const state = await read();
        switch (command.data) {
          case 'status':
            return {
              worker,
              active: Boolean(state),
              counts: state?.counts ?? {},
            };
          case 'try-without-grant': {
            const [tab] = await chrome.tabs.query({
              active: true,
              lastFocusedWindow: true,
            });
            const result =
              tab?.id === undefined
                ? undefined
                : await inspect(tab.id).catch(() => undefined);
            return { granted: Boolean(result?.result?.fixture) };
          }
          case 'capture':
            preview = undefined;
            return capture(state);
          case 'review': {
            const candidate = preview;
            preview = undefined;
            const reviewed = Boolean(
              candidate &&
              state &&
              candidate.expires > Date.now() &&
              (await stillTarget(state.lease, candidate.epoch)),
            );
            return { reviewed };
          }
          case 'discard':
            invalidate();
            return { discarded: true };
          case 'stop':
            if (state) await stop(state);
            return { stopped: true };
        }
      }).then(reply, () => reply({ error: 'Probe command failed.' }));
      return true;
    }
    if (
      typeof message !== 'object' ||
      message === null ||
      !('bridge' in message) ||
      message.bridge !== marker ||
      !('kind' in message)
    )
      return;
    const kind = pageEvidence.safeParse(message.kind);
    if (!kind.success || sender.frameId !== 0 || !isFixture(sender.url)) return;
    if (kind.data === 'spa') invalidate();
    void run(async () => {
      const state = await read();
      if (
        state &&
        sender.tab?.id === state.lease.tabId &&
        sender.documentId === state.lease.documentId
      ) {
        await save(state, kind.data);
      }
    }).catch(console.error);
  });
});
