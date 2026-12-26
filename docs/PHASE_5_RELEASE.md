# Phase 5 release verification

The extension under test was the Chrome MV3 production package built from `f6db080` (Phase 4). Phase 5 adds test and release documentation. **Verified Chrome Stable version: 159.0.8154.113 on Windows 11 Pro (build 26300).** The minimum compatible Chrome version remains undetermined. Fixture screenshots require Chrome to expose tab Split View status and closed shadow root inspection.

## Package and local gates

- Node 26.13.1 and npm 11.20.0. Playwright 1.66.1 pinned Chromium to 161.0.8219.4.
- Verified ZIP SHA-256: `af17109f508e79ffbe4914d526ab7f4ae9eeee20305045f1cbb30ed7b8fe9661`. The packaged manifest was MV3 with `activeTab`, `scripting`, `storage`, and `webRequest`. It disallows incognito. The manifest check requires host permissions, optional permissions, declarative content scripts, web-accessible resources, and external connectivity declarations to be absent.
- The extracted ZIP matched the production build file for file. The test harness loaded it as an unpacked extension in headed Stable, triggered Chrome's real extension action through the browser protocol, and used trusted clicks in Chrome's toolbar popup.
- JSON from the packaged extension matched the saved report and passed the version 1 schema. Chrome Stable opened the HTML from disk in a fresh offline context, rendered the same PNG at its saved dimensions, and observed zero report scripts and zero external requests. The same checks ran on the text-only export.
- The local suite includes 17 Vitest checks and 13 browser checks per browser. The feasibility probe explicitly reports zero observed webRequest outcomes and the arbitrary-page screenshot gaps. The production tests assert the approved scope.

### Reproduce

Run with the pinned Node version. These commands use PowerShell on Windows.

```powershell
npm ci
npm run format:check
npm run lint
npm run typecheck
npm test
npm run build
node scripts/check-manifest.mjs
npx playwright install chromium
npm run test:browser
npx wxt zip -b chrome
Expand-Archive -LiteralPath .output/bugtrace-0.0.1-chrome.zip -DestinationPath .output/release-unpacked -Force
$env:BUGTRACE_CHROME_STABLE = '1'
$env:BUGTRACE_CHROME_EXE = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
$env:BUGTRACE_EXTENSION_PATH = '.output/release-unpacked'
node scripts/check-manifest.mjs .output/release-unpacked/manifest.json
npx playwright test --output .output/release-stable
Remove-Item Env:BUGTRACE_CHROME_STABLE, Env:BUGTRACE_CHROME_EXE, Env:BUGTRACE_EXTENSION_PATH
npx playwright test -c playwright.benchmark.config.ts
```

## Acceptance checklist

| ID | Result | Evidence |
| --- | --- | --- |
| BT-01 | Pass | The Chrome action starts one session. Repeated commands, same-origin rebind, tab closure, and cross-origin exit preserve the earlier commits and final reason. |
| BT-02 | Pass | Five console levels and distinct uncaught error and rejection events retain structural fields. |
| BT-03 | Deferred | The permission feasibility probe delivered zero request outcomes. The report contract still supports request rows, which the reader tests seed as synthetic data. |
| BT-04 | Pass | Trusted clicks and form submission, same-document changes, and full reload produce the expected rows, ordinals, and rebind coverage. |
| BT-05 | Pass | Reports validate browser and OS family, viewport, device-pixel ratio, and start time. Unavailable fields have explicit labels. |
| BT-06 | Pass for the loopback fixture | Confirming saved one PNG. Discard, popup close, tab or window switching, reload, and DOM changes during preview saved zero images. Refusal covered credential fields, a cross-origin frame in closed shadow DOM, and Split View. |
| BT-07 | Pass | Local history survives restart. Filtering, retention limits, expiry, and cascading deletion of rows and attachments were exercised. |
| BT-08 | Pass | Version 1 JSON and standalone, inert offline HTML matched the saved evidence. Both included the approved PNG when present. |
| BT-09 | Pass within the approved fixture scope | Synthetic canaries were checked in local rows and exports. The clean fixture's image was verified by its decoded marker, and the credential and frame cases were refused. |
| BT-10 | Pass | An idle worker resumed the same active session. Browser-process loss recovered committed data. Bounded ingest, stale batches, rate caps, failed transactions, and finalization retries were exercised. |
| Arbitrary-page screenshots | Deferred | The feasibility probe could capture Split View and missed a cross-origin frame in closed shadow DOM. Chrome's capture result lacks a source document identifier. The production flow is limited to the bundled loopback fixture. |

