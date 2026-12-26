# BugTrace

BugTrace is a Chrome extension for recording and sharing the steps around a browser bug. It captures console levels, JavaScript error categories, interactions, and navigation from one HTTP or HTTPS tab. Reports stay in your Chrome profile and export as standalone HTML or versioned JSON.

## Install locally

Use Node.js 26.13.1 and desktop Chrome. From the repository root, install the dependencies and build the extension.

```sh
npm ci
npm run build
```

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Select **Load unpacked** and choose the repository's `.output/chrome-mv3` folder.
3. Open Chrome's **Extensions** menu and pin **BugTrace** for quick access.

After rebuilding, click **Reload** on the BugTrace entry at `chrome://extensions`.

## Record and share a bug

1. Open the HTTP or HTTPS page where the bug occurs. Click **BugTrace** in the toolbar or Extensions menu. The **ON** badge indicates recording has started.
2. Reproduce the bug in that tab.
3. Click **BugTrace** again to open the recording controls. On the bundled fixture, the second click opens screenshot review first. Choose **Open recording controls** to continue.
4. Click **Stop recording**. The saved report opens automatically. You can also select a report from **Local history**.
5. Use **Event kind** to filter the timeline. Expand **Recording details and coverage** for the environment, timestamps, and any recorded capture gaps.
6. Choose **Export HTML** for a report someone can open offline in their browser, or **Export JSON** for the structured data. Both exports contain the complete report regardless of the timeline filter.

## Try it on the local fixture

Keep this command running in a terminal from the repository root.

```sh
npm run fixture
```

1. Open the [BugTrace fixture](http://127.0.0.1:43117/bugtrace-fixture) and start recording.
2. Click **Console log**, **Throw error**, and **Reject promise**.
3. To attach a screenshot, click **BugTrace** again while the fixture is active, then choose **Capture fixture**. Review the visible viewport and choose **Attach screenshot** or **Discard**. Keep the fixture in a regular Chrome tab and clear sensitive content first.
4. Choose **Open recording controls**, then **Stop recording**. The timeline should include the button interactions, a **Console** event, and two **Exception** events. If you attached the preview, the report also shows the screenshot.
5. Set **Event kind** to **Exception** to check the two error entries. Export HTML and open the downloaded file to verify that the full timeline is available offline.

## Capture limits and local storage

- Recording covers the top-level document and follows same-origin navigation. Closing the tab or navigating to a different origin ends the session and preserves saved evidence.
- Console arguments and form values are excluded. Screenshots are opt-in and limited to the bundled fixture. Network capture is deferred.
- Reports stay in the current Chrome profile for up to 30 days, subject to limits of 25 reports and 50 MiB. Use **Delete report** for the open report or **Delete all reports** in local history.

## Run the automated checks

With the extension built, install Playwright's browser once and run the test suites.

```sh
npx playwright install chromium
npm test
npm run test:browser
```

The browser suite starts the fixture and exercises recording, filtering, screenshots, and exports. See the [Phase 5 release verification](docs/PHASE_5_RELEASE.md) for the tested Chrome version and scope.
