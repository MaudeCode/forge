# Testing

Run the narrowest check that covers the change while working, then `npm run check` before pushing. CI runs the rest.

| To check | Run |
| --- | --- |
| One unit test file | `node --test test/policy.test.ts` |
| One unit test | `node --test --test-name-pattern="quota" test/policy.test.ts` |
| One browser check, in both browsers | `FIXTURE_TEST=queue.reorder npm run test:browser` |
| The same check in one browser | `FIXTURE_BROWSER=webkit FIXTURE_TEST=queue.reorder npm run test:browser` |
| Types, source checks and vendored files | `npm run check` |
| Every unit test | `npm test` |
| Every browser check | `npm run test:browser` |

[Source layout](source-layout.md) names the tests that cover each source file. A `FIXTURE_TEST` that matches no case passes without running one, so check that its result lines appear.

## CI

`.github/ci-suites.json` routes each changed path to the suites it can break, and `ci.yml` runs only those. `CI Gate` passes when every selected suite passed. It follows the shared [CI contract](https://github.com/MaudeCode/.github/blob/main/CI.md).

| Suite | Runs | Reached by |
| --- | --- | --- |
| `core` | `npm run check` and `npm test` | Server, web and shared inputs, including the Swift dashboard URL contract and release inputs |
| `browser` | The fixtures, one job for each runner and browser | `web/`, `test/browser/`, the npm files and the rail bridge |
| `ios` | [Swift package, hosted and system tests](ios-client.md#tests) | `ios/`, `design/` and test routing. On `main`, dashboard changes too |

- The shared router uses both the old and new suite rules when those change. For pull requests and merge groups, iOS narrows the comparison to individual test targets for direct test edits. An app view, design file or shared Swift fixture selects both simulator targets without the package. `ios/test_plan.py` reads the router's rules and ignores the paths they keep away from `ios`, so documentation, server or dashboard edits in the same change select no extra tests. Edits confined to Swift app views, hosted or system tests, the Swift fixture or the simulator preparation helper skip the Node suite. A mixed diff retains the union. Package sources, build inputs, changes to routing itself and uncertain selections run every tier. Relevant main pushes, manual verification and changed TestFlight candidates without native proof run the full selection.
- Dashboard and server changes do not wait for a Mac in a pull request. The Swift tests read none of `src/`, `test/parity/` or the JSON fixtures, and the browser suite runs the rail bridge against the real pages in WebKit. The system journeys do load the dashboard, so a push to `main` that selects `browser` also runs the full iOS suite.
- Linux checks the UI budget against the comparison commit before either Mac job starts. The Swift package and simulator jobs can then run in parallel. Preview with `python3 ios/test_plan.py --base origin/main` and check the guard with `python3 ios/test_tooling.py`.
- Default local runs on Apple silicon and GitHub arm64 Macs compile only the native simulator slice. An explicit `FACTORY_SIMULATOR` leaves architecture selection to Xcode. Only on disposable GitHub Macs, [simslim](https://github.com/mobai-app/simslim/releases/tag/v0.18.0) starts the latest available iPhone Duo with fewer background services. The workflow verifies the download against a pinned SHA-256 before running it. The profile keeps web, account, store and accessibility services used by the journeys. If the download is unavailable or preparation fails, Xcode handles startup. A checksum mismatch fails the job. Local runs still use Simlock.
- Compare total job duration and executed cases across runs. The Duo preparation and build timings overlap. The runner reports build time, XCTest and result parsing durations, and individual case times. A clean build with a single Factory test manifest runs it directly. Incremental builds keep Xcode’s scheme selection.
- A path no rule names runs every suite, as does `ci.yml`. When a suite starts reading a new directory, add the directory to that suite's rule.
- `node_modules/.bin/maudecode-ci suites --base origin/main --merge-base --explain` shows what a branch would run and why.
- A new push cancels the pull request's older run. Runs on `main` queue, and each compares with the last commit that passed there.
- CI uses fixture-owned temporary state and never deploys or reads production credentials.

`git config core.hooksPath .githooks` turns on the pre-push hook, which runs `npm run check` for a branch that reaches `core` and the journey budget for `ios`. Every worktree of the clone shares the setting.

### Failure feedback

Each failed PR job reports independently so agents can start on the first failure. The other jobs continue. CI Gate still requires every selected suite to pass.

- The PR unit job prints the first failing test in execution order and aborts its remaining test workers. Local and main runs keep the complete report.
- A failing PR browser job finishes its active pages and stops taking new cases. The other browser and runner combinations continue.
- When both simulator targets are selected on a PR, the runner checks the hosted result bundle before launching system journeys. A failed, skipped or missing hosted case ends the job with the affected selectors. Both phases share one build and one simulator. Local and full verification runs keep the combined invocation.

## Source checks

`npm run check` reuses TypeScript dependency information in `build/check.tsbuildinfo`. Both source checks still run every time.

- `scripts/check-hygiene.ts`, which refuses a test that races its result against a timer (await the operation while the work it must not wait for stays held) or sleeps for a fixed time, anywhere under `test/`. A file that must poll on a real timer is listed there with its reason. It flags rail action assertions that wait only for Back, which can appear before the selected run loads. It also rejects loopback probes that release a port before handing it to the server. Listen on port zero or hand over the bound listener as in `test/web-listener.ts`. It parses browser ES modules in V8 without linking or running them, checks their imports and uses Node’s syntax diagnostics for invalid files. Direct runs without VM module support use `node --check` for every file.
- `scripts/vendor-web.ts --check`, which refuses `web/vendor/` files, or an `icons.js` version in `web/ui/primitives.js`, that differ from what the installed packages give.

Tests use fixtures and temporary state. They cover quota policy, provider routing, ownership, manual dispatch, monitoring, reopened tickets, merge approval, the journal, web authentication, the web app's live stream, and the Inbox triage sandbox. They do not require production credentials or prove compatibility with a live T3 build.

- CI repair tests (`test/repair.test.ts`) put a fake `gh` on `PATH` that answers workflow-run lists, run jobs and pull request reads by workflow, run and number, and fails any other call; each rule that holds a failed run back has a test that fails without it.
- Upstream review tests (`test/upstream.test.ts`) put `test/fixtures/upstream-gh.cjs` on `PATH` as `gh`; it lists releases and answers the GraphQL release comparison from a synthetic commit graph, including releases behind, identical to or diverged from the watermark, lists no open pull requests for the project, and fails any other call.
- Browser fixtures under `test/browser` mount the real pages with synthetic data, and `npm run test:browser` runs them all. [Browser fixtures](#browser-fixtures) covers the runners, and each page's section in the web guides names its fixture and checks.
- [Triage tests](triage-internals.md#triage-tests) never run a live model.
- `npm test` keeps one process per file. Node shares compiled modules in `build/node-compile-cache` unless you set `NODE_COMPILE_CACHE` or disable caching. No test results are cached. On macOS the runner resolves Apple’s Git launcher once, leaving a custom Git on your path alone. A fixture that needs a Git repository builds it once per file with `gitTemplate` (`test/git-template.ts`) and copies it for each test.
- For service reload tests, call `configNotifications(t, path)` before starting the service. Call the returned function with the new contents to write and deliver a change, or without arguments to repeat the notification.
- Set up a scheduler test with the helpers in `test/test-env.ts`, which `test/dispatch-fixture.ts` re-exports: `createTempDir`, `createTempGitRepo`, `createTestConfig`, `installTestConfig`, `installFakeGh`, `setEnv` and `quotaWindows`. Each undoes itself when the test ends, passed or failed. Close a store or service with `onCleanup` instead of `t.after`, so it closes before its directory is removed. A new required setting needs its test default only in `createTestConfig`.
- `test/runtime-boundary.test.ts` checks for cycles of relative imports in `src/**/*.ts` and `web/**/*.js`, including re-exports and literal dynamic imports. Only the registry and adapter may import T3 protocol code.
- `test/docs.test.ts` checks every relative link and heading anchor in the root and `docs/` Markdown files, that every test file a guide names exists, and that `config.example.jsonc` shows every setting and stays valid.

When two stores open a rollback-journal database together, SQLite can refuse a lock upgrade immediately. Forge retries the switch to WAL on `SQLITE_BUSY` for up to 60 seconds. The [state store](scheduler-internals.md#state-store) tests in `test/store.test.ts` force this collision with a real writer lock.

## Dashboard changes

Keep the [native parity register](ios-client.md#dashboard-parity) current with every dashboard change. Run `node --test test/dashboard-parity.test.ts` for registration and evidence checks and `FIXTURE_TEST=parity. npm run test:browser` for the synthetic dashboard sessions. Each parity case runs once per engine at the width that exposes the behavior.

## Browser fixtures

`npm run test:browser` runs every fixture in `test/browser` in Chromium and WebKit and fails when any check fails. Fixtures use synthetic data and never dispatch real tickets. It has two runners, which can also be started alone with `node`:

- `test/browser/runs-regressions.mjs` runs each fixture's own checks at 1280, 390 and 669 px wide, or at the sizes its table names.
- `test/browser/duo-regressions.mjs` drives the fixtures with real touch and keyboard input at the foldable widths, including native Enter handling.

Both run Chromium and WebKit concurrently and share static file reads within each fixture server. Each case still gets a fresh browser context. Both serve the repository root themselves on a free loopback port. `FIXTURE_ORIGIN` and `FACTORY_FIXTURE_URL` point the first and the second at another server instead, `PLAYWRIGHT_MODULE` names another Playwright installation, `FIXTURE_BROWSER` runs only `chromium` or `webkit`, and `FIXTURE_TEST` runs only the cases whose name contains it, such as `FIXTURE_TEST=queue.reorder npm run test:browser`. Add a new check to the runner's table: exporting it from the fixture does not run it.

A fixture never sleeps for a fixed time. `test/browser/search.js` has the two waits. `settle()` returns once no view is loading, no response is being read, no history move is under way and three frames in a row changed nothing. `until()` waits for a named state, such as a request a fixture holds or a product timer. Both fail after thirty seconds and say what they waited for. Notices stay on screen in a fixture, because their real timer would run out during a slow step; `toast.js` checks their lifetime. A fixture's module awaits its first page, because the runners start a check once the module has loaded.

To look at one fixture by hand, serve the repository root with a static HTTP server, open the page its guide names and run its command in the browser console.
