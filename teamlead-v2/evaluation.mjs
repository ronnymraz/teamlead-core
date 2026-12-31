import { matchesModel } from "./model-identity.mjs";
import { isDeepStrictEqual as same } from "node:util";
import { hash, requireThat as check } from "./files.mjs";
import { approvedTask, distinctProviders } from "./proposal.mjs";
import { stated, triageReview } from "./review-policy.mjs";

const last = (t) => t?.attempts.at(-1);
const thread = (a) => a?.childThreadId ?? a?.remoteChild?.threadId;
const find = (s, id) => s.tasks.find((t) => t.id === id);
const verdicts = (t) => [...t.reviews, ...(t.clarifications ?? [])];
const text = (v) => typeof v === "string" && !!v.trim();
const digest = (event) => hash(JSON.stringify(event));
const reviewer = (s, t) => find(s, t.deps[0]);
const assignment = (s, r) => s.proposal?.tasks.find(
  (a) => a.role === "evaluation" && a.deps[0] === r.id,
);

export function queueEvaluation(s, worker, e) {
  if (!s.evaluationPolicy) return;
  const r = s.tasks.find((t) => last(t)?.key === e.reviewerAttempt);
  check(!r.evaluation || r.evaluation.status === "complete",
    "Finish the queued evaluation before recording a new verdict from this reviewer.");
  const target = s.proposal?.status === "approved" && assignment(s, r);
  r.evaluation = {
    status: target ? "pending" : "unavailable",
    worker: worker.id,
    attempt: e.attempt,
    resultRev: last(worker).resultRev,
    commit: e.commit,
    review: e.key,
    reviewerAttempt: e.reviewerAttempt,
    reviewerRev: last(r).resultRev,
    evidenceDigest: digest(e),
    ...(target ? { task: target.id } : { reason: "Approve an independent third provider." }),
  };
  // A second report can refer to the very same commit and reviewer attempt.
  // It always needs a new evaluation, never the previous run's result.
  const t = target && find(s, target.id);
  if (last(t)) t.state = "stale";
}

function report(s, r, q) {
  // A dependency can move while the evaluator is queued or running. Its
  // report still belongs to the exact old attempt. Completing that report
  // unlocks revalidation only. Integration independently requires fresh pins.
  const w = find(s, q.worker);
  const e = w && verdicts(w).find((item) => item.key === q.review);
  check(e && e.attempt === q.attempt && last(w)?.key === q.attempt &&
    q.resultRev === last(w).resultRev &&
    q.commit === w.commit && q.commit === r.commit && q.commit === e.commit &&
    r.pins[w.id] === q.commit && last(r)?.key === q.reviewerAttempt &&
    last(r).resultRev === q.reviewerRev && last(r).state === "completed" &&
    e.reviewerAttempt === q.reviewerAttempt && e.reviewer === thread(last(r)) &&
    digest(e) === q.evidenceDigest, "Stale review or evaluation evidence. Verify the exact result.");
  return { w, e };
}

// This dependency is the recorded report, even when its rejection has
// blocked the implementation. It never implies acceptance of either task.
export function evaluationReady(s, t, attempt) {
  const r = reviewer(s, t);
  const q = r?.evaluation;
  check(q && q.task === t.id && q.status === "pending",
    "Await a current review queued for evaluation. Resolve unavailable evaluations explicitly.");
  check(q.evaluatorAttempt === attempt, "Evaluation already reserved. Reconcile the original attempt.");
  const { w } = report(s, r, q);
  check(s.proposal.status === "approved" && same(assignment(s, r), t.assignment) &&
    distinctProviders(w.assignment, r.assignment, t.assignment),
    "Approve a distinct third provider for this reviewer and author.");
  if (attempt) check(last(t).evidenceDigest === q.evidenceDigest, "Stale evaluation reservation");
  return q;
}

export function reserveEvaluation(s, t, key) {
  const q = evaluationReady(s, t);
  q.evaluatorAttempt = key;
  return q.evidenceDigest;
}

export function evaluationCurrent(s, t) {
  const r = reviewer(s, t);
  const a = last(t);
  const q = r?.evaluation;
  if (!q || q.task !== t.id || !a || q.evaluatorAttempt !== a.key ||
      q.evidenceDigest !== a.evidenceDigest) return false;
  try {
    report(s, r, q);
    return true;
  } catch {
    return false;
  }
}

