// Installed at document end on the configured Forge origin. Reuse the live
// router and store so switching native tabs keeps one page and one event stream.
(async () => {
  const router = await import(new URL("/lib/router.js", location.origin).href);
  const { actions, operations, startCleanup, stopCleanupQueue, loadRun, history: archive, statusSection, authenticated, connection, dashboard, jobs, dirty, waitingCount, issueCount, unavailable, retryConnection } = await import(new URL("/lib/store.js", location.origin).href);
  const { theme, choose, THEMES, APPEARANCES } = await import(new URL("/lib/theme.js", location.origin).href);
  const destination = ([path, name, , symbol]) => ({ path, name, symbol });
  const tabs = router.TABS.map(destination);
  // An older server has no MORE_PAGES, tabBadge or counts: its tabs work without them.
  const more = (router.MORE_PAGES ?? []).map(destination);
  const controls = tabs.find(tab => tab.path === "/controls");
  if (controls) document.documentElement.classList.add("factory-rail");
  const send = window.webkit.messageHandlers.factoryRail;
  const style = new CSSStyleSheet();
  style.replaceSync(`
    .shell.phone { padding-bottom: 0 }
    .shell .tabbar, .shell .side nav, .shell .side-head > button { display: none }
    .shell:not(.phone) { display: flex; flex-direction: column }
    .shell:not(.phone) > .side {
      position: static; flex-direction: row; align-items: center; height: auto;
      padding: var(--space-2) var(--gutter-left); border: 0; overflow: visible
    }
    .shell .side-run, .shell.rail .side-run, .shell.rail .auto { flex-direction: row }
    .shell .side-foot { position: static; padding: 0; margin: 0 0 0 auto }
    .shell > .content { flex: 1 }
    .runs-detail[inert] { visibility: hidden }
  `);
  const pageActions = () => controls && authenticated.value && !unavailable?.value
    && !document.querySelector("dialog:modal")
    ? [...(router.RAIL_ACTIONS?.[router.railPage?.value ?? router.route.value.path] ?? []),
       ...(router.railCommands?.value ?? []).filter(action => action.scope === location.pathname + location.search)]
    : [];
  // Only a dashboard with a measured, selected detail can host a native pane.
  // Toolbar and panel ownership stay with the same router, even through a fold.
  let observed, covered, previousJob, revision = 0;
  const layout = new ResizeObserver(() => refresh());
  function detailState(id, split, obscured, ticket) {
    const pane = ticket ? document.querySelector("dialog.ticket-panel[open]") :
      id && document.querySelector("main:not([hidden]) .runs-detail[data-run]");
    if (observed !== pane) {
      layout.disconnect();
      observed = pane;
      if (pane) layout.observe(pane);
    }
    if (ticket && pane?.clientWidth) {
      const side = pane.classList.contains("split-panel") || pane.classList.contains("docked");
      return { ticket: true, id: ticket, revision: listRevision,
        width: side ? Math.min(1, pane.getBoundingClientRect().width / innerWidth) : 1,
        hidden: !!(dirty?.value || unavailable?.value || document.querySelector("dialog:modal:not(.ticket-panel), :popover-open")) };
    }
    if (!pane || ticket || pane.dataset.run !== id || !pane.clientWidth) return null;
    const job = jobs?.value.find(item => item.id === id);
    const key = JSON.stringify([id, job?.state, job?.label, job?.title, job?.createdAt, job?.reason, job?.prUrls,
      job?.thread?.status, job?.thread?.pendingId, statusSection?.("journal").value?.find(event => event.jobId === id)?.id]);
    if (key !== previousJob) { previousJob = key; revision++; }
    // During rotation innerWidth can still describe the previous display.
    // Measure both sides in the same layout pass.
    return { id, revision, width: split ? pane.getBoundingClientRect().width / pane.parentElement.getBoundingClientRect().width : 1,
      hidden: !!(obscured || dirty?.value || unavailable?.value || document.querySelector("dialog:modal, :popover-open")) };
  }
  let queued = false, listRevision = 0, settingsRevision = 0;
  for (const key of ["repairs", "upstreams", "discovery", "sessionTickets", "milestones", "triageStreams"])
    statusSection?.(key).subscribe(() => { settingsRevision++; refresh(); });
  statusSection?.("triageReports").subscribe(() => { listRevision++; settingsRevision++; refresh(); });
  for (const source of [jobs, archive, ...["pinnedEpics", "plans", "recent", "upNext", "triageMatches", "triageResults", "ticketKeyRevision"].map(key => statusSection?.(key))])
    source?.subscribe(() => { listRevision++; refresh(); });
  statusSection?.("journal").subscribe(refresh);
  for (const source of [operations, statusSection?.("cleanupRevision")])
    source?.subscribe(() => { if (location.pathname === "/cleanup") { listRevision++; refresh(); } });
  let lastPayload;
  function refresh() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      const path = router.route.value.path;
      const runDetail = router.route.value.page === "/runs/:id";
      const split = runDetail && !!router.runsBeside?.();
      if (router.railRunsSplit && router.railRunsSplit.value !== split) {
        // Let the list register or withdraw Filter before publishing the new Back state.
        router.railRunsSplit.value = split;
        return refresh();
      }
      const selected = tabs.find(tab => tab.path === path || (tab.path !== "/" && path.startsWith(tab.path + "/")));
      const ticket = router.ticketPanel.value, epic = router.epicPanel.value;
      const counts = { needsCount: dashboard?.value.needs.length, waitingCount: waitingCount?.value, issueCount: issueCount?.value };
      const payload = { signedIn: authenticated.value === true, signedOut: authenticated.value === false, more,
        tabs: tabs.map(tab => ({ ...tab, badge: router.tabBadge?.(tab.path, counts) ?? 0 })),
        start: path === "/start/new" || path === "/start" ? path : undefined,
        prefill: path === "/start" ? router.route.value.param : undefined,
        connected: !unavailable?.value && ["live", "polling"].includes(connection?.value),
        storage: path === "/cleanup",
        cleanupStates: path === "/cleanup" ? operations?.value.filter(op => op.kind === "cleanup").map(op => op.state) : undefined,
        settingsRevision: path === "/sources" || path === "/controls" || path.startsWith("/settings") ? settingsRevision : undefined,
        listRevision: path === "/runs" || path === "/cleanup" ? listRevision : undefined,
        detail: detailState(runDetail && router.route.value.param, split, ticket || epic, ticket),
        actions: pageActions().map(({ path, name, symbol, value, badge, disabled, editFilters }) => ({ path, name, symbol, value, nativeFilters: !!editFilters, badge: badge ?? 0, disabled: !!disabled })),
        tab: selected?.path ?? history.state?.railParent ?? (path.startsWith("/start") ? "/" : controls?.path ?? "/"),
        title: ticket || (epic ? "Epic" : ""),
        palette: theme.value.id, appearance: theme.value.appearance,
        back: Boolean(ticket || epic || (runDetail && !split) || (!selected && path !== "/")),
      };
      const serialized = JSON.stringify(payload);
      if (serialized === lastPayload) return;
      send.postMessage(payload);
      lastPayload = serialized;
    });
  }
  let nativeStart = false;
  document.addEventListener("click", event => {
    if (!nativeStart || !authenticated.value || !event.target.closest?.(".start-btn")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    router.navigate("/start/new");
  }, true);
  window.factoryRail = {
    async account(key, value) {
      if (!authenticated.value) return;
      if (key === "appearance" && APPEARANCES?.some(([id]) => id === value)) choose({ appearance: value });
      if (key === "palette" && THEMES?.some(({ id }) => id === value)) choose({ id: value });
      // The native confirmation warns about both the web and native settings drafts.
      if (key === "signOut") await actions.logout();
    },
    enableStart(path) { nativeStart = path === "/start/new"; },
    coverDetail(id) {
      if (covered) covered.inert = false;
      covered = id && (observed?.dataset.run === id || router.ticketPanel.value === id) ? observed : null;
      if (covered) covered.inert = true;
    },
    navigate(path) {
      if ([...tabs, ...more].some(item => item.path === path)) (router.visitTab ?? router.navigate)(path);
    },
    applyList(query) {
      if (["/queue", "/sources"].includes(location.pathname)) {
        router.navigate(location.pathname + (query ? "?" + query : ""), true);
        return;
      }
      const path = location.pathname;
      if (!["/runs", "/cleanup"].includes(path)) return;
      const command = pageActions().find(action => action.editFilters && !action.disabled);
      if (!command) return;
      const params = new URLSearchParams(query);
      const values = Object.fromEntries([...params.keys()].map(key => [key, params.getAll(key)]));
      if (path === "/cleanup") {
        values.order = values.sort;
        values.ownership ??= [""];
        values.repository ??= [""];
      }
      command.editFilters({ values, text: params.get(path === "/cleanup" ? "query" : "q") ?? "", apply: true });
      router.navigate(path + (query ? "?" + query : ""), true);
    },
    storageCommand(intent) {
      if (location.pathname !== "/cleanup" || !authenticated.value) return;
      if (intent === "stopQueue") stopCleanupQueue();
      if (intent === "dismissCleanup") {
        for (const op of operations.value) if (op.kind === "cleanup" && ["failed", "done", "cancelled"].includes(op.state)
          && op.result?.data?.state !== "uncertain") actions.dismissOperation(op.id);
      }
    },
    async openSession(id) {
      const { threadLink } = await import(new URL("/lib/format.js", location.origin).href);
      if (!authenticated.value || !/^[\w-]{1,64}$/.test(id)) return;
      const job = jobs?.value.find(item => item.id === id) ?? archive?.value?.find(item => item.id === id)
        ?? (await loadRun(id).catch(() => null))?.job;
      if (job?.id === id && job.threadId && authenticated.value) location.assign(threadLink(job));
    },
    openThread(id) {
      if (authenticated.value && id && ["/cleanup", "/queue"].includes(location.pathname))
        location.assign("/api/threads/" + encodeURIComponent(id) + "/open");
    },
    submitCleanup(targets) {
      if (!authenticated.value || location.pathname !== "/cleanup" || !startCleanup) return false;
      const reason = "Reviewed in Storage";
      let accepted = true;
      for (const { type, path, projectId, reviewId, fingerprint } of targets) {
        const target = { projectId, path };
        const id = type === "force" && reviewId
          ? startCleanup({ type, reviewId, confirmation: path, reason }, target)
          : ["remove", "retry"].includes(type) && fingerprint &&
            startCleanup({ type, targets: [{ ...target, fingerprint }], reason });
        if (!id) accepted = false;
      }
      return accepted;
    },
    async ticketAction({ key, intent, subject, plans }) {
      if (!authenticated.value || router.ticketPanel.value !== key) return;
      if (intent === "pinEpic" || intent === "unpinEpic") await actions.pinEpic(subject, intent === "pinEpic");
      else if (intent === "dismissPlan") await actions.dismissPlanTicket(plans.split(","), subject, key);
      else if (intent === "dismissSession") await actions.dismissSessionTicket(subject);
      listRevision++;
      refresh();
    },
    openPage(path) {
      const url = new URL(path, location.origin);
      if (url.origin !== location.origin || router.match(path).path !== url.pathname) return;
      if (url.pathname === "/queue" && url.searchParams.has("ticket") && location.pathname !== "/start") {
          const ticket = url.searchParams.get("ticket");
          if (url.searchParams.has("epic")) {
            url.searchParams.delete("ticket");
            router.navigate(url.pathname + url.search, true, true);
          }
          router.openTicket(ticket);
        }
      else if (url.pathname === "/queue" && url.searchParams.has("epic")) {
        const here = new URL(location.href);
        here.searchParams.delete("ticket");
        here.searchParams.set("epic", url.searchParams.get("epic"));
        router.navigate(here.pathname + here.search, false, true);
      } else router.navigate(path);
    },
    openAction(path) {
      const action = pageActions().find(item => item.path === path);
      if (!action || action.disabled) return;
      if (action.invoke) action.invoke();
      else router.navigate(path);
    },
    editFilters(path, draft) {
      const command = pageActions().find(item => item.path === path);
      return !command?.disabled && command?.editFilters ? command.editFilters(draft) : null;
    },
    // The app saw a new network route. An older server's store has no retry to call.
    reconnect() { retryConnection?.(); },
    back() {
      // A direct detail link has no parent entry. Close to its own page.
      if (router.ticketPanel.value || router.epicPanel.value) {
        const ticket = Boolean(router.ticketPanel.value);
        if (history.state?.[ticket ? "ticketPanel" : "epicPanel"]) history.back();
        else (ticket ? router.closeTicket : router.closeEpic)();
      } else if (history.state?.railParent) {
        history.back();
      } else if (router.route.value.page === "/runs/:id") {
        if (router.backFromRun) router.backFromRun();
        else router.navigate("/runs");
      }
      else router.navigate(controls && more.some(item => router.route.value.path.startsWith(item.path)) ? controls.path : "/");
    }
  };
  // Keep the web navigation available if the deployed router cannot be loaded.
  if (controls && router.nativeFiltersEnabled) router.nativeFiltersEnabled.value = true;
  if (controls && router.railCommandsEnabled) router.railCommandsEnabled.value = true;
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, style];
  addEventListener("resize", refresh);
  document.addEventListener("toggle", refresh, true);
  document.addEventListener("close", refresh, true);
  const root = document.getElementById("root");
  if (root) {
    new MutationObserver(refresh).observe(root, { childList: true });
    new MutationObserver(refresh).observe(root, { subtree: true, attributes: true, attributeFilter: ["open"] });
  }
  for (const signal of [theme, authenticated, connection, dashboard, dirty, waitingCount, issueCount, unavailable, router.railCommands, router.route, router.ticketPanel, router.epicPanel]) signal?.subscribe(refresh);
})();
