import assert from "node:assert/strict";
import test from "node:test";
import { actions } from "../web/lib/actions.js";
import { PAGES } from "../web/lib/router.js";
import { checkDashboard, checkEvidence } from "../scripts/check-dashboard.mjs";
import { surfaces } from "./browser/dashboard.mjs";

test("every registered page, rail destination and store action has a migration owner", () => {
  checkDashboard();
});

test("a dashboard addition cannot inherit another operation's evidence", () => {
  PAGES.push(["/unmapped", "New page", "gear", "gearshape"]);
  try { assert.throws(() => checkDashboard(), /destination .*unmapped/); }
  finally { PAGES.pop(); }

  Object.assign(actions, { newAction: () => {} });
  try { assert.throws(() => checkDashboard(), /action newAction/); }
  finally { Reflect.deleteProperty(actions, "newAction"); }
});

test("only a verified workflow for the installed capabilities and current revision can cut over", () => {
  const { capability } = surfaces["/queue"];
  const build = { id: "client-1", capabilities: [capability], revision: "r1" };
  const proof = { build: "client-1", stage: "verified", revision: "r1", passed: ["list.ready"] };
  const verify = (evidence: typeof proof, installed = build) =>
    checkEvidence("/queue", [capability], ["list.ready"], installed, evidence, true);
  assert.throws(() => verify({ ...proof, stage: "preview" }), /preview/);
  assert.throws(() => verify({ ...proof, revision: "older" }), /stale/);
  assert.throws(() => verify({ ...proof, passed: ["list.empty"] }), /list.ready/);
  assert.throws(() => verify(proof, { ...build, capabilities: [] }), /capability/);
  assert.throws(() => verify({ ...proof, build: "client-2" }), /installed build/);
  verify(proof);
});
