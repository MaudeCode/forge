# iOS client

The iPhone app in `ios/`: a native shell around the deployed website, and how its releases reach TestFlight. The pages themselves are in [Web architecture](web-architecture.md).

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

Before FORGE-417 enables the native default, run both parity checks and `node scripts/check-dashboard.mjs --cutover`. Change `migration.default` to `native` with the cutover so ordinary CI enforces the same gate. Missing receipts, preview-only surfaces, unproved states and incompatible builds block it. Keep the combined phone review in FORGE-417. Use package tests for state and policy, hosted tests for rendering and gestures, and system journeys only for cold relaunch, system UI, WebKit gestures, the Duo hinge and bounded smoke checks.

## Native screen contract

The installed app still opens the dashboard. A test or simulator server can opt in with `FORGE_NATIVE_PREVIEW=shell/session,/runs,/runs/:id,/start`. Each entry enables only that exact surface. Remove any entry to roll it back independently or unset the variable to disable all previews. No request can enable a surface. The [v1 fixture](../test/fixtures/native-screen-v1.json) and `test/web.test.ts` prove the server contract for FORGE-393. They grant no installed build or cutover evidence.

Send JSON to `POST /api/native/screen` with the usual Forge session and Origin. The read requires `versions` (integers the client understands), `capabilities` (installed names) and a stable `route`. The optional `input` object depends on that route.

| Route | Required capabilities in v1 | Input |
| --- | --- | --- |
| `/run-summary` | `controls`, `screen.v1` | With `shell/session`, adds Run summary to the Runs toolbar. Optional `state` accepts `open` (default), `waiting`, `running` or `all`. Optional `query` takes up to 120 UTF-16 units. |
| `/start` | `rail`, `controls`, `composer`, `actions`, `picker` | Required `id` of a ticket in Up next, including manual projects. Use the same ID format as run detail. Other starts use the dashboard. |
| `/runs` | `rail`, `controls`, `lists`, `runs`, `segment` | `state` defaults to `open` and also accepts `waiting` or `all`. `query` defaults to empty, accepts up to 120 UTF-16 units and requires `search` when nonempty. Integer `offset` starts at 0 and `limit` defaults to 25 (1–100). |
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

- The `screen.v1` reader accepts list and detail documents up to 512 KiB with at most 32 sections, 100 rows per section, 32 fields, 100 choices per field, 12 commands per group and 4,096 UTF-16 units per string. IDs are unique within a group. A missing symbol uses a local fallback. A bad link leaves the row readable. Unrecognized required controls, invalid structure and unrecognized capabilities cannot produce a submittable form.
- Row kinds are `row`, `metadata`, `count`, `timeline`, `markdown`, `meter`, `notice` and `link`. Only Markdown rows allow inline formatting. HTML, images and link destinations are inert. Use the separate `link` descriptor with a legacy dashboard route, including `/runs/:id` and its typed ID.
- A form with `trigger` of `submit` holds a local draft. Controls are `text`, `search`, `toggle`, `switch`, `segment`, `picker`, `chips`, `slots`, `stepper`, `range` or `datetime`. Values are strings. Use true or false for switches, comma-separated option IDs for chips and ISO 8601 for dates, with or without fractional seconds. Numeric controls require integer `min` and `max`, with optional `step` and `unlimited`. Text supports `minLength` and `maxLength`.
- Sections, fields and choices accept one `when` comparison such as `{"field":"state","equals":"waiting"}` against an unconditional field. Apply rebuilds input from visible, available controls and validates each value against the current choices and bounds. A command's optional `dialog` supplies `title`, `message` and `confirm`. Cancel leaves the draft untouched.

**FORGE-397 parity evidence.** For `shell/controls`, FactoryCore’s `ScreenTests` covers structure, links, constraints and excluded fields. Hosted `ScreenViewTests` exercises changed definitions, accessibility actions, confirmation and recovery at compact and expanded sizes. `RecoveryTests` checks the authenticated toolbar entry. `test/web.test.ts` owns negotiation, filtered reads and independent rollback. These synthetic checks grant no installed capability or cutover receipt.

### Confirming a native action

