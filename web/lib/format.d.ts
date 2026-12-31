// The paths entry points directly at the JS implementation, bypassing this sibling
// declaration. Keep literal values, code unions and already typed helpers there.
export {
  milestoneFeeds, STATES, ORDERS, WINDOW_NAMES, PROVIDERS, DIFFICULTIES, PRIORITIES, CLOSE_REASONS, COWTAIL_DELIVERY, NOTIFICATIONS, DELIVERY_HINT, OVERRIDES, TICKET_STATUSES,
  STREAM_REASONS, QUOTA_HOLDS, HOLD_REASONS, CLEANUP_CODES, optionValues, isHoldCode,
  githubRepoPattern, ticketKeyPattern, boundedTicketKeyPattern,
  cleanupOutcomePresentation, cleanupTextCode, firstCleanupCode,
  type HoldCode, type CleanupNext, type CleanupReasonCode,
} from '#format-runtime';

import type { CleanupNext } from '#format-runtime';
import type { CleanupAction, CleanupRequest } from '../../src/cleanup.ts';
import type { Job, Plan, PlanTicket, ReconcileEvidence, TicketLaunchBlock } from '../../src/store.ts';

export function operationText(op: import("../../src/operations.ts").Operation): string;
export function parseTicketInput(text: string, keys?: string[]): { project?: string; number: string };
export function modelStatus(preset: { id: string; automatic: boolean }, quota?: { factoryRouting?: { modelId?: string } | null } | null, reason?: string): { text: string; next?: boolean; working?: boolean };
export function projectLink(config: { tracker: { url: string } }, id: string): string;
export function releaseLink(repo: string, tag: string): string;
export function repoLink(repo: string): string;
export function ticketKey(value?: string | null): string;
export function repoFromDescription(description?: string | null): string | null;
export function formatBytes(bytes: number | null | undefined): string;
export function span(seconds: number, compact?: boolean): string;
export function minutesSpan(minutes: number): string;
export function ago(date: string | number | null | undefined, now?: number, compact?: boolean): string;
export function until(date: string | number, now?: number): string;
export function streamReason(reason?: string | null): string;

interface Dispatch {
  reason?: string;
  ticket?: string;
  project?: string;
  upstream?: Pick<NonNullable<Job['upstream']>, 'name' | 'candidate'>;
  repair?: Pick<NonNullable<Job['repair']>, 'workflow' | 'runId'>;
}
export function startedWork(decision: Dispatch): string;
export function decisionSentence(decision: (Dispatch & {
  reason: string; message?: string; model?: string; eligible?: number; streams?: { provider: string; reason: string }[];
}) | null | undefined): string;

type Filters = Pick<Extract<CleanupRequest, { type: 'inventory' }>, 'repository' | 'ownership' | 'state' | 'query'>;
type Target = CleanupAction['targets'][number];
type Outcome = CleanupAction['outcomes'][number];
type CleanupResult = {
  code?: number;
  data?: { state?: string; updatedAt?: string; outcomes?: (Partial<Outcome> & Pick<Outcome, 'path' | 'state'>)[] };
};
interface CleanupOperation {
  id: string; createdAt?: string; completedAt?: string; state?: string;
  input: { targets?: Target[] }; cleanupTargets?: Target[]; result?: CleanupResult;
}
interface InventoryRow extends Target {
  state: string; repository?: string; ownership?: string; branch?: string; present?: boolean;
  jobs?: readonly unknown[]; bindings?: readonly unknown[]; next?: { group: string };
  lastOutcome?: Outcome & { actionId: string; updatedAt: string };
}
export function cleanupOperationState(result?: CleanupResult | null): 'uncertain' | 'failed' | 'pending' | 'done';
export function cleanupMatches(item: InventoryRow, filters?: Filters): boolean;
export function projectCleanupResults<T extends {
  items: InventoryRow[]; checkedAt: string; resultsCheckedAt?: string; groups?: Partial<Record<CleanupNext['group'], number>>;
}>(data: T, operations: readonly CleanupOperation[], filters?: Filters): T & {
  groups: Partial<Record<CleanupNext['group'], number>>; staleResults: boolean;
};
export function cleanupResultSummary(operations: readonly CleanupOperation[]): Record<
  'total' | 'processed' | 'removed' | 'absent' | 'failed' | 'pending' | 'uncertain' | 'cancelled', number
>;

interface RunFilters {
  projects?: string[]; tags?: string[]; tagsNot?: string[]; tagMode?: 'and' | 'or';
  difficulties?: string[]; priorities?: string[]; sessions?: string[]; providers?: string[]; epicTickets?: string[];
}
interface RunRow {
  projectId?: string; difficulty?: string; priority?: string; labels?: string[]; epicId?: string | null;
  sources?: { threadId: string }[]; key?: string; label?: string; title?: string;
}
export function orderBy<T extends { priority?: string; createdAt?: string }>(order: string): (a: T, b: T) => number;
export function matchesRunFilters(row: RunRow, filters?: RunFilters, query?: string): boolean;
interface EpicRow<T> { title: string; labels?: string[]; tickets: T[] }
export function epicFilterRows<T extends RunRow>(epic: EpicRow<T>): Partial<T>[];
export function matchEpic<T extends RunRow>(epic: EpicRow<T>, filters: RunFilters, query: string): { show(ticket: T): boolean; narrowed: boolean; listed: boolean };
type ProjectTickets = { tickets: { projectId?: string; outside?: boolean }[] };
export function epicProjects<P extends { trackerProjectId: string }>(epic: ProjectTickets, projects: readonly P[]): P[];
export function mainProject<P extends { trackerProjectId: string }>(epic: ProjectTickets, projects: readonly P[]): P | undefined;
export function reportRows(tickets: RunRow[], results: { data: object }[],
  open: (ticket: { id: string; key: string }) => boolean): unknown[];
