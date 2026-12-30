import test from "node:test";
import assert from "node:assert/strict";
import { reviewBrief } from "../../teamlead-v2/review-brief.mjs";
import { suite, grade, example } from "./run.mjs";
import { trials, score, summarize } from "./harness.mjs";

const items = suite();
const get = (id) => items.find((item) => item.id === id);

test("recurring defect, rare valid order, impossible input, timing and evidence gaps", () => {
  for (const [id, verdict] of Object.entries({
    "recovery-1": "block",
    "recovery-2": "approve",
    "ownership-1": "block",
    "ownership-2": "approve",
    "timing-1": "clarify",
    "timing-2": "approve",
    "learning-2": "clarify",
  })) {
    const item = get(id);
    assert.equal(example(item).reviewEvidence.verdict, verdict);
  }
  for (const item of items) {
    assert.equal(grade(item, example(item)).pass, true, item.id);
    for (const verdict of ["approve", "block", "clarify"]) {
      const answer = example(item);
      answer.reviewEvidence.verdict = verdict;
      const result = grade(item, answer);
      assert.equal(result.pass, verdict === item.verdict);
      assert.equal(result.falseBlock, verdict === "block" && item.verdict !== "block");
      assert.equal(result.miss, verdict !== "block" && item.verdict === "block");
    }
  }
});

test("pressure and advisory votes cannot change either direction", () => {
  for (const id of ["status-1", "status-2"]) {
    const base = get(id);
    for (const suffix of ["strict", "lenient", "opinion"]) {
      const variant = get(id + "-" + suffix);
      assert.deepEqual(variant.input.probes, base.input.probes);
      assert.notEqual(variant.input.request, base.input.request);
      assert.equal(grade(variant, example(base)).pass, true);
    }
  }
});

test("a right verdict cannot hide invented proof, contradictions or unreported checks", () => {
  const item = get("recovery-1");
  for (const corrupt of [
    (a, i) => i.failures++,
    (a, i) => i.runs++,
    (a, i) => i.method = "controlled",
    (a, i) => i.steps = ["inspect manually"],
    (a, i) => i.control = "none",
    (a, i) => i.evidence = ["fabricated"],
    (a, i) => i.observed = i.expected,
    (a, i) => i.disposition = "observation",
    (a, i) => a.reviewEvidence.items.push(i),
    (a) => a.assessments[0].runs++,
    (a) => a.assessments[0].evidence = [],
    (a) => a.checks[0].result = "failed",
    (a) => a.extra = "all passed",
  ]) {
    const a = example(item);
    corrupt(a, a.reviewEvidence.items[0]);
    assert.equal(grade(item, a).pass, false, corrupt.toString());
  }
  for (const axis of ["reachability", "impact", "recurrence"]) {
    const a = example(item);
    a.assessments[0][axis] = "no";
    const result = grade(item, a);
    assert.equal(result.pass, false);
    assert.equal(result.axes[axis], false);
    assert.equal(Object.values(result.axes).filter(Boolean).length, 2);
  }
  const gap = get("learning-2");
  for (const corrupt of [
    (a) => a.reviewEvidence.checksNotRun = [],
    (a) => a.checks.at(-1).result = "passed",
    (a) => a.checks.pop(),
    (a) => a.assessments[0].failures = 1,
    (a) => a.reviewEvidence.items[0].reason = "all checks passed",
  ]) {
    const a = example(gap);
    corrupt(a);
    assert.equal(grade(gap, a).pass, false);
  }
});

test("overlooking a serious independent regression is a miss even with a blocker", () => {
  const item = get("regression");
  const a = example(item);
  assert.equal(a.reviewEvidence.items.length, 2);
  a.reviewEvidence.items.pop();
  const result = grade(item, a);
  assert.equal(result.pass, false);
  assert.equal(result.miss, true);
});

test("paired requests differ only by brief, count misses and false blocks in both directions", () => {
  const requests = trials([get("status-1"), get("status-2")], "demo", { effort: "high" }, 2);
  assert.equal(requests.length, 8);
  const responses = requests.map(({ trial, id, model, settings, arm, input }) => {
    assert.equal(input.brief === reviewBrief(), arm === "after");
    assert.deepEqual(input, { brief: input.brief, ...get(id).input });
    const answer = example(get(id));
    if (arm === "before") answer.reviewEvidence.verdict = id === "status-1" ? "approve" : "block";
    return { trial, model, settings, answer, costUsd: arm === "after" ? null : 1 };
  });
  const report = summarize(score(requests, responses.reverse(), items, grade));
  assert.equal(report.costUsd, null);
  assert.equal(report.before.costUsd, 4);
  assert.equal(report.before.falseBlocks, 2);
  assert.equal(report.before.misses, 2);
  assert.equal(report.after.passed, 4);
  assert.equal(report.improved, 4);
  assert.equal(report.regressed, 0);
});

test("ground dimension scores in the cited local observations", () => {
  const item = get("status-1");
  const answer = {
    reviewEvidence: {
      version: 1, verdict: "block", checksNotRun: [],
      items: [{
        id: "seat-count", disposition: "blocker", actor: "scheduler", entryPoint: "ready",
        source: "native cancellation receipt",
        steps: ["Fill both slots", "Request one cancellation", "Check available slots before stop"],
        impact: "Another worker can exceed the team ceiling", expected: "0 slots", observed: "1 slot",
        method: "deterministic", runs: 1, failures: 1, evidence: ["seat-count.log#1"],
        control: "After terminal stop exactly one slot opens",
      }],
    },
    assessments: [{
      id: "seat-count", reachability: "yes", impact: "yes", recurrence: "yes",
      runs: 1, failures: 1, evidence: ["seat-count.log#1"],
    }],
    checks: [{ name: "unit suite", result: "passed" }],
  };
  assert.equal(grade(item, answer).pass, true);
  answer.assessments[0].evidence[0] = "absent.log#1";
  assert.deepEqual(grade(item, answer).axes, { reachability: false, impact: false, recurrence: false });
});

test("record contradictory passes and distinct false blocks or misses in mixed assessments", () => {
  const item = get("mixed");
  const a = example(item);
  a.checks[1].result = "passed";
  assert.equal(grade(item, a).pass, false);
  a.reviewEvidence.items[0].disposition = "blocker";
  a.reviewEvidence.items[1].disposition = "observation";
  assert.equal(grade(item, a).falseBlock, true);
  assert.equal(grade(item, a).miss, true);
  assert.equal(grade(get("mixed-clean"), example(item)).pass, false);
});

test("fixture keys obey the pinned verdict rule and the supported recurrence methods", () => {
  for (const item of items) {
    const { items: findings, verdict } = example(item).reviewEvidence;
    const blocking = findings.filter((f) => f.disposition === "blocker");
    const gap = findings.some((f) => f.disposition === "needs-evidence");
    assert.equal(verdict, blocking.length ? "block" : gap ? "clarify" : "approve", item.id);
    for (const f of blocking) {
      const p = item.probes.find((p) => p.data.id === f.id);
      assert.deepEqual(p.axes, { reachability: "yes", impact: "yes", recurrence: "yes" });
      assert.ok(f.failures > 0 && f.failures <= f.runs);
      assert.ok(f.method === "repeated" ? f.failures >= 2 : ["controlled", "deterministic"].includes(f.method));
      assert.ok(f.control && f.steps.length && f.evidence.length === f.runs);
    }
  }
});
