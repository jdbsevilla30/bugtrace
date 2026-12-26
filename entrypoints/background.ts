import { Sessions } from '@/lib/background/sessions';
import { Screenshots } from '@/lib/background/screenshots';
import { commandSchema, parseBatch } from '@/lib/core/contracts';

export default defineBackground(() => {
  const sessions = new Sessions(undefined, () => screenshots.invalidate());
  const controls = chrome.runtime.getURL('session.html');
  let ingestPending = false;
  const tabUpdates = new Map<number, boolean>();

  function run<T>(task: () => Promise<T>) {
    return sessions.run(async () => {
      try {
        return await task();
      } catch {
        return sessions.storageFailure();
      }
    });
  }

  const screenshots = new Screenshots({
    run: (task) => sessions.run(task),
    target: () => sessions.screenshotTarget(),
    attach: async (target, image, signal) => {
      try {
        return await sessions.attachScreenshot(target, image, signal);
      } catch (error) {
        await sessions.storageFailure();
        throw error;
      }
    },
  });
  chrome.runtime.onConnect.addListener((port) => screenshots.connect(port));
  chrome.tabs.onActivated.addListener(() => screenshots.invalidate());
  chrome.tabs.onDetached.addListener(() => screenshots.invalidate());
  chrome.windows.onFocusChanged.addListener(() => screenshots.invalidate());
  chrome.windows.onBoundsChanged.addListener(() => screenshots.invalidate());

  chrome.action.onClicked.addListener((tab) => {
    void run(() => sessions.start(tab)).then((result) => {
      if ('existing' in result || 'unavailable' in result || 'error' in result)
        void chrome.tabs.create({ url: controls }).catch(() => {});
    });
  });

  chrome.tabs.onUpdated.addListener((tabId, change) => {
    if (
      sessions.watches(tabId) &&
      (change.url !== undefined ||
        change.status === 'loading' ||
        change.splitViewId !== undefined)
    )
      screenshots.invalidate();
    if (
      (change.url === undefined && change.status !== 'complete') ||
      !sessions.watches(tabId)
    )
      return;
    if (tabUpdates.has(tabId)) {
      tabUpdates.set(tabId, true);
      return;
    }
    function reconcile() {
      tabUpdates.set(tabId, false);
      void run(() => sessions.recover({ tabId })).then(() => {
        if (tabUpdates.get(tabId) && sessions.watches(tabId)) reconcile();
        else tabUpdates.delete(tabId);
      });
    }
    reconcile();
  });
  chrome.tabs.onRemoved.addListener((tabId, info) => {
    if (sessions.watches(tabId)) {
      screenshots.invalidate();
      void run(() =>
        sessions.recover({
          tabId,
          end: info.isWindowClosing ? 'interrupted' : 'tab-closed',
        }),
      );
    }
  });
  chrome.tabs.onReplaced.addListener((_added, tabId) => {
    if (sessions.watches(tabId)) {
      screenshots.invalidate();
      void run(() => sessions.recover({ tabId, end: 'tab-replaced' }));
    }
  });
  chrome.runtime.onStartup.addListener(() => {
    void run(() => sessions.recover());
  });

  chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return;
    if (screenshots.changed(message, sender)) return;
    if (sender.url === controls && sender.frameId === 0) {
      const command = commandSchema.safeParse(message);
      if (!command.success) return;
      if (command.data.type === 'stop') screenshots.invalidate();
      void run(() => sessions.command(command.data)).then(reply);
      return true;
    }
    if (!sessions.accepts(sender)) {
      if (sender.tab && sender.frameId === 0 && sender.documentId)
        reply({ state: 'inactive' });
      return;
    }
    if (ingestPending) {
      reply({ state: 'retry' });
      return;
    }
    const batch = parseBatch(message);
    if (!batch) {
      reply({ state: 'rejected' });
      return;
    }
    ingestPending = true;
    void run(() => sessions.ingest(batch, sender)).then((result) => {
      ingestPending = false;
      reply(result);
    });
    return true;
  });
});