FORGE-394 adds the optional `actions` capability. Without it Runs keeps its read-only commands. With it the server can offer `stopJob` on an open run’s row and detail head. A finished run has no Stop menu item. Its disabled button carries a `denial`. Start offers `startRun` with a required model picker and all limits in effect. Subscribe to the screen’s `invalidateOn` keys, including the on-demand `upNext` section for Start.

A command with `verb` set to `submit` uses the same exchange wherever the server places it. Treat `intent` and `subjectId` as opaque IDs. Only the server maps them to commands. Render known parameter controls, show the denial when `available` is false and decline unsupported verbs, controls, confirmation policies or result kinds. A descriptor cannot specify a URL, HTTP method or executable code.

1. Generate and keep one UUID for this decision. With the screen’s session and Origin, POST JSON to `/api/native/action` with that UUID in `Idempotency-Key`. Send the screen’s `route`, the command’s `intent`, `subjectId` and `revision`, and a `parameters` object. Stop takes `{}`. Start takes a listed value such as `{"model":"auto"}`.
2. This first POST only prepares the prompt. Show its `title`, `consequence` and any `choice`. Cancel discards the prompt. On explicit acceptance, repeat the same POST with the same key and add the returned `confirmation` object unchanged. Its token binds the session, request, route, target, revision, parameters and expiry. It expires after two minutes or a server restart. A changed selection needs a fresh prompt.
3. Forge rechecks the owner session, enabled surface, live offer and parameters before recording a request. Ticket identity, numbering, holds, active work and model changes can invalidate a start. A changed run or thread can invalidate a stop. The scheduler still owns final admission. A 400 means correct the input, a 401 requires sign-in and a 409 requires checking the original request or refreshing the offer. Never silently accept a replacement.
4. For `result.kind` of `operation`, save the key before sending. A 202 acknowledges receipt. A matching duplicate can return the saved operation with 200. After a lost reply or restart, GET `/api/operations/<uuid>` with the authenticated session. Follow `state` and inspect `result.code` and `result.data` even for `done`. A stop acknowledges the request to stop. Refresh Runs for the final state. For `uncertain` inspect the existing work without replay. For a missing record recheck the target and retain the same key for any retry.

The synthetic HTTP and OIDC cases in `test/web.test.ts` and `test/oidc.test.ts` exercise the server side of `shell/actions`. Installed capability evidence stays empty until the client proves the exchange. Browser dispatch, hold answers, cleanup reviews and duplicate confirmations keep their own inputs and tokens.

## iPhone Duo app

Open `ios/Factory.xcodeproj` with Xcode 27.1 or later. Set `FACTORY_HOST` in a private build configuration to Forge’s HTTPS hostname. Use `DEVELOPMENT_TEAM` from the signing account for device archives. Debug builds also accept a localhost fixture port.

### Links and sign-in

Shared HTTPS dashboard links and `factory://` links open the same page on cold launch or in the running app. For example, `factory://runs/example-run` opens a run and `factory://queue?ticket=APP-12` opens a ticket. Sign-in uses the requested page as its return address. API paths, sign-in callbacks and pairing fragments are outside the link handler. `isPagePath` in FactoryCore’s `Dashboard.swift` accepts the pages and Settings tabs that `match` resolves and the old addresses that `moved` redirects, such as `/triage`; `test/web-ui.test.ts` fails when the app and the router disagree. A cold launch without a link reopens the last dashboard page shown, with its query (filters, search, sort, an open ticket), saved in the app's defaults under `factoryLastPage`; the Start composer is never reopened, since it holds a draft. `testColdLaunchReopensTheLastPageWithItsQuery` in `ios/FactoryUITests` owns this, and the sign-in test passes `-factoryLastPage ""` so it starts from Now.

For HTTPS links, enable Associated Domains on the Forge bundle ID and use a provisioning profile that includes it. The app requests `applinks:$(FACTORY_HOST)`. Serve the Apple app site association JSON at `https://<forge-host>/.well-known/apple-app-site-association` with a 200 and `application/json`. For a private dashboard, public DNS can point to a static responder for that one file while internal DNS points to Forge. Use the signed app's application identifier in `applinks.details[].appIDs`. Match the supported dashboard paths in `components` and exclude fragments. Verify the file through Apple's CDN and tap a run URL from Notes on an installed device.

