import { consentRequest, startGate } from "./admission.mjs";
import { protocol, retrySubject, seatsOf, terminalRetry, unusedReservation } from "./protocol.mjs";
import { attemptEvidence } from "./progress.mjs";
import { confirmInterruption, reassignReview } from "./rotation.mjs";
import { applyDeferralDecision, recordUnattended, deferredReview } from "./deferral.mjs";
import { applyDeliveryPolicy, applyDeliveryPermission, revokeDeliveryPolicy } from "./delivery-mode.mjs";
import {
  continuationGate, continuationPlan, continuationSubject, consumeContinuationDecision,
  releaseContinuationDecision, retireClearedQueues, settleContinuationEvaluation,
  continuationAvailability, queueContinuationEvaluation, applyContinuationResolution,
  dependencyAccepted, inspectionMismatch, inspectionRecovery,
  evaluationAvailability, evaluationCurrent, evaluationGate, evaluationReady,
  queueEvaluation, reserveEvaluation, settleEvaluation,
} from "./evaluation.mjs";
import { assertAvailable } from "./selection.mjs";
import { assertLaunchBudget, occupancy } from "./budget.mjs";
import {
  active,
  cancel,
  checkNativeId,
  checkRevision,
  claimLaunch,
  reconcile,
  recordRouteMismatch,
  requestId,
  preserveRecordedAnswer,
  syncObservedAttempt,
  resume,
} from "./controls.mjs";
import { approvedReview, boundReview, checkStatus, integrationStatus, remainingCorrections } from "./integration.mjs";
import {
  plain, stated, checkRepeat,
  correctionNeeds,
  openQuestions,
  outstandingCarry,
  repeatsFailedStrategy,
  validateAnswer,
  validateCorrection,
  validateDispute,
  validateVerdict,
} from "./review-policy.mjs";
import { propose, decideProposal, authorizeReservation } from "./proposal.mjs";
import { applyIncrement, deliveryGroupHead, verifiedPrResult } from "./increments.mjs";
import { approveRetirement } from "./retirement.mjs";
import { validateLandingApproval } from "./landing.mjs";
import { isDeepStrictEqual } from "node:util";
import { requireThat as check } from "./files.mjs";

export function route(catalog, request) {
  const options = Array.isArray(request.options)
    ? Object.fromEntries(request.options.map((o) => [o.id, o.value]))
    : (request.options ?? {});
  check(Array.isArray(catalog?.providers), "Include the live provider catalog");
  const p = catalog.providers.find((p) => p.providerInstanceId === request.providerInstanceId);
  check(p?.canRunChildTask, "Provider unavailable. Refresh the live catalog.");
  check(
    p.canRunCrossProviderChildTask !== false ||
      p.providerInstanceId === catalog.inheritedProviderInstanceId,
    "Cross-provider delegation unavailable",
  );
  const model = p.models.find((m) => m.id === request.model);
  check(model, "Model missing. Search the full live catalog.");
  for (const [key, value] of Object.entries(options)) {
    check(
      model.options?.some((o) => o.id === key && o.values.includes(value)),
      "Unsupported option: " + key,
    );
  }
  return {
    providerInstanceId: p.providerInstanceId,
    model: model.id,
    options,
  };
}

