# Phase 3 viewer and exports

Build with `npm ci` and `npm run build`, then load `.output/chrome-mv3` as an unpacked extension. Click the BugTrace toolbar action on the fixture to start. Click it again to open the controls, which show committed event counts and known coverage gaps. Stop to open the saved report. With no active recording, the action on a new tab opens local history.

The timeline can be filtered by event kind. Both exports always contain the full saved report in sequence order. [The Phase 1 version 1 Zod contract](../lib/core/contracts.ts) defines the JSON envelope, and the serializer validates it before writing. The HTML file displays the same evidence as the viewer and opens directly from disk. Deleting individual reports or clearing history removes their local rows and attachments. Downloaded files remain on disk.

| Acceptance | Verification |
| --- | --- |
| BT-07 | Restart with the same browser profile, open saved history, filter the timeline, and inspect coverage, categories, request status and timing. Request rows are seeded contract fixtures. Verify individual deletion, attachment cleanup, clear history, expiry, and oldest-first eviction. |
| BT-08 | Compare the downloaded JSON against the stored report and validate it with the version 1 schema. Open the downloaded HTML in an offline browser context without the extension, compare every timeline row with the viewer, and observe zero report scripts and zero external requests. |
| BT-09 | Exercise synthetic form values, POST headers and body, URLs, console calls, and errors. Scan local evidence and both downloads for the canaries. Test markup escaping and rejection of unapproved export fields. |

The production build keeps the existing manifest permissions. BT-03 network capture and screenshot capture, review, and image embedding remain deferred. The viewer and exports can display attachment metadata from the existing report contract.

Run `npm test`, `npm run build`, `node scripts/check-manifest.mjs`, and `npm run test:browser` to repeat the checks. The [Phase 0 instructions](PHASE_0_FEASIBILITY.md#reproduce) cover headed Chrome Stable.
