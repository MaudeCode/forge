import { html, useRef, useState, useLayoutEffect, signal, useEffect } from "../lib/h.js";
import { confirmAction } from "../lib/confirmation.js";
import { queueTickets, queueHeld } from "../lib/format.js";
import { busy, actions, statusSection, live } from "../lib/store.js";
import { ActionRow, Button, Mark, RelativeTime, Page, Section, Dialog } from "../ui/index.js";
import { startHold, SectionSwitch, StartOptions, OverrideChips, planChoice, planProviderIcon, startModel, ProviderModelFields } from "./StartControls.js";

export const planProgress = (plan) => {
  const all = plan.target ? [...plan.tickets, plan.target] : plan.tickets;
  const done = all.filter((t) => t.done).length;
  const dismissed = all.filter((t) => !t.done && plan.dismissed?.includes(t.id)).length;
  return `${done} of ${all.length} done${dismissed ? ` · ${dismissed} dismissed` : ""}`;
};
export const CancelPlan = ({ plan, title, label, icon = "x", class: extra, danger }) => html`<${Button} variant=${danger ? "danger" : "ghost"} size="sm" icon=${icon} label=${label} class=${`btn-icon ${extra ?? ""}`} disabled=${busy.value} onClick=${() => confirmAction({ title, message: "Tickets already running finish on their own.", label }, () => actions.cancelPlan(plan.id))}><span class="next-action-label">${label}</span><//>`;
export const DismissPlanTicket = ({ planIds, ticket, class: extra }) => {
  const ids = [...new Set(Array.isArray(planIds) ? planIds : [planIds])].filter(Boolean);
  if (!ids.length || !ticket?.id) return null;
  const key = ticket.key || "ticket", multi = ids.length > 1;
  const label = multi ? `Dismiss ${key} from active plans` : `Dismiss ${key} from plan`;
  return html`<${Button} variant="ghost" size="sm" icon="x" label=${label} class=${`dismiss-plan-ticket ${extra ?? ""}`} disabled=${busy.value}
    onClick=${() => confirmAction({
      title: multi ? `Dismiss ${key} from ${ids.length} active plans?` : `Dismiss ${key} from this plan?`,
      message: "The plan skips this ticket and stops waiting on it. Kanvil is unchanged.",
      label: "Dismiss",
    }, () => actions.dismissPlanTicket(ids, ticket.id, key))} />`;
};

// The bar that opens a ticket's or an Epic's panel, under its head: where it stands in Forge, in a mark and a few
// words, and what can be done about it. It stays at the panel's top while the text under it scrolls.
// `context` adds commands to its menu alone, for controls the panel shows in place.
export const PanelBar = ({ tone, progress, label, detail, options, context, children }) => html`<${ActionRow} class="panel-bar" label="Panel actions" menu=${html`${context}${children}`} copy=${{ label: "Link", text: location.href }}>
  <span class="panel-standing">${label && html`<${Mark} tone=${tone} progress=${progress} label=${label} /><b>${label}</b>${detail && html`<span>${detail}</span>`}`}</span>
  <span class="panel-actions">${options}${children}</span>
<//>`;

// All Queue views have the same heading, view switch and start controls. Use the
// width of the list beside an open ticket, not the width of the whole display. The queue's switch leads every
// view's page controls, so a hold can be seen and released from any view.
export function QueuePage({ tools, children, ...props }) {
  const frame = useRef();
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    // Docking changes the observed height. Measure once before paint and keep later
    // layout writes outside ResizeObserver delivery, as in SaveBar.
    const element = frame.current;
    const measure = () => setWide(element.clientWidth > 1060);
    let pending;
    measure();
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(pending);
      pending = requestAnimationFrame(measure);
    });
    observer.observe(element);
    return () => { observer.disconnect(); cancelAnimationFrame(pending); };
  }, []);
  const up = statusSection("upNext").value;
  const queued = (statusSection("plans").value ?? []).filter(p => p.state === "active");
  const counts = statusSection("queueCounts").value;
  const ready = up ? queueTickets(up).filter(t => !startHold(t)).length : counts?.ready;
  const held = up ? queueHeld(up).filter(t => !startHold(t)).length : counts?.held;
  const summary = ready != null && html`<span class="queue-summary">
    <span><b>${queued.length}</b> queued</span>
    <span><b>${ready}</b> ready</span>
    <span><b>${held}</b> held</span>
  </span>`;
  const { onAt, offAt } = live.value.schedule;
  const queueSwitch = html`<${SectionSwitch} kind="queue" label="Queued runs" on=${offAt ? html`Holds <${RelativeTime} at=${offAt} form="in" />` : "Queue on"} off=${onAt ? html`Starts <${RelativeTime} at=${onAt} form="in" />` : "Queue held"} />`;
  return html`<div ref=${frame}>
    <${Page} ...${props} title="Queue" pinned lead=${summary} actions=${queueSwitch} tools=${html`${tools}${!wide && html`<${StartOptions} />`}`}>
      <div class=${wide ? "queue-columns" : "queue-body"}>
        <div class="queue-list">${children}</div>
        ${wide && html`<aside><h2>Start options</h2><${StartOptions} dock /></aside>`}
      </div>
    <//>
  </div>`;
}

