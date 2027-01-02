# Development

Use Node.js 24.13 or later. TypeScript runs directly in Node. `npm run check` checks types without emitting a build, then runs the two source checks described under [Testing](testing.md#source-checks).

Browser modules use `allowJs`. When TypeScript code starts using a formatter, declare its signature in `web/lib/format.d.ts`. Re-export typed helpers and literal tables there from `#format-runtime`, a type-checking alias for the JavaScript file itself. Runtime imports still use `web/lib/format.js`. The assertion in `test/format-types.ts` checks that declared values exist in JavaScript and flags untyped exports, arguments and results.

```sh
npm ci
npm run check
npm test
npx playwright install chromium webkit
npm run test:browser
```

`package.json` keeps `private: true` to prevent accidental npm publication. This is a source-installed application.

## Guides

| Guide | Contents |
| --- | --- |
| [Testing](testing.md) | The quickest check for a change, CI suites, source checks, fixtures and helpers |
| [Source layout](source-layout.md) | What each file is responsible for and the tests that cover it |
| [Web architecture](web-architecture.md) | Routing, live state, layout and shared controls |
| [Now, Queue and runs](web-queue.md) | Now, Queue, Epics, the ticket panel, Runs and starting runs |
| [Sources, Session tickets, Settings and Storage](web-pages.md) | Those pages and their fixtures |
| [Scheduler internals](scheduler-internals.md) | Admission, chains, Epic plans, the journal, the MCP server, time reports and cleanup |
| [T3 compatibility](t3-compatibility.md) | The runtime contract, required T3 APIs, run state and provider allowance |
| [Triage internals](triage-internals.md) | Inbox triage providers and tests, and session ticket collection |
| [iOS client](ios-client.md) | The iPhone app, its tests and TestFlight publication |

## Provider sign-in

A failed turn without a current report can signal authentication loss before the turn-end grace expires. Reconciliation groups those failures by driver and instance. The first batch opens a durable hold and journals `provider.auth_expired` with the instance, affected jobs and a fixed summary. Raw provider errors stay out of the journal. Cowtail sends one `alert` per hold, with `cowtail.events.providerAuth` defaulting to `now`. See [phone notifications](operations.md#phone-notifications-through-cowtail).

Automatic selection and final reservation both check the hold. A healthy provider reading clears it and journals `provider.auth_restored`. Recovery checks the ticket, current report and fresh thread state before sending one continuation in the existing workspace. The attempt is recorded before the RPC. An uncertain reply requires inspection in T3.

## Merge queue timing

The `merge-queue` bucket measures each stay in GitHub’s merge queue, including checks on the merge group. The PR timeline supplies entry, removal and merge events. A removal ends one attempt and a later entry starts another. An open attempt ends at the run boundary. The [time report](operations.md#time-reports) gives overlapping PR check time priority over merge queue time and shows the full duration of each activity in its totals.

## Run timing

The [timeline collector](scheduler-internals.md#run-timeline) checks project patterns first. Its defaults recognize npm, pnpm and Yarn test and build scripts with optional `run` and script suffixes such as `pnpm test:focus` and `yarn run build:web`. It matches T3 background command notifications across history pages and reads compatible runner phase durations before workspace cleanup.

Use `node --test test/timeline.test.ts test/time-report.test.ts` to check command classification, background completion, runner receipts and [time report](operations.md#time-reports) persistence. Both normal completion and T3 settlement write the report. A dismissed job keeps its own dismissal timestamp so cleanup still verifies its completion evidence.

### Query run timings over MCP

Use `run_timings` over stdio or with the HTTP `read` permission. For example, to find the five finished runs that spent the most wall-clock time in the merge queue, send this argument object.

```json
{"project":"example/app","state":"finished","hasTiming":true,"sortBy":"bucket","sortBucket":"merge-queue","limit":5}
```

- Filter by `project` (tracker project ID, ticket prefix or `owner/repo`), `ticket` (such as `APP-42`), `jobId`, `kind`, `hasTiming` or `hasPhaseMarks`. The inclusive `since` and `until` bounds apply to creation time and take ISO timestamps with a time zone.
- `state` defaults to `all`. Use `active` for dispatching, running and waiting jobs, `finished` for complete and dismissed jobs, or any one of those five states. A dismissal ends the clock at `dismissedAt` if the run has no completion timestamp. Older finished runs missing both timestamps contribute zero elapsed time. Active runs use the query time.
- `sortBy` defaults to `createdAt`. It also accepts `completedAt`, `elapsedMs`, `bucket` with `sortBucket`, or `phase` with `sortPhase`. Missing bucket or phase durations count as zero. `order` defaults to `desc` and accepts `asc`. Page with `offset` (default 0) and `limit` (1–100, default 25). A page with large rows can hold fewer runs than `limit`; continue from `nextOffset` until it is absent.

`total` and `aggregate` cover every match before paging. Each aggregate row gives milliseconds and a fractional `share` of its own breakdown. `wallClock` sums [saved time reports](operations.md#time-reports) for the current completion. `phaseDurations` covers all matching runs, including time before the first mark (`pre-mark`) and repeated visits to a phase.

Forge keeps phase timestamps when the journal rolls over and reads input requests and failed turns from durable milestone receipts. If the start of a run was already missing, `historyComplete` is false. The interval before the earliest surviving mark is `unknown` and the counts reflect available evidence. A run with incomplete history and no surviving marks matches neither value of `hasPhaseMarks`.

Each row in `runs` includes the job and thread IDs, project name and ID, ticket key, kind, state, timestamps, elapsed milliseconds, PR URLs, failed turn and input request counts, ordered `phaseMarks`, `phaseDurationsMs` and `wallClock`. Without a current report, `hasTiming` is false and `wallClock` is empty. Set `includeActivity` to true to add overlapping activity totals and counts, or null when unavailable. The tool omits commands, phase keys, raw journal payloads and collector errors.

## PR watches and publication

The service reconciles native watch changes against the current GitHub check rollup. The existing maintenance pass also checks an unchanged watch after a minute in case a transition was missed. A successful required Actions check or `CI Gate` belongs to one repository, PR number, head SHA, workflow run ID and attempt. A draft result cannot satisfy a later ready run. Forge checks the waiting thread again before sending a notice and records delivery only after T3 accepts it. `test/pr-watch.test.ts` exercises this path with synthetic T3 and GitHub responses.

The notice resumes the worker. Before merge or enqueue, the worker must refresh the ready run, unresolved discussions, reviews, device evidence or exemption, local results, holds and release freeze. It binds the operation to the verified head SHA, using `expectedHeadOid` for a queue.

From the worktree, refresh the release branch and check the full outgoing range before every push, including after a reword. Use your repository and release branch in these examples.

```sh
git fetch origin main
forge verify-commits origin/main
# Push the verified head, then immediately check the same commits on GitHub.
forge verify-commits origin/main example/app
```

Both forms require each author and committer to match Git's configured name and email and run `git verify-commit` on every outgoing commit. Configure the SSH allowed signers file or the GPG keyring before publishing. The second form also requires GitHub to return the same SHA and a verified signature for each commit. A failure stops publication. `test/git-verify.test.ts` signs disposable commits with a fixture key and supplies the hosted verification responses locally.

## File overlap in automatic dispatch

Forge looks for concrete source and configuration filenames in each ticket's title, description and acceptance criteria. It checks active jobs in the same project and tickets already selected in the batch. When a worktree is readable, Forge adds the files from `git diff --name-only origin/main...HEAD` using the project's configured base branch. A missing checkout or base ref leaves the ticket evidence in place.

A bare `View.swift` matches `App/View.swift`, while `App/View.swift` and `Tests/View.swift` are distinct. Globs and URLs do not reserve files. A skip records `overlapping-active-work`, the active ticket and the shared paths. Forge tries the next eligible ticket immediately. Manual dispatch bypasses this check. The automatic delivery prompt asks workers to update the branch once before final focused validation and queue entry, or earlier for a blocking conflict.

## T3 compatibility

Forge calls T3 application APIs that can change between builds. [T3 compatibility](t3-compatibility.md) lists the ones it requires.

## Changes and review

Keep runtime behavior documented in the relevant guide and examples aligned with the configuration schema. Use generic fixture names, domains, and paths. Review changes before committing, and run type checks and relevant tests for code changes.

Documentation changes need link and example validation, not live ticket dispatches. Keep installation separate from development: the installers restart services and copy the runtime, so they are deployment commands rather than build checks.

`LOCAL.md` may contain private deployment instructions for a particular checkout. It is ignored by Git and is not distributed to contributors.

## Releases

Releases follow the tag-last contract in `RELEASES.md` of `MaudeCode/.github`. Start one by dispatching `.github/workflows/release.yml` on `main` with a `tag` such as `v1.2.3` and, optionally, the `sha` of a later `main` commit; Pipeline's `cut_release` does this. Preflight checks the selected commit's core and browser [suites](testing.md#ci) separately. The workflow runs each missing suite, then creates the tag and a GitHub release with generated notes. A Mac with the deploy LaunchAgent ([setup](setup.md#deploy-releases-automatically)) installs the new tag within five minutes. Even a mixed server and app commit leaves [TestFlight publication](ios-client.md#independent-testflight-publication) to a separate dispatch. `test/deploy.test.ts` runs `scripts/deploy.ts` against a local remote to prove it installs the newest stable tag once.
