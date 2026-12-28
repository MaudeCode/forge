import { githubRepoPattern, ticketKeyPattern } from '../web/lib/format.js';
import type { CleanupRequest } from './cleanup.ts';
import { overridableLimits, overrideLimitsSchema, dispatchProviderSchema, type DispatchProvider, type OverrideLimits } from './config.ts';
// The running scheduler answers commands over a Unix socket in its state directory, so the CLI and
// the web server hand work to the process that already holds the clients and the store instead of
// racing it for the SQLite claim. Without a running scheduler, callers fall back to doing the work.
import { createServer, request, type Server } from 'node:http';
import { chmodSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { readBoundedBody } from './http-body.ts';
import { join, sep } from 'node:path';
import { z } from 'zod';
import type { Confirmation } from './triage-feedback.ts';
import { closeReasons, type CloseReason } from './tracker.ts';
import type { Job } from './store.ts';
import { holdAnswerSchema } from './hold-answer.ts';
import { canonicalPath } from './workspace.ts';

export type ControlCommand =
  // Local CLI and stdio callers supply their working directory for commands checked by refuseRunCaller.
  | { type: 'dispatch'; options: Record<string, unknown>; callerCwd?: string }
  | { type: 'wake'; reason?: string }
  | { type: 'once'; options: Record<string, unknown> }
  | { type: 'job-stop'; jobId: string }
  | { type: 'job-dismiss'; jobId: string; resetTicket: boolean }
  | { type: 'job-phase'; jobId: string; phaseKey: string; phase: JobPhase }
  | { type: 'plan-cancel'; planId: string }
  | { type: 'plan-dismiss'; planId: string; taskId: string }
  | { type: 'plan-override'; callerCwd?: string; planId: string; overrideLimits: OverrideLimits }
  | { type: 'plan-provider'; callerCwd?: string; planId: string; provider?: DispatchProvider; model?: string }
  | { type: 'plan-order'; planIds: string[] }
  | { type: 'plan-move'; planIds: string[]; expected: string[] }
  | { type: 'session-dismiss'; taskId: string }
  | { type: 'triage-run'; ticketId?: string }
  | { type: 'triage-report'; ticketId: string; action: 'retry' | 'close' | 'promote'; confirmation?: Confirmation; override?: true; reason?: CloseReason }
  | { type: 'epic'; id: string }
  | { type: 'ticket'; key: string; agent?: true }
  | { type: 'cleanup'; input: CleanupRequest; operator?: string }
  | { type: 'cleanup-cancel'; inspectionId: string }
  | { type: 'health'; catalog?: 'sources' | 'model-catalog' };
export type ControlResult = { code: number; data: unknown };
// The delivery phases a run marks with mark_phase, in the order the delivery workflow reaches them.
export const jobPhases = ['implement', 'local-review', 'address-review', 'fix-ci', 'merge'] as const;
export type JobPhase = typeof jobPhases[number];
export const controlPath = (stateDir: string) => join(stateDir, 'control.sock');
const controlBodyLimit = 512 * 1024;
const tooLarge = () => ({ code: 1, data: { message: 'Request is too large' } });

export function serveControl(stateDir: string, handle: (command: ControlCommand, receivedAt: string) => Promise<ControlResult>): Server {
  const path = controlPath(stateDir);
  if (existsSync(path)) unlinkSync(path); // A stale socket from a crashed run; the claim already proves we own the directory.
  const server = createServer(async (req, res) => {
    const receivedAt = new Date().toISOString();
    let result: ControlResult;
    try {
      // Keep the socket open until the rejection has been written.
      const body = await readBoundedBody(req.iterator({ destroyOnReturn: false }), controlBodyLimit);
      if (!body) {
        res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify(tooLarge()), () => req.destroy());
        return;
      }
      const command = JSON.parse(body.toString('utf8') || '{"type":"health"}') as ControlCommand;
      // A health envelope lets older schedulers ignore the read instead of treating an unknown command as a dispatch.
      const epic = command.type === 'health' && 'epic' in command && command.epic;
      const move = command.type === 'health' && 'move' in command
        ? z.object({ planIds: z.array(z.string()), expected: z.array(z.string()) }).parse(command.move) : undefined;
      result = await handle(move ? { type: 'plan-move', ...move } : typeof epic === 'string' ? { type: 'epic', id: epic } : command, receivedAt);
    } catch (error) { result = { code: 1, data: { message: String(error instanceof Error ? error.message : error).slice(0, 800) } }; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  });
  server.listen(path, () => chmodSync(path, 0o600));
  return server;
}

// null when no scheduler is listening or it cannot serve this read, so the caller can do the work itself.
// A dispatch or a pass may take as long as the scheduler needs; the socket only gives up on it when the scheduler is gone.
export async function callControl(stateDir: string, command: ControlCommand, timeoutMs = 0): Promise<ControlResult | null> {
  const socketPath = controlPath(stateDir);
  if (!existsSync(socketPath)) return null;
  // Only a failure before the request reached the scheduler means "no scheduler"; after that the outcome is unknown and
  // must not be retried locally, because the scheduler may already have started the work.
  const uncertain = { code: 1, data: { message: 'The scheduler stopped answering after taking the request. Check Forge status before starting another run.', uncertain: true } };
  const reply = await new Promise<ControlResult | null>(resolve => {
    // An early 413 can break an unfinished upload before 'finish', which would allow local fallback.
    const body = JSON.stringify(command.type === 'epic' ? { type: 'health', epic: command.id }
      : command.type === 'plan-move' ? { type: 'health', move: command } : command);
    if (Buffer.byteLength(body) > controlBodyLimit) return resolve(tooLarge());
    let sent = false;
    const req = request({ socketPath, path: '/', method: 'POST', headers: { 'Content-Type': 'application/json' }, timeout: timeoutMs }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { resolve(uncertain); } });
    });
    req.on('finish', () => { sent = true; }); // the request body reached the socket, so the scheduler may act on it
    req.on('error', () => resolve(sent ? uncertain : null));
    if (timeoutMs) req.on('timeout', () => { req.destroy(); resolve(uncertain); });
    req.end(body);
  });
  if (command.type === 'plan-move' && reply?.code === 0 && !Array.isArray((reply.data as { order?: unknown })?.order)) return null;
  if (command.type === 'epic' && reply) {
    const data = reply.data as { ok?: boolean; message?: string; unsupported?: boolean };
    if (data?.ok || data?.unsupported || /^(unsupported|unknown) ((old )?scheduler |control )?command\b/i.test(data?.message ?? '')) return null;
  }
  return reply;
}

