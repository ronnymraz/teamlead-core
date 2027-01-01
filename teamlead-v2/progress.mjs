import { retrySubject, terminalRetry, unusedReservation } from "./protocol.mjs";
import { deferredReview } from "./deferral.mjs";
import { budgetFields } from "./budget.mjs";
import { hash, requireThat as check } from "./files.mjs";
import { reviewIdentity } from "./grok.mjs";
import { openQuestions, plain, stated } from "./review-policy.mjs";

export const CONTINUATION_DECISIONS = ["continue", "redirect", "stop", "escalate"];
export const RETRY_TRIGGERS = ["failure", "review", "assessment", "check", "correction"];

const text = (v) => typeof v === "string" && v.trim().length > 0;
const sha = (v) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
const last = (t) => t?.attempts?.at(-1);
const thread = (a) => a?.childThreadId ?? a?.remoteChild?.threadId ?? null;
const ACTIVE_STATES = new Set(["reserved", "running", "waiting", "stopping", "unknown"]);
const TERMINAL_FAILURE = new Set(["failed", "cancelled"]);

function currentCheckStatus(task) {
  const a = last(task);
  const commit = sha(task?.commit) ? task.commit : null;
  if (!a || !commit) return { status: "missing", key: null };
  const match = (e) =>
    e.id === task.id &&
    e.attempt === a.key &&
    e.commit === commit &&
    (a.resultRev == null || e.rev > a.resultRev);
  const ran = (task.checks ?? []).findLast(match);
  const absent = (task.unavailableChecks ?? []).findLast(match);
  if (ran?.pass === false) return { status: "failed", key: ran.key };
  if (absent && !(ran?.rev > absent.rev)) return { status: "unavailable", key: absent.key };
  if (ran?.pass === true && text(ran.proof)) return { status: "passed", key: ran.key };
  return { status: "missing", key: null };
}

function unresolvedReviews(task, commit) {
  if (!sha(commit)) return [];
  return (task.reviews ?? []).filter(
    (r) => r.reject && r.commit === commit && !task.resolved?.includes(r.key),
  );
}

function blockersForCommit(task, commit) {
  const ids = new Set();
  for (const r of unresolvedReviews(task, commit)) {
    if (r.findings?.length) for (const id of r.findings) ids.add(id);
    else ids.add(r.key);
  }
  return [...ids].sort();
}

function attemptCheckStatus(task, attempt) {
  const commit = sha(attempt?.commit) ? attempt.commit : null;
  if (!attempt || !commit) return "missing";
  const ran = (task.checks ?? []).findLast(
    (e) =>
      e.id === task.id &&
      e.attempt === attempt.key &&
      e.commit === commit &&
      (attempt.resultRev == null || e.rev > attempt.resultRev),
  );
  if (ran?.pass === false) return "failed";
  if (ran?.pass === true && text(ran.proof)) return "passed";
  return "missing";
}

function attemptFailed(task, attempt) {
  if (!attempt || unusedReservation(attempt)) return false;
  if (TERMINAL_FAILURE.has(attempt.state)) return true;
  if (attempt.state !== "completed") return false;
  const commit = sha(attempt.commit) ? attempt.commit : null;
  if (!commit) return true;
  if (attemptCheckStatus(task, attempt) === "failed") return true;
  if (unresolvedReviews(task, commit).length) return true;
  if (task.assessment?.hold === true && task.assessment.commit === commit) return true;
  return false;
}

// Only a review of an implementation supplies a verdict, so only that has an evaluator. Any
// other review task is a standalone inspection. An unreadable dependency proves neither.
export const standaloneInspection = (board, task) =>
  task?.assignment?.role === "review" &&
  task.deps.every((id) => {
    const role = board.tasks.find((t) => t.id === id)?.assignment?.role;
    return role !== undefined && role !== "implementation";
  });

