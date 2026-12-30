import test from "node:test";
import assert from "node:assert/strict";
import { suite, example } from "../review/run.mjs";
import { validateVerdict } from "../../teamlead-v2/review-policy.mjs";

test("the runtime accepts each reference verdict and refuses contradictory decisions", () => {
  const seen = new Set();
  for (const item of suite()) {
    const { reviewEvidence } = example(item);
    seen.add(item.verdict);
    const reject = item.verdict === "block";
    const findings = reviewEvidence.items.filter(i => i.disposition === "blocker").map(i => i.id);
    const event = { reviewEvidence, reject, findings };
    assert.equal(validateVerdict(event), item.verdict, item.id);
    assert.throws(() => validateVerdict({ ...event, reject: !reject }), /contradicts/);
    assert.throws(() => validateVerdict({ ...event, findings: [...findings, "invented"] }), /findings/);
    if (reject) {
      const blocker = reviewEvidence.items.find(i => i.disposition === "blocker");
      blocker.failures = blocker.runs + 1;
      assert.throws(() => validateVerdict(event), /more failures/);
    }
  }
  assert.deepEqual(seen, new Set(["approve", "block", "clarify"]));
});