const limit = (n) => n === "unlimited" || (Number.isSafeInteger(n) && n >= 0);
export { active, occupancy };
export const current = (t) => t.attempts.at(-1);
const str = (x) => typeof x === "string" && x.trim();
const sha = (x) => typeof x === "string" && /^[a-f0-9]{40}$/.test(x);
const full = (x) => (x === "unlimited" ? Infinity : x);
const task = (s, id) => {
  const t = s.tasks.find((t) => t.id === id);
  check(t, "Unknown task " + id);
  return t;
};
function fresh(s, t) {
  if (t.assignment?.role === "evaluation") return evaluationCurrent(s, t);
  return t.deps.every(
    (id) => dependencyAccepted(s, id) && t.pins[id] === task(s, id).commit,
  );
}
function invalidate(s) {
  for (const t of s.tasks) {
    t.stale = Boolean(t.attempts.length && !fresh(s, t));
    if (t.stale && !active(current(t))) t.state = "stale";
  }
}
export function start(e) {
  check(
    [e.environment, e.project, e.lead, e.goal].every(str),
    "Missing environment/project/lead/goal",
  );
  check(limit(e.limit ?? "unlimited"), "Invalid project limit");
  check(e.cap === undefined || (Number.isSafeInteger(e.cap) && e.cap > 0), "Invalid cap");
  return {
    version: 2,
    environment: e.environment,
    project: e.project,
    lead: e.lead,
    goal: e.goal,
    phase: "open",
    limit: e.limit ?? "unlimited",
    evaluationPolicy: 1,
    teamLimit: null,
    external: 0,
    runProtocol: 3,
    cap: e.cap ?? "unlimited",
    revision: 0,
    tasks: [],
    history: [],
  };
}
// Every start or change on a blocked result uses one correction, including one whose worker
// later reports that nothing reproduced. A retry after a failed launch keeps its correction.
function charge(s, t, e, attempt, released) {
  const gate = evaluationGate(s, t);
  check(!gate, gate);
  check(!t.evaluation || t.evaluation.status === "complete", "Finish the queued evaluation first.");
  const recovery = inspectionMismatch(s, t) && inspectionRecovery(s, t);
  check(!recovery, recovery?.next);
  const review = t.assignment?.role === "review";
  const prior = t.remedies?.at(-1);
  const retry = terminalRetry(t) && prior?.attempt === current(t).key;
  const needsDecision = protocol(s) && t.assignment.role !== "evaluation" && attemptEvidence(s, t).needed;
  const consume = () => {
    if (!needsDecision) return;
    const plan = continuationPlan(s, t);
    if (plan?.direction) check([e.strategy, e.correction?.remedy].some((v) => str(v) && plain(v) === plain(plan.direction)),
      "Use the exact evaluated strategy or remedy. Re-evaluate a different direction.");
    // A strategy can describe reproduction while the remedy holds the
    // evaluated direction. Do not let a release substitute either field.
    if (released && released.retry.evidenceDigest === plan?.evidenceDigest)
      check(e.strategy === released.strategy && e.correction?.remedy === released.retry.remedy,
        "Reuse the exact evaluated strategy and remedy or obtain a fresh decision.");
    consumeContinuationDecision(s, t, e.key);
  };
  if (needsDecision) {
    const reason = continuationGate(s, t);
    check(!reason, reason);
  }
  // A worker that reproduced nothing returns the same commit, so its rejection still applies.
  const open = t.state === "completed" && correctionNeeds(t, false);
  if (t.state !== "blocked" && !open?.needed && !open?.disputed?.length) {
    check(e.correction === undefined, "Supply correction only when a blocked task is corrected");
    consume();
    if (retry) t.remedies.push({ ...prior, attempt });
    return;
  }
  check(remainingCorrections(s, t) !== 0, "Correction limit reached");
  if (!review) {
    const correction = validateCorrection(s, t, e.correction, checkStatus(t) === "failed");
    consume();
    const carry = [...new Set([...outstandingCarry(t), ...(correction.pending ?? [])])];
    if (carry.length || t.carry) t.carry = carry;
    (t.remedies ??= []).push({ attempt, ...correction });
  } else consume();
  t.corrections++;
}
// A reservation holds its decision and correction allowance until launch.
// Retain only the fields needed to undo a confirmed unused hold.
function reserveCharge(s, t, e) {
  const subject = retrySubject(t);
  const evidence = protocol(s) && attemptEvidence(s, subject);
  const retry = evidence.needed ? { state: subject.state, corrections: t.corrections, carry: t.carry,
    evidenceDigest: evidence.evidenceDigest, remedy: e.correction?.remedy } : undefined;
  if (subject === t) charge(s, t, e, e.key);
  else {
    const board = { ...s, tasks: s.tasks.map((other) => other === t ? subject : other) };
    charge(board, subject, e, e.key, current(t));
    t.corrections = subject.corrections;
    t.remedies = subject.remedies;
    t.carry = subject.carry;
  }
  return retry;
}

function releaseCharge(s, t, a) {
  if (!unusedReservation(a) || !a.retry) return;
  releaseContinuationDecision(s, t, a.key);
  t.corrections = a.retry.corrections;
  t.carry = a.retry.carry;
  if (t.remedies?.at(-1)?.attempt === a.key) t.remedies.pop();
}

