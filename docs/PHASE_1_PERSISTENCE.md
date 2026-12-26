# Phase 1 session persistence

Run `npm ci`, `npm test`, `npm run build`, `node scripts/check-manifest.mjs`, `npx playwright install chromium` and `npm run test:browser`. Load `.output/chrome-mv3` for Phase 1. Invoke the extension action on an HTTP(S) tab to start, then invoke it again to open the recording controls.

The background owns one draft, with its tab and document binding in trusted session storage. The worker validates the bridge before queuing a batch and accepts a single batch in flight. Acknowledgements follow transaction commit. Retrying a batch on the same document does not advance the sequence or count drops again. Full same-origin reloads create a fresh document binding and a navigation gap. When Chrome revokes access and withholds the destination's origin, the report ends with `access-lost`.

The IndexedDB report remains after restart. A draft without its browser-session lease becomes an interrupted report. IndexedDB failures stop collection. The worker retries a failed finalization on subsequent activity and keeps evidence from earlier commits. History and report reads enforce expiry, and finalization also enforces count and byte budgets. Individual deletion, deletion of all reports, and eviction remove event and attachment rows in the same transaction.

| Acceptance | Phase 1 verification |
| --- | --- |
| BT-01 | Duplicate Start and Stop, stale Stop, same-origin reload, cross-origin termination, tab closure, and preservation of committed evidence. |
| BT-07 | History and report data after process restart, deletion and cascading cleanup, expiry, oldest-first count and byte eviction. |
| BT-10 | An unattached worker idles out and resumes the same draft on a document-bound batch. Failed ingest rolls back. Failed finalization retries. The producer buffer and worker reject or account for oversized, duplicate, out-of-order, and rate-limited batches. |

The browser tests deliver synthetic summaries through Chrome's isolated world. Diagnostic hooks are Phase 2, and the history viewer, filtering, and exports are Phase 3. The production build uses the approved permissions and does not register network capture or take screenshots. The separate [Phase 0 build](PHASE_0_FEASIBILITY.md) retains the feasibility probes.