// Canonical, tamper-evident snapshot of why a task needs a continuation/retry decision.
// Works uniformly for review rejections, failed checks without reviews, assessment holds,
// and bare attempt failures/cancellations without any commit or report.
export function attemptEvidence(board, task) {
  check(board && task, "Supply a board and task for progress evidence.");
  task = retrySubject(task);
  const role = task.assignment?.role ?? null;
  const a = last(task);
  const session = board.history?.[0]?.at ?? null;
  if (role === "evaluation") {
    return {
      needed: false,
      recursive: true,
      reason: "Evaluator failures require explicit availability resolution, never recursive self-retry.",
      trigger: null,
      triggers: [],
      taskId: task.id,
      role,
      attempt: a?.key ?? null,
      attemptState: a?.state ?? null,
      attemptCount: task.attempts?.length ?? 0,
      commit: sha(task.commit) ? task.commit : null,
      resultRev: a?.resultRev ?? null,
      outcomeStatus: a?.outcome?.status ?? null,
      checkKey: null,
      checkStatus: "missing",
      reviewKeys: [],
      blockerIds: [],
      clarificationKeys: [],
      assessmentKey: null,
      remedyCount: task.remedies?.length ?? 0,
      hasReport: false,
      evidenceDigest: null,
    };
  }
  const commit = sha(task.commit) ? task.commit : null;
  const checkInfo = currentCheckStatus(task);
  const activeReviews = commit ? unresolvedReviews(task, commit).filter((r) => !deferredReview(board, task, r)) : [];
  const reviewKeys = activeReviews.map((r) => r.key).sort();
  const reviewDigests = activeReviews
    .map((r) => [r.key, hash(JSON.stringify(r))])
    .sort((x, y) => x[0].localeCompare(y[0]));
  const blockerIds = commit ? blockersForCommit(task, commit) : [];
  const clarificationKeys = commit
    ? [...new Set(openQuestions(task).map((q) => q.review + ":" + q.id))].sort()
    : [];
  const assessmentHeld =
    task.hold === true || (task.assessment?.hold === true && task.assessment.commit === commit);
  const assessmentKey = assessmentHeld ? (task.assessment?.key ?? "hold") : null;

  const triggers = [];
  if (a && !ACTIVE_STATES.has(a.state)) {
    if (TERMINAL_FAILURE.has(a.state) && !unusedReservation(a)) {
      triggers.push("failure");
    } else if (a.state === "completed") {
      if (activeReviews.length) triggers.push("review");
      if (assessmentHeld) triggers.push("assessment");
      if (checkInfo.status === "failed") triggers.push("check");
      if (!triggers.length && task.state === "blocked" && checkInfo.status !== "passed")
        triggers.push("correction");
    }
  }

  const trigger = triggers[0] ?? null;
  const needed = triggers.length > 0;
  const hasReport =
    activeReviews.length > 0 ||
    checkInfo.status === "failed" ||
    assessmentHeld ||
    (TERMINAL_FAILURE.has(a?.state) && text(a?.result));

  const evidenceDigest = needed
    ? hash(
        JSON.stringify([
          board.environment ?? null,
          board.project ?? null,
          board.lead ?? null,
          session,
          task.id,
          role,
          a.key,
          a.state,
          a.taskId ?? null,
          a.runId ?? null,
          a.base ?? null,
          a.strategy ?? null,
          a.outcome?.status ?? null,
          ...(a.interruption ? [a.interruption.kind, a.interruption.proof, a.interruption.event] : []),
          a.result ?? null,
          commit,
          a.resultRev ?? null,
          triggers,
          checkInfo,
          reviewDigests,
          blockerIds,
          clarificationKeys,
          assessmentKey,
          task.attempts.length,
          task.remedies?.length ?? 0,
          task.corrections ?? 0,
          task.rejections ?? 0,
          collectFailedHistory(board, task),
        ]),
      )
    : null;

  return {
    needed,
    recursive: false,
    trigger,
    triggers,
    taskId: task.id,
    role,
    attempt: a?.key ?? null,
    attemptState: a?.state ?? null,
    attemptCount: task.attempts?.length ?? 0,
    commit,
    resultRev: a?.resultRev ?? null,
    outcomeStatus: a?.outcome?.status ?? null,
    checkKey: checkInfo.key,
    checkStatus: checkInfo.status,
    reviewKeys,
    blockerIds,
    clarificationKeys,
    assessmentKey,
    remedyCount: task.remedies?.length ?? 0,
    hasReport,
    evidenceDigest,
  };
}

