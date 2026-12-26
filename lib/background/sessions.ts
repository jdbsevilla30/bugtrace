import { z } from 'zod';
import { attachCapture, detachCapture } from '../capture/adapters';
import { screenshotFixtureUrl } from '../capture/fixture-screenshot';
import {
  endReason,
  environmentSchema,
  limits,
  type BridgeBatch,
  type Command,
  type EndReason,
} from '../core/contracts';
import { Repository, type SessionStatus } from '../storage/repository';

const leaseKey = 'recordingLease';
const leaseSchema = z.strictObject({
  id: z.uuid(),
  tabId: z.int().nonnegative(),
  documentId: z.string().min(1).max(128),
  page: z.int().positive(),
  expires: z.int().nonnegative(),
  ending: endReason.optional(),
});
type Lease = z.infer<typeof leaseSchema>;
type TabSignal = {
  tabId: number;
  end?: 'tab-closed' | 'tab-replaced' | 'interrupted';
};

function originOf(url?: string) {
  const parsed = url && URL.parse(url);
  return parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
    ? parsed.origin
    : undefined;
}

// Executed in the isolated world. Evidence never includes the origin or browser IDs.
function inspectDocument() {
  return {
    origin: location.origin,
    width: innerWidth,
    height: innerHeight,
    pixelRatio: devicePixelRatio,
  };
}

async function inspect(tabId: number) {
  const [injection] = await chrome.scripting
    .executeScript({
      target: { tabId, frameIds: [0] },
      func: inspectDocument,
    })
    .catch(() => []);
  return injection?.documentId && injection.result
    ? {
        ...injection.result,
        documentId: injection.documentId,
      }
    : undefined;
}

const storageMessage = 'Recording stopped because local storage failed.';

export class Sessions {
  readonly worker = crypto.randomUUID();
  private queue = Promise.resolve();
  private lease?: Lease;
  private origin?: string;
  private ready = false;
  private pendingEnd?: { id: string; reason: EndReason };
  private last?: SessionStatus;
  private fault?: string;

  constructor(
    private readonly repository = new Repository(),
    private readonly recordingEnded = () => {},
  ) {}

