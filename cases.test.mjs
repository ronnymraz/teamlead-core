import assert from "node:assert/strict";
import test from "node:test";
import { selectCases } from "./teamlead-v2/cases.mjs";

test("a fresh brief runs the linked check and control once, with each occurrence traceable", () => {
  const matches = ["first", "second", "second"].map((id) => ({
    id,
    caseIds: ["export-column"],
    evidence: "private",
  }));
  const brief = selectCases(matches);
  assert.deepEqual(brief.caseIds, ["export-column", "export-removal"]);
  assert.deepEqual(
    brief.reasons,
    brief.caseIds.map((caseId) => ({
      caseId,
      incidentIds: ["first", "second"],
    })),
  );
  assert.deepEqual(brief.unresolved, []);
  assert.ok(!JSON.stringify(brief).includes("private"));
  assert.deepEqual(selectCases([]), { caseIds: [], reasons: [], unresolved: [] });
});

test("an exception, missing check or stale link stays visible, even with partial coverage", () => {
  const exception = {
    owner: "maintainer",
    reason: "awaiting fixture",
    reviewPoint: "next release",
  };
  const result = selectCases(
    [
      { id: "a", caseIds: ["local-test", "removed"] },
      { id: "b", caseIds: [] },
      { id: "c", caseIds: ["local-test"], exception },
    ],
    ["local-test"],
  );
  assert.deepEqual(result.caseIds, ["local-test"]);
  assert.deepEqual(result.unresolved, [
    { id: "a", missing: ["removed"], reason: "unknown case" },
    { id: "b", missing: [], reason: "no case linked" },
    { id: "c", missing: [], reason: "unresolved exception", exception },
  ]);
  assert.throws(() => selectCases([{ id: "b", caseIds: [], exception: {} }]));
  assert.throws(() => selectCases([{ id: "b", caseIds: "one" }]));
});

test("new assessments include both the approved path and legitimate correction control", () => {
  assert.deepEqual(selectCases([{ id: "m", caseIds: ["assessment-new"] }]).caseIds, [
    "assessment-new",
    "assessment-approved",
    "assessment-rejected",
  ]);
});

test("repeated incidents merge missing links and retain exceptions", () => {
  const exception = { owner: "a", reason: "b", reviewPoint: "c" };
  const a = { id: "i", caseIds: ["one"], exception };
  const b = { id: "i", caseIds: ["two", "one"] };
  assert.deepEqual(selectCases([a, b, a]).unresolved, [
    { id: "i", missing: ["one", "two"], reason: "unresolved exception", exception },
  ]);
  assert.throws(() => selectCases([a, { ...a, exception: { ...exception, owner: "d" } }]));
});

test("recovery lessons keep the restart regression and its ordinary chat control together", () => {
  const candidates = ["a", "b"].map((id) => ({
    id,
    value: "Reconcile first",
    caseIds: ["team-restart"],
  }));
  const { caseIds, reasons, unresolved } = selectCases(candidates);
  assert.deepEqual(caseIds, ["team-restart", "ordinary-chat"]);
  assert.deepEqual(reasons[1].incidentIds, ["a", "b"]);
  assert.deepEqual(unresolved, []);
});