function collectFailedHistory(board, task) {
  const scope = (t) => plain([t.assignment?.scope ?? []].flat().join(" "));
  const taskScope = scope(task);
  const strategies = [];
  const remedies = [];
  const priorEvidence = [];

  for (const other of board?.tasks ?? [task]) {
    const local = other.id === task.id;
    const sameScope =
      local ||
      (other.assignment?.role === task.assignment?.role &&
        other.assignment?.repository === task.assignment?.repository &&
        scope(other) === taskScope &&
        text(taskScope));
    if (!sameScope) continue;
    for (const a of other.attempts ?? []) {
      if (!attemptFailed(other, a)) continue;
      if (text(a.strategy)) {
        strategies.push({
          local,
          taskId: other.id,
          attempt: a.key,
          base: a.base ?? null,
          text: a.strategy,
          norm: plain(a.strategy),
        });
      }
    }
    for (const r of other.remedies ?? []) {
      const att = (other.attempts ?? []).find((a) => a.key === r.attempt);
      if (att && !attemptFailed(other, att)) continue;
      if (text(r.remedy)) {
        remedies.push({
          local,
          taskId: other.id,
          attempt: r.attempt,
          cause: r.cause ?? null,
          causeNorm: text(r.cause) ? plain(r.cause) : null,
          text: r.remedy,
          norm: plain(r.remedy),
        });
      }
      for (const ev of [r.reproduction, r.newEvidence])
        if (text(ev)) priorEvidence.push(plain(ev));
    }
    for (const c of [...(other.continuations ?? []), ...(other.evaluations ?? []).map((q) => q.continuation)]) {
      if (c?.consumedBy && (!local || c.attempt !== last(task)?.key) && text(c.newEvidence)) priorEvidence.push(plain(c.newEvidence));
    }
  }
  return { strategies, remedies, priorEvidence };
}

