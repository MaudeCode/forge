// Drives the fixtures with real touch and keyboard input at the foldable widths, in Chromium and WebKit.
// FACTORY_FIXTURE_URL optionally names a server to load the fixtures from.
import assert from "node:assert/strict";
import { runBrowsers, runCases, serveFixtures } from "./fixtures.mjs";

await using fixtures = await serveFixtures(process.env.FACTORY_FIXTURE_URL);
async function installRail(page) {
  // The production bridge imports /lib/ while the fixtures serve the same modules under /web/lib/.
  await page.addScriptTag({ type: "importmap", content: JSON.stringify({ imports: { "/lib/": "/web/lib/" } }) });
  await page.evaluate(() => { window.webkit = { messageHandlers: { factoryRail: { postMessage(state) { window.railItems = state.actions; window.railTabs = state.tabs; window.railSettings = state.settingsRevision; window.railBack = state.back; window.railDetail = state.detail; } } } }; });
  await page.addScriptTag({ url: "/ios/Factory/FactoryRail.js" });
  await page.waitForFunction(() => !!window.factoryRail);
}
// A native form field by key, so checks survive fields being added or reordered.
const field = (form, key) => form.fields.find(f => f.key === key);
async function tapRail(page, name) {
  const action = await page.waitForFunction(name => window.railItems?.find(a => a.name === name && !a.disabled && a.path.startsWith(location.pathname + location.search + "#")), name);
  await page.evaluate(({ path }) => factoryRail.openAction(path), action);
}
const swipeLeft = target => target.evaluate(async row => (await import("/test/browser/search.js")).swipeLeft(row));
// Check the hit area, including its edges, so a neighbour cannot cover a large but unusable target.
async function touchTarget(target) {
  const problem = await target.evaluate(el => {
    el.scrollIntoView({ block: "center" });
    const { x, y, width, height } = el.getBoundingClientRect();
    if (width < 44 || height < 44) return `${width}×${height}`;
    for (const dx of [2, width - 2]) for (const dy of [2, height - 2]) {
      if (!el.contains(document.elementFromPoint(x + dx, y + dy))) return `obstructed at ${dx},${dy}`;
    }
  });
  assert(!problem, `${target} needs a clear 44px target: ${problem}`);
}
async function countedButton(button) {
  const gap = await button.evaluate(el => {
    const count = document.createRange();
    count.selectNodeContents(el.lastChild);
    return count.getBoundingClientRect().left - el.querySelector("svg").getBoundingClientRect().right;
  });
  assert.match(await button.textContent(), /^\d+$/);
  assert(gap >= 4, `${button} has only ${gap}px between its icon and count`);
}
await runBrowsers(async (browser, name) => {
    const cases = [
      ["row context menu keeps the ticket's guards and focus", "session-tickets", "sessionTests", 594, async page => {
        const row = page.locator('[data-anchor="WEB-9"] .next-ticket'), menu = page.getByRole("menu");
        await row.press("Shift+F10");
        const run = menu.getByRole("menuitem", { name: "Run WEB-9 now" });
        assert(await run.isDisabled());
        await page.keyboard.press("ArrowDown");
        assert(await menu.getByRole("menuitem", { name: /Open the session/ }).evaluate(el => el === document.activeElement));
        await page.keyboard.press("Escape");
        assert(await row.evaluate(el => el === document.activeElement));
        await page.locator('[data-anchor="APP-2"] .next-ticket').click({ button: "right" });
        const box = await menu.boundingBox();
        assert(box.x >= 0 && box.y >= 0 && box.x + box.width <= 594 && box.y + box.height <= 368);
        await menu.getByRole("menuitem", { name: "Remove APP-2 from Session tickets" }).click();
        await page.getByRole("dialog", { name: /Remove APP-2/ }).waitFor();
        assert.equal(await menu.count(), 0);
      }, 368, false],
      ["right-clicking run text opens the row menu unless already selected", "runs", "runsTests", 1220, async page => {
        await page.evaluate(() => runsTests.show());
        const title = page.locator(".next-ticket .row-body > span").first();
        const select = () => title.evaluate(el => getSelection().selectAllChildren(el));
        await select();
        await title.click({ button: "right", position: { x: 8, y: 8 } });
        assert.equal(await page.getByRole("menu").count(), 0);
        await page.evaluate(() => getSelection().removeAllRanges());
        await title.click({ button: "right", position: { x: 8, y: 8 } });
        assert(await page.getByRole("menuitem", { name: "Open run" }).isVisible());
      }, 800, false],
      ["Epic pins follow the sort and shared status", "queue", "queueTests", 1280, async page => {
        const groups = page.locator(".epic-group"), writes = [];
        await page.route("**/api/epic-pins", route => {
          writes.push(route.request().postDataJSON());
          return route.fulfill({ json: { pinnedEpics: writes.length === 1 ? ["paused"] : [] } });
        });
        const first = () => groups.first().locator(".next-ticket").first().getAttribute("href");
        const paused = page.locator('a[href="?epic=paused"]');
        await page.evaluate(() => queueTests.showEpics());
        assert.equal(await first(), "?epic=moving");
        await paused.click({ button: "right" });
        await page.getByRole("menuitem", { name: "Pin Epic" }).click();
        await paused.locator(".epic-pin").waitFor();
        assert.equal(await first(), "?epic=paused");
        assert.match(await groups.first().locator("summary").textContent(), /Alpha/);
        await page.evaluate(() => queueTests.openFilters());
        await page.getByRole("radio", { name: "Queue order" }).click();
        await page.evaluate(() => queueTests.closeFilters());
        assert.match(await groups.first().locator("summary").textContent(), /Pinned/);
        assert.equal(await first(), "?epic=paused");
        assert.equal(await paused.count(), 1);
        await paused.press("Shift+F10");
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("Enter");
        await paused.locator(".epic-pin").waitFor({ state: "detached" });
        assert.deepEqual(writes, [{ id: "paused", pinned: true }, { id: "paused", pinned: false }]);
        assert.equal(await first(), "?epic=moving");
        assert.match(await groups.last().locator('a[href="?epic=paused"]').textContent(), /Paused/);
        await page.evaluate(async () => (await import("/web/lib/store.js")).applyState({ delta: true, status: { pinnedEpics: ["launch"] } }));
        assert.equal(await first(), "?epic=launch", "a remote pin changes the open view");
      }, 800, false],
      ["context menu opens the mounted filter and leaves search editing native", "session-tickets", "sessionTests", 1280, async page => {
        await page.locator(".view-bar").click({ button: "right" });
        await page.getByRole("menuitem", { name: /Filter/ }).click();
        const search = page.locator(".popover:popover-open input.search");
        await search.fill("APP-2");
        assert.equal(await page.locator(".next").count(), 1);
        assert(await search.evaluate(el => el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))));
        await page.keyboard.press("Escape");
        await search.waitFor({ state: "hidden" });
      }, 800, false],
      ["context menu selects a row and reuses bulk confirmation", "session-tickets", "sessionTests", 1280, async page => {
        const row = page.locator('[data-anchor="APP-2"]');
        await row.click({ button: "right" });
        await page.getByRole("menuitem", { name: "Select APP-2" }).click();
        assert(await row.getByRole("checkbox").isChecked());
        await page.locator(".selection-bar").click({ button: "right" });
        await page.getByRole("menuitem", { name: "Remove selected tickets" }).click();
        await page.getByRole("dialog", { name: /Remove APP-2/ }).waitFor();
      }, 800, false],
      ["context menu follows a release link inside its repository row", "upstream", "upstreamTests", 1280, async page => {
        await page.evaluate(() => upstreamTests.show());
        const latest = page.locator(".release-versions a").nth(1);
        await latest.click({ button: "right" });
        const href = await latest.getAttribute("href");
        assert.match(href, /releases\/tag\/v2.0$/);
        assert.equal(await page.getByRole("menuitem", { name: "Open in new tab" }).getAttribute("href"), href);
        await page.getByRole("menuitem", { name: /Edit .* watch/ }).click();
        await page.getByRole("dialog").waitFor();
      }, 800, false],
      ["context menu edits the chosen project and can discard the draft", "projects", "projectsTests", 1280, async page => {
        const library = page.locator(".project-list .item").filter({ hasText: "Library" });
        await library.click({ button: "right" });
        await page.getByRole("menuitem", { name: "Enable automatic work" }).click();
        assert.match(await library.textContent(), /included/);
        assert.equal(await page.locator(".detail-head h2").textContent(), "Example app");
        await page.locator(".save-bar").click({ button: "right" });
        await page.getByRole("menuitem", { name: "Discard changes" }).click();
        await page.locator(".save-bar").waitFor({ state: "hidden" });
        assert.match(await library.textContent(), /off/);
      }, 800, false],
      ["context menu reopens a collapsed Epic group", "queue", "queueTests", 1280, async page => {
        await page.evaluate(() => queueTests.showEpics());
        const group = page.locator(".epic-group").first(), heading = group.locator("summary");
        await heading.click();
        await heading.press("Shift+F10");
        await page.getByRole("menuitem", { name: "Expand section" }).click();
        assert(await group.locator(".next-ticket").first().isVisible());
      }, 800, false],
      ["control targets: selection", "session-tickets", "sessionTests", 382, async page => {
        await page.getByRole("button", { name: "Select tickets" }).tap();
        const check = page.locator(".next .check").first();
        await touchTarget(check);
        await check.tap({ position: { x: 3, y: 3 } });
        assert(await check.locator("input").isChecked());
      }],
      ["control targets: model grip", "capacity", "capacityTests", 382, async page => {
        await page.evaluate(() => capacityTests.showModels());
        await touchTarget(page.locator(".grip").first());
      }],
      ["control targets: priority grip", "projects", "projectsTests", 382, page => touchTarget(page.locator(".tier .grip").first())],
      ["control targets: range", "capacity", "capacityTests", 382, page => touchTarget(page.locator(".range input").first())],
      ["control targets: budget", "capacity", "capacityTests", 382, async page => {
        const sliders = page.locator(".budget").first().getByRole("slider");
        await touchTarget(sliders.nth(0));
        await touchTarget(sliders.nth(1));
      }],
      ["control targets: related ticket", "ticket", "ticketTests", 382, async page => {
        await page.evaluate(() => ticketTests.show("/queue?ticket=APP-1"));
        await touchTarget(page.locator(".ticket-related a").first());
      }],
      ["control targets: filter count", "runs", "runsTests", 382, async page => {
        await page.evaluate(() => runsTests.show("/runs?q=APP-"));
        await countedButton(page.locator(".list-filter"));
      }],
      ["touch selects the Epic to wait for", "queue", "queueTests", 382, async page => {
        await page.route("**/api/epics/launch", route => route.fulfill({ json: { id: "launch", title: "Launch", comments: [], status: "todo" } }));
        await page.evaluate(() => queueTests.showEpics());
        await page.locator('a[href="?epic=launch"]').tap();
        await page.getByRole("combobox", { name: "Start after: No wait" }).tap();
        await page.getByRole("option", { name: "Moving" }).tap();
        await page.getByRole("button", { name: "Queue Epic", exact: true }).waitFor();
      }],
      ["control targets: Epic override count", "queue", "queueTests", 382, async page => {
        await page.route("**/api/epics/launch", route => route.fulfill({ json: { id: "launch", title: "Launch", comments: [], status: "todo" } }));
        await page.evaluate(() => queueTests.showEpics());
        await page.locator('a[href="?epic=launch"]').click();
        await page.locator('.ticket-panel [data-tip="Epic status"]').waitFor();
        const button = page.locator(".panel-actions .start-options button.btn");
        await countedButton(button);
        assert.equal(await button.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)");
      }],
      ["accessibility skip to main", "now", "nowTests", 1280, async page => {
        await page.evaluate(() => nowTests.show());
        await page.keyboard.press("Tab");
        const skip = page.getByRole("link", { name: "Skip to main content" });
        assert(await skip.isVisible(), "the first Tab exposes the skip link");
        assert(await skip.evaluate(el => el.matches(":focus-visible") && el.getBoundingClientRect().width > 1));
        await page.keyboard.press("Enter");
        assert(await page.getByRole("main").evaluate(el => el === document.activeElement));
      }, 800, false],
      ["accessibility reduced motion tab reset", "runs", "runsTests", 382, async page => {
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.evaluate(() => runsTests.showLong());
        const positions = await page.evaluate(async () => {
          const { pageScroller, visitTab } = await import("/web/lib/router.js");
          const pane = pageScroller(), top = () => pane === window ? scrollY : pane.scrollTop;
          pane.scrollTo(0, 500);
          const before = top();
          visitTab("/runs");
          return [before, top()];
        });
        assert(positions[0] > 0, "the list starts scrolled");
        assert.equal(positions[1], 0, "a repeated tab returns immediately when motion is reduced");
      }],
      ["accessibility Now links and capacity", "now", "nowTests", 1280, async page => {
        await page.evaluate(() => nowTests.show());
        assert(await page.getByRole("link", { name: "PR #2", exact: true }).isVisible(), "Now names the pull request");
        assert(await page.getByRole("heading", { level: 3, name: /^Claude/ }).isVisible(), "provider under Capacity");
      }],
      ["accessibility run identity", "runs", "runsTests", 1280, async page => {
        await page.evaluate(() => runsTests.show("/runs/run-1"));
        assert(await page.locator(".run-actions").getByRole("link", { name: "PR #7" }).isVisible(), "run detail names the pull request");
        assert(await page.locator(".runs-list .next-ticket").first().getByRole("img", { name: "Claude" }).isVisible(), "run names the provider");
      }],
      ["accessibility ticket fields and Markdown", "ticket", "ticketTests", 669, async page => {
        await page.evaluate(async () => { await ticketTests.show(); await ticketTests.open("APP-1"); });
        const panel = page.locator("dialog.ticket-panel");
        const meta = await panel.locator(".ticket-meta").first().ariaSnapshot();
        assert.match(meta, /Priority: high/);
        assert.match(meta, /Difficulty: med/);
        assert.match(meta, /More labels: backend, ios/);
        assert(await panel.getByRole("checkbox", { name: "first criterion", checked: true }).isVisible(), "completed task has a name");
        const table = panel.getByRole("region", { name: "Table" });
        assert(await table.isVisible() && await table.evaluate(el => el.tabIndex === 0), "table is a keyboard stop");
      }],
      ["accessibility queue heading levels", "queue", "queueTests", 382, async page => {
        await page.evaluate(() => queueTests.showHolds());
        const fold = page.locator(".fold").filter({ hasText: "Up next" }).first();
        assert(await fold.locator("summary h2").isVisible(), "queue section heading");
        assert(await fold.getByRole("heading", { level: 3, name: /^Held back/ }).isVisible(), "nested holds");
      }],
      ["accessibility activity day heading", "now", "nowTests", 382, async page => {
        await page.evaluate(async () => { await nowTests.show(); (await import("/web/lib/router.js")).navigate("/activity"); });
        await page.locator(".timeline .event").waitFor();
        assert(await page.locator(".timeline").getByRole("heading", { level: 2 }).isVisible(), "day directly under Log");
      }],
      ["accessibility cleanup row name", "cleanup", "cleanupTests", 382, async page => {
        const rows = page.locator(".cleanup-row");
        assert(await rows.getByRole("button", { name: /example-6.*fix\/FIX-7.*Example.*Unused/ }).isVisible(), "folder, branch, project and status");
      }],
      ["accessibility allowance bounds", "capacity", "capacityTests", 1280, async page => {
        await page.evaluate(() => capacityTests.showAllowance());
        const bounds = () => page.getByRole("progressbar").first().evaluate(el => [el.ariaValueMin, el.ariaValueMax]);
        const budget = await bounds();
        await page.evaluate(() => capacityTests.mount("/"));
        assert.deepEqual([budget, await bounds()], [["0", "100"], ["0", "100"]], "budget and meter ranges");
      }],
      ["accessibility sync project path", "projects", "projectsTests", 382, async page => {
        await page.evaluate(() => projectsTests.show("Setup"));
        const path = page.getByRole("textbox", { name: /Repository path/ });
        await path.fill("/old/path");
        const sync = page.getByRole("button", { name: "Use T3's path" });
        assert(await sync.isVisible() && await sync.locator("svg").isVisible(), "named sync icon");
        await sync.click();
        assert.equal(await path.inputValue(), "/example/app");
      }],
      ["narrow standalone corner", "ticket", "ticketTests", 594, page => page.evaluate(() => ticketTests.landscape()), 368],
      ["narrow split Queue", "ticket", "ticketTests", 669, page => page.evaluate(() => ticketTests.splitQueue()), 867],
      ["narrow keyboard actions", "session-tickets", "sessionTests", 594, async page => {
        const more = page.getByRole("button", { name: "More actions for APP-2" });
        assert(await more.isVisible(), "a keyboard user can open More actions");
        await more.press("Enter");
        await page.locator(".next-menu").getByRole("button", { name: "Remove APP-2 from Session tickets" }).waitFor();
      }, 368, false],
      ["a failed dependency can reload its route without losing navigation", "start", "startTests", 382, async page => {
        await page.route("**/views/Projects.js", route => route.abort(), { times: 1 });
        await page.evaluate(() => startTests.show("/settings/sources"));
        await page.getByRole("alert").filter({ hasText: "Couldn’t load this page" }).waitFor();
        // A real navigation resets the browser module map. Serve the same synthetic app at the deep link.
        let reloads = 0;
        await page.route("**/settings/sources", route => {
          reloads++;
          return route.fulfill({ contentType: "text/html", body: '<link rel="stylesheet" href="/web/style.css"><div id="root"></div><script type="module">import "/test/browser/start.js"; await startTests.show("/settings/sources");</script>' });
        });
        await page.getByRole("button", { name: /Retry loading page|Reload page/ }).click();
        await page.getByText("T3 session milestones", { exact: true }).waitFor();
        assert.equal(reloads, 1);
        assert.equal(new URL(page.url()).pathname, "/settings/sources");
      }],
      ["leaving a pending import preserves the active route", "start", "startTests", 382, async page => {
        const log = page.getByRole("heading", { name: /^Log/ });
        const held = Promise.withResolvers();
        await page.route("**/views/Settings.js", route => held.resolve(route), { times: 1 });
        const request = page.waitForRequest("**/views/Settings.js");
        // The page cannot settle while its view is held, so only navigate.
        await page.evaluate(async () => (await import("/web/lib/router.js")).navigate("/settings/sources"));
        await request;
        await page.evaluate(() => startTests.show("/activity"));
        await log.waitFor();
        await (await held.promise).continue();
        await page.evaluate(() => import("/web/views/Settings.js"));
        assert.equal(await log.isVisible(), true);
        await page.evaluate(() => startTests.show("/settings/sources"));
        await page.getByRole("heading", { name: /^Settings/ }).first().waitFor();
      }],
      ["deferred views load on first visit", "start", "startTests", 1440, page => page.evaluate(() => startTests.secondaryRoutes())],
      ["sidebar icons show themed hover and keyboard hints", "start", "startTests", 1440, async page => {
        await page.evaluate(() => startTests.show("/"));
        const sidebar = page.locator(".side");
        const content = page.locator(".content");
        const before = await content.boundingBox();
        assert((await sidebar.boundingBox()).x + (await sidebar.boundingBox()).width <= before.x + 1);
        await sidebar.getByRole("button", { name: "Collapse sidebar" }).click();
        const link = sidebar.locator('a[href="/queue"]');
        await link.hover();
        const tooltip = page.getByRole("tooltip");
        await tooltip.waitFor();
        assert.equal(await tooltip.textContent(), "Queue");
        assert.equal(await link.getAttribute("title"), null);
        assert((await tooltip.boundingBox()).x >= (await link.boundingBox()).x + (await link.boundingBox()).width);
        await page.keyboard.press("Escape");
        await tooltip.waitFor({ state: "hidden" });
        await page.keyboard.press("Tab");
        await sidebar.locator('a[href="/sources"]').focus();
        await tooltip.waitFor();
        assert.equal(await tooltip.textContent(), "Sources");
        await page.keyboard.press("Escape");
        await tooltip.waitFor({ state: "hidden" });
      }],
      ["help keyboard focus rings", "capacity", "capacityTests", 1280, async page => {
        await page.keyboard.press("Tab");
        const help = page.locator(".help:visible").first();
        await help.focus();
        assert(await help.evaluate(el => el.matches(":focus-visible") && getComputedStyle(el).outlineStyle === "solid"), "Help has a visible keyboard outline");
      }],
      ["keyboard focus rings", "start", "startTests", 1440, async page => {
        await page.evaluate(() => startTests.show("/"));
        await page.locator(".side").getByRole("button", { name: "Start a run" }).press("Enter");
        const rings = page.locator(".composer :is([role=combobox], input)");
        assert.equal(await rings.count(), 4);
        for (const control of await rings.all()) {
          await control.focus();
          assert(await control.evaluate(el => el.matches(":focus-visible") && getComputedStyle(el).outlineStyle === "solid"), await control.getAttribute("aria-label"));
        }
      }],
      ["Escape closes a picker before the popover around it", "start", "startTests", 1440, async page => {
        await page.evaluate(() => startTests.show("/"));
        const trigger = page.locator(".side").getByRole("button", { name: "Start a run" }), panel = page.getByRole("group", { name: "Start a run" });
        await trigger.click();
        await panel.getByRole("combobox", { name: /^Model: / }).click();
        await page.getByRole("listbox", { name: "Model" }).waitFor();
        await page.keyboard.press("Escape");
        await page.getByRole("listbox", { name: "Model" }).waitFor({ state: "hidden" });
        assert(await panel.isVisible());
        await page.keyboard.press("Escape");
        await panel.waitFor({ state: "hidden" });
        assert(await trigger.evaluate(el => el === document.activeElement));
      }],
      ["a popover closes when the focus moves to the page behind it", "start", "startTests", 1440, async page => {
        await page.evaluate(() => startTests.show("/"));
        const panel = page.getByRole("group", { name: "Start a run" });
        await page.locator(".side").getByRole("button", { name: "Start a run" }).click();
        await panel.getByRole("textbox", { name: "Ticket number" }).focus();
        assert(await panel.isVisible());
        await page.locator('.side a[href="/queue"]').focus();
        await panel.waitFor({ state: "hidden" });
      }],
      ["desktop pages fill the space beside the sidebar", "start", "startTests", 1920, async page => {
        for (const path of ["/controls", "/", "/queue", "/sources", "/activity"]) {
          await page.evaluate(path => startTests.show(path), path);
          const sizes = await page.locator(".content > main").evaluate(main => {
            const view = main.querySelector(".page, .now");
            return [main.clientWidth, view.getBoundingClientRect().width];
          });
          assert(sizes[0] > 1480 && Math.abs(sizes[1] - sizes[0]) < 1, path + " uses " + sizes[1] + " of " + sizes[0] + "px");
        }
      }],
      ["native dashboard leaves global controls to the Controls destination", "start", "startTests", 951, async page => {
        await page.evaluate(() => startTests.show("/"));
        const shortcut = page.locator('.side-foot a[href="/controls"]');
        assert(await shortcut.isVisible(), "website sidebar keeps its shortcut");
        await page.evaluate(() => document.documentElement.classList.add("factory-rail"));
        assert(!await page.locator(".side").isVisible());
        assert.equal(await page.locator(".content").evaluate(el => el.getBoundingClientRect().top), 0);
        await page.evaluate(() => startTests.show("/controls"));
        assert(await page.getByRole("switch", { name: "Automation" }).isVisible());
        assert(await page.getByRole("button", { name: "Start a run" }).isVisible());
      }],
      ["rail posts only changed states", "now", "nowTests", 382, async page => {
        await page.evaluate(() => nowTests.show());
        await installRail(page);
        await page.waitForFunction(() => window.railTabs);
        const posts = await page.evaluate(async () => {
          const { authenticated } = await import("/web/lib/store.js");
          const sent = [];
          window.webkit.messageHandlers.factoryRail.postMessage = state => sent.push(state.signedIn);
          // Refresh on separate frames so frame coalescing cannot hide duplicate messages.
          for (const signedIn of [true, false, false, true]) {
            authenticated.value = signedIn;
            dispatchEvent(new Event("resize"));
            await new Promise(requestAnimationFrame);
          }
          return sent;
        });
        assert.deepEqual(posts, [false, true]);
      }],
      ["the native tabs carry their icons, the owner inbox and each background problem", "now", "nowTests", 382, async page => {
        await page.evaluate(() => nowTests.show());
        await installRail(page);
        await page.waitForFunction(() => window.railTabs);
        const badges = () => page.evaluate(() => window.railTabs.map(tab => tab.badge ?? "none").join());
        assert.equal(await badges(), "4,0,2,0,0");
        assert.deepEqual(await page.evaluate(() => window.railTabs.map(tab => tab.symbol)), ["house", "checklist", "play.circle", "tray", "slider.horizontal.3"]);
        // One source can report several problems, and the web counts each.
        await page.evaluate(async () => {
          (await import("/web/lib/store.js")).applyState({ delta: true, status: { milestones: { feeds: { "thread.needs_input": { error: "Closed" }, "pr.watch_wake": { error: "Closed" } } } } });
          // The change has already asked for the frame that sends it.
          await new Promise(requestAnimationFrame);
        });
        assert.equal(await badges(), "6,0,2,0,2");
        await page.evaluate(() => factoryRail.navigate("/controls"));
        await page.getByRole("button", { name: /^Updates: .* 2 issues$/ }).waitFor();
        assert.equal(await badges(), "6,0,2,0,2");
        // The settings sheet counts open reports even when the tab underneath it is Controls.
        await page.waitForFunction(() => Number.isInteger(window.railSettings));
        const before = await page.evaluate(async () => {
          const { applyState } = await import("/web/lib/store.js");
          const revision = window.railSettings;
          applyState({ delta: true, status: { triageReports: [] } });
          return revision;
        });
        await page.waitForFunction(() => window.railTabs[0].badge === 4);
        assert(await page.evaluate(() => window.railSettings) > before, "the owner count in Sources must refresh with the badge");
      }],
      ["a second tap closes Start options over Queue", "ticket", "ticketTests", 382, async page => {
        await page.evaluate(() => ticketTests.show("/queue"));
        await installRail(page);
        const options = page.getByRole("button", { name: /^Start options: / });
        await options.tap();
        await page.getByRole("button", { name: "Codex", exact: true }).tap();
        await page.getByRole("button", { name: /^Start options: Codex/ }).tap();
        assert.equal(await options.getAttribute("aria-expanded"), "false", "the closing tap must not reopen the panel");
      }],
      ["the app leaves start options to the page", "session-tickets", "sessionTests", 382, async page => {
        await page.evaluate(() => sessionTests.show());
        await installRail(page);
        await page.waitForFunction(() => window.railItems?.some(a => a.name === "Filter"));
        assert.deepEqual(await page.evaluate(() => window.railItems.map(a => a.path.split("#")[1])), ["filter", "select"]);
        const options = page.getByRole("button", { name: /^Start options: / });
        await options.tap();
        await page.getByRole("button", { name: "Codex", exact: true }).tap();
        assert.match(await options.getAttribute("aria-label"), /^Start options: Codex, /);
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "Run APP-2 now" }).tap();
        assert.equal(await page.evaluate(async () => (await import("/web/lib/store.js")).operations.value.at(-1).input.provider), "codex");
      }],
      ["a command left behind by a missed cleanup gives way to the live view's", "session-tickets", "sessionTests", 382, async page => {
        await page.evaluate(() => sessionTests.show());
        await installRail(page);
        const scope = await page.evaluate(() => location.pathname + location.search);
        await page.evaluate(() => factoryRail.navigate("/"));
        await page.evaluate(async scope => {
          const { railCommands } = await import("/lib/router.js");
          const dead = { path: `${scope}#filter`, scope, name: "Filter", symbol: "line.3.horizontal.decrease", badge: 0, invoke() {}, editFilters: () => null };
          railCommands.value = [...railCommands.peek(), dead];
        }, scope);
        await page.evaluate(() => factoryRail.navigate("/queue"));
        await page.waitForFunction(scope => location.pathname + location.search === scope && window.railItems?.some(a => a.path === `${scope}#filter`), scope);
        const listed = await page.evaluate(() => window.railItems.filter(a => a.path.endsWith("#filter")));
        assert.equal(listed.length, 1);
        const form = await page.evaluate(path => factoryRail.editFilters(path, {}), listed[0].path);
        assert(form, "the listed Filter reaches the mounted view");
      }],
      ["skip link keeps the composer draft and parent", "runs", "runsTests", 382, async page => {
        await page.evaluate(() => runsTests.show("/"));
        await installRail(page);
        await page.evaluate(() => factoryRail.openAction("/start/new"));
        const ticket = page.getByLabel("Ticket number", { exact: true });
        await ticket.fill("123");
        const address = page.url();
        await page.getByRole("link", { name: "Skip to main content" }).press("Enter");
        assert.equal(page.url(), address, "skip navigation must not add a fragment");
        assert(await page.getByRole("main").evaluate(el => el === document.activeElement));
        assert.equal(await ticket.inputValue(), "123");
        await page.evaluate(() => factoryRail.back());
        await page.getByRole("heading", { name: "Now", exact: true }).waitFor();
      }],
      ["native composer Back keeps Now expanded", "runs", "runsTests", 382, async page => {
        await page.evaluate(() => runsTests.show("/"));
        await installRail(page);
        const working = page.locator(".now-section").filter({ has: page.getByRole("heading", { name: /^Working/ }) });
        await working.getByRole("button", { name: /more$/ }).click();
        await page.evaluate(() => factoryRail.navigate("/queue"));
        await page.getByRole("heading", { name: /^Queue/ }).first().waitFor();
        await page.evaluate(() => factoryRail.navigate("/"));
        await working.getByRole("button", { name: "Show fewer" }).waitFor();
        await page.evaluate(() => factoryRail.openAction("/start/new"));
        await page.getByRole("heading", { name: "Start a run" }).waitFor();
        await page.evaluate(() => factoryRail.back());
        await working.waitFor();
        assert(await working.getByRole("button", { name: "Show fewer" }).isVisible());
      }],
      ["Storage restores mixed native outcomes without a launch or replay", "cleanup", "cleanupTests", 382, async page => {
        await installRail(page);
        const paths = ["/workspace/worktrees/example-6", "/workspace/worktrees/example-7"];
        const result = await page.evaluate(async paths => {
          const store = await import("/web/lib/store.js");
          const { until } = await import("/test/browser/search.js");
          const original = window.fetch, sent = [];
          window.fetch = async (url, init) => {
            if (url !== "/api/cleanup/actions") return original(url, init);
            const input = JSON.parse(init.body), target = input.targets[0];
            sent.push([input.type, target.path, target.fingerprint]);
            const state = target.path === paths[0] ? "confirmed" : "failed";
            return Response.json({ id: init.headers["Idempotency-Key"], state: "done", result: {
              code: 0, data: { state, outcomes: [{ path: target.path, state, message: state }] },
            } });
          };
          try {
            const accepted = factoryRail.submitCleanup(paths.map(path => ({
              path, projectId: "p", type: "remove", fingerprint: "a".repeat(64),
            })));
            if (!accepted) throw Error("Native review did not reach the cleanup queue");
            await until(() => store.operations.value.length === 2 && store.operations.value.every(op => op.result), "both targets settled");
            store.operations.value = [];
            await store.restoreOperation();
            return { sent, states: store.operations.value.map(op => [op.kind, op.state, op.result.data.outcomes[0].path]),
              launches: store.launchOperations.value.length };
          } finally { window.fetch = original; }
        }, paths);
        assert.deepEqual(result.sent, paths.map(path => ["remove", path, "a".repeat(64)]));
        assert.deepEqual(result.states, [["cleanup", "done", paths[0]], ["cleanup", "failed", paths[1]]]);
        assert.equal(result.launches, 0);
      }],
      ["Storage applies native filters and order in one address", "cleanup", "cleanupTests", 382, async page => {
        await installRail(page);
        const action = await page.waitForFunction(() => window.railItems?.find(a => a.name === "Filter" && a.nativeFilters));
        const path = (await action.jsonValue()).path;
        const form = await page.evaluate(path => factoryRail.editFilters(path, {}), path);
        assert(field(form, "order")?.options.some(o => o.id === "branch"), "Storage offers Branch as an order");
        const values = { order: ["branch"], repository: ["/workspace/example"], ownership: ["factory"] };
        await page.evaluate(([path, values]) => factoryRail.editFilters(path, { values, text: "job-6", apply: true }), [path, values]);
        await page.evaluate(async () => (await import("/test/browser/search.js")).settle());
        assert.deepEqual(Object.fromEntries(new URL(page.url()).searchParams), { query: "job-6", repository: "/workspace/example", ownership: "factory", sort: "branch" });
        assert.equal(await page.locator(".filter-chips button").count(), 3);
      }],
      ["Storage restores ordinary navigation but honors a run's cleanup query", "cleanup", "cleanupTests", 382, async page => {
        const visit = path => page.evaluate(async path => (await import("/web/lib/router.js")).navigate(path), path);
        const inUse = page.getByRole("radio", { name: /^In use/ });
        const rows = page.locator(".cleanup-row");
        await inUse.click();
        await page.waitForFunction(() => document.querySelectorAll(".cleanup-row").length === 1);
        for (const path of ["/cleanup", "/cleanup?query=job-6"]) {
          await visit("/controls");
          await page.getByRole("heading", { name: "Controls" }).waitFor();
          await visit(path);
          await rows.first().waitFor();
          assert.equal(await rows.count(), 1);
          if (path === "/cleanup") assert.equal(await inUse.getAttribute("aria-checked"), "true");
          else assert.equal(await rows.locator(".cleanup-open .key").textContent(), "example-6");
        }
      }],
      ["switching tabs from a run restores its filtered list and row", "runs", "runsTests", 382, async page => {
        const address = "/runs?state=all&q=APP-&projects=p";
        await page.evaluate(path => runsTests.show(path), address);
        await installRail(page);
        const row = page.locator('.runs-list a[href="/runs/run-20"]');
        const top = await row.evaluate(link => {
          link.scrollIntoView({ block: "center" });
          return link.getBoundingClientRect().top;
        });
        assert(await page.evaluate(() => scrollY > 0));
        await row.tap();
        await page.waitForURL("**/runs/run-20");
        await page.evaluate(() => factoryRail.navigate("/queue"));
        await page.locator(".queue").first().waitFor();
        await page.evaluate(() => factoryRail.navigate("/runs"));
        await row.waitFor();
        const url = new URL(page.url());
        assert.equal(url.pathname + url.search, address);
        await page.waitForFunction(y => {
          const link = document.querySelector('.runs-list a[href="/runs/run-20"]');
          return link && Math.abs(link.getBoundingClientRect().top - y) <= 1;
        }, top);
        assert.equal(await page.locator(".runs-list .filter-chips button").count(), 2);
      }],
      ["native composer Back restores the filtered Runs list", "runs", "runsTests", 382, async page => {
        await page.evaluate(() => runsTests.showLong());
        await installRail(page);
        const finished = page.getByRole("radio", { name: /^Finished/ });
        await finished.click();
        await tapRail(page, "Filter");
        const query = page.getByRole("textbox", { name: "Find a ticket" });
        await query.fill("APP-1");
        await query.press("Enter");
        await page.waitForFunction(() => window.railItems?.find(a => a.name === "Filter")?.badge === 1);
        await page.getByRole("button", { name: /^Show 100 more/ }).click();
        const links = page.locator(".runs-list a.next-ticket");
        assert.equal(await links.count(), 200);
        await page.evaluate(() => factoryRail.openAction("/start/new"));
        await page.getByRole("heading", { name: "Start a run" }).waitFor();
        await page.evaluate(() => factoryRail.back());
        await finished.waitFor();
        assert.equal(await finished.getAttribute("aria-checked"), "true");
        assert.equal(await links.count(), 200);
        await tapRail(page, "Filter");
        assert.equal(await query.inputValue(), "APP-1");
      }],
      ["native Queue restores the filtered list after opening a ticket", "ticket", "ticketTests", 382, async page => {
        await page.evaluate(() => ticketTests.show("/queue"));
        await installRail(page);
        await page.evaluate(async () => {
          factoryRail.applyList("q=APP-1");
          await (await import("/test/browser/search.js")).settle();
          factoryRail.openPage("/queue?q=APP-1&ticket=APP-1");
        });
        await page.locator('dialog.ticket-panel[open][aria-label="APP-1"]').waitFor();
        await page.evaluate(() => factoryRail.back());
        await page.locator("dialog.ticket-panel[open]").waitFor({ state: "hidden" });
        assert.equal(new URL(page.url()).search, "?q=APP-1");
      }],
      ["native Runs address updates the mounted list and survives Back", "runs", "runsTests", 382, async page => {
        await installRail(page);
        await page.waitForFunction(() => window.railItems?.some(a => a.nativeFilters));
        const address = "state=all&order=oldest&projects=p&q=APP-2";
        await page.evaluate(query => factoryRail.applyList(query), address);
        const first = page.locator(".runs-list .next .key").first();
        await page.waitForFunction(() => document.querySelector(".runs-list .next .key")?.textContent === "APP-28");
        await page.evaluate(() => factoryRail.openPage("/runs/run-28"));
        await page.waitForFunction(() => window.railBack);
        await page.evaluate(() => factoryRail.back());
        await page.waitForURL("**/runs?" + address);
        assert.equal(await first.textContent(), "APP-28");
      }],
      ["native filter draft previews choices and applies to its originating list", "session-tickets", "sessionTests", 382, async page => {
        await page.evaluate(() => sessionTests.show());
        await installRail(page);
        const action = await page.waitForFunction(() => window.railItems?.find(a => a.name === "Filter" && a.nativeFilters));
        let path = (await action.jsonValue()).path;
        const edit = draft => page.evaluate(([path, draft]) => factoryRail.editFilters(path, draft), [path, draft]);
        const form = await edit({});
        const project = field(form, "projects").options.find(o => o.title === "Example");
        assert(project && field(form, "sessions") && field(form, "order"));
        const values = { projects: [project.id], order: ["oldest"] };
        const preview = await edit({ values, text: "APP-2" });
        assert.deepEqual(field(preview, "projects").selected, [project.id]);
        assert.deepEqual(field(await edit({}), "projects").selected, []);
        await edit({ values, text: "APP-2", apply: true });
        const applied = await page.waitForFunction(() => window.railItems.find(a => a.name === "Filter" && a.badge === 2));
        assert.equal(await edit({}), null, "the old scope is withdrawn when the applied URL changes");
        path = (await applied.jsonValue()).path;
        assert.equal((await edit({})).text, "APP-2");
        assert.deepEqual(field(await edit({}), "order").selected, ["oldest"]);
        assert.equal(await page.getByRole("dialog", { name: "Filters" }).count(), 0);
        await page.evaluate(() => factoryRail.navigate("/"));
        await page.locator(".now-head").waitFor();
        await page.evaluate(() => factoryRail.navigate("/queue"));
        await page.waitForFunction(path => window.railItems?.some(a => a.path === path), path);
        assert.equal((await edit({})).text, "APP-2");
        assert.deepEqual(field(await edit({}), "projects").selected, [project.id]);
        assert.deepEqual(field(await edit({}), "order").selected, ["oldest"]);
        await page.getByRole("radio", { name: /^Reports/ }).click();
        assert.equal(await edit({ values, text: "stale", apply: true }), null);
      }],
      ["native project choices keep their order while drafting and lead with the last applied pick", "queue", "queueTests", 382, async page => {
        await page.evaluate(() => queueTests.showProjects());
        await installRail(page);
        const filterPath = async () => (await (await page.waitForFunction(() => window.railItems?.find(a => a.name === "Filter" && a.nativeFilters))).jsonValue()).path;
        let path = await filterPath();
        const edit = draft => page.evaluate(([path, draft]) => factoryRail.editFilters(path, draft), [path, draft]);
        const projects = form => form.fields.find(f => f.key === "projects").options.map(o => o.title).join();
        assert.equal(projects(await edit({})), "Alpha,Beta,Empty");
        const empty = (await edit({})).fields.find(f => f.key === "projects").options.find(o => o.title === "Empty").id;
        assert.equal(projects(await edit({ values: { projects: [empty] } })), "Alpha,Beta,Empty", "a draft pick does not reorder the sheet");
        await edit({ values: { projects: [empty] }, apply: true });
        await page.waitForFunction(() => window.railItems.some(a => a.name === "Filter" && a.badge === 1));
        path = await filterPath();
        assert.equal(projects(await edit({})), "Empty,Alpha,Beta", "the applied project leads when the sheet reopens");
      }],
      ["rail selection follows the Queue view", "session-tickets", "sessionTests", 382, async page => {
        await page.evaluate(() => sessionTests.show());
        await installRail(page);
        await tapRail(page, "Select tickets");
        assert(await page.getByRole("button", { name: "Run selected tickets" }).isVisible());
        await tapRail(page, "Done selecting tickets");
        await page.getByRole("radio", { name: /^Reports/ }).click();
        await tapRail(page, "Select tickets");
        await page.waitForFunction(() => window.railItems?.some(a => a.name === "Done selecting tickets" && a.path.includes("reports")));
        await page.getByRole("radio", { name: /^Up next/ }).click();
        await page.waitForFunction(() => window.railItems?.some(a => a.name === "Filter") && !window.railItems.some(a => a.name.includes("selecting") || a.name === "Select tickets"));
      }],
      ["Sessions opens before its rows arrive, and Select then works on the one page", "session-tickets", "sessionTests", 382, async page => {
        // The server sends this section as a count until a page asks for its rows.
        await page.evaluate(async () => {
          const { applyState, statusSection } = await import("/web/lib/store.js"), rows = statusSection("sessionTickets").value;
          // The fixture's field read must also stay light if navigation releases and reacquires Sessions.
          await sessionTests.show({ sessionTickets: { at: rows.at, error: null, total: rows.rows.length } });
          (await import("/web/lib/router.js")).navigate("/queue");
          window.arrive = () => applyState({ delta: true, status: { sessionTickets: rows } });
        });
        await installRail(page);
        await page.getByRole("radio", { name: /^Sessions/ }).tap();
        await page.getByText("Sessions have not been read yet.").waitFor();
        await page.evaluate(() => window.arrive());
        await tapRail(page, "Select tickets");
        await page.getByRole("button", { name: "Run selected tickets" }).waitFor();
        assert.equal(await page.locator(".shell").count(), 1);
        assert.equal(await page.locator(".page.queue").count(), 1);
      }],
      ["a page that fails to draw says so and leaves the others usable", "session-tickets", "sessionTests", 382, async page => {
        await page.evaluate(async () => {
          await sessionTests.show();
          (await import("/web/lib/store.js")).applyState({ delta: true, status: { sessionTickets: { at: null, error: null, rows: [null] } } });
        });
        await page.getByRole("alert").filter({ hasText: "Couldn’t load this page" }).waitFor();
        await page.locator(".tabbar").getByRole("link", { name: "Controls" }).tap();
        await page.getByRole("heading", { name: "Controls" }).waitFor();
        assert.equal(await page.locator(".shell").count(), 1);
        assert.equal(await page.locator("main").count(), 1);
      }],
      ["Duo rail beside a selected run follows the visible list", "runs", "runsTests", 669, async page => {
        // The list can register Filter before the returning run has loaded its thread.
        const waitForThread = back => page.waitForFunction(back => window.railBack === back
          && railItems.some(a => a.name === "Open in T3 Code")
          && (back || railItems.some(a => a.name === "Filter")), back);
        await page.evaluate(() => runsTests.show("/runs/run-1"));
        await installRail(page);
        await waitForThread(false);
        assert.deepEqual(await page.evaluate(() => [window.railBack, ...railItems.map(a => a.name)]),
          [false, "Start a run", "Filter", "Open in T3 Code"]);
        const grip = page.getByRole("separator", { name: /width in pixels/ });
        assert.equal(await grip.count(), 1, "the split run needs a resizable separator");
        const pane = page.locator(".runs-detail");
        const initial = (await pane.boundingBox()).width;
        // During Duo rotation the window can still report the previous viewport after grid layout.
        const original = await page.evaluate(() => {
          window.widthDescriptor = Object.getOwnPropertyDescriptor(window, "innerWidth");
          Object.defineProperty(window, "innerWidth", { value: 585, configurable: true });
          return window.railDetail.width;
        });
        await grip.press("ArrowRight");
        await page.waitForFunction(width => window.railDetail?.width !== width, original);
        const measured = await page.evaluate(() => {
          if (window.widthDescriptor) Object.defineProperty(window, "innerWidth", window.widthDescriptor);
          else delete window.innerWidth;
          return [railDetail.id, Math.round(railDetail.width * document.documentElement.clientWidth)];
        });
        assert.deepEqual(measured, ["run-1", Math.round(initial) - 32]);
        assert.equal(new URL(page.url()).pathname, "/runs/run-1");
        await grip.dblclick();
        await page.waitForFunction(width => Math.abs(railDetail.width * innerWidth - width) < 1, initial);
        assert.equal(await page.locator(".runs-list .list-filter").count(), 0);
        await page.evaluate(() => factoryRail.openAction("/start/new"));
        await page.getByRole("heading", { name: "Start a run" }).waitFor();
        await page.evaluate(() => factoryRail.back());
        await page.locator(".runs-list").waitFor();
        assert.equal(new URL(page.url()).pathname, "/runs/run-1");
        await waitForThread(false);
        await page.setViewportSize({ width: 385, height: 571 });
        await waitForThread(true);
        assert.deepEqual(await page.evaluate(() => [railDetail.id, railDetail.width]), ["run-1", 1]);
        assert.equal(await grip.count(), 0);
        assert.deepEqual(await page.evaluate(() => railItems.map(a => a.name)), ["Open in T3 Code"]);
      }, 867],
      ["Duo rail tracks persistent modal dialogs without toggle events", "runs", "runsTests", 382, async page => {
        await page.evaluate(async () => {
          await runsTests.show();
          document.addEventListener("toggle", e => e.stopImmediatePropagation(), true);
        });
        await installRail(page);
        await page.waitForFunction(() => window.railItems?.some(a => a.name === "Filter"));
        const actions = await page.evaluate(() => railItems);
        await page.evaluate(async () => {
          (await import("/web/lib/confirmation.js")).confirmAction({ title: "Continue?", label: "Continue" }, () => {});
          await (await import("/test/browser/search.js")).settle();
        });
        assert.equal(await page.locator("dialog:modal").count(), 1);
        assert.deepEqual(await page.evaluate(() => railItems), []);
        await page.getByRole("button", { name: "Cancel" }).tap();
        await page.waitForFunction(() => window.railItems.length);
        assert.deepEqual(await page.evaluate(() => railItems), actions);
      }],
      ["Duo rail keeps selection beside an Epic", "session-tickets", "sessionTests", 951, async page => {
        await page.evaluate(() => sessionTests.show());
        await installRail(page);
        await page.evaluate(async () => {
          (await import("/web/lib/router.js")).navigate("/queue?origin=sessions&epic=example");
          await (await import("/test/browser/search.js")).settle();
        });
        assert(await page.locator("dialog.split-panel[open]").isVisible());
        assert.deepEqual(await page.evaluate(() => railItems.map(a => a.name)), ["Filter", "Select tickets"]);
        await tapRail(page, "Select tickets");
        await page.getByRole("checkbox", { name: "Select visible tickets" }).waitFor();
      }, 585],
      ["Duo rail starts with the stored light canvas before app.js", "start", "startTests", 382, async page => {
        await page.evaluate(() => localStorage.setItem("factoryTheme", JSON.stringify({ appearance: "light" })));
        await page.route("**/*", async route => {
          const path = new URL(route.request().url()).pathname;
          if (path === "/app.js") return route.fulfill({ contentType: "text/javascript", body: "" });
          return route.fulfill({ response: await route.fetch({ url: fixtures.origin + "/web" + (path === "/" ? "/index.html" : path) }) });
        });
        await page.goto(fixtures.origin);
        assert.deepEqual(await page.evaluate(() => [
          getComputedStyle(document.documentElement).colorScheme, getComputedStyle(document.body).backgroundColor,
          document.querySelector("meta[name=theme-color]").content.toLowerCase(),
        ]), ["light", "rgb(251, 251, 251)", "#fbfbfb"]);
      }],
      ["rail opens the selected run's T3 thread", "runs", "runsTests", 382, async page => {
        await page.evaluate(() => runsTests.show("/runs/run-1"));
        await installRail(page);
        await page.waitForFunction(() => window.railDetail?.id === "run-1");
        await page.evaluate(() => factoryRail.coverDetail("run-1"));
        assert(await page.locator(".runs-detail").evaluate(pane => pane.inert), "the covered page must not take a second tap");
        const opened = page.waitForRequest(req => new URL(req.url()).pathname === "/api/threads/th1/open");
        await page.route("**/api/threads/th1/open", route => route.fulfill({ status: 204 }));
        await tapRail(page, "Open in T3 Code");
        await opened;
      }],
      ["disconnected Controls resumes in place", "start", "startTests", 382, async page => {
        await page.evaluate(async () => {
          await startTests.show("/controls");
          const store = await import("/web/lib/store.js");
          store.subscribe();
          window.dispatchEvent(new Event("offline"));
        });
        const outage = page.getByRole("dialog", { name: "Forge is unreachable" });
        await outage.waitFor();
        await page.keyboard.press("Escape");
        assert(await outage.isVisible());
        await outage.getByRole("button", { name: "Retry connection" }).click();
        await outage.waitFor({ state: "hidden" });
        assert.equal(new URL(page.url()).pathname, "/controls");
      }],
      ["compact Runs states fit the list", "runs", "runsTests", 382, async page => {
        await page.evaluate(() => runsTests.show("/runs"));
        const group = page.getByRole("radiogroup", { name: "State" });
        assert(await group.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        await group.getByRole("radio", { name: /^All/ }).tap();
        assert.equal(await group.getByRole("radio", { checked: true }).innerText().then(t => t.split(/\s/)[0]), "All");
      }],
      ["touch navigation through Controls", "start", "startTests", 382, async page => {
        await page.locator(".tabbar").getByRole("link", { name: "Controls" }).tap();
        await page.getByRole("navigation", { name: "Forge controls" }).getByRole("link", { name: "Log" }).tap();
        await page.waitForURL("**/activity");
        assert.match(await page.locator("main h1").innerText(), /^Log/);
        assert.equal(await page.locator('.tabbar a[aria-current="location"]').textContent(), "Controls");
      }],
      ["a left swipe reveals the existing move action without dispatching", "queue", "queueTests", 382, async page => {
        await page.evaluate(() => queueTests.showOrder());
        const ticket = page.locator(".queued .queued-run .chain-row").filter({ hasText: "APP-30" });
        const move = page.getByRole("button", { name: "Move APP-30 to the top" });
        assert.equal(await move.isVisible(), false);
        await swipeLeft(ticket);
        await move.waitFor();
        assert.equal(await page.locator(".operation").count(), 0);
        assert.equal(await page.locator("dialog:modal").count(), 0);
      }],
      ["Duo rail on fold with a selected ticket", "ticket", "ticketTests", 382, async page => {
        await page.evaluate(async () => { await ticketTests.show("/queue"); await ticketTests.open("APP-1"); });
        await installRail(page);
        const panel = page.locator("dialog.ticket-panel[open]");
        for (const [width, height, split] of [[669, 867, true], [385, 571, false], [951, 585, true]]) {
          await page.setViewportSize({ width, height });
          await page.waitForFunction(split => {
            const d = document.querySelector("dialog.ticket-panel[open]");
            return d && d.matches(":modal") !== split && (split === d.classList.contains("split-panel"));
          }, split);
          await page.evaluate(async () => (await import("/test/browser/search.js")).settle());
          assert.deepEqual(await page.evaluate(() => railItems.map(a => a.name)), split ? ["Filter"] : []);
          if (split) assert(await page.evaluate(() => factoryRail.editFilters(railItems[0].path, {})));
          assert.equal(await panel.getAttribute("aria-label"), "APP-1");
          assert.equal(await panel.getByRole("button", { name: "Close", exact: true }).isVisible(), split);
          assert(await panel.getByRole("radio", { name: "Runs" }).isVisible());
          if (split) {
            const row = page.locator(".next:has(.next-ticket[aria-current=true])");
            const bounds = await row.boundingBox();
            assert(bounds.x + bounds.width <= (await panel.boundingBox()).x + 1,
              "the entire selected row, including its actions, fits beside detail");
          }
        }
      }],
      ["the ticket panel carries a phone row's other actions", "ticket", "ticketTests", 382, page => page.evaluate(() => ticketTests.origins())],
      ["landscape header fits", "start", "startTests", 951, async page => {
        await page.evaluate(() => startTests.show("/"));
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "landscape header stays inside the viewport");
      }],
      ["touch header controls", "start", "startTests", 382, async page => {
        await page.evaluate(() => startTests.show("/"));
        assert(await page.evaluate(() => { const controls = [...document.querySelectorAll(".top .right button, .tabbar a, .tabbar button")]; return controls.length >= 6 && controls.every(el => el.offsetWidth >= 44 && el.offsetHeight >= 44); }), "top bar and tab bar controls have 44px touch targets");
      }],
      ["medium provider columns", "start", "startTests", 951, async page => {
        await page.evaluate(() => startTests.show("/"));
        assert(await page.evaluate(() => { const rows = [...document.querySelectorAll(".machine")]; return rows.length === 3 && rows.every(row => row.getBoundingClientRect().top === rows[0].getBoundingClientRect().top); }), "provider meters share a row when the medium viewport fits them");
      }],
      ["compact ticket actions", "session-tickets", "sessionTests", 850, page => page.evaluate(() => sessionTests.rowHeight())],
      ["collapsed search and IME", "session-tickets", "sessionTests", 850, page => page.evaluate(() => sessionTests.density())],
      ["bounded unsaved changes", "start", "startTests", 382, async page => {
        await page.evaluate(async () => { const store = await import("/web/lib/store.js"); store.set(["pollSeconds"], 90); });
        await page.waitForSelector(".save-bar");
        await page.evaluate(() => { document.querySelector(".save-bar > span").textContent = "1200 unsaved changes"; });
        assert(await page.evaluate(() => { const r = document.querySelector(".save-bar").getBoundingClientRect(); return r.left >= 16 && r.right <= innerWidth - 16; }), "unsaved changes stay inside phone gutters");
      }],
      ["one current page", "start", "startTests", 382, async page => {
        await page.evaluate(() => startTests.show("/"));
        assert.equal(await page.locator('.shell [aria-current="page"]').count(), 1, "only one navigation link is the current page");
      }],
      ["accessible connection text", "start", "startTests", 382, async page => {
        assert(await page.evaluate(() => { const live = document.querySelector('.top [role="status"]'), text = live.querySelector(".conn-label") ?? live, style = getComputedStyle(text); return !!live.textContent.trim() && style.display !== "none" && style.visibility !== "hidden"; }), "compact connection status remains readable live-region text");
      }],
      ["native Search Enter", "session-tickets", "sessionTests", 850, async page => {
        assert.equal(await page.getByRole("button", { name: /^Filter runs/ }).count(), 1, "Search is available on demand");
        await page.getByRole("button", { name: /^Filter runs/ }).click();
        await page.getByRole("textbox", { name: "Find a ticket", exact: true }).fill("APP-2");
        await page.keyboard.press("Enter");
        // A second toggle would come from the page's own effects, so read once they have run.
        await page.evaluate(async () => (await import("/test/browser/search.js")).settle());
        assert.equal(await page.locator("input.search").count(), 0, "Enter closes Search once without reopening it");
      }],
    ];
    // The Queue on the outer display: 382 in a browser, 371 beside the app's native rail.
    for (const width of [371, 382]) cases.push(["phone Queue rows read in full under one compact header", "session-tickets", "sessionTests", width, async page => {
      await page.evaluate(() => sessionTests.showLongTitles());
      await installRail(page);
      const row = page.locator(".next").filter({ hasText: "APP-2" }), title = row.locator(".row-body > span");
      assert.deepEqual(await title.evaluate(el => {
        const text = document.createRange(), box = el.closest(".next-ticket").getBoundingClientRect(), run = el.closest(".next").querySelector(".next-actions").getBoundingClientRect();
        text.selectNodeContents(el);
        return { cut: el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1, escapes: [...text.getClientRects()].some(line => line.left < box.left || line.right > run.left + 1) };
      }), { cut: false, escapes: false }, "a long title and a long unbroken word are read in full beside Run");
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "the rows fit the page");
      // Header: the first ticket is near the top, and the filter chip shares one row with the page's controls.
      const box = locator => locator.first().boundingBox(), middle = b => b.y + b.height / 2;
      const chip = await box(page.getByRole("button", { name: "Remove Example" })), options = await box(page.getByRole("button", { name: /^Start options: / })), hold = await box(page.getByRole("switch", { name: "Queued runs" }));
      assert(Math.abs(middle(chip) - middle(options)) <= 1 && Math.abs(middle(chip) - middle(hold)) <= 1 && chip.x + chip.width <= options.x + 1, "the chip, Start options and the queue switch share one row");
      const top = (await box(page.locator(".next"))).y - (await box(page.locator(".page"))).y;
      assert(top <= 130, `the first ticket starts ${top}px down the page`);
      // Row: one button, and a facet line that leads with the project, key and age.
      const buttons = row.locator(".next-actions").locator("a, button");
      const shown = async () => (await buttons.evaluateAll(list => list.filter(el => el.getClientRects().length).map(el => el.getAttribute("aria-label"))));
      assert.deepEqual(await shown(), ["Run APP-2 now"]);
      assert.deepEqual(await row.locator(".meta > :visible").allTextContents(), ["Example", "APP-2", "1h", "Priority: high", "Difficulty: med", "bug", "app"]);
      assert.equal(await page.getByRole("radio", { name: /^Sessions/ }).locator("small").textContent(), "3", "the open view counts what the filter leaves");
      // A swipe shows the other actions and runs none; a touch elsewhere puts them away.
      await swipeLeft(row.locator(".next-ticket"));
      const revealed = await shown();
      assert(revealed.includes("Open the session that reported APP-2 in T3 Code") && revealed.includes("Remove APP-2 from Session tickets"), `a swipe shows the row's other actions: ${revealed}`);
      assert.equal(await page.getByRole("tooltip").count(), 0, "a swipe opens no tooltip over the header");
      for (const b of await buttons.all()) if (await b.isVisible()) assert((await b.boundingBox()).width >= 44, "revealed actions are touch targets");
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "revealed actions fit the page");
      assert.equal(await page.locator("dialog:modal").count(), 0);
      assert.equal(await page.evaluate(async () => (await import("/web/lib/store.js")).operations.value.length), 0);
      await page.locator(".next").filter({ hasText: "APP-5" }).locator(".meta").dispatchEvent("pointerdown", { bubbles: true });
      assert.deepEqual(await shown(), ["Run APP-2 now"]);
    }]);
    for (const [width, height] of [[360, 680], [382, 580], [385, 571]]) {
      cases.push(["narrow Storage counts", "cleanup", "cleanupTests", width, page => page.evaluate(() => cleanupTests.countLayout()), height]);
      for (const path of ["/settings", "/activity"]) cases.push([`narrow tabs ${path}`, "settings", "settingsTests", width,
        page => page.evaluate(path => settingsTests.tabStrip(path), path), height]);
    }
    for (const [fixture, actions] of [["triage", 1], ["session-tickets", 2]]) cases.push([
      `narrow swipe with ${actions} secondary actions`, fixture, null, 594, async page => {
        if (fixture === "triage") await page.evaluate(() => triageTests.showReady());
        await page.locator(".queue").evaluate(el => el.style.setProperty("--gutter-right", "calc(var(--gutter) + 59px)"));
        const row = page.locator(".next:has(.next-secondary)").first(), before = await row.boundingBox();
        await swipeLeft(row.locator(".next-ticket"));
        const buttons = row.locator(".next-secondary > .btn");
        assert.equal(await buttons.count(), actions);
        const end = await buttons.last().boundingBox();
        assert((await row.boundingBox()).x < before.x, "swiping left moves the row left");
        assert(end.x + end.width <= page.viewportSize().width - 59, "all actions clear the right inset");
      }, 368,
    ]);
    // The Queue page's three ticket views share one head; at each width, heads with the same layout must agree in height.
    // At 951px only the Session tickets fixture mounts the sidebar, which narrows its page to the phone head.
    const heads = {};
    for (const width of [360, 382, 385, 594, 669, 951]) for (const [fixture, api] of [["queue", "queueTests"], ["session-tickets", "sessionTests"], ["triage", "triageTests"]]) {
      cases.push([`${fixture} phone header`, fixture, api, width, async page => {
        const result = await page.evaluate(api => window[api].phoneHeader(), api);
        assert(result.coarse, "phone header check ran with touch input");
        const same = heads[`${width} ${result.narrow}`] ??= [];
        same.push(result.height);
        assert(Math.max(...same) - Math.min(...same) <= 1, `list page heads share one height at ${width}px: ${same.join(", ")}`);
      }]);
    }
    // Foldable poses with touch input; the fixture itself checks three-digit counts and overflow.
    for (const width of [360, 382, 385, 594, 669, 951]) cases.push(["Epics tab", "queue", "queueTests", width, async page => {
      assert((await page.evaluate(() => queueTests.epics())).coarse, "Epics check ran with touch input");
    }]);
    // The Queue's tabs, and on a phone its controls, stay on top of the rows that scroll under them.
    for (const [width, height] of [[382, 400], [594, 368], [669, 368], [951, 368]]) cases.push(["the Queue header stays while its list scrolls", "session-tickets", "sessionTests", width, async page => {
      await page.evaluate(() => sessionTests.show());
      const tops = () => page.evaluate(async () => {
        const { pageScroller } = await import("/web/lib/router.js"), pane = pageScroller();
        const parts = [document.querySelector('[aria-label="Queue view"]'), document.querySelector('[role="switch"][aria-label="Queued runs"]').closest("label")];
        const at = parts.map(el => { const r = el.getBoundingClientRect(); return { top: r.top, shown: el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) }; });
        const start = document.querySelector(".page.queue").getBoundingClientRect().top + (pane === window ? scrollY : pane.scrollTop);
        pane.scrollTo(0, 1e6);
        return { at, start, scrolled: pane === window ? scrollY : pane.scrollTop };
      });
      const before = await tops(), after = await tops();
      assert(before.scrolled > before.start, "the list scrolls the page past the header's own place");
      if (width > 700) return assert(after.at[0].shown && after.at[0].top >= 0, `the tabs stay on top at ${after.at[0].top}`);
      for (const [i, part] of after.at.entries()) assert(part.shown && Math.abs(part.top - (before.at[i].top - before.start)) <= 1, `header part ${i} stays on top at ${part.top}`);
    }, height]);
    // Held rows and the ticket panel keep their icon-only Investigate in T3 button usable at every pose.
    for (const width of [360, 382, 385, 594, 669, 951]) cases.push(["Investigate in T3", "queue", "queueTests", width, async page => {
      assert((await page.evaluate(() => queueTests.investigate())).coarse, "Investigate check ran with touch input");
    }]);
    // The project strip at folded and portrait poses; handles that reorder from 951 up.
    for (const [width, height] of [[382, 580], [594, 368], [385, 571], [669, 867], [951, 585]]) cases.push([
      "project order", "projects", "projectsTests", width, async page => {
        const rows = page.locator(".project-list [role=listitem]");
        const select = rows.locator("button:not(.grip)");
        assert.equal(await select.count(), 2, "each project has its own selection button");
        for (const [index, key] of [[1, "Space"], [0, "Enter"]]) {
          await select.nth(index).press(key);
          assert.equal(await select.nth(index).getAttribute("aria-current"), "true");
          assert.equal(await page.locator(".detail-head h2").textContent(), index ? "Library" : "Example app");
        }
        const result = await page.evaluate(() => projectsTests.order());
        assert(result.passed && result.strip === width < 900, `project order ran as ${result.strip ? "the strip" : "handles"}`);
      }, height,
    ]);
    for (const [width, height] of [[382, 580], [594, 368], [385, 571], [669, 867], [951, 585]]) cases.push([
      "workspace project selection", "projects", "projectsTests", width, page => page.evaluate(() => projectsTests.workspaces()), height,
    ]);
    await runCases(browser, name, fixtures.origin, cases.map(([test, fixture, , width, run, height = 800, hasTouch = true]) => ({ test, fixture, width, height, hasTouch, run })));
});
