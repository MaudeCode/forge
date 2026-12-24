import { stableRequestId, TicketNotFound, type FeedbackOutcome, type Ticket } from './tracker.ts';
import type { Inbox, TriageTracker, TriageStore } from './triage.ts';

// An update receipt proves which report revision committed our decision. Replaying the
// same PATCH closes the crash window before that receipt reaches the local store.
type Patch = { version: number; changes: Record<string, unknown>; requestId: string };
export type Decision = { outcome?: FeedbackOutcome; candidate?: { targetId: string; relationId: string } };
type Handoff = Decision & { destination: string; version: number; patch?: Patch; previous?: Handoff; delivered?: boolean; remove?: string; failed?: boolean; retryAfter?: number };
export type Confirmation = { version: number; targetId: string };
const key = (t: Ticket) => `feedback:${t.projectId}:${t.id}`;
const noteKey = (t: Ticket) => `matchNote:${t.projectId}:${t.id}`;
const matchKey = (t: Ticket) => `feedbackMatch:${t.projectId}:${t.id}`;
// A ticket a promotion or a confirmed duplicate links a report to: the people following that report hear when it ships.
// Pending handoffs count too, since they publish on recovery.
export const feedbackTarget = (store: { values(prefix: string): string[] }, ticketId: string) =>
  store.values('feedback:').some(value => { const outcome = (JSON.parse(value || 'null') as Handoff | null)?.outcome; return !!outcome && 'targetId' in outcome && outcome.targetId === ticketId; });
/** A report's own promotion or confirmed duplicate, with the ticket it links to. */
export const reportLink = (store: TriageStore, report: Ticket) => { const outcome = load(store, report)?.outcome; return outcome && 'targetId' in outcome ? outcome : null; };
export const linkedTicket = (store: TriageStore, report: Ticket) => reportLink(store, report)?.targetId ?? null;
/**
 * A confirmed match whose comment is not on its ticket yet. `version` is the report revision that confirmed it, so each
 * confirmation has one comment. Triage keeps its reviews' results here too.
 */
export type MatchNote = { targetId: string; version: number };
export const matchNote = <T extends MatchNote>(store: TriageStore, ticket: Ticket) => JSON.parse(store.get(noteKey(ticket)) || 'null') as T | null;
export const saveMatchNote = (store: TriageStore, ticket: Ticket, note: MatchNote | null) => store.set(noteKey(ticket), note ? JSON.stringify(note) : '');
export const match = (store: TriageStore, ticket: Ticket) =>
  JSON.parse(store.get(matchKey(ticket)) || 'null') as (Confirmation & { relationId: string }) | null;
const receiptVersion = (receipt: unknown) => receipt && typeof receipt === 'object' && 'version' in receipt && typeof receipt.version === 'number' ? receipt.version : undefined;
const conflict = (error: unknown) => error instanceof Error && 'code' in error && ['version_conflict', 'idempotency_conflict'].includes(String(error.code));
const load = (store: TriageStore, ticket: Ticket) => JSON.parse(store.get(key(ticket)) || 'null') as Handoff | null;
const save = (store: TriageStore, ticket: Ticket, pending: Handoff | null) => store.set(key(ticket), pending ? JSON.stringify(pending) : '');
const locked = <T>(store: TriageStore, ticket: Ticket, work: () => Promise<T>) =>
  store.exclusive ? store.exclusive([key(ticket)], work) : work();

async function deliver(store: TriageStore, tracker: TriageTracker, ticket: Ticket, pending: Handoff) {
  const { projectId, id } = ticket, { version, outcome } = pending;
  if (outcome === undefined) return;
  try {
    if (pending.remove && tracker.removeRelation) {
      try { await tracker.removeRelation(projectId, pending.remove, stableRequestId(`reject:${id}:${pending.remove}`)); }
      catch (error) { if (!(error instanceof TicketNotFound)) throw error; }
      if (match(store, ticket)?.relationId === pending.remove) store.set(matchKey(ticket), '');
      delete pending.remove;
      save(store, ticket, pending);
    }
    const requestId = stableRequestId(`feedback:${projectId}:${id}:${version}:${JSON.stringify(outcome)}`);
    const written = await tracker.setFeedbackOutcome!(projectId, id, version, outcome, requestId);
    // Keep just enough state to clear a published link if the report reopens.
    save(store, ticket, outcome && 'targetId' in outcome ? { destination: pending.destination, outcome, version: written, delivered: true } : null);
  } catch (error) {
    // Never advance a failed decision to a later report version. The optional
    // endpoint has its own failures and must not hold an inbox or rerun a model.
    if (conflict(error) || error instanceof Error && 'code' in error && error.code === 'invalid_relation') {
      save(store, ticket, null);
      store.record?.('triage.feedback', 'Stale feedback decision discarded');
      return;
    }
    if (!pending.failed) store.record?.('triage.feedback', 'Feedback delivery pending');
    // A missing route or permission should not hit an older server on every pass.
    const unavailable = error instanceof TicketNotFound || error instanceof Error && 'status' in error && [401, 403, 404, 405].includes(Number(error.status));
    save(store, ticket, { ...pending, failed: true, retryAfter: unavailable ? Date.now() + 3_600_000 : undefined });
  }
}

