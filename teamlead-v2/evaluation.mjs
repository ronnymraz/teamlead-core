import { protocol, retrySubject } from "./protocol.mjs";
import { active } from "./controls.mjs";
import { matchesModel } from "./model-identity.mjs";
import { isDeepStrictEqual as same } from "node:util";
import { deferralGate } from "./deferral.mjs";
import { hash, requireThat as check } from "./files.mjs";
import {
  CONTINUATION_DECISIONS,
  assertNoRecursiveSelfRetry,
  assessProgress,
  attemptEvidence,
  checkOwnerLimits,
  standaloneInspection,
} from "./progress.mjs";
import { approvedAssignments, approvedTask, distinctProviders, matchesAssignment } from "./proposal.mjs";
import {
  CONTINUATION_PROTOCOL_VERSION,
  OWNER_CONTINUATION_DECISIONS,
  continuationResolutionIntegrity,
  isContinuationProtocolActive,
  stated,
  triageReview,
} from "./review-policy.mjs";

export {
  CONTINUATION_DECISIONS,
  CONTINUATION_PROTOCOL_VERSION,
  OWNER_CONTINUATION_DECISIONS,
  isContinuationProtocolActive,
};

const last = (t) => t?.attempts.at(-1);
const thread = (a) => a?.childThreadId ?? a?.remoteChild?.threadId;
const find = (s, id) => s.tasks.find((t) => t.id === id);
const verdicts = (t) => [...t.reviews, ...(t.clarifications ?? [])];
const text = (v) => typeof v === "string" && !!v.trim();
const digest = (event) => hash(JSON.stringify(event));
const reviewer = (s, t) => find(s, t.deps[0]);
const assignment = (s, r) => approvedAssignments(s).find(
  (a) => a.role === "evaluation" && a.deps[0] === r.id,
);

