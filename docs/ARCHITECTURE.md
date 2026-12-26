# BugTrace architecture

## Browser feasibility

| Mechanism | Feasibility and decision |
| --- | --- |
| Chrome Debugger / CDP | Offers broader network, console and exception coverage. Attaching needs a privileged permission, displays a warning bar, can detach when DevTools opens, and adds target management for frames and workers. Active attachment also changes worker lifetime. Defer. [Debugger API](https://developer.chrome.com/docs/extensions/reference/api/debugger) · [Worker lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle) |
| On-demand scripts | Use MAIN for console, webpage errors, and failed fetch and XMLHttpRequest calls. Use ISOLATED for interactions and relay. The page can tamper with MAIN hooks. Late injection, saved references to original methods, browser-suppressed exceptions, child frames and workers can escape capture. [Content scripts](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts) · [Scripting API](https://developer.chrome.com/docs/extensions/reference/api/scripting) |
| Chrome webRequest | The feasibility build probes passive metadata. The release build uses page-level API failures because the temporary activeTab grant did not expose the required subresource outcomes. [webRequest](https://developer.chrome.com/docs/extensions/reference/api/webRequest) · [activeTab](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab) |
| Fetch/XHR, Resource Timing and DevTools network | Observe HTTP 4xx/5xx responses and failed completions from the top-level page. The wrappers preserve the response or rejection and record only the method when safely available, status, and elapsed time. Opaque fetch responses, traffic outside the top-level page, and calls through previously cached native functions can escape capture. [Resource Timing](https://developer.mozilla.org/en-US/docs/Web/API/PerformanceResourceTiming) · [DevTools network](https://developer.chrome.com/docs/extensions/reference/api/devtools/network) |
| Tabs and Navigation API | Use tab events for full loads, closure and replacement and top-document currententrychange for same-document URL changes. captureVisibleTab captures a window's active tab without returning a tab or document ID. Spike identity checks. Single-frame tabCapture is a possible alternative that needs separate approval for added permissions and stream handling. [Tabs](https://developer.chrome.com/docs/extensions/reference/api/tabs) · [Navigation event](https://developer.mozilla.org/en-US/docs/Web/API/Navigation/currententrychange_event) · [tabCapture](https://developer.chrome.com/docs/extensions/reference/api/tabCapture) |

Target desktop Chrome Stable with WXT's Chrome MV3 build. Set a minimum Chrome version from the spike and API requirements. [WXT targets](https://wxt.dev/guide/essentials/target-different-browsers.html)

## Module boundaries

| Area | Responsibility |
| --- | --- |
| Core (strict TypeScript and Zod) | Contracts, allowlisted evidence projection, session and retention rules, and HTML/JSON serializers. No Chrome, React, or Dexie imports. |
| Capture adapters | Chrome tab and screenshot APIs plus two injected scripts. MAIN observes console calls, webpage errors, and API failures. ISOLATED observes trusted clicks and submits, notes navigation, and relays summaries. |
| Background entrypoint | Registers listeners synchronously, checks command and document identity, owns session writes, and coordinates capture and backpressure. |
| Dexie repository | Session rows, events indexed by session and sequence, and PNG attachments. Owns transactional writes and deletion. Versions IndexedDB migrations independently of export schema versions. |
| Extension pages | The React popup hosts recording controls, status, and fixture screenshot review. The extension page shows history and the report viewer. Use Tailwind and shadcn/ui selectively. Read via the background interface and export using local Blob downloads. |

## Event contracts

Persist schemaVersion (1), sessionId, seq (committed ingest order), elapsedMs (nonnegative relative to session start), source (page, browser, or session), and an optional report-local page ordinal. Sequence orders arrivals across sources. Browser tab, window, document and request IDs remain internal.

| Kind | Allowlisted payload |
| --- | --- |
| console | Level (debug, log, info, warn, error), capped argument count |
| exception | Uncaught error, unhandled rejection, or resource-load failure. JavaScript errors have an optional category and source coordinates. Resource failures have an allowlisted resource type. |
| request | Method and resource type enums with other fallback, outcome (http, failed, redirected, incomplete), nullable HTTP status and durationMs, optional normalized failure category |
| interaction | Action (click or submit), element category enum |
| navigation | Kind (full document or same document), report-local route ordinal |
| screenshot | Attachment ID, dimensions, byte count |
| coverage | Fixed reason such as reinjecting, worker restart, adapter unavailable, or overflow and known drop counts where available |

The report envelope includes format version, start and end times, end reason, environment, coverage, events and optional approved PNG. Store aggregate coverage separately so a warning survives a full event list. Show missing status, timing and environment fields explicitly. Bridge v1 uses a separate strict schema and bounded batch sequence, tied to the active document through Chrome sender context. [MessageSender](https://developer.chrome.com/docs/extensions/reference/api/runtime#type-MessageSender)

## Session and recovery

1. Serialize commands. Create a pending draft and a lease keyed by session ID in trusted chrome.storage.session. Bind tab and document before activation. Give every hook an absolute expiry and tear it down on Stop where possible. Restore a wrapped method only if BugTrace still owns its wrapper.
2. Project evidence before enqueue. Start with 128 pending summaries per producer queue, batches of 32, a 250 ms flush target, one page batch in flight, and ingress rate limits. Observe API failures at completion using the page clock. Report unavailable HTTP status when no response was observable.
3. Commit events, sequence, deduplication state, coverage and counters atomically. Acknowledge after commit and deduplicate retries per lease, document and batch sequence. Serialize finalization with writes and enforce the [report limits](PRODUCT_SPEC.md#proposed-limits) in the write path. On quota or transaction failure, stop collecting, preserve earlier commits and surface the failure. Retry failed finalization at the next successful open.
4. On worker wake, reconcile the saved draft, lease, tab and document before accepting evidence. Idle suspension preserves committed batches and the browser-session lease. Uncommitted evidence can be lost. Surface possible gaps and distinguish unknown loss from known drops. A missing lease after browser restart or extension reload marks an interrupted draft. Expired leases stop producers locally and finalize on next worker activity. [Worker lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle) · [Chrome session storage](https://developer.chrome.com/docs/extensions/reference/api/storage#storage_areas)
5. A full same-origin navigation retires the old document binding, marks a gap and reattaches after the new document is accessible. Collapse duplicate tab notifications. Finalize on origin change, lost access, tab closure or replacement. Record navigation without persisting a destination URL.

See [Security](SECURITY.md) for the permission, screenshot and export boundaries.
