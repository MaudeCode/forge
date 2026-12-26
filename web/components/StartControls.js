import { html, useState, useEffect, useRef } from "../lib/h.js";
import { confirmAction } from "../lib/confirmation.js";
import { OVERRIDES, providerName, ticketKey, parseTicketInput, isOpen, PROVIDERS, providerIcon, overrideText } from "../lib/format.js";
import { useViewState } from "../lib/router.js";
import { config, startRun, live, busy, actions, pendingRun, jobs, statusSection, knownDriver, providers, catalog, sessionProvider, sessionModel, sessionOverrides, setSessionOverrides, setSessionProvider, setSessionModel, runtimeShortName } from "../lib/store.js";
import { Switch, Select, Button, Icon, Segmented, Chips, Popover } from "../ui/index.js";

// UI confirmation belongs before enqueueing. Keep the store's replay and idempotency
// boundary unchanged. A selection is one decision, even if it starts several tickets.
// `held` ({ holdReason, automationReady }) is what keeps the one ticket back: its dialog asks for the answer that clears it.
const drafts = new Map(); // answers typed, by ticket and hold, so a cancelled or refused one is still there
export function requestStart(input, origin, accepted, tickets, held) {
  const { overrideLimits: limits, provider, model } = input;
  const preset = config.value.models.find(m => m.id === model);
  const submit = (extra) => {
    const inputs = tickets
      ? tickets.filter(t => !startHold(t) && !t.unavailable).map(t => ({ ...input, ticket: t.key }))
      : [{ ...input, ...extra }];
    const ids = inputs.map(item => startRun(item, origin));
    if (ids.some(Boolean)) accepted?.();
  };
  const all = limits === true || OVERRIDES.every(([id]) => Array.isArray(limits) && limits.includes(id));
  if (!all && !held) return submit();
  const target = tickets ? tickets.map(t => t.key).join(", ") : input.ticket || input.upstream || (input.epic ? "the Epic" : "the next eligible ticket");
  const message = all && `Start ${target}${preset ? " on " + preset.name : provider ? " on " + providerName(provider) : ""} without idle, quota reserve, label or provider limits. This includes providers set to Off.`;
  if (!held) return confirmAction({ title: "Override all limits?", label: "Override and start", message }, () => submit());
  const { holdReason = null, automationReady = false } = held, draft = `${input.ticket}\n${holdReason}`;
  confirmAction({ title: holdReason ? `Answer the hold on ${input.ticket}` : `Enable agent work on ${input.ticket}`, label: "Answer and run", message, quote: holdReason, choice: drafts.get(draft) ?? "",
    input: { label: holdReason ? "Answer" : "Answer (optional)", required: !!holdReason, maxLength: 4000, hint: "Saved as a comment on the ticket. Leave out passwords and keys.", onInput: (text) => drafts.set(draft, text) } },
  (text) => submit({ answer: { text: text.trim(), holdReason, automationReady: !!automationReady } }));
}

// The switch of a section with its own pause (queued runs, inbox triage, upstream reviews, CI repairs), for its page's actions.
export const SectionSwitch = ({ kind, label, on, off }) => html`<label class="automation"><${Switch} label=${label} checked=${live.value[kind]} disabled=${busy.value} onChange=${() => actions.toggle(kind)} /><b>${live.value[kind] ? on : off}</b></label>`;

export const modelOptions = () => [["auto", "Auto"], ...config.value.models.map((m) => [m.id, m.name])];

