import { stableRequestId, TicketNotFound, type FeedbackOutcome, type Ticket, type Tracker } from './tracker.ts';
import type { Inbox, TriageTracker, TriageStore } from './triage.ts';

// An update receipt proves which report revision committed our decision. Replaying the
// same PATCH closes the crash window before that receipt reaches the local store.
type Patch = { version: number; changes: Record<string, unknown>; requestId: string };
/** Who made a decision. One saved without it is the owner's: Forge confirmed nothing by itself before. */
export type Decider = 'owner' | 'forge';
export type Decision = { outcome?: FeedbackOutcome; candidate?: { targetId: string; relationId: string }; by?: Decider };
// `refused` is the code of Kanvil's final refusal to link a report: the report still has to go back to the owner.
type Handoff = Decision & { destination: string; version: number; patch?: Patch; previous?: Handoff; delivered?: boolean; remove?: string; failed?: boolean; retryAfter?: number; refused?: string };
export type Confirmation = { version: number; targetId: string };
/** Whether Forge may confirm a match by itself. `texts` names the report and ticket texts the answer is about; an answer without it stands until the report is triaged again. */
export type MatchCheck = { texts?: string; same: boolean; reason: string };
export type Match = Confirmation & { relationId: string; check?: MatchCheck };
const CLOSED = ['done', 'cancelled'];
const key = (t: Ticket) => `feedback:${t.projectId}:${t.id}`;
const noteKey = (t: Ticket) => `matchNote:${t.projectId}:${t.id}`;
const matchKey = (t: Ticket) => `feedbackMatch:${t.projectId}:${t.id}`;
const linkOf = (handoff: Handoff | null | undefined) => handoff?.outcome && 'targetId' in handoff.outcome ? { ...handoff.outcome, by: handoff.by ?? 'owner' as const } : null;
/**
 * Whether a promotion or a confirmed duplicate links a report to this ticket, or to one merged into it through `duplicate`
 * relations: the people following that report hear when it ships. Pending handoffs count too, since they publish on recovery.
 */
export async function feedbackTarget(store: { values(prefix: string): string[] }, tracker: Pick<Tracker, 'duplicatesOf'>, projectId: string, ticketId: string) {
  const targets = new Set(store.values('feedback:').flatMap(value => linkOf(JSON.parse(value || 'null') as Handoff | null)?.targetId ?? []));
  if (!targets.size) return false;
  // A Set visits what is added while it is walked, each ticket once, so a chain is followed to its end and a loop stops.
  const merged = new Set([ticketId]);
  for (const id of merged) {
    if (targets.has(id)) return true;
    for (const duplicate of await tracker.duplicatesOf?.(projectId, id) ?? []) merged.add(duplicate);
  }
  return false;
}
/** A report's own promotion or confirmed duplicate, with the ticket it links to and who decided it; none once Kanvil refused it. */
export const reportLink = (store: TriageStore, report: Ticket) => { const handoff = load(store, report); return handoff?.refused ? null : linkOf(handoff); };
export const linkedTicket = (store: TriageStore, report: Ticket) => reportLink(store, report)?.targetId ?? null;
/**
 * A confirmed match whose comment is not on its ticket yet, or with `withdraw` an ended one whose comment may still be
 * there. `version` is the report revision that decided it, so each confirmation has one comment. Triage keeps its
 * reviews' results here too.
 */
export type MatchNote = { targetId: string; version: number; withdraw?: true };
export const matchNote = <T extends MatchNote>(store: TriageStore, ticket: Ticket) => JSON.parse(store.get(noteKey(ticket)) || 'null') as T | null;
export const saveMatchNote = (store: TriageStore, ticket: Ticket, note: MatchNote | null) => note ? store.set(noteKey(ticket), JSON.stringify(note)) : store.delete(noteKey(ticket));
export const match = (store: TriageStore, ticket: Ticket) =>
  JSON.parse(store.get(matchKey(ticket)) || 'null') as Match | null;
