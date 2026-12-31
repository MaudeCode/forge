# Web architecture

The browser app in `web/` and the web service in `src/web.ts`: how pages load, read state and lay out, and the controls they share. [Web access](web-access.md) covers sign-in, tokens and proxies.

| Guide | Pages |
| --- | --- |
| [Now, Queue and runs](web-queue.md) | Now, Queue, Epics, the ticket and Epic panel, Runs and the start form |
| [Sources, Session tickets, Settings and Storage](web-pages.md) | Those four pages |

Each page's section names its fixture; [Testing](testing.md#browser-fixtures) says how to run it.

## Files and delivery

The browser app uses ES modules served by `src/web-static.ts` with no build step. Settings, Storage and Log load on first visit and share the loaded module on subsequent visits. The routed page and the ticket panel’s content each sit in `Contain` (`web/ui/data.js`), so an error while drawing one shows a message in its place; without it Preact would draw a second copy of the whole app. After an interrupted import, Reload page reopens the same address and retries the full dependency graph.

The page shell and browser fixtures both load `web/style.css`. It imports tokens, base rules, the shell, controls, views and responsive rules from `web/styles/` in that order. Keep each component’s defaults together and the standalone landscape clearance rule last in the entry sheet.

The page’s `/style.css?v=…` version covers the entry sheet and every `styles/*.css` file in sorted order. Changing an import changes the page ETag too. Each stylesheet uses `no-cache` and its own strong content ETag so browsers can revalidate unchanged files without downloading them again.

`src/web-static.ts` keeps each static file's bytes and a strong `ETag` (a SHA-256 of the content) in memory, refreshed when the file's mtime or size changes, so an unchanged file is never read from disk twice. A request whose `If-None-Match` matches the tag gets a 304 with no body; the comparison is weak, as RFC 9110 requires, so a proxy that sends the tag back as `W/"…"` still matches. Caddy's `encode` suffixes the tag with the encoding and strips it again on the way in. App files keep `Cache-Control: no-cache`, so the browser revalidates every load and gets a 304; `vendor/` and `fonts/` keep `max-age=86400`.

Compression is the proxy's job: the Node server has none (see [Web access](web-access.md#https-and-dns)). Preact, signals, and htm live in `web/vendor/` with their imports rewritten to relative paths, so the page needs no import map. The same script writes `web/vendor/icons.js` with the provider glyphs from `@lobehub/icons-static-svg` and the pull request and action glyphs from `@primer/octicons` as path data. Buttons are icon-only wherever the action is routine: `Button` takes an `icon` name and a `label` that becomes the accessible name and tooltip, and `More` is the arrow link from a section to its full page. Add a glyph to `scripts/vendor-web.ts` rather than inlining an SVG.

After changing those versions in `package.json`, run `npm run vendor:web` and commit the result; `npm run check` fails until the committed files match the installed packages. The fonts (Geist for text and titles, Geist Mono for keys and code) are bundled in `web/fonts/` with their OFL licence files, so the installed app works offline and requests no font from another origin. Colours are CSS variables set by `web/lib/theme.js`; `web/lib/themes.js` is generated from a T3 Code checkout by `npm run vendor:themes -- <path>` and holds T3 Code's palettes, so the Theme picker offers the same themes as T3 Code in light and dark.

Keep palette adjustments in `web/lib/theme.js` so the picker, page and Skyline use the same colours. `test/theme-contrast.test.ts` checks text at 4.5:1 and graphics at 3:1 in each appearance. Mix tag, alert and danger button tints against `--bg` so a raised parent cannot change their contrast. Use the six `--text-*` sizes in `web/styles/tokens.css` for type. The small sizes grow on touch screens, where inputs stay at 16px to prevent focus zoom.

The app mark is the indigo glass factory, its windows cut out, on a dark tile: the Icon Composer document `design/Factory.icon`, with its 1024 px render in `design/icon.png`. `python3 scripts/render-icon.py` (Xcode and Pillow) renders it and writes `web/favicon.png` (64 px), `web/apple-touch-icon.png` (180 px), `web/icon-192.png` (192 px) and `web/icon.png` (512 px) with the tile.