async function commit(store: TriageStore, tracker: TriageTracker, ticket: Ticket, pending: Handoff) {
  const patch = pending.patch!;
  let receipt;
  try { receipt = await tracker.updateTicket(ticket.projectId, ticket.id, patch.version, patch.changes, patch.requestId); }
  catch (error) {
    if (conflict(error) || error instanceof TicketNotFound || error instanceof Error && 'status' in error && [400, 401, 403, 404].includes(Number(error.status)))
      save(store, ticket, pending.previous ?? null);
    throw error;
  }
  const version = receiptVersion(receipt);
  if (!version) throw new Error('Missing report update version');
  // Suggestions need the update receipt even though they publish nothing.
  // Keep the handoff until the match is durable, including across a restart.
  if (pending.candidate) store.set(matchKey(ticket), JSON.stringify({ version, ...pending.candidate }));
  if (pending.outcome === undefined) {
    save(store, ticket, null);
    return receipt;
  }
  // Every confirmation commits here, whoever made it, so its comment is owed from this point. Any other decision owes none.
  saveMatchNote(store, ticket, pending.outcome?.disposition === 'confirmed_duplicate' ? { targetId: pending.outcome.targetId, version } : null);
  pending.version = version;
  delete pending.patch;
  delete pending.previous;
  save(store, ticket, pending);
  await deliver(store, tracker, ticket, pending);
  return receipt;
}

export function writeDecision(store: TriageStore, tracker: TriageTracker, target: Inbox, ticket: Ticket, patch: Patch, decision: Decision) {
  if (!target.inbox.feedbackOutcomes || !tracker.setFeedbackOutcome)
    return tracker.updateTicket(ticket.projectId, ticket.id, patch.version, patch.changes, patch.requestId);
  return locked(store, ticket, async () => {
    // Never let a failed second action erase a committed decision, including
    // when the scheduler was interrupted before the first response arrived.
    const earlier = load(store, ticket);
    if (earlier?.patch && earlier.destination === target.project.trackerProjectId) await commit(store, tracker, ticket, earlier);
    const pending: Handoff = { previous: load(store, ticket) ?? undefined, destination: target.project.trackerProjectId, version: patch.version, patch, ...decision,
      remove: decision.outcome === null ? match(store, ticket)?.relationId : undefined };
    save(store, ticket, pending);
    return commit(store, tracker, ticket, pending);
  });
}

// Closed reports never enter the model queue. Include them here even when triage is paused.
export async function recoverFeedback(store: TriageStore, tracker: TriageTracker, target: Inbox, tickets: Ticket[]) {
  if (!target.inbox.feedbackOutcomes || !tracker.setFeedbackOutcome) return;
  for (const ticket of tickets) {
    if (ticket.archived) continue;
    const saved = load(store, ticket);
    if (!saved || saved.delivered && (ticket.version! <= saved.version || ['done', 'cancelled'].includes(ticket.status))) continue;
    await locked(store, ticket, async () => {
      const pending = load(store, ticket);
      if (!pending || pending.destination !== target.project.trackerProjectId || (pending.retryAfter ?? 0) > Date.now()) return;
      try {
        if (pending.patch) { await commit(store, tracker, ticket, pending); return; }
        if (!pending.delivered) { await deliver(store, tracker, ticket, pending); return; }
        if (ticket.version! <= pending.version || ['done', 'cancelled'].includes(ticket.status)) return;
        const fresh = await tracker.task(ticket.id, ticket.projectId);
        if (fresh.archived || !fresh.version || ['done', 'cancelled'].includes(fresh.status)) return;
        const clear = { destination: pending.destination, version: fresh.version, outcome: null };
        save(store, ticket, clear);
        await deliver(store, tracker, ticket, clear);
      } catch { store.record?.('triage.feedback', 'Feedback recovery pending'); }
    });
  }
}
