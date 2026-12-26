# Triage and ticket intake internals

How Forge reads untrusted inbox reports and collects the tickets that T3 sessions create. [Configuration](configuration.md#inbox-triage) covers setup, promotion and the owner's decisions, and [SECURITY.md](../SECURITY.md#inbox-triage) the trust boundary.

## Inbox triage

| File | Responsibility |
| --- | --- |
| `src/triage.ts` | Public exports, snapshots, the triage pass, admission, projections and owner decisions |
| `src/triage-lint.ts` | Prose checks, repository reference verification and the promotion gate |
| `src/triage-repro.ts` | Reproduction URLs, DNS and registration checks, and isolated URL review |
| `src/triage-promote.ts` | Backfill, ticket and comment safety review, ticket creation and readback |
| `src/triage-matches.ts` | Match comments, interrupted writes and automatic confirmation |
| `src/triage-report.ts` | Report text and labels, saved plans and versioned tracker writes |
| `src/triage-review.ts` | Admission and no-tools runs shared by URL, ticket, comment and match reviews |
| `src/triage-sandbox.ts` | The only place that starts a provider CLI on report text, and its sandbox canary |
| `src/triage-feedback.ts` | Matches, confirmations and the feedback each one publishes |
| `src/triage-releases.ts` | Which version a finished ticket shipped in |

Triage starts the Claude, Codex or Antigravity CLI directly instead of a T3 thread. `admitTriage` tries the providers in `triage.providers` order (all three by default), each with its first configured model, and takes the first one with enough allowance and a passing sandbox canary. The promotion safety review goes through the same admission.

Forge sends each prompt over standard input so report text and private ticket details stay out of process arguments. Antigravity receives one `user` event followed by end of input. Forge reads structured output and denied actions from the final successful `result` event and checks the entire stream for leaked canary markers.

### Shared triage reads

Forge dates release notes with one topological walk over stable tags and recorded rebuilds. The earliest version reaching a commit wins, with the tag before a rebuild of the same version. Release dates and repository path references each retain the 16 most recently used checkout and commit pairs. A tag or rebuild can change without a new branch tip, so Forge refreshes release dates after 60 seconds. It checks prose-specific symbols against the requested commit.

Concurrent domain checks share one download of the IANA RDAP registry index. The parsed index expires after 24 hours. Each site still gets fresh DNS and registration checks. Failed reads can be retried immediately.

### Checking model text

Proposal and match-comment lint rejects combining marks left after NFKC normalization. Ordinary accents that compose into Latin letters pass. The copy check also decomposes letters and removes marks on both sides before comparing words. Network lint checks IPv6, short local IPv4 addresses and hosts written with a bracketed or spelled-out dot. It allows clock times, tagged versions and durations such as `10.1s`.

Summaries and match comments share a plain-text renderer. Removing markup can reveal another link, image, fence or URL scheme, so stripping repeats until the text stops changing. If ten passes still change it, spaces replace the remaining delimiters.

### Open reports

`openReports` keeps active triage and promotion workers under In progress while their inbox projection is refreshing or disconnected. Only the pass-owned active list supplies these fallback rows; settled workers leave it. A fresh projection, including an empty inbox or a report closed, archived, moved or relabelled during the run, remains authoritative. This display fallback does not relax the fresh-projection requirements for scheduling or snapshot export. The existing open-report owner test in `test/triage-promotion.test.ts` covers refresh, concurrent siblings, separate inboxes, recovery and authoritative removal.

After Forge releases a verified delivery ticket, a concurrent edit to the open inbox report no longer prevents Forge from marking it promoted and publishing the link. Other promotion outcomes still require the same report text on retry.

When the owner takes back a confirmed duplicate, Forge checks the current report before reopening it and again if the write conflicts. The report must still be closed, carry the inbox label, belong to the same inbox, and retain its confirmed match. Archived reports stay closed.

### Triage tests

`test/triage-fixture.ts` holds the synthetic inboxes, tracker, checkout and model CLI. Each area has its own file, so they run side by side:

| File | Owns |
| --- | --- |
| `test/triage.test.ts` | Configuration, the queue, admission, quota and the pass itself |
| `test/triage-sandbox.test.ts` | What a run is given, how its output is checked, and the provider CLIs |
| `test/triage-promotion.test.ts` | Open report stages, owner decisions, source follow-ups, promotion and its limits |
| `test/triage-lint.test.ts` | The promotion gate and each lint rule |
| `test/triage-writes.test.ts` | Version conflicts, stale reads and a tracker that refuses writes |
| `test/triage-repro-urls.test.ts` | Reproduction URL checks and their review |
| `test/triage-feedback.test.ts` | Published feedback outcomes |
| `test/triage-matches.test.ts`, `test/triage-match-comments.test.ts`, `test/triage-match-checks.test.ts` | Matches to existing tickets, what a match adds to its ticket, and the second check that confirms one |

Triage tests use two inboxes feeding two projects with different scope allowlists, a fake `claude` executable that records its argv, environment, working directory, and snapshot and answers the no-tools safety review separately, a fake git remote, and a fake Kanvil client with seeded projections that applies writes and records created tickets; they never run a live model. Promotion tests cover the gate, each lint rule, the daily limit across two inboxes, idempotent creation, readback, backfill, and reproduction URLs: each fixed check reason against DNS and RDAP stubs, an established site passing them with no owner list, and the URL review, which never receives the report text.

Match comment tests cover the rendered comment, an interruption on either side of it, and an instruction hidden in each part of a report. The same triage fixture uses deferred Kanvil writes to prove three overlapping runs, immediate slot refill, active-sibling status, serial quota admission, refusal, cancellation and failure draining without timing thresholds. Source reviews share an in-flight Git fetch for the same repository and branch, then archive its immutable commit into separate snapshots. Promotion stays ordered, including its safety review, so daily counters and oldest-first creation keep one owner.

The admission owner test also proves outstanding quota headroom and completion freshness; the worker and promotion owner tests verify that settlement releases the corresponding reservation on every exit. The shared model quota evaluator applies triage headroom to base and model-specific windows, including retained readings.

Serve the repository root, open `/test/browser/triage.html`, and run `await triageTests.run()`, `ready()`, `inbox()`, `matches()` and `triageNow()` at 360, 382, 385, 594, 669, 951 and 1280 px wide, with touch input at 951 and below, and `phoneHeader()` at the same widths up to 951. `ready()` checks that the outcome tags of the Reports view's promoted rows line up with each other and that each directly follows its row's ticket key.

`matches()` (set up for screenshots by `showMatches()`) checks a report that waits for another one, a match the owner decides, one Forge still checks and one it did not confirm, and the Matched tickets section: every report link sits inside its row and opens its report, names who confirmed it and can be undone, and a search for a report finds its ticket.

`test/browser/runs-regressions.mjs` calls `run()` and `matches()` in Chromium and WebKit at 1280, 390 and 669 px wide. `run()` runs `checkTimesFollowClock` on an inbox line and `ready()` on a promoted row. `run()` checks that every open report sits in one list by stage (Needs you, In progress, History) and, through `ready()`, the Queue's Reports view of promoted and directly labelled tickets with its count, start path, search, filters and selection, including a report older than the recent results, and that Triage again and the confirmed Close post the owner's decision, with the override only while the page's Quota reserve chip, the one start override Sources shows, is selected.

`test/triage-promotion.test.ts` owns the stage of each open report and the two writes. `feedback()` (set up for screenshots by `showFeedback()`) checks, with confirmed feedback, that a spam verdict offers only Confirm spam and Not spam, that Not spam posts a retry and Confirm spam a close with `no_action`, and that a plain Close keeps its button disabled until a reason is picked and posts that reason; `test/triage-promotion.test.ts` owns what each decision writes and `test/triage-feedback.test.ts` what it publishes.

`inbox()` checks the Queue's Inbox view: only `working` reports, the running one first and then oldest, each with its state, a disabled Run on the running report, and Run posting `run` for that report without the page's override; `queueTests.queueViews()` checks that the Inbox tab keeps the Queue's filter and sort in its address.

`triageNow()` checks that Triage now sits beside the cog on the Inboxes line, is disabled while a report is triaging or none is waiting, stays available while triage is paused, asks the scheduler for one pass, is enabled by a report that waits to be promoted, and that a report waiting for triage or promotion shows a `waiting` reason from `status.triageDecision`: its own, or the one marked `admission`, which stopped the pass and so holds every report still waiting. `FactoryService.triage` forces the next pass when a forced pass leaves an actionable report, so Triage now reaches promotion past the same pause and reserve.

`test/triage.test.ts` owns the forced admission, and `test/triage-promotion.test.ts` the one-shot `triage-run` pass through the service, a `triage-run TICKET_ID` pass that runs that report alone past the daily promotion limit, and a report decision that is forced only with `--override-limits`.

## Session ticket collection

Session tickets come first from the session's own tool calls: every Kanvil MCP `create_ticket` or `duplicate_ticket` call that has not failed is a reference, whatever the session later writes about it. T3 history omits tool output, so confirmation reads the full item through the `orchestration.getTurnItem` RPC and takes the created ticket ID from its result (Codex returns the result object; Claude returns it as JSON text in `content`). Older history pages are read with `view=activity` so tool calls are included. A call still running when its page is scanned stays pending and is read again after the usual wait without reporting an error; one that ends failed, cancelled or interrupted is dropped.

An output without a ticket ID drops the reference; a failed read retries with the usual backoff. Message parsing below remains secondary evidence for tickets created another way.

Creation reports may announce a completed ticket batch, then list its tickets under Markdown section headings or in a Markdown table. The announcement only needs the creation verb and a ticket noun somewhere in the same affirmed sentence, so compound verbs such as "Created and verified six tickets:" qualify. The parser carries that affirmative context through the associated lists and tables, resets at ordinary prose or existing/related/next sections, and treats each list item independently so explanatory sentences do not suppress later entries.

A table needs a Ticket, Issue or Key column and a header separator; only that column supplies references, so descriptive cells can mention existing tickets without collecting them. Explicit ranges and line-ending same-project numeric shorthand expand to at most 200 keys per expression. Future intent, negations, quoted/code content, illustrative tables without a creation introduction and unrelated mentions remain excluded; tracker workspace and creation-time checks still confirm every candidate.

`SessionThread.reportVersion` versions durable parser progress. A legacy eligible thread is walked again through the existing bounded cursor/backfill pipeline even when its timestamp is unchanged. The version and partial cursor survive failures and restarts; pending lookup retries, stored provenance, dismissal and consumption markers remain intact. No live database edits or dispatch replay are needed. `test/session-tickets.test.ts` covers sectioned/ranged reports, negative grammar, legacy recovery, failed pages, restart, idempotence and recovery into the status read while automation is paused.

Markdown headings form their own parser blocks even when their list immediately follows without a blank line. An affirmative batch introduction therefore carries through a foundation list and subsequent creation tables. Existing, related, example and not-filed sections still terminate that context.

Historical tracker task links keep their legacy ID as a separate reference kind. Confirmation uses the same explicit import provenance parser as state migration, matching source IDs or unambiguous source keys from workspace-scoped project snapshots and checking the original creation timestamp against the session/report lifetime. Native import timestamps and reused current numbers are not creation evidence. Key lookups read only the project matching the prefix. On a miss, an exact source-footer search in that workspace can recover a moved import without loading other projects. A legacy task ID without a key still requires a workspace search. Snapshot reads are shared within the batch, invalidated by tracker revision changes, and respect its cancellation scope; malformed, ambiguous or unavailable provenance stays pending with backoff.

Recovered rows keep native identity/status and original creation time, so completed tickets remain hidden. Migration preserves the parser version actually used rather than certifying old history as newly parsed.

Tracker key confirmation reads Kanvil's native project ticket endpoint; unscoped references resolve through `/api/v1/tickets/resolve`. Only HTTP 404 with the stable `not_found` code retires a missing creation reference. Other failures retain the reference for retry. Session-ticket metadata is invalidated immediately by Kanvil events, while conversation collection retains its bounded batches and durable provenance. Initial confirmation and ordinary refresh share revision-guarded publication so a concurrent event cannot be overwritten. Refresh resolves stable ticket IDs and updates current project, key and number together after a move, checking the workspace-scoped catalog before publication.

The shared tracker client distinguishes native `404 not_found` on task reads from other failures. Candidate confirmation discards those missing references for keys and task links. Refresh hides missing tickets and tickets whose project is absent from the active workspace catalog, including archived projects, without reporting a collection failure. It retains their history and last successful reading and retries with backoff so restored access or project membership can recover them. Streams and snapshots skip projects absent from that catalog; their ticket refresh bypasses cached metadata.

Plain not-found text, malformed errors, authentication failures and outages remain retryable failures and preserve the last list. The page names the failed operation and cause rather than marking the whole list stale; the notification timestamp says Last failure because repeated failures replace the saved timestamp.

After every ordinary pass the service queues one background batch of `collectSessionTickets` (`src/session-tickets.ts`) behind any pending command, and queues another while the batch reports more work. With live feeds the collector skips a drained batch until the shell, tracker reading, configuration or stored session inputs change, or a retry, catalog or ticket refresh comes due. Only a history read, reference lookup, ticket refresh or changed error updates `sessionTickets:at`.

A batch lists every top-level session T3 exposes (`T3.sessions`: settled and archived included, subagent and deleted threads excluded), reads changed sessions with `T3.conversation` (the bounded window, then older history pages by cursor, with items inherited from a forked thread dropped), confirms pending references with the tracker, refreshes listed tickets and marks consumed ones.

Changed sessions and pending confirmations are processed newest-update first so recent reports precede historical replay. Both queues share the same comparator, including the timestamp of unfinished backfill. Each step is bounded (eight page reads, ten lookups, ten refreshes) so foreground commands never wait long. The first collection builds an index of session progress and unconsumed tickets. Each later batch reads only rows changed since its previous position. SQLite triggers keep one latest position per identity in `session_changes`, including deletion markers and changes from other connections.

Confirmation, refresh and consumption check current rows after waits. The collector, Session tickets and triage reuse the first launch for each ticket until the launch revision changes. A persistent T3 client answers `T3.sessions` from the shell it already validated; the one-shot client parses the shell it fetches.

Origin classification is stored as `upstreamReview` in the existing session scan record. Old records without a classification revisit their history through the same bounded backfill, even when the last-seen ordinal is already known. New candidate confirmation waits until the source is classified as ordinary. Existing rows and provenance survive unknown or failed reads; a confirmed review source is excluded by the shared projection rule. A missing continuation cursor is a retryable read failure, not proof of an ordinary origin.

Progress lives in the `session_threads` table: a session's `lastOrdinal` is the newest turn item processed, and an unfinished `backfill` holds the cursor of the next older page. A page's references are saved together with the cursor that follows it, so an interrupted read repeats the same page and never skips one; a failed read leaves the session's progress untouched and sets a five-minute retry deadline, so an outage neither loops on the same sessions nor starves the ones behind them. The first scan of a session walks history to its beginning; a later scan reads the window and, when the window no longer reaches `lastOrdinal`, walks back until it does. Unchanged sessions are not read.

A reference becomes a row in `session_tickets` only when the tracker returns the task in the configured workspace and the task's `createdAt` falls between the session's start and the report, so a ticket that is merely mentioned, or that predates the session, is not listed. A reference whose project the cached catalog does not know triggers one fresh catalog read per batch before it is dropped. A native `404 not_found` retires an unconfirmed reference. Other failed lookups stay pending with a growing retry delay, at most hourly.

One task is one row whatever the number of reports; each report adds a source. Rows are refreshed from the tracker at most every five minutes. A native `404 not_found` on a saved ticket marks it missing and hides it from the actionable list without deleting its metadata or provenance. Missing rows are checked again after five minutes, including in realtime mode and after restart; a successful read restores the row with its current identity and status. Missing tickets do not fail collection. Other failed refreshes keep the old values, record the error and set the row's next read five minutes out, so an outage never loops on the same rows or starves the ones behind them.

Once a tracker step meets an outage (an HTTP 5xx, a timeout, a failed connection or a reconnecting event stream), the batch skips its remaining tracker reads and does not schedule an immediate follow-up batch, so an outage costs one failed read per batch rather than one per row. Outages are logged at once, but they join the notice only after they have lasted 15 minutes (`sessionTickets:outageSince`); a brief Kanvil restart or T3 timeout clears without the operator seeing it. Other failures join the notice at once. Failures, including a batch that cannot start because the configuration or the tracker client fails, are recorded as `sessionTickets.error` in status and never remove rows.

Its `problems` group failed steps by kind and cause, each with a plain `title` and `cause` ("Couldn't confirm 3 reported tickets", "Kanvil live updates are reconnecting"), the affected ticket keys, IDs or session titles as `subjects` (at most 20), and the tracker's own wording as `raw` when it differs. The page does not show the problems itself: it shows "This list may be out of date" with a See issues button that opens the top bar's issue list; `message` joins the problems for logs and for errors saved before `problems` existed; the notice stays throughout retry backoff while any retained ticket row, reference, or still-listed session carries an unresolved failure, and clears once a batch finds none.

Dismissal (`forge session-dismiss TASK_ID`, or the web page) sets `dismissedAt` on the row; the row remains so rescans, other sessions, refreshes and restarts cannot bring it back. A row is consumed when a Forge job for the task exists in any state other than a merely prepared or unknown dispatch, including runs started from the deck, the CLI, a chain or automation; the collector persists that as `consumed`. `writeStatus` publishes the remaining rows that are in their project's ready column (configured `readyStatuses`, else the first non-final column from the tracker), ordered by priority, project key and number, as `status.sessionTickets`.

`test/session-tickets.test.ts` covers the service path, extraction, backfill and catch-up, interrupted reads, failed lookups, dismissal, consumption and membership with synthetic sessions and tracker answers.