// Evaluates whether a task made demonstrable real progress across attempts and
// whether a proposed next step offers a credible new approach grounded in evidence.
export function assessProgress(board, task, candidate = {}) {
  check(board && task, "Supply a board and task to assess progress.");
  const attempts = (task.attempts ?? []).filter((a) => !ACTIVE_STATES.has(a.state) && !unusedReservation(a));
  const currentAttempt = attempts.at(-1) ?? null;
  const previousAttempt = attempts.length > 1 ? attempts.at(-2) : null;

  let consecutiveFailures = 0;
  for (let i = attempts.length - 1; i >= 0; i--) {
    if (TERMINAL_FAILURE.has(attempts[i].state)) consecutiveFailures++;
    else break;
  }

  const priorFailedCommits = new Set();
  for (let i = 0; i < attempts.length - 1; i++) {
    const a = attempts[i];
    if (sha(a.commit) && attemptFailed(task, a)) priorFailedCommits.add(a.commit);
  }

  const curCommit =
    currentAttempt?.state === "completed" && sha(currentAttempt.commit)
      ? currentAttempt.commit
      : null;
  const prevCommit =
    previousAttempt?.state === "completed" && sha(previousAttempt.commit)
      ? previousAttempt.commit
      : null;

  const commitChanged = Boolean(curCommit && prevCommit && curCommit !== prevCommit);
  const noEdit = Boolean(curCommit && prevCommit && curCommit === prevCommit);
  const oscillating = Boolean(curCommit && priorFailedCommits.has(curCommit));
  const newCommit = Boolean(curCommit && !oscillating && (!prevCommit || curCommit !== prevCommit));

  const curBlockers = curCommit ? blockersForCommit(task, curCommit) : [];
  const prevBlockers = prevCommit ? blockersForCommit(task, prevCommit) : [];
  const blockersReduced = Boolean(
    newCommit && prevBlockers.length > 0 && curBlockers.length < prevBlockers.length,
  );
  const unchangedBlockers = Boolean(
    curBlockers.length > 0 &&
      prevBlockers.length === curBlockers.length &&
      curBlockers.every((id, i) => id === prevBlockers[i]),
  );

  const curCheck = currentAttempt ? attemptCheckStatus(task, currentAttempt) : "missing";
  const prevCheck = previousAttempt ? attemptCheckStatus(task, previousAttempt) : "missing";
  const checkImproved = Boolean(newCommit && prevCheck === "failed" && curCheck === "passed");
  const recoveredFromFailure = Boolean(
    previousAttempt &&
      TERMINAL_FAILURE.has(previousAttempt.state) &&
      currentAttempt?.state === "completed" &&
      newCommit &&
      curCheck !== "failed" &&
      curBlockers.length === 0,
  );

  // Real progress requires a completed, non-oscillating, brand-new commit with concrete
  // forward movement (reduced blockers, fixed check, or recovery from a bare failure).
  const madeProgress = Boolean(
    previousAttempt &&
      currentAttempt?.state === "completed" &&
      newCommit &&
      !noEdit &&
      !oscillating &&
      (blockersReduced || checkImproved || recoveredFromFailure),
  );
  const stagnant = !madeProgress;

  // Validate candidate approach against prior failed strategies/remedies.
  const { strategies, remedies, priorEvidence } = collectFailedHistory(board, task);
  const proposedText =
    candidate.nextStrategy ?? candidate.strategy ?? candidate.remedy ?? candidate.direction ?? null;
  const proposedApproach = candidate.approach ?? null;
  const proposedCause = candidate.cause ?? null;
  const grounding = candidate.newEvidence ?? candidate.evidence ?? candidate.reason ?? null;

  let distinct = true;
  let repeatedMatch = null;
  if (proposedApproach === "repeat" || proposedApproach === "uncertain") {
    distinct = false;
    repeatedMatch = proposedApproach;
  } else if (stated(proposedText)) {
    const norm = plain(proposedText);
    const sameStrategy = strategies.find(
      (s) => s.norm === norm && (s.local || s.base === (candidate.base ?? currentAttempt?.base)),
    );
    const sameRemedy = remedies.find(
      (r) =>
        r.norm === norm &&
        (r.local || (stated(proposedCause) && r.causeNorm === plain(proposedCause))),
    );
    if (sameStrategy || sameRemedy) {
      const freshEvidence =
        stated(candidate.newEvidence) && !priorEvidence.includes(plain(candidate.newEvidence));
      if (!freshEvidence) {
        distinct = false;
        repeatedMatch = (sameStrategy ?? sameRemedy).attempt;
      }
    }
  }

  const hasProposal = stated(proposedText);
  const grounded = stated(grounding);
  let approachReason = null;
  if (proposedApproach === "repeat" || proposedApproach === "uncertain") {
    approachReason =
      "Approach is marked " +
      proposedApproach +
      "; require a distinct credible new approach or redirect/stop/escalate.";
  } else if (!hasProposal) {
    approachReason = "Supply a concrete nextStrategy, remedy, or direction.";
  } else if (!distinct) {
    approachReason =
      "Proposed approach repeats a failed attempt (" +
      repeatedMatch +
      ") without distinct newEvidence.";
  } else if (!grounded) {
    approachReason = "Supply concrete evidence or rationale explaining why the new approach works.";
  }

  const credibleApproach = {
    valid: Boolean(hasProposal && distinct && grounded),
    distinct,
    grounded,
    repeatedMatch,
    reason: approachReason,
  };

  // Real progress permits continuation unless the proposed next step explicitly repeats
  // a failed approach. Without real progress, a credible new approach is mandatory.
  const qualifiesToContinue = Boolean(
    proposedApproach !== "repeat" &&
      proposedApproach !== "uncertain" &&
      distinct &&
      (madeProgress || credibleApproach.valid),
  );

  return {
    priorAttempts: Math.max(0, attempts.length - 1),
    madeProgress,
    stagnant,
    signals: {
      commitChanged,
      newCommit,
      noEdit,
      oscillating,
      consecutiveFailures,
      blockersReduced,
      unchangedBlockers,
      checkImproved,
      recoveredFromFailure,
    },
    credibleApproach,
    qualifiesToContinue,
  };
}

function linkedParties(board, task) {
  const parties = [retrySubject(task)];
  if (task.assignment?.role === "implementation") {
    for (const other of board?.tasks ?? []) {
      if (other.assignment?.role === "review" && other.deps?.includes(task.id)) parties.push(other);
    }
  } else if (task.assignment?.role === "review") {
    for (const depId of task.deps ?? []) {
      const dep = board?.tasks?.find((t) => t.id === depId);
      if (dep) parties.push(dep);
    }
  }
  return parties;
}