// The Queue page's lists the owner closed in this browser: `queue.` names, Epic states and project IDs.
const FOLDED = "factoryEpicGroups";
const folded = signal((() => {
  try { const v = JSON.parse(globalThis.localStorage?.getItem(FOLDED) ?? "null"); return Array.isArray(v) ? v : []; } catch { return []; }
})());
// A details element also reports the open state it is drawn with, so only a change is kept.
export const foldTo = (id, open) => {
  if (folded.value.includes(id) !== open) return;
  folded.value = open ? folded.value.filter((k) => k !== id) : [...folded.value, id];
  try { globalThis.localStorage?.setItem(FOLDED, JSON.stringify(folded.value)); } catch { /* private window: the choice lasts until reload */ }
};
// One list of the Queue page. It closes and opens anywhere on its title bar, and stays as the owner left it.
export const Fold = ({ id, title, class: extra, children, ...section }) => html`<${Section} ...${section} title=${html`<h2>${title}</h2>`} collapsible class=${`fold ${extra ?? ""}`}
  open=${!folded.value.includes(id)} onToggle=${(e) => foldTo(id, e.currentTarget.open)}>${children}<//>`;

export const planName = (p) => p.epic ? `Epic ${p.epic.title}` : p.queued ? p.target.key : `chain to ${p.target.key}`;
// The active plan being changed, and whether it is what it runs on or what it overrides. App shows one editor for every
// row and menu that offers the change; an Epic's panel has the same controls in place.
const editing = signal(null);
export const EditPlan = ({ plan }) => [["provider", planProviderIcon(plan)], ["overrides", "meter"]].map(([field, icon]) => html`<${Button} key=${field} variant="ghost" size="sm" icon=${icon} class="btn-icon next-run"
  label=${`Change ${field} for ${planName(plan)}`} disabled=${busy.value} onClick=${() => { editing.value = { id: plan.id, field }; }}><span class="next-action-label">Change ${field}</span><//>`);
export function PlanEditor() {
  const { id, field } = editing.value ?? {}, onClose = () => { editing.value = null; };
  const plan = id && (statusSection("plans").value ?? []).find((p) => p.id === id && p.state === "active");
  const initial = planChoice(plan), saved = JSON.stringify(plan?.overrideLimits);
  const [provider, setProvider] = useState(initial.provider);
  const [model, setModel] = useState(initial.model);
  const [limits, setLimits] = useState([]);
  useEffect(() => {
    if (!plan) return;
    setProvider(initial.provider);
    setModel(initial.model);
    setLimits(plan.overrideLimits);
  }, [plan?.id, field, plan?.provider, plan?.model, saved]);
  useEffect(() => {
    if (plan && !provider && initial.provider) setProvider(initial.provider);
  }, [plan?.id, initial.provider]);
  const nextModel = startModel(provider, model);
  const nextProvider = nextModel === "auto" && provider && provider !== "auto" ? provider : undefined;
  const changed = !!plan && (field === "overrides" ? JSON.stringify(limits) !== saved
    : !!provider && (nextModel !== plan.model || nextProvider !== plan.provider));
  const save = async () => {
    if (!changed) return;
    if (await (field === "overrides" ? actions.planOverrides(plan.id, limits) : actions.planProvider(plan.id, { provider: nextProvider, model: nextModel }))) onClose();
  };
  return html`<${Dialog} open=${!!plan} onClose=${onClose} title=${plan ? `Change ${field} for ${planName(plan)}` : "Change plan"}
    actions=${html`<${Button} variant="ghost" onClick=${onClose}>Cancel<//>
      <${Button} variant="primary" disabled=${busy.value || !changed} onClick=${save}>Save<//>`}>
    ${plan && html`
      ${field === "overrides" ? html`<div class="field"><${OverrideChips} value=${limits} disabled=${busy.value} onChange=${setLimits} /></div>`
        : html`<${ProviderModelFields} provider=${provider} model=${model} disabled=${busy.value}
        onProvider=${(next) => { setProvider(next); setModel("auto"); }}
        onModel=${setModel} />`}
      ${!plan.queued && html`<p class="hint">Applies to tickets started next.</p>`}
    `}
  <//>`;
}
