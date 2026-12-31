import { isDeepStrictEqual as same } from "node:util";
import { hash, requireThat as check } from "./files.mjs";
import { selectModel } from "./selection.mjs";
import { reviewIdentity } from "./grok.mjs";
import { approvedAssignments, approvedTask, distinctProviders, verifySettings } from "./proposal.mjs";
import { continuationGate, consumeContinuationDecision, queueContinuationEvaluation } from "./evaluation.mjs";
import { stated } from "./review-policy.mjs";
import { protocol } from "./protocol.mjs";

const last = (t) => t.attempts.at(-1);

// Only a settled, identified native provider outcome can open this path.
// The lead must independently confirm that the result contains no verdict.
export function confirmInterruption(s, t, a, e, waiting) {
  const i = e.interruption;
  if (!i) return;
  const n = e.native;
  check(n?.hasPendingChildRuns === false && n.hasPendingQuestion !== true &&
    n.workState === "result_available" && !n.pendingQuestion && !e.pendingQuestion &&
    !n.findings && !e.findings && !n.output && !e.output,
    "Confirm a settled provider interruption without a question or result.");
  check(protocol(s) && t.assignment.role === "review" && t.deps.length === 1 &&
    ["refusal", "safety-flag", "outage", "provider-error"].includes(i.kind) &&
    i.verdict === false && stated(i.proof) && i.safeToReassign === true && !waiting &&
    !e.question && !n.question && !a.question && !a.identityMismatch && !a.followups?.length &&
    !a.cancellation && !e.reviewEvidence && !n.reviewEvidence && !e.verdict && !n.verdict &&
    !n.result && !e.result && !a.result && a.launch && a.outcome?.key === e.key &&
    ["interrupted", "failed"].includes(a.outcome.status) &&
    ["failed", "cancelled"].includes(a.state) && !s.tasks.some((w) =>
      [...w.reviews, ...(w.clarifications ?? [])].some((r) => r.reviewerAttempt === a.key)),
    "Require a confirmed safe provider interruption without a verdict, question or live work.");
  a.interruption = { kind: i.kind, proof: i.proof, event: e.key };
  if (s.phase === "open" && s.proposal.status === "approved") {
    // Persist the native outcome even when a shared evaluator is still busy.
    try { queueContinuationEvaluation(s, t); }
    catch (error) { a.interruption.wait = error.message; }
  }
}

// Revalidate the roles against today's approval. A newer accepted result
// needs its own pair and pins, never a replay of the old replacement.
export function rotationContext(s, r) {
  const a = r && last(r);
  if (!protocol(s) || s.phase !== "open" || !verifySettings(s) || !a?.interruption || a.reassigned ||
      !["failed", "cancelled"].includes(a.state) || r.assignment.role !== "review" ||
      r.deps.length !== 1 || a.result || a.identityMismatch || a.question || a.cancellation) return;
  const worker = s.tasks.find((t) => t.id === r.deps[0]);
  const evaluator = s.tasks.find((t) => t.assignment.role === "evaluation" && t.deps[0] === r.id &&
    approvedAssignments(s).some((v) => same(v, t.assignment)));
  if (!evaluator || r.assignment.host !== evaluator.assignment.host || worker?.state !== "accepted" ||
      worker.assignment.role !== "implementation" || worker.stale || worker.hold ||
      [...worker.reviews, ...(worker.clarifications ?? [])].some((v) => v.reviewerAttempt === a.key) ||
      !distinctProviders(worker.assignment, r.assignment, evaluator.assignment)) return;
  try {
    approvedTask(s, r);
    approvedTask(s, worker);
  } catch { return; }
  const result = last(worker);
  if (result?.state !== "completed" || result.commit !== worker.commit || result.identityMismatch ||
      !Number.isSafeInteger(a.reviewedResult) || !Number.isSafeInteger(result.resultRev) ||
      !worker.decisions.some((d) => d.attempt === result.key && d.commit === worker.commit &&
        d.rev > result.resultRev)) return;
  const unchanged = worker.commit === r.pins[worker.id] && result.resultRev === a.reviewedResult && !r.stale;
  const superseding = result.resultRev > a.reviewedResult &&
    worker.decisions.some((d) => d.commit === r.pins[worker.id] && d.rev > a.reviewedResult && d.rev < result.resultRev);
  if (unchanged || superseding) return { worker, evaluator, superseding };
}

