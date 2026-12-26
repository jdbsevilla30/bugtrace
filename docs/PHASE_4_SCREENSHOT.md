# Phase 4 fixture screenshots

Run `npm run fixture`, load the production unpacked build and open `http://127.0.0.1:43117/bugtrace-fixture` in a normal desktop Chrome window. Click BugTrace to start recording. Click it again to open the screenshot controls for the fixture. Clear secrets, click **Capture fixture**, then **Attach screenshot** after reviewing the image. Close the popup or choose **Discard** to cancel. Reviews expire after 15 seconds. Capture requires Chrome's tab Split View status and closed-shadow-root inspection APIs. Missing browser checks cause refusal.

Use **Open recording controls** to stop and inspect the report. The viewer and both exports include the confirmed PNG. The version 1 JSON schema carries it as `image.png`; screenshot events retain attachment metadata only. Deleting the report removes its local PNG and events. Downloads remain on disk.

| Acceptance | Browser verification |
| --- | --- |
| BT-06 | Drive the real Chrome toolbar popup. Cancel, close the popup, switch tabs and reload during review. Verify zero attachments in those cases. Refuse credential fields, a cross-origin frame in closed shadow DOM, and Split View. Check the clean fixture marker and attach exactly one PNG across repeated popup opens. |
| BT-08 | Validate the downloaded JSON against the report schema. Open the HTML from disk in an offline Chrome context and verify the same PNG decodes at the stored dimensions. Observe zero report scripts and zero external requests. |
| BT-09 | Exercise the existing synthetic secret canaries and verify the screenshot refuses the field and frame surfaces. Verify local deletion removes the image and its timeline event. |

Run `npm ci`, `npm run build`, `node scripts/check-manifest.mjs`, `npm test`, and `npm run test:browser`. The [Phase 0 instructions](PHASE_0_FEASIBILITY.md#reproduce) cover headed Chrome Stable. BT-03 network capture and arbitrary-page screenshots remain deferred.
