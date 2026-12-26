import { limits, pngPrefix } from '../core/contracts';
import { fixtureOrigin, fixturePath, marker } from '../probe';

export const screenshotFixtureUrl = fixtureOrigin + fixturePath;
export const reviewMs = 15_000;
type Target = { tabId: number; documentId: string };
type Stamp = { x: number; y: number; scale: number };
const block = 8;

// Executed by Chrome in the bound document's isolated world.
function inspectFixture(
  url: string,
  fixtureMarker: string,
  token: string,
  operation: 'stamp' | 'check' | 'unmark' | 'remove',
  colors: number[],
  size: number,
  lifetime: number,
) {
  const scope = globalThis as typeof globalThis & {
    bugtraceScreenshot?: {
      token: string;
      valid: () => boolean;
      unmark: () => void;
      close: () => void;
    };
  };
  const existing = scope.bugtraceScreenshot;
  if (operation === 'remove') {
    if (existing?.token === token) existing.close();
    return;
  }
  if (
    location.href !== url ||
    document.contentType !== 'text/html' ||
    document.documentElement.dataset.bugtrace !== fixtureMarker ||
    document.visibilityState !== 'visible' ||
    document.fullscreenElement ||
    document.pictureInPictureElement ||
    visualViewport?.scale !== 1 ||
    document.designMode !== 'off' ||
    typeof chrome.dom?.openOrClosedShadowRoot !== 'function'
  )
    return;
  const blocked =
    'iframe,frame,fencedframe,input,textarea,select,[contenteditable],object,embed,video,canvas,dialog[open],[popover]:popover-open';
  const tree = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
  let count = 0;
  for (let node = tree.nextNode(); node; node = tree.nextNode()) {
    if (
      ++count > 256 ||
      !(node instanceof HTMLElement) ||
      node.matches(blocked) ||
      chrome.dom.openOrClosedShadowRoot(node)
    )
      return;
  }

  if (operation !== 'stamp') {
    if (existing?.token !== token || !existing.valid()) return;
    if (operation === 'unmark') existing.unmark();
    return true;
  }

  const tile = document.getElementById('marker');
  if (
    !tile ||
    tile.childNodes.length ||
    getComputedStyle(tile).backgroundColor !== 'rgb(33, 165, 102)' ||
    getComputedStyle(tile).backgroundImage !== 'none'
  )
    return;
  const rect = tile.getBoundingClientRect();
  const width = colors.length * size;
  const x = Math.round(rect.left + (rect.width - width) / 2);
  const y = Math.round(rect.top + (rect.height - size) / 2);
  if (
    rect.width < width + 20 ||
    rect.height < size + 20 ||
    x < 0 ||
    y < 0 ||
    x + width > innerWidth ||
    y + size > innerHeight
  )
    return;
  existing?.close();
  const overlay = document.createElement('span');
  overlay.style.cssText = `all:initial;position:fixed;left:${x}px;top:${y}px;width:${width}px;height:${size}px;display:flex;z-index:2147483647;pointer-events:none;`;
  for (const color of colors) {
    const pixel = document.createElement('span');
    pixel.style.cssText = `all:initial;display:block;width:${size}px;height:${size}px;background:#${color.toString(16).padStart(6, '0')};`;
    overlay.append(pixel);
  }
  document.body.append(overlay);

  const controller = new AbortController();
  const observer = new MutationObserver(changed);
  observer.observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  const options = { signal: controller.signal };
  window.addEventListener('resize', changed, options);
  window.addEventListener('scroll', changed, { ...options, capture: true });
  window.addEventListener('pagehide', changed, options);
  document.addEventListener('visibilitychange', changed, options);
  document.addEventListener('fullscreenchange', changed, options);
  navigation.addEventListener('currententrychange', changed, options);
  const timer = window.setTimeout(changed, lifetime);
  function close() {
    window.clearTimeout(timer);
    observer.disconnect();
    controller.abort();
    overlay.remove();
    if (scope.bugtraceScreenshot?.token === token)
      delete scope.bugtraceScreenshot;
  }
  function changed() {
    close();
    void chrome.runtime
      .sendMessage({ type: 'fixture-screenshot-changed', token })
      .catch(() => {});
  }
  scope.bugtraceScreenshot = {
    token,
    close,
    valid: () => observer.takeRecords().length === 0,
    unmark: () => {
      overlay.remove();
      observer.takeRecords();
    },
  };
  return new Promise<Stamp>((resolve) => {
    requestAnimationFrame(() =>
      requestAnimationFrame(() => resolve({ x, y, scale: devicePixelRatio })),
    );
    window.setTimeout(() => resolve({ x, y, scale: devicePixelRatio }), 500);
  });
}