// Translate a CLI argument list into a control command, or undefined for commands the scheduler does not take.
// `input` supplies the JSON for `-` instead of reading standard input.
export function commandFor(args: string[], input?: unknown): ControlCommand | undefined {
  // Older schedulers fall through to dispatch for unknown commands. They safely ignore extra health fields.
  if (args[0] === 'sources' || args[0] === 'model-catalog') return { type: 'health', catalog: args[0] };
  if (args[0] === 'once' || args[0] === 'doctor') return { type: 'once', options: { dryRun: args.includes('--dry-run'), doctor: args[0] === 'doctor' } };
  if (args[0] === 'job-stop' && args[1]) return { type: 'job-stop', jobId: args[1] };
  if (args[0] === 'job-dismiss' && args[1]) {
    const unknown = args.slice(2).find(arg => arg !== '--reset-ticket');
    if (unknown) throw new Error(`Unknown job-dismiss argument: ${unknown}`);
    return { type: 'job-dismiss', jobId: args[1], resetTicket: args.includes('--reset-ticket') };
  }
  // The scheduler checks the key and the phase, so the CLI and MCP get the same answers.
  if (args[0] === 'phase' && args[1] && args[2] && args[3]) return { type: 'job-phase', jobId: args[1], phaseKey: args[2], phase: args[3] as JobPhase };
  if (args[0] === 'plan-cancel' && args[1]) return { type: 'plan-cancel', planId: args[1] };
  if (args[0] === 'plan-dismiss' && args[1] && args[2]) return { type: 'plan-dismiss', planId: args[1], taskId: args[2] };
  if (args[0] === 'plan-override' && args[1]) return { type: 'plan-override', planId: args[1], overrideLimits: dispatchOptions(args.slice(2), input).overrideLimits ?? [] };
  if (args[0] === 'plan-provider' && args[1]) {
    const parsed = dispatchOptions(args.slice(2), input);
    if (Object.keys(parsed).some(name => !['manual', 'provider', 'model'].includes(name)))
      throw new Error('plan-provider only accepts --provider and --model');
    return { type: 'plan-provider', planId: args[1], ...(parsed.provider ? { provider: parsed.provider } : {}), ...(parsed.model ? { model: parsed.model } : {}) };
  }
  if (args[0] === 'plan-order' && args[1]) return { type: 'plan-order', planIds: args.slice(1) };
  if (args[0] === 'cleanup-cancel' && args[1]) return { type: 'cleanup-cancel', inspectionId: args[1] };
  if (args[0] === 'session-dismiss' && args[1]) return { type: 'session-dismiss', taskId: args[1] };
  if (args[0] === 'triage-run') return { type: 'triage-run', ...args[1] ? { ticketId: args[1] } : {} };
  if (args[0] === 'epic' && args[1]) return { type: 'epic', id: args[1] };
  if (args[0] === 'ticket' && args[1]) return { type: 'ticket', key: args[1] };
  const owner = /^triage-(retry|close|promote)$/.exec(args[0] ?? '');
  if (owner && args[1] && args.includes('--confirm-duplicate')) {
    const version = Number(args[4]);
    if (owner[1] !== 'close' || args[2] !== '--confirm-duplicate' || !args[3] || !Number.isSafeInteger(version) || version <= 0) return undefined;
    return { type: 'triage-report', ticketId: args[1], action: 'close', confirmation: { targetId: args[3], version } };
  }
  if (owner && args[1] && args.includes('--reason')) {
    const reason = args[args.indexOf('--reason') + 1];
    if (owner[1] !== 'close' || !closeReasons.includes(reason as CloseReason)) return undefined;
    return { type: 'triage-report', ticketId: args[1], action: 'close', reason: reason as CloseReason };
  }
  if (owner && args[1]) return { type: 'triage-report', ticketId: args[1], action: owner[1] as 'retry' | 'close' | 'promote', ...args.includes('--override-limits') ? { override: true as const } : {} };
  if (args[0] !== 'dispatch') return undefined;
  return { type: 'dispatch', options: dispatchOptions(args.slice(1), input) };
}
// What a dispatch may ask for, and the one set of rules for it: the CLI's flags, the web app and MCP all build their command here.
// Built when called, not on load: config.ts and hold-answer.ts can still be loading when a cycle reaches this module.
const dispatchInput = () => z.object({
  manual: z.literal(true).default(true),
  requestId: z.uuid().optional(),
  ticket: z.string().min(1, '--ticket requires a ticket key').optional(),
  reconcile: z.string().toUpperCase().regex(ticketKeyPattern, '--reconcile requires a ticket key').optional(),
  reviewId: z.uuid().optional(),
  upstream: z.string().toLowerCase().regex(githubRepoPattern, '--upstream requires owner/repo').optional(),
  afterPlanId: z.string().regex(/^[\w-]{1,64}$/).optional(),
  epic: z.string().regex(/^[\w-]{1,64}$/, '--epic requires an Epic ID').optional(),
  model: z.string().regex(/^[a-z][a-z0-9-]*$/, '--model requires auto or a configured model ID').optional(),
  provider: dispatchProviderSchema.optional(),
  chain: z.enum(['first', 'all'], '--chain requires first or all').optional(),
  // No limits named means every limit applies, the same as leaving it out.
  overrideLimits: overrideLimitsSchema.transform(limits => limits === true || limits && limits.length ? limits : undefined).optional(),
  dryRun: z.boolean().transform(dryRun => dryRun || undefined).optional(),
  agent: z.literal(true).optional(),
  answerFile: z.string().min(1, '--answer-file requires a path').optional(),
  answer: holdAnswerSchema.optional(),
}).strict()
  .refine(o => !(o.answerFile || o.answer) || o.ticket && !o.chain && !o.agent && !o.dryRun, '--answer-file answers the hold of one ticket: it needs --ticket and starts it')
  .refine(o => !o.reviewId || !!o.upstream, 'A release confirmation needs a repository')
  .refine(o => !o.upstream || !o.ticket && !o.chain, '--upstream cannot be combined with ticket options')
  .refine(o => !o.afterPlanId || o.epic, '--after-plan requires --epic')
  .refine(o => !o.epic || !o.ticket && !o.chain && !o.upstream, '--epic cannot be combined with ticket, chain or upstream options')
  .refine(o => !o.reconcile || !o.ticket && !o.chain && !o.upstream && !o.epic, '--reconcile names its own ticket and cannot be combined with ticket, chain, upstream or Epic options')
  .refine(o => !o.provider || !o.model || o.model === 'auto', '--provider requires automatic model selection');