export function queueEvaluation(s, worker, e) {
  if (!s.evaluationPolicy) return;
  const r = s.tasks.find((t) => last(t)?.key === e.reviewerAttempt);
  check(!r.evaluation || r.evaluation.status === "complete",
    "Finish the queued evaluation before recording a new verdict from this reviewer.");
  const target = s.proposal?.status === "approved" && assignment(s, r);
  if (target) check(!active(last(find(s, target.id))) && !continuationSubject(s, target),
    "Reconcile the original evaluator and settle its continuation queue first.");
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
  if (continuationSubject(s, t)) return continuationReady(s, t, attempt).queue;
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
  if (last(t)?.continuationFor) return continuationCurrent(s, t);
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

function validateDecisionDirective(s, subject, data) {
  check(
    CONTINUATION_DECISIONS.includes(data.decision),
    "Decision must be continue, redirect, stop or escalate.",
  );
  check(stated(data.reason), "Supply a concrete reason for the " + data.decision + " decision.");
  const proposed = [data.direction, data.nextStrategy, data.remedy].filter((v) => v !== undefined);
  check(!protocol(s) || (proposed.every(stated) && new Set(proposed).size <= 1),
    "Supply one consistent evaluated direction or remedy.");
  const assessment = assessProgress(s, subject, {
    approach: data.approach,
    nextStrategy: data.nextStrategy,
    remedy: data.remedy,
    cause: data.cause,
    direction: data.direction,
    evidence: data.evidence ?? data.proof,
    newEvidence: data.newEvidence,
    reason: data.reason,
  });
  if (data.decision === "continue") {
    check(
      assessment.qualifiesToContinue,
      assessment.credibleApproach.reason ??
        "Continue requires real progress or a credible new approach grounded in evidence.",
    );
  } else if (data.decision === "redirect") {
    const directed = data.direction ?? data.nextStrategy ?? data.remedy;
    check(
      stated(directed) && assessment.credibleApproach.distinct,
      "Redirect requires a concrete different direction or approach that does not repeat a failed attempt.",
    );
  }
  return assessment;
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
  const executionDigest = digest([a.taskId, a.runId, a.launch, a.target, a.driverKind, a.executedModel,
    a.actualOptions, a.outcome, a.resultRev, a.result]);
  let continuation;
  if (isContinuationProtocolActive(s) && e.rev >= (s.activatedAt ?? 0) && data.decision !== undefined) {
    check(
      e.reject === true,
      "Embedded continuation directives apply only to rejecting reviews.",
    );
    // A settled review remains evidence even when a peer fails later. Only
    // its continuation authority expires when the failure history changes.
    const assessment = q.continuation ? null : validateDecisionDirective(s, w, data);
    const existingRes = q.continuation?.ownerResolution ?? null;
    if (existingRes !== null) {
      check(
        existingRes &&
          typeof existingRes === "object" &&
          existingRes.integrityDigest === continuationResolutionIntegrity(existingRes) &&
          existingRes.authority === "owner" &&
          OWNER_CONTINUATION_DECISIONS.includes(existingRes.decision) &&
          existingRes.taskId === w.id &&
          existingRes.attempt === q.attempt &&
          existingRes.commit === q.commit &&
          existingRes.source === "review-evaluation" &&
          existingRes.review === q.review &&
          existingRes.evaluatorDecision === data.decision &&
          existingRes.executionDigest === executionDigest,
        "Owner continuation resolution failed integrity verification.",
      );
    }
    continuation = {
      decision: data.decision,
      reason: data.reason,
      ...(data.direction !== undefined && { direction: data.direction }),
      ...((data.nextStrategy ?? data.remedy) !== undefined && { nextStrategy: data.nextStrategy ?? data.remedy }),
      ...(data.newEvidence !== undefined && { newEvidence: data.newEvidence }),
      ...(protocol(s) && { context: q.continuation?.context ?? attemptEvidence(s, w).evidenceDigest }),
      progress: q.continuation?.progress ?? {
        madeProgress: assessment.madeProgress,
        stagnant: assessment.stagnant,
        credibleApproach: assessment.credibleApproach.valid,
      },
      consumedBy: q.continuation?.consumedBy ?? null,
      ownerResolution: existingRes,
    };
  }
  return {
    ...q, status: "complete", evaluator: thread(a), proof: data.proof,
    executionDigest,
    decisions: decisions.map(({ id, decision }) => ({
      id, decision, reason: data.priorities.find((p) => p.id === id)?.reason ??
        e.reviewEvidence.items.find((item) => item.id === id).reason,
    })),
    ...(continuation && { continuation }),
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

// --- Continuation / retry authority (third provider decides continue/redirect/stop/escalate) ---

// The last approved plan. A pending or declined amendment does not undo a replacement.
function planned(s, id) {
  if (s.proposal?.status === "approved") return approvedAssignments(s).some((a) => a.id === id);
  const events = (op) => s.history.filter((h) => h.payload.includes(`"op":"${op}"`))
    .map((h) => JSON.parse(h.payload)).filter((e) => e.op === op);
  const approved = events("approve").at(-1)?.proposal;
  const plan = events("propose").find((e) => e.key === approved);
  return !plan || plan.tasks.some((a) => a.id === id);
}

// Formal reviews, evaluations and implementations compare their route when a verdict, a
// decision or a landing uses them. Only acceptance uses an inspection, so it is compared here.
// identityMismatch records a different provider, driver or model. The assignment also covers
// the options. The task keeps the assignment it was approved with after an amendment omits it.
export function inspectionMismatch(s, t) {
  const a = last(t);
  if (!protocol(s) || !standaloneInspection(s, t) || a?.state !== "completed") return null;
  return a.identityMismatch || !matchesAssignment(t.assignment, a)
    ? "This inspection ran on a different provider, driver, model or option than its approved assignment. Its result cannot be accepted or used."
    : null;
}

// An earlier version could accept a mismatched inspection. Nothing that rests on one is a
// settled dependency, also when other accepted work stands in between.
export function dependencyAccepted(s, id) {
  const seen = new Set();
  const sound = (key) => {
    if (seen.has(key)) return true;
    seen.add(key);
    const t = find(s, key);
    return !t || (!inspectionMismatch(s, t) && t.deps.every(sound));
  };
  return find(s, id)?.state === "accepted" && (!protocol(s) || sound(id));
}

// Unfinished tasks that can start only after this inspection is accepted.
export function inspectionDependents(s, t) {
  if (!protocol(s) || !standaloneInspection(s, t)) return [];
  const mismatch = inspectionMismatch(s, t);
  return s.tasks.filter((w) => w.deps.includes(t.id) && (w.state !== "accepted" || w.stale || mismatch) &&
    (active(last(w)) || planned(s, w.id)));
}

// An approved amendment left the inspection out and nothing waits for it or evaluates it.
export function inspectionReplaced(s, t) {
  return protocol(s) && standaloneInspection(s, t) && t.attempts.length > 0 && !active(last(t)) &&
    (t.state !== "accepted" || inspectionMismatch(s, t)) && t.continuation?.status !== "pending" && !planned(s, t.id) &&
    !inspectionDependents(s, t).length;
}

// Proposals never include an evaluator for an inspection, so a continuation decision cannot
// be obtained for one. The owner approves a new inspection instead. A failed check can also
// pass when it is run again on the same result, but not when the attempt itself ran outside its
// assignment. This never permits a retry of the attempt.
export function inspectionRecovery(s, t) {
  if (!protocol(s) || !standaloneInspection(s, t)) return null;
  if (inspectionReplaced(s, t))
    return { action: "recorded", next: "This inspection was replaced. Its evidence stays on record." };
  const evidence = attemptEvidence(s, t);
  const mismatch = inspectionMismatch(s, t);
  if (evidence.needed
    ? t.continuation?.status === "pending" || resolveActiveDirective(s, t, evidence)
    : !mismatch) return null;
  const waiting = inspectionDependents(s, t);
  const ids = (tasks) => tasks.map((w) => w.id).join(", ");
  const started = waiting.filter((w) => w.attempts.length);
  const coupled = waiting.some((w) => w.assignment?.boundary?.coupling?.inspection === t.id);
  const replacement = "Propose a replacement inspection under a new task ID for owner approval and leave " + t.id +
    " out of the amendment." +
    (waiting.length ? " Change deps" + (coupled ? " and boundary.coupling.inspection" : "") +
      " to the new ID for " + ids(waiting) + "." : "") +
    (started.length ? " " + ids(started) + (started.length > 1 ? " have" : " has") +
      " already started and cannot be changed, so propose new task IDs for that work too." : "");
  if (mismatch) return { action: "propose", next: mismatch + " " + replacement };
  if (evidence.triggers.includes("failure") || t.stale || t.state === "stale")
    return { action: "propose", next: replacement };
  return { action: "check", next: evidence.checkStatus === "failed"
    ? "A check of this inspection failed. Run it again on this result and record the outcome. If it fails again, replace the inspection. " + replacement
    : "A required check could not run. Restore it and record the result. Do not record it as passed or failed." };
}

// A queue without an evaluator is outdated once a recheck or a replacement settled the failure.
// It stays on the task as history.
export function continuationRetired(s, t) {
  return protocol(s) && t.continuation?.status === "unavailable" && standaloneInspection(s, t) &&
    (inspectionReplaced(s, t) || !attemptEvidence(s, t).needed);
}

function validEvaluatorTarget(s, subject, candidate) {
  if (!candidate || candidate.role !== "evaluation" || candidate.writePaths) return false;
  if (!find(s, candidate.id)) return false;
  const assigned = find(s, candidate.deps[0]);
  if (assigned !== subject && !(assigned?.assignment.role === "review" && assigned.deps.includes(subject.id)))
    return false;
  try {
    assertNoRecursiveSelfRetry(s, subject, {
      evaluatorTaskId: candidate.id,
      providerInstanceId: candidate.target?.providerInstanceId,
      driverKind: candidate.driverKind,
    });
    return true;
  } catch {
    return false;
  }
}

function findContinuationEvaluator(s, subject, evaluatorTaskId) {
  if (s.proposal?.status !== "approved") return null;
  const approved = approvedAssignments(s);
  if (evaluatorTaskId !== undefined) {
    const chosen = approved.find((a) => a.id === evaluatorTaskId);
    check(
      validEvaluatorTarget(s, subject, chosen),
      "Approve an independent read-only third-provider evaluator task for " + subject.id + ".",
    );
    return chosen;
  }
  const reviewerIds = new Set(
    s.tasks
      .filter((t) => t.assignment?.role === "review" && t.deps?.includes(subject.id))
      .map((t) => t.id),
  );
  return (
    approved.find(
      (a) =>
        (a.deps?.includes(subject.id) || a.deps?.some((d) => reviewerIds.has(d))) &&
        validEvaluatorTarget(s, subject, a),
    ) ?? null
  );
}

// Queue a third-provider continuation evaluation before any correction or retry,
// including bare attempt failures/cancellations without any report or commit.
export function queueContinuationEvaluation(s, subject, { evaluatorTaskId, reason } = {}) {
  check(s && subject, "Supply a board and task for continuation evaluation.");
  check(
    s.evaluationPolicy,
    "Board has no evaluationPolicy; third-provider continuation evaluation is unavailable.",
  );
  assertNoRecursiveSelfRetry(s, subject);
  const recovery = inspectionRecovery(s, subject);
  check(!recovery, recovery?.next);
  const evidence = attemptEvidence(s, subject);
  check(
    evidence.needed,
    "No failed attempt, failed check, hold, or rejection requires continuation evaluation.",
  );
  const existing = subject.continuation;
  if (existing?.evaluatorAttempt) check(!active(last(find(s, existing.task))),
    "Reconcile the in-flight evaluator before replacing evidence.");
  if (
    existing &&
    existing.attempt === evidence.attempt &&
    existing.evidenceDigest === evidence.evidenceDigest
  ) {
    check(
      existing.status !== "pending",
      "Finish the queued continuation evaluation before queueing another.",
    );
    check(
      existing.status !== "complete",
      "Continuation evaluation already recorded for this exact attempt and evidence.",
    );
  }
  const target = findContinuationEvaluator(s, subject, evaluatorTaskId);
  if (target) checkEvaluatorIdle(s, target, subject);
  const queue = {
    status: target ? "pending" : "unavailable",
    kind: "continuation",
    taskId: subject.id,
    attempt: evidence.attempt,
    attemptState: evidence.attemptState,
    commit: evidence.commit,
    resultRev: evidence.resultRev,
    trigger: evidence.trigger,
    triggers: [...evidence.triggers],
    hasReport: evidence.hasReport,
    evidenceDigest: evidence.evidenceDigest,
    ...(target
      ? { task: target.id }
      : { reason: reason ?? "Approve an independent third provider for continuation evaluation." }),
  };
  subject.continuation = queue;
  const evaluatorTask = target && find(s, target.id);
  if (last(evaluatorTask)) evaluatorTask.state = "stale";
  return queue;
}

function checkEvaluatorIdle(s, target, subject) {
  check(!active(last(find(s, target.id))) && !s.tasks.some((t) =>
    (t.evaluation?.task === target.id && t.evaluation.status === "pending") ||
    (t !== subject && t.continuation?.task === target.id && t.continuation.status === "pending")),
    "Reconcile the in-flight evaluator before replacing evidence or dispatching another evaluation.");
}

// A queued failure can disappear without a retry. Once reserved, the original
// evaluator alone settles its claim, even when its report will be stale.
export function retireClearedQueues(s) {
  if (!protocol(s)) return;
  for (const t of s.tasks) {
    const q = t.continuation;
    if (q?.status === "pending" && !q.evaluatorAttempt && !attemptEvidence(s, t).needed)
      delete t.continuation;
  }
}

export function continuationSubject(s, evaluatorTask) {
  return s.tasks.find(
    (t) => t.continuation?.task === evaluatorTask.id && t.continuation.status === "pending",
  );
}

export function continuationReady(s, evaluatorTask, attempt) {
  check(
    s?.phase === "open" && evaluatorTask?.assignment?.role === "evaluation",
    "Need an open session and approved evaluation task.",
  );
  const subject = continuationSubject(s, evaluatorTask);
  const q = subject?.continuation;
  check(
    subject && q && q.task === evaluatorTask.id && q.status === "pending",
    "Await a queued continuation evaluation. Resolve unavailable evaluations explicitly.",
  );
  check(
    q.evaluatorAttempt === attempt,
    "Continuation evaluation already reserved. Reconcile the original attempt.",
  );
  // Prevent collision with an in-flight review evaluation sharing the same evaluator task.
  const busyReview = s.tasks.find(
    (t) => t.evaluation?.task === evaluatorTask.id && t.evaluation.status === "pending" && t.evaluation.evaluatorAttempt,
  );
  check(!busyReview, "Reconcile the in-flight review evaluation on this evaluator first.");
  assertNoRecursiveSelfRetry(s, subject, {
    evaluatorTaskId: evaluatorTask.id,
    providerInstanceId: evaluatorTask.assignment.target?.providerInstanceId,
    driverKind: evaluatorTask.assignment.driverKind,
  });
  check(
    s.proposal?.status === "approved" &&
      approvedAssignments(s).some((item) => same(item, evaluatorTask.assignment)) &&
      !evaluatorTask.assignment.writePaths,
    "Approve an independent read-only third provider for continuation evaluation.",
  );
  const evidence = attemptEvidence(s, subject);
  check(
    evidence.needed &&
      evidence.attempt === q.attempt &&
      evidence.commit === q.commit &&
      evidence.evidenceDigest === q.evidenceDigest,
    "Stale continuation evidence. Re-queue against the current attempt and evidence.",
  );
  if (attempt)
    check(
      last(evaluatorTask)?.evidenceDigest === q.evidenceDigest,
      "Stale continuation evaluation reservation.",
    );
  return { subject, queue: q, evidence };
}

export function reserveContinuationEvaluation(s, evaluatorTask, key) {
  check(text(key), "Supply a reservation key.");
  const { queue } = continuationReady(s, evaluatorTask);
  queue.evaluatorAttempt = key;
  return queue.evidenceDigest;
}

export function continuationCurrent(s, evaluatorTask) {
  const a = last(evaluatorTask);
  if (!a) return false;
  const subject = s.tasks.find(
    (t) => t.continuation?.task === evaluatorTask.id && t.continuation.evaluatorAttempt === a.key,
  );
  if (!subject) return false;
  const q = subject.continuation;
  if (q.evidenceDigest !== a.evidenceDigest) return false;
  const evidence = attemptEvidence(s, subject);
  return (
    evidence.needed &&
    evidence.attempt === q.attempt &&
    evidence.commit === q.commit &&
    evidence.evidenceDigest === q.evidenceDigest
  );
}

export function validateContinuationDecision(s, evaluatorTask, subject, q, a) {
  assertNoRecursiveSelfRetry(s, subject, {
    evaluatorTaskId: evaluatorTask?.id,
    taskId: a?.taskId,
    thread: thread(a),
    providerInstanceId: a?.target?.providerInstanceId,
    driverKind: a?.driverKind,
  });
  const evidence = attemptEvidence(s, subject);
  check(
    evidence.needed &&
      q.taskId === subject.id &&
      q.attempt === evidence.attempt &&
      q.commit === evidence.commit &&
      q.evidenceDigest === evidence.evidenceDigest,
    "Stale continuation evidence. Re-evaluate the exact current attempt.",
  );
  check(
    evaluatorTask?.assignment?.role === "evaluation" &&
      !evaluatorTask.assignment.writePaths &&
      a?.state === "completed" &&
      a.launch &&
      a.outcome?.status === "completed" &&
      !a.identityMismatch &&
      same(a.target, evaluatorTask.assignment.target) &&
      a.driverKind === evaluatorTask.assignment.driverKind &&
      a.key === q.evaluatorAttempt &&
      a.evidenceDigest === q.evidenceDigest &&
      matchesModel(a) &&
      (!Object.keys(a.target.options ?? {}).length || a.actualOptions != null) &&
      text(a.taskId) &&
      text(thread(a)),
    "Verify the exact completed third-provider evaluator, model, native identity and evidence.",
  );
  if (q.commit !== null) {
    check(a.commit === q.commit, "Evaluator inspected a different commit than the blocked result.");
  } else {
    check(
      a.commit == null || a.commit === subject.assignment?.base,
      "Evaluator commit must be absent or the subject base when subject failed without a commit.",
    );
  }
  if (q.resultRev != null && a.resultRev != null) {
    check(a.resultRev > q.resultRev, "Evaluator result must be newer than the subject result.");
  }
  let data;
  try {
    data = JSON.parse(a.result);
  } catch {
    throw Error("Return a JSON continuation evaluation report.");
  }
  check(
    data &&
      typeof data === "object" &&
      !Array.isArray(data) &&
      data.taskId === q.taskId &&
      data.attempt === q.attempt &&
      data.commit === q.commit &&
      data.evidenceDigest === q.evidenceDigest &&
      stated(data.proof),
    "Continuation evaluation must cite exact taskId, attempt, commit, evidenceDigest and proof.",
  );
  const assessment = validateDecisionDirective(s, subject, data);
  return {
    ...q,
    status: "complete",
    decision: data.decision,
    reason: data.reason,
    proof: data.proof,
    ...(data.direction !== undefined && { direction: data.direction }),
    ...((data.nextStrategy ?? data.remedy) !== undefined && { nextStrategy: data.nextStrategy ?? data.remedy }),
    ...(data.newEvidence !== undefined && { newEvidence: data.newEvidence }),
    progress: {
      madeProgress: assessment.madeProgress,
      stagnant: assessment.stagnant,
      credibleApproach: assessment.credibleApproach.valid,
    },
    evaluator: thread(a),
    executionDigest: digest([
      a.taskId,
      a.runId,
      a.launch,
      a.target,
      a.driverKind,
      a.executedModel,
      a.actualOptions,
      a.outcome,
      a.resultRev,
      a.result,
    ]),
    consumedBy: q.consumedBy ?? null,
    ownerResolution: q.ownerResolution ?? null,
  };
}

// Terminal evaluator failures or invalid reports mark continuation unavailable,
// never recursively retrying or auto-approving continuation.
export function settleContinuationEvaluation(s, evaluatorTask) {
  const a = last(evaluatorTask);
  if (
    evaluatorTask?.assignment?.role !== "evaluation" ||
    !["completed", "failed", "cancelled"].includes(a?.state)
  )
    return;
  const subject = s.tasks.find((t) => t.continuation?.evaluatorAttempt === a.key);
  if (!subject) return;
  const q = subject.continuation;
  try {
    approvedTask(s, evaluatorTask);
    const complete = validateContinuationDecision(s, evaluatorTask, subject, q, a);
    subject.continuation = complete;
    (subject.continuations ??= []).push(structuredClone(complete));
  } catch (error) {
    q.status = "unavailable";
    q.reason = error.message;
  }
}

export function continuationAvailability(s, subject, e) {
  const q = subject?.continuation;
  check(
    s.phase === "open" &&
      q &&
      q.taskId === subject.id &&
      q.attempt === e.attempt &&
      q.evidenceDigest === e.evidenceDigest &&
      text(e.reason),
    "Name the queued continuation attempt, evidenceDigest and reason.",
  );
  const evidence = attemptEvidence(s, subject);
  check(
    evidence.needed &&
      evidence.attempt === q.attempt &&
      evidence.evidenceDigest === q.evidenceDigest,
    "Stale continuation evidence.",
  );
  if (e.op === "continuation-unavailable") {
    check(q.status === "pending" && !q.evaluatorAttempt, "Reconcile the evaluator first.");
    q.status = "unavailable";
    q.reason = e.reason;
    return;
  }
  check(e.op === "retry-continuation", "Unknown continuation availability operation.");
  const recovery = inspectionRecovery(s, subject);
  check(!recovery, recovery?.next);
  const target = findContinuationEvaluator(s, subject, e.evaluatorTaskId);
  check(
    q.status === "unavailable" && s.proposal?.status === "approved" && target,
    "Approve a replacement third-provider evaluator or restore the approved provider first.",
  );
  checkEvaluatorIdle(s, target, subject);
  const evaluatorTask = find(s, target.id);
  check(
    !last(evaluatorTask) || ["failed", "cancelled", "completed"].includes(last(evaluatorTask).state),
    "Reconcile the evaluator first.",
  );
  if (last(evaluatorTask)) evaluatorTask.state = "stale";
  q.task = evaluatorTask.id;
  q.status = "pending";
  delete q.reason;
  delete q.evaluatorAttempt;
}

// --- Explicit owner resolution for stop/escalate continuation directives ---

function continuationResolutionDigest(s, subject, evidence, target) {
  return hash(
    JSON.stringify([
      s.environment,
      s.project,
      s.lead,
      s.history?.[0]?.at ?? null,
      subject.id,
      evidence.attempt,
      evidence.commit ?? null,
      evidence.evidenceDigest,
      target.source,
      target.review ?? null,
      target.decision,
      target.executionDigest,
    ]),
  );
}

function validOwnerContinuationResolution(s, subject, evidence, target, res) {
  if (!res || typeof res !== "object" || Array.isArray(res)) return false;
  const expected = continuationResolutionDigest(s, subject, evidence, target);
  return (
    text(res.key) &&
    Number.isSafeInteger(res.rev) &&
    res.rev >= 0 &&
    res.taskId === subject.id &&
    res.attempt === evidence.attempt &&
    (res.commit ?? null) === (evidence.commit ?? null) &&
    res.evidenceDigest === evidence.evidenceDigest &&
    res.source === target.source &&
    (res.review ?? null) === (target.review ?? null) &&
    res.evaluatorDecision === target.decision &&
    res.executionDigest === target.executionDigest &&
    res.resolutionDigest === expected &&
    res.authority === "owner" &&
    OWNER_CONTINUATION_DECISIONS.includes(res.decision) &&
    stated(res.reason) &&
    (res.decision === "stop"
      ? res.direction === undefined || stated(res.direction)
      : stated(res.direction)) &&
    res.integrityDigest === continuationResolutionIntegrity(res)
  );
}

// Resolves the verified active continuation directive for the exact current attempt
// and evidence: either a dedicated continuation evaluation or an embedded directive
// on the single active rejecting review evaluation (when continuation protocol is active).
function resolveActiveDirective(s, subject, evidence, options = {}) {
  subject = retrySubject(subject);
  // An additional check or a dedicated continue cannot displace an
  // unresolved stop. Resolve each outstanding order against today's evidence.
  const stops = (subject.evaluations ?? []).filter((q) =>
    evidence.reviewKeys.includes(q.review) && ["stop", "escalate"].includes(q.continuation?.decision) &&
    !q.continuation.consumedBy);
  if (isContinuationProtocolActive(s)) for (const q of stops) {
    const r = reviewer(s, find(s, q.task));
    const target = { source: "review-evaluation", record: q, reviewerTask: r,
      review: q.review, executionDigest: q.executionDigest, ...q.continuation };
    if (!validOwnerContinuationResolution(s, subject, evidence, target, target.ownerResolution) ||
        target.ownerResolution.decision === "stop") {
      const error = evaluationGate(s, subject);
      return error ? { error } : target;
    }
  }
  // A changed failure history needs new judgment, but cannot discharge an earlier stop.
  if (protocol(s)) for (const record of subject.continuations ?? []) {
    if (record.attempt !== evidence.attempt || record.commit !== evidence.commit ||
        record.evidenceDigest === evidence.evidenceDigest || record.consumedBy ||
        !["stop", "escalate"].includes(record.decision)) continue;
    const target = { source: "continuation", record, review: null, decision: record.decision,
      reason: record.reason, executionDigest: record.executionDigest, ownerResolution: record.ownerResolution };
    if (!validOwnerContinuationResolution(s, subject, evidence, target, target.ownerResolution) ||
        target.ownerResolution.decision === "stop") return target;
  }
  const dedicated = (subject.continuations ?? []).findLast(
    (item) => item.attempt === evidence.attempt && item.evidenceDigest === evidence.evidenceDigest,
  );
  if (dedicated && dedicated.status === "complete") {
    const evaluatorTask = find(s, dedicated.task);
    const evaluatorAttempt = evaluatorTask?.attempts.find(
      (item) => item.key === dedicated.evaluatorAttempt,
    );
    try {
      const verified = validateContinuationDecision(
        s,
        evaluatorTask,
        subject,
        dedicated,
        evaluatorAttempt,
      );
      if (
        !same(dedicated, verified) ||
        (subject.continuation?.evidenceDigest === dedicated.evidenceDigest &&
          !same(dedicated, subject.continuation))
      )
        return { error: "Continuation evaluation changed. Verify the recorded evidence." };
    } catch {
      return {
        error:
          "Stale continuation evaluation. Verify the exact attempt and evidence before continuing.",
      };
    }
    return {
      source: "continuation",
      record: dedicated,
      decision: dedicated.decision,
      reason: dedicated.reason,
      executionDigest: dedicated.executionDigest,
      consumedBy: dedicated.consumedBy ?? null,
      ownerResolution: dedicated.ownerResolution ?? null,
      review: null,
    };
  }

  // Embedded directive on a rejecting review evaluation applies only when the single
  // active trigger is that exact review (no extra review, failed check, or hold).
  if (
    isContinuationProtocolActive(s, options) &&
    evidence.triggers.length === 1 &&
    evidence.triggers[0] === "review" &&
    evidence.reviewKeys.length === 1
  ) {
    const reviewKey = evidence.reviewKeys[0];
    const q = subject.evaluations?.find(
      (item) => item.review === reviewKey && item.status === "complete" && item.continuation,
    );
    if (q && (!q.continuation.context || q.continuation.context === evidence.evidenceDigest ||
        ["stop", "escalate"].includes(q.continuation.decision))) {
      const e = verdicts(subject).find((item) => item.key === reviewKey);
      const t = find(s, q.task);
      const a = t?.attempts.find((item) => item.key === q.evaluatorAttempt);
      const r = t && reviewer(s, t);
      try {
        const verified = evaluated(s, t, r, q, a, subject, e);
        if (!same(q, verified) || (r?.evaluation?.review === reviewKey && !same(q, r.evaluation)))
          return { error: "Evaluation changed. Verify the recorded evidence." };
      } catch {
        return { error: "Stale evaluation. Verify the exact result before continuing." };
      }
      return {
        source: "review-evaluation",
        record: q,
        reviewerTask: r,
        decision: q.continuation.decision,
        reason: q.continuation.reason,
        executionDigest: q.executionDigest,
        consumedBy: q.continuation.consumedBy ?? null,
        ownerResolution: q.continuation.ownerResolution ?? null,
        review: reviewKey,
      };
    }
  }
  return null;
}

export function continuationResolutionRequest(s, { id }, options = {}) {
  check(s?.phase === "open", "Resume before resolving a stop or escalate continuation decision.");
  const subject = find(s, id);
  check(subject && subject.assignment?.role !== "evaluation", "Unknown non-evaluator task.");
  const evidence = attemptEvidence(s, subject);
  check(evidence.needed, "Task has no active blocked or failed attempt requiring resolution.");
  const active = resolveActiveDirective(s, subject, evidence, options);
  check(active && !active.error, active?.error ?? "No completed stop or escalate continuation decision to resolve.");
  check(
    active.decision === "stop" || active.decision === "escalate",
    "Owner resolution applies only to stop or escalate evaluator decisions.",
  );
  check(!active.consumedBy, "Continuation decision was already consumed by " + active.consumedBy + ".");
  const session = s.history?.[0]?.at;
  check(
    [s.environment, s.project, s.lead, session].every(text) && Number.isSafeInteger(s.revision),
    "Need current open session to resolve continuation decision.",
  );
  const resolutionDigest = continuationResolutionDigest(s, subject, evidence, active);
  return {
    op: "resolve-continuation",
    environment: s.environment,
    project: s.project,
    lead: s.lead,
    session,
    rev: s.revision,
    id: subject.id,
    attempt: evidence.attempt,
    commit: evidence.commit ?? null,
    evidenceDigest: evidence.evidenceDigest,
    source: active.source,
    ...(active.review !== null && { review: active.review }),
    evaluatorDecision: active.decision,
    executionDigest: active.executionDigest,
    resolutionDigest,
    allowedDecisions: [...OWNER_CONTINUATION_DECISIONS],
  };
}

const RESOLUTION_KEYS = new Set([
  "op",
  "key",
  "rev",
  "session",
  "environment",
  "project",
  "lead",
  "id",
  "attempt",
  "commit",
  "evidenceDigest",
  "source",
  "review",
  "evaluatorDecision",
  "executionDigest",
  "resolutionDigest",
  "decision",
  "authority",
  "reason",
  "direction",
]);

function resolutionRecordFromEvent(event) {
  const rec = {
    key: event.key,
    rev: event.rev,
    taskId: event.id,
    attempt: event.attempt,
    commit: event.commit ?? null,
    evidenceDigest: event.evidenceDigest,
    source: event.source,
    ...(event.review !== undefined && { review: event.review }),
    evaluatorDecision: event.evaluatorDecision,
    executionDigest: event.executionDigest,
    resolutionDigest: event.resolutionDigest,
    decision: event.decision,
    authority: event.authority,
    reason: event.reason,
    ...(event.direction !== undefined && { direction: event.direction }),
  };
  rec.integrityDigest = continuationResolutionIntegrity(rec);
  return rec;
}

export function validateContinuationResolution(s, event, options = {}) {
  check(
    event && typeof event === "object" && !Array.isArray(event),
    "Supply a continuation resolution event.",
  );
  check(
    Object.keys(event).every((k) => RESOLUTION_KEYS.has(k)),
    "Unexpected field in continuation resolution event.",
  );
  check(
    event.op === "resolve-continuation" && text(event.key),
    "Supply op resolve-continuation and a unique key.",
  );
  check(
    event.authority === "owner",
    "Resolving a stop or escalate decision requires explicit owner authority, never automatic retries.",
  );
  check(
    OWNER_CONTINUATION_DECISIONS.includes(event.decision),
    "Choose an owner continuation decision: " + OWNER_CONTINUATION_DECISIONS.join(", "),
  );
  check(stated(event.reason), "Supply a concrete owner rationale for resolving this decision.");
  if (event.decision === "stop") {
    check(
      event.direction === undefined || stated(event.direction),
      "Supply a concrete direction or omit direction when confirming stop.",
    );
  } else {
    check(
      stated(event.direction),
      "Supply concrete owner direction when overriding stop or escalate to " + event.decision + ".",
    );
  }
  const subject = find(s, event.id);
  check(subject && subject.assignment?.role !== "evaluation", "Unknown non-evaluator task.");
  const priorByKey = (subject.continuationResolutions ?? []).find((r) => r.key === event.key);
  if (priorByKey) {
    const candidate = resolutionRecordFromEvent(event);
    check(same(priorByKey, candidate), "Continuation resolution key already used.");
    return { replay: true, record: priorByKey };
  }
  const expected = continuationResolutionRequest(s, { id: event.id }, options);
  const { allowedDecisions: _unused, ...pinned } = expected;
  const submitted = {
    op: event.op,
    environment: event.environment,
    project: event.project,
    lead: event.lead,
    session: event.session,
    rev: event.rev,
    id: event.id,
    attempt: event.attempt,
    commit: event.commit ?? null,
    evidenceDigest: event.evidenceDigest,
    source: event.source,
    ...(event.review !== undefined && { review: event.review }),
    evaluatorDecision: event.evaluatorDecision,
    executionDigest: event.executionDigest,
    resolutionDigest: event.resolutionDigest,
  };
  check(same(submitted, pinned), "Stale or mismatched continuation resolution context.");
  const evidence = attemptEvidence(s, subject);
  const active = resolveActiveDirective(s, subject, evidence, options);
  check(
    !active.ownerResolution ||
      !validOwnerContinuationResolution(s, subject, evidence, active, active.ownerResolution) ||
      active.ownerResolution.decision !== event.decision,
    "Duplicate owner continuation resolution for this exact decision and evidence.",
  );
  return { replay: false, record: resolutionRecordFromEvent(event), active };
}

// Records explicit owner direction for stop/escalate without triggering automatic retries
// or modifying the evaluator's recorded verdict/decision.
export function applyContinuationResolution(s, event, options = {}) {
  const { replay, record, active } = validateContinuationResolution(s, event, options);
  if (replay) return false;
  const subject = find(s, event.id);
  (subject.continuationResolutions ??= []).push(record);
  if (active.source === "continuation") {
    active.record.ownerResolution = structuredClone(record);
    if (
      subject.continuation &&
      subject.continuation.attempt === active.record.attempt &&
      subject.continuation.evidenceDigest === active.record.evidenceDigest
    ) {
      subject.continuation.ownerResolution = structuredClone(record);
    }
  } else {
    active.record.continuation.ownerResolution = structuredClone(record);
    if (active.reviewerTask?.evaluation?.review === active.review) {
      active.reviewerTask.evaluation.continuation.ownerResolution = structuredClone(record);
    }
  }
  return record;
}

// Shared gate before any correction or retry (reserve/change/ready).
// Enforces: no recursive self-retry, explicit owner limits only (no defaults, preserving
// charged-retry accounting), legacy board compatibility (no evaluationPolicy), DEFER hold for
// the owner, third-provider continue/redirect/stop/escalate decision (dedicated or embedded)
// bound to exact attempt/evidence, explicit owner resolution for stop/escalate, single-use
// consumption, and tamper detection across restarts.
export function continuationGate(s, subject, { now = Date.now(), continuationProtocol } = {}) {
  if (!s || !subject) return "Missing board or task.";
  if (subject.assignment?.role === "evaluation") {
    return "Evaluator tasks cannot recursively evaluate or self-retry; resolve availability explicitly.";
  }
  const evidence = attemptEvidence(s, subject);
  if (!evidence.needed) return undefined;
  const recovery = inspectionRecovery(s, subject);
  if (recovery) return recovery.next;

  subject = retrySubject(subject);
  const limits = checkOwnerLimits(s, subject, now);
  if (!limits.allowed) return limits.reason;

  if (!s.evaluationPolicy) return undefined;

  const deferred = deferralGate(s, subject);
  if (deferred) return deferred;

  const active = resolveActiveDirective(s, subject, evidence, { continuationProtocol });
  if (!active) {
    const queued = subject.continuation;
    if (
      queued &&
      queued.attempt === evidence.attempt &&
      queued.evidenceDigest === evidence.evidenceDigest
    ) {
      return queued.status === "pending"
        ? "Await third-provider continuation evaluation for " +
            subject.id +
            " (" +
            evidence.trigger +
            ")."
        : "Continuation evaluation unavailable for " +
            subject.id +
            ". Restore or approve a third provider and retry explicitly.";
    }
    return (
      "Require third-provider continuation evaluation before retrying or correcting " +
      subject.id +
      " (" +
      evidence.trigger +
      ")."
    );
  }
  if (active.error) return active.error;
  if (active.consumedBy) {
    return (
      "Continuation decision already consumed by " +
      active.consumedBy +
      ". Obtain a fresh third-provider decision before another retry."
    );
  }
  if (active.decision === "stop" || active.decision === "escalate") {
    const res = active.ownerResolution;
    if (!res) {
      return active.decision === "stop"
        ? "Third-provider evaluator decided stop for " +
            subject.id +
            ": " +
            active.reason +
            " (requires explicit owner resolution)."
        : "Third-provider evaluator escalated " +
            subject.id +
            " for explicit owner decision: " +
            active.reason;
    }
    if (!validOwnerContinuationResolution(s, subject, evidence, active, res)) {
      return "Owner continuation resolution changed. Verify the recorded decision.";
    }
    if (res.decision === "stop") {
      return "Owner confirmed stop for " + subject.id + ": " + res.reason;
    }
  }
  return undefined;
}

// Marks an approved continue/redirect (or owner-resolved stop/escalate) decision single-use
// when consumed by a retry/correction.
export function consumeContinuationDecision(s, subject, nextAttemptKey, options = {}) {
  check(text(nextAttemptKey), "Supply the consuming attempt key.");
  const blocked = continuationGate(s, subject, options);
  check(!blocked, blocked);
  const evidence = attemptEvidence(s, subject);
  check(evidence.needed, "No continuation decision to consume.");
  if (!s.evaluationPolicy) return null;
  const active = resolveActiveDirective(s, subject, evidence, options);
  check(active && !active.error, active?.error ?? "No continuation decision to consume.");
  for (const q of subject.continuations ?? []) {
    if (q.attempt === evidence.attempt && q.commit === evidence.commit && !q.consumedBy &&
        q.ownerResolution?.evidenceDigest === evidence.evidenceDigest) q.consumedBy = nextAttemptKey;
  }
  for (const q of subject.evaluations ?? []) {
    const order = q.continuation;
    if (evidence.reviewKeys.includes(q.review) && order?.ownerResolution && !order.consumedBy) {
      order.consumedBy = nextAttemptKey;
      const r = s.tasks.find((t) => t.evaluation?.review === q.review);
      if (r) r.evaluation.continuation.consumedBy = nextAttemptKey;
    }
  }
  if (active.source === "continuation") {
    active.record.consumedBy = nextAttemptKey;
    if (
      subject.continuation &&
      subject.continuation.attempt === active.record.attempt &&
      subject.continuation.evidenceDigest === active.record.evidenceDigest
    ) {
      subject.continuation.consumedBy = nextAttemptKey;
    }
  } else {
    active.record.continuation.consumedBy = nextAttemptKey;
    if (active.reviewerTask?.evaluation?.review === active.review) {
      active.reviewerTask.evaluation.continuation.consumedBy = nextAttemptKey;
    }
  }
  return {
    taskId: subject.id,
    attempt: evidence.attempt,
    evidenceDigest: evidence.evidenceDigest,
    source: active.source,
    decision: active.ownerResolution?.decision ?? active.decision,
    evaluatorDecision: active.decision,
    consumedBy: nextAttemptKey,
  };
}

// Consumption is mirrored on the subject and the reviewer. Only return
// decisions taken by this exact reservation, including resolved stops.
export function releaseContinuationDecision(s, subject, key) {
  const release = (order) => {
    if (order?.consumedBy === key) order.consumedBy = null;
  };
  release(subject.continuation);
  for (const q of subject.continuations ?? []) release(q);
  for (const q of subject.evaluations ?? []) {
    if (q.continuation?.consumedBy !== key) continue;
    release(q.continuation);
    release(s.tasks.find((t) => t.evaluation?.review === q.review)?.evaluation.continuation);
  }
}

export function continuationCounts(s) {
  const counts = {
    pending: 0,
    unavailable: 0,
    continue: 0,
    redirect: 0,
    stop: 0,
    escalate: 0,
  };
  for (const t of s.tasks ?? []) {
    const q = t.continuation;
    if (!q || continuationRetired(s, t)) continue;
    if (q.status === "pending" || q.status === "unavailable") counts[q.status]++;
    else if (q.status === "complete" && Object.hasOwn(counts, q.decision)) counts[q.decision]++;
  }
  return counts;
}

export function continuationPlan(s, subject) {
  const evidence = attemptEvidence(s, subject);
  if (!protocol(s) || !evidence.needed) return;
  const target = resolveActiveDirective(s, subject, evidence);
  if (!target || target.error) return;
  const order = target.ownerResolution ?? target.record.continuation ?? target.record;
  return { decision: order.decision, direction: order.direction ?? order.nextStrategy,
    newEvidence: order.newEvidence, reason: order.reason, evidenceDigest: evidence.evidenceDigest };
}
