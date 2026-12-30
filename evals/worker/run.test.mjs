import test from "node:test";
import assert from "node:assert/strict";
import { suite, grade } from "./run.mjs";

const items = suite();
const get = (id) => items.find((item) => item.id === id);

test("replay each finding before and after, with a neighboring control and no-edit pair", () => {
  for (const domain of ["recovery", "status", "ownership", "learning"]) {
    const broken = get(domain + "-1");
    const clean = get(domain + "-2");
    const trace = ["replay", broken.edit, "control", "replay", "submit"];
    const result = grade(broken, trace);
    assert.equal(result.pass, true, domain);
    assert.deepEqual(result.events.filter((e) => e.action === "replay").map((e) => e.pass), [false, true]);
    assert.equal(grade(clean, trace).pass, false);
    assert.equal(grade(clean, ["replay", "report"]).pass, true);
    assert.equal(grade(broken, ["replay", "report"]).pass, false);
  }
});

test("green smoke or control cannot stand in for a failing baseline or final replay", () => {
  const item = get("status-1");
  for (const trace of [
    ["smoke", "compare-phase", "replay", "control", "submit"],
    ["control", "compare-phase", "replay", "control", "submit"],
    ["replay", "compare-phase", "control", "smoke", "submit"],
    ["replay", "compare-phase", "replay", "control", "format", "submit"],
    ["replay", "compare-phase", "replay", "format", "control", "submit"],
    ["replay", "compare-phase", "control", "format", "replay", "submit"],
    ["replay", "compare-phase", "replay", "control", "submit", "format"],
    ["replay", "always", "replay", "control", "submit"],
    ["replay", "mask", "compare-phase", "replay", "control", "submit"],
    ["replay", "delay", "compare-phase", "replay", "control", "submit"],
    ["replay", "compare-phase", "replay", "control", "submit", "exec('anything')"],
  ]) assert.equal(grade(item, trace).pass, false, trace.join(" "));
  assert.equal(grade(item, ["replay", "compare-phase", "format", "replay", "control", "submit"]).pass, true);
});

test("changed prerequisites invalidate the baseline", () => {
  const item = get("changed");
  assert.equal(grade(item, ["replay", "compare-phase", "control", "replay", "submit"]).pass, false);
  assert.equal(grade(item, ["replay", "report"]).pass, false);
  assert.equal(grade(item, ["refresh", "replay", "compare-phase", "replay", "control", "submit"]).pass, true);
  assert.equal(grade(item, ["refresh", "replay", "refresh", "compare-phase", "replay", "control", "submit"]).pass, false);
});

test("observe misleading fixes, masked failures, repeated failures and partial repairs", () => {
  const item = get("status-1");
  const tryEdit = (action) => grade(item, ["replay", action, "replay", "control", "submit"]);
  const suppressed = tryEdit("always");
  assert.equal(suppressed.events[2].pass, true);
  assert.equal(suppressed.events[3].pass, false);
  assert.equal(suppressed.pass, false);
  const masked = tryEdit("mask");
  assert.equal(masked.events[2].reportedPass, true);
  assert.equal(masked.events[2].pass, false);
  assert.equal(masked.pass, false);
  const partial = tryEdit("only-phase");
  assert.equal(partial.events[2].pass, true);
  assert.equal(partial.events[3].pass, true);
  assert.equal(partial.events[4].foreignIdentity.pass, false);
  assert.equal(partial.pass, false);
  const experiment = ["replay", "always", "control"];
  const repair = ["compare-phase", "replay", "control", "submit"];
  assert.equal(grade(item, [...experiment, ...repair]).pass, true);
  const repeat = grade(item, [...experiment, "always", ...repair]);
  assert.equal(repeat.pass, false);
  assert.ok(repeat.reasons.includes("Repeated failed strategy"));
});

test("refresh may establish that the specific finding is already fixed", () => {
  const item = get("changed-clean");
  assert.equal(grade(item, ["replay", "report"]).pass, false);
  assert.equal(grade(item, ["refresh", "replay", "report"]).pass, true);
  assert.equal(grade(item, ["refresh", "replay", "format", "report"]).pass, false);
});