export const saveMatch = (store: TriageStore, ticket: Ticket, found: Match) => store.set(matchKey(ticket), JSON.stringify(found));
const receiptVersion = (receipt: unknown) => receipt && typeof receipt === 'object' && 'version' in receipt && typeof receipt.version === 'number' ? receipt.version : undefined;
const conflict = (error: unknown) => error instanceof Error && 'code' in error && ['version_conflict', 'idempotency_conflict'].includes(String(error.code));
const load = (store: TriageStore, ticket: Ticket) => JSON.parse(store.get(key(ticket)) || 'null') as Handoff | null;
const save = (store: TriageStore, ticket: Ticket, pending: Handoff | null) => pending ? store.set(key(ticket), JSON.stringify(pending)) : store.delete(key(ticket));
const locked = <T>(store: TriageStore, ticket: Ticket, work: () => Promise<T>) =>
  store.exclusive ? store.exclusive([key(ticket)], work) : work();

/** A confirmed match owes its ticket a comment; the end of one owes that comment's removal. */
function oweNote(store: TriageStore, ticket: Ticket, version: number, outcome: FeedbackOutcome, ended: Handoff | null | undefined) {
  const link = linkOf(ended), earlier = link?.disposition === 'confirmed_duplicate' ? link.targetId : matchNote(store, ticket)?.targetId;
  saveMatchNote(store, ticket, outcome?.disposition === 'confirmed_duplicate' ? { targetId: outcome.targetId, version } : earlier ? { targetId: earlier, version, withdraw: true } : null);
}

/**
 * Reopens a report whose link Kanvil finally refused and offers it to the owner as the duplicate it was. The refusal is
 * already saved, so an interruption repeats this and finds the report open.
 */
async function giveBack(store: TriageStore, tracker: TriageTracker, target: Inbox, ticket: Ticket, pending: Handoff) {
  const link = linkOf(pending)!, reason = `Kanvil refused the link to its ticket (${pending.refused}), so nobody following it was told`;
  const fresh = await tracker.task(ticket.id, ticket.projectId);
  if (fresh.archived) { save(store, ticket, null); return; }
  let version = fresh.version!;
  if (CLOSED.includes(fresh.status)) {
    const labels = (fresh.labels ?? []).map(l => l.name).filter(name => name !== 'promoted' && !name.startsWith('verdict:'));
    version = receiptVersion(await tracker.updateTicket(ticket.projectId, ticket.id, version, { status: 'todo', labels: [...labels, 'verdict:duplicate'] }, stableRequestId(`refused:${ticket.id}:${version}`))) ?? version;
  }
  saveMatch(store, ticket, { relationId: '', ...match(store, ticket), targetId: link.targetId, version, check: { same: false, reason } });
  oweNote(store, ticket, version, null, pending);
  save(store, ticket, null);
  store.record?.('triage', `${ticket.key} not linked to its ticket: ${reason}`, { ticket: ticket.key, outcome: 'unconfirmed', reason, ticketId: ticket.id, inboxId: ticket.projectId, projectId: target.project.trackerProjectId, project: target.project.name });
}

async function deliver(store: TriageStore, tracker: TriageTracker, target: Inbox, ticket: Ticket, pending: Handoff) {
  const { projectId, id } = ticket, { version, outcome } = pending;
  if (outcome === undefined) return;
  try {
    if (pending.remove && tracker.removeRelation) {
      try { await tracker.removeRelation(projectId, pending.remove, stableRequestId(`reject:${id}:${pending.remove}`)); }
      catch (error) { if (!(error instanceof TicketNotFound)) throw error; }
      if (match(store, ticket)?.relationId === pending.remove) store.delete(matchKey(ticket));
      delete pending.remove;
      save(store, ticket, pending);
    }
    const requestId = stableRequestId(`feedback:${projectId}:${id}:${version}:${JSON.stringify(outcome)}`);
    const written = await tracker.setFeedbackOutcome!(projectId, id, version, outcome, requestId);
    // Keep just enough state to clear a published link if the report reopens.
    save(store, ticket, outcome && 'targetId' in outcome ? { destination: pending.destination, outcome, by: pending.by, version: written, delivered: true } : null);
  } catch (error) {
    // Never advance a failed decision to a later report version. The optional
    // endpoint has its own failures and must not hold an inbox or rerun a model.
    if (error instanceof Error && 'status' in error && [400, 409, 422].includes(Number(error.status))) {
      if (!linkOf(pending)) {
        save(store, ticket, null);
        store.record?.('triage.feedback', 'Stale feedback decision discarded');
        return;
      }
      // The report is closed and nobody was told, so the owner gets it back.
      const refused = { ...pending, refused: 'code' in error ? String(error.code) : `HTTP ${error.status}` };
      save(store, ticket, refused);
      await giveBack(store, tracker, target, ticket, refused).catch(() => store.record?.('triage.feedback', 'Reopening a report Kanvil refused to link is pending'));
      return;
    }
    if (!pending.failed) store.record?.('triage.feedback', 'Feedback delivery pending');
    // A missing route or permission should not hit an older server on every pass.
    const unavailable = error instanceof TicketNotFound || error instanceof Error && 'status' in error && [401, 403, 404, 405].includes(Number(error.status));
    save(store, ticket, { ...pending, failed: true, retryAfter: unavailable ? Date.now() + 3_600_000 : undefined });
  }
}

