# BugTrace product specification

BugTrace lets developers and QA engineers record a reproducible issue in a Chrome tab, inspect the evidence locally, and hand someone an offline report. A bundled localhost fixture will make the complete workflow demonstrable without an account, a production app, or an internet connection.

## Recording workflow

Open the extension on an HTTP(S) tab, start recording, reproduce the issue, optionally take and review a screenshot, then stop. The extension shows the recording state, coverage limits, and any known gaps. Open a saved report from history, filter its timeline, export it as HTML or JSON, or delete it.

One session records one tab's top-level document and continues across same-origin navigation with a visible gap when the page hooks need to reconnect. A different origin, a closed or replaced tab, or loss of access ends the session and keeps committed evidence. Incognito, browser-internal pages, extension pages, and file URLs are out of scope. The [architecture](ARCHITECTURE.md) defines the supported signal coverage.

## MVP acceptance criteria

| ID | Acceptance criterion |
| --- | --- |
| BT-01 | A supported tab shows recording after Start succeeds. Repeated Start or Stop actions can't create duplicate sessions or final reports. Stopping, closing the tab, or crossing origins preserves committed evidence and shows a reason. |
| BT-02 | On the fixture's ready document, one call at each supported console level, one uncaught JavaScript error, and one unhandled rejection appear as separate typed events. Each shows its level or category and whether optional source coordinates were available. Free-form log content is excluded under the proposed privacy policy. |
| BT-03 | A same-origin GET returning 200, one returning 503, and a connection dropped before headers each produce a network row with method, resource type, and outcome. HTTP rows show their observed status. Completed start/end pairs show elapsed milliseconds. Unavailable status or timing is labeled explicitly. |
| BT-04 | A click, form submission, same-document URL change, and same-origin full reload appear in the timeline. Interaction rows contain a fixed action and element category. Navigation shows a new page or route ordinal and any applicable capture gap. |
| BT-05 | Reports show a validated browser and OS family, viewport dimensions, device-pixel ratio, and recording start time. Unavailable environment fields are labeled explicitly. |
| BT-06 | An explicit screenshot action on the supported fixture yields one visible-viewport image after review and confirmation. Discarding a preview or detecting a target change stores zero images. Sensitive surfaces the MVP identifies cause capture to be declined. This criterion is subject to the screenshot decision in the [implementation plan](IMPLEMENTATION_PLAN.md#approved-product-decisions). |
| BT-07 | History persists across browser restart. The report viewer can filter by event kind and inspect status, timing, category, and coverage. Deleting a report removes its events and image. Expired or evicted reports disappear under the stated retention policy. |
| BT-08 | A versioned JSON file validates against its published schema. The standalone HTML file renders the same saved evidence offline without the extension. Opening it executes zero captured content and initiates zero external requests. Both formats include the approved image when present. |
| BT-09 | Fixture secrets in form fields, headers, bodies, URLs, console arguments, and errors are absent from BugTrace's saved rows, image where applicable, and both exports. The [security policy](SECURITY.md) defines the fail-closed handling and screenshot boundary. |
| BT-10 | A worker idle restart permits the same active session to continue. Browser restart or extension reload recovers an interrupted report. Burst traffic stays within the defined limits and surfaces known dropped evidence. Storage or instrumentation failures produce an actionable status and never report uncommitted evidence as saved. |

## Proposed limits

- Recording ends at 15 minutes or 2,000 committed events or 2 MiB of encoded event data, whichever comes first. Keep the earliest collected evidence and explicitly flag the limit.
- Allow one confirmed screenshot per report, up to 2 MiB of PNG bytes. A screenshot may be omitted.
- Keep up to 25 finalized reports, 50 MiB of application-counted report payload, and 30 days from finalization. Prune expired reports and evict the oldest finalized reports first, including their events and screenshots. Check on extension startup and history access and enforce the size and count caps on writes. The application byte budget excludes IndexedDB overhead and does not replace quota handling.

## Deferred

Screen recording, screenshot annotation, retrospective capture, GitHub/Jira/Linear integrations, cloud sharing and collaboration, and AI-assisted analysis. There is no backend, authentication, telemetry service, or paid API.