## Performance

The reference machine was an AMD Ryzen 5 9600X (6 cores, 12 logical processors) running Windows 11 Pro build 26300. The benchmark used the production build, Playwright Chromium 161.0.8219.4, Node 26.13.1, fresh profiles per workload, a 1280 × 900 viewport at DPR 1, and fixture seed `0x5eed2026`. It ran five warm-up pairs and 20 measured pairs per workload, alternating idle-first and recording-first. Quantiles use nearest rank and exclude warm-ups.

Normal recording used 300 synthetic calls cycling the five console levels at 50 calls per second. The burst called `console.log` 10,000 times in one task, then tested that a prior-session batch could not enter the next session. Ingest latency starts at each fixture call and ends at the relay's commit acknowledgement, which follows IndexedDB commit. The queue estimate uses the call and batch-send timestamps with overflow accounted for. In a synchronous burst the exact peak follows from the initial batch's overflow and the number of calls before the relay could flush. Idle has no ingest latency.

The large report contained 1,999 committed synthetic console events and one PNG approved in the native popup, from a deterministic background displayed on the fixture. Report-open timing ends when the timeline and export actions are usable and Chrome decodes the image. Export timing includes completed browser download but excludes a user file picker. With another fixture emitting synthetic console calls, the paired modes compare a separate active recording against the idle extension. Renderer task time is collected in a separate CDP Performance run for normal and burst traffic, over five measured pairs after five warm-ups. It covers fixture execution through its last console call.

| Workload and metric | Idle p50 / p95 | Recording p50 / p95 | Observed result |
| --- | --- | --- | --- |
| Normal fixture completion | 6,000.3 / 6,000.9 ms | 6,000.2 / 6,000.9 ms | Paired p95 overhead was 0.022%, within 15%. |
| Normal ingest to commit acknowledgement | ? | 141.9 / 262.5 ms | Within 750 ms at p95. All 300 events committed in every pair. Each report held 55,110 event bytes. The pending queue was 14 entries at p95 and reached 24. |
| Burst fixture completion | 109.5 / 129.0 ms | 156.9 / 188.3 ms | All 20 bursts capped the pending queue at 128, stored 128 events (23,188 event bytes), and surfaced 9,872 overflow drops. The next session accepted only its one new event. |
| Burst ingest to commit acknowledgement | ? | 114.1 / 265.5 ms | Measured on the 128 commits per burst. |
| Large report open | 1,111.8 / 1,376.2 ms | 1,151.0 / 1,344.4 ms | Above the 1,000 ms p95 budget in both modes. |
| Large report HTML export | 180.3 / 240.1 ms | 185.7 / 278.5 ms | Within the 2,000 ms p95 budget. |
| Large report JSON export | 161.3 / 261.9 ms | 130.2 / 261.3 ms | Within the 2,000 ms p95 budget. |

The approved PNG measured 1,940,309 bytes, 92.5% of the 2 MiB cap. The large-report fixture emitted 100 calls at 50/s during each viewer/export trial. The comparisons use the proposed budgets in the original test strategy. Background activity was present on the reference machine. For example, the normal paired runs saw median total host CPU utilization of 21.7% including the benchmark. These timings describe the observed desktop conditions.

| Instrumented renderer task time | Idle p50 / p95 | Recording p50 / p95 |
| --- | --- | --- |
| Normal | 53.5 / 61.4 ms | 80.0 / 86.9 ms |
| Burst | 122.5 / 123.1 ms | 173.7 / 180.6 ms |

The burst paired runs saw 41.5% median total host CPU utilization. The benchmark harness stores raw JSON in the ignored `.output/benchmarks` directory by default. For this verification, the five result files are collected locally in `.output/phase-5-evidence`.

## Public release gates

| Gate | Status |
| --- | --- |
| Open-source license | Pending owner decision. |
| Hosted GitHub Actions | The private [BugTrace repository](https://github.com/jdbsevilla30/bugtrace) hosts the smoke workflow. The [baseline run](https://github.com/jdbsevilla30/bugtrace/actions/runs/51999014726) failed when the direct Chromium process lost its debugging pipe on Ubuntu. Phase 5 aligns the fixture-only direct launch with Playwright's hosted Chromium sandbox setting and records Chrome stderr on pipe failure. Follow the [Phase 5 smoke checks](https://github.com/jdbsevilla30/bugtrace/actions/workflows/smoke.yml). |