// Start bar: project key, dash, ticket number; model; override; start. An empty number means the next eligible ticket.
export function Composer({ initialTicket } = {}) {
  const linked = initialTicket !== undefined;
  // Every configured project: automatic work off does not stop a named start.
  const keys = [...new Set(config.value.projects.filter((p) => p.key).map((p) => p.key))];
  const [linkKey = "", linkNumber = ""] = (ticketKey(initialTicket ?? "") || "").split("-");
  // The project, model and overrides are kept between starts and restarts; a launch link names its own project.
  const [lastProject, setProject] = useViewState("start.project", linkKey || keys[0] || "", { restore: !linked });
  const project = linked || keys.includes(lastProject) ? lastProject : keys[0] || "";
  const [number, setNumber] = useState(linkNumber);
  const [savedModel, setModel] = useViewState("start.model", "auto");
  const model = modelOptions().some(([id]) => id === savedModel) ? savedModel : "auto";
  const [savedOverrides, setOverrides] = useViewState("start.overrides", OVERRIDES.map(([v]) => v));
  const overrides = Array.isArray(savedOverrides) ? savedOverrides.filter(v => OVERRIDES.some(([id]) => id === v)) : OVERRIDES.map(([v]) => v);
  const ticket = number.trim() ? `${project}-${number.trim()}` : "";
  const key = ticketKey(ticket);
  // A bad launch link starts invalid, but picking a project and typing a number repairs it.
  const invalid = linked && !key;
  const pending = pendingRun(ticket);
  const submit = (e) => {
    e.preventDefault();
    if (invalid || pending) return;
    requestStart({ ticket: key, model, overrideLimits: overrides.length === OVERRIDES.length || overrides }, undefined, () => { if (!linked) setNumber(""); });
  };
  const options = [...new Set([project, ...keys].filter(Boolean))].map((k) => [k, k]);
  return html`${invalid && html`<p class="alert" role="alert">Invalid ticket link. Enter a ticket key to continue.</p>`}<form class="composer" onSubmit=${submit}>
    <${Select} class="ticket-project" label="Ticket project" value=${project} onChange=${setProject} options=${options} />
    <input class="mono ticket-number" value=${number} onInput=${(e) => { const parsed = parseTicketInput(e.target.value, keys); if (parsed.project) setProject(parsed.project); setNumber(e.target.value = parsed.number); }} placeholder=${linked ? "number" : "next eligible"} required=${linked} inputmode="numeric" aria-label="Ticket number" title=${number ? `Ticket ${project}-${number}` : "Leave empty to start the next eligible ticket"} />
    <${Select} label="Model" value=${model} onChange=${setModel} options=${modelOptions()} />
    <${Select} multiple class="overrides" placeholder="Respect limits" label="Override limits" value=${overrides} onChange=${setOverrides} options=${OVERRIDES} summary=${(names) => names.length === OVERRIDES.length ? "Override all" : `Override ${names.length} of ${OVERRIDES.length}`} />
    <${Button} variant="primary" type="submit" icon="play" label=${key ? `Start ${key}` : "Start next eligible ticket"} disabled=${invalid || pending} />
  </form>`;
}

// A ticket that already has an open run or is the target of an active chain.
// Held queue rows carry a key without a tracker ID.
const sameTicket = (t) => { const key = ticketKey(t.key); return (id, otherKey) => (t.id && id === t.id) || (key && ticketKey(otherKey) === key); };
const openJob = (t) => { const matches = sameTicket(t); return jobs.value.some(j => matches(j.taskId, j.ticketKey) && isOpen(j)); };
export const openRun = (t) => { const matches = sameTicket(t); return openJob(t) || (statusSection("plans").value ?? []).some(p => p.state === "active" && p.target && matches(p.target.id, p.target.key)); };

// Why a ticket cannot be started from here right now, or null when it can.
export function startHold(t) {
  if (pendingRun(t.key)) return "A request for this ticket is already pending.";
  if (openRun(t)) return "This ticket already has an open run or active chain.";
  return null;
}

// Shared provider picker choices and plan provider display, used by Start options and Your queue.
export const PROVIDER_OPTIONS = [["auto", "Auto"], ...PROVIDERS.map(p => [p.driver, p.name])];
export const PROVIDER_ICONS = Object.fromEntries([["auto", "zap"], ...PROVIDERS.map(p => [p.driver, providerIcon(p.driver)])]);
export const planModel = (plan) => plan.provider ? providerName(plan.provider) : plan.model === "auto" ? "Auto" : config.value.models.find((m) => m.id === plan.model)?.name ?? plan.model;
export const planProviderIcon = (plan) => {
  if (plan.provider) return providerIcon(plan.provider);
  if (plan.model && plan.model !== "auto") {
    const preset = config.value.models.find((m) => m.id === plan.model);
    const driver = preset && knownDriver(preset.model.instanceId);
    if (driver) return providerIcon(driver);
  }
  return "zap";
};
export const planProviderBadge = (plan) => {
  const name = planModel(plan);
  return html`<span title=${`Provider: ${name}`}><${Icon} name=${planProviderIcon(plan)} /> ${name}</span>`;
};

