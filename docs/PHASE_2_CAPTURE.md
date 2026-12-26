# Phase 2 diagnostic capture

Load the production build from `.output/chrome-mv3`. Invoke BugTrace on an HTTP(S) tab to start. Invoke it again to open the session controls and stop. The Phase 1 report command returns the environment and timeline for the finalized session.

| Acceptance | Browser verification |
| --- | --- |
| BT-02 | Five console levels, an uncaught error with source coordinates, and an unhandled rejection. Original console calls keep their receiver, arguments, return values and thrown values. Argument counts cap at 255. |
| BT-04 | Trusted button and editable-field clicks, a form submission, a same-document URL change, and a same-origin reload. The reload records a capture gap and advances the page and route ordinals. Subsequent calls reach the new document's binding. |
| BT-05 | The report records the browser and OS family, viewport dimensions, pixel ratio, and recording start time. Unavailable environment fields are represented by `null` for the Phase 3 viewer. |
| Lifecycle and privacy | Stop restores console methods still owned by BugTrace and preserves page replacements. Worker idle wake resumes capture from the existing document. Tests check a 10,000-call burst, child-frame and synthetic-event exclusion, and scan the report, database and extension storage for synthetic secrets and raw URLs. |

The MAIN hook sees calls made through the installed console wrappers and trusted top-document exception events. Native error branding yields the general error category when available. Coordinates are included only when the browser gives positive line or column numbers. Earlier calls, saved original methods, child frames, workers, suppressed browser exceptions, and page-replaced hooks can escape capture. A page can also spoof structural summaries within its own session.

The isolated relay keeps a bounded queue and retries an unacknowledged batch with the same sequence. Stop, document exit, and expiry close the producer. Summaries still queued at teardown can be lost. On worker wake, the existing producer continues against the browser-session lease. Full same-origin navigation starts a fresh binding. Origin changes and revoked access end the session.

The manifest still declares `activeTab`, `scripting`, `storage`, and `webRequest`. BT-03 network capture and screenshots remain deferred. The Phase 0 probe is a separate build.

Run `npm ci`, `npm run build`, `node scripts/check-manifest.mjs`, `npx playwright install chromium`, and `npm run test:browser`. The [Phase 0 browser instructions](PHASE_0_FEASIBILITY.md#reproduce) also cover headed Chrome Stable.
