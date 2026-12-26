import { bridgeEntry, limits, type BridgeEntry } from '@/lib/core/contracts';
import { EvidenceBuffer, type BatchReply } from '@/lib/core/evidence-buffer';
import type { RelayControl } from '@/lib/capture/adapters';

export default defineUnlistedScript(() => {
  const scope = globalThis as typeof globalThis & {
    __bugtraceStopRelay?: () => void;
  };
  scope.__bugtraceStopRelay?.();
  let stopCapture: (() => void) | undefined;

  function unload() {
    stopCapture?.();
    chrome.runtime.onMessage.removeListener(control);
    if (scope.__bugtraceStopRelay === unload) delete scope.__bugtraceStopRelay;
  }

  function control(
    message: RelayControl,
    sender: chrome.runtime.MessageSender,
    reply: (value: unknown) => void,
  ) {
    if (sender.id !== chrome.runtime.id || sender.tab) return;
    if (message?.type === 'stop-capture') {
      unload();
      reply(true);
    } else if (message?.type === 'start-capture' && !stopCapture) {
      const { sessionId, expires, channel } = message;
      if (Date.now() >= expires) return;
      const controller = new AbortController();
      const buffer = new EvidenceBuffer(sessionId, expires);
      const options = { capture: true, signal: controller.signal };
      let flushTimer: number | undefined;

      stopCapture = () => {
        buffer.close();
        controller.abort();
        window.clearTimeout(flushTimer);
        window.clearTimeout(expiryTimer);
      };

      function schedule(delay: number = limits.flushMs) {
        flushTimer = window.setTimeout(() => void flush(), delay);
      }

      async function flush() {
        await buffer.flush((batch): Promise<BatchReply> =>
          chrome.runtime.sendMessage(batch),
        );
        flushTimer = undefined;
        if (buffer.isClosed || !chrome.runtime.id) unload();
        else if (buffer.hasWork)
          schedule(buffer.batchReady ? 0 : limits.flushMs);
      }

      function offer(entry: BridgeEntry) {
        if (Date.now() >= expires) {
          unload();
          return;
        }
        buffer.offer(entry);
        if (flushTimer === undefined) schedule();
      }

      window.addEventListener(
        channel,
        (event) => {
          if (!(event instanceof CustomEvent)) return;
          const detail: unknown = event.detail;
          if (typeof detail !== 'string' || detail.length > 224) return;
          try {
            const entry = bridgeEntry.safeParse(JSON.parse(detail));
            if (
              entry.success &&
              (entry.data.kind === 'console' ||
                entry.data.kind === 'exception' ||
                entry.data.kind === 'request')
            )
              offer(entry.data);
          } catch {
            // MAIN is untrusted. Ignore malformed messages before enqueue.
          }
        },
        options,
      );

      document.addEventListener(
        'click',
        (event) => {
          if (!event.isTrusted) return;
          let element: 'button' | 'link' | 'input' | 'other' = 'other';
          for (const target of event.composedPath()) {
            if (target instanceof HTMLButtonElement) element = 'button';
            else if (target instanceof HTMLAnchorElement) element = 'link';
            else if (
              target instanceof HTMLInputElement ||
              target instanceof HTMLTextAreaElement ||
              target instanceof HTMLSelectElement
            )
              element = 'input';
            if (element !== 'other') break;
          }
          offer({ kind: 'interaction', payload: { action: 'click', element } });
        },
        options,
      );

      document.addEventListener(
        'submit',
        (event) => {
          if (event.isTrusted && event.target instanceof HTMLFormElement)
            offer({
              kind: 'interaction',
              payload: { action: 'submit', element: 'form' },
            });
        },
        options,
      );

      const navigation = (
        window as Window & {
          navigation?: EventTarget & { currentEntry: { url?: string } | null };
        }
      ).navigation;
      navigation?.addEventListener(
        'currententrychange',
        (event) => {
          const { from } = event as Event & { from?: { url?: string } };
          if (from?.url !== navigation.currentEntry?.url)
            offer({ kind: 'navigation' });
        },
        options,
      );

      window.addEventListener('pagehide', unload, options);
      const expiryTimer = window.setTimeout(unload, expires - Date.now());
      reply({ navigation: Boolean(navigation) });
    }
  }

  scope.__bugtraceStopRelay = unload;
  chrome.runtime.onMessage.addListener(control);
});