export type DispatchInput = z.input<ReturnType<typeof dispatchInput>>;
export type DispatchOptions = z.output<ReturnType<typeof dispatchInput>>;
export function buildDispatchCommand(input: DispatchInput) {
  const parsed = dispatchInput().safeParse(input);
  if (!parsed.success) throw new Error(parsed.error.issues[0].message);
  const options = Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== undefined)) as DispatchOptions;
  return { type: 'dispatch' as const, options };
}
// A CLI invocation with `-` reads JSON on stdin and still gets the local caller check.
export function dispatchOptions(args: string[], input?: unknown): DispatchOptions {
  if (args.length === 1 && args[0] === '-') return buildDispatchCommand((input ?? JSON.parse(readFileSync(0, 'utf8'))) as DispatchInput).options;
  const flags: Record<string, keyof DispatchInput> = { '--ticket': 'ticket', '--answer-file': 'answerFile', '--request-id': 'requestId', '--reconcile': 'reconcile', '--upstream': 'upstream', '--epic': 'epic', '--after-plan': 'afterPlanId', '--model': 'model', '--provider': 'provider', '--chain': 'chain' };
  const options: Record<string, unknown> = {};
  for (let i = 0; i < args.length; i++) {
    if (Object.hasOwn(flags, args[i])) options[flags[args[i]]] = args[++i] ?? '';
    else if (args[i] === '--override-limits') options.overrideLimits = true;
    else if (args[i] === '--override') {
      const value = (args[++i] ?? '').split(',').filter(Boolean);
      if (!value.length || value.some(l => !(overridableLimits as readonly string[]).includes(l))) throw new Error(`--override requires a comma-separated list of ${overridableLimits.join(', ')}`);
      options.overrideLimits = value;
    }
    else if (args[i] === '--dry-run') options.dryRun = true;
    else if (args[i] === '--agent') options.agent = true;
    else throw new Error(`Unknown dispatch argument: ${args[i]}`);
  }
  return buildDispatchCommand(options as DispatchInput).options;
}