export async function inspectScreenshot(
  target: Target,
  token: string,
  operation: Parameters<typeof inspectFixture>[3],
  colors: number[] = [],
) {
  const [injection] = await chrome.scripting
    .executeScript({
      target: { tabId: target.tabId, documentIds: [target.documentId] },
      func: inspectFixture,
      args: [
        screenshotFixtureUrl,
        marker,
        token,
        operation,
        colors,
        block,
        reviewMs + 4000,
      ],
    })
    .catch(() => []);
  return injection?.frameId === 0 && injection.documentId === target.documentId
    ? injection.result
    : undefined;
}

export async function screenshotWindow(tabId: number, windowId?: number) {
  const tab = await chrome.tabs.get(tabId);
  const window = await chrome.windows.get(tab.windowId);
  // A native toolbar popup can own focus while its browser window reports
  // focused=false. The caller requires a live POPUP context and invalidates
  // it on popup blur, disconnect, or browser focus changes.
  const foreground =
    window.focused ||
    (await chrome.windows.getLastFocused()).id === tab.windowId;
  return (windowId === undefined || windowId === tab.windowId) &&
    tab.active &&
    tab.url === screenshotFixtureUrl &&
    !tab.pendingUrl &&
    tab.status === 'complete' &&
    !tab.incognito &&
    typeof tab.splitViewId === 'number' &&
    tab.splitViewId === chrome.tabs.SPLIT_VIEW_ID_NONE &&
    foreground &&
    window.type === 'normal' &&
    (window.state === 'normal' || window.state === 'maximized')
    ? tab.windowId
    : undefined;
}

export async function cleanViewport(
  dataUrl: string,
  stamp: Stamp,
  colors: number[],
) {
  if (
    !dataUrl.startsWith(pngPrefix) ||
    dataUrl.length >
      pngPrefix.length + 4 * Math.ceil(limits.attachmentBytes / 3)
  )
    throw new Error('Screenshot exceeds the PNG limit');
  const bytes = Uint8Array.fromBase64(dataUrl.slice(pngPrefix.length));
  const header = new DataView(bytes.buffer);
  if (
    bytes.length < 24 ||
    bytes.length > limits.attachmentBytes ||
    header.getBigUint64(0) !== 0x89504e470d0a1a0an ||
    header.getUint32(12) !== 0x49484452
  )
    throw new Error('Invalid PNG');
  const width = header.getUint32(16);
  const height = header.getUint32(20);
  if (!width || !height || width > 3840 || height > 2160)
    throw new Error('Screenshot dimensions exceed the limit');

  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('PNG decoding unavailable');
  const image = await createImageBitmap(
    new Blob([bytes], { type: 'image/png' }),
  );
  try {
    if (image.width !== width || image.height !== height)
      throw new Error('Invalid PNG dimensions');
    context.drawImage(image, 0, 0);
  } finally {
    image.close();
  }
  const { x, y, scale } = stamp;
  for (const [index, color] of colors.entries()) {
    const sx = Math.floor((x + (index + 0.5) * block) * scale);
    const sy = Math.floor((y + block / 2) * scale);
    const [r, g, b, alpha] = context.getImageData(sx, sy, 1, 1).data;
    if (alpha !== 255 || ((r! << 16) | (g! << 8) | b!) !== color)
      throw new Error('Could not match screenshot to the fixture');
  }
  const left = Math.floor(x * scale);
  const top = Math.floor(y * scale);
  context.fillStyle = '#21a566';
  context.fillRect(
    left,
    top,
    Math.ceil((x + colors.length * block) * scale) - left,
    Math.ceil((y + block) * scale) - top,
  );
  const png = await canvas.convertToBlob({ type: 'image/png' });
  if (png.size > limits.attachmentBytes)
    throw new Error('Screenshot exceeds the PNG limit');
  return { png, width, height };
}
