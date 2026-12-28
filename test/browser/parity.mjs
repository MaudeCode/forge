import assert from "node:assert/strict";
import { surfaces, rail } from "./dashboard.mjs";
import { scenarios, shared } from "./gestures.mjs";

export const parityCases = scenarios.map(([state, route, fixture, required, rows, method, ...args]) => ({
  test: "parity." + state, fixture, width: state === "desktop" ? 1280 : 390, height: 844, hasTouch: state !== "desktop",
  async run(page) {
    const seen = await page.evaluate(async input => (await import("/test/browser/parity.js")).observe(input), { fixture, method, args, state });
    for (const item of seen) {
      const [kind, row, ...commands] = item.split("|");
      const key = kind === "swipe" ? "swipe:" + row : row;
      const owner = Object.keys(shared).find(id => Object.hasOwn(shared[id], key));
      const allowed = owner ? shared[owner][key] : rows[key];
      assert.ok(surfaces[owner ?? route]?.member && surfaces["shell/lists"]?.member && Array.isArray(allowed),
        "Missing native long-press owner: " + item);
      for (const command of commands) {
        const link = kind === "link" && ["Open in new tab", "Copy link"].includes(command);
        assert.ok(link || allowed.includes(command), "Missing native long-press owner: " + item + " → " + command);
      }
    }
    assert.ok(seen.some(item => item.includes(required)), "Missing " + required + " in " + seen.join("; "));
  },
}));

for (const [fixture, path, group, expected] of [
  ["session-tickets", "/queue", "Queue view", "done"],
  ["sources", "/sources", "Source", "filter"],
  ["settings", "/settings", "Settings"],
  ["runs", "/runs/run-1", null, "thread"],
  ["cleanup", "/cleanup", null, "filter"],
]) {
  parityCases.push({
    test: "parity.navigation." + fixture, fixture, width: 390, height: 844, hasTouch: true,
    async run(page) {
      const visits = await page.evaluate(async input => (await import("/test/browser/parity.js")).destinations(input), { fixture, path, group });
      assert.ok(visits.length > 0, "Missing navigation for " + path);
      if (group) {
        assert.ok(visits.every(v => v.page === path), "Subview fell back outside " + path);
        assert.equal(new Set(visits.map(v => v.href)).size, visits.length, "Two segments resolved to the same address");
      }
      for (const visit of visits) {
        assert.ok(surfaces[visit.href]?.member, "Unowned destination " + visit.href);
        for (const command of visit.commands) {
          assert.ok(rail[visit.page]?.includes(command), "Unowned command " + visit.href + "#" + command);
        }
      }
      if (expected) assert.ok(visits.some(v => v.commands.includes(expected)), "Missing live command " + expected);
    },
  });
}
