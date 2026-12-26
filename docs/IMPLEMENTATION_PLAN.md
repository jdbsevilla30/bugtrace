# BugTrace implementation plan

**Status: Approved on December 27, 2026.** This approval covers scaffolding, feasibility checks and implementation within the boundaries below.

| Phase | Depends on | Deliverable and exit check |
| --- | --- | --- |
| 0. Scaffold and feasibility | Plan approval | Start a separate BugTrace repository. Configure WXT Chrome MV3, strict TypeScript, React, Tailwind, shadcn/ui, Zod, Dexie, Vitest and Playwright. Use an unpacked fixture build to verify the gesture grant; webRequest status, error and redirect coverage; MAIN/ISOLATED handshake; SPA and reload behavior; worker wake; and viewport capture identity and review. Record browser version, generated permissions, observed gaps and pass/fail. Create the fixture and CI smoke job here. |
| 1. Contracts and session persistence | 0 | Build schemas, projection, bounded ingest, Dexie transactions, recovery and retention. Verify duplicate commands, transaction failure, idle wake, browser restart and cleanup against BT-01, BT-07 and BT-10. |
| 2. Diagnostic capture | 0, 1 | Add console/errors, passive network observation, interactions/navigation and environment. Verify BT-02 through BT-05, including known blind spots, page compatibility and teardown. |
| 3. Viewer and exports | 1, 2 | Build control, history and report screens plus offline HTML/JSON export. Verify BT-07 through BT-09 with secret canaries and offline rendering tests. |
| 4. Screenshot | 0, 1, 3, approved screenshot boundary | Add the single-image flow after the spike establishes supported safeguards. Verify BT-06, image redaction boundary in BT-09, and optional image handling in BT-08. |
| 5. Release verification | 2, 3, 4 or an approved screenshot scope change | Run all suites, reproduce benchmarks, confirm the packaged manifest, smoke test unpacked Chrome Stable, and document setup, known gaps and measured results. Close against all approved acceptance IDs. |

Phase 0 must prove the network, navigation, lifecycle and screenshot assumptions on Chrome as well as the CI browser. If a required check fails, log the failing case and bring back only the scope or permission decision needed to proceed. Screenshot uncertainty can block phase 4 while the diagnostic and viewer work proceeds after plan approval.

The [Phase 0 feasibility results](PHASE_0_FEASIBILITY.md) document the browser checks and the open network scope decision.

## Proposed repository rules

- Use a standalone BugTrace Git repository and a standard Node lockfile. Commit the lockfile and pin the Node version and GitHub Actions references. Choose the open-source license before public release.
- Keep extension adapters, core, storage, UI and fixtures in the boundaries described in [Architecture](ARCHITECTURE.md). Review permission, schema, retention and redaction changes with the relevant regression test.
- Keep real captures, generated artifacts, browser profiles, environment secrets and benchmark scratch data out of Git. Use synthetic evidence committed as test fixtures as needed.
- Use pull requests and GitHub Actions as the only project automation. Merge after required checks pass. Treat failed checks as failures and keep system dependencies and browser versions reproducible. The [test strategy](TEST_STRATEGY.md) specifies the gates.

## Approved product decisions

1. **Evidence detail and coverage.** Each session covers one Chrome tab and one origin, with same-origin top-frame network metadata and structural console and error records without free-form strings or raw URLs. This keeps arbitrary secrets out of diagnostic text, at the cost of endpoint names and full error messages.
2. **Screenshot boundary.** The approved scope is a user-initiated, reviewed screenshot of a page the user has cleared of secrets, with fail-closed browser and sensitive-surface checks. Pixels representing secrets can remain undetectable, and captureVisibleTab cannot atomically attest the source document. If the requirement forbids even a transient screenshot candidate that might contain a secret, limit screenshots to an explicitly approved controlled surface or defer the feature. The spike must still pass before enabling the approved scope.

The Phase 4 follow-up approved only the bundled secret-free loopback fixture in a single normal, non-split Chrome tab. Capture on arbitrary pages is deferred. See the [Phase 4 checks](PHASE_4_SCREENSHOT.md) and the [arbitrary-page feasibility gaps](PHASE_0_FEASIBILITY.md#phase-4-gate-follow-up).

The proposed duration, storage and retention limits are initial defaults. The minimum Chrome version and final performance thresholds are outputs of the spike and measured verification. License selection is needed for public release and can wait until then.

Phase 5 browser results, performance measurements, acceptance dispositions, and public release gates are tracked in [release verification](PHASE_5_RELEASE.md).