  run<T>(work: () => Promise<T>) {
    const next = this.queue.then(work);
    this.queue = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  watches(tabId: number) {
    return !this.ready || this.lease?.tabId === tabId;
  }

  accepts(sender: chrome.runtime.MessageSender) {
    const lease = this.lease;
    return (
      sender.id === chrome.runtime.id &&
      sender.frameId === 0 &&
      sender.documentLifecycle === 'active' &&
      Boolean(sender.documentId) &&
      Boolean(originOf(sender.url)) &&
      (!this.ready ||
        Boolean(
          lease &&
          !lease.ending &&
          sender.tab?.id === lease.tabId &&
          sender.documentId === lease.documentId &&
          (!this.origin || originOf(sender.url) === this.origin),
        ))
    );
  }

  private async save(lease: Lease) {
    await chrome.storage.session.set({ [leaseKey]: lease });
    this.lease = lease;
  }

  private async clearLease() {
    this.lease = undefined;
    this.origin = undefined;
    // A stale lease cannot authorize writes after the draft commits finalization.
    await chrome.storage.session.remove(leaseKey).catch(() => {});
  }

  private async badge(text: string) {
    await chrome.action.setBadgeText({ text }).catch(() => {});
  }

  private async finish(id: string, reason: EndReason) {
    this.pendingEnd = { id, reason };
    if (this.lease?.id === id && this.lease.ending !== reason) {
      const ending = { ...this.lease, ending: reason };
      this.lease = ending;
      // The volatile intent allows recovery if IndexedDB is temporarily unavailable.
      await this.save(ending).catch(() => {});
      await detachCapture(ending);
    }
    const final = await this.repository.finalize(id, reason);
    await this.retire(final);
    return final;
  }

  private async retire(final: SessionStatus | undefined) {
    this.recordingEnded();
    if (this.lease && !this.lease.ending) await detachCapture(this.lease);
    this.last = final;
    await this.clearLease();
    this.pendingEnd = undefined;
    await this.badge(final?.endReason === 'storage-failure' ? '!' : '');
  }

  async storageFailure() {
    this.ready = false;
    const failed = this.pendingEnd?.id ?? this.lease?.id;
    const final =
      failed &&
      (await this.finish(failed, 'storage-failure').catch(() => undefined));
    this.fault = final
      ? `${storageMessage} Earlier commits are in local history.`
      : `${storageMessage} Reopen BugTrace to retry saving earlier commits.`;
    await this.badge('!');
    return { error: this.fault };
  }

  private async attach(lease: Lease) {
    const complete = await attachCapture(lease).catch(() => undefined);
    if (complete === undefined) {
      await this.finish(lease.id, 'adapter-unavailable');
      return false;
    }
    if (!complete)
      await this.repository.recordCoverage(
        lease.id,
        'adapter-unavailable',
        null,
      );
    return true;
  }

  private async reconcileTarget(signal?: TabSignal, actionTab?: number) {
    const lease = this.lease;
    if (!lease) return;
    if (signal?.tabId === lease.tabId && signal.end) {
      await this.finish(lease.id, signal.end);
      return;
    }
    if (Date.now() >= lease.expires) {
      await this.finish(lease.id, 'expired');
      return;
    }
    const tab = await chrome.tabs.get(lease.tabId).catch(() => undefined);
    if (!tab) {
      await this.finish(lease.id, 'tab-closed');
      return;
    }
    const tabOrigin = originOf(tab.url);
    if (this.origin && tabOrigin && this.origin !== tabOrigin) {
      await this.finish(lease.id, 'origin-changed');
      return;
    }
    if (tab.status === 'loading') return;
    const doc = await inspect(lease.tabId);
    if (!doc || !originOf(doc.origin)) {
      // Chrome can hide the new URL when navigation revokes activeTab.
      await this.finish(lease.id, 'access-lost');
      return;
    }
    if (this.origin && this.origin !== doc.origin) {
      await this.finish(lease.id, 'origin-changed');
      return;
    }

    const draft = await this.repository.draft();
    if (!draft) return;
    if (doc.documentId !== lease.documentId) {
      // An action may have freshly granted access to a different origin. On a
      // cold wake, only the original document can establish continuity here.
      if (!this.origin && actionTab === lease.tabId) {
        await this.finish(lease.id, 'access-lost');
        return;
      }
      await detachCapture(lease);
      await this.save({
        ...lease,
        documentId: doc.documentId,
        page: draft.page + 1,
      });
    }
    this.origin = doc.origin;
    if (this.lease && draft.page !== this.lease.page) {
      const final = await this.repository.rebind(lease.id, this.lease.page);
      if (final) await this.retire(final);
      else await this.attach(this.lease);
    }
  }

  async recover(signal?: TabSignal, actionTab?: number) {
    if (this.pendingEnd) {
      const final = await this.finish(
        this.pendingEnd.id,
        this.pendingEnd.reason,
      );
      if (final?.endReason === 'storage-failure')
        this.fault = `${storageMessage} Earlier commits are in local history.`;
    }
    if (this.ready) {
      if (
        this.lease &&
        (signal?.tabId === this.lease.tabId || actionTab === this.lease.tabId)
      )
        await this.reconcileTarget(signal, actionTab);
      else if (this.lease && Date.now() >= this.lease.expires)
        await this.finish(this.lease.id, 'expired');
      return;
    }

    await this.repository.prune();
    const draft = await this.repository.draft();
    const stored = await chrome.storage.session.get(leaseKey);
    const saved = leaseSchema.safeParse(stored[leaseKey]);
    this.lease = saved.success ? saved.data : undefined;
    if (!draft) {
      if (stored[leaseKey] !== undefined) await this.clearLease();
      if (!this.last) await this.badge('');
    } else if (this.lease?.id !== draft.id || draft.state === 'pending') {
      await this.finish(draft.id, 'interrupted');
    } else if (this.lease.ending) {
      await this.finish(draft.id, this.lease.ending);
    } else {
      await this.repository.recordCoverage(draft.id, 'worker-restart', null);
      await this.reconcileTarget(signal, actionTab);
      if (this.lease) await this.badge('ON');
    }
    this.ready = true;
  }

  async start(tab: chrome.tabs.Tab) {
    await this.recover(undefined, tab.id);
    if (this.lease) return { existing: true };
    if (tab.id === undefined || tab.incognito || !originOf(tab.url))
      return { unavailable: true };
    const doc = await inspect(tab.id);
    if (!doc || doc.origin !== originOf(tab.url)) {
      this.fault =
        'Could not access this document. Open an HTTP or HTTPS page and invoke BugTrace again.';
      await this.badge('!');
      return { unavailable: true };
    }
    const platform = await chrome.runtime
      .getPlatformInfo()
      .catch(() => undefined);
    const brands = (
      navigator as Navigator & {
        userAgentData?: { brands: readonly { brand: string }[] };
      }
    ).userAgentData?.brands;
    const browser = brands?.some(({ brand }) => brand === 'Google Chrome')
      ? 'chrome'
      : brands?.some(({ brand }) => brand === 'Chromium')
        ? 'chromium'
        : /\bChrome\//.test(navigator.userAgent)
          ? 'chrome'
          : null;
    const families: Partial<Record<chrome.runtime.PlatformOs, string>> = {
      win: 'windows',
      mac: 'mac',
      linux: 'linux',
      cros: 'chromeos',
      android: 'android',
    };
    const { shape } = environmentSchema;
    const id = crypto.randomUUID();
    const environment = environmentSchema.parse({
      browser,
      os: platform ? (families[platform.os] ?? 'other') : null,
      viewportWidth: shape.viewportWidth.safeParse(doc.width).data ?? null,
      viewportHeight: shape.viewportHeight.safeParse(doc.height).data ?? null,
      devicePixelRatio:
        shape.devicePixelRatio.safeParse(doc.pixelRatio).data ?? null,
    });
    this.pendingEnd = { id, reason: 'interrupted' };
    const startedAt = await this.repository.create(id, environment);
    await this.save({
      id,
      tabId: tab.id,
      documentId: doc.documentId,
      page: 1,
      expires: startedAt + limits.durationMs,
    });
    this.origin = doc.origin;
    await this.repository.activate(id);
    this.pendingEnd = undefined;
    this.fault = undefined;
    this.last = undefined;
    if (!this.lease || !(await this.attach(this.lease))) {
      this.fault = 'Could not attach diagnostic capture to this document.';
      await this.badge('!');
      return { unavailable: true };
    }
    await this.badge('ON');
    return { started: true };
  }

  async screenshotTarget() {
    await this.recover();
    const binding = this.lease;
    if (!binding || binding.ending) return;
    const draft = await this.repository.draft();
    if (draft?.state === 'active' && draft.id === binding.id)
      return { binding, attached: Boolean(draft.image) };
  }

  async attachScreenshot(
    target: Lease,
    image: { png: Blob; width: number; height: number },
    signal: AbortSignal,
  ) {
    const lease = this.lease;
    if (
      lease?.id !== target.id ||
      lease.ending ||
      lease.documentId !== target.documentId ||
      lease.page !== target.page
    )
      return false;
    const result = await this.repository.attachScreenshot(
      lease.id,
      lease.page,
      image,
      signal,
    );
    if ('terminal' in result && result.terminal)
      await this.retire(result.terminal);
    return result.saved;
  }

  async ingest(batch: BridgeBatch, sender: chrome.runtime.MessageSender) {
    await this.recover();
    const lease = this.lease;
    if (!lease || lease.id !== batch.sessionId || !this.accepts(sender))
      return { state: 'inactive' };
    const result = await this.repository.ingest(batch, lease.page);
    if ('terminal' in result && result.terminal)
      await this.retire(result.terminal);
    if (result.state === 'committed')
      return {
        state: result.state,
        through: result.through,
        finalized: Boolean(result.terminal),
      };
    return result.state === 'out-of-order'
      ? { state: result.state, expected: result.expected }
      : { state: result.state };
  }

  async command(
    command: Exclude<Command, { type: 'start' }>,
    tab?: chrome.tabs.Tab,
  ) {
    // A popup can wake the worker after Chrome has freshly granted activeTab.
    // Pass its target to recovery so a new document cannot extend an old lease.
    await this.recover(undefined, !this.ready ? tab?.id : undefined);
    switch (command.type) {
      case 'status': {
        const draft = await this.repository.draft();
        const active =
          draft && this.lease
            ? {
                id: draft.id,
                startedAt: draft.startedAt,
                eventCount: draft.eventCount,
                coverage: draft.coverage,
              }
            : undefined;
        const last =
          this.last ??
          (active ? undefined : await this.repository.finalizedStatus());
        return {
          worker: this.worker,
          active,
          last,
          error: this.fault,
          canStart:
            tab?.id !== undefined &&
            !tab.incognito &&
            Boolean(originOf(tab.url)),
          canScreenshot:
            Boolean(active) &&
            this.lease?.tabId === tab?.id &&
            tab?.url === screenshotFixtureUrl,
        };
      }
      case 'stop':
        if (this.lease?.id === command.sessionId)
          return this.finish(command.sessionId, 'stopped');
        return this.repository.finalizedStatus(command.sessionId);
      case 'history':
        return this.repository.history();
      case 'report':
        return this.repository.report(command.sessionId);
      case 'delete':
        await this.repository.deleteReports(command.sessionId);
        if (this.last?.id === command.sessionId) this.last = undefined;
        return { deleted: true };
      case 'delete-all':
        await this.repository.deleteReports();
        this.last = undefined;
        return { deleted: true };
    }
  }
}