// Prevents an evaluation task from recursively evaluating/retrying itself, and enforces
// strict third-provider separation when an evaluator actor is verified.
export function assertNoRecursiveSelfRetry(board, task, actor) {
  check(board && task, "Supply a board and task.");
  check(
    task.assignment?.role !== "evaluation",
    "Evaluator tasks cannot recursively evaluate or self-retry; resolve availability explicitly.",
  );
  if (!actor) return;
  const { evaluatorTaskId, taskId, thread: actorThread, providerInstanceId, driverKind } = actor;
  const actorDriver = reviewIdentity(driverKind);
  check(
    text(providerInstanceId) && text(actorDriver),
    "Verify evaluator provider instance and driver identity.",
  );
  check(evaluatorTaskId !== task.id, "A task cannot evaluate itself.");
  if (actorThread !== undefined) {
    check(text(actorThread) && actorThread !== board.lead, "Lead cannot act as third-provider evaluator.");
  }
  for (const party of linkedParties(board, task)) {
    const partyAttempt = last(party);
    const partyProvider = partyAttempt?.target?.providerInstanceId ?? party.assignment?.target?.providerInstanceId;
    const partyDriver = reviewIdentity(partyAttempt?.driverKind ?? party.assignment?.driverKind);
    check(
      providerInstanceId !== partyProvider && actorDriver !== partyDriver,
      "Evaluator must use an independent third provider distinct from " + party.id + ".",
    );
    if (actorThread !== undefined && partyAttempt) {
      check(
        actorThread !== thread(partyAttempt),
        "Evaluator thread cannot match " + party.id + " (recursive self-retry blocked).",
      );
    }
    if (taskId !== undefined && partyAttempt?.taskId) {
      check(
        taskId !== partyAttempt.taskId,
        "Evaluator native taskId cannot match " + party.id + ".",
      );
    }
  }
}

// Enforces ONLY explicit owner-configured limits (approved deadline, approved maxLaunches,
// explicit numeric correction cap). Never applies a default deadline or default numerical cap.
export function checkOwnerLimits(board, task, now = Date.now()) {
  check(board, "Supply a board to check owner limits.");
  const count = (n) => (n === "unlimited" || n === undefined || n === null ? Infinity : n);
  const effectiveCorrectionLimit = task
    ? Math.min(count(task.allowance ?? board.limit), count(board.teamLimit ?? board.limit))
    : count(board.teamLimit ?? board.limit);
  const correctionLimit = effectiveCorrectionLimit === Infinity ? "unlimited" : effectiveCorrectionLimit;

  const { budget, budgetUnavailable } = budgetFields(board, now);
  if (budgetUnavailable) {
    return {
      allowed: false,
      reason: "Approved owner limits could not be verified. Reconcile before continuing.",
      explicit: { deadline: null, maxLaunches: null, correctionLimit },
      reached: { deadline: false, maxLaunches: false, corrections: false },
      budgetUnavailable: true,
      hasDefaultCaps: false,
      hasDefaultDeadline: false,
    };
  }

  const deadline = [budget?.deadline, board.policy?.deadline].filter(Boolean).sort()[0] ?? null;
  const caps = [budget?.maxLaunches, board.policy?.maxLaunches].filter(Number.isSafeInteger);
  const maxLaunches = caps.length ? Math.min(...caps) : null;
  const usage = budget ? budget.launchesUsed + budget.launchesReserved :
    board.tasks.reduce((n, t) => n + t.attempts.filter((a) =>
      !a.lead && (a.launch || !a.clientRequestId || a.state === "reserved")).length, 0);
  const deadlineReached = Boolean(deadline !== null && (budget?.expired || now >= Date.parse(deadline)));
  const maxLaunchesReached = Boolean(
    maxLaunches !== null && usage + 1 > maxLaunches,
  );
  // Retrying a terminal failed/cancelled attempt (including a correction already charged
  // when reserved) does not charge another correction in policy.mjs / scheduling.mjs.
  const retryingTerminalFailure = terminalRetry(task);
  const chargedRetry = Boolean(
    retryingTerminalFailure && task.remedies?.at(-1)?.attempt === last(task)?.key,
  );
  const correctionsReached = Boolean(
    task &&
      !retryingTerminalFailure &&
      correctionLimit !== "unlimited" &&
      (task.corrections ?? 0) >= correctionLimit,
  );

  let reason = null;
  if (deadlineReached) reason = "Explicit owner deadline reached (" + deadline + ").";
  else if (maxLaunchesReached)
    reason = "Explicit owner launch limit reached (" + maxLaunches + ").";
  else if (correctionsReached)
    reason = "Explicit owner correction limit reached (" + correctionLimit + ").";

  return {
    allowed: reason === null,
    reason,
    explicit: { deadline, maxLaunches, correctionLimit },
    reached: {
      deadline: deadlineReached,
      maxLaunches: maxLaunchesReached,
      corrections: correctionsReached,
    },
    chargedRetry,
    budgetUnavailable: false,
    hasDefaultCaps: false,
    hasDefaultDeadline: false,
  };
}
