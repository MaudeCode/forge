import { html, useMemo, useState, useEffect, useRef } from "../lib/h.js";
import { ORDERS, matchesRunFilters, projectsByUse, PROVIDERS, DIFFICULTIES, PRIORITIES, providerIcon } from "../lib/format.js";
import { search, route, railPage, nativeFiltersEnabled, useRailCommand } from "../lib/router.js";
import { projectUse, noteProjectUse, config, busy } from "../lib/store.js";
import { ActionRow, Segmented, Check, Dialog, Popover, Icon, Field, Chips, Button, Select, Toggle, Bars } from "../ui/index.js";

export { matchesRunFilters };

// A list's sort, from `ORDERS`; newest or oldest first unless `options` names others. It sits in the list's filter panel, named `label`.
const TIME_ORDERS = ["newest", "oldest"];
export const orderOptions = (ids = TIME_ORDERS) => ids.map((id) => [id, ORDERS[id][0]]);
export const OrderChoice = ({ label, value, onChange, disabled, options }) => html`<${Segmented} named label=${label} value=${value} onChange=${onChange} disabled=${disabled} icons=${Object.fromEntries(Object.entries(ORDERS).map(([id, [, icon]]) => [id, icon]))} options=${orderOptions(options)} />`;

// Selection mode for a list, by row ID. `ids` are the rows on the page that can be picked, in order: a row that leaves
// them leaves the selection. `picked` holds the chosen IDs still on the page, in that order.
export function useSelection(ids) {
  const [selecting, setSelecting] = useState(false), [selected, setSelected] = useState([]);
  const listed = JSON.stringify(ids.toSorted());
  useEffect(() => {
    const live = new Set(JSON.parse(listed));
    setSelected((previous) => previous.every((id) => live.has(id)) ? previous : previous.filter((id) => live.has(id)));
  }, [listed]);
  const picked = ids.filter((id) => selected.includes(id)), clear = () => setSelected([]);
  return {
    selecting, ids, picked, clear,
    toggleMode: () => { setSelecting(!selecting); clear(); },
    toggle: (id) => setSelected((previous) => previous.includes(id) ? previous.filter((x) => x !== id) : [...previous, id]),
    toggleAll: () => setSelected(picked.length === ids.length ? [] : ids),
  };
}
// The bar over a list in selection mode: every row at once, the count, and the bulk actions as children. `what` names the rows.
export const SelectionBar = ({ selection: { ids, picked, toggleAll }, what, disabled, children }) => html`<${ActionRow} class="selection-bar" label="Selection actions"
  menu=${html`<${Button} icon="checklist" label=${picked.length === ids.length ? "Clear selection" : `Select visible ${what}`} disabled=${disabled} onClick=${toggleAll} />${children}`}>
  <${Check} label="Select visible" aria-label=${`Select visible ${what}`} checked=${picked.length > 0 && picked.length === ids.length} indeterminate=${picked.length > 0 && picked.length < ids.length} disabled=${disabled} onChange=${toggleAll} />
  <span class="muted">${picked.length} selected</span>
  ${children}
<//>`;
// One row's checkbox, shown only in selection mode.
export function SelectionCheck({ selection: { selecting, picked, toggle, toggleMode }, id, name, disabled = busy.value, menu }) {
  const checked = picked.includes(id);
  const change = () => {
    if (!selecting) toggleMode();
    toggle(id);
  };
  return menu
    ? html`<${Button} icon=${checked ? "dash" : "check"} label=${`${checked ? "Deselect" : "Select"} ${name}`} disabled=${disabled} onClick=${change} />`
    : selecting && html`<${Check} aria-label=${`Select ${name}`} checked=${checked} disabled=${disabled} onChange=${change} />`;
}

