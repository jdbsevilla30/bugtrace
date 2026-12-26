# BugTrace test strategy

Use the production extension build for browser tests. Keep fast policy checks in Vitest and use Playwright for behavior that depends on actual Chrome-style extension isolation, permissions, persistence or lifecycle.

| Layer | Coverage |
| --- | --- |
| Vitest unit | Validate all event variants and rejection of extra fields. Test evidence projection, enum and timestamp normalization, session transitions, deduplication, queue caps, byte accounting, retention ordering, and deterministic exports with boundary and malformed inputs. Inject a clock where needed. |
| Browser integration | Load the unpacked MV3 build in a fresh Playwright persistent Chromium context. Exercise the real worker, MAIN/ISOLATED boundary, webRequest and IndexedDB. Verify same-origin 200/503, redirects, aborted connection, reload/rebind, cross-origin and child-frame exclusion, isolated sender checks, and recovery when the renderer disappears. Include a schema migration fixture once a migration exists. |
| End-to-end | Start on the fixture, generate evidence, optionally review an approved screenshot, stop, filter and inspect the report, export both formats and delete. Restart Chromium with the same isolated profile for history and interruption checks. Verify the action gesture and browser UI coverage with a headed Chrome Stable smoke test using the unpacked build. |
| Regression | Cover duplicate Start/Stop, a delayed batch after Stop, tab replacement or session switch, quota failure, worker idle wake with an active session, missing lease after restart, browser process loss after a known commit, and PNG refusal on tab or document change. Assert earlier commits survive and the final status is accurate. |
| Security and privacy | Use synthetic canaries in credentials, URL parts, headers and bodies, editable values, console arguments and JS errors. Scan extension-owned storage and exports. Send forged and oversized page evidence and commands. Test escaping separately with inert probe strings containing HTML delimiters and URL-like text. Open the standalone file with request monitoring and verify literal rendering, zero page script execution and zero external requests. |

Use Playwright's bundled Chromium and persistent context support for the CI extension harness. Test the real action gesture in headed Chrome wherever the harness cannot grant activeTab through normal browser UI. Do not make test-only host permissions part of the shipping build. For idle termination, observe worker exit and then trigger a real wake without keeping DevTools/CDP attached. Use separate controlled failure tests for abrupt termination and stop acknowledgement. [Playwright Chrome extensions](https://playwright.dev/docs/chrome-extensions)

## Local fixture

Use one small loopback HTTP server with two ports for distinct origins and a minimal HTML/JS fixture. Provide buttons for each console level, a thrown error, an unhandled rejection, same-document navigation, full reload, cross-origin navigation, a form submit, and a deterministic burst. Provide 200, 503, redirect, delayed and socket-close routes and a cacheable resource. Include an iframe and synthetic credentials in obvious and disguised positions. A secret-free static layout with colored markers provides a stable screenshot and tab-swap reference. Drive tab close, browser kill and reload from the test harness. Assert expected events with readiness and commit signals. Use bounded waiting for browser lifecycle events.

## Benchmarks

Use the same pinned Chromium revision, Node version, fixture seed, viewport and local profile settings. Run on an otherwise idle machine, with five warm-ups and at least 20 paired runs per workload, alternating extension idle and recording on the same fixture. Record OS, CPU, browser version, commit, input mix, raw results and summary. Publish p50 and p95 for fixture completion and ingest-to-commit latency, and record known drops, event bytes, queue high-water marks, report-open time and export time. Measure idle and active renderer CPU time in a separate instrumented run so tracing does not alter lifecycle tests.

| Workload | Proposed release budget |
| --- | --- |
| 300 fixture events at 50 per second | Zero deliberate drops and p95 ingest-to-commit within 750 ms. Compare recording against idle fixture completion with a proposed p95 overhead budget of 15%. |
| 10,000 console calls within a short burst | Bounded queues and report bytes, dropped-coverage indicator, and no capture in the next session from stale batches. |
| 2,000-event report with a near-limit approved image | Viewer usable within 1 second and each export within 2 seconds at p95 on the documented reference machine. |

These budgets are proposals. Publish observed values before release and make threshold changes explicit. In hosted CI, enforce deterministic limits and correctness. Collect timing evidence on a documented reference machine.

## GitHub Actions gates

On every pull request run lockfile install, formatting and lint checks, strict type checking, Vitest, production WXT build, generated-manifest permission assertions, and the Playwright integration and end-to-end suite. Keep benchmark and headed Chrome smoke evidence in release verification. Upload failure artifacts only when they contain synthetic fixture evidence. No measurements or test results are claimed in this plan.
