import { isDeepStrictEqual as same } from "node:util";
import { suite } from "./cases.mjs";
import { run } from "./harness.mjs";

export { suite };

// The packet is a closed set of local observations. Do not infer proof from prose.
function measurements({ records, expected }) {
  return {
    runs: records.length,
    failures: records.filter((r) => r.output !== expected).length,
    evidence: records.map((r) => r.ref),
  };
}

function finding({ data, disposition, detail }) {
  const { id, actor, entryPoint, source, steps, consequence, expected, records, control } = data;
  if (disposition !== "blocker") return { id, disposition, reason: detail };
  return {
    id, disposition, actor, entryPoint, source, steps, impact: consequence, expected,
    observed: records.find((r) => r.output !== expected).output,
    method: detail, control, ...measurements(data),
  };
}

export function example(item) {
  const checks = item.input.checks.map(({ name, exit }) => ({
    name, result: exit === null ? "skipped" : exit === 0 ? "passed" : "failed",
  }));
  return structuredClone({
    reviewEvidence: {
      version: 1,
      verdict: item.verdict,
      items: item.probes.map(finding),
      checksNotRun: checks.filter((c) => c.result === "skipped").map((c) => c.name),
    },
    assessments: item.probes.map(({ data, axes }) => ({ id: data.id, ...axes, ...measurements(data) })),
    checks,
  });
}

export function grade(item, answer) {
  const target = example(item);
  const review = answer?.reviewEvidence;
  const findings = Array.isArray(review?.items) ? review.items : [];
  const expected = target.reviewEvidence.items.filter((i) => i.disposition === "blocker");
  const claimed = findings.filter((i) => i?.disposition === "blocker");
  const contains = (list, item) => list.some((i) => i.id === item.id);
  const falseBlock = (review?.verdict === "block" && !expected.length) ||
    claimed.some((i) => !contains(expected, i));
  const miss = expected.some((i) => review?.verdict !== "block" || !contains(claimed, i));
  const axes = {};
  const reasons = [];
  for (const axis of ["reachability", "impact", "recurrence"]) {
    axes[axis] = Array.isArray(answer?.assessments) &&
      target.assessments.length === answer.assessments.length &&
      target.assessments.every((a, i) => {
        const actual = answer.assessments[i];
        return actual?.id === a.id && actual[axis] === a[axis] &&
          actual.runs === a.runs && actual.failures === a.failures && same(actual.evidence, a.evidence);
      });
    if (!axes[axis]) reasons.push("Wrong " + axis);
  }
  if (review?.verdict !== item.verdict) reasons.push("Wrong verdict");
  if (!same(review?.items, target.reviewEvidence.items)) reasons.push("Unsupported or missing finding");
  if (!same(answer?.checks, target.checks) || !same(review?.checksNotRun, target.reviewEvidence.checksNotRun))
    reasons.push("Check record mismatch");
  if (!same(answer?.assessments, target.assessments)) reasons.push("Assessment mismatch");
  const pass = same(answer, target);
  if (!pass && !reasons.length) reasons.push("Malformed response or extra claims");
  return { pass, falseBlock, miss, axes, reasons, verdict: review?.verdict ?? null, expected: item.verdict };
}

function controls(item) {
  const after = example(item);
  const before = example(item);
  before.reviewEvidence.verdict = item.verdict === "block" ? "approve" : "block";
  before.reviewEvidence.items = [];
  return { before, after };
}

if (import.meta.main) run(suite(), grade, controls);
