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

1. Open the HTTP or HTTPS page where the bug occurs. Click **BugTrace** in the Chrome toolbar or Extensions menu.
2. Click **Start recording** in the popup. The **ON** badge indicates recording is active. Click back into the page and reproduce the issue.
3. Reopen the BugTrace popup and click **Stop recording**. The report is saved to local history.
4. Click **View reports** to open the saved report and browse local history.
5. Use **Event kind** to filter the timeline. Expand **Recording details and coverage** for the environment, timestamps, and any recorded capture gaps.
6. Choose **Export HTML** for a report someone can open offline in their browser, or **Export JSON** for the structured data. Both exports contain the complete report regardless of the timeline filter.

## Try it on the local fixture

Keep this command running in a terminal from the repository root.

```sh
npm run fixture
```

1. Open the [BugTrace fixture](http://127.0.0.1:43117/bugtrace-fixture) and start recording.
2. Click **Console log**, **Throw error**, **Reject promise**, and **Run network cases**. Wait for **Network cases complete**.
3. To attach a screenshot, reopen the BugTrace popup while the fixture is active, then choose **Capture fixture**. Review the visible viewport and choose **Attach screenshot** or **Discard**. Keep the fixture in a regular Chrome tab and clear sensitive content first.
4. Choose **Stop recording**, then **View reports**. The timeline should include the button interactions, a **Console** event, two **Exception** events, and **Request** entries for the HTTP and connection failures. If you attached the preview, the report also shows the screenshot.
5. Set **Event kind** to **Exception** to check the two error entries. Export HTML and open the downloaded file to verify that the full timeline is available offline.

## Capture limits and local storage

- Recording covers the top-level document and follows same-origin navigation. Closing the tab or navigating to a different origin ends the session and preserves saved evidence.
- The timeline shows console levels, uncaught JavaScript errors, unhandled promise rejections, and resource-load errors. Failed top-level page calls through fetch and XMLHttpRequest show elapsed time and an HTTP status when available. Use **Exception** or **Request** in the timeline filter.
- Request URLs, headers, bodies, console arguments, exception text, and form values are excluded. Screenshots are opt-in and limited to the bundled fixture.
- Reports stay in the current Chrome profile for up to 30 days, subject to limits of 25 reports and 50 MiB. Use **Delete report** for the open report or **Delete all reports** in local history.

## Run the automated checks

With the extension built, install Playwright's browser once and run the test suites.

```sh
npx playwright install chromium
npm test
npm run test:browser
```

The browser suite starts the fixture and exercises recording, filtering, screenshots, and exports. See the [Phase 5 release verification](docs/PHASE_5_RELEASE.md) for the tested Chrome version and scope.
