import { signal } from "./h.js";

export const confirmation = signal(null);

// `choices` ({ label, options: [[value, name]] }) asks for one of them before the action runs; the action receives it.
// `input` ({ label, required, maxLength, hint, onInput }) asks for text the same way, starting from `choice`, and `quote` shows what it replies to.
export function confirmAction(options, action) {
  if (confirmation.value) return;
  confirmation.value = { ...options, action };
}

export function chooseConfirmation(choice) {
  if (!confirmation.value) return;
  confirmation.value = { ...confirmation.value, choice };
  confirmation.value.input?.onInput?.(choice);
}

// An answer the prompt still needs before its action can run.
export const confirmationUnanswered = (prompt) => !!(prompt?.choices || prompt?.input?.required) && !prompt.choice?.trim();

export function finishConfirmation(accepted = false) {
  const pending = confirmation.value;
  if (accepted && confirmationUnanswered(pending)) return;
  confirmation.value = null;
  if (accepted) pending?.action(pending.choice);
}
