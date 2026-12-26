// Admission and isolated no-tools runs for URL, ticket, comment and match reviews.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { z } from 'zod';
import type { ProviderDriver } from './config.ts';
import type { Ticket } from './tracker.ts';
import type { Result } from './triage-report.ts';
import { runSandboxed } from './triage-sandbox.ts';
import type { Admission, TriageOptions } from './triage.ts';

export function modelOptions(options: TriageOptions, admission: Exclude<Admission, { blocked: string }>): TriageOptions {
  return { ...options, provider: admission.provider ?? options.provider, model: admission.model ?? options.model, command: admission.command ?? options.command };
}

export function admissionWait(admission: Extract<Admission, { blocked: string }>): Partial<Result> {
  return { reason: admission.blocked, admission: true, ...admission.providers && { providers: admission.providers } };
}

/** Each tool-less review, and each lookup made for one, is admitted on its own against the triage budget. */
export async function admitted<T>(ticket: Ticket, options: TriageOptions, review: (options: TriageOptions) => Promise<T>): Promise<{ value: T; provider?: ProviderDriver } | { wait: Partial<Result> }> {
  const admission = await options.budget?.(0) ?? {};
  if ('blocked' in admission) return { wait: admissionWait(admission) };
  try {
    options.onRun?.([ticket]);
    return { value: await review(modelOptions(options, admission)), provider: admission.provider };
  } finally { admission.settled?.(); }
}

/** A run with no tools and no snapshot in an empty directory; its prompt carries `data` in tags with a nonce none of it contains. */
export async function toollessReview<T extends z.ZodType>(schema: T, data: string[], prompt: (nonce: string) => string, options: TriageOptions): Promise<{ ok: true; output: z.infer<T> } | { ok: false; reason: string }> {
  let nonce = randomBytes(16).toString('hex');
  while (data.some(text => text.includes(nonce))) nonce = randomBytes(16).toString('hex');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'forge-review-')));
  try {
    const run = async () => { const r = await runSandboxed(dir, null, schema, prompt(nonce), options); options.signal?.throwIfAborted(); return r; };
    let result = await run();
    if (result.kind === 'timeout') result = await run();
    if (result.kind === 'timeout') return { ok: false, reason: 'the review timed out twice' };
    if (result.kind === 'error') return { ok: false, reason: result.message };
    const parsed = schema.safeParse(result.output);
    return parsed.success ? { ok: true, output: parsed.data } : { ok: false, reason: 'the review returned invalid output' };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