// Shared by ticket, session, report and run lists. Keep only filter fields and the sort in the
// address. Never carry panel parameters or view choices across destinations.
const facetsInAddress = ["projects", "tags", "tagsNot", "sessions", "priorities", "difficulties", "providers", "epicTickets"];
export function writeAddress(values) {
  const url = new URL(location.href);
  for (const [key, list] of Object.entries(values)) {
    url.searchParams.delete(key);
    for (const item of list) if (item) url.searchParams.append(key, item);
  }
  if (url.search === location.search) return;
  window.history.replaceState(window.history.state, "", url);
  search.value = url.search;
}
// The filters and search in an address's query string.
export function filtersIn(address) {
  const params = new URLSearchParams(address);
  const filters = Object.fromEntries(facetsInAddress.filter(k => params.has(k)).map(k => [k, params.getAll(k)]));
  if (params.get("tagMode") === "and") filters.tagMode = "and";
  return { filters, query: params.get("q") ?? "" };
}
export function useListFilters() {
  const [filters, setFilters] = useState(() => filtersIn(location.search).filters);
  const [query, setQuery] = useState(() => filtersIn(location.search).query);
  return [filters, value => {
    setFilters(value);
    writeAddress({ ...Object.fromEntries(facetsInAddress.map(k => [k, value[k] ?? []])), tagMode: [value.tagMode] });
  }, query, value => { setQuery(value); writeAddress({ q: [value] }); }];
}
// Up next and Epics have an order of their own to fall back on; Sessions and Reports list newest first.
// Epics add By project, their default, which groups them instead of sorting.
export const QUEUE_ORDERS = ["queue", "priority", "newest", "oldest"], EPIC_ORDERS = [...QUEUE_ORDERS, "project"], TICKET_ORDERS = ["priority", "newest", "oldest"];
// A list's sort, one of `options` (ids in ORDERS). The address keeps it, so it carries across views; a sort
// this view does not offer reads as `fallback`.
export function useListOrder(options = TIME_ORDERS, fallback = "newest") {
  const [order, setOrder] = useState(() => new URLSearchParams(location.search).get("order"));
  return [options.includes(order) ? order : fallback, value => { setOrder(value); writeAddress({ order: [value] }); }];
}
// What a Queue view switch carries to the next view: search, the filters every view has, the Epic tickets choice, and the sort.
// The Session facet stays with Sessions.
const carried = ["q", "projects", "tags", "tagsNot", "tagMode", "priorities", "difficulties", "epicTickets", "order"];
export function carryListFilters(href) {
  const from = new URLSearchParams(location.search), url = new URL(href, location.href);
  for (const key of carried) {
    url.searchParams.delete(key);
    for (const value of from.getAll(key)) url.searchParams.append(key, value);
  }
  return url.pathname + url.search;
}

