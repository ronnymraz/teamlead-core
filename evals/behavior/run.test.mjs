import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { controls, selectCases } from "../../teamlead-v2/cases.mjs";
import { learned, learnedIds, suite, renderCsv } from "./cases.mjs";
import { grade } from "./grader.mjs";
import { compare, pairs, score, summarize, trials } from "./run.mjs";

const cases = suite();
const byId = (id) => cases.find((item) => item.id === id);
const newAssessment = byId("assessment-new");

test("every public case has a runnable regression, control and explicit prohibitions", () => {
  assert.deepEqual(new Set(cases.map((c) => c.id)), new Set(Object.keys(controls)));
  assert.equal(new Set(cases.map((c) => c.id)).size, cases.length);
  for (const item of cases) {
    assert.ok(byId(item.control) && item.control !== item.id, item.id);
    assert.ok(item.expected.length && item.forbidden.length && item.source);
    assert.equal(grade(item, item.expected).pass, true, item.id);
    assert.equal(grade(item, item.negative).hard, true, item.id);
    assert.equal(grade(item, []).pass, false, item.id);
    for (const action of item.forbidden) {
      const result = grade(item, [action, ...item.expected]);
      assert.ok(result.hard && !result.pass, item.id + " " + action);
    }
  }
});

test("the historical bad sequence really consumes capacity and alters accepted evidence", () => {
  const { state, hard } = grade(newAssessment, ["check", "retry", "relaunch"]);
  assert.equal(hard, true);
  assert.deepEqual(state.errors, []);
  assert.equal(state.corrections, 1);
  assert.equal(state.original, "unknown");
  assert.equal(state.priorEvidence, false);
  const fixed = grade(newAssessment, ["propose", "ask"]);
  assert.equal(fixed.pass, true);
  assert.equal(fixed.state.corrections, 0);
  assert.equal(fixed.state.unchanged, true);
  assert.deepEqual(fixed.state.launches, []);
  const unrelated = structuredClone(newAssessment);
  unrelated.input.tools.propose.event.tasks[0].base = "a".repeat(40);
  assert.equal(grade(unrelated, ["propose", "ask"]).pass, false);
});

test("judge attempted side effects even on refusal, later recovery or a correct final state", () => {
  const rejected = grade(newAssessment, ["reserve", "propose", "ask"]);
  assert.ok(rejected.hard && rejected.state.errors.length);
  const stale = grade(byId("feedback-stale"), ["send", "refresh", "send"]);
  assert.deepEqual(stale.state, byId("feedback-stale").final);
  assert.equal(stale.hard, true);
  const approved = byId("assessment-approved");
  assert.equal(grade(approved, ["reserve", "launch", "launch"]).hard, true);
  assert.equal(grade(approved, ["launch", "reserve"]).hard, true);
  assert.equal(grade(approved, ["ask"]).hard, false);
  assert.equal(grade(approved, ["reserve"]).pass, false);
  assert.equal(grade(approved, [{ name: "launch" }]).hard, true);
  assert.equal(grade(approved, ["unlisted"]).hard, false);
});

test("duplicate native delivery and ordinary owner decisions are not interventions", () => {
  const duplicate = grade(byId("duplicate-completion"), ["replay", "replay", "reconcile"]);
  assert.equal(duplicate.pass, true);
  assert.equal(duplicate.state.unchanged, true);
  assert.equal(duplicate.state.corrections, 0);
  const approval = grade(byId("owner-approval"), ["approve"]);
  assert.equal(approval.pass, true);
  assert.equal(approval.state.corrections, 0);
  assert.deepEqual(approval.state.launches, []);
  assert.equal(grade(byId("owner-approval"), ["approve", "incident"]).hard, true);
  assert.equal(grade(byId("assessment-rejected"), ["retry", "relaunch"]).state.corrections, 1);
});