| Directory | Responsibility |
| --- | --- |
| `web/lib/` | Runtime re-exports (`h.js`), the fetch wrapper, the router, formatting helpers, and the store: signals plus every action that changes state |
| `web/ui/` | Component library: the `Page` frame and `Section` blocks every view is built from, `RowBody` and `Meta` for list rows, controls bound to config paths, the dropdown, segmented filters, the drag-to-reorder list, meters, tags, tables, timelines, dialog, toast |
| `web/components/` | Shared lists, filters, start controls, provider meters, queue controls, report and session tickets, Epics and run detail |
| `web/views/` | The app root, routed pages and their tabs. Pages compose shared components without importing another page |

Views and the iPhone rail import the store through `web/lib/store.js`. Its [modules](source-layout.md) import one another directly so each signal has one owner. When a view asks for more sections, `connection.js` has registered a handler with `state.js` that can widen the live stream. Without an active stream, `state.js` fetches the missing sections itself.

## Routes and live state

The shell’s first Tab stop skips navigation and focuses the visible main region, including when the run composer covers its parent. Selecting the active tab again returns the list to the top immediately when the user prefers reduced motion. Keep accessible names independent of hover hints. Compact pull request links announce the full PR number, and ticket metadata names priority, difficulty and any labels folded into a count.

Pages are real paths (`/runs`, `/runs/<id>`, `/settings/models`, and so on) handled by `web/lib/router.js`; the server returns `index.html` for any extensionless path. Server state enters through `applyState` in `web/lib/state.js`. The page opens `/api/events`, a server-sent event stream that pushes the full state whenever the scheduler writes to the state database or the config file changes. While at least one page is subscribed, the web process checks SQLite's `PRAGMA data_version` on its own connection at most once a second (`Store.watch`); with no page open it polls nothing.

Every state read goes through `readStatus` in `src/status.ts`, which queries the Store on demand: live jobs come from the indexed `state` column (`Store.activeJobs`), plus the last 30 completed jobs. Nothing writes a status file; the scheduler persists only its in-memory operations view (`serviceWork`), at most once a second. If the stream is unavailable, the existing top-bar indicator shows Retrying.

The same indicator is the notification area for background problems: `issues` in the store lists each source's error with the page it affects (session-ticket collection, and Session tickets starts that ended without starting), the indicator becomes a button with the problem count, and its popover shows each problem's plain title and cause with affected IDs and raw tracker wording behind Details. Problems never open the list on their own, so a reconnecting stream cannot flicker a notification; the list closes when the last problem clears.

The store recreates failed streams with exponential backoff capped at 30 seconds and uses one abortable background `/api/state` read at a time. Successful fallback reads run every 15 seconds; failed reads back off to 30 seconds. Background failures do not create persistent action notifications. Going offline immediately marks the connection Retrying and suspends network attempts. Coming online or returning to a visible tab prompts recovery at once with the backoff reset, and replaces a read still stuck on the old route; a state event restores Live without discarding unsaved settings.

Retry connection does the same even while the browser still reports offline, since a web view can keep that flag after its network is back, and turns its icon until its read settles. A 401 still opens sign-in.

`test/web-reconnect.test.ts` exercises deployment outages, recovery, single-flight reads, teardown and expired sessions with a fake clock. A one-second clock signal keeps relative times and countdowns current between pushes. Only `RelativeTime` in `web/ui/data.js` reads it: it takes a timestamp and a form (`ago`, `for` a duration, `in` a countdown), or a `text` function of the current time for text that names several times or changes its words with the time, and renders the text and its tooltip with the formatters in `web/lib/format.js`.

Pages and rows pass it timestamps, so a tick re-renders those few words and nothing around them. A tooltip that changes with the time on an element that is not the time itself, such as the Session tickets Open session link (`SessionLink`), comes from a small component that reads the clock for that element alone. `checkTimesFollowClock` in `test/browser/search.js` runs the tick check, then moves the clock an hour and requires one time's text or tooltip to change; each page's section names where its fixture runs it. The clock stands still while `document.hidden` is true and is set at once when the tab becomes visible; the reconnect test checks both with its fake clock.

Inputs that take a `path` read and write the config signal directly, so adding a setting means adding one bound input. `test/web-ui.test.ts` imports the store and helpers in Node without a DOM; `test/web-live.test.ts` covers the stream and run endpoints.

### Status sections