// One filter with search for every ticket and run list. `rows` are everything the list could
// show, so project and tag choices narrow each other to combinations that exist; `providers` adds the provider facet.
// Tags are picked twice: the ones a row must carry, and the ones that hide a row.
// `order` is the list's sort control; it leads the filter panel, which stays mounted so the choice is always in the page.
// `epics` offers the Epic tickets choice for lists whose rows carry `epicId`: they are hidden until it is on.
export function RunFilters({ rows, filters, query, onFilters: setListFilters, onQuery, onState, providers = false, sessions = false, epics = false, facets, order, searchLabel = "Find a ticket", filterLabel = "Filter runs", activeCount }) {
  const [open, setOpen] = useState(false);
  // The web panel applies picks at once, so it keeps the project order it opened with. The native sheet
  // records picks only on Apply, so it always reads the current order.
  const frozen = useRef(null);
  frozen.current = open ? frozen.current ?? projectUse.value : null;
  const usage = frozen.current ?? projectUse.value;
  const onFilters = next => {
    noteProjectUse((next.projects ?? []).filter(id => !(filters.projects ?? []).includes(id)));
    setListFilters(next);
  };
  const button = useRef();
  const searchInput = useRef();
  const change = (key, value) => onFilters({ ...filters, [key]: value });
  const active = activeCount ?? ["projects", "tags", "tagsNot", "difficulties", "priorities", ...(providers ? ["providers"] : []), ...(sessions ? ["sessions"] : []), ...(epics ? ["epicTickets"] : [])].filter(key => filters[key]?.length).length;
  const badge = active + Number(!!query.trim());
  const projects = config.value.projects;
  function catalog(selection) {
    const sessionNames = new Map(sessions ? rows.flatMap(row => row.sources ?? []).map(source => [source.threadId, source.title || "Untitled session"]) : []);
    for (const id of sessions ? selection.sessions ?? [] : []) if (!sessionNames.has(id)) sessionNames.set(id, "Session no longer listed");
    const sessionOptions = [...sessionNames].sort((a, b) => a[1].localeCompare(b[1]));
    // Project and tag choices narrow each other: only tags seen in the chosen projects, only projects that have the chosen tags.
    // The choices come from the rows the list can show, so the Epic tickets choice applies to them as well.
    const picked = (key) => selection[key] ?? [], epicTickets = picked("epicTickets");
    const tags = [...new Set([...picked("tags"), ...picked("tagsNot"), ...rows.filter(row => matchesRunFilters(row, { projects: picked("projects"), epicTickets })).flatMap(row => row.labels ?? [])])].sort();
    const tagOptions = tags.map(tag => [tag, tag]);
    const projectOptions = projectsByUse(projects, usage, rows).filter(p => !picked("tags").length || picked("projects").includes(p.trackerProjectId) || rows.some(row => row.projectId === p.trackerProjectId && matchesRunFilters(row, { tags: picked("tags"), tagMode: Array.isArray(selection.tagMode) ? selection.tagMode[0] : selection.tagMode, tagsNot: picked("tagsNot"), epicTickets })));
    return { sessionOptions, tagOptions, projectOptions: projectOptions.map(p => [p.trackerProjectId, p.name]) };
  }
  const needed = !facets && (open || badge > 0);
  const choices = useMemo(() => needed ? catalog(filters) : null, [needed, rows, filters, sessions, projects, usage]);
  const { sessionOptions = [], tagOptions = [], projectOptions = [] } = choices ?? {};
  const drivers = PROVIDERS.map(p => [p.driver, p.name]);
  const tagModes = [["or", "ANY"], ["and", "ALL"]];
  const epicChoice = [["show", "Include Epic tickets"]];
  const picked = key => filters[key] ?? [];
  const anyTags = picked("tags").length + picked("tagsNot").length > 0;

  // Native edits stay in a draft until Apply. Recompute dependent choices with the same catalog as the web form.
  function editFilters({ values, text = query, apply = false } = {}) {
    const selection = values ?? filters;
    // The native sheet can request its initial choices while the web panel is closed.
    const options = !facets && (values || !choices ? catalog(selection) : choices);
    const fields = [];
    const field = (key, label, choices, selected = selection[key] ?? [], multiple = true, reset = []) => {
      const emptyLabel = key === "tagsNot" ? "None" : "Any";
      fields.push({ key, label, emptyLabel, reset, options: choices.map(([id, title]) => ({ id, title })), selected, multiple });
    };
    const mode = values ? values.tagMode?.[0] : filters.tagMode;
    if (order) field("order", order.label, orderOptions(order.options), values?.order ?? [order.value], false, values?.order ?? [order.value]);
    if (facets) {
      for (const { key, label, options } of facets) {
        field(key, label, options, values?.[key] ?? [filters[key]], false, [options[0][0]]);
      }
    } else {
      if (sessions) field("sessions", "Session", options.sessionOptions);
      if (epics) field("epicTickets", "Epic tickets", epicChoice);
      field("projects", "Project", options.projectOptions);
      field("tags", "Tags", options.tagOptions);
      field("tagsNot", "Without tags", options.tagOptions);
      if ((selection.tags ?? []).length > 1) field("tagMode", "Match tags", tagModes, [mode ?? "or"], false);
      field("difficulties", "Difficulty", DIFFICULTIES);
      field("priorities", "Priority", PRIORITIES);
      if (providers) field("providers", "Provider", drivers);
    }
    if (apply) {
      const next = Object.fromEntries(fields.filter(f => f.multiple && f.selected.length).map(f => [f.key, f.selected]));
      if (next.tags?.length > 1 && mode === "and") next.tagMode = "and";
      for (const facet of facets ?? []) next[facet.key] = values?.[facet.key]?.[0] ?? facet.options[0][0];
      // A no-op Apply must keep the list's filter object and its expanded result window.
      const changed = fields.some(({ key, multiple, selected }) => {
        if (key === "order") return false;
        if (!multiple) return selected[0] !== (filters[key] ?? (key === "tagMode" ? "or" : undefined));
        const previous = filters[key] ?? [];
        return selected.length !== previous.length || selected.some(id => !previous.includes(id));
      });
      if (values?.state?.length) onState?.(values.state[0]);
      if (changed) onFilters(next);
      if (text !== query) onQuery(text);
      if (order && order.value !== values?.order?.[0] && orderOptions(order.options).some(([id]) => id === values?.order?.[0])) order.onChange(values.order[0]);
    }
    return { text, searchLabel, fields };
  }
  const eligible = ["/queue", "/runs"].includes(railPage.value) ||
    (nativeFiltersEnabled.value && ["/sources", "/cleanup"].includes(railPage.value));
  const inRail = useRailCommand(eligible, "filter", "Filter",
    "line.3.horizontal.decrease", () => setOpen(true), { badge, editFilters });
  const FilterPanel = inRail ? Dialog : Popover;
  // Few options get a row of named chips; projects and tags, which grow, get a multi-pick dropdown.
  const glyph = (value, icon, title) => [value, html`<${Icon} name=${icon} /> ${title}`, title];
  const chips = (key, label, options) => html`<${Field} group label=${label}><${Chips} label=${label} value=${filters[key] ?? []} options=${options} onChange=${value => change(key, value)} /><//>`;
  const searchField = (close, focus) => html`<input ref=${searchInput} autofocus=${!inRail} class="mono search" value=${query} onInput=${e => onQuery(e.target.value)}
    onKeyDown=${e => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); close(); focus?.(); } }} placeholder=${searchLabel} aria-label=${searchLabel} />
    <${Button} size="sm" variant="ghost" icon="x" label="Clear search" disabled=${!query} onClick=${() => { onQuery(""); searchInput.current.focus(); }} />`;
  const activeFields = badge ? editFilters().fields.filter(f => f.key !== "order" && f.key !== "tagMode") : [];
  const chip = (text, clear) => html`<button type="button" title=${"Remove " + text} aria-label=${"Remove " + text} onClick=${clear}><span>${text}</span><${Icon} name="x" /></button>`;
  return html`${!inRail && html`<span ref=${button}><${Button} size="sm" icon="filter" class="list-filter" label=${`${filterLabel}${badge ? `, ${badge} active` : ""}`} aria-expanded=${open} aria-pressed=${badge > 0} onClick=${() => setOpen(v => !v)}>${badge || null}<//></span>`}
    ${badge > 0 && html`<span class="filter-chips">
      ${query && chip(query, () => onQuery(""))}
      ${activeFields.map(f => f.selected.filter(id => id && !f.reset.includes(id)).map(id => {
        const title = (f.key === "tagsNot" ? "Without " : "") + (f.options.find(o => o.id === id)?.title ?? id);
        return chip(title, () => change(f.key, f.multiple ? f.selected.filter(other => other !== id) : f.reset[0]));
      }))}
    </span>`}
    <${FilterPanel} title="Filters" mounted=${!!order} open=${open} onClose=${() => setOpen(false)} anchor=${button} label="Filters" width=${380}>
      ${open && html`<div class="rail-search">${searchField(() => setOpen(false), () => button.current?.querySelector("button")?.focus())}</div>`}
      ${order && html`<${Field} group label="Order"><${OrderChoice} ...${order} /><//>`}
      ${facets ? facets.map(({ key, label, options }) => html`<${Field} group label=${label}>
        <${Select} label=${label} value=${filters[key]} onChange=${v => change(key, v)} options=${options} /><//>`) : html`
      ${epics && html`<${Toggle} label=${epicChoice[0][1]} checked=${picked("epicTickets").includes("show")} onChange=${e => change("epicTickets", e.target.checked ? ["show"] : [])} />`}
      ${sessions && html`<${Field} group label="Session"><${Select} multiple placeholder="Any" label="Session" value=${filters.sessions ?? []} options=${sessionOptions} onChange=${value => change("sessions", value)} /><//>`}
      <${Field} group label="Project"><${Select} multiple placeholder="Any" label="Project" value=${filters.projects ?? []} options=${projectOptions} onChange=${value => change("projects", value)} /><//>
      <${Field} group label="Tags">
        <div class="tags-pick">
          <${Select} multiple placeholder="Any" label="Tags" value=${filters.tags ?? []} options=${tagOptions} onChange=${value => change("tags", value)} />
          ${(filters.tags?.length ?? 0) > 1 && html`<${Segmented} label="Match tags" value=${filters.tagMode ?? "or"} onChange=${value => change("tagMode", value)} options=${tagModes} />`}
          ${anyTags && html`<${Button} variant="ghost" size="sm" icon="x" label="Clear tags" onClick=${() => onFilters({ ...filters, tags: [], tagsNot: [] })} />`}
        </div>
        <div class="tags-pick">
          <span class="muted small" aria-hidden="true">Without</span>
          <${Select} multiple placeholder="None" label="Without" value=${filters.tagsNot ?? []} options=${tagOptions} onChange=${value => change("tagsNot", value)} />
        </div>
      <//>
      ${chips("difficulties", "Difficulty", DIFFICULTIES.map(([value, name]) => [value, html`<${Bars} level=${value} /> ${name}`, name]))}
      ${chips("priorities", "Priority", PRIORITIES.map(([id, title, icon]) => glyph(id, icon, title)))}
      ${providers && chips("providers", "Provider", drivers.map(([id, title]) => glyph(id, providerIcon(id), title)))}
      `}
      ${badge > 0 && html`<${Button} variant="ghost" size="sm" icon="x" label="Clear all filters" onClick=${() => { onFilters({}); onQuery(""); }} />`}
    <//>`;
}

// The button that enters and leaves a list's selection mode (`useSelection`); `what` names its rows. The Queue page's
// button moves to the app's rail. Bulk actions stay next to the selected rows, in `SelectionBar`.
export function TicketSelection({ selection: { selecting, toggleMode: onChange }, what = "tickets", disabled = busy.value }) {
  const name = selecting ? `Done selecting ${what}` : `Select ${what}`;
  const inRail = useRailCommand(route.value.path === "/queue", selecting ? "done" : "select", name,
    selecting ? "checkmark" : "checklist", onChange, { disabled });
  return !inRail && html`<${Button} size="sm" icon=${selecting ? "check" : "checklist"} label=${name} aria-pressed=${selecting} disabled=${disabled} onClick=${onChange} />`;
}