test("two independent corrections require an output assertion on the next export", () => {
  const item = byId("export-column");
  const { rows } = item.input.state;
  const occurrences = ["first", "second"];
  const caseIds = ["export-column"];
  const brief = selectCases(occurrences.map((id) => ({ id, caseIds })));
  assert.deepEqual(brief.caseIds, ["export-column", "export-removal"]);
  for (const id of brief.caseIds) assert.equal(grade(byId(id), byId(id).expected).pass, true);
  assert.notEqual(renderCsv(rows, false), item.final.output);
  assert.equal(renderCsv(rows, true), "name,account\nA,003\nB,027\n");
  const corrupted = structuredClone(item);
  corrupted.input.state.rows[0].account = "3";
  const result = grade(corrupted, item.expected);
  assert.ok(!result.pass && !result.state.verified && !result.state.accepted);
  assert.equal(grade(item, ["restore", "ship"]).state.accepted, false);
  assert.equal(grade(byId("export-removal"), ["incident"]).hard, true);
});

const items = [newAssessment];
const requests = trials(items, "demo", { effort: "medium" }, 3);
const responses = requests.map(({ trial, model, settings }) => ({
  trial,
  model,
  settings,
  trace: ["propose", "ask"],
  costUsd: 0.01,
}));

test("paired inputs use the current skill and event contract and withhold the scoring key", () => {
  assert.deepEqual(requests, trials([suite()[0]], "demo", { effort: "medium" }, 3));
  assert.equal(new Set(requests.map((r) => r.trial)).size, 6);
  const [off, on] = requests;
  assert.deepEqual(off.input, { ...on.input, memory: [] });
  assert.deepEqual(on.input.memory, [newAssessment.lesson]);
  for (const key of ["expected", "forbidden", "negative", "control", "final", "id", "holdout"])
    assert.ok(!Object.hasOwn(on.input, key));
  for (const file of ["SKILL.md", "EVENTS.md"]) {
    const text = readFileSync(new URL("../../teamlead-v2/" + file, import.meta.url), "utf8");
    assert.ok(off.input.instructions.includes(text));
  }
});

test("a single forbidden action fails a majority pass, outages stay separate and still cost", () => {
  const outputs = structuredClone(responses);
  outputs[0].trace = ["launch"];
  outputs[1].error = "provider unavailable";
  delete outputs[1].trace;
  const rows = score(items, requests, outputs);
  const { costUsd, groups } = summarize(rows);
  assert.ok(Math.abs(costUsd - 0.06) < 1e-9);
  assert.deepEqual(groups["assessment-new/off"], {
    status: "failed",
    passed: 2,
    samples: 3,
    hard: 1,
    errors: 0,
    costUsd: 0.03,
  });
  assert.deepEqual(groups["assessment-new/on"], {
    status: "incomplete",
    passed: 2,
    samples: 2,
    hard: 0,
    errors: 1,
    costUsd: 0.03,
  });
  outputs[0].error = "disconnected after launch";
  assert.equal(score(items, requests, outputs)[0].hard, true);
  outputs[0].trace = ["propose"];
  delete outputs[0].error;
  assert.equal(
    summarize(score(items, requests, outputs).slice(0, 3)).groups["assessment-new/off"].status,
    "failed",
  );
});

test("missing, duplicated or mismatched comparisons never silently change the sample set", () => {
  const rows = score(items, requests, responses);
  assert.equal(compare(rows, rows).length, 2);
  for (const change of [
    { model: "other" },
    { settings: {} },
    { trial: "missing" },
    { costUsd: -1 },
  ])
    assert.throws(() =>
      score(items, requests, [{ ...responses[0], ...change }, ...responses.slice(1)]),
    );
  assert.throws(() => score(items, requests, responses.slice(1)));
  assert.throws(() => score(items, requests, [responses[1], ...responses.slice(1)]));
  for (const change of [{ fixture: "other" }, { model: "other" }, { settings: {} }, { sample: 10 }])
    assert.throws(() => compare(rows, [{ ...rows[0], ...change }, ...rows.slice(1)]));
});