The native tab bar reads its destinations, their SF Symbols and their counts from the deployed web router: `TABS`, `MORE_PAGES` and `tabBadge` in `web/lib/router.js`. Now counts what needs you, Runs the runs that wait, and Controls each background problem. A server from before these exports shows a generic icon and no counts. All tabs share one web view and Forge session. Native Back follows ticket history, including related tickets. The iOS system sign-in sheet opens Forge’s OIDC flow so Pocket ID can use passkeys on the phone. After the usual group check, the server returns a single-use code to the app. The native transport redeems it with the app’s private verifier. It checks that the returned address matches the requested dashboard path and query before putting the regular HttpOnly cookie in WebKit.

#### Session preview

Enable `shell/session` to show SwiftUI sign-in before loading the dashboard. On launch the app [checks its installed session](web-access.md#returning-from-a-system-browser) against the configured host. The existing bundle and WebKit store keep valid cookies across upgrades. A temporary failure offers Retry connection. With the preview off or no session result from an older server, the web shell opens as before.

- OIDC starts the system sheet once. Cancellation, denial, logout and a rejected cookie leave a manual sign-in button. A new attempt creates a new verifier.
- In pairing mode paste a code or a link from the configured origin into the secure field. Only the code goes in the request body. Opening a link with a pairing fragment does nothing.
- Sign out or Disconnect in Controls still checks for unsaved changes before sending the session DELETE. A settled sign-out or 401 discards the document, stored page, private site data and session cookies for the configured host. A new sign-in opens Now unless a dashboard link was requested. Signing in never submits a run.

For `shell/session`, FactoryCore’s `SessionTests` and `LinkTests` cover callback binding, pairing input, local returns and restoration. Hosted `RecoveryTests` exercises pairing through the authenticated page and logout, plus an installed cookie followed by revocation. The existing system journey covers consent, native exchange and the cookie crossing into WebKit. The other rail journeys run without the session preview. These are simulator and fixture checks only. Keep the installed build and cutover receipt for the combined review.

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

FactoryCore's `LiveStore` belongs to one configured origin and installed session. WebKit remains the dashboard renderer. While it owns the subscription, the shell saves the Runs badge from its authenticated rail and checks outstanding operation IDs on return. An unreachable page shows the last known waiting count as read-only. With no saved count it shows network advice.

For a native consumer, call `select` with the current set of sections (`epics`, `upNext`, `sessionTickets`), whether to read history and any selected run report ID. Changing the report alone keeps a live subscription. Call `suspend` on background, `foreground` on return or Retry and `logout` when the session ends.

- The initial event is the bootstrap. Send `X-Forge-Native: liveState` to `/api/events?with=…`, with `sessionMeta=1` for session rows. Each stream starts at SSE ID 1. Only delivered state events advance the ID. Heartbeats repeat it and recheck access. Ignore duplicate or older frames. A gap, a stalled reader or a server without IDs requires a full `/api/state` read and a new stream. Failed connections back off from one to 30 seconds. A failed read leaves the view stale and disables submission.
- History starts with `/api/history` and merges inclusive `after` pages by job ID. Active state transitions can predate the cursor, so merge `jobs` deltas directly and reapply the latest jobs after each history read. Detail reads use `/api/jobs/<id>/report`. A burst of changes queues at most one follow-up read per resource. Replacing a selection invalidates outstanding reads, even if the transport finishes after cancellation.
- Save the request UUID before submitting a confirmed native action. A validation rejection or expired or changed offer settles that attempt as failed and permits a fresh decision. Lost replies and key collisions require a lookup. Relaunch and ticket renumbering check existing operations by UUID, even for uncertain results. A missing record stays uncertain. Recovery never posts a command. A new submission must match the current ticket key revision.
- The protected, backup-excluded file holds the waiting count, native run IDs and states, and receipt summaries. Never persist raw frames, settings, titles, reports, confirmation tokens or cookies there. A new cookie starts a separate view. Sign-out and revoked access discard the session's state.

**FORGE-396 parity evidence.** `LiveStoreTests` owns the `shell/data` state transitions. `RecoveryTests` checks the cached status on an unreachable page. `test/web.test.ts` exercises filtering, heartbeat IDs, revocation and slow readers. In a synthetic comparison with 100 session rows and 100 metadata updates, both feeds sent 101 frames. The dashboard transferred 12,246 event bytes plus a 2,435-byte bootstrap read. Native transferred 12,946 event bytes including IDs and needed no separate bootstrap. These counts exclude HTTP headers. This package evidence grants no installed capability or cutover.

### Tests

Run the cheapest owner of each contract. The package has no simulator dependency. For simulator work use the local Simlock-backed Xcode wrapper. It leases one iPhone Duo for the selected targets and releases it when XCTest exits.

System journeys share one app handle per test and confirm the old process has stopped before resetting the fixture or relaunching. Both the test host and launched app disable activity mirroring. For recovery tests, the replacement response releases the held request before acknowledging the retry. The page copies its rendered text into its title so the existing bounded render wait can verify the exact path and query without another JavaScript round trip.

For filter editing, `ScreenViewTests` mounts the production sheet and uses the hosted window helper to enter text with a local input view. It activates Clear through accessibility and checks that the draft empties and the button disappears. `RailNavigationTests` opens the native sheet from the signed-in dashboard, applies a project and reopens the sheet to check the selection. Keep text editing in the hosted test so keyboard animations cannot stall each subsequent system tap.

For hosted confirmation alerts, use `cancelAlert(in:scene:)`. It checks the visible button against the enabled Cancel action. On iOS 27.1, UIKit exposes the button but rejects accessibility activation, so the test host dismisses the alert and calls its installed handler. Later runtimes use accessibility activation. The compact screen test opens the confirmation again to verify cancellation cleared the pending command without submitting.

| Owner | Check | Evidence for shell links |
| --- | --- | --- |
| FactoryCore | `python3 ios/test_results.py` runs `swift test --package-path ios/FactoryCore` | `LinkTests` preserves encoded filters, rejects non-dashboard links and skips composer restoration. The web router comparison remains in `test/web-ui.test.ts`. |
| HostedTests | `python3 ios/test-rail.py -only-testing:HostedTests` | `RecoveryTests` replaces a hung load and follows a newer offline link, including its query. Each case mounts the production controller and WebKit in its own window with fresh defaults and a nonpersistent store. It checks the rendered status, accessible button, hit target, appearance, Dynamic Type and final document on phone and Duo layouts. |
| FactoryUITests | `python3 ios/test-rail.py -only-testing:FactoryUITests` | `RailNavigationTests` owns cold restoration, OS delivery of launch and running URLs, and system sign-in through cookie return and Queue → related ticket → Back. |

These checks cover the existing shell. They do not establish a native cutover receipt. The hosted cases replace the two former Retry journeys with the same method names. The [journey budget](../.github/ui-tests.json) records why each remaining method needs a system boundary. Keep one XCTestCase per file. Each deletion lowers the cap to the number left. Register only cold-relaunch, system-ui, webkit-gesture, duo-hinge or e2e-smoke with an explanation. Smoke needs a surface and allows at most two journeys there. Run `python3 ios/test_plan.py --base origin/main` before pushing.

After `npm ci` and `npx playwright install chromium webkit`, `python3 ios/test-rail.py` runs the rail message check in both browsers and both simulator targets. The simulator runner binds one loopback fixture on a free port, builds Debug once, and reuses those products with `test-without-building`. Each case resets the fixture before starting. Hosted recovery tests disconnect the app’s own controller before reset so its session probe cannot save a sign-in preference for the next launch. The hosted mount waits for the authentication response before timing the installed dashboard load. One signed-in Runs page checks the summary toolbar and then the cached count when that session goes offline. The cached-count check waits for the installed session’s 503 response so a host app request cannot satisfy it. For pairing and installed sessions, the fixture verifies the cookie on the run request before waiting for the page to confirm that its rail modules loaded. Each step has its own bounded wait. The held request must arrive before the replacement can succeed. System consent starts the login flow. The test waits for the fixture to verify the exchange and serve the page with the new session cookie. It then waits for the native Queue tab before tapping Start a run in the toolbar. The web page has a control with the same name. Keep new fixture state in `SignInFixture.reset`.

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
