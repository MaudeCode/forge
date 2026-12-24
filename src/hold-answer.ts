import { z } from 'zod';
import type { Store } from './store.ts';
import { readContext, ReadContext } from './read-context.ts';
import { automationHold } from './policy.ts';
import { stableRequestId, type Ticket, type Tracker } from './tracker.ts';

// The owner's answer to one ticket's hold. A dialog also sends the hold it showed, so a newer one is never cleared unseen.
export const holdAnswerSchema = z.object({
  text: z.string().trim().max(4000, 'An answer can have at most 4,000 characters').default(''),
  holdReason: z.string().nullable().optional(), automationReady: z.boolean().optional(),
}).strict();
export type HoldAnswer = z.infer<typeof holdAnswerSchema>;

// `step` is the write in progress, saved before it is sent. `version` is the ticket's version when that step began; a hold on a later one is new.
// `origin` names the Kanvil requests: a retry with the same answer repeats them instead of commenting again.
interface SavedAnswer { ticketId: string; projectId: string; requestId: string; origin: string; holdReason: string | null; text: string; step: 'comment' | 'update' | 'cleared'; version: number }
const PREFIX = 'holdAnswer:';
const save = (store: Store, answer: SavedAnswer) => { store.set(PREFIX + answer.ticketId, JSON.stringify(answer)); return answer; };
const savedAnswer = (store: Store, ticketId: string): SavedAnswer | undefined => JSON.parse(store.get(PREFIX + ticketId) ?? 'null') ?? undefined;
const savedAnswers = (store: Store): SavedAnswer[] => store.values(PREFIX).map(value => JSON.parse(value));
export const answerByRequest = (store: Store, requestId: string) => savedAnswers(store).find(answer => answer.requestId === requestId);
export const dropAnswer = (store: Store, ticketId: string) => store.deleteUnlisted(PREFIX + ticketId, []);

// The answer a run of this ticket receives. A ticket put on hold again since its hold was answered drops it.
export function answerFor(store: Store, task: Ticket): SavedAnswer | undefined {
  const saved = savedAnswer(store, task.id);
  if (!saved || saved.step === 'comment') return undefined;
  if (!automationHold(task)) return saved;
  if ((task.version ?? 0) > saved.version) dropAnswer(store, task.id);
  return undefined;
}
export async function dropAnswersHeldAgain(store: Store, tracker: Tracker) {
  for (const { ticketId, projectId } of savedAnswers(store)) await tracker.task(ticketId, projectId, true).then(task => answerFor(store, task), () => { /* An unreadable ticket keeps its answer; no run starts without a fresh read. */ });
}

// What Kanvil already holds when a request ends without a run.
export const answerProgress = ({ step }: SavedAnswer) => step === 'comment' ? 'Forge did not change the hold.'
  : step === 'update' ? 'Your answer is a comment on the ticket. Clearing the hold is not confirmed.'
  : 'The hold is cleared, and your answer waits for the ticket\'s next run.';

const quote = (text: string) => text.split('\n').map(line => `> ${line}`).join('\n');
const commentBody = ({ holdReason, text }: SavedAnswer) => [
  holdReason ? 'The owner answered this hold in Forge and started the ticket.' : 'The owner enabled agent work in Forge and started the ticket.',
  ...holdReason ? [`**Hold**\n\n${quote(holdReason)}`] : [], ...text ? [`**Answer**\n\n${text}`] : [],
].join('\n\n');

// Comment, then clear the hold. Each step is saved first, so a repeated or resumed request continues instead of starting over.
// The writes outlive the request's start deadline: stopping between them would leave the ticket half answered.
export function clearHold(store: Store, tracker: Tracker, task: Ticket, requestId: string, text: string): Promise<void> {
  const progress = readContext(), { id, projectId } = task;
  return new ReadContext().run(async () => {
    let saved = savedAnswer(store, id);
    if (saved?.requestId !== requestId) {
      const holdReason = task.holdReason ?? null;
      const origin = saved && saved.step !== 'cleared' && saved.text === text && saved.holdReason === holdReason ? saved.origin : requestId;
      saved = save(store, { ticketId: id, projectId, requestId, origin, holdReason, text, step: 'comment', version: task.version! });
    }
    const seed = `forge-hold-answer:${saved.origin}`;
    if (saved.step === 'comment') {
      progress?.setStage('adding the answer as a comment');
      try { await tracker.addComment(projectId, id, commentBody(saved), stableRequestId(`${seed}:comment`)); }
      catch (error) { throw new Error('Adding your answer as a comment failed', { cause: error }); }
      const current = await tracker.task(id, projectId);
      if (automationHold(current) && (current.holdReason ?? null) !== saved.holdReason) throw new Error(`The hold changed while your answer was added as a comment. ${automationHold(current)}`);
      saved = save(store, { ...saved, step: 'update', version: current.version! });
    }
    if (saved.step === 'update') {
      progress?.setStage('clearing the hold');
      let failure: unknown;
      // The saved version, not a fresh one: after a restart it refuses to clear a hold placed since.
      try { await tracker.updateTicket(projectId, id, saved.version, { automationReady: true, holdReason: null }, stableRequestId(`${seed}:clear:${saved.version}`)); }
      catch (error) { failure = error; }
      const current = await tracker.task(id, projectId).catch(error => { throw new Error('Clearing the hold failed', { cause: failure ?? error }); });
      if (automationHold(current)) throw failure ? new Error('Clearing the hold failed', { cause: failure }) : new Error(`The ticket was put on hold again. ${automationHold(current)}`);
      // An automatic start can have taken the answer since the update; saving it again would hand it to a second run.
      if (savedAnswer(store, id)) save(store, { ...saved, step: 'cleared', version: current.version! });
    }
  });
}
