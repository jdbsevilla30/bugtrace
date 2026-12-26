import { mainWorld } from './main-world';

type CaptureTarget = {
  id: string;
  tabId: number;
  documentId: string;
  expires: number;
};
export type RelayControl =
  | {
      type: 'start-capture';
      sessionId: string;
      channel: string;
      expires: number;
    }
  | { type: 'stop-capture' };

export async function attachCapture(lease: CaptureTarget) {
  const { id, tabId, documentId, expires } = lease;
  const target = { tabId, documentIds: [documentId] };
  const channel = `bugtrace-${crypto.randomUUID()}`;
  await chrome.scripting.executeScript({ target, files: ['capture-relay.js'] });
  const control: RelayControl = {
    type: 'start-capture',
    sessionId: id,
    channel,
    expires,
  };
  const relay: { navigation: boolean } | undefined =
    await chrome.tabs.sendMessage(tabId, control, { documentId });
  if (!relay) throw new Error('Capture relay unavailable');

  const [main] = await chrome.scripting
    .executeScript({
      target,
      world: 'MAIN',
      func: mainWorld,
      args: [{ channel, expires }],
    })
    .catch(() => []);
  return main?.result === true && relay.navigation;
}

export async function detachCapture({ tabId, documentId }: CaptureTarget) {
  const control: RelayControl = { type: 'stop-capture' };
  await Promise.allSettled([
    chrome.tabs.sendMessage(tabId, control, { documentId }),
    chrome.scripting.executeScript({
      target: { tabId, documentIds: [documentId] },
      world: 'MAIN',
      func: mainWorld,
      args: [null],
    }),
  ]);
}
