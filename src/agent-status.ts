// What agents read over MCP. readStatus feeds the web page with every queued ticket and runs to hundreds of thousands of
// characters, which MCP clients refuse, so these replies keep the fields an agent acts on and page the rest.
import { z } from 'zod';
import { githubRepoPattern } from '../web/lib/format.js';
import type { Config } from './config.ts';
import { readStatus } from './status.ts';
import { jobLabel, planTickets, type Job, type Plan, type Store } from './store.ts';

// Claude Code refuses an MCP reply over 25,000 tokens. JSON full of IDs runs to about two characters a token.
const REPLY_CHARS = 30_000;
const SUMMARY_TICKETS = 10;
type Row = Record<string, any>;

const pick = (row: Row, keys: readonly string[]) => Object.fromEntries(keys.flatMap(key => row[key] == null ? [] : [[key, row[key]]]));
/** As many rows as fit beside `rest`, at least one, and where the next page starts. */
export function pageRows<T>(rows: readonly T[], rest: unknown, offset = 0, limit = rows.length) {
  let room = REPLY_CHARS - JSON.stringify(rest).length;
  const page: T[] = [];
  for (const row of rows.slice(offset, offset + limit)) {
    room -= JSON.stringify(row).length + 1;
    if (room < 0 && page.length) break;
    page.push(row);
  }
  const nextOffset = offset + page.length;
  return { page, next: page.length && nextOffset < rows.length ? { nextOffset } : {} };
}

export const projectFilter = z.union([z.string().regex(/^[\w-]{1,128}$/), z.string().max(256).regex(githubRepoPattern)]).optional().describe('Project ID, ticket prefix or owner/repo');
/** Whether a project ID is the one named by its ID, ticket prefix or repository. */
export function projectMatch(c: Pick<Config, 'projects'>, name: string) {
  const wanted = name.toLowerCase();
  const ids = new Set([name, ...c.projects.filter(p => [p.key, p.githubRepo].some(value => value.toLowerCase() === wanted)).map(p => p.trackerProjectId)]);
  return (projectId: string) => ids.has(projectId);
}

const queueTicket = (row: Row) => pick(row, ['id', 'key', 'title', 'priority', 'difficulty', 'labels', 'epicId', 'model', 'after', 'code', 'reason', 'holdReason', 'conflict']);
const planTicket = (row: Row) => ({
  ...pick(row, ['id', 'key', 'title', 'status', 'done', 'dismissed', 'blockedBy', 'outside', 'note']),
  ...!row.done && row.launchBlock ? { blocked: row.launchBlock.reason } : {},
});
const run = (job: Row) => ({
  ...pick(job, ['id', 'label', 'ticketKey', 'kind', 'state', 'title', 'reason', 'threadId', 'branch', 'prUrls', 'createdAt', 'completedAt']),
  ...pick({ model: job.modelSelection?.model, pending: job.thread?.pending }, ['model', 'pending']),
});
function planSummary(plan: Plan) {
  const tickets = planTickets(plan);
  return {
    ...pick(plan, ['id', 'state', 'queued', 'createdAt', 'finishedAt']),
    ...plan.epic ? { epic: pick(plan.epic, ['id', 'title', 'after']) } : { target: plan.target?.key },
    done: tickets.filter(ticket => ticket.done).length, total: tickets.length,
  };
}

/** A dispatch decision without the web page's ticket and quota detail. */
export function agentDecision(decision: unknown) {
  if (!decision || typeof decision !== 'object') return decision;
  const { tickets, dispatches, plan, ...rest } = decision as Row;
  const reply = {
    ...rest,
    ...plan ? { plan: planSummary(plan) } : {},
    ...Array.isArray(dispatches) ? { dispatches: dispatches.map(result => pick(result, ['reason', 'message', 'ticket', 'wouldStart', 'wouldWait'])) } : {},
  };
  if (!Array.isArray(tickets)) return reply;
  const { page } = pageRows(tickets.map(planTicket), reply);
  return { ...reply, tickets: page, ...page.length < tickets.length ? { ticketsOmitted: tickets.length - page.length } : {} };
}

export const statusInput = z.strictObject({
  project: projectFilter,
  list: z.enum(['upNext', 'held', 'onHold', 'manual']).optional().describe('Page one ticket list in full. manual: tickets of projects that start only on request'),
  planId: z.string().regex(/^[\w-]{1,64}$/).optional().describe('Page the tickets of one plan, with blockedBy and the task IDs dismiss_plan_ticket needs'),
  limit: z.int().min(1).max(100).optional().describe('With list (default 25) or planId (default: all that fit)'),
  offset: z.int().nonnegative().optional().describe('With list or planId'),
}).refine(q => !q.planId || !q.list && !q.project, { path: ['planId'], message: 'planId cannot be combined with list or project' })
  .refine(q => q.planId || q.list || q.limit === undefined && q.offset === undefined, { path: ['list'], message: 'list or planId required for limit and offset' });

export function agentStatus(c: Config, store: Store, input: z.infer<typeof statusInput>) {
  const paged = (head: Row, rows: Row[], limit?: number) => {
    const reply = { ...head, total: rows.length }, { page, next } = pageRows(rows, reply, input.offset, input.limit ?? limit);
    return { ...reply, ...next, tickets: page };
  };
  if (input.planId) {
    const plan = store.plan(input.planId);
    if (!plan) throw new Error('Plan not found');
    return paged({ plan: planSummary(plan) }, planTickets(plan).map(ticket => planTicket({ ...ticket, dismissed: plan.dismissed?.includes(ticket.id) || undefined })));
  }
  const matches = input.project ? projectMatch(c, input.project) : () => true;
  const projectIds = input.project ? c.projects.map(p => p.trackerProjectId).filter(matches) : undefined;
  if (projectIds && !projectIds.length) throw new Error(`No configured project matches ${input.project}`);
  const mine = (rows: Row[] = []) => rows.filter(row => matches(row.projectId));
  const upNext = readStatus(c, store, ['upNext']).upNext;
  const lists = { upNext: mine(upNext?.tickets), held: mine(upNext?.held), onHold: mine(upNext?.onHold), manual: mine([...upNext?.manual?.tickets ?? [], ...upNext?.manual?.held ?? [], ...upNext?.manual?.onHold ?? []]) };
  if (input.list) return paged({ list: input.list, at: upNext?.at }, lists[input.list].map(queueTicket), 25);
  const status = readStatus(c, store, ['enabled', 'concurrency', 'decision', 'plans']);
  const runs = (jobs: Omit<Job, 'command'>[]) => jobs.map(job => run({ ...job, label: jobLabel(job) }));
  return {
    enabled: status.enabled, concurrency: status.concurrency, decision: agentDecision(status.decision),
    jobs: runs(store.activeJobs().filter(job => matches(job.projectId))),
    plans: status.plans.filter(plan => planTickets(plan).some(ticket => matches(ticket.projectId))).map(planSummary),
    upNext: { at: upNext?.at, total: lists.upNext.length, held: lists.held.length, onHold: lists.onHold.length, manual: lists.manual.length, tickets: lists.upNext.slice(0, SUMMARY_TICKETS).map(queueTicket) },
    recent: runs(store.recentJobs(projectIds)),
  };
}
