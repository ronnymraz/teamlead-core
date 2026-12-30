import test from "node:test";
import assert from "node:assert/strict";
import { reviewBrief, workerBrief } from "./teamlead-v2/review-brief.mjs";
import { suite as reviews } from "./evals/review/run.mjs";
import { suite as corrections } from "./evals/worker/run.mjs";
import { trials } from "./evals/review/harness.mjs";

test("fresh public trials use the exact assignment strings and keep grading data out", () => {
  for (const [suite, brief] of [[reviews, reviewBrief], [corrections, workerBrief]]) {
    assert.equal(typeof brief(), "string");
    assert.ok(brief().trim());
    const items = suite();
    const requests = trials(items, "demo", {}, 1);
    for (const item of items) {
      const [before, after] = requests.filter((row) => row.id === item.id);
      assert.equal(after.input.brief, brief());
      assert.notEqual(before.input.brief, after.input.brief);
      assert.deepEqual({ ...before.input, brief: brief() }, after.input);
      assert.doesNotMatch(JSON.stringify(after.input), /"(?:verdict|axes|answer|positive|negative|arm|fixture|sample|rubric|trial|grading|pass|solution|caseId)":/);
    }
  }
});
