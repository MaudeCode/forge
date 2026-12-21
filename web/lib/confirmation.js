import { signal } from "./h.js";

export const confirmation = signal(null);

// `choices` ({ label, options: [[value, name]] }) asks for one of them before the action runs; the action receives it.
export function confirmAction(options, action) {
  if (confirmation.value) return;
  confirmation.value = { ...options, action };
}

export function chooseConfirmation(choice) {
  if (confirmation.value) confirmation.value = { ...confirmation.value, choice };
}

export function finishConfirmation(accepted = false) {
  const pending = confirmation.value;
  if (accepted && pending?.choices && !pending.choice) return;
  confirmation.value = null;
  if (accepted) pending?.action(pending.choice);
}
