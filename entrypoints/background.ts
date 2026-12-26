import { Sessions } from '@/lib/background/sessions';
import { commandSchema, parseBatch } from '@/lib/core/contracts';

export default defineBackground(() => {
  const sessions = new Sessions();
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

  chrome.action.onClicked.addListener((tab) => {
    void run(() => sessions.start(tab)).then((result) => {
      if ('existing' in result || 'unavailable' in result || 'error' in result)
        void chrome.tabs.create({ url: controls }).catch(() => {});
    });
  });

  chrome.tabs.onUpdated.addListener((tabId, change) => {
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
    if (sessions.watches(tabId))
      void run(() =>
        sessions.recover({
          tabId,
          end: info.isWindowClosing ? 'interrupted' : 'tab-closed',
        }),
      );
  });
  chrome.tabs.onReplaced.addListener((_added, tabId) => {
    if (sessions.watches(tabId))
      void run(() => sessions.recover({ tabId, end: 'tab-replaced' }));
  });
  chrome.runtime.onStartup.addListener(() => {
    void run(() => sessions.recover());
  });

  chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return;
    if (sender.url === controls && sender.frameId === 0) {
      const command = commandSchema.safeParse(message);
      if (!command.success) return;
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
