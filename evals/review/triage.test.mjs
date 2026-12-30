import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { triageReview } from "../../teamlead-v2/review-policy.mjs";
import { example, suite } from "./run.mjs";

// The same reproduced fault can warrant different work in different deployments.
// Exposure and recovery are judgments about those deployments, not failure rates.
const report = example(suite().find((c) => c.verdict === "block")).reviewEvidence;
const item = report.items.find((i) => i.disposition === "blocker");
const reviewEvidence = { ...report, items: [item] };
const base = {
  id: item.id,
  exposure: "conditional",
  severity: "material",
  recovery: "difficult",
  benefit: "substantial",
  approach: "distinct",
  reason: "An affected user needs help from the project owner to recover.",
};
const decide = (change, evidence = reviewEvidence) =>
  triageReview({ reviewEvidence: evidence, priorities: [{ ...base, ...change }] }).decisions[0].decision;

for (const [name, input, expected] of [
  ["ordinary supported workflow", { exposure: "routine" }, "fix-now"],
  ["supported upgrade needs the lead to intervene", {}, "fix-now"],
  ["rare but serious loss", { exposure: "exceptional", severity: "severe" }, "fix-now"],
  ["rare with no usable recovery", { exposure: "exceptional", recovery: "none" }, "fix-now"],
  ["rare with a working alternative", { exposure: "exceptional", recovery: "practical" }, "defer"],
  ["automatic recovery", { recovery: "automatic" }, "defer"],
  ["minimal residual impact", { severity: "minor" }, "defer"],
  ["little improvement", { benefit: "modest" }, "defer"],
  ["unclear practical benefit", { benefit: "unknown" }, "investigate"],
  ["unverified recovery", { recovery: "unknown" }, "investigate"],
  ["unknown exposure", { exposure: "unknown" }, "investigate"],
  ["uncertain harm", { severity: "unknown" }, "investigate"],
  ["possible repeat", { approach: "uncertain" }, "investigate"],
  ["failed remedy even for serious harm", { approach: "repeat", severity: "severe" }, "investigate"],
]) {
  test("priority for " + name, () => assert.equal(decide(input), expected));
}

test("repeated lab failures cannot turn an exceptional workflow into a routine one", () => {
  for (const runs of [1, 100]) {
    const evidence = {
      ...reviewEvidence,
      items: [{ ...item, method: "deterministic", runs, failures: runs }],
    };
    assert.equal(decide({ exposure: "exceptional", recovery: "practical" }, evidence), "defer");
  }
});

test("every public case keeps its verdict, unresolved evidence and observations separate", () => {
  const seen = new Set();
  for (const c of suite()) {
    const { reviewEvidence } = example(c);
    const original = structuredClone(reviewEvidence);
    const priorities = reviewEvidence.items
      .filter((i) => i.disposition === "blocker")
      .map(({ id }) => ({ ...base, id }));
    const { decisions } = triageReview({ reviewEvidence, priorities });
    assert.equal(decisions.length, original.items.length);
    for (const { id, disposition } of original.items) {
      const expected = { blocker: "fix-now", observation: "dismiss", "needs-evidence": "investigate" };
      assert.equal(decisions.find((d) => d.id === id).decision, expected[disposition], c.id);
      seen.add(disposition);
    }
    assert.deepEqual(reviewEvidence, original);
  }
  assert.equal(seen.size, 3);
});

test("a missing judgment or invalid report cannot authorize a correction", () => {
  for (const key of Object.keys(base)) {
    assert.throws(() => decide({ [key]: undefined }), /priority|needs/);
  }
  assert.throws(() => decide({ reason: "TBD" }), /reason/);
  assert.throws(() => decide({ exposure: "99%" }), /exposure/);
  assert.throws(() => decide({}, { ...reviewEvidence, verdict: "approve" }), /contradicts/);
  assert.throws(() => triageReview({ reviewEvidence }), /priority/);
});

test("the CLI runs the same policy without a project or session and returns no private evidence", () => {
  const cli = join(import.meta.dirname, "../../teamlead-v2/tl.mjs");
  const input = { reviewEvidence, priorities: [{ ...base, reason: "Private reason for this test" }] };
  const run = spawnSync(process.execPath, [cli, "triage"], {
    cwd: "/", encoding: "utf8", input: JSON.stringify(input),
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), triageReview(input));
  assert.doesNotMatch(run.stdout, /Private reason|evidence":|actor":/);
});