function evaluated(s, t, r, q, a, w, e) {
  const b = r.attempts.find((item) => item.key === q.reviewerAttempt);
  const author = last(w);
  check(q.worker === w.id && q.attempt === author.key && q.resultRev === author.resultRev &&
    q.commit === w.commit && q.reviewerAttempt === e.reviewerAttempt && q.reviewerRev === b?.resultRev &&
    e.reviewer === thread(b) && b.commit === w.commit && b.state === "completed" &&
    t.assignment.role === "evaluation" && t.deps[0] === r.id &&
    a?.state === "completed" && a.launch && a.outcome?.status === "completed" &&
    !a.identityMismatch && same(a.target, t.assignment.target) && a.driverKind === t.assignment.driverKind &&
    a.commit === q.commit && a.key === q.evaluatorAttempt && a.evidenceDigest === q.evidenceDigest &&
    a.resultRev > e.rev && matchesModel(a) &&
    (!Object.keys(a.target.options).length || a.actualOptions != null) &&
    text(a.taskId) && text(thread(a)) && ![s.lead, thread(b), thread(author)].includes(thread(a)) &&
    ![b.taskId, author.taskId].includes(a.taskId) &&
    distinctProviders(author, b, a) && distinctProviders(w.assignment, r.assignment, t.assignment),
    "Verify the exact completed evaluator, model, native identity and inspected SHA.");
  let data;
  try {
    data = JSON.parse(a.result);
  } catch {
    throw Error("Return a JSON evaluation report.");
  }
  check(data?.review === q.review && data.commit === q.commit &&
    data.reviewerAttempt === q.reviewerAttempt && data.evidenceDigest === q.evidenceDigest &&
    stated(data.proof) && Array.isArray(data.priorities),
    "Evaluation must cite the exact verdict, evidence digest, commit, proof and priorities.");
  const { decisions } = triageReview({ reviewEvidence: e.reviewEvidence, priorities: data.priorities });
  return {
    ...q, status: "complete", evaluator: thread(a), proof: data.proof,
    executionDigest: digest([a.taskId, a.runId, a.launch, a.target, a.driverKind, a.executedModel,
      a.actualOptions, a.outcome, a.resultRev, a.result]),
    decisions: decisions.map(({ id, decision }) => ({
      id, decision, reason: data.priorities.find((p) => p.id === id)?.reason ??
        e.reviewEvidence.items.find((item) => item.id === id).reason,
    })),
  };
}

// A bad report must not roll back a real terminal observation or refund a launch.
export function settleEvaluation(s, t) {
  const a = last(t);
  if (t.assignment?.role !== "evaluation" ||
      !["completed", "failed", "cancelled"].includes(a.state)) return;
  const r = reviewer(s, t);
  const q = r?.evaluation;
  if (q?.evaluatorAttempt !== a.key) return;
  try {
    const { w, e } = report(s, r, q);
    approvedTask(s, t);
    const complete = evaluated(s, t, r, q, a, w, e);
    r.evaluation = complete;
    (w.evaluations ??= []).push(structuredClone(complete));
  } catch (error) {
    q.status = "unavailable";
    q.reason = error.message;
  }
}

export function evaluationAvailability(s, r, e) {
  const q = r?.evaluation;
  check(s.phase === "open" && q && q.review === e.review && q.commit === e.commit &&
    q.reviewerAttempt === e.reviewerAttempt && text(e.reason),
    "Name the queued review, commit, reviewerAttempt and reason.");
  report(s, r, q);
  if (e.op === "evaluation-unavailable") {
    check(q.status === "pending" && !q.evaluatorAttempt, "Reconcile the evaluator first.");
    q.status = "unavailable";
    q.reason = e.reason;
    return;
  }
  const target = assignment(s, r);
  check(q.status === "unavailable" && s.proposal.status === "approved" && target,
    "Approve a replacement evaluator or restore the approved provider first.");
  const t = find(s, target.id);
  check(!last(t) || ["failed", "cancelled", "completed"].includes(last(t).state),
    "Reconcile the evaluator first.");
  if (last(t)) t.state = "stale";
  q.task = t.id;
  q.status = "pending";
  delete q.reason;
  delete q.evaluatorAttempt;
}

export function evaluationGate(s, w) {
  if (!s.evaluationPolicy || w.assignment?.role !== "implementation") return;
  for (const e of verdicts(w)) {
    if (e.commit !== w.commit || e.attempt !== last(w)?.key || e.rev <= last(w).resultRev) continue;
    const q = w.evaluations?.find((item) => item.review === e.key);
    if (!q || q.status !== "complete" || q.evidenceDigest !== digest(e)) {
      const r = s.tasks.find((t) => t.evaluation?.review === e.key);
      return r?.evaluation?.status === "pending"
        ? "Await independent evaluation of " + e.key + ". Check ready and reconcile any claimed attempt."
        : "Evaluation unavailable for " + e.key + ". Restore or approve the third provider and retry explicitly.";
    }
    const t = find(s, q.task);
    const a = t?.attempts.find((item) => item.key === q.evaluatorAttempt);
    try {
      const r = reviewer(s, t);
      if (!same(q, evaluated(s, t, r, q, a, w, e)) ||
          (r.evaluation?.review === e.key && !same(q, r.evaluation)))
        return "Evaluation changed. Verify the recorded evidence.";
    } catch {
      return "Stale evaluation. Verify the exact result before continuing.";
    }
  }
}

export function evaluationCounts(s) {
  const counts = { pending: 0, unavailable: 0 };
  for (const t of s.tasks ?? []) {
    const status = t.evaluation?.status;
    if (status === "pending" || status === "unavailable") counts[status]++;
  }
  return counts;
}
