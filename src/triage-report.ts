// Report text, saved decisions and versioned writes shared by triage, promotion and matches.
import { createHash } from 'node:crypto';
import type { ProviderDriver } from './config.ts';
import { stableRequestId, type Ticket } from './tracker.ts';
import { writeDecision, type Decision } from './triage-feedback.ts';
import type { Original } from './triage-releases.ts';
import type { Inbox, TriageOutput, TriageTracker, TriageStore as Store } from './triage.ts';

export type TriageProviderStatus = { provider: ProviderDriver; reason: string };
// `admission` marks a `waiting` result whose reason stopped the whole pass, so it holds every report still waiting.
export type Result = { ticket?: string; outcome: string; verdict?: string; /** A spam verdict waiting for the owner's confirmation. */ ownerConfirms?: true; duplicateOf?: string | null; reason?: string; promoted?: string; promotedId?: string; admission?: true; /** What this result leaves to do needs no tracker event, so another pass should follow. */ recheck?: true; provider?: ProviderDriver; providers?: TriageProviderStatus[] };

export const DAY_MS = 86_400_000;
export const CLOSED = ['done', 'cancelled'];
export const names = (t: Ticket) => (t.labels ?? []).map(l => l.name);
export const open = (t: Ticket, inbox: Inbox['inbox']) => t.projectId === inbox.trackerProjectId && !t.archived && !CLOSED.includes(t.status) && names(t).includes(inbox.label);
export const settledReport = (t: Ticket) => !!t.archived || CLOSED.includes(t.status);
// Promotion outcomes on the inbox ticket. `promotion-queued` waits on the inbox's daily limit; the rest are final.
export const FINAL_PROMOTION_LABELS = ['promoted', 'promotion-blocked', 'needs-owner', 'promotion-failed'], PROMOTION_LABELS = [...FINAL_PROMOTION_LABELS, 'promotion-queued'];
// The hold on a report the owner must decide; its reason follows. Clearing the report's result clears it.
export const OWNER_HOLD = 'Promotion needs the owner: ';

export const reportText = (t: Ticket) => `# ${t.key}: ${t.title}\n\n${t.description ?? ''}\n${t.acceptanceCriteria ? `\n## Requirements\n\n${t.acceptanceCriteria}\n` : ''}`;
export const reportHash = (ticket: Ticket) => createHash('sha256').update(reportText(ticket)).digest('hex');
// The owner's decision that a report becomes a ticket. It lives in the scheduler's own state, never on the tracker
// ticket, and names the report text the owner decided on, so a label or an edit by anyone else cannot grant or keep it.
export const approvalKey = (t: Ticket) => `ownerApproval:${t.id}`;
export const ownerApproved = (store: Pick<Store, 'get'>, t: Ticket) => store.get(approvalKey(t)) === reportHash(t);
// A triage result made under the approval counts only while the approval still stands, so one withdrawn mid-run lifts nothing.
export const stillApproved = (store: Pick<Store, 'get'>, t: Ticket, saved: { ownerApproved?: boolean }) => saved.ownerApproved === true && ownerApproved(store, t);

/** Stripping one token can expose another. Bound the work even for deeply nested input. */
export function plainText(text: string) {
  for (let pass = 0; pass < 10; pass++) {
    const next = text
      .replace(/```[^\n]*|~~~[^\n]*/g, '')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/!\[([^\]]*)\]\[[^\]]*\]/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1')
      .replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, '')
      .replace(/<[^>]*>/g, '').replace(/[<>]/g, '')
      .replace(/https?:\/\//gi, '');
    if (next === text) return next;
    text = next;
  }
  // Separate any remaining markup and schemes without joining the text on either side.
  return text.replace(/[\[\]<>`~:]/g, ' ');
}
export const quote = (plain: string) => plain.split('\n').map(line => `> ${line}`.trimEnd()).join('\n');
/** Plain text in a blockquote. */
export const quoteSummary = (summary: string) => quote(plainText(summary));
// Evidence links point at the target project's repository at the snapshot commit.
export type Evidence = { path: string; line: number }[];
export const evidenceLines = (evidence: Evidence, commit: string, githubRepo: string) => evidence.map(({ path, line }) =>
  `- [\`${path}:${line}\`](https://github.com/${githubRepo}/blob/${commit}/${path.split('/').map(encodeURIComponent).join('/')}#L${line})`);

// `version` is the ticket version the plan was made at; its comment and relation request IDs stay on it, so a plan
// reused after the ticket moved repeats them exactly. `report` ties the plan to the report text it judged.
export type Plan = { version: number; report?: string; output: TriageOutput; evidence: Evidence; commit: string; duplicateId: string | null; attempts?: number; validationReviewed?: boolean; ownerApproved?: boolean; provider?: ProviderDriver;
  /** The finished ticket this report was checked against again; a promoted ticket is related to it. */ original?: Original;
  /** The unsettled inbox report this one matches: nothing is written until that report has a ticket or closes. */ waitsOn?: { id: string; key: string };
  /** Why the owner decides this match; it is then never offered as a duplicate. */ ownerReason?: string };