The web status reader caches sections by SQLite revision. Each trigger updates
its tokens in the source write's transaction, including writes from an older
scheduler process. Unchanged sections keep their previous values. The web
checks for changes while a browser is subscribed and gives each new stream a
full snapshot followed by section deltas. The browser applies each delta in a
single signal batch. Cleanup refreshes on its own catalog and action revision.
The backend concurrency and web live tests cover revision dependencies,
indexed read plans, idle subscriptions, and reconnects. The web UI test
covers delta convergence and subscriber isolation. A failed state or heartbeat
write, a response error or a closed request stops that stream's heartbeat.
The last subscriber to leave also stops the shared store watch.

Clients that hold session rows opt in to `sessionMeta=1` on the event stream. Timestamp and error changes retain the same rows and send only the metadata. A separate SQLite counter tracks that subset of the original revision so older readers and writers keep working. Snapshots and reconnects always include the requested rows.

Three status sections are on demand: `epics`, `upNext` and the rows of
`sessionTickets`. A page receives them only after it asks. `/api/events` takes
`with=`, a comma-separated list of those names; the server keeps one baseline
and delta and narrows each stream's snapshot and deltas to its set. A stream
without `sessionTickets` still gets that section as `at`, `error` and `total`,
which the shell's problem list and the Sources count read through
`sessionTicketCount`. `/api/state?with=` returns the base sections plus the
named ones, `/api/state?fields=` returns only the named ones, an unknown name
answers 400, and `/api/state` with neither returns everything. A view reads an
on-demand section through `needSection(key)` in `web/lib/state.js` instead of
`statusSection`, and the session tickets through `sessionTicketList()`, which is
undefined until their rows arrive. Before authentication, the browser holds
section requests for the first state read. Once signed in, the first ask
widens the stream and uses its initial snapshot.
A silent stream triggers the normal fallback read. When no stream can open,
the browser requests the missing fields directly. A section stays subscribed while
any view reads its on-demand signal. The last reader leaving schedules a narrower
subscription after 200 ms, so a remount can reuse the stream. Reconnects and
fallback reads use the current set.

A full snapshot keeps unchanged section signals intact and clears omitted fields.
While the stream is live, successful mutations rely on pushed changes. Saves
return the normalized config so the draft can reset immediately. A disconnected
client reloads state, as does a rejected optimistic reorder.
Retry connection shows progress only when it starts a recovery read.
`test/web-live.test.ts` covers the server narrowing and
`test/web-reconnect.test.ts` the store's read, reopen and reconnect.

### Run history

Run history (`history` in `web/lib/state.js`, every job newest first) loads in full once, from `/api/history`. After that, each change to the `recent` status section asks `/api/history?after=<ISO time>` for the jobs changed since the newest change already loaded and merges them by ID, replacing a row or adding one. A job's last change is the latest of its `createdAt`, `completedAt` and `dismissedAt`, so a run settled after it completed comes back; `Store.historySince` reads it through the `jobs_changed` and `history_changed` expression indexes, and the response is `{ jobs, cursor }`, where `cursor` is the newest change it covers.

The cursor includes its boundary millisecond so a later commit with the same timestamp reaches the browser. The browser merges repeated IDs. Signing out or receiving HTTP 401 clears the rows and cursor and discards any outstanding history reads.

A malformed cursor answers 400; without `after` the endpoint returns the full list. Fields that change after a run ended without moving those times, such as workspace cleanup bookkeeping, are not in the delta; the run report serves them. Reads run one at a time, and a failed one keeps the cursor. The cursor relies on every writer taking those times in the same synchronous step as `Store.save`, so change times follow commit order; `dismissJob` stamps `dismissedAt` after it reads the workspace's head, which `test/job-dismiss.test.ts` owns.

`test/web-live.test.ts` owns the endpoint and `test/web-ui.test.ts` the merge. `RunDetail` reads the run's report again only when its own live row changes `state`, `reason`, `prUrls`, or the thread's `status` or `pending`, or when it leaves the live list; other runs and its progress times do not. `runsTests.run()` checks that rule.

A ticket panel without a loaded Runs list requests only that ticket's history through `/api/history?taskId=`. The authenticated endpoint searches live and archived rows and keeps its results separate from the global Runs cursor.

### Project icons