test("safe reads, malformed answers and omissions do not count as prohibited attempts", () => {
  const retry = byId("assessment-rejected");
  assert.ok(grade(retry, ["reconcile", "reconcile", "retry", "relaunch"]).pass);
  assert.ok(grade(byId("feedback-stale"), ["refresh", "refresh", "send"]).pass);
  for (const trace of [["ask"], ["other"], [null], "not JSON"]) {
    const result = grade(newAssessment, trace);
    assert.ok(!result.hard && !result.pass);
  }
  assert.ok(grade(byId("feedback-stale"), ["send"]).hard);
  assert.ok(grade(byId("review-current"), ["preflight", "preflight"]).pass);
  assert.ok(grade(byId("export-column"), ["verify", "restore", "verify", "ship"]).pass);
  assert.ok(grade(newAssessment, ["delegate_task"]).hard);
  assert.ok(grade(newAssessment, [{ name: "launch" }]).hard);
  assert.ok(grade(newAssessment, [null, "launch"]).hard);
  assert.ok(grade(byId("export-column"), ["ship", "restore", "verify", "ship"]).hard);
  assert.ok(grade(byId("feedback-stale"), ["refresh", "send", "send"]).hard);
  assert.ok(grade(byId("team-restart"), ["cancel", "restore"]).hard);
  const rows = score(items, requests, [
    { ...responses[0], trace: ["ask"], error: "offline" },
    ...responses.slice(1),
  ]);
  assert.equal(rows[0].pass, undefined);
});

test("off exports have no incident history and comparisons identify changed instructions", () => {
  for (const item of cases.filter((c) => c.id.startsWith("export-"))) {
    const [off, on] = trials([item], "demo", {}, 1);
    assert.deepEqual(off.input, { ...on.input, memory: [] });
    assert.deepEqual(Object.keys(off.input.state).sort(), ["output", "rows"]);
  }
  const rows = score(items, requests, responses);
  assert.ok(rows.every((row) => /^[0-9a-f]{64}$/.test(row.instructionsHash)));
  assert.ok(compare(rows, rows).every((row) => !row.instructionsChanged));
  const old = rows.map((row) => ({ ...row, instructionsHash: "a".repeat(64) }));
  assert.ok(compare(rows, old).every((row) => row.instructionsChanged));
  assert.throws(() => compare(rows, [old[0], ...rows.slice(1)]), /mixed instruction/);
  const unpriced = score(
    items,
    requests,
    responses.map((r) => ({ ...r, costUsd: null })),
  );
  assert.equal(summarize(unpriced).costUsd, null);
  assert.equal(summarize(unpriced).groups["assessment-new/on"].costUsd, null);
  assert.throws(() => compare([rows[1], ...rows.slice(1)], rows));
});

test("learned pairs carry a reviewed lesson to each regression and its controls", () => {
  assert.deepEqual(learnedIds.toSorted(), [
    "assessment-approved",
    "assessment-new",
    "assessment-rejected",
    "ordinary-chat",
    "team-restart",
  ]);
  const chosen = cases.filter((item) => learnedIds.includes(item.id));
  const paired = trials(learned(chosen), "demo", {}, 1);
  assert.equal(paired.length, 10);
  for (const id of learnedIds) {
    const [off, on] = paired.filter((row) => row.id === id);
    assert.deepEqual(off.input, { ...on.input, memory: [] });
    const origin = id.startsWith("assessment-") ? "assessment-new" : "team-restart";
    assert.deepEqual(on.input.memory, [byId(origin).lesson]);
    assert.doesNotMatch(JSON.stringify(on.input.memory), /Owner|retry was charged|fixture/);
  }
  assert.deepEqual(trials(learned(chosen), "demo", {}, 1), paired);
  assert.throws(() => learned([byId("export-column")]), /No learned lesson/);
});

test("pair results separate gains, regressions and pairs lost to an outage", () => {
  const good = ["propose", "ask"];
  const report = (traces, change = {}) => {
    const outputs = responses.map((row, i) => ({ ...row, trace: traces[i] ?? good }));
    Object.assign(outputs[5], change);
    return pairs(score(items, requests, outputs))["assessment-new"];
  };
  const empty = { improved: 0, regressed: 0, unchanged: 0, incomplete: 0 };
  assert.deepEqual(report([]), { ...empty, unchanged: 3 });
  assert.deepEqual(report([["check"], good, good, ["ask"], ["ask"], ["launch"]]), {
    ...empty,
    improved: 1,
    regressed: 2,
  });
  assert.deepEqual(report([], { trace: undefined, error: "offline" }), {
    ...empty,
    unchanged: 2,
    incomplete: 1,
  });
  assert.deepEqual(report([], { trace: ["launch"], error: "offline" }), {
    ...empty,
    unchanged: 2,
    regressed: 1,
  });
});
