// Runs every fixture's own checks in Chromium and WebKit, at desktop and phone widths unless a fixture names its sizes.
// FIXTURE_ORIGIN optionally names a server to load the fixtures from.
import { engines, ready, runCases, serveFixtures } from "./fixtures.mjs";
import { parityCases } from "./parity.mjs";

const sizes = [[1280, 844], [390, 844], [669, 844]];
const suites = [
  ["capacity", "capacityTests", ["run", "allowances", "labelModes", "manualModelStatus", "modelRemoval", "settingsLayout", "epicHold", "schedule", "scheduleStatus", "notificationsOff", "notificationChoices", "notificationTest", "milestoneStatus"]],
  ["cleanup", "cleanupTests", ["run", "address", "failedReady", "deleteUnused", "deckIsolation", "previousFailure", "maintainedInventory", "liveRefresh"]],
  ["now", "nowTests", ["run", "load", "epicLink", "blockedTicket", "refusedStart"]],
  ["projects", "projectsTests", ["run"]],
  ["queue", "queueTests", ["paging", "runsHeader", "queueTransitions", "runsControls", "runsHistory", "runProjects", "run", "readiness", "epics", "epicProjects", "epicGroups", "epicMembers", "epicPanel", "queueViews", "countTabs", "manualOnly", "holds", "answerHolds", "foldLists", "hold", "reorder", "progress", "projectOrder", "clockTick"]],
  ["runs", "runsTests", ["run", "address", "reportReads"]],
  ["select", "selectTests", ["menu", "run", "runProjects"]],
  ["session-tickets", "sessionTests", ["paging", "run", "bulk", "overrides", "providerChoice", "unavailableProjects", "readiness", "compactRows", "overflowEdges"]],
  ["settings", "settingsTests", ["run", "runRepair", "tokens"]],
  ["sources", "sourcesTests", ["run", "address"]],
  ["start", "startTests", ["run", "remembers"]],
  ["start", "startTests", ["duoLayout"], [[382, 580], [594, 368], [669, 867], [951, 585], [385, 571], [1280, 800]]],
  ["ticket", "ticketTests", ["run"]],
  ["toast", "toastTests", ["run"], [[390, 844], [320, 568], [568, 320], [1280, 800]]],
  ["triage", "triageTests", ["paging", "run", "ready", "promotion", "inbox", "matches", "triageNow", "providers", "feedback"]],
  ["upstream", "upstreamTests", ["run"]],
];
const cases = suites.flatMap(([fixture, api, tests, at = sizes]) => tests.flatMap(test => at.map(([width, height]) => ({
  test: `${fixture}.${test}`, fixture, width, height, hasTouch: width <= 951,
  // A check throws when it fails.
  run: page => page.evaluate(([api, test]) => window[api][test]().then(() => {}), [api, test]),
}))));
// A reload between the two halves: only stored state can carry the lists across it.
for (const [width, height] of sizes) cases.push({ test: "queue.keptViews", fixture: "queue", width, height, hasTouch: width <= 951, run: async page => {
  await page.evaluate(() => queueTests.keepViews());
  await page.reload();
  await ready(page, "queue");
  await page.evaluate(() => queueTests.keptViews());
} });

cases.push(...parityCases);
await using fixtures = await serveFixtures(process.env.FIXTURE_ORIGIN);
await Promise.all(engines.map(async ([name, engine]) => {
  const browser = await engine.launch();
  try { await runCases(browser, name, fixtures.origin, cases); }
  finally { await browser.close(); }
}));