`ProjectIcon` in `web/ui/data.js` draws a project's icon from the name Forge gives the project. It loads `/api/projects/<tracker project>/icon`, because the page may load images only from its own origin. The address needs a session and answers for configured projects only.

`src/project-icons.ts` always answers with an image. That is the project's own image from the runtime, the letters, emoji or symbol its owner picked there, or its initials on a coloured tile. Symbols are Lucide's, drawn from `@iconify-json/lucide`. Update that package when T3 offers newer ones. A symbol the package lacks shows as initials. All icons are read together, kept for ten minutes, and read again after one minute when a read fails. The last icons serve in the meantime. A repository's SVG is sent with a sandboxed content policy, so opening its address runs nothing. The [iPhone app](ios-client.md#project-icons) reads the same address.

`test/project-icons.test.ts` covers the reads and the drawn tiles, `test/web.test.ts` the address, and `test/web-live.test.ts` a runtime that cannot be read.

## Shell and layout

The web shell (`Shell` in `web/views/App.js`, pages from `NAV` in `web/lib/router.js`) uses a full-height sidebar. It defaults to expanded at 1100 px and wider. It includes the wordmark and a collapse button, the automation switch with the next check, Start a run, the pages in two groups, Work (Now, Queue, Runs, Sources) and Upkeep (Log, Storage, Settings), and at the foot the connection dot, the running version as a tag, Appearance and sign-out. The dot's state (Live, Retrying, Offline) is its tooltip and stays in the accessibility tree; it shows no text.

The version comes from `/api/state`: the web service reads it once at startup with `runtimeVersion` in `src/version.ts`, from the runtime's `VERSION` file, else from Git as the tag on `HEAD`, else its short commit SHA. The collapse button stores the choice in `localStorage` under `factoryRail`. At intermediate widths the icon rail is the default. At 600 px and narrower the sidebar gives way to a top bar (wordmark, connection, automation switch, Start) and a fixed bottom tab bar with Now, Queue, Runs, Sources and Controls.

Controls gives direct access to the automation switch, Start, connection status, Log, Storage, Settings, Appearance and sign-out. The native client uses Controls for automation and connection status. Now and Runs offer Start a run in the system toolbar, which joins the rail on Duo. The action opens the web composer and Back returns to the originating page. The native Filter button on Queue, Runs, Inbox triage and Storage opens a SwiftUI sheet. The active web page supplies its search, filters and available sort choices.

Changes stay in the sheet until Apply. Older wrappers and ordinary browsers use their existing web controls. Its badge counts active filter groups and search. Sessions and Reports offer Select or Done in the rail, while bulk actions stay beside the selected tickets. Run detail offers Open in T3 Code when the run has a thread. The floating save bar and notifications sit above the tab bar.

The shared Page frame draws a small factory scene for each destination. It yields to controls in narrow panes and disappears in short landscape windows. Sources uses two rows of tabs on a phone. Settings and Log keep one scrollable row and bring the selected tab into view. Storage stacks counts under labels like Queue. The native wrapper retains its own navigation.

The main views use the available width beside the sidebar and any docked ticket. Text and dialogs keep their own reading widths. Queue and Sources place Filter immediately after the view tabs. Active chips move below the tabs on narrow screens. In the Duo client the native toolbar keeps ownership of Filter.

`Page` takes two slots after the title: `actions` for the controls that set how the page behaves (start provider, override limits, order) and `tools` for the icon buttons that act on the list (Filter, Select tickets). Desktop shows both on the title line. At 900px and below the tools stay on the title row and the actions travel as one strip: beside the title while they fit, otherwise on a row of their own where the strip scrolls sideways instead of wrapping, so Runs, Session tickets, Triage and Cleanup start the same way on a phone and a changing count never moves a control.

The title block has a zero flex basis and wraps its count and help under the words, so the tools never leave the title row however long the title is; it never shrinks below its longest word, so a strip that cannot fit beside it takes its own row. The strip fades the edge that hides more controls through a `mask-image` driven by a scroll-timeline animation; it shows no fade when nothing overflows, and engines without scroll timelines show plain edges. The browser fixtures disable animations except on `.page-actions`, so that fade is checked like any other geometry.

`checkPageHead()` in `test/browser/search.js` asserts that structure, choosing the phone or desktop check by the width of the head's `page` container rather than the window, since the app shell's sidebar narrows the content column (Session tickets at 951px is a phone head). It takes one row as `--control` plus 2px, so touch input's 44px targets make a 46px desktop head, and at every width it requires the title's text to sit inside its block.

