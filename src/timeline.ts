import type { Project } from './config.ts';
import { subagentDescendants } from './policy.ts';
import type { ConversationItem, Runtime } from './runtime.ts';
import type { Job, Store } from './store.ts';

export type IntervalKind = 'agent' | 'local-test' | 'local-build' | 'git' | 'github-cli' | 'command' | 'tool' | 'awaiting-human';
/** One span of a run's local activity. Intervals may overlap; the report decides which bucket shared time goes to. */
export interface Interval { kind: IntervalKind; start: string; end: string; label?: string; phase: string; threadId: string }

// Checked in order against the whole command and each part between shell separators, so `cd repo && git status` is git.
const DEFAULT_COMMANDS: [RegExp, IntervalKind][] = [
  [/\b(npm (run )?test|node --test|vitest|jest|pytest|cargo (test|nextest)|go test|swift test|xcodebuild\b.*\btest|blaze check)\b/, 'local-test'],
  [/\b(npm run build|tsc|cargo (build|check|clippy)|swift build|xcodebuild)\b/, 'local-build'],
  [/^git\b/, 'git'],
  [/^gh\b/, 'github-cli'],
];

/** A project's `timing.test` and `timing.build` patterns take precedence over the built-in table. */
function classifyCommand(input: string, timing?: Project['timing']): IntervalKind {
  const parts = [input.trim(), ...input.split(/&&|\|\||[;|\n]/).map(part => part.trim())];
  const rules: [RegExp, IntervalKind][] = [
    ...(timing?.test ?? []).map((source): [RegExp, IntervalKind] => [new RegExp(source), 'local-test']),
    ...(timing?.build ?? []).map((source): [RegExp, IntervalKind] => [new RegExp(source), 'local-build']),
    ...DEFAULT_COMMANDS,
  ];
  return rules.find(([pattern]) => parts.some(part => pattern.test(part)))?.[1] ?? 'command';
}

async function readAll(runtime: Runtime, threadId: string) {
  const items = new Map<string, ConversationItem>();
  let cursor: string | undefined;
  do {
    const page = await runtime.readConversation(threadId, cursor);
    for (const item of page.items) items.set(item.id, item);
    cursor = page.more && page.cursor ? page.cursor : undefined;
  } while (cursor);
  return [...items.values()];
}

/**
 * The job's local activity from its thread, every subagent thread under it and the journal, clipped to createdAt–completedAt
 * (now while it runs). Each interval carries the `job.phase` mark in effect at its start, or `unmarked` before the first.
 */
export async function collectTimeline(runtime: Runtime, store: Store, job: Job, timing?: Project['timing']): Promise<Interval[]> {
  const windowStart = Date.parse(job.createdAt), windowEnd = job.completedAt ? Date.parse(job.completedAt) : Date.now();
  const raw: { kind: IntervalKind; start: number; end: number; label?: string; threadId: string }[] = [];
  const threads = [job.threadId, ...subagentDescendants((await runtime.snapshot(true)).runs, job.threadId).map(run => run.id)];
  for (const threadId of threads) {
    const turns = new Map<string, { start: number; end: number }>();
    for (const item of await readAll(runtime, threadId)) {
      const start = Date.parse(item.startedAt);
      // An item without completedAt is still open; it ends at completion.
      const end = item.completedAt ? Date.parse(item.completedAt) : windowEnd;
      if (item.runId) {
        // Unfinished work keeps its turn open; a message ends at its last update.
        const work = item.type === 'command_execution' || item.type === 'dynamic_tool';
        const last = work ? end : Date.parse(item.completedAt ?? item.updatedAt ?? item.startedAt), turn = turns.get(item.runId);
        turns.set(item.runId, turn ? { start: Math.min(turn.start, start), end: Math.max(turn.end, last) } : { start, end: last });
      }
      if (item.command) raw.push({ kind: classifyCommand(item.command.input, timing), start, end, label: item.command.input, threadId });
      else if (item.tool) raw.push({ kind: 'tool', start, end, label: item.tool.server ?? item.tool.name ?? undefined, threadId });
    }
    for (const turn of turns.values()) raw.push({ kind: 'agent', ...turn, threadId });
  }
  const events = store.events(Number.MAX_SAFE_INTEGER, job.id).sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || a.id - b.id);
  const resolved = new Map<string, number>();
  for (const { kind, data: { requestId }, time } of events) if (kind === 'thread.input_resolved' && typeof requestId === 'string' && !resolved.has(requestId)) resolved.set(requestId, Date.parse(time));
  // The milestone feed and reconciliation can both record one request; the first record starts it.
  const asked = new Set<string>();
  for (const event of events) {
    const requestId = event.data.requestId;
    if (event.kind !== 'thread.needs_input' || typeof requestId !== 'string' || asked.has(requestId)) continue;
    asked.add(requestId);
    raw.push({ kind: 'awaiting-human', start: Date.parse(event.time), end: resolved.get(requestId) ?? windowEnd, threadId: typeof event.data.threadId === 'string' ? event.data.threadId : job.threadId });
  }
  const marks = events.filter(event => event.kind === 'job.phase').map(event => ({ at: Date.parse(event.time), phase: String(event.data.phase) }));
  return raw.flatMap(({ start, end, label, ...interval }) => {
    const from = Math.max(start, windowStart), to = Math.min(end, windowEnd);
    if (!(to > from)) return [];
    const phase = marks.findLast(mark => mark.at <= from)?.phase ?? 'unmarked';
    return [{ ...interval, start: new Date(from).toISOString(), end: new Date(to).toISOString(), ...label ? { label } : {}, phase }];
  }).sort((a, b) => a.start.localeCompare(b.start) || a.threadId.localeCompare(b.threadId) || a.kind.localeCompare(b.kind));
}