export const APPLY_ATTEMPTS = 3;
export const failedKey = (ticket: Ticket) => `triageFailed:${ticket.id}`;
export const planKey = (t: Ticket) => `triagePlan:${t.id}`;
// The finished ticket a report's text was matched to and must be checked against. It outlives the check, so every later run
// on the same text is that check instead of a first look that would need another one.
export const recheckKey = (t: Ticket) => `triageRecheck:${t.id}`;
export const recheckMark = (store: Pick<Store, 'get'>, t: Ticket) => {
  const mark = JSON.parse(store.get(recheckKey(t)) || 'null') as { report: string; original: Original } | null;
  return mark?.report === reportHash(t) ? mark.original : undefined;
};
export const savedPlan = (store: Pick<Store, 'get'>, t: Ticket) => {
  const plan = JSON.parse(store.get(planKey(t)) || 'null') as Plan | null;
  return plan?.report === reportHash(t) ? plan : null;
};

// Stable per ticket version and step, so a retried apply is idempotent in Kanvil.
// Promotion's create, relation and comment drop the version: one inbox ticket yields one promoted ticket.
export const requestId = (ticket: Ticket, step: string, versioned = true) => stableRequestId(`t3-factory-triage:${ticket.id}:${versioned ? ticket.version : 'promotion'}:${step}`);
export const union = (...lists: string[][]) => [...new Set(lists.flat())];

export const kanvilCode = (error: unknown, code: string) => error instanceof Error && 'code' in error && error.code === code;
// The tracker refused Forge's credentials: this repeats on every write until the owner changes the key or its scope.
export const trackerRefused = (error: unknown) => error instanceof Error && (('status' in error && (error.status === 401 || error.status === 403))
  || kanvilCode(error, 'insufficient_scope') || kanvilCode(error, 'forbidden'));
// Kanvil's 409 when another write moved the ticket's version after it was read.
const versionConflict = (error: unknown) => kanvilCode(error, 'version_conflict');
/**
 * Writes `changes(ticket)` at the ticket's version. When someone wrote the ticket meanwhile, refetches it and writes
 * the same intent once more on the fresh ticket, so its labels merge with the edit. Writes nothing when the ticket
 * was closed meanwhile, since that closure is the newer decision, or, with `sameReport`, when its report text changed,
 * since the intent was judged on the old text. Only undoing a confirmed match may retry on a closed report,
 * and `still` must confirm that the match stands.
 */
export async function updateWithReconcile(tracker: TriageTracker, ticket: Ticket, step: string, changes: (ticket: Ticket) => Record<string, unknown>,
    { sameReport = true, allowClosed = false, still = () => true, decision }: {
      sameReport?: boolean; allowClosed?: boolean; still?: (fresh: Ticket) => boolean;
      decision?: { store: Store; target: Inbox; feedback: Decision };
    } = {}) {
  const write = async (current: Ticket) => {
    const patch = { version: current.version!, changes: changes(current), requestId: requestId(current, step) };
    if (decision) await writeDecision(decision.store, tracker, decision.target, current, patch, decision.feedback);
    else await tracker.updateTicket(current.projectId, current.id, patch.version, patch.changes, patch.requestId);
  };
  try { await write(ticket); }
  catch (error) {
    if (!versionConflict(error)) throw error;
    const fresh = await tracker.task(ticket.id, ticket.projectId);
    if ((!allowClosed && CLOSED.includes(fresh.status)) || !still(fresh)) return 'closed';
    if (sameReport && reportHash(fresh) !== reportHash(ticket)) return 'changed';
    await write(fresh);
  }
  return 'written';
}
type Unwritten = Exclude<Awaited<ReturnType<typeof updateWithReconcile>>, 'written'>;
// A closed report is final; a changed one waits for the next pass to triage its new text.
export const unwritten = (ticket: Ticket, state: Unwritten): Result => state === 'closed'
  ? { ticket: ticket.key, outcome: 'closed', reason: 'closed during triage' }
  : { ticket: ticket.key, outcome: 'waiting', reason: 'report changed during triage' };

/** The relation the tracker just answered with, kept so that a rejected match can remove it. */
export const candidateOf = (targetId: string, relation: unknown): Decision['candidate'] =>
  relation && typeof relation === 'object' && 'id' in relation && typeof relation.id === 'string' ? { targetId, relationId: relation.id } : undefined;

/** An inbox that agents' ordinary credentials could read must never feed a ticket: why it waits until Kanvil marks it quarantined. */
export async function unquarantined(tracker: TriageTracker, target: Inbox) {
  const inbox = await tracker.project(target.inbox.trackerProjectId);
  return inbox.quarantined ? null : `inbox ${inbox.key} is not quarantined in Kanvil, so agents could read its reports`;
}

/**
 * Clears a report's triage and promotion outcome so the next pass triages it from the start: the owner's retry, and a
 * dead end requeued after the triage rules changed. A plan or kept failure from before is not reused.
 */
export async function reopenReport(store: Store, tracker: TriageTracker, target: Inbox, ticket: Ticket, step: string, canUndo?: (fresh: Ticket) => boolean) {
  const { inbox } = target;
  const state = await updateWithReconcile(tracker, ticket, step, current => ({
    labels: names(current).filter(name => !['triaged', 'triage-failed', ...PROMOTION_LABELS].includes(name) && !/^(verdict|validation):/.test(name)),
    // The hold promotion placed goes with its label; an operator's own hold stays.
    ...(current.holdReason?.startsWith(OWNER_HOLD) ? { holdReason: inbox.intakeHold ?? null } : {}),
    // A closed report comes here only when the owner takes back its confirmed match.
    ...(CLOSED.includes(current.status) ? { status: 'todo' } : {}),
  }), {
    sameReport: false, allowClosed: !!canUndo, still: canUndo ?? (fresh => open(fresh, inbox)),
    decision: { store, target, feedback: { outcome: null } },
  });
  store.set(planKey(ticket), '');
  store.set(failedKey(ticket), '');
  return state;
}