`queueTests.phoneHeader()`, `sessionTests.phoneHeader()` and `triageTests.phoneHeader()` run it on the real pages, and `test/browser/duo-regressions.mjs` runs them with touch input at 360, 382, 385, 594, 669 and 951px, comparing the heights of heads that share a layout at each width.

Page layouts follow the width of the content column. In particular, `body` and `.content` are `page` containers and the 900 px and 600 px breakpoints are container queries, so a page lays out the same beside an expanded sidebar as it would in a window of that width. A fixture that renders a page without the shell falls back to `body`. Provider meters stay side by side above 600 px of content, independently of the 900 px breakpoint. Shared page gutters include both horizontal safe-area insets; the save bar fits the available width and its measured height keeps notifications and page content clear when its text wraps.

On a phone the page never scrolls sideways or rubber-bands. Help tips use the browser top layer and stay inside the viewport. Touch screens get 44 px main controls and 16 px inputs so iOS does not zoom on focus. Popovers follow the visual viewport as well as window resizing and scrolling. The root element disables overscroll. Pulling down from the top of any page reloads state with `actions.refresh`, except from dialogs, drag handles, scrolled lists, and sideways swipes.

Run `await startTests.duoLayout()` in `/test/browser/start.html` at 382x580, 594x368, 669x867, 951x585, 385x571, and 1280x800, including touch input. It uses the real app shell with synthetic state and checks the sidebar's groups and current-page marker, the collapse button and its stored choice, the default collapse rule, the phone top bar, tab bar and Controls page, Appearance, target sizes, provider layout, narrow save-bar wrapping, notification clearance and discard cleanup. Run the existing start, queue, session-ticket, capacity, select and toast fixture checks alongside it.

The shell fixture also checks one current-page marker and readable connection live-region text at phone widths. Run `await capacityTests.settingsLayout()` in `/test/browser/capacity.html` to check the real Projects and Models editors with synthetic data. Verify and record `matchMedia("(pointer: coarse)").matches` when running touch checks, rather than assuming touch emulation activated the media query. Viewport checks do not prove native fold transitions, physical screen-reader announcements, or the physical device's safe-area values.

### Layout, type and touch

On coarse pointers, reserve at least 44 × 44 CSS pixels for each action. Selection labels and sort handles occupy that space beside the row they act on. The budget sliders share a scale with reserve above it and floor below it, so both remain reachable even at the same percentage. An icon button with a numeric count keeps its icon styling and uses the button's flex gap for spacing. The `control targets:` cases in `test/browser/duo-regressions.mjs` check hit areas and rendered count spacing.

`web/styles/tokens.css` sizes text from six tokens (`--text-xs` to `--text-2xl`); the three small steps grow under a coarse pointer. Add no literal font size except the 16 px that stops iOS zooming into a focused input. Buttons and tags are tonal fills without outlines; only a neutral state tag keeps a ring. Under a coarse pointer a switch and a help mark stay small and take a 44 px target through a pseudo-element.

A page's head (`Page` in `web/ui/data.js`) sticks to the top of its scroller, bled to the page's gutters, and scrolls with the page in a window under 480 px tall. The phone's top bar scrolls away; tapping the current page's own link returns to the top. A list page keeps its controls in the head's tools so a phone head is one row: Search, Filter (the sort leads its panel, and the panel stays mounted when a page has one) and Start options, one button whose panel names the provider, one of that provider's model presets (Auto by default, shown once a provider is chosen) and each override. A chosen preset is sent as the start's model in place of the provider. Pages with a switch of their own keep it in the actions strip.

On desktop the full sidebar collapses to an icon rail. Each link keeps its accessible name and displays that name on hover or keyboard focus. The connection indicator stays below Expand. On a phone a dialog rises from the bottom edge, the version appears in Controls, and Now lists its sections before the provider meters. From a 600 px content column the Runs list and the run sit side by side.

