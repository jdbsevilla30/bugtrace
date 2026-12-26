# Phase 0 feasibility results

**December 27, 2026 · Windows · Node 26.13.1**

The unpacked build was tested in headed Chrome Stable 159.0.8154.113 and Playwright Chromium 161.0.8219.4. The generated Chrome MV3 manifest declares `activeTab`, `scripting`, `storage` and `webRequest`, with incognito disabled and no host permissions.

| Check | Result |
| --- | --- |
| Gesture grant | Pass in both browsers. Fixture scripting was refused before the action. The tests invoked Chrome's default extension action through the browser protocol and confirmed the resulting grant. Physical toolbar input was outside this test. |
| MAIN and ISOLATED worlds | Pass in both. The worker received structural console calls, thrown errors, rejected promises, click and submit signals from the bound fixture document. |
| Navigation | Pass in both. A same-document route change was observed, a same-origin reload rebound to the new document, and a cross-origin navigation ended the probe. |
| Worker wake | Pass in both. The worker stopped after about 30 seconds with no debugger attached to it. A fixture console call woke a new worker, which kept the session and added the new evidence. |
| HTTP status, redirect and connection failure | **Fail in both.** The fixture completed its HTTP 200, HTTP 503, redirect and socket-close cases. The approved manifest produced zero matching outcomes before and after reload. In a disposable Playwright Chromium build, adding only a loopback host permission produced all four outcomes and the document and origin filters excluded iframe and cross-origin traffic. This isolates a host-access dependency in the tested setup. |
| Screenshot and review | Pass for the controlled fixture in both browsers. The PNG contained the expected viewport marker. Review accepted the stable image, rejected candidates after tab activation or reload, and refused capture with a synthetic sensitive field present. The probe stores no screenshot. |
| Arbitrary-page screenshot identity | Unverified. Chrome's capture API returns a window viewport without a source tab or document ID. The fixture demonstrates the checks around capture and review. Production screenshot capture remains gated. |

Network capture needs a scope decision. Keep the approved permissions and defer network evidence, or approve evaluation of explicitly requested per-site host access. The latter needs its own browser evidence and approval before it can change the product permission policy.

## Reproduce

Run `npm ci`, `npm run build`, `node scripts/check-manifest.mjs`, `npx playwright install chromium` and `npm run test:browser`. The smoke suite reports the recorded network gap, and setting `BUGTRACE_REQUIRE_NETWORK=1` makes missing network outcomes a test failure.

For headed Chrome Stable on Windows, set `BUGTRACE_CHROME_STABLE=1` and `BUGTRACE_CHROME_EXE` to the installed executable before running the browser suite. Both browser paths use isolated test profiles. To inspect the fixture locally, run `npm run fixture`, load `.output/chrome-mv3` unpacked, open `http://127.0.0.1:43117/bugtrace-fixture` and invoke the extension action. A second invocation opens the fixture probe controls.

The pull-request workflow runs the same build, manifest and smoke checks. Hosted GitHub Actions execution awaits a repository remote and a workflow run.
