// Every run Forge has made, and one run in full.
import { useEffect, useLayoutEffect, useMemo, html } from "../lib/h.js";
import { runsList } from "../lib/format.js";
import { useViewState } from "../lib/router.js";
import { loadHistory, message, history, jobs } from "../lib/store.js";
import { Page, Segmented, Empty, PanelGrip } from "../ui/index.js";
import { useListFilters, useListOrder, writeAddress, RunFilters } from "../components/ListFilters.js";
import { RunList } from "../components/Rows.js";
import { RunDetail } from "../components/RunDetail.js";

const RUNS_PAGE = 100;
export function Runs({ id } = {}) {
  useEffect(() => {
    loadHistory().catch((e) => message(e.message, true));
  }, []);
  const params = new URLSearchParams(location.search);
  const [state, setState] = useViewState("runs.state", params.get("state") ?? "open", { restore: !params.size });
  useLayoutEffect(() => {
    if (!id && state !== "open" && !new URLSearchParams(location.search).has("state")) writeAddress({ state: [state] });
  }, [id, state]);
  const changeState = value => { setState(value); writeAddress({ state: [value] }); };
  const [filters, setFilters, query, setQuery] = useListFilters();
  const [order, setOrder] = useListOrder();
  // The list is built only when one of these inputs changes.
  const { all, counts, list } = useMemo(() => runsList(history.value, jobs.value, { state, filters, query, order }), [history.value, jobs.value, state, filters, query, order]);
  // The list renders a window of rows; a new tab, filter, search or order starts it again.
  const view = [state, JSON.stringify(filters), query, order];
  const [shown, setShown] = useViewState("runs.shown", { view, size: RUNS_PAGE });
  const same = shown.view.every((v, i) => v === view[i]);
  useEffect(() => {
    if (!same) setShown({ view, size: RUNS_PAGE });
  }, [same, ...view]);
  const size = same ? shown.size : RUNS_PAGE;
  // A run opened by its address beyond the window widens it to that run's page.
  const at = id ? list.findIndex((j) => j.id === id) : -1;
  const limit = Math.max(size, Math.ceil((at + 1) / RUNS_PAGE) * RUNS_PAGE);
  // With no run named in the address, the first run listed is shown beside the list.
  const selected = id ?? list[0]?.id;
  return html`<div class=${`runs-split${id ? " has-run" : ""}`}>
  <div class="runs-list"><${Page} class="runs" title="Runs" count=${list.length} tools=${html`<${RunFilters} rows=${all} filters=${filters} query=${query} onFilters=${setFilters} onQuery=${setQuery} onState=${changeState} providers order=${{ label: "Start order", value: order, onChange: setOrder }} />`}>
    <${Segmented}
      fitCounts label="State"
      value=${state}
      onChange=${changeState}
      options=${[["open", "Open", counts.open], ["waiting", "Needs you", counts.waiting], ["complete", "Finished", counts.complete], ["dismissed", "Settled", counts.dismissed], ["all", "All", counts.all]]}
    />
    ${history.value === null && !jobs.value.length
        ? html`<${Empty}>Loading runs.<//>`
        : list.length
          ? html`<${RunList} list=${list} selected=${selected ?? ""} limit=${limit} pageSize=${RUNS_PAGE} onMore=${() => setShown({ view, size: limit + RUNS_PAGE })} />`
          : html`<${Empty}>No runs match.<//>`}
  <//></div>
  <${PanelGrip} runs />
  <div class="runs-detail" data-run=${id}>${selected ? html`<${RunDetail} id=${selected} />` : html`<${Page} narrow><${Empty}>No run to show.<//><//>`}</div>
  </div>`;
}
