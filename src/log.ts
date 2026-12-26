import { QUOTA_HOLDS } from '../web/lib/format.js';
import { readFailure } from './read-context.ts';
import { redactTokens } from './tokens.ts';

/** `FORGE_LOG_VERBOSE=1` also logs every operation, every pass and decisions that changed nothing. */
export const verboseLog = () => process.env.FORGE_LOG_VERBOSE === '1';
// Outcomes that start, change and fail nothing; known holds and reasons a quiet pass reports per stream, model and dispatch.
const QUIET = new Set(['disabled', 'plans-checked', 'watching-streams', 'autonomous-job-running', 'no-eligible-ticket', 'no-eligible-model', 'label-limit', 'difficulty-limit', 'needs-classification',
  'waiting-for-idle', 'provider-running', 'provider-disabled', ...QUOTA_HOLDS, 'personal-provider-running', 'personal-provider-recently-active']);
export type Outcome = { reason?: unknown; streams?: unknown; dispatches?: unknown };
/** A pass that ends here decides the same again until its inputs change or a time policy's deadline passes. Any error or unknown reason is not quiet. */
export function quietDecision(d: Outcome): boolean {
  const streams = (d.streams ?? []) as { reason: string; models?: { reason: string }[] }[];
  const held = (reason: string) => reason === 'ready' || QUIET.has(reason); // a ready model or stream that had nothing to start
  return QUIET.has(String(d.reason)) && streams.every(s => held(s.reason) && (s.models ?? []).every(m => held(m.reason))) && ((d.dispatches ?? []) as Outcome[]).every(quietDecision);
}
export function log(event: string, fields: Record<string, unknown> = {}) {
  if (event === 'decision') {
    if (!fields.dryRun && !verboseLog() && quietDecision(fields)) return;
    const streams = fields.streams as { driver: string; reason: string }[] | undefined, skipped = fields.skipped as { key: string; reason: string }[] | undefined;
    fields = { reason: fields.reason, at: fields.at, ticket: fields.ticket, jobId: fields.jobId, threadId: fields.threadId, message: fields.message,
      eligible: fields.eligible, streams: streams?.map(({ driver, reason }) => ({ driver, reason })), skippedCount: skipped?.length,
      skipped: skipped?.slice(0, 5).map(({ key, reason }) => ({ key, reason })), triageSandbox: fields.triageSandbox,
      dryRun: fields.dryRun, wouldStart: fields.wouldStart, wouldWait: fields.wouldWait };
  }
  console.log(redactTokens(JSON.stringify({ time: new Date().toISOString(), event, ...fields })));
}
export function safeError(error: unknown): string {
  // Read only diagnostic fields, never headers, bodies, stacks or socket/SDK objects.
  const redact = (text: string) => redactTokens(text).replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi, '[redacted URL]')
    .replace(/(?:Bearer\s+|sk-)[^\s"']+/gi, '[redacted]')
    .replace(/((?:api[_-]?key|access[_-]?token|wsTicket|token|password|secret)["']?\s*[:=]\s*)(["']?)[^&\s"']+\2/gi, '$1$2[redacted]$2');
  const parts: string[] = [], seen = new Set<unknown>();
  let value = error;
  for (let depth = 0; depth < 4 && !seen.has(value); depth++) {
    seen.add(value);
    if (value === null || typeof value !== 'object') { parts.push(redact(String(value)).slice(0, 180)); break; }
    const fields = value as Record<string, unknown>;
    const type = value instanceof Error ? value.name === 'Error' ? undefined : value.name : fields._tag;
    const code = typeof fields.code === 'string' || typeof fields.code === 'number' ? `[${fields.code}]` : undefined;
    const message = value instanceof Error ? value.message : fields.message ?? fields.detail;
    const text = [type, code, message].filter(v => typeof v === 'string' && v).join(': ') || 'Unknown error';
    parts.push(redact(text).slice(0, 180));
    if (fields.cause === undefined) break;
    value = fields.cause;
  }
  const read = readFailure(error), prefix = read ? `${read.stage} failed after ${read.elapsedMs}ms: ` : '';
  return (prefix + parts.join('; caused by ')).slice(0, 800);
}