// Manual starts share independent provider, model and limit override choices.
// Ticket lists share the choice. A model is one of the chosen provider's presets; a named preset carries its own provider,
// so a preset on an instance T3's catalog has not named yet is offered under no provider.
export const providerModels = (provider) => !provider || provider === "auto" ? [] : config.value.models.filter(m => knownDriver(m.model.instanceId) === provider);
export const startModel = (provider, model) => providerModels(provider).some(m => m.id === model) ? model : "auto";
export function planChoice(plan) {
  if (!plan) return { provider: "auto", model: "auto" };
  if (plan.model && plan.model !== "auto") {
    const preset = config.value.models.find((m) => m.id === plan.model);
    return { provider: (preset && knownDriver(preset.model.instanceId)) ?? "", model: plan.model };
  }
  return { provider: plan.provider ?? "auto", model: "auto" };
}
export function ProviderModelFields({ provider, model, onProvider, onModel, providerField, providerLabel = "Provider", modelLabel = "Model", named = true, disabled = false }) {
  const models = providerModels(provider), selected = startModel(provider, model);
  // A preset on a custom instance needs T3's catalog to find its provider. A failed read leaves those presets unoffered.
  const custom = config.value.models.some(m => !knownDriver(m.model.instanceId));
  useEffect(() => { if (provider !== "auto" && custom && !providers.value.length) catalog().catch(() => {}); }, [provider, custom]);
  return html`
    <div class="field">${providerField && html`<span class="field-label">${providerField}</span>`}
      <${Segmented} icons=${PROVIDER_ICONS} named=${named} label=${providerLabel} value=${provider} disabled=${disabled} onChange=${onProvider} options=${PROVIDER_OPTIONS} /></div>
    ${models.length > 0 && html`<div class="field"><span class="field-label">Model</span><${Select} label=${modelLabel} value=${selected} disabled=${disabled} onChange=${onModel} options=${[["auto", "Auto"], ...models.map(m => [m.id, m.name])]} /></div>`}
  `;
}
export const startOptions = () => {
  const provider = sessionProvider.value === "auto" ? undefined : sessionProvider.value;
  const model = startModel(sessionProvider.value, sessionModel.value);
  return { model, ...(provider && model === "auto" ? { provider } : {}), overrideLimits: sessionOverrides.value };
};
const startSummary = (provider, model) => provider === "auto" ? "Auto" : providerName(provider) + (model === "auto" ? "" : " · " + config.value.models.find(m => m.id === model).name);
// The limits a manual start overrides, as chips. `limits` narrows them to the ones the caller's actions use;
// `value` may be `true`, which is every limit.
export function OverrideChips({ value, onChange, limits, disabled }) {
  const shown = OVERRIDES.filter(([key]) => !limits || limits.includes(key)), keys = shown.map(([key]) => key);
  const all = OVERRIDES.map(([key]) => key).filter((key) => value === true || value?.includes(key));
  return html`<${Chips} label="Override limits" disabled=${disabled} value=${all.filter((key) => keys.includes(key))} onChange=${(next) => onChange([...all.filter((key) => !keys.includes(key)), ...next])} options=${shown.map(([key, name, icon]) => [key, html`<${Icon} name=${icon} /> ${name}`, `Override ${name.toLowerCase()}${key === "providers" ? ", including providers set to Off" : ""}`])} />`;
}