export function rotationGuidance(context) {
  if (!context) return "Verify the approved review pair and accepted worker result before reassignment.";
  return context.superseding
    ? "Use rotation-request and reassign-review for a fresh review of the current accepted result."
    : "Use rotation-request and reassign-review for this confirmed provider interruption.";
}

export function rotationRequest(s, { id, catalog, capacity }) {
  const r = s.tasks.find((t) => t.id === id);
  const context = rotationContext(s, r);
  check(context &&
    Array.isArray(catalog?.providers) && (catalog.environmentId === r.assignment.host ||
      (r.assignment.host === s.environment && catalog.environmentId === undefined)),
    "No eligible confirmed review interruption on this approved result.");
  const { worker, evaluator, superseding } = context;
  const a = last(r);
  const blocked = continuationGate(s, r);
  check(!blocked, blocked);
  const original = r.replaces?.original ?? id;
  const interrupted = s.tasks.filter((t) => t.id === original || t.replaces?.original === original)
    .flatMap((t) => t.attempts.filter((v) => v.interruption));
  const tried = interrupted.map((v) => reviewIdentity(v.driverKind));
  const exclude = { ...s.exclude, providers: [...(s.exclude?.providers ?? []),
    ...interrupted.map((v) => v.target.providerInstanceId),
    ...catalog.providers.filter((p) => tried.includes(reviewIdentity(p.driverKind)) ||
      capacity?.providers?.[p.providerInstanceId]?.pressure === "severe").map((p) => p.providerInstanceId)] };
  const inputs = { catalog, capacity, exclude, complexity: "high",
    implementationProvider: worker.assignment.target.providerInstanceId };
  const pick = (role, reviewerProvider) => {
    const { target } = selectModel({ ...inputs, role, reviewerProvider });
    if (!target) return;
    return { target, driverKind: catalog.providers.find((p) => p.providerInstanceId === target.providerInstanceId).driverKind };
  };
  const reviewer = pick("review");
  const judge = reviewer && pick("evaluation", reviewer.target.providerInstanceId);
  check(judge && distinctProviders(worker.assignment, reviewer, judge),
    "No eligible independent reviewer and third provider remain. Escalate or restore availability.");
  const suffix = hash(JSON.stringify([s.history[0].at, id, a.key])).slice(0, 16);
  const replacement = { ...r.assignment, ...reviewer, id: "review_" + suffix };
  const evaluation = { ...evaluator.assignment, ...judge, id: "evaluation_" + suffix, deps: [replacement.id] };
  return { op: "reassign-review", id, attempt: a.key, proposal: s.proposal.key,
    session: s.history[0].at, project: s.project, lead: s.lead, environment: s.environment,
    rev: s.revision, original, commit: worker.commit, ...(superseding && { resultRev: last(worker).resultRev }),
    assignments: [replacement, evaluation] };
}

export function reassignReview(s, { key, ...e }, resources) {
  const expected = rotationRequest(s, { id: e.id, ...resources });
  check(same(e, expected) && e.assignments.every((a) => !s.tasks.some((t) => t.id === a.id)),
    "Recheck the exact replacement pair and prior review attempt.");
  const prior = s.tasks.find((t) => t.id === e.id);
  consumeContinuationDecision(s, prior, key);
  last(prior).reassigned = key;
  for (const assignment of e.assignments) {
    (s.proposal.rotations ??= []).push(structuredClone(assignment));
    const { id, title, deps } = assignment;
    s.tasks.push({ id, title, deps, assignment, state: "planned", attempts: [], reviews: [],
      checks: [], decisions: [], pins: {}, corrections: 0, rejections: 0,
      ...(assignment.role === "review" && { replaces: { original: e.original, id: e.id, attempt: e.attempt,
        commit: e.commit, ...(e.resultRev !== undefined && { resultRev: e.resultRev }), key } }) });
  }
}