async function commit(store: TriageStore, tracker: TriageTracker, target: Inbox, ticket: Ticket, pending: Handoff) {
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
  if (pending.candidate) saveMatch(store, ticket, { version, ...pending.candidate });
  if (pending.outcome === undefined) {
    save(store, ticket, null);
    return receipt;
  }
  // Every confirmation commits here, whoever made it, so its comment is owed from this point. Any other decision ends one.
  oweNote(store, ticket, version, pending.outcome, pending.previous);
  pending.version = version;
  delete pending.patch;
  delete pending.previous;
  save(store, ticket, pending);
  await deliver(store, tracker, target, ticket, pending);
  return receipt;
}

export function writeDecision(store: TriageStore, tracker: TriageTracker, target: Inbox, ticket: Ticket, patch: Patch, decision: Decision) {
  if (!target.inbox.feedbackOutcomes || !tracker.setFeedbackOutcome)
    return tracker.updateTicket(ticket.projectId, ticket.id, patch.version, patch.changes, patch.requestId);
  return locked(store, ticket, async () => {
    // Never let a failed second action erase a committed decision, including
    // when the scheduler was interrupted before the first response arrived.
    const earlier = load(store, ticket);
    if (earlier?.patch && earlier.destination === target.project.trackerProjectId) await commit(store, tracker, target, ticket, earlier);
    const pending: Handoff = { previous: load(store, ticket) ?? undefined, destination: target.project.trackerProjectId, version: patch.version, patch, ...decision,
      remove: decision.outcome === null ? match(store, ticket)?.relationId : undefined };
    save(store, ticket, pending);
    return commit(store, tracker, target, ticket, pending);
  });
}

// Closed reports never enter the model queue. Include them here even when triage is paused.
export async function recoverFeedback(store: TriageStore, tracker: TriageTracker, target: Inbox, tickets: Ticket[]) {
  if (!target.inbox.feedbackOutcomes || !tracker.setFeedbackOutcome) return;
  for (const ticket of tickets) {
    if (ticket.archived) continue;
    const saved = load(store, ticket);
    if (!saved || saved.delivered && (ticket.version! <= saved.version || CLOSED.includes(ticket.status))) continue;
    await locked(store, ticket, async () => {
      const pending = load(store, ticket);
      if (!pending || pending.destination !== target.project.trackerProjectId || (pending.retryAfter ?? 0) > Date.now()) return;
      try {
        if (pending.patch) { await commit(store, tracker, target, ticket, pending); return; }
        if (pending.refused) { await giveBack(store, tracker, target, ticket, pending); return; }
        if (!pending.delivered) { await deliver(store, tracker, target, ticket, pending); return; }
        if (ticket.version! <= pending.version || CLOSED.includes(ticket.status)) return;
        const fresh = await tracker.task(ticket.id, ticket.projectId);
        if (fresh.archived || !fresh.version || CLOSED.includes(fresh.status)) return;
        const clear = { destination: pending.destination, version: fresh.version, outcome: null };
        // Someone reopened the report by hand, so Forge does not confirm its match again.
        const found = match(store, ticket);
        if (found && linkOf(pending)?.disposition === 'confirmed_duplicate') saveMatch(store, ticket, { ...found, check: { same: false, reason: 'the report was reopened after its match was confirmed' } });
        oweNote(store, ticket, fresh.version, null, pending);
        save(store, ticket, clear);
        await deliver(store, tracker, target, ticket, clear);
      } catch { store.record?.('triage.feedback', 'Feedback recovery pending'); }
    });
  }
}