// Keep the original verdict and the accepted result separate. Only an exact,
// previously accepted result with every objection dispositioned can reopen.
function reconsider(s, t) {
  if (!protocol(s) || !t?.commit || t.assignment.role !== "implementation") return;
  const rejections = t.reviews.filter((r) => r.commit === t.commit && r.reject && !t.resolved?.includes(r.key));
  if (!rejections.length) return;
  if (!rejections.every((r) => deferredReview(s, t, r))) {
    if (t.state === "accepted") t.state = "blocked";
    return;
  }
  const a = current(t);
  if (t.state !== "blocked" || t.hold || t.assessment?.hold || !fresh(s, t) || evaluationGate(s, t) ||
      checkStatus(t) !== "passed" || openQuestions(t).length ||
      !t.decisions.some((d) => d.attempt === a.key && d.commit === t.commit && d.rev > a.resultRev) ||
      rejections.some((r) => ["stop", "escalate"].includes(t.evaluations.find((q) => q.review === r.key)?.continuation?.decision))) return;
  t.state = "accepted";
  for (const r of rejections) {
    const reviewer = s.tasks.find((item) => current(item)?.key === r.reviewerAttempt);
    if (reviewer?.state === "stale" && fresh(s, reviewer) && current(reviewer).reviewedResult === a.resultRev)
      reviewer.state = "completed";
  }
}

function settle(s, t, e) {
  if (t.assignment?.role !== "evaluation") return;
  if (current(t).continuationFor) return settleContinuationEvaluation(s, t);
  settleEvaluation(s, t);
  const q = task(s, t.deps[0]).evaluation;
  if (q?.status === "complete" && q.evaluatorAttempt === current(t).key) {
    const worker = task(s, q.worker);
    recordUnattended(s, worker, q, e);
    reconsider(s, worker);
  }
}

function reusableStrategy(s, t, e) {
  if (!protocol(s)) return false;
  const last = current(t);
  const plan = continuationPlan(s, t);
  if (plan && stated(plan.newEvidence) && plan.direction && plain(plan.direction) === plain(e.strategy)) return true;
  if (t.assignment.role === "implementation") return false;
  if (stated(e.newEvidence) && !t.attempts.some((a) => a.newEvidence && plain(a.newEvidence) === plain(e.newEvidence)))
    return true;
  if (t.assignment.role === "evaluation") {
    const q = evaluationReady(s, t);
    return !!last?.evidenceDigest && q.evidenceDigest !== last.evidenceDigest;
  }
  const upstream = t.deps.length === 1 && task(s, t.deps[0]);
  return upstream?.state === "accepted" && Number.isSafeInteger(last?.reviewedResult) &&
    last.reviewedResult !== current(upstream).resultRev &&
    [...upstream.reviews, ...(upstream.clarifications ?? [])].some((r) =>
      r.reviewerAttempt === last.key && r.commit === last.commit && r.reviewer ===
      (last.childThreadId ?? last.remoteChild?.threadId) &&
      upstream.evaluations?.some((q) => q.review === r.key && q.status === "complete"));
}

