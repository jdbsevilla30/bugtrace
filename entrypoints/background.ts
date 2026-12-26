import { Sessions } from '@/lib/background/sessions';
import { Screenshots } from '@/lib/background/screenshots';
import { commandSchema, parseBatch } from '@/lib/core/contracts';

export default defineBackground(() => {
  const sessions = new Sessions(undefined, () => screenshots.invalidate());
  const reports = chrome.runtime.getURL('session.html');
  const popup = chrome.runtime.getURL('popup.html');

  async function popupTab(sender: chrome.runtime.MessageSender) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['POPUP'],
      documentUrls: [popup],
      documentIds: sender.documentId ? [sender.documentId] : undefined,
      frameIds: [0],
    });
    if (contexts.length !== 1) return;
    const [tab] = await chrome.tabs.query({
      active: true,
      lastFocusedWindow: true,
    });
    return tab;
  }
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
    const fromPopup =
      sender.url === popup &&
      !sender.tab &&
      (sender.frameId === undefined || sender.frameId === 0);
    if (fromPopup || (sender.url === reports && sender.frameId === 0)) {
      const parsed = commandSchema.safeParse(message);
      if (!parsed.success) return;
      const command = parsed.data;
      if (command.type === 'start') {
        if (!fromPopup) return;
        void popupTab(sender)
          .then((tab) =>
            tab ? run(() => sessions.start(tab)) : { unavailable: true },
          )
          .then(reply, () => reply({ unavailable: true }));
        return true;
      }
      if (command.type === 'stop') screenshots.invalidate();
      const tab =
        command.type === 'status' && fromPopup
          ? popupTab(sender).catch(() => undefined)
          : undefined;
      void Promise.resolve(tab)
        .then((target) => run(() => sessions.command(command, target)))
        .then(reply);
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
