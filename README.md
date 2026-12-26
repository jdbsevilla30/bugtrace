# BugTrace

BugTrace records structural diagnostics for one HTTP(S) tab at a time. Reports stay in local Chrome storage and can be exported as standalone HTML or versioned JSON.

## Local setup

Use Node 26.13.1 and desktop Chrome Stable. Phase 5 verified Chrome Stable 159.0.8154.113 on Windows 11.

```sh
npm ci
npm run build
npm run fixture
```

Open `chrome://extensions`, enable **Developer mode**, and use **Load unpacked** to select `.output/chrome-mv3`. Open `http://127.0.0.1:43117/bugtrace-fixture` and click BugTrace's toolbar action to start. Use the fixture buttons to generate diagnostics.

The second toolbar action on the fixture opens screenshot review. Use **Capture fixture** on a clear fixture in a normal, non-split Chrome tab. Review the preview and choose **Attach screenshot** or **Discard**. Use **Open recording controls** to stop, filter the report, and export HTML or JSON. Open the HTML download directly from disk. Delete reports through local history.

Network capture (BT-03) and screenshots of arbitrary pages are deferred. See [release verification](docs/PHASE_5_RELEASE.md) for the browser checks, performance results, and public release gates.