export function queueCounts(status: {
  upNext: { tickets?: RunRow[]; manual?: { tickets?: RunRow[] } } | null;
  epics: { id: string }[]; plans: Plan[]; jobs: Job[]; sessionTickets: { rows: RunRow[] };
  triageResults: { data: object }[]; triageReports: { data: object }[];
}): { next: number; epics: number; sessions: number; reports: number; inbox: number; ready: number | null; held: number | null };
export function projectsByUse<T extends { trackerProjectId: string }>(
  projects: readonly T[], used?: Record<string, number>, rows?: readonly { projectId: string }[]
): T[];
type Run = RunRow & { id: string; state: string; createdAt: string; historyOnly?: boolean; providerDriver?: string };
export function isActive(job: Pick<Run, 'state'>): boolean;
export function isOpen(job: Pick<Run, 'state' | 'historyOnly'>): boolean;
export function queueTickets<T>(up: { tickets: T[]; manual?: { tickets: T[] } }): T[];
export function openTickets(jobs: (Pick<Run, 'state' | 'historyOnly'> & { taskId?: string | null; ticketKey?: string | null })[],
  plans?: { state: string; target?: { id: string; key: string } }[]): (ticket: { id: string; key: string }) => boolean;
export function providerOf(job: { providerDriver?: string; modelSelection?: { instanceId?: string | null } | null }): string;
export function providerName(choice: string): string;
export function providerChoice(drivers: readonly string[]): string;
export function waitingReason(job: { reason?: string | null; thread?: { pending?: string | null } | null }): string | undefined;
export function stopOf(state: string): number;
export const STOPS: string[];
export function stateLabel(state: string): string;
export function toneOf(state: string): string;
export function runsList<T extends Run>(history: readonly T[] | null, jobs: readonly T[], options?: {
  state?: string; filters?: RunFilters; query?: string; order?: string;
}): { all: T[]; counts: Record<string, number>; list: T[] };
export function safeLink(url: string): string;
export function prLabel(url: string): string;
export function ticketLink(config: { tracker: { url: string } }, job: { taskId: string; projectId: string }): string;
export function threadLink(job: Partial<Pick<Job, 'threadId'>>): string;

export function holdNote(hold: string | { reason: string; code?: string; slot?: string }): string;
export function holdNote(hold: undefined): undefined;
export function planLaunchBlock(ticket: Partial<PlanTicket>, plan?: Pick<Plan, 'dismissed'>): TicketLaunchBlock | undefined;
export function evidenceLines(evidence?: Partial<ReconcileEvidence>): [string, string][];
interface Refusal { key: string; reason: string; id?: string; conflict?: string; evidence?: ReconcileEvidence }
export function ticketRefusal(op: {
  state: string; input?: { ticket?: string; reconcile?: boolean }; choiceHandled?: boolean;
  result?: { data?: { skipped?: Refusal[] } };
}): Refusal | undefined;

type NowJob = Pick<Run, 'id' | 'state' | 'historyOnly'> & { taskId?: string | null; prUrls?: string[] | null };
type NowPlan = Pick<Plan, 'id' | 'dismissed' | 'epic'> & { state: string; tickets: Partial<PlanTicket>[]; target?: Partial<PlanTicket> };
type Request = { id: string; state: string; input: object };
type Report = { data: { ticketId: string; stage: string } };
type Problem = { title: string; cause?: string; subjects?: string[]; op?: Request };
type RunItem = { kind: 'run'; id: string; job: NowJob };
type RequestItem = { kind: 'request'; id: string; op: Request };
export function nowSections(sources: {
  jobs?: NowJob[]; plans?: NowPlan[]; operations?: Request[]; reports?: Report[];
  issues?: { source: string; href: string; error: { message?: string; problems?: Problem[] } }[];
}): {
  needs: (RunItem | RequestItem | { kind: 'report'; id: string; event: Report }
    | { kind: 'blocked-ticket'; id: string; ticket: Partial<PlanTicket>; hold: TicketLaunchBlock; planIds: string[] }
    | { kind: 'problem'; id: string; source: string; href: string; problem: Problem })[];
  working: RunItem[]; ci: RunItem[];
  queue: (RequestItem | { kind: 'plan' | 'epic'; id: string; plan: NowPlan })[];
};

export function coerce(kind: 'boolean', input: { checked: boolean }): boolean;
export function coerce(kind: 'integer' | 'number', input: { value: string }): number;
export function coerce(kind: 'list', input: { value: string }): string[];
export function coerce(kind: 'text' | 'datetime', input: { value: string }): string;
export function moveItem<T>(list: T[], from: number, to: number): T[];
export function isBackdropClick(event: { target: unknown; clientX: number; clientY: number }, dialog: {
  getBoundingClientRect(): Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right'>;
}): boolean;
export function selectPosition(trigger: Pick<DOMRect, 'left' | 'top' | 'bottom' | 'width'>,
  viewport: { width: number; height: number; offsetLeft?: number; offsetTop?: number },
  contentHeight: number, maxHeight?: number, contentWidth?: number
): Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>;

interface ReportDecisionData {
  ticket: string; outcome: string; project: string; verdict?: string; duplicateOf?: string | null;
  feedback?: boolean; confirmation?: { targetId: string; version: number };
}
export function outcomeText(event: { text: string; data: Pick<ReportDecisionData, "ticket" | "outcome"> }): string;
export function reportDecisions(data: ReportDecisionData): {
  id: "promote" | "retry" | "close"; label: string;
  confirmation?: { targetId: string; version: number }; reason?: "no_action";
  dialog?: { title: string; message: string; label: string; choices?: { options: typeof import("#format-runtime").CLOSE_REASONS } };
}[];