// What a manual start uses: a panel under one icon button, counting the overridden limits, or `dock`ed open beside the
// list. The page keeps the button in the app too, where the native rail has the filter and selection.
export function StartOptions({ limits, dock = false } = {}) {
  const anchor = useRef(), [open, setOpen] = useState(false);
  const provider = sessionProvider.value, model = startModel(provider, sessionModel.value), overrides = sessionOverrides.value.length;
  if (limits) return html`<${OverrideChips} value=${sessionOverrides.value} onChange=${setSessionOverrides} limits=${limits} />`;
  const summary = `${startSummary(provider, model)}, ${overrideText(sessionOverrides.value).toLowerCase()}`;
  const fields = html`
      <${ProviderModelFields} provider=${provider} model=${model} onProvider=${setSessionProvider} onModel=${setSessionModel} providerField="Start on" providerLabel="Start provider" modelLabel="Start model" named=${dock} />
      <div class="field"><span class="field-label">Override limits</span><${OverrideChips} value=${sessionOverrides.value} onChange=${setSessionOverrides} /></div>
  `;
  if (dock) return fields;
  return html`<span ref=${anchor} class="start-options"><${Button} size="sm" icon=${provider === "auto" ? "zap" : providerIcon(provider)} label=${`Start options: ${summary}`} aria-expanded=${open} onClick=${() => setOpen(!open)}>${overrides || null}<//></span>
    <${Popover} mounted class="start-options-panel" open=${open} onClose=${() => setOpen(false)} anchor=${anchor} label="Start options" width=${320}>
      ${fields}
    <//>`;
}

// Icon-only start of one ticket through the ordinary checks; `hold` names why it is disabled, `origin` the page that started it.
// A named start that passes every limit, for a ticket its queue, chain or Epic keeps waiting; the page's start options apply.
export const forceStart = (key) => requestStart({ ticket: key, ...startOptions(), overrideLimits: true });
export const runNow = (t, hold, origin, { overrideLimits = true, provider, model = "auto", held } = {}) => !startHold(t) && !hold ? requestStart({ ticket: t.key, model, overrideLimits, ...(provider ? { provider } : {}) }, origin, undefined, undefined, held) : null;
// What an answer has to clear on a ticket, or undefined when nothing it can clear holds it.
export const answerable = (t) => t.holdReason || t.automationReady === false ? { holdReason: t.holdReason || null, automationReady: !!t.automationReady } : undefined;
export const answerTitle = (held) => held.holdReason ? "Answer the hold and run" : "Enable agent work and run";
export function runSelected(tickets, origin, { overrideLimits, provider, model = "auto" }, accepted) {
  requestStart({ model, provider, overrideLimits }, origin, accepted, tickets);
}
export const RunNow = ({ ticket: t, hold, origin, overrideLimits = true, provider, model, held }) => html`<${Button} size="sm" icon class="next-run" aria-label=${`Run ${t.key} now`} disabled=${!!hold}
  title=${hold ?? (held ? answerTitle(held) : `${overrideText(overrideLimits)} and start this ticket now.`)}
  onClick=${() => runNow(t, hold, origin, { overrideLimits, provider, model, held })}><${Icon} name="play" /><//>`;

// A ticket refused by the scheduler can be investigated in a new T3 run after confirmation.
// An icon button named by its tooltip, offered wherever the hold is stated. `quiet` is for a list of several, where one
// accent button per row would shout. `onStart` runs once the request is on its way.
export const Investigate = ({ held: h, quiet, onStart }) => html`<${Button} size="sm" variant=${quiet ? undefined : "primary"} icon="search" class="investigate next-run" label=${`Investigate and fix in ${runtimeShortName()}`} disabled=${!!pendingRun(h.key) || openJob(h)}
  onClick=${() => confirmAction({ title: `Investigate ${h.key} in ${runtimeShortName()}?`, message: h.conflict === "artifacts"
    ? `A Forge run in a new ${runtimeShortName()} thread closes the ticket if its work already merged, delivers unmerged work, or removes clean abandoned branches, worktrees and threads so the ticket can start again. Active sessions are left alone.`
    : `A Forge run in a new ${runtimeShortName()} thread checks why the ticket cannot start and asks you if it needs a decision.`, label: "Start run" },
    () => { if (startRun({ ticket: h.key, reconcile: true, ...startOptions(), overrideLimits: true })) onStart?.(); })} />`;
