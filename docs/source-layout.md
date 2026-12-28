# Source layout

What each file is responsible for, and the tests to run after changing it. The list names the tests that exercise the file most, not every test that reaches it: `scheduler.ts` re-exports its modules, so many tests import it instead of the file they check.

| File or directory | Responsibility | Tests |
| --- | --- | --- |
| `src/main.ts` | CLI entry point and process lifecycle | `test/web-live.test.ts`, `test/cli-control.test.ts` |
| `src/env.ts`, `src/names.ts` | Loading `.env` before anything else runs; Forge's folder, service, log, command, setting and token names, the check for an installation from before v0.45.0, and the retired token prefix that logs still hide | `test/names.test.ts`, `test/launchd.test.ts` |
| `src/version.ts` | The running version, from the runtime's `VERSION` file or Git | `test/version.test.ts` |
| `src/config.ts`, `src/settings.ts` | Configuration validation and edits | `test/tracker.test.ts`, `test/labels.test.ts`, `test/schedule.test.ts`, `test/docs.test.ts` |
| `src/config-migration.ts` | Legacy configuration keys shared by loading and editing | `test/tracker.test.ts`, `test/prompts.test.ts` |
| `src/migration.ts`, `src/imported-tickets.ts` | Kaneo state migration and the import footer that identifies a migrated ticket | `test/migration.test.ts` |
| `src/scheduler.ts` | Dispatch, admission checks, provider capacity and quota refresh. Also re-exports the scheduler API for existing callers | `test/scheduler.test.ts`, `test/dispatch.test.ts`, `test/chain.test.ts`, `test/backend-concurrency.test.ts`, `test/quota-refresh.test.ts` |
| `src/git-verify.ts` | Shared repository reads, commit signature, pull request and release verification, and branch evidence for duplicate detection | `test/git-verify.test.ts`, `test/reopened.test.ts`, `test/no-change.test.ts` |
| `src/watches.ts` | Ready PR gates, upstream release comparisons and confirmation identities, failed workflow watches and their status rows | `test/repair.test.ts`, `test/upstream.test.ts`, `test/pr-watch.test.ts` |
| `src/reconcile.ts` | Reconciliation of runtime runs with jobs and completion reports, phase marks, stops and dismissal | `test/reconcile.test.ts`, `test/monitor.test.ts`, `test/job-dismiss.test.ts` |
| `src/provider-auth.ts` | Provider sign-in holds, grouped notifications and bounded recovery | `test/reconcile.test.ts`, `test/cowtail.test.ts` |
| `src/inventory.ts` | Personal activity and idle deadlines, ticket eligibility, dependency checks and the Up next queue | `test/quiet-pass.test.ts`, `test/run-filters.test.ts`, `test/activity.test.ts`, `test/dependency-priority.test.ts` |
| `src/plans.ts` | Blocker chains, Epic plans, queued starts, checked and legacy ordering and overrides. The scheduler passes its dispatch functions to `createPlanRunner` so plan starts use the same admission checks | `test/chain.test.ts`, `test/backend-concurrency.test.ts`, `test/dispatch.test.ts` |
| `src/status.ts` | On-demand status fields, cached snapshots and triage projections | `test/web-live.test.ts`, `test/chain.test.ts`, `test/reopened.test.ts` |
| `src/completion.ts` | Completion reports and the evidence required to close a job or clean up its workspace | `test/no-change.test.ts`, `test/completion-report.test.ts`, `test/workspace-cleanup*.test.ts` |
| `src/log.ts` | Event logging, quiet decisions and error redaction | `test/journal.test.ts`, `test/quiet-pass.test.ts` |
| `src/service.ts`, `src/control.ts` | The long-lived scheduler, its triggers, and the control socket | `test/service.test.ts`, `test/backend-concurrency.test.ts`, `test/realtime-service.test.ts`, `test/cli-control.test.ts` |
| `src/manual-request.ts`, `src/operations.ts` | Manual requests, their recovery after a restart, and the saved request record that the web app, CLI and scheduler share | `test/read-context.test.ts`, `test/hold-answer.test.ts`, `test/service.test.ts` |
| `src/hold-answer.ts` | The owner's answer to a ticket's hold, from dialog to run | `test/hold-answer.test.ts` |
| `src/read-context.ts` | Deadlines, cancellation and phase-labelled failures for external reads | `test/read-context.test.ts`, `test/backend-concurrency.test.ts` |
| `src/models.ts`, `src/policy.ts` | Quota and eligibility decisions | `test/policy.test.ts`, `test/routing.test.ts`, `test/quota-refresh.test.ts`, `test/concurrency.test.ts` |
| `src/runtime.ts`, `src/runtimes.ts` | Agent runtime contract and the registry that selects its implementation | `test/runtime-boundary.test.ts`, `test/dispatch.test.ts` |
| `src/t3/clients.ts`, `src/t3/rpc.ts` | T3 Code client lifecycle, authentication, HTTP and RPC | `test/protocol.test.ts`, `test/native-rpc.test.ts`, `test/quota-refresh.test.ts` |
| `src/t3/shell-projection.ts`, `src/t3/run.ts` | Shell snapshots, live updates, admission revisions and mapping threads to runtime runs | `test/protocol.test.ts`, `test/quiet-pass.test.ts`, `test/monitor.test.ts` |
| `src/t3/conversation.ts` | Session, message, history and turn item reads | `test/protocol.test.ts`, `test/timeline.test.ts` |
| `src/t3/milestones.ts`, `src/t3/milestone-grant.ts` | T3 milestone integration | `test/milestones.test.ts` |
| `src/tracker.ts` | The tracker boundary: `Tracker`, its optional capabilities, and the tracker-neutral `Ticket` | `test/tracker.test.ts` |
| `src/kanvil.ts`, `src/trackers.ts` | The Kanvil tracker, and the registry that opens the configured tracker and supplies its prompt rules | `test/labels.test.ts`, `test/tracker.test.ts`, `test/triage-sandbox.test.ts` |
| `src/ticket-detail.ts` | The allowlisted ticket and Epic reads behind the side panel, `forge ticket` and `forge epic` | `test/ticket-detail.test.ts` |
| `src/github-client.ts` | Service-owned GitHub connection: open PR reads and a PR's check, status, comment and review timeline | `test/github-client.test.ts`, `test/pr-watch.test.ts` |
| `src/store.ts` | SQLite connection ownership, queries and writes | `test/store.test.ts`, `test/web-live.test.ts` |
| `src/store-types.ts` | Persisted jobs, plans, events, sessions, decisions, operations and cleanup records | Types only |
| `src/store-schema.ts` | SQLite setup, migrations, triggers and indexed expressions shared with queries | `test/store.test.ts`, `test/journal.test.ts` |
| `src/prompts.ts`, `src/codex-approval.ts` | Agent reporting and merge authorization | `test/prompts.test.ts`, `test/codex-approval.test.ts` |
| `src/workspace.ts`, `src/cleanup.ts` | Worktree inspection and removal, completed job cleanup, the cleanup catalog, reviewed target identity and operator actions | `test/cleanup*.test.ts`, `test/workspace-cleanup*.test.ts` |
| `src/session-tickets.ts` | Collection of tickets that T3 sessions report creating, and the Session tickets list | `test/session-tickets.test.ts` |
| `src/triage.ts` | Inbox snapshots, triage runs and admission, queue projections and owner decisions. See the [triage module map](triage-internals.md#inbox-triage) | `test/triage.test.ts`, `test/triage-writes.test.ts`, `test/triage-promotion.test.ts` |
| `src/triage-lint.ts`, `src/triage-repro.ts`, `src/triage-promote.ts`, `src/triage-matches.ts` | Proposal and comment checks, reproduction URL review, ticket promotion and match confirmation | `test/triage-lint.test.ts`, `test/triage-repro-urls.test.ts`, `test/triage-writes.test.ts`, `test/triage-match*.test.ts` |
| `src/triage-report.ts`, `src/triage-review.ts`, `src/triage-sandbox.ts`, `src/triage-feedback.ts`, `src/triage-releases.ts` | Shared report state and writes, review admission, sandboxed provider CLIs, feedback and release history | `test/triage-writes.test.ts`, `test/triage-sandbox.test.ts`, `test/triage-feedback.test.ts`, `test/triage-releases.test.ts` |
| `src/timeline.ts`, `src/time-report.ts` | A run's local activity, hosted CI, merge queue and hosted review intervals, and the time report built from them | `test/timeline.test.ts`, `test/time-report.test.ts` |
| `src/cowtail.ts` | Phone notifications from journal events | `test/cowtail.test.ts` |
| `src/web.ts` | HTTP server, request-scoped dashboard version, JSON routes, typed scheduler commands and CLI fallback | `test/web.test.ts`, `test/web-live.test.ts`, `test/cleanup-api.test.ts` |
| `src/web-native.ts` | [Native screen negotiation](ios-client.md#native-screen-contract), ticket panels, Runs facets, paged IDs, destination and action menus, summary and Start projections and per-surface fallback | `test/web.test.ts`, [v1 fixture](../test/fixtures/native-screen-v1.json) |
| `src/web-native-dashboard.ts` | [Live dashboard](ios-client.md#live-dashboard-preview), Now rows and badges, Control switches, capacity and Log | `test/web.test.ts`, `ios/FactoryCore/Tests/FactoryCoreTests/LiveStoreTests.swift`, `ios/HostedTests/ScreenViewTests.swift`, `ios/HostedTests/SettingsTests.swift` |
| `src/web-native-inbox.ts`, `web/components/Reports.js` | [Inbox decisions](ios-client.md#inbox-decisions), shared report choices, current matches and per-report command validation | `test/web.test.ts`, `test/browser/triage.js`, `ios/HostedTests/SettingsTests.swift` |
| `src/web-native-storage.ts` | [Native Storage](ios-client.md#worktree-inspection), inventory, check and review descriptors | `test/web.test.ts`, `test/cleanup-management.test.ts` |
| `src/web-native-runs.ts` | Incremental run history, report and timeline projections | `test/web.test.ts` |
| `src/web-native-settings.ts`, `ios/FactoryCore/Sources/FactoryCore/ScreenSettings.swift`, `ios/Factory/SettingsView.swift` | [Native settings](ios-client.md#native-settings-preview), field registry, watch editing, source and workflow status, authenticated projections and session draft | `test/web.test.ts`, `ios/FactoryCore/Tests/FactoryCoreTests/LiveStoreTests.swift`, `ios/HostedTests/SettingsTests.swift` |
| `src/web-native-queue.ts` | [Native Queue](ios-client.md#native-queue-preview), ticket and plan rows, Epic groups and detail, session and report projections, reviewed starts, pins and checked plan edits | `test/web.test.ts`, `test/chain.test.ts`, `ios/HostedTests/ScreenViewTests.swift` |
| `src/web-native-start.ts` | [Native Start](ios-client.md#native-start-preview), reviewed scope, holds, captured blocker choices and per-request results | `test/web.test.ts`, `test/hold-answer.test.ts` |
| `src/web-native-actions.ts`, `src/web-native-offers.ts` | [Native action offers](ios-client.md#confirming-a-native-action), release confirmations, target revisions, typed input and session-bound confirmation before the HTTP operation is saved | `test/web.test.ts`, `test/oidc.test.ts` |
| `src/web-auth.ts`, `src/oidc.ts` | Host and origin checks, pairing, session, lists, Controls, summary, Queue, Start, Storage, ticket and run detail discovery, OIDC, native sign-in and API tokens | `test/oidc.test.ts`, `test/web.test.ts`, `test/web-sign-in.test.ts` |
| `src/web-stream.ts` | Live snapshots, filtered deltas, shared watch, heartbeats and native subscription revisions, session checks and backpressure | `test/web-live.test.ts`, `test/web.test.ts` |
| `src/web-static.ts` | Static assets, cache headers, ETags and stylesheet versioning | `test/web.test.ts` |
| `src/mcp.ts` | Shared Forge tools and their stdio and Streamable HTTP transports | `test/mcp.test.ts` |
| `src/tokens.ts` | Forge API tokens for `/mcp`: hashes, permissions, last use and conditional owner writes | `test/mcp.test.ts` |
| `web/lib/store.js` | Public exports shared by the web app, the iPhone rail and the browser fixtures | `test/web-ui.test.ts` |
| `web/lib/state.js` | Shared signals, status snapshots and deltas, on-demand sections and run history | `test/web-ui.test.ts`, `test/web-live.test.ts` |
| `web/lib/config-draft.js` | Saved and editable settings, change counts, model options and project edits | `test/web-ui.test.ts` |
| `web/lib/operations.js` | Persisted dispatch and cleanup requests, sequential sending and recovery | `test/web-ui.test.ts` |
| `web/lib/connection.js` | Sign-in, the event stream, reconnects and fallback reads | `test/web-reconnect.test.ts`, `test/web-sign-in.test.ts` |
| `web/lib/actions.js` | API mutations and the shared busy and error handling for actions | `test/web-ui.test.ts`, `test/dashboard-parity.test.ts` |
| `web/` | Browser interface and tab restoration. `web/lib/format.js` also holds the vocabulary `src/` shares with it: providers, difficulties, priorities, ticket statuses, milestone feeds, limits, stream reasons, quota holds, hold and cleanup reason codes, close reasons, Cowtail urgencies and the ticket-key patterns. Add a value there, not in a second list | `test/web-ui.test.ts`, `test/theme-contrast.test.ts`, `test/dashboard-parity.test.ts`, `test/browser/runs-regressions.mjs` |
| `web/ui/overlay.js`, `web/components/ListFilters.js`, `web/views/Runs.js`, `web/views/TicketPanel.js`, `ios/Factory/FactoryRail.js` | [Shared divider and native rail](ios-client.md#native-navigation-preview), detail sizing, list and settings invalidation, applied addresses, cleanup queue handoff and toolbar scope | `test/browser/duo-regressions.mjs`, `ios/HostedTests/RecoveryTests.swift` |
| `web/components/` | Lists, filters, start controls, provider meters and details shared across pages. These compose `web/ui/` controls and use `web/lib/` without importing views | `test/browser/runs-regressions.mjs`, `test/browser/duo-regressions.mjs` |
| `test/browser/fixtures.mjs` | Browser lifecycles, isolated page queue, static file cache and PR failure handling | `npm run test:browser` |
| `test/browser/dashboard.mjs`, `test/browser/gestures.mjs` | [Dashboard parity](ios-client.md#dashboard-parity), workflow owners, synthetic states and native evidence | `test/dashboard-parity.test.ts`, `test/browser/runs-regressions.mjs` |
| `scripts/check-dashboard.mjs` | Registration coverage, installed capabilities, `test/parity/` receipts and native cutover | `test/dashboard-parity.test.ts` |
| `test/browser/parity.js`, `test/browser/parity.mjs` | Exercise live tabs, rail, menus, links and swipes with synthetic sessions | `test/browser/runs-regressions.mjs` |
| `ios/Factory/`, `ios/FactoryCore/`, `ios/Factory.xcodeproj` | iPhone app, link resolution, negotiated standalone tabs, split detail, session transport and legacy rollback | [Package, hosted and system tests](ios-client.md#tests), `test/web-ui.test.ts` |
| `ios/FactoryCore/Sources/FactoryCore/Screen*.swift`, `ios/Factory/ScreenView.swift`, `ios/Factory/FilterSheet.swift` | [Shared SwiftUI controls](ios-client.md#shared-swiftui-controls), bounded descriptors, drafts, selection, saved positions, accessible menus, swipes, Start and cleanup review | `ios/FactoryCore/Tests/FactoryCoreTests/ScreenTests.swift`, `ios/HostedTests/ScreenViewTests.swift`, `ios/HostedTests/RecoveryTests.swift` |
| `ios/FactoryCore/Sources/FactoryCore/Live*.swift` | [Native live state](ios-client.md#native-live-state), event and HTTP transport, session cache, history, reports, ticket and cleanup actions, inspection cancellation, stop review, serial Start requests, review confirmations, origin batch recovery and durable receipts | `ios/FactoryCore/Tests/FactoryCoreTests/LiveStoreTests.swift`, `ios/HostedTests/RecoveryTests.swift` |
| `ios/FactoryCore/Sources/FactoryCore/TokenAccess.swift`, `ios/Factory/SettingsView.swift` | Owner requests, permission forms, confirmations and one-time disclosure | `ios/FactoryCore/Tests/FactoryCoreTests/LiveStoreTests.swift`, `ios/HostedTests/SettingsTests.swift`, `test/mcp.test.ts` |
| `ios/Fixture.swift`, `ios/test-rail.py` | Loopback session, native navigation and rollback, native toolbar, ticket traversal, Start, run detail and recovery fixtures and simulator execution | `ios/HostedTests/RecoveryTests.swift`, `ios/FactoryUITests/RailNavigationTests.swift` |
| `ios/test_plan.py`, `ios/test_results.py`, `.github/ui-tests.json`, `.github/ci-suites.json`, `.github/workflows/ci.yml`, `.github/workflows/ios-verify.yml` | Selection, journey budget, execution results and CI gate | `ios/test_tooling.py`, `test/ios-ci.test.ts`, [CI](testing.md#ci) |
| `ios/ci_simulator.py`, `ios/test-rail.py`, `.github/workflows/ios-verify.yml` | Hosted Duo selection, startup and native simulator build | `ios/test_tooling.py`, [iOS CI](testing.md#ci) |
| `ios/HostedTests/Window.swift` | Mounted SwiftUI windows, toolbar activation, control lookup, visual order and local text input for hosted tests | `ios/HostedTests/SettingsTests.swift`, `ios/HostedTests/ScreenViewTests.swift`, `ios/HostedTests/RecoveryTests.swift` |
| `.github/workflows/release.yml`, `.github/workflows/testflight.yml` | Server tag dependencies and independent TestFlight dispatch | `test/ios-ci.test.ts` |
| `scripts/testflight.ts`, `ios/release-inputs` | [TestFlight](ios-client.md#independent-testflight-publication) selection, packaged input fingerprint, native CI proof and processed build receipts | `test/testflight.test.ts`, `test/version.test.ts` |
| `package.json`, `scripts/test-core.sh`, `scripts/test-pr.mjs`, `test/test-env.ts` | Core test process setup, PR failure reporting, compilation caches and synthetic configuration events | `npm test`, `test/test-env.test.ts`, `test/realtime-service.test.ts`, `test/session-tickets.test.ts` |
| `prompts/` | Prompts that ship with the code: inbox triage, CI repair and reconcile runs | `test/prompts.test.ts` |
| `scripts/`, `deploy/` | macOS installation, the source checks, vendoring, and the optional proxy launcher | `test/check-hygiene.test.ts`, `test/vendor-web.test.ts`, `test/deploy.test.ts`, `test/launchd.test.ts`, `test/names.test.ts` |

The optional LAN DNS updater lives in `scripts/update-dns.ts`, separate from scheduler configuration and lifecycle. `test/dns.test.ts` covers changing LAN addresses, offline and mid-read transitions, policy identity, failed writes, and credential transport. Its installer reuses `scripts/launchd.ts`; see [web access](web-access.md#follow-a-macs-lan-address) for the private configuration.