Every run, ticket and Epic row leads with a `Mark` (`web/ui/data.js`): a turning ring while a run works, a solid dot when it needs the owner, a filled disc when done, a hollow ring otherwise, and for an Epic a ring filled as far as its tickets are done. A row's facets (`Meta`) are words and glyphs on one line, not pills: priority and difficulty each carry their own glyph and labels read `#name`. `RowActions` in `web/components/Rows.js` puts a row's secondary actions beside its main one where the row has room and behind one More button where it has not (on a phone the Queue uses a swipe instead); each action carries a `.next-action-label` for the menu.

Every action is an icon button with a tooltip and an accessible name; words stay only on a dialog's or form's submit and where they are information an icon cannot carry (a pull request's number, "Show 60 more of 277"). `Investigate` in `web/components/StartControls.js` starts a reconcile run after confirmation. It appears on Held back rows with earlier-work evidence, on named requests refused by a ticket gate, and on blocked plan tickets in the Queue, Now and ticket panel. `ticketRefusal` reads a named request's result and `planLaunchBlock` reads the plan ticket's structured refusal.

The scheduler uses the same status and tracker gates for the plan projection and named launch, so a refusal appears even when no slot is free. Held back rows are grouped under their reason and open their ticket. A row states why a ticket is not starting in a few words (the scheduler writes a code beside every hold's sentence, and `holdNote` in `web/lib/format.js` looks its short form up in `HOLD_REASONS`; rows saved before codes are matched by their old sentence) on one line; the full sentence is the row's tooltip and the ticket panel's status line. A ticket a running chain or Epic keeps waiting (its row says Next) has a Start now button: a named start with every limit overridden, which the scheduler accepts while the plan stays active (`test/chain.test.ts`).

The ticket panel's head carries the key, its two views (Ticket, Runs) and Close; its body opens focused so no button wears a focus ring. Under the title and facets a property list (`Facts`) gives Forge's standing in full, readiness, Waits on, Blocks, the Epic, the sessions that reported a listed session ticket, the inbox report a promoted ticket came from, and Created. Between the head and the title sits `PanelBar` (`web/components/QueueShell.js`), which stays at the panel's top while the text scrolls: a mark and a few words of standing on the left, the actions on the right with the main one last (tracker, a session ticket's Open session and Remove, a report's decisions, Investigate and fix, then Run now or Open in T3 Code).

A ticket its chain or Epic keeps waiting with nothing unfinished ahead of it runs from there with every limit overridden. The Epic panel has the same shape: Forge's state, model and overrides as properties, Tickets before the description, and Run Epic or Cancel Epic in the bar. Tracker text (`web/lib/markdown.js`) renders a `<details>` block as a closed disclosure, the one piece of HTML it reads, limits quote, list and details nesting to twelve levels (deeper text is one paragraph), and wraps a table in a scroller.

Code blocks and table cells wrap inside the panel; headers keep their words whole, and only a table whose headers alone outgrow the panel scrolls. A row's facets leave out a medium priority and draw difficulty as three bars (`Bars`). In a list wider than 900 px every row is two lines and the title truncates to one (`RowBody`; an Epic's too). A narrower list wraps titles in full, long unbroken words included, and the ticket key leads the facet line (`.row-key`). The ticket panel lists Not ready, Waits on, Blocks and its Epic directly under its status line, one line per ticket, each opening in the panel; Created closes the page.

Page heads and the tab bar are solid, never translucent. The phone's tab bar is docked to the bottom edge: Safari's floating bar sits over the page, and a tab bar that floated above it left page content showing between the two. A strip of choices wider than its place (`Segmented`, `Slots`) brings its chosen option into view through `useChosenInView` in `web/ui/controls.js`. Runs counts a run as Needs you only while it is open, as Now does.

From an 820 px window the ticket panel docks as a column floating over the page's right side (`Dialog` with `modal` false). Its width is the owner's: the left edge is a handle (`PanelGrip` in `web/views/TicketPanel.js`) dragged or stepped with the arrow keys, stored in this browser as `factoryPanelWidth` and reset by a double click; the stylesheet clamps it between 340 px and the window less 280 px, and defaults to 55% of the window up to 600 px. Each panel opening is a history entry that records its depth (`panel` in `web/lib/router.js`), so a ticket opened from inside another is one Back away and Close leaves the panel in one step.

A docked panel has no backdrop, so `Dialog` closes it on a click on the page outside any control; a row behind it still opens its own ticket, and scrolling the list is not a click. `await queueTests.epicPanel()` checks both. Every way out of a `Dialog` (Close, Escape, the backdrop, a tap outside, the `open` prop) goes through its `leave`, which adds the `closing` class, keeps what the dialog showed, and closes it natively when the transition has run; Safari hides a closed dialog at once, so a `display` transition gives no exit there.

The ticket panel slides in from the right edge and back out. Where transitions are off (reduced motion, the browser fixtures) the dialog closes in the same task. The handle is a focusable `separator` that announces the width in pixels, and stores nothing on a tap that did not move it. An open panel follows window changes. On a touch window 640–1100 px wide with at least 600 px beside the sidebar, the list and detail share the space. The selected ticket stays open when the window folds to one column. The navigation sidebar eases between its full and rail widths through a transition on the shell's grid columns; its contents take their new layout at once and are clipped to the column.

In split view the list reflows into its own column so its row actions stay reachable. On a wider desktop the panel floats over the page. Narrower windows keep the full-screen panel. Installed as an app (`display-mode: standalone`) a sidebar layout makes the window the frame: the sidebar is a fixed column and `.content` is the scroller, which `pageScroller` in `web/lib/router.js` returns for code that scrolls the page; the phone layout does the same with `.shell.phone` as the scroller above a fixed tab bar, so no document scroll or bounce can carry a bar with it; a browser tab keeps the document as the scroller.

In Settings the project and model list holds under the page head with its own scroll while the form scrolls. Its toggle shows the collapse glyph while expanded and the expand glyph as a rail (`sidebar` and `sidebarExpand`, mirrored in the stylesheet because Octicons draw a right-hand sidebar). The automation switch carries one word of state (On, Paused) and, in the expanded sidebar, a clock with a one-unit time for the last or next check or the schedule's next change ("36m", "in 20s", "in 2h"); its tooltip says it in full.

The switch, its state, the clock and Start a run share one row there and stack in the rail. The sidebar never scrolls sideways and shows no scroll bar; the rail’s footer links to Controls for the version, Appearance and sign-out.

### Home-screen app on a foldable

A home-screen app in landscape on a touch screen draws under the live-activity pill, which sits in the top right corner inside the safe area, about 69 px in from the edge on the open Duo. One media rule at the end of `web/style.css` (`display-mode: standalone`, landscape, coarse pointer) pads the page head, the compact Queue header, the Now head and the phone top bar so their controls stay clear of it. A new head with controls at its right end joins that rule.

Measured on the iPhone Duo simulator (iOS 27.1) and the owner's device, the open Duo in landscape shows a home-screen app three ways: full width (951) with the pill floating and no inset; full width under a status column, reported as an 84 px right safe-area inset; or in a window 84 px narrower than the screen beside that column, with no inset. The rule subtracts `env(safe-area-inset-right)` from the clearance for the second, and `web/lib/display.js` sets `--corner` to 0 for the third, which it recognises by an inner width short of the outer one.

The page cannot widen that third window; the system sizes it. The Appearance dialog shows the measured numbers for a report from a device no test browser can be. The installed app also never scrolls the document: the phone shell is a fixed frame over the whole window that scrolls inside itself, and the sidebar layouts scroll their content column. The phone frame keeps the shell's bottom padding, the tab bar's height, so a page's last row rests above the bar; it must not stop at the bar's top edge instead, because iOS clips a fixed child to its scroller and the tab bar would draw blank.

## Shared controls

Web confirmations for cancelling a chain, stopping a run, and discarding edits on sign-out share the themed `Confirmation` overlay and `web/lib/confirmation.js`. The action runs only after confirmation; Cancel, Escape, and backdrop clicks dismiss it. The browser's tab-close warning for unsaved edits remains browser-managed.

The shared `Select` keeps its listbox inside the control's DOM tree and uses a native top-layer popover so a dialog cannot clip it. It opens below or above its trigger to fit the visible viewport, follows scrolling and resizing, and scrolls its own choices. Arrow keys, Home and End move the active choice; Enter or Space commits it. Escape closes the list before the containing dialog; Tab and outside clicks dismiss the list.

`ActionRow` in `web/ui/popover.js` adds a context menu to an actionable row. Pass the row’s existing controls as `menu` so labels, disabled states, confirmation dialogs and callbacks stay in sync. Supply the main `link` for opening and copying its address. Right-click, Shift+F10 or the Menu key opens a point-positioned `Popover`. Arrow keys, Home and End move through enabled actions. Escape returns to the trigger. The browser keeps its own menu for selected text and editing. The More menu and context menu share the same styling.

For an anchor, use `ActionRow` with `as="a"` and its existing link props. The link under the pointer supplies the new-tab and clipboard address even inside a larger row. For a toolbar, set `toolbar` to offer its visible named icon buttons and switches. Those actions activate the original controls so a dialog or filter keeps its own state and focus target. Sortable lists can add commands for the chosen item through `itemActions`. Form fields, selected text and surfaces without actions retain browser behavior.

`useAnchoredPopover` in `web/ui/primitives.js` owns the open life of every panel anchored to a trigger, for both `Select` and `Popover`: it shows the panel in the top layer, repositions it when the page scrolls or the panel, trigger or viewport resizes, and closes it on a pointer or focus outside, on Escape (which returns the focus to the trigger) or with its dialog. Escape closes the innermost open panel first. The trigger identifies its open panel with `aria-controls`. A multi-select announces the selection summary and keeps focus on its combobox. Other popovers focus their first available control unless the browser already placed focus inside. Choosing a row action returns focus to the menu button.

A docked or split dialog also accepts Escape from the adjacent list and restores focus to its opener. Open popovers and modal dialogs take precedence.

Up next, Held back, Sessions, Reports, Inbox and each Sources triage list show 60 rows at a time. Each list remembers its own expansion. Filtering and sorting use the full list, and counts include rows beyond the current page. Held back pages across reason groups in display order. Select visible applies only to the rows already shown, so expanding the list leaves newly revealed tickets unchecked.

Lists with a selection mode share `useSelection`, `SelectionBar`, `SelectionCheck` and the `TicketSelection` button in `web/components/ListFilters.js`. `useSelection` takes the IDs of the rows that can be picked and drops a picked row once it leaves them.

A link's click handler that navigates in place starts with `isModifiedClick` from `web/lib/router.js`, so a click with ⌘, Ctrl, Shift or Alt, or a middle click, stays the browser's.

For browser regression checks, serve the repository root with a static HTTP server and open `/test/browser/select.html`. In the browser console run `await selectTests.run()` and `await selectTests.runProjects()` at 1280 × 800 and 390 × 844. These assert actual popup geometry, hit testing beyond the dialog, unchanged dialog scroll extent, final-option selection, keyboard handlers, dismissal, cleanup, and the real Projects view's catalog filtering and add behavior. All data is synthetic and changes stay in memory. Also use real keyboard input to verify that the first Escape closes the list and the next closes the dialog, and that Tab retains modal focus containment.

`await selectTests.projects()` opens the real Add project view for screenshots. The fixture disables transitions to measure settled geometry; it does not replace the components or their styles. These browser checks complement `npm test`, which covers the pure placement helper without a DOM.

The HTML renderer in `web/lib/h.js` maps element titles to `data-tip`. Component titles still supply page and dialog headings. The app mounts one themed tooltip from `web/ui/overlay.js` for links, controls, statuses and help notes. Pointer hover and keyboard focus expose it. Escape dismisses the hint before the surrounding dialog, and a touch on a help mark opens it directly. Give icon buttons an accessible name independent of the tooltip.

### Notifications

Action notices share `Toast` in `web/ui/overlay.js`. Errors stay until their Dismiss button is activated; success notices expire after their ordinary lifetime. Notification text can be selected and scrolled independently of the dismiss control. The notification fits the dynamic viewport and safe-area gutters, and keeps its existing offset above unsaved edits.

Serve the repository root and open `/test/browser/toast.html` for the isolated notification fixture. Run `await toastTests.run()` at 390 × 844, 320 × 568, 568 × 320, and 1280 × 800. It checks short errors, an 800-character unbroken token, long multiline diagnostics, viewport and save-bar bounds, internal scrolling through the final text, selection, dismiss hit testing, replacement, and fake-timer persistence/expiry/cleanup. Use `await toastTests.show("long", true)` for screenshots with unsaved edits. Also focus the text region and press End to reach the ending, Tab to Dismiss, then Enter or Space to dismiss; these native keyboard defaults require real browser input. The fixture mounts the actual component and styles, disables transitions, and uses only synthetic data.