// The answer in the text file a CLI dispatch names.
export function readAnswer({ answerFile, ...options }: DispatchOptions): Omit<DispatchOptions, 'answerFile'> {
  return answerFile === undefined ? options : { ...options, answer: holdAnswerSchema.parse({ text: readFileSync(answerFile, 'utf8') }) };
}

// Plain CLI dispatch is an owner request. Adding --agent cannot make owner options safe.
function ownerDispatch(options: Record<string, unknown>) {
  if (options.overrideLimits || options.model || options.provider || options.reconcile || options.answer) return true;
  return !options.agent && !(options.epic && options.dryRun);
}

// Only a local process knows its caller's directory. Never use the web server's own directory for an HTTP request.
export function localCommand<T extends ControlCommand>(command: T): T {
  if (command.type === 'plan-override' || command.type === 'plan-provider' ||
      (command.type === 'dispatch' && (ownerDispatch(command.options) || command.options.epic !== undefined)))
    return { ...command, callerCwd: process.cwd() };
  return command;
}

// Forge runs start their sessions in their worktree, so a dispatch sent from inside an unfinished run's worktree
// is that run's. A run may not lift limits or choose a model for the work it queues, and an upstream review may not
// queue an Epic (the owner starts those; a dry run starts nothing). A run launched since the last reconcile has no
// snapshot yet, so live T3 bindings come first; a checked run whose worktree is still unknown refuses, and so does a failed read.
export async function refuseRunCaller(command: ControlCommand, jobs: () => Job[], threads: () => Promise<readonly { id: string; worktreePath: string | null }[]>): Promise<ControlResult | undefined> {
  if (!('callerCwd' in command) || typeof command.callerCwd !== 'string') return undefined;
  const options = command.type === 'dispatch' ? command.options : undefined;
  const overrides = !options || ownerDispatch(options);
  const rule = options?.answer ? "Forge runs cannot answer a ticket's hold" : overrides ? 'Forge runs cannot override limits or choose a model or provider' : options.epic !== undefined && !options.dryRun ? 'Upstream reviews cannot queue an Epic' : undefined;
  if (!rule) return undefined;
  const advice = options?.answer ? 'The owner answers it from the web app or their own terminal.' : overrides ? 'Use the web app or an owner terminal outside the run.' : 'Report the Epic for the owner to start.';
  const cwd = canonicalPath(command.callerCwd), checked = jobs().filter(j => j.state !== 'complete' && j.state !== 'dismissed' && (overrides || j.kind === 'upstream'));
  const live = checked.length ? await threads() : [];
  const refuse = (why: string) => ({ code: 1, data: { message: `${rule}: ${why}. ${advice}` } });
  for (const job of checked) {
    const worktree = live.find(t => t.id === job.threadId)?.worktreePath ?? job.thread?.worktreePath;
    if (!worktree) return refuse(`run ${job.id}'s worktree is not known yet`);
    if ((cwd + sep).startsWith(canonicalPath(worktree) + sep)) return refuse(`the caller is inside run ${job.id}'s worktree`);
  }
  return undefined;
}
