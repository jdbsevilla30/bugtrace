# BugTrace security and privacy

## Permissions and trust

Declare activeTab for user-initiated access, scripting for on-demand hooks, webRequest for passive metadata, and storage for the volatile session lease. Use no persistent or optional host permissions, debugger, tabs permission, request blocking, cookies, downloads permission, or unlimited storage. Disable incognito. Treat permission changes as reviewable product decisions. Check the generated manifest in CI. [activeTab](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab) · [webRequest](https://developer.chrome.com/docs/extensions/reference/api/webRequest)

The target page and MAIN bridge are untrusted. Accept only bounded, strictly validated summaries and use Chrome sender metadata to match the extension, tab, frame and document to the active lease. A bridge identifier helps route messages and provides no proof of authenticity. Page evidence can be spoofed within that page's session. Allow only extension UI senders to issue start, stop, screenshot, delete and report read commands. Use separate command and capture schemas, no external messaging listener, and no page-supplied filename or URL passed to a privileged API. [Content scripts](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts) · [MessageSender](https://developer.chrome.com/docs/extensions/reference/api/runtime#type-MessageSender)

## Redaction before storage

- Use fixed-field projection in the capture adapter and revalidate with Zod in the worker before any queue or write that can outlive the call. Strip or replace values by type. Do not rely on token-pattern matching.
- Never read input values, keystrokes, form data, DOM text, clipboard, cookies, storage contents, headers or request and response bodies. Never serialize console arguments, error messages, exception reasons or stack strings. Capture only structural metadata. Avoid object traversal, coercion and getters on untrusted arguments.
- Chrome may deliver URLs in callback metadata. Use origin and document identity in memory only to authorize capture. Drop userinfo, host, paths, query strings and fragments from evidence. Keep route and document ordinals with no reversible mapping in the report. For browser error strings keep only an allowlisted category.
- Store projected events, the report envelope and approved PNG only. Exclude raw payloads and exception dumps from diagnostics. Keep storage.session restricted to trusted contexts and store only lease identifiers and expiry. All report data stays in the local Chrome profile until the user exports it. Profile access and copied exports are outside the extension's access controls.

## Screenshot boundary

Production screenshot capture is limited to the bundled fixture at `http://127.0.0.1:43117/bugtrace-fixture`, served by `npm run fixture`. Use the exact URL in a normal, focused desktop Chrome window with Split View disabled. The local fixture server and its page are the controlled surface. Diagnostic recording still supports other HTTP(S) pages. [Phase 4 approval](IMPLEMENTATION_PLAN.md#approved-product-decisions)

Request one visible-viewport screenshot at a time, only after a user action and a pre-capture prompt to clear secrets. Reject unsupported pages or detectable sensitive surfaces such as credential inputs or frame content the extension cannot assess. Consider uncertainty a reason to decline. Check the target tab, window, supported view mode and active document before and after capture. Invalidate on activation, focus or navigation changes. Limit calls to one per second. If identity cannot be established, discard the candidate before preview. [Tabs API](https://developer.chrome.com/docs/extensions/reference/api/tabs)

Before capture, paint a random color strip inside the fixture's solid green marker. Verify that strip in the captured viewport and restore the green patch during PNG re-encoding. Discard candidates if the document, view or fixture markup changes during review. The fixture checks refuse editable controls, frames and shadow roots, including closed roots. The review lives in Chrome's toolbar popup, tied to its owning browser window. Browser focus changes, popup blur and popup closure invalidate the review.

Keep the candidate in transient extension memory with a short expiry, discard it on review close, cancellation or invalidation, and persist only after explicit confirmation. Validate byte and dimension limits, decode, and re-encode a PNG before attachment. Pixels can still contain secrets rendered as ordinary text, canvas or images. Chrome's window-scoped capture cannot prove pixel ownership atomically. The feasibility spike and the [approval decision](IMPLEMENTATION_PLAN.md#approved-product-decisions) gate arbitrary-page screenshots. If the boundary is unacceptable, keep screenshot capture disabled until a compliant scope or mechanism is approved.

## Viewer and export

Render evidence as text in React. Generate standalone HTML from a fixed, script-free template with context-appropriate escaping. Avoid captured markup, links, attributes, SVG, iframes and embedded JSON script blocks. Embed only an internally generated PNG data URL. Add a CSP meta policy before report content that denies all sources by default, allows only data images and fixed inline styles, and blocks base URLs and form submissions. Assemble JSON using the versioned validated report envelope and JSON.stringify. Provide JSON as a separate file and revoke any Blob URL after use. No remote assets, network loads or runtime code generation. [Content Security Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CSP)

Delete individual or all reports transactionally, including attachments. Retention pruning follows the [product limits](PRODUCT_SPEC.md#proposed-limits). Exports belong to the user and persist independently of local deletion.
