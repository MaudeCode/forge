# iOS client

The iPhone app in `ios/` renders server-defined screens in SwiftUI. The existing [web dashboard](web-architecture.md) remains available to browsers, older apps and older servers. TestFlight publication is independent of the server release.

## Dashboard parity

[The register](../test/browser/dashboard.mjs) starts from the dashboard at `988acd9`. Each address or shell scope names its Epic member, legacy fixture, required installed capability and planned native test owner. Under each operation, each word is a separate state to prove. For example, the queue's `orderPlans.conflict-rollback` belongs to FORGE-403. Query-only entries are panels above the current page. Aliases inherit the destination's owner. The current review includes independent Epic completion delivery added after the baseline.

[The gesture register](../test/browser/gestures.mjs) pairs a synthetic state with a fixture and the actions offered by its rows. FORGE-399 supplies long press, keyboard access, link copy and new-tab behavior. The member for the page supplies its commands. A toolbar invokes the matching visible control with the same availability. An exclamation mark records a disabled action. A swipe reveals the named controls without executing them. An empty swipe list means selection suppressed the gesture. A nested link owns its own address even when the rest of the menu belongs to its row.

### Changing the dashboard

1. Update operations, states, aliases and owner fixtures with the change. Exercise new conditional menus and gestures through the existing synthetic page setups. A new server composition can use only capabilities in the installed build. A new capability needs client support first.
2. Run `node --test test/dashboard-parity.test.ts` and `FIXTURE_TEST=parity. npm run test:browser`. The first reads the live router and action store. The second follows rendered tabs, registers native rail commands, opens actual context menus including links within rows, and swipes touch rows in isolated browser sessions.
3. The first check prints a new revision when the website, HTTP dashboard modules or rail bridge change. Review the diff against the register, including controls outside the shared action store. Record the reviewed revision in `migration.reviewed` and explain the coverage change or why existing proof still applies in the PR. CI checks it even for a change that introduces no new registration.

### Evidence and cutover

Run `node scripts/check-dashboard.mjs` for counts. A surface with no evidence stays **legacy**. For **preview**, record the installed build ID in `migration.installed`, its capability array under `migration.builds[id].capabilities`, and a record with `stage` set to `preview` and that `build` under `migration.evidence[surface]`. Menus need the lists capability and rail commands need the rail capability as well.

For **verified**, use a record with `stage` set to `verified` and `receipt` pointing to the owning test run's committed JSON under `test/parity/`. A receipt names the exact `surface`, `owner`, `build`, dashboard `revision`, `result` of `passed`, and the `passed` array of contract keys. Include each `operation.state`, `alias.address`, `rail.command` and `scenario.row.action` proved by the tests. Shared menus use `shared` as the scenario, swipe rows use `swipe:` before the row name, and a suppressed swipe uses `suppressed` as its action. Reconcile stale evidence after each dashboard revision.

The server and the register read the same default. Run both parity checks and `node scripts/check-dashboard.mjs --cutover` before activating a new surface. A missing receipt, a preview, an unproved state or an incompatible build blocks cutover. Keep model and policy checks in FactoryCore, rendering and gesture checks in HostedTests and system journeys within the registered budget.

The [receipts](../test/parity) group related contract keys by their test owners. Each group starts at zero-based `from` and covers `count` consecutive entries of `passed`. The names refer to XCTest selectors, server test titles, named browser fixtures and the integrated simulator checks. The same handler can cover multiple menu labels, availability states and input methods. The browser fixtures check the original registrations. Server fixtures check the offered values, permissions and outcomes. FactoryCore checks the typed projection and the hosted views check presentation, navigation and actions. These complementary checks establish coverage at the owning layer. Multiple registration keys can share the same assertion.

The simulator uses a synthetic identity. Sign-in coverage ends at the system authentication sheet and the single-use exchange. It does not assert a physical passkey or biometric verdict. The web client owns its existing local pin import. Native clients read shared pins without importing web storage. Ticket comments and attachments stay behind the validated tracker link. Inbox reports cannot be selected for ticket dispatch. Queue moves use optimistic concurrency with the server order as the authority and a drop marker while dragging.

### Compatibility and rollback matrix

The app sends `X-Forge-Dashboard: 1` with its existing session probe and requests. The response can supply the five native tabs in router order. The header advertises presentation support only. It cannot grant access or select an action. The installed session cookie stays in the same website data store and the app still checks the configured origin. On compatible sessions, the tab controller mounts SwiftUI directly, without creating a web view for the dashboard.

| Client and server | Observed boundary | Recovery |
| --- | --- | --- |
| Browser or thin app, current server | An ordinary auth read has no standalone tabs. Existing page addresses and handlers still work. | Continue with the web dashboard. |
| Older native app, current server | Missing or unknown dashboard header keeps legacy navigation. A v1 read without an optional capability can still render the smaller form. | Keep the previous presentation for each unsupported surface. |
| Current app, older or partially upgraded server | No complete tab offer. An unsupported schema returns `version` and a missing required capability returns `capability`. | Reopen the requested address in the legacy shell. Never submit from a fallback. |
| Current app, compatible server | The session offers tabs and entries. Each screen read negotiates its own installed capabilities. | Pull to refresh or return to the app for the current projection. |
| New composition on the same app | The package fixture changes order, row copy, a filter, an Open action, a provider field and a destination, then restores the original response. | The next read uses the restored definition and removes the extra option. |
| Interrupted request, stale offer or revoked access | Store the request ID before sending. A changed target or catalog rejects the old review. A lost response is looked up by ID. | Do not resubmit on launch. Sign-out removes cached state, drafts and receipts for that session. |
| Rollback during a visit | A disabled screen, unknown required control, invalid document or missing screen returns control to the existing dashboard. | Preserve the page and query. Reconcile pending operations without replay. |

For an isolated pre-activation test, include `shell/native`, `shell/session`, `/`, `/queue`, `/runs`, `/sources`, `/controls`, `/activity`, `/cleanup`, `/settings`, `/ticket`, `/runs/:id`, `/start` and `/start/new` in the server preview list. The summary is optional. Remove `shell/native` to keep the partial previews on the legacy rail. Disable the screen itself to exercise rollback on refresh.

A new read-only destination can use `/screens/<slug>` in a native link and a matching session dashboard entry. A slug starts with a lower-case letter and contains at most 63 lower-case letters, digits or hyphens. Its document still comes from the authenticated screen endpoint. This ID never extends the set of web URLs, callback paths or commands. New controls or intents require a client that understands them.

On upgrade, use the existing cookie and last safe address. Native tab filters and pending request IDs belong to the installed session. The app does not import web local storage. A previous browser tab keeps its own views and operations. Never start a web dashboard just to retrieve them.

The legacy client and the standalone shell use separate navigation owners. The legacy shell needs its WebKit bridge. On the standalone shell, the SwiftUI rail reserves its own space beside wide pages or below compact pages, so a fold never leaves the physical tab bar over the detail pane.