export function reservationRoute(catalog, request) {
  const target = route(catalog, request);
  const { driverKind } = catalog.providers.find(
    (p) => p.providerInstanceId === target.providerInstanceId,
  );
  check(str(driverKind), "Supply driverKind from the live provider catalog before reserving.");
  return { target, driverKind };
}
export function apply(s, e, { catalog, captureDelivery, verifyBase, defaultWorkflow, destination, audit, capacity, verifyWorker, multiRoot } = {}) {
  check(str(e.key), "Supply a stable unique event key");
  const seen = s.history.find((h) => h.key === e.key);
  if (seen) {
    check(isDeepStrictEqual(JSON.parse(seen.payload), e), "Event key already used");
    check(
      e.op !== "launch" &&
        !(e.op === "increment" && ["intent", "merge-intent"].includes(e.status)) &&
        !(e.op === "cancel" && e.status === "requested"),
      "Request already claimed. Reconcile with T3.",
    );
    return false;
  }
  check(
    s.lead === e.lead && s.environment === e.environment && s.project === e.project,
    "Different lead or project",
  );
  checkRevision(s, e);
  check(s.phase !== "closed", "Session closed");
  check(
    (e.op === "propose" || e.limits === undefined) &&
      e.maxLaunches === undefined &&
      e.deadline === undefined,
    "Set limits only in proposal.limits",
  );
  if (["reserve", "launch"].includes(e.op) && e.limitsDigest !== undefined)
    check(e.limitsDigest === s.budget?.limitsDigest, "Stale limits digest");
  // Also recover queues cleared before this version was loaded.
  retireClearedQueues(s);
  if (e.op === "reserve") authorizeReservation(s, e);
  const t = e.id ? task(s, e.id) : null,
    a = t && current(t);
  const matches = () => check(a && a.key === e.attempt, "Stale attempt");
  const evidence = () => {
    matches();
    check(!a.checkoutFailure, a.checkoutFailure);
    check(sha(t.commit) && t.commit === e.commit && fresh(s, t) && !active(a), "Stale result");
  };
  switch (e.op) {
    case "init":
      check(!s.revision, "Already initialized");
      break;
    case "plan":
      throw Error("Use propose and record explicit owner approval before dispatch");
    case "propose": {
      const tasks = e.tasks.map((item) => {
        check(item.target?.providerInstanceId && item.target.model,
          "Supply the exact enabled provider and model for " + item.id + " from the live catalog.");
        if (item.leadIntegration)
          check(item.target.providerInstanceId === catalog?.inheritedProviderInstanceId &&
            item.target.model === catalog.inheritedModel, "Pin the lead's inherited provider and model.");
        assertAvailable(catalog, item.target);
        const { driverKind } = reservationRoute(catalog, item.target);
        check(!item.driverKind || item.driverKind === driverKind, "Provider driver changed");
        return { ...item, driverKind };
      });
      propose(s, { ...e, tasks }, defaultWorkflow);
      break;
    }
    case "approve":
    case "reject":
      decideProposal(s, e);
      break;
    case "budget":
      check(
        Number.isInteger(e.external) && e.external >= 0 && e.external < seatsOf(s),
        "Invalid external count",
      );
      check(occupancy(s) - s.external + e.external <= seatsOf(s), "Existing reservations exceed budget");
      s.external = e.external;
      break;
    case "permission":
      check(e.limit === null || limit(e.limit), "Invalid team limit");
      check(str(e.reason), "Record owner direction");
      s.teamLimit = e.limit;
      for (const t of s.tasks) {
        if (e.limit === null) delete t.allowance;
        else if (t.allowance !== undefined && full(t.allowance) > full(e.limit))
          t.allowance = e.limit;
      }
      break;
    case "extend":
      check(
        limit(e.rounds) && e.targets.length && str(e.reason),
        "Missing scope, count or decision",
      );
      for (const { id, attempt } of e.targets) {
        const t = task(s, id);
        check(t.state === "blocked" && current(t)?.key === attempt, "Task changed: " + id);
        const n = full(e.rounds) + t.corrections;
        check(n <= full(s.teamLimit ?? s.limit), "Need one explicit team-only permission decision");
        t.allowance = n === Infinity ? "unlimited" : n;
      }
      break;
    case "integration-result": {
      const assignment = t.assignment;
      check(s.phase === "open" && assignment?.leadIntegration && !a && t.state === "planned" &&
        s.proposal.status === "approved" && e.proposal === s.proposal.key &&
        s.proposal.tasks.some((item) => isDeepStrictEqual(item, assignment)) &&
        e.session === s.history[0].at && sha(e.commit) && str(e.result) &&
        t.deps.every((id) => dependencyAccepted(s, id)),
        "Need the approved lead integration and its current session, dependencies and exact result.");
      const { target, driverKind, host, base } = assignment;
      check(catalog?.inheritedProviderInstanceId === target.providerInstanceId &&
        catalog.inheritedModel === target.model && reservationRoute(catalog, target).driverKind === driverKind,
        "Verify the approved integrating lead in the current catalog.");
      const git = destination();
      check(git.head === e.commit && git.repository === assignment.repository &&
        git.branch === assignment.branch && !git.dirty, "Verify the clean integration checkout and exact HEAD.");
      t.pins = Object.fromEntries(t.deps.map((id) => [id, task(s, id).commit]));
      t.attempts.push({
        key: e.key, proposal: e.proposal, lead: s.lead, base, host, driverKind, target,
        executedModel: target.model, state: "completed", result: e.result, resultRev: e.rev, commit: e.commit,
      });
      t.commit = e.commit;
      t.state = "completed";
      break;
    }
    case "reserve": {
      const { target, driverKind } = reservationRoute(catalog, e.target);
      check(
        !t.assignment.driverKind || driverKind === t.assignment.driverKind,
        "Provider driver changed",
      );
      verifyBase?.(t.assignment);
      check(
        s.phase === "open" &&
          !active(a) &&
          ["planned", "blocked", "stale", "failed", "cancelled"].includes(t.state),
        "Cannot dispatch",
      );
      check(occupancy(s) < seatsOf(s), "Queue until a slot frees");
      if (t.assignment.role === "evaluation") evaluationReady(s, t);
      else check(t.deps.every((id) => dependencyAccepted(s, id)), "Dependency pending");
      check(
        sha(e.base) &&
          str(e.strategy) &&
          str(e.why) &&
          str(e.target?.model) &&
          str(e.target?.providerInstanceId),
        "Missing base, strategy or routing",
      );
      check(!t.hold, "Fresh Gemini assessment required");
      check(
        !repeatsFailedStrategy(s, t, e) || reusableStrategy(s, t, e),
        "Change the failed strategy or document a changed condition",
      );
      assertLaunchBudget(s);
      startGate(s, e);
      const retry = reserveCharge(s, t, e);
      t.pins = Object.fromEntries(t.deps.map((id) => [id, task(s, id).commit]));
      t.attempts.push({
        key: e.key,
        ...(retry && { retry }),
        ...(s.evaluationPolicy && t.assignment.role === "review" && t.deps.length && {
          reviewedResult: current(task(s, t.deps[0])).resultRev,
        }),
        ...(t.assignment.role === "evaluation" && {
          evidenceDigest: reserveEvaluation(s, t, e.key),
          ...(continuationSubject(s, t) && { continuationFor: continuationSubject(s, t).id }),
        }),
        ...(stated(e.newEvidence) && { newEvidence: e.newEvidence }),
        ...(t.assignment.role === "implementation" && multiRoot?.() &&
          t.assignment.host === s.environment && { requiresCheckout: true }),
        proposal: e.proposal,
        ...(s.budget && { limitsDigest: s.budget.limitsDigest }),
        clientRequestId: requestId(s, e.key),
        base: e.base,
        target,
        driverKind,
        strategy: e.strategy,
        why: e.why,
        state: "reserved",
        host: e.host ?? s.environment,
      });
      t.state = "reserved";
      delete t.commit;
      delete t.delivery;
      delete t.question;
      break;
    }
    case "launch":
      matches();
      check(fresh(s, t), "Dependency changed");
      if (t.replaces) check(a.reviewedResult === current(task(s, t.deps[0])).resultRev,
        "Replacement review evidence changed.");
      if (t.assignment.role === "evaluation") evaluationReady(s, t, a.key);
      // Git checks can take time. Sample the clock immediately before the
      // one-use claim, still inside the same locked event transaction.
      claimLaunch(s, t, a, e, reservationRoute(catalog, a.target), (assignment) => {
        check(typeof verifyBase === "function", "Verify dispatch checkout");
        verifyBase(assignment);
        assertLaunchBudget(s, a);
        startGate(s, e);
      });
      break;
    case "cancel":
      matches();
      cancel(s, a, e);
      break;
    case "worker-check": {
      matches();
      check(s.phase === "open" && active(a) && t.assignment.role === "implementation" && !a.identityMismatch &&
        a.state === "running" && e.setupComplete === true, "Verify the running worker after setup.");
      const observed = verifyWorker(e);
      check(!a.workerCheckout || a.workerCheckout.checkout === observed.checkout, "Worker checkout changed");
      check(a.workerCheckout || observed.atBase, "Verify the approved base before any edits");
      a.workerCheckout = observed;
      break;
    }
    case "reconcile": {
      matches();
      const waiting = !!t.question || a.state === "waiting";
      if (a.requiresCheckout && e.native?.status === "completed") {
        try {
          const observed = verifyWorker({ id: t.id, attempt: a.key, threadId: a.childThreadId,
            checkout: a.workerCheckout?.checkout });
          check(observed.head === e.commit, "Verify the exact worker HEAD");
          a.workerCheckout = observed;
        } catch (error) {
          // Never lose a real terminal observation. Block all use of its result.
          a.checkoutFailure = error.message;
        }
      }
      reconcile(s, t, a, e);
      confirmInterruption(s, t, a, e, waiting);
      settle(s, t, e);
      break;
    }
    case "observe":
      matches();
      if (a.clientRequestId && e.clientRequestId !== undefined)
        check(e.clientRequestId === a.clientRequestId, "Verify original launch request");
      preserveRecordedAnswer(s, t);
      check(
        active(a) &&
          [
            "running",
            "waiting",
            "stopping",
            "unknown",
            "failed",
            "cancelled",
            "completed",
          ].includes(e.state),
        "Attempt is terminal or bad state",
      );
      if (["failed", "cancelled", "completed"].includes(e.state)) {
        const absent =
          e.state === "cancelled" &&
          str(e.reason) &&
          ![
            a.taskId,
            a.runId,
            a.childThreadId,
            a.remoteChild,
            e.taskId,
            e.runId,
            e.childThreadId,
            e.remoteChild,
          ].some(Boolean) &&
          ((a.state === "reserved" && a.clientRequestId) ||
            (e.notLaunched === true && str(e.proof)));
        check(absent && !e.followup, "Reconcile native outcome or confirm no launch");
      } else {
        check(!a.clientRequestId || a.launch, "Claim launch before observing work");
        if (!a.clientRequestId && !a.taskId)
          check(
            ![e.taskId, e.runId, e.childThreadId, e.remoteChild, e.followup].some(Boolean),
            "Reconcile original legacy request before attaching IDs",
          );
      }
      if (a.launch && !a.taskId && (e.taskId || e.childThreadId || e.remoteChild || e.runId))
        check(e.clientRequestId === a.clientRequestId, "Verify original launch request");
      if (e.taskId != null) checkNativeId(s, a, e.taskId);
      if (e.remoteChild) {
        const { environmentId, threadId } = e.remoteChild;
        check(
          environmentId === a.host &&
            str(threadId) &&
            (!a.remoteChild || a.remoteChild.threadId === threadId) &&
            !a.childThreadId &&
            !e.childThreadId,
          "Remote child mismatch",
        );
        a.remoteChild = { environmentId, threadId };
      }
      if (e.followup) {
        check(
          a.taskId && str(e.followup.taskId) && str(e.followup.runId),
          "Missing follow-up identity",
        );
        checkNativeId(s, null, e.followup.taskId);
        (a.followups ??= []).push({ taskId: e.followup.taskId, runId: e.followup.runId });
      }
      check(!a.remoteChild || !e.childThreadId, "Remote child mismatch");
      for (const k of ["taskId", "childThreadId", "runId"]) {
        if (e[k] != null) {
          check(str(e[k]), "Invalid native ID");
          check(
            !a[k] || a[k] === e[k],
            "Native ID mismatch for " +
              k +
              ". Reconcile against T3. Omit already recorded IDs after confirming the same attempt.",
          );
          a[k] = e[k];
        }
      }
      check(
        e.state === "unknown" ||
          (e.state === "cancelled" && !a.taskId && str(e.reason)) ||
          (a.taskId && (a.childThreadId || a.remoteChild)),
        "Need native identifiers",
      );
      if (s.evaluationPolicy) recordRouteMismatch(a, e);
      for (const k of ["executedModel", "actualOptions", "branch", "result", "metrics", "question"])
        if (e[k] != null) a[k] = e[k];
      a.state = e.state;
      releaseCharge(s, t, a);
      t.state = e.state;
      t.question = e.state === "waiting" ? (e.question ?? t.question) : null;
      settle(s, t, e);
      break;
    case "approve-start": {
      const { key, authority, reason, ...request } = e;
      check(authority === "owner" && stated(reason) && isDeepStrictEqual(request, consentRequest(s, e)),
        "Require explicit owner consent to this exact start.");
      const { op, ...pins } = request;
      s.startConsent = { ...pins, approved: true, rev: e.rev + 1 };
      break;
    }
    case "reassign-review":
      reassignReview(s, e, { catalog, capacity });
      break;
    case "queue-continuation":
      matches();
      check(protocol(s) && s.phase === "open" && s.proposal.status === "approved" &&
        !evaluationGate(s, t) && !active(a), "Reconcile and evaluate the current report first.");
      queueContinuationEvaluation(s, t, e);
      break;
    case "continuation-unavailable":
    case "retry-continuation":
      continuationAvailability(s, t, e);
      break;
    case "resolve-continuation":
      applyContinuationResolution(s, e);
      break;
    case "decide-deferral":
      check(t?.assignment?.role === "implementation", "Name the implementation with the deferred finding.");
      check(protocol(s) && !evaluationGate(s, t), "Verify the evaluation before deciding.");
      applyDeferralDecision(s, e);
      reconsider(s, t);
      break;
    case "approve-delivery-policy":
      check(e.mode === "local" || str(e.destination?.remote), "Pin the exact origin URL for standing publication.");
      applyDeliveryPolicy(s, e);
      break;
    case "approve-delivery-permission":
      applyDeliveryPermission(s, e);
      break;
    case "revoke-delivery-policy":
      revokeDeliveryPolicy(s, e);
      break;
    case "evaluation-unavailable":
    case "retry-evaluation":
      evaluationAvailability(s, t, e);
      break;
    case "change":
      check(t.assignment?.role !== "evaluation", "Reconcile a fresh evaluation instead.");
      check(!s.evaluationPolicy || t.assignment?.role !== "review" ||
        !t.deps.some((id) => task(s, id).assignment?.role === "implementation"),
        "Reconcile a fresh independent review instead of changing the inspected SHA.");
      matches();
      check(
        s.phase === "open" &&
          !t.hold &&
          !active(a) &&
          t.commit &&
          sha(e.commit) &&
          e.commit !== t.commit,
        "Need changed result",
      );
      if (s.evaluationPolicy && t.assignment?.role === "implementation") {
        check(s.proposal?.status === "approved" &&
          s.proposal.tasks.some((item) => isDeepStrictEqual(item, t.assignment)),
          "Confirm the current approved assignment before changing the result.");
        check(t.state === "blocked" || !openQuestions(t).length,
          "Resolve outstanding evidence requests before changing the result.");
      }
      if (t.assignment?.leadIntegration) {
        const git = destination();
        check(git.head === e.commit && git.repository === t.assignment.repository &&
          git.branch === t.assignment.branch && !git.dirty && a.lead === s.lead &&
          catalog?.inheritedProviderInstanceId === a.target.providerInstanceId &&
          catalog.inheritedModel === a.target.model && reservationRoute(catalog, a.target).driverKind === a.driverKind,
          "Verify the approved lead integration and exact HEAD.");
      }
      check(!a.checkoutFailure, a.checkoutFailure);
      if (a.requiresCheckout) {
        const observed = verifyWorker({ id: t.id, attempt: a.key, threadId: a.childThreadId,
          checkout: a.workerCheckout?.checkout });
        check(observed.head === e.commit, "Verify the exact worker HEAD");
        a.workerCheckout = observed;
      }
      charge(s, t, e, a.key);
      delete t.delivery;
      a.commit = t.commit = e.commit;
      a.resultRev = e.rev;
      t.state = "completed";
      break;
    case "increment":
      applyIncrement(s, e, destination());
      break;
    case "approve-retirement":
      check(s.phase === "open", "Resume before retirement");
      approveRetirement(s, e);
      break;
    case "retirement-observation": {
      const observed = audit?.();
      check(observed && isDeepStrictEqual(observed, e.receipt) &&
        observed.approvalKey === t.retirement?.approvalKey &&
        e.id === observed.id && e.attempt === observed.attempt &&
        t.retirement.commit === observed.commit, "Need a matching retirement journal");
      t.retirement = { ...t.retirement, status: observed.status, reason: observed.reason };
      break;
    }
    case "approve-landing":
      validateLandingApproval(s, e);
      break;
    case "delivery": {
      evidence();
      const reviewed = s.evaluationPolicy && t.assignment?.role === "implementation" &&
        (t.assignment.reviewWorkflow === "teamlead" ||
          s.tasks.some((r) => r.assignment?.role === "review" && r.deps.includes(t.id)));
      if (reviewed) {
        const gate = integrationStatus(s, t.id);
        check(gate.ready, gate.next);
      }
      check(
        !("snapshot" in e) && typeof captureDelivery === "function",
        "Capture delivery from Git",
      );
      const snapshot = captureDelivery({
        commit: e.commit,
        integrationRepo: e.integrationRepo,
        integrationCommit: e.integrationCommit,
        workerRepo: e.workerRepo,
        destinationRepo: e.destinationRepo,
        destinationBranch: e.destinationBranch,
        assignedBase: a.base,
        transfer: e.transfer,
        groupHead: ["squash", "rebase"].includes(e.transfer?.kind)
          ? deliveryGroupHead(s, t) : undefined,
        installation: e.installation,
        runtime: e.runtime,
      });
      check(snapshot.commit === e.commit, "Worker commit mismatch");
      if (reviewed && snapshot.integration?.commit !== e.commit)
        check(s.tasks.some((candidate) => candidate.assignment?.leadIntegration &&
          candidate.commit === snapshot.integration?.commit && candidate.deps.includes(t.id) &&
          candidate.pins[t.id] === t.commit && integrationStatus(s, candidate.id).ready) ||
          verifiedPrResult(s, t, snapshot),
          "Check, independently review and evaluate the exact lead integration commit first.");
      t.delivery = { ...e, snapshot };
      break;
    }
    case "check":
      evidence();
      check(
        str(e.proof) &&
          (e.unavailable === undefined
            ? typeof e.pass === "boolean"
            : e.unavailable === true && e.pass === undefined),
        "Missing check evidence. Record pass for a check that ran, or unavailable true with the reason it could not run",
      );
      if (e.unavailable) {
        (t.unavailableChecks ??= []).push(e);
        break;
      }
      t.checks.push(e);
      if (!e.pass) t.state = "blocked";
      break;
    case "review": {
      evidence();
      const verdict = validateVerdict(e);
      check(
        boundReview(s, e),
        "Need a fresh independent review of the exact result from another provider",
      );
      check(
        approvedReview(s, e),
        "This older review has no approved driver. Propose a new review assignment for the verdict",
      );
      const repeated = checkRepeat(t, e);
      queueEvaluation(s, t, e);
      // Stored apart from reviews so that no reader can mistake it for a clean verdict.
      if (verdict === "clarify") {
        (t.clarifications ??= []).push(e);
        break;
      }
      t.reviews.push(e);
      if (!e.reject) break;
      if (!repeated) t.rejections++;
      t.state = "blocked";
      const confirmed = new Set(
        t.reviews
          .filter((r) => r.commit === e.commit && r.reject && !t.resolved?.includes(r.key))
          .flatMap((r) => r.findings),
      );
      if (
        !((protocol(s) || s.replayProtocol === 3) && e.rev >= (s.activatedAt ?? 0)) &&
        (confirmed.size > 3 || (!repeated && t.rejections === 4)) &&
        !t.assessed?.includes(e.commit)
      )
        t.hold = true;
      break;
    }
    // Contradictory evidence about a rejection. It stays outstanding until its reviewer answers.
    case "dispute": {
      evidence();
      const dispute = validateDispute(t, e);
      (t.disputes ??= []).push(dispute);
      break;
    }
    // Evidence for an open request from its original reviewer. It adds no verdict.
    case "answer": {
      evidence();
      check(s.phase === "open", "Resume first");
      const answer = validateAnswer(t, e);
      (t.answers ??= []).push(answer);
      break;
    }
    case "assess":
      evidence();
      check(
        t.hold &&
          /^gemini-/.test(e.model) &&
          str(e.reviewer) &&
          e.reviewer !== a.childThreadId &&
          e.reviewer !== a.remoteChild?.threadId &&
          ![...t.reviews, ...(t.clarifications ?? [])].some((r) => r.reviewer === e.reviewer) &&
          e.reviewer !== s.lead &&
          str(e.proof) &&
          typeof e.hold === "boolean",
        "Need fresh Gemini evidence",
      );
      (t.assessed ??= []).push(e.commit);
      t.hold = false;
      t.assessment = e;
      if (e.hold) t.state = "blocked";
      break;
    case "resolve": {
      evidence();
      const r = t.reviews.find((r) => r.key === e.review && r.commit === e.commit && r.reject);
      check(
        s.phase === "open" && r && str(e.reason) && str(e.proof) && e.reviewer === r.reviewer,
        "Require original reviewer withdrawal with evidence",
      );
      (t.resolved ??= []).push(r.key);
      break;
    }
    case "accept": {
      evidence();
      const mismatch = inspectionMismatch(s, t);
      check(!mismatch, inspectionRecovery(s, t)?.next ?? mismatch);
      check(t.assignment?.role !== "evaluation", "Evaluation is advisory, never local acceptance.");
      check(!evaluationGate(s, t), "Finish the independent evaluation first.");
      check(s.phase === "open", "Resume first");
      check(
        !t.hold &&
          !(t.assessment?.commit === e.commit && t.assessment.hold) &&
          checkStatus(t) === "passed" &&
          str(e.reason),
        "Missing checks, assessment or reason",
      );
      check(
        !t.reviews.some((r) => r.commit === e.commit && r.reject && !t.resolved?.includes(r.key) && !deferredReview(s, t, r)),
        "Outstanding rejection",
      );
      check(
        !openQuestions(t).length,
        "Outstanding evidence request. Record a fresh verdict or the original reviewer's answer first",
      );
      delete t.allowance;
      t.decisions.push(e);
      t.state = "accepted";
      break;
    }
    case "pause":
    case "halt":
      check(str(e.reason), "Record owner direction");
      if (s.phase !== "halt") s.phase = e.op;
      break;
    case "resume":
      resume(s, e);
      break;
    case "close":
      check(occupancy(s) === 1 && str(e.reason), "Reconcile live attempts and record handoff");
      s.phase = "closed";
      break;
    case "note":
      check(str(e.reason), "Missing note");
      break;
    default:
      throw Error("Unknown event");
  }
  retireClearedQueues(s);
  invalidate(s);
  s.history.push({ key: e.key, at: new Date().toISOString(), payload: JSON.stringify(e) });
  if (e.op === "observe") syncObservedAttempt(s, t);
  s.revision++;
  return true;
}
