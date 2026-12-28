import { createHash } from "node:crypto";
import { globSync, readFileSync, statSync } from "node:fs";
import { actions } from "../web/lib/actions.js";
import { PAGES, RAIL_ACTIONS, moved, match } from "../web/lib/router.js";
import { surfaces, aliases, migration, rail } from "../test/browser/dashboard.mjs";
import { scenarios, shared } from "../test/browser/gestures.mjs";

// Bind coverage to the complete dashboard, including changes that add no new
// route or store method (conditional controls, local actions and presentation).
function revision() {
  const hash = createHash("sha256");
  const files = globSync(["web/**/*", "src/web*.ts", "ios/Factory/FactoryRail.js"]).sort();
  for (const file of files) {
    if (!statSync(file).isFile()) continue;
    hash.update(file).update("\0").update(readFileSync(file)).update("\0");
  }
  return hash.digest("hex");
}

export function checkEvidence(id, required, contracts, build, evidence, cutover) {
  const stage = evidence?.stage ?? "legacy";
  if (stage === "legacy" && !cutover) return;
  if (stage !== "verified" && (cutover || stage !== "preview")) throw Error(`${id}: ${stage} lacks verified native evidence`);
  for (const capability of required) {
    if (!Array.isArray(build?.capabilities) || !build.capabilities.includes(capability)) throw Error(`${id}: missing installed capability ${capability}`);
  }
  if (!build.id || evidence.build !== build.id) throw Error(id + ": evidence does not match the installed build");
  if (stage === "preview") return;
  if (!Array.isArray(evidence.passed) || !evidence.passed.length) throw Error(id + ": missing native test results");
  if (evidence.revision !== build.revision) throw Error(`${id}: stale native evidence`);
  for (const key of contracts) {
    if (!evidence.passed.includes(key)) throw Error(`${id}: no proof for ${key}`);
  }
}

export function checkDashboard(cutover = false) {
  const destinations = PAGES.map(([path]) => path);
  for (const path of [...destinations, ...Object.keys(RAIL_ACTIONS), ...Object.values(RAIL_ACTIONS).flat().map(item => item.path)]) {
    if (!Object.hasOwn(surfaces, path)) throw Error("Unowned destination " + path);
  }
  for (const [id, commands] of Object.entries(RAIL_ACTIONS)) {
    for (const { path } of commands) if (!rail[id]?.includes(path)) throw Error("Unowned rail action " + id + "#" + path);
  }
  for (const [old, target] of Object.entries(aliases)) {
    if (moved(old) !== target || !surfaces[target]) throw Error("Unowned alias " + old);
  }
  const entries = Object.entries(surfaces);
  for (const verb of Object.keys(actions)) {
    if (!entries.some(([, surface]) => Object.hasOwn(surface.operations, verb))) throw Error("Unowned action " + verb);
  }
  for (const route of [...Object.keys(shared), ...Object.keys(rail), ...Object.keys(migration.evidence)]) {
    if (!surfaces[route]) throw Error("Unknown dashboard surface " + route);
  }
  for (const [, route] of scenarios) if (!surfaces[route]) throw Error("Unowned menu " + route);
  const current = revision();
  if (migration.reviewed !== current) throw Error("Review dashboard coverage and record revision " + current);
  if (!["legacy", "preview", "native"].includes(migration.default)) throw Error("Unknown dashboard default");
  const final = cutover || migration.default === "native";
  const build = migration.builds[migration.installed];
  const stages = { legacy: 0, preview: 0, verified: 0 };
  for (const [id, surface] of entries) {
    const { member, fixture, owner, capability, operations } = surface;
    if (!/^FORGE-\d+$/.test(member) || !capability || !/^(package|hosted|ui)\//.test(owner) || !statSync(fixture).isFile()) throw Error("Incomplete owner for " + id);
    if (id.startsWith("/") && match(id.replace(":id", "run-1")).path !== id.replace(":id", "run-1").split("?")[0]) throw Error("Stale route " + id);
    const contracts = Object.entries(operations).flatMap(([verb, states]) => {
      if (!verb || !states.trim()) throw Error("Missing operation or states for " + id);
      return states.split(" ").map(state => `${verb}.${state}`);
    });
    if (!contracts.length) throw Error("No workflows registered for " + id);
    for (const [from, to] of Object.entries(aliases)) if (to === id) contracts.push("alias." + from);
    for (const command of rail[id] ?? []) contracts.push("rail." + command);
    const gestures = scenarios.filter(([, route]) => route === id).map(([state, , , , rows]) => [state, rows]);
    if (shared[id]) gestures.push(["shared", shared[id]]);
    for (const [state, rows] of gestures) for (const [key, commands] of Object.entries(rows)) {
      for (const action of commands.length ? commands : ["suppressed"]) contracts.push(`${state}.${key}.${action}`);
    }
    const record = migration.evidence[id];
    // Receipts are data produced by the owning native tests. A preview
    // intentionally needs no passing receipt and cannot satisfy cutover.
    let evidence = record;
    if (record?.stage === "verified") {
      if (!/^test\/parity\/[\w-]+\.json$/.test(record.receipt)) throw Error(id + ": missing native receipt");
      const receipt = JSON.parse(readFileSync(record.receipt, "utf8"));
      if (receipt.surface !== id || receipt.owner !== owner || receipt.result !== "passed") throw Error(id + ": wrong native receipt");
      evidence = { ...receipt, stage: "verified" };
    }
    const required = [capability];
    if (gestures.length) required.push(surfaces["shell/lists"].capability);
    if (rail[id]) required.push(surfaces["shell/rail"].capability);
    checkEvidence(id, required, contracts, { ...build, id: migration.installed, revision: current }, evidence, final);
    stages[evidence?.stage ?? "legacy"]++;
  }
  return stages;
}

if (import.meta.main) console.log(checkDashboard(process.argv.includes("--cutover")));