The migration starts at `988acd9`. On the pre-activation base `a41ed2d3`, the merge history includes FORGE-390 through FORGE-398 (#469–477 in merge order), FORGE-400 (#481), FORGE-399 (#483), FORGE-401 (#484), FORGE-407 (#485), FORGE-403 (#486), FORGE-411 (#487) and FORGE-406 (#488). The final member is FORGE-417. The combined changes cover ticket, run and storage inspection, settings and tokens, Queue and Epics, source watches and repair, and Now and Inbox. The intervening changes cover Epic completion delivery and test routing, startup and failure reporting.

### Verification costs

The comparison uses Debug arm64 products on the same Apple silicon host with Xcode 27.3 and a fresh Simlock Duo on iOS 27.3 for each run. Warm runs reuse build products. The baseline runner combines build and execution. It has five system journeys and no separate package or hosted tier.

| Measurement | Cold | Warm |
| --- | ---: | ---: |
| Baseline runner, five journeys | 126.21 s | 129.02 s |
| FactoryCore build | 6.85 s | 0.21 s |
| FactoryCore runner, 38 cases including build | 8.41 s | 1.34 s |
| Simulator build | 45.07 s | 3.97 s |
| Hosted methods, 25 cases | 47.35 s | 96.25 s |
| System methods, three journeys | 48.04 s | 50.98 s |
| Simulator runner including lease, build and results | 184.67 s | 200.79 s |

The Debug simulator executable and debug library together measured 1,009,392 bytes at the baseline and 8,938,880 bytes in the integrated preview. This excludes test plug-ins and assets and does not predict the signed download size. The hosted fixture measured from mounting a controller with an installed session until the first accessible waiting run appeared. The 390, 669 and 951 point windows took 0.88, 2.28 and 1.10 seconds respectively. These are separate mounts in one process.

These are local observations of the pre-activation implementation. A faster incremental build did not make the warm simulator run faster. Lease admission and simulator startup are included in the runner totals. The system journey ceiling fell from five to three. An unknown path or a shared contract selects every tier. For this mixed change the affected and full test sets are identical. Compare the selected names with the result bundles, since compilation alone cannot establish execution.

In a 390 × 844 hosted window, the same 1,000 synthetic jobs took 5.50 s to show the first waiting run using the `988acd9` Runs page in the compatibility shell and 0.42 s using the native projection. The first marker was the first rendered key on the web and the corresponding accessible key in SwiftUI. Host RSS was 431,734,784 and 485,064,704 bytes respectively. The web screen ran first in the same process. RSS includes shared test allocations and excludes separate WebKit processes, so these samples cannot establish a change in total app memory.

For a repeat connection with 5,000 synthetic session rows and 100 metadata changes, the baseline produced 317,865 bytes in the first event and 327,757 bytes over all 101 frames. The native stream produced 317,871 and 328,457 bytes respectively, including sequence numbers. A separate full JSON snapshot of that state costs 317,844 bytes. The native stream consumes the initial event directly. Across the cold and warm runs the baseline test command used 620,068,864 and 295,567,360 bytes maximum RSS. The integrated test command used 522,027,008 and 323,354,624 bytes. These measure the runner, excluding a separate measurement of the app.

PR CI routes to core, browser and iOS in parallel. The iOS inventory and budget precede the package and simulator jobs, which run independently. The gate waits for the slowest selected path. A server release checks only core and browser before tagging. The independent TestFlight workflow checks packaged input changes and prior receipts on Linux, runs missing iOS verification, then signs and publishes on the configured Xcode runner. Retry keeps the same candidate and checks the previous receipt. Neither server publication nor these fixture checks require live signing.

### Combined build walkthrough

Use an isolated server and test account. Only confirm operations against disposable fixture data. Check every destructive command by cancelling first. The [gesture register](../test/browser/gestures.mjs) lists each row variant, disabled state and swipe subset. Long press the specific targets below, compare the available commands with their visible controls, and verify the same commands through accessibility actions. Check that a swipe reveals choices without executing one and that selecting rows suppresses swipe actions.

| Area | Exercise |
| --- | --- |
| Sign-in and upgrade | Open a saved filtered tab from a cold launch, deliver a different ticket link while running, then interrupt and retry. Cancel and repeat system sign-in with a passkey. Pair by code, expire the session and sign out. Check the destination, saved filters and outstanding request IDs across upgrade and rollback. |
| Navigation and controls | Long press each tab for browser and copy actions. Check the additional destinations under Controls. Open the Runs summary, refresh its definition and cancel a confirmation. Check Back, badges, sidebar collapse, split resizing, rotation and folding while a ticket is open. |
| Lists and Start | Use the filter shortcut, keyboard, composed search, removable chips, selection, cancel and reset. Long press a pending request for retry, chain choices, investigation or dismissal. Open a linked ticket without starting it, change provider and limits, review the hold answer and cancel. Reconnect after a lost reply and check that only the original ID is queried. |
| Queue and Epics | Long press a ready ticket, held ticket, queued run, chain and Epic. Check start, answer, investigate, provider, overrides, ordering, cancel and pin choices. Drag a plan and repeat via accessible moves. Open an Epic, inspect outside members, select Start after and return from a related ticket. Verify a stale order is refused. |
| Session tickets and promoted reports | Long press a row for its source thread or report, run and remove actions where allowed. Select several, review the captured choices and check partial failures. An Inbox report must never offer a normal ticket launch. |
| Tickets, runs and Log | Long press related tickets, the Epic, earlier runs, PR links, the run header and journal entries. Check open, copy, tracker, thread, cleanup and eligible stop actions. Verify the ticket → run → report path and return to the filtered parent. Check a missing report, paging, timing and a cancelled stop. |
| Now, Controls and Inbox | Long press capacity, waiting work, an issue and a report. Check the next-run override, copy, dismissal, open and triage choices. Test pause refusal, appearance, palette and sign-out confirmation. Review duplicate, spam and promote actions against the displayed target. |
| Settings | Long press a project, model, priority rank, label limit and release. Check links, edit, reorder, enable, disable and guarded removal. Switch tabs with unsaved edits, exercise a schedule and quota window, then discard. Verify save conflict recovery. |
| Sources and repair | Long press an inbox, discovery run, session source, watched release and workflow. Check handoff to Queue, latest and reviewed links, manual review, watch edits, CI repair history and a changed release target. |
| Notifications and tokens | Verify every delivery topic including Epic completion. Long press the notification header for test delivery and an existing token for edit, regenerate and revoke. Check permission changes, cancellation and one-time disclosure. |
| Storage | Long press a worktree, nested thread, selection and progress row. Check details, copy path, inspection, cancellation, review, explicit force confirmation, retry, stop and dismissal. Change ownership after review and check that deletion is denied. |

Repeat the compact and expanded paths with large text, VoiceOver, light and dark appearance and Reduce Motion. Check first useful content, touch targets, edge swipes, keyboard dismissal, bottom safe area, drag feedback and haptics. Record simulator observations separately from any hardware-only observations.

**TestFlight notes for a separately authorized release.** Try native navigation from Now through Queue, tickets and run history. Check saved filters after relaunch, follow an Epic or report link, and change a draft in Settings. Reconnect after going offline and check pending requests before retrying. Older servers continue to use the web dashboard.

## Native screen contract

The default is native for clients advertising dashboard version 1. The session probe returns navigation and light and dark palette accents. Every destination still negotiates its own schema and required controls. The server keeps older clients on the legacy shell. A normal browser request is unchanged.

For emergency rollback, set `FORGE_NATIVE_ROLLBACK=1` on the server. This disables native discovery and takes precedence over any preview list. The next incompatible screen read returns to the dashboard at the current address. Remove the override to restore discovery. During staged testing, an explicit `FORGE_NATIVE_PREVIEW` list replaces the default. Only listed surfaces are available and an empty list disables them all. The preview examples below describe this override and the older mixed shell. See the [v1 fixture](../test/fixtures/native-screen-v1.json) and `test/web.test.ts` for negotiation and rejection examples.

Send JSON to `POST /api/native/screen` with the usual Forge session and Origin. The read requires `versions` (integers the client understands), `capabilities` (installed names) and a stable `route`. The optional `input` object depends on that route.

| Route | Required capabilities in v1 | Input |
| --- | --- | --- |
| `/run-summary` | `controls`, `screen.v1` | With `shell/session`, adds Run summary to the Runs toolbar. Optional `state` accepts `open` (default), `waiting`, `running` or `all`. Optional `query` takes up to 120 UTF-16 units. |
| `/start` | `rail`, `controls`, `composer`, `actions`, `picker` | Required `id` of a ticket in Up next, including manual projects. Use the same ID format as run detail. |
| `/start/new`, `/start` | `rail`, `controls`, `screen.v1`, `start.v1` | Optional form draft and request IDs. The linked route requires a ticket before review. |
| `/runs` | `rail`, `controls`, `lists`, `runs`, `segment` | `state` defaults to `open` and also accepts `waiting` or `all`. `query` defaults to empty, accepts up to 120 UTF-16 units and requires `search` when nonempty. Integer `offset` starts at 0 and `limit` defaults to 25 (1–100). |
| `/ticket` | `rail`, `controls`, `ticket`, `segment`, `listActions` | Required ticket key in `id`. The corresponding address keeps its page and `?ticket=` query. |
| `/cleanup` | `rail`, `controls`, `storage`, `listActions`, `filterPages`, `search` | Optional `address` and decimal `offset`. See [Worktree inspection](#worktree-inspection) for checks and review. |
| `/runs/:id` | `rail`, `controls`, `lists`, `runDetail` | Required `id` of 1–128 ASCII letters, digits, underscores or hyphens. |

The server selects v1 when offered. A 200 with `presentation` set to `legacy` explains the fallback in `reason` (`version`, `disabled`, `capability` or `unavailable`). Open the existing dashboard for that destination, also on a pre-contract server's 404 or an unreadable document. A 400 means invalid JSON, envelope or selected input. Respect authentication errors and recover the session on 401. Never treat a fallback as permission to submit an action.

### Reading v1

- A native document names its `version`, `route`, normalized `input`, minimum `requires`, `revision` and `invalidateOn` status keys. Refresh on entry, foreground, explicit refresh or a matching event from `/api/events`. Discard old pages when jobs change. Compare revisions for equality only within one session and request. The revision covers the entire rendered result, including server copy, controls and destination availability.
- Render `navigation`, `sections`, rows, fields, options and commands in array order. Keep route, section and row identities independent of text. The panel and section headings use plain text. Symbols name SF Symbols and theme and status tones name semantic colors. Treat all text as inert. Never interpret markup, URLs or expressions. A missing badge means no count.
- `layout` is `list` or `detail`. These previews use the compact jobs in dashboard state, including recent finishes. The server applies the dashboard's ordering, search and counts. A ready detail has a `head`. An empty page or missing run has `state` of `empty` or `error` and a `message`. Follow `pagination.next` as the next offset with the same inputs until null.
- Edit the filter form as a draft. On its `submit` trigger, `apply` sends the named field values with offset reset to zero. The segment takes one option value. Search takes plain text up to `maxLength` and is omitted without the capability. The server validates input again and rejects unknown fields.
- Rows, nested links, section headings, detail heads and panel bars each own an ordered `menu` independent of visible `buttons`. Missing lists are empty. A tap invokes a button or opens the row's link. Long press offers the target's menu. `open`, `openNew` and `copyLink` use the target link or current route, built locally from the recognized route and typed input. Honor each destination's own `presentation`. `refresh` repeats the read. These intents have no scheduler side effects.

Extend v1 with optional fields or negotiated capabilities. Ignore unknown optional fields and skip unsupported optional controls. Fall back for an unknown required field type, intent, layout or capability. Keep existing IDs and defaults stable. Changing their meaning or removing a required field needs a new version. Retain the old projection until supported builds can negotiate the replacement, then return the legacy fallback for retired versions.

### Shared SwiftUI controls

Set `FORGE_NATIVE_PREVIEW=shell/session,/run-summary` on a fixture server. The native session response advertises a `screen` entry with its route, title (`text`) and SF Symbol. On Runs, tap the chart to read the summary. The server supplies global counts and up to ten recent matches. Apply asks for confirmation before filtering this view. Open and Copy link resolve dashboard addresses locally. No control on this screen can send a scheduler command. Closing the sheet leaves the dashboard in place.

Removing the route returns a legacy response on the next read and drops the entry from subsequent session probes. Older apps ignore the entry. Browsers keep their existing controls. Change copy, order, options and dialogs on the server within this vocabulary. New required controls need an installed capability first.

- The `screen.v1` reader accepts list and detail documents up to 512 KiB with at most 32 sections, 100 rows per section, 32 fields, 100 choices per array, 32 commands per group and 4,096 UTF-16 units per string. IDs are unique within a group. A missing symbol uses a local fallback. A bad link leaves the row readable. Unrecognized required controls, invalid structure and unrecognized capabilities cannot produce a submittable form.
- Row kinds are `row`, `metadata`, `count`, `timeline`, `markdown`, `meter`, `notice` and `link`. Only Markdown rows allow inline formatting. HTML, images and link destinations are inert. Use the separate `link` descriptor with a local dashboard route, including `/runs/:id` and its typed ID.
- A form with `trigger` of `submit` holds a local draft. Controls are `text`, `search`, `toggle`, `switch`, `segment`, `picker`, `chips`, `slots`, `stepper`, `range` or `datetime`. Values are strings. Use true or false for switches, comma-separated option IDs for chips and ISO 8601 for dates, with or without fractional seconds. Numeric controls require integer `min` and `max`, with optional `step` and `unlimited`. Text supports `minLength` and `maxLength`.
- Sections, fields and choices accept one `when` comparison such as `{"field":"state","equals":"waiting"}` against an unconditional field. Apply rebuilds input from visible, available controls and validates each value against the current choices and bounds. A command's optional `dialog` supplies `title`, `message` and `confirm`. Cancel leaves the draft untouched.

**FORGE-397 parity evidence.** For `shell/controls`, FactoryCore’s `ScreenTests` covers structure, links, constraints and excluded fields. Hosted `ScreenViewTests` exercises changed definitions, accessibility actions, confirmation and recovery at compact and expanded sizes. `RecoveryTests` checks the authenticated toolbar entry. `test/web.test.ts` owns negotiation, filtered reads and independent rollback. These synthetic checks grant no installed capability or cutover receipt.

### Ticket inspection

On a fixture server enable `shell/session,/ticket,/start,/runs/:id`. The rail measures the existing ticket panel and places the native view over it. Opening a dependency uses the dashboard panel stack, so Back visits each previous ticket without replacing the list. Show dashboard ticket restores the underlying panel. Removing the preview restores the same dashboard address on refresh.

The `ticket` capability reads the same allowlisted scheduler record as the browser. Description and acceptance use the shared safe Markdown renderer. Readiness, hold evidence and source reports come from dashboard state. The tracker link owns comments and attachments that the dashboard does not expose. The Runs tab merges task history with matching live jobs. Start and Investigate open the linked composer and still require review. Inbox reports stay with triage. The native ticket HTTP case, `ScreenTests` link cases and the hosted `RecoveryTests` panel traversal cover FORGE-401. These previews supply no installed-build receipt.

### Shared native lists

On a fixture server enable `shell/session,/runs,/runs/:id,/controls` in `FORGE_NATIVE_PREVIEW`. Tap **Browse runs** on Runs or **Destinations** on Controls. Each entry is independent. The latter serves the web router’s additional pages, with Open, Open in browser and Copy link. Neither replaces a tab. Remove a route to withdraw its entry and return open previews to the dashboard on their next read.

With `listActions` and `search`, the Runs request carries an `address` query string without the question mark and a decimal `offset` string. Clients without the new capability keep the original v1 request and response. The server uses the dashboard’s run order, filter predicates and provider, difficulty and priority catalogs. Repeated keys carry multiple values, including labels with punctuation. Selected labels that disappeared remain removable. The server returns the current window of 25 runs and the ordered matching IDs in groups of up to 100. Select all covers every matching page at that moment. A later arrival stays unselected.

With `filterPages`, a field whose choices or selections exceed 100 keeps the first group in `options` or `selected` and sends the rest in `optionPages` or `selectedPages`. Each group holds up to 100 entries. The client combines them in order for one scrollable picker and checks IDs across the whole field. A client missing this capability falls back only when extra groups are needed. A projection outside the array or document budget returns the dashboard fallback.

Open Filter runs with the filter icon or Command-F. The sheet validates each edit against its latest catalog and compares Apply with the committed view. Reset changes the draft. Cancel discards it. Apply updates the mounted dashboard through its filter handler and preserves the tab address for Back and relaunch. Only a changed view resets the window and selection. Live reads use the existing rail subscription, keep stable row identities and discard departed targets. Closing the sheet retains the page, folds and reading position in the session. Selection ends on close.

The title, section headings, selection count, detail head, list rows and nested links share one menu renderer. Long press or secondary click opens it. Use the row’s More button from the keyboard and Command-A in selection mode to pick all matches. Tap outside a menu to dismiss it. Each command also has a VoiceOver action. Swipe left reveals only commands marked `swipe`. Full swipes never execute a command and selection suppresses swiping. Copy page link uses the current address. The main link stays in Forge. Separate HTTPS links own their browser and copy destinations. Session links resolve through the signed-in dashboard. Stop requires a connected dashboard, a fresh server challenge, a destructive confirmation and a durable operation receipt.

**FORGE-399 parity evidence.** For `shell/lists`, `test/web.test.ts` owns negotiated filtering and menu targets. `ScreenTests` owns addresses, window selection and invalidation. `LiveStoreTests` verifies one request ID from review through receipt. Hosted `ScreenViewTests` checks the ordered accessible actions, disabled reason, nested link, cancellation and compact and expanded recovery. The Duo rail fixture follows an applied address through Back. These checks leave installed-build evidence and the default unchanged.

With `inspection`, the Runs list includes the archive. The server merges inclusive history updates by ID before applying live jobs, tabs and filters. Detail reads use the report for the selected ID only. A missing report leaves the live job visible. Partial timing keeps successful buckets, CI, review and human activity alongside errors. The job menu links to the filtered Storage view. A session always opens through Forge’s thread resolver. Only current live jobs can offer Stop. FORGE-401 keeps the original Runs and runDetail owners in the parity register.

### Worktree inspection

Enable `shell/session,/cleanup` in a fixture. Open Worktrees in the Storage toolbar. The native list uses the same maintained inventory as the dashboard. Its address carries query, repository, ownership, view and sort. Select all covers the visible page. Review all unused reads every matching page in the Unused view. A failed scan, changed selection or different owner requires a fresh review.

Opening details shows the cached record. Check reads files and owners using an inspection ID. Cancel aborts that read and sends the ID to the existing cancellation handler. Neither operation submits cleanup. Delete, Delete selected, Delete anyway and Retry request a separate review. Confirming sends only those reviewed targets through the dashboard’s persistent cleanup queue. Ordinary targets carry the inspection fingerprint. The scheduler checks it again under the workspace lock. Delete anyway requires the force review ID and the exact path. Stop queued deletions leaves sent requests alone. Action history retains individual outcomes.

FORGE-401 covers all three inspection surfaces. The native HTTP fixtures cover descriptors and restricted records. The package rejects cleanup outside Storage and keeps Start receipts separate. The hosted selection test cancels confirmation. The rail fixture restores mixed outcomes, and the disposable worktree cases cover cancellation, changed bindings and same-path replacement. These checks do not change the installed capability register.

### Confirming a native action

FORGE-394 adds the optional `actions` capability. Without it Runs keeps its read-only commands. With it the server can offer `stopJob` on an open run’s row and detail head. A finished run has no Stop menu item. Its disabled button carries a `denial`. Start offers `startRun` with a required model picker and all limits in effect. Subscribe to the screen’s `invalidateOn` keys, including the on-demand `upNext` section for Start.

A command with `verb` set to `submit` uses the same exchange wherever the server places it. Treat `intent` and `subjectId` as opaque IDs. Only the server maps them to commands. Render known parameter controls, show the denial when `available` is false and decline unsupported verbs, controls, confirmation policies or result kinds. A descriptor cannot specify a URL, HTTP method or executable code.

1. Generate and keep one UUID for this decision. With the screen’s session and Origin, POST JSON to `/api/native/action` with that UUID in `Idempotency-Key`. Send the screen’s `route`, the command’s `intent`, `subjectId` and `revision`, and a `parameters` object. Stop takes `{}`. Start takes a listed value such as `{"model":"auto"}`.
2. This first POST only prepares the prompt. Show its `title`, `consequence` and any `choice`. Cancel discards the prompt. On explicit acceptance, repeat the same POST with the same key and add the returned `confirmation` object unchanged. Its token binds the session, request, route, target, revision, parameters and expiry. It expires after two minutes or a server restart. A changed selection needs a fresh prompt.
3. Forge rechecks the owner session, enabled surface, live offer and parameters before recording a request. Ticket identity, numbering, holds, active work and model changes can invalidate a start. A changed run or thread can invalidate a stop. The scheduler still owns final admission. A 400 means correct the input, a 401 requires sign-in and a 409 requires checking the original request or refreshing the offer. Never silently accept a replacement.
4. For `result.kind` of `operation`, save the key before sending. A 202 acknowledges receipt. A matching duplicate can return the saved operation with 200. After a lost reply or restart, GET `/api/operations/<uuid>` with the authenticated session. Follow `state` and inspect `result.code` and `result.data` even for `done`. A stop acknowledges the request to stop. Refresh Runs for the final state. For `uncertain` inspect the existing work without replay. For a missing record recheck the target and retain the same key for any retry.

The synthetic HTTP and OIDC cases in `test/web.test.ts` and `test/oidc.test.ts` exercise the server side of `shell/actions`. Installed capability evidence stays empty until the client proves the exchange. Browser dispatch, hold answers, cleanup reviews and duplicate confirmations keep their own inputs and tokens.

### Native Queue preview

Set `FORGE_NATIVE_PREVIEW=shell/session,/queue` on an isolated server. Open **Manage queue** on the Queue toolbar. A client must advertise `queue.v1`, list actions and Start. Removing the route returns the operator to the mounted dashboard. The page reads the same queue, predictions, holds, project filters and active plans. Start options share the session draft. Ticket selections and folds stay with their filter address.

Drag a handle to the destination row or use the row’s Move actions. The server checks the observed plan order when accepting the request and the scheduler checks it again when applying it. A conflict refreshes the list. An older scheduler cannot perform a checked move. The web and CLI partial-order command retains its existing semantics. Plan changes apply to future launches. Dismiss skips a ticket in that plan. Cancel leaves running tickets alone.

The Epics destination groups plans by project or execution state. Expand tickets in place, or open an Epic for its tracker status, notes, outside blockers and discussion. A link with `open` expands one tree. A link with `epic` opens the panel. Start after binds the selected predecessor plan ID through review and dispatch. If it finishes or disappears, review the choices again. Pin and Unpin update the same database as the dashboard. The mounted browser imports legacy pins once and retains them on failure.

Sessions and Reports use the server’s projected lists. Excluded sessions and consumed promotions stay hidden. A direct report without a source still opens its ticket. Open session uses the signed-in dashboard resolver. Run selected captures only eligible keys in display order, with the chosen provider, preset and limits. A blocker choice leaves the rest of that batch unsent until explicitly retried. Use the receipt to investigate or choose a chain. Remove affects only the Sessions list and asks for confirmation. Failed entries remain selected.

**FORGE-403 parity evidence.** For `/queue`, `test/chain.test.ts` owns scheduler ordering and `test/web.test.ts` owns held-only results, pending starts and stale moves. FactoryCore’s `ScreenTests` owns validated ticket targets and `LiveStoreTests` owns request recovery. Hosted `ScreenViewTests` checks the grip and accessible menu alongside the shared compact, expanded, loading, error and empty states. For `/queue?view=epics` and `?epic=:id`, the web tests cover single-tree expansion, refusal detail and a stale predecessor. The chain tests own no early launch and the live web test owns pin propagation and migration. For `/queue?origin=sessions` and `/queue?origin=reports`, the web tests cover missing provenance, journal exclusions, unavailable projects and consumption. `test/session-tickets.test.ts` owns source filtering, dismissal and launch consumption. `LiveStoreTests` covers partial batches and unsent work after a blocker choice. Installed evidence and cutover remain separate.

## Native Start preview

Set `FORGE_NATIVE_PREVIEW=shell/session,/start/new,/start` on a fixture server. The session advertises enabled routes in `starts`. The rail opens the same SwiftUI form for the global button, the toolbar and a direct link. Closing returns through the dashboard’s Back action. Removing either route restores that address to the dashboard. The original ticket-ID projection remains available to older clients.

- Leave Tickets empty on New to ask the scheduler for its next eligible ticket. A project and number name one ticket. Paste keys, ticket links or numbers separated by spaces, commas or semicolons to review up to 25 distinct tickets in order. An invalid or repeated link parameter needs correction. Opening a link never starts work.
- With an automatic model, choose a provider or let Forge pick one. A named preset already specifies its provider. As on the dashboard composer, all four overrides start selected. Each is independent. Review lists the targets, exclusions, model or provider and limits, including whether providers set to Off can run.
- Review reads a fresh screen. It can ask for an answer to the displayed hold. Changed holds invalidate that answer. A batch excludes held work. An identified refusal can offer investigation. A blocker result offers the first runnable blocker or the whole chain using the original request options. A change in ticket numbering invalidates these choices.
- Only accepting a review queues work. The form saves the ordered IDs and choices in the protected session file. For each item it exchanges the reviewed revision for a session-bound confirmation and uses that ID to submit through the existing action handler. The scheduler owns final admission, including the durable comment and hold update. The app discards the item parameters when it receives a terminal result.
- Reopening Start checks outstanding IDs and reads the results, including individual refusals and partial answer progress. A restored unsent item needs an explicit retry. A missing receipt permits a retry under the same ID. An uncertain response with a record permits inspection and dismissal. Never replay it on launch. Signing out clears the draft and receipts.

**FORGE-400 parity evidence.** For `/start`, `/start/new` and `shell/requests`, `test/web.test.ts` covers scope, next eligible, answer binding, investigation and captured chain options. `test/hold-answer.test.ts` owns interruption and retry through tracker writes. FactoryCore’s `LiveStoreTests` exercises ordered receipts, duplicate prevention, missing replies, recovery and renumbering. Hosted `RecoveryTests` opens the signed-in link and declines the override. `ScreenViewTests` owns loading, failed and empty rendering. These synthetic checks leave installed-build evidence and the default unchanged.

## Native settings preview

Enable `shell/session,/settings` in `FORGE_NATIVE_PREVIEW` to offer the gear in Controls. The installed editor requests `/settings` with `controls` and `settings.v1`. Removing the preview leaves web Settings available. The tabs and their groups come from the server. Add a setting by registering a supported field, its bounds or choices and its writer together. For example, Discovery's cooldown uses the range control without a client property for that setting.

If a settings read requests rollback or requires an unsupported control, the standalone app opens the same address and query in the dashboard. A stale edit, failed save or network error keeps the draft in the native editor.

The editor retains one in-memory draft per signed-in session. Close can keep it for a return visit. Refresh replays the ordered edits against the original base. Save posts the same envelope under `native` to `/api/config`. Only registered writers can modify a copy of the current configuration. Existing validation and the on-disk base check still run. Immediate repair and upstream switches use the existing switch route and never join the edits. Discard reloads, logout clears the draft, and a failed read or save leaves the unsaved values available.

Projects, label ranks and models share the row menu and move handles. Refresh reads the existing T3 and tracker catalogs. Missing choices leave the saved value in place. Limits display the scheduler’s readings and bind weekly reset choices to the offered timestamp. Notification choices and the test request use Cowtail. A run link opens the authenticated run page without answering or starting anything.

The Tokens section uses the existing owner routes with `X-Forge-Native: settings.v1`. The list supplies permissions, warnings and a revision per token. Changes to an existing token send that revision in `If-Match`. Another rotation or edit invalidates it, a usage timestamp alone does not. Creation and regeneration return the secret only to the disclosure view. Explicit copy uses a local pasteboard entry that expires. Leaving the app, dismissing the view or signing out clears the disclosure.

**FORGE-407 parity evidence.** The settings, projects, models, capacity, notifications and tokens entries retain their individual operations, browser fixtures and hosted owners. `test/web.test.ts` exercises the registry through the session API, `test/cowtail.test.ts` owns delivery and return links, and `test/mcp.test.ts` verifies the owner routes. FactoryCore’s `LiveStoreTests` owns recovery and disclosure lifetime. `SettingsTests` mounts the real editor. This preview leaves the installed build and final cutover evidence to FORGE-417.

### Sources and discovery

With the same preview enabled, open the gear on Sources. Clients advertising `sources.v1` get the section for the current address, including the upstream and triage aliases. The server supplies the section counts, discovery cooldowns, latest runs, milestone feed health, inbox caps and watch editors. Sessions opens Queue with `origin=sessions`. Inbox triage and promoted reports retain their dashboard links.

Save applies staged changes to watches, project assignment, prompts and intervals. Automatic reviews takes effect immediately. Review now confirms one due release even while paused. It uses the native action exchange with empty parameters. Forge checks the watch, project, tags and verified commits again at reservation. Refresh after a change to review the replacement.

### CI repair

Open Repair in the same editor. Clients advertising `repair.v1` get watched workflows by project. The switch takes effect immediately and leaves ticket automation alone. Select workflows, enter a workflow filename, or adjust the prompt, cooldown and polling interval, then save. A removed workflow stays visible until save. Long press a workflow to open its GitHub page, finished or following run, last repair, or copy its link. The live row shows its branch, last check, result, cooldown and any reason the scheduler withheld a repair.

The rail signals changed source and repair readings to the mounted editor. A status read replays only previously staged edits and preserves unsent input against the same base. A changed base requires review before saving. Older clients keep the original settings controls.

**FORGE-411 parity evidence.** The native Sources cases in `test/web.test.ts` own the settings journal and confirmation exchange. `test/upstream.test.ts` owns manual admission while paused and refusal of a retagged release. The native repair case in `test/web.test.ts` keeps identically named workflows separate. `LiveStoreTests` covers a newer result with unsent workflow choices. Hosted `SettingsTests` follows the accessible session handoff and workflow links. Installed evidence remains with FORGE-417.

## iPhone Duo app

Open `ios/Factory.xcodeproj` with Xcode 27.1 or later. Set `FACTORY_HOST` in a private build configuration to Forge’s HTTPS hostname. Use `DEVELOPMENT_TEAM` from the signing account for device archives. Debug builds also accept a localhost fixture port.

### Links and sign-in

Shared HTTPS dashboard links and `factory://` links open the same page on cold launch or in the running app. For example, `factory://runs/example-run` opens a run and `factory://queue?ticket=APP-12` opens a ticket. Sign-in uses the requested page as its return address. API paths, sign-in callbacks and pairing fragments are outside the link handler. `isPagePath` in FactoryCore’s `Dashboard.swift` accepts the pages and Settings tabs that `match` resolves and the old addresses that `moved` redirects, such as `/triage`; `test/web-ui.test.ts` fails when the app and the router disagree. A cold launch without a link reopens the last dashboard page shown, with its query (filters, search, sort, an open ticket), saved in the app's defaults under `factoryLastPage`; the Start composer is never reopened, since it holds a draft. `testColdLaunchReopensTheLastPageWithItsQuery` in `ios/FactoryUITests` owns this, and the sign-in test passes `-factoryLastPage ""` so it starts from Now.

For HTTPS links, enable Associated Domains on the Forge bundle ID and use a provisioning profile that includes it. The app requests `applinks:$(FACTORY_HOST)`. Serve the Apple app site association JSON at `https://<forge-host>/.well-known/apple-app-site-association` with a 200 and `application/json`. For a private dashboard, public DNS can point to a static responder for that one file while internal DNS points to Forge. Use the signed app's application identifier in `applinks.details[].appIDs`. Match the supported dashboard paths in `components` and exclude fragments. Verify the file through Apple's CDN and tap a run URL from Notes on an installed device.

The native tab bar reads its destinations, their SF Symbols and their counts from the deployed web router: `TABS`, `MORE_PAGES` and `tabBadge` in `web/lib/router.js`. Now counts what needs you, Runs the runs that wait, and Controls each background problem. A server from before these exports shows a generic icon and no counts. Standalone tabs share one Forge session. Legacy tabs share one web view. Native Back follows ticket history, including related tickets. The iOS system sign-in sheet opens Forge’s OIDC flow so Pocket ID can use passkeys on the phone. After the usual group check, the server returns a single-use code to the app. The native transport redeems it with the app’s private verifier. It checks that the returned address matches the requested dashboard path and query before putting the regular HttpOnly cookie in WebKit.

#### Session preview

Enable `shell/session` to show SwiftUI sign-in before loading the dashboard. On launch the app [checks its installed session](web-access.md#returning-from-a-system-browser) against the configured host. The existing bundle and WebKit store keep valid cookies across upgrades. A temporary failure offers Retry connection. With the preview off or no session result from an older server, the web shell opens as before.

- OIDC starts the system sheet once. Cancellation, denial, logout and a rejected cookie leave a manual sign-in button. A new attempt creates a new verifier.
- In pairing mode paste a code or a link from the configured origin into the secure field. Only the code goes in the request body. Opening a link with a pairing fragment does nothing.
- Sign out or Disconnect in Controls still checks for unsaved changes before sending the session DELETE. A settled sign-out or 401 discards the document, stored page, private site data and session cookies for the configured host. A new sign-in opens Now unless a dashboard link was requested. Signing in never submits a run.

For `shell/session`, FactoryCore’s `SessionTests` and `LinkTests` cover callback binding, pairing input, local returns and restoration. Hosted `RecoveryTests` exercises pairing through the authenticated page and logout, plus an installed cookie followed by revocation. The existing system journey covers consent, native exchange and the cookie crossing into WebKit. The other rail journeys run without the session preview. These are simulator and fixture checks only. Keep the installed build and cutover receipt for the combined review.

### Native navigation preview

Set `FORGE_NATIVE_PREVIEW=shell/session,/run-summary,/runs/:id` on a fixture server. The session advertises a `detail` entry. A client with `navigation` and the run detail capabilities can follow a summary row to the same address as a tap on the Runs list. Only an explicitly selected run opens the SwiftUI preview. Clients with list actions can also review Stop on an active detail head. The dashboard remains underneath the native previews and owns implicit selection, addresses, Back and Epic panels. Ticket and Start previews are independent. Older clients ignore the entry.

In the legacy shell, WebKit owns the address, tab preferences, Back history and the single event stream. The rail reports the selected run and its share of the available width. A change to that run refreshes the native projection. Resizing, folding and badge changes keep the current read. With at least 600 points available to the page, drag the divider or use its arrow keys. Double-click or press Return to reset. Runs remembers its width separately from the existing ticket and Epic width. When the Duo moves tabs to the bottom, the same commands move to the navigation bar so the tabs cannot cover them.

**Show full run** returns to the complete dashboard at the same address. A panel, modal or unsaved settings bar takes precedence over the preview. Pull down or tap Refresh to read again. Removing `/runs/:id` restores the web detail on the next read, as does an incompatible descriptor. Removing `shell/session` disables discovery on the next launch. No preference migration, new stream or repeat submission is needed.

**FORGE-398 parity evidence.** For `shell/links` and `shell/rail`, `LinkTests` and `ScreenTests` own local returns and typed destinations. `RecoveryTests` exercises the authenticated transition through a fold and back to the same WebKit page. `RailNavigationTests` owns OS delivery and cold launch. The Duo rail fixtures cover divider reset, scoped commands, modal suppression, panel history and list positions. `test/web.test.ts` covers independent rollback and `test/web-ui.test.ts` covers restored addresses and outstanding operations. These checks leave the installed-build register and default unchanged.

### Remembered views and toolbar

The bridge posts the first rail state of each document and then only changed states. A badge update changes the count on the existing tab. The selected page keeps its toolbar, Back button and More menu until their own inputs change. WebKit forwards messages through a weak reference to the controller.

The web router remembers each tab's last address and each view's own state (`useViewState`: the Runs state and order, Storage filters, Inbox order, Log kind, Now's expanded sections, and the Start composer's project, model and overrides) in `localStorage` under `factoryViews`, so they survive a reload and an app restart; row positions last for the page's lifetime. Signing out clears them. A view state named in the address, such as `/runs?state=complete`, wins over the saved one. `keepViews` and `keptViews` in `test/browser/queue.js`, run with a page reload between them by `runs-regressions.mjs`, own the reload, and `await startTests.remembers()` the composer.

Storage restores its filters on ordinary visits. A Cleanup review link with an explicit `query` opens the requested job with the default view and no repository or owner restrictions. Opening a run or the native start form saves the originating list before it disappears, so switching tabs from detail preserves the same filters and row as Back. A visible row anchors the return after the available width changes. A missing row falls back to the saved offset. Only the active page subscribes to its controls. Selection for bulk actions does not persist across page changes.

The Duo toolbar shows the open page's Filter, selection and Start a run commands. A ticket or Epic beside Queue leaves the list commands available. A modal dialog hides them until it closes. With a run beside the list, the toolbar keeps Filter and Start a run alongside the run’s thread link. Folding to the run alone replaces the list commands with Back. Start options stay a button on the Queue page. Pages put their commands in the toolbar through `useRailCommand` in `web/lib/router.js`, which keeps one command per page and action: a view's registration replaces any copy left at the same path, so the toolbar never shows a command twice or sends a tap to a view that has gone. Filters open in a native draft sheet. Clear search leaves the other choices alone, and only Apply changes the list. An empty Without tags field reads None because it excludes nothing. The shared skyline is decorative and disappears on short landscape screens.

The sheet uses Forge’s opaque native canvas behind the entire navigation stack. Check the half-height sheet in dark and light mode over a populated Queue. Verify that field values, the search prompt, reset actions and provider names remain legible, with a checkmark beside the selected provider.

### Canvas and layout

The system launch screen uses the light or dark variant of `LaunchBackground` for the device appearance. It cannot read a site preference. The window restores the site's saved appearance before the web view loads. WebKit's transparent backing shows the native background until the document paints. Before the first paint, `/launch.js` reads the saved appearance and sets the initial canvas and theme color. The full theme module then applies the chosen palette, and the native canvas follows it. For launch-color changes, record a cold start through the first visible page and inspect the frames between the app icon and the loaded UI.

The web view runs under the native toolbar and tab bar, so they float over the page. WebKit reports no bottom safe-area inset to the page there, so CSS cannot clear the bars. The native side does instead: the scroll view's automatic content inset lets the last row scroll above them, and `obscuredContentInsets`, kept equal to the web view's bottom safe area, keeps fixed elements such as toasts and the save bar above them.

Ticket and epic details use that same canvas beside the rail. In full-screen detail, the native bar shows the title and Back. The web pane keeps the Ticket and Runs tabs, actions and content. When both panes fit, the detail keeps its own header and Close control.

### Reconnecting

If the private site cannot load, the native shell offers Retry connection. Opening a dashboard link on this screen starts reconnecting to the new page, including its query. Retry replaces a stalled attempt and shows Reconnecting while it runs. Returning to the foreground or changing network routes also retries the latest page.

Once the site's scripts are running, the web client owns recovery. When the phone's network route changes in the foreground (Wi-Fi, cellular, a VPN coming up), the shell asks the running page to reconnect through `factoryRail.reconnect`.

### Native live state

FactoryCore's `LiveStore` belongs to one configured origin and installed session. The legacy shell uses WebKit for the dashboard. The standalone shell uses one native subscription across tabs. While it owns the subscription, the shell saves the Runs badge from its authenticated rail and checks outstanding operation IDs on return. An unreachable page shows the last known waiting count as read-only. With no saved count it shows network advice.

For a native consumer, call `select` with the current set of sections (`epics`, `upNext`, `sessionTickets`), whether to read history and any selected run report ID. Changing the report alone keeps a live subscription. Call `suspend` on background, `foreground` on return or Retry and `logout` when the session ends.

- The initial event is the bootstrap. Send `X-Forge-Native: liveState` to `/api/events?with=…`, with `sessionMeta=1` for session rows. Each stream starts at SSE ID 1. Only delivered state events advance the ID. Heartbeats repeat it and recheck access. Ignore duplicate or older frames. A gap, a stalled reader or a server without IDs requires a full `/api/state` read and a new stream. Failed connections back off from one to 30 seconds. A failed read leaves the view stale and disables submission.
- History starts with `/api/history` and merges inclusive `after` pages by job ID. Active state transitions can predate the cursor, so merge `jobs` deltas directly and reapply the latest jobs after each history read. Detail reads use `/api/jobs/<id>/report`. A burst of changes queues at most one follow-up read per resource. Replacing a selection invalidates outstanding reads, even if the transport finishes after cancellation.
- Save the request UUID before submitting a confirmed native action. A validation rejection or expired or changed offer settles that attempt as failed and permits a fresh decision. Lost replies and key collisions require a lookup. Relaunch and ticket renumbering check existing operations by UUID, even for uncertain results. A missing record stays uncertain. Recovery never posts a command. A new submission must match the current ticket key revision.
- The protected, backup-excluded file holds the waiting count, native run IDs and states, and receipt summaries. The Start preview also keeps scoped draft values and unfinished selections. Never persist raw frames, settings, titles, reports, confirmation tokens or cookies there. A new cookie starts a separate view. Sign-out and revoked access discard the session's state.

**FORGE-396 parity evidence.** `LiveStoreTests` owns the `shell/data` state transitions. `RecoveryTests` checks the cached status on an unreachable page. `test/web.test.ts` exercises filtering, heartbeat IDs, revocation and slow readers. In a synthetic comparison with 100 session rows and 100 metadata updates, both feeds sent 101 frames. The dashboard transferred 12,246 event bytes plus a 2,435-byte bootstrap read. Native transferred 12,946 event bytes including IDs and needed no separate bootstrap. These counts exclude HTTP headers. This package evidence grants no installed capability or cutover.

### Tests

Run the cheapest owner of each contract. The package has no simulator dependency. For simulator work use the local Simlock-backed Xcode wrapper. It leases one iPhone Duo for the selected targets and releases it when XCTest exits.

System journeys share one app handle per test and confirm the old process has stopped before resetting the fixture or relaunching. Both the test host and launched app disable activity mirroring. For recovery tests, the replacement response releases the held request before acknowledging the retry. The page copies its rendered text into its title so the existing bounded render wait can verify the exact path and query without another JavaScript round trip.

For filter editing, `ScreenViewTests` mounts the production sheet and uses the hosted window helper to enter text with a local input view. It activates Clear through accessibility and checks that the draft empties and the button disappears. `RailNavigationTests` opens the native sheet from the signed-in dashboard, applies a project and reopens the sheet to check the selection. Keep text editing in the hosted test so keyboard animations cannot stall each subsequent system tap.

For hosted confirmation alerts, use `cancelAlert(in:scene:)`. It checks the visible button against the enabled Cancel action. On iOS 27.1, UIKit exposes the button but rejects accessibility activation, so the test host dismisses the alert and calls its installed handler. Later runtimes use accessibility activation. The helper waits for the alert to leave the window and a UI update to commit before returning. The compact screen test opens the confirmation again to verify cancellation cleared the pending command without submitting.

| Owner | Check | Evidence for shell links |
| --- | --- | --- |
| FactoryCore | `python3 ios/test_results.py` runs `swift test --package-path ios/FactoryCore` | `LinkTests` preserves encoded filters, rejects non-dashboard links and skips composer restoration. The web router comparison remains in `test/web-ui.test.ts`. |
| HostedTests | `python3 ios/test-rail.py -only-testing:HostedTests` | `RecoveryTests` replaces a hung load and follows a newer offline link, including its query. Each case mounts the production controller and WebKit in its own window with fresh defaults and a nonpersistent store. It checks the rendered status, accessible button, hit target, appearance, Dynamic Type and final document on phone and Duo layouts. |
| FactoryUITests | `python3 ios/test-rail.py -only-testing:FactoryUITests` | `RailNavigationTests` owns cold restoration, OS delivery of launch and running URLs, and system sign-in through cookie return and Queue → related ticket → Back. |

These checks cover the existing shell. They do not establish a native cutover receipt. The hosted cases replace the two former Retry journeys with the same method names. The [journey budget](../.github/ui-tests.json) records why each remaining method needs a system boundary. Keep one XCTestCase per file. Each deletion lowers the cap to the number left. Register only cold-relaunch, system-ui, webkit-gesture, duo-hinge or e2e-smoke with an explanation. Smoke needs a surface and allows at most two journeys there. Run `python3 ios/test_plan.py --base origin/main` before pushing.

After `npm ci` and `npx playwright install chromium webkit`, `python3 ios/test-rail.py` runs the rail message check in both browsers and both simulator targets. The simulator runner binds one loopback fixture on a free port, builds Debug once, and reuses those products with `test-without-building`. Each case resets the fixture before starting. Hosted recovery tests disconnect the app’s own controller before reset so its session probe cannot save a sign-in preference for the next launch. For installed sessions the shared mount installs the fixture’s persistent HTTP-only cookie in an isolated WebKit store and verifies the saved value before constructing the controller. Only its authenticated native probe can start the wait for the protected dashboard request. One signed-in Runs page checks the summary toolbar and then the cached count when that session goes offline. The cached-count check waits for the installed session’s 503 response so a host app request cannot satisfy it. For pairing and installed sessions, the fixture verifies the cookie on the run request before waiting for the page to confirm that its rail modules loaded. The fold case uses the same authenticated shell with the production stylesheet and synthetic list and detail slots. The browser cases own the rendered Runs list and divider. After revocation or logout the hosted test checks that the new sign-in view appears and that WebKit cleanup finishes before it accepts input.

The held request must arrive before the replacement can succeed. System consent starts the login flow. The test checks the browser redirect, the completed native exchange, the app’s return to the foreground and the page served with the new session cookie. Each step has its own bounded wait. The test then waits for the native Queue tab before tapping Start a run in the toolbar. The web page has a control with the same name. Keep new fixture state in `SignInFixture.reset`.

Both runners list selected and executed methods, durations and failures. A failed, skipped, unexpected or missing case fails verification. Use the printed selector for a failed case, for example `python3 ios/test-rail.py -only-testing:HostedTests/RecoveryTests/testRetryReplacesALoadThatHangs`. To benchmark, pass a fresh `-derivedDataPath` and repeat with the same path after the first command exits. Each invocation gets a fresh fixture and lease. For the package run `swift package --package-path ios/FactoryCore clean` before the cold measurement.

## Independent TestFlight publication

Pipeline's [server release](development.md#releases) freezes workflow edits, checks core and browser coverage at the chosen SHA, and tags the server. It never waits on Xcode, Apple or an app receipt. A server tag cannot consume pending native changes.

With separate authorization, dispatch **Publish Forge to TestFlight** (`testflight.yml`) on `main`. Supply the full first-parent `sha` on main, a numeric marketing `version` such as `1.2.3`, and `notes` for this build’s What to Test. The version is independent of the server. Use the same SHA, version and notes for a retry. The workflow creates no tag and does not submit to a public group.

1. Linux selects the latest successful `forge-testflight` deployment in `testflight`. Until the first receipt, the baseline is the [last processed build under the old workflow](https://github.com/MaudeCode/forge/actions/runs/52040920037/job/160910871170), 2.0.0 (1) at `811d8529`. An unreadable history or a candidate behind that baseline stops the run.
2. `ios/release-inputs` compares the Git trees for `ios/Factory`, `ios/Factory.xcodeproj`, `design/Factory.icon`, the FactoryCore package manifest and resolution, and its `Sources` tree including resources. Extend that list for new packaged inputs. Deletions count. Unchanged inputs, including server-only and test-only changes, skip Mac jobs.
3. The shared check reader looks for the native plan, package and simulator jobs on this exact main commit. Missing proof runs the [full native selection](#tests). The `testflight` environment gates signing on `xcode-27`. Shared actions select the build number, sign, verify the exported IPA, upload, wait for processing and apply the notes.
4. Linux writes the selected SHA, fingerprint, version, number, Apple build ID and run link to a GitHub deployment and marks it successful. Only that success advances the comparison. Automatic environment deployments describe the dispatch head and are ignored.

One concurrency group covers comparison through receipt. On failure choose **Re-run all jobs** or dispatch again. A partial retry cannot reuse a stale comparison. The shared actions recognize an existing upload by version and commit, including when the receipt failed after processing. A retry after a successful receipt skips unchanged inputs.

**Rollback.** For the server, revert the faulty server change on main and release the correction through Pipeline. Keep the prior client contract available. For TestFlight, stop distributing the affected build as authorized, revert the client inputs on main and publish that newer commit on an open version train. Keep the receipt history intact. Neither rollback needs a release of the other product.

**Parity evidence.** FORGE-392 changes delivery only. `node --test test/ios-ci.test.ts test/testflight.test.ts test/version.test.ts` checks the tag dependencies and uses synthetic history, CI and receipts for input selection and retries. This grants no installed capability or dashboard cutover evidence.

TestFlight setup uses the existing Forge bundle ID and a matching App Store Connect app record and App Store distribution profile. Limit the repository’s `testflight` environment to `main`, set its `FACTORY_IOS_HOST` environment secret to the deployed Forge hostname, and grant the repo access to the five shared Apple organization secrets documented in [the shared iOS publishing guide](https://github.com/MaudeCode/.github/blob/main/IOS.md). DevApps remains available for personal builds.

## Live dashboard preview

Enable the preview routes individually with `FORGE_NATIVE_PREVIEW`. The native session offers Now (`/`), Log (`/activity`) and Controls (`/controls`) from the rail. The installed capabilities are `now`, `journal` and `controlsPage`. Older Controls clients still receive the destination list. Keep Queue and Start enabled for plan review and allowance overrides. A missing preview leaves the corresponding browser page available.

Now uses the same groups as the web app. Its response updates the rows and tab badges together, including failed and queued requests for this session. Outside Now and Controls, the rail reads the Controls counts on the first live snapshot and when the server’s declared inputs or local request state change. Switching destinations keeps the existing subscription. Open an Epic to keep the underlying page, or use its menu to pin or cancel it. Provider menus lead to limits and models. A held provider offers a reviewed override. Controls shows the current schedule and check, switches, issues, appearance, sign-out and upkeep links. A refused switch returns to the saved state. Error messages stay until dismissed or retried. Log remembers the accepted kind for the session and links only to known runs.

### Inbox decisions

With `triage` and `inbox`, Sources offers Inbox and Queue adds the Inbox origin. Other Sources views still use the browser. Only current open reports and confirmed links offer decisions. The same report row supplies Now, Sources, Queue, ticket details and promoted work. History never authorizes an action. The native route reconstructs the reviewed choice against current state, then hands it to the existing triage command. A replaced duplicate, an obsolete override or a withdrawn offer requires a refresh. The scheduler still checks the tracker version and match, and runs the promotion review. An Inbox override runs triage for that report only.

FORGE-406 owns both parts of the dashboard and Inbox projection. See the native Now, Controls, Log and Inbox cases in `test/web.test.ts`, the Log revisit in `LiveStoreTests`, the Epic in `ScreenViewTests` and the refused switch and report confirmation in `SettingsTests`. The activity fallback and confirmed match rollback remain covered in `test/triage-promotion.test.ts` and `test/triage-match-checks.test.ts`.
