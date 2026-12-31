import { isDeepStrictEqual as same } from "node:util";
import { active, requestId } from "./controls.mjs";
import {
  dependencyAccepted, evaluationCurrent, evaluationGate, evaluationReady, inspectionDependents, inspectionMismatch,
} from "./evaluation.mjs";
import { hash, requireThat as check } from "./files.mjs";
import { checkStatus, lastCheck, remainingCorrections } from "./integration.mjs";
import { approvedAssignments, authorizeReservation } from "./proposal.mjs";
import { openQuestions, stated as meaningful } from "./review-policy.mjs";
export { capacityDecision } from "./capacity.mjs";

const count = (n) => Number.isSafeInteger(n) && n >= 0;
const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v) => typeof v === "string" && v.trim().length > 0;
const limits = ["maxLaunches", "maxAssignments", "deadline", "drainBy"];

function utc(value) {
  check(
    typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value),
    "Supply a UTC timestamp with seconds and optional milliseconds",
  );
  const ms = Date.parse(value);
  const expected = value.length === 20 ? value.slice(0, -1) + ".000Z" : value;
  check(Number.isFinite(ms) && new Date(ms).toISOString() === expected, "Invalid UTC timestamp");
  return expected;
}

// Compile an owner proposal, never apply it. Omission inherits the approved value.
// Only an explicit null in an amendment can remove a previously configured limit.
export function validatePolicy(input, previous) {
  check(record(input), "Supply a policy object");
  const prior = previous === undefined ? {} : validatePolicy(previous);
  const next = { ...prior, ...input };
  for (const key of Object.keys(input)) {
    check(key !== "maxCost", "A reliable cost limit is unavailable");
    check(["mode", "concurrency", ...limits].includes(key), "Unknown policy field");
    check(input[key] !== undefined, "Missing policy value");
    if (input[key] === null && limits.includes(key) && Object.hasOwn(prior, key)) delete next[key];
  }
  const bounded = limits.some((key) => Object.hasOwn(next, key));
  const { mode = bounded ? "bounded" : "adaptive", concurrency = "auto" } = next;
  check(["adaptive", "bounded", "supervised"].includes(mode), "Unknown policy mode");
  check(mode !== "bounded" || bounded, "Bounded needs at least one express limit");
  check(
    concurrency === "auto" || (count(concurrency) && concurrency > 0),
    "Concurrency includes the lead and must be auto or a positive integer",
  );
  const result = { mode, concurrency };
  for (const key of limits) {
    if (!Object.hasOwn(next, key)) continue;
    if (key === "deadline" || key === "drainBy") result[key] = utc(next[key]);
    else {
      check(count(next[key]), "Invalid " + key);
      result[key] = next[key];
    }
  }
  return result;
}

// Read only committed settings. Existing budget limits remain binding until their
// approval changes too. A pending/rejected proposal is never a source of policy.
export function resolvePolicy(s, now) {
  check(count(now), "Supply current time in milliseconds");
  const approved = s.policy !== undefined;
  const policy = validatePolicy(approved ? s.policy : {});
  if (s.budget !== undefined) {
    const budget = validatePolicy(s.budget?.limits);
    if (!approved) policy.mode = budget.mode;
    for (const key of limits)
      if (budget[key] !== undefined && (policy[key] === undefined || budget[key] < policy[key]))
        policy[key] = budget[key];
  }
  // Claims and attempts describe the same starts. Read the attempt representation
  // once, including pre-fence attempts, and leave claim reconciliation to the budget gate.
  let launchesUsed = 0,
    launchesReserved = 0,
    assignmentsUsed = 0,
    assignmentsReserved = 0;
  for (const t of s.tasks) {
    let used = false,
      held = false;
    for (const a of t.attempts) {
      if (t.assignment?.leadIntegration && a.lead === s.lead && !a.launch) continue;
      if (a.launch || !a.clientRequestId) {
        used = true;
        launchesUsed++;
      } else if (a.state === "reserved") {
        held = true;
        launchesReserved++;
      } else check(a.state === "cancelled", "Missing launch claim");
    }
    if (used) assignmentsUsed++;
    else if (held) assignmentsReserved++;
  }
  return {
    policy,
    source: approved ? "approved" : s.budget ? "budget" : "default",
    scope: "session",
    launchesUsed,
    launchesReserved,
    assignmentsUsed,
    assignmentsReserved,
    deadlineReached: policy.deadline !== undefined && now >= Date.parse(policy.deadline),
    drainDue: policy.drainBy !== undefined && now >= Date.parse(policy.drainBy),
    drainNotice: policy.drainBy
      ? "A drain target neither authorizes cancellation nor guarantees background shutdown."
      : null,
    cost: null,
    costLimitAvailable: false,
  };
}

const hold = (reason) => ({ allowed: false, reason });

// Additional gate inside the existing locked reserve and claim transactions.
// Consent is a trusted owner decision supplied separately, never event input.
// The successful launch claim consumes the attempt and revision atomically.
export function startDecision(s, e, { now, consent }) {
  const launch = e.op === "launch";
  check(launch || e.op === "reserve", "Expected reserve or launch");
  check(s.phase === "open", "Cannot dispatch while suspended or closed");
  check(e.rev === s.revision && count(e.rev), "Stale revision");
  const session = s.history[0].at;
  const { environment, project, lead } = s;
  check(
    [environment, project, lead, session].every(text) &&
      environment === e.environment &&
      project === e.project &&
      lead === e.lead &&
      session === e.session,
    "Different session or team",
  );
  const p = s.proposal;
  check(p?.status === "approved" && p.key === e.proposal, "Need exact approved proposal");
  const proposalDigest = hash(JSON.stringify(p.tasks));
  check(p.digest === undefined || p.digest === proposalDigest, "Approved proposal changed");
  const t = s.tasks.find((item) => item.id === e.id);
  check(t && !t.hold, "Need an eligible task without a review hold");
  if (launch) {
    const a = t.attempts.at(-1);
    check(
      a?.state === "reserved" &&
        !a.launch &&
        !t.stale &&
        a.key === e.attempt &&
        a.clientRequestId === requestId(s, a.key) &&
        a.proposal === p.key &&
        same(
          t.assignment,
          approvedAssignments(s).find((item) => item.id === t.id),
        ),
      "Stale or claimed reservation",
    );
  } else {
    authorizeReservation(s, e);
    if (t.state === "blocked") check(remainingCorrections(s, t) !== 0, "Correction limit reached");
  }
  const usage = resolvePolicy(s, now);
  const { policy, launchesUsed, launchesReserved, assignmentsUsed, assignmentsReserved } = usage;
  if (usage.deadlineReached) return hold("deadline");
  if (
    policy.maxLaunches !== undefined &&
    launchesUsed + launchesReserved + (launch ? 0 : 1) > policy.maxLaunches
  )
    return hold("starts");
  const newId = !launch && !t.attempts.some((a) => a.launch || !a.clientRequestId);
  if (
    policy.maxAssignments !== undefined &&
    assignmentsUsed + assignmentsReserved + Number(newId) > policy.maxAssignments
  )
    return hold("assignments");
  if (launch && policy.mode === "supervised") {
    const request = {
      environment,
      project,
      lead,
      session,
      rev: s.revision,
      proposal: p.key,
      proposalDigest,
      policyDigest: hash(JSON.stringify(policy)),
      id: t.id,
      attempt: e.attempt,
    };
    if (!same(consent, { ...request, approved: true })) return { ...hold("consent"), request };
  }
  return { allowed: true };
}

// Match the review gate's distinction between prose and file names.
function plain(v) {
  if (!text(v)) return "";
  return v
    .normalize("NFKC")
    .toLowerCase()
    .split(/\s+/)
    .map((word) => {
      const name = word.replace(/^["'`(]+|["'`),.;:!?]+$/g, "").replace(/^(?:\.\/)+|\/+$/g, "");
      return /[\\/_]|^\.[\p{L}\p{N}]|[^.]\.[^.]/u.test(name)
        ? name
        : word.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    })
    .filter(Boolean)
    .join(" ");
}
const stated = (v) =>
  meaningful(v) &&
  /[\p{L}\p{N}]/u.test(v) &&
  !/^(?:n[ /]?a|none|unknown|tbd|todo|not available)$/.test(plain(v));
const scopeOf = (scope) => plain([scope].flat().join(" "));

function approvedRole(s, task, role) {
  return (
    task?.assignment?.role === role &&
    s.proposal?.status === "approved" &&
    (s.proposal.digest === undefined || s.proposal.digest === hash(JSON.stringify(s.proposal.tasks))) &&
    same(task.deps, task.assignment.deps) &&
    same(task.assignment, approvedAssignments(s).find((a) => a.id === task.id))
  );
}

const citesReport = (entry, report) =>
  ["review", "reviewerAttempt", "evidenceDigest"].every((key) =>
    entry[key] === undefined || entry[key] === report[key]);

// Use the same report and reservation pins as Core, both before reserve and at claim.
function pendingEvaluation(s, task, plan) {
  if (!s.evaluationPolicy || !approvedRole(s, task, "evaluation")) return;
  const last = task.attempts.at(-1);
  try {
    const q = evaluationReady(s, task, last?.state === "reserved" ? last.key : undefined);
    if (citesReport(plan, q)) return q;
  } catch {
    // A stale or unavailable queue cannot establish independent work.
    return;
  }
}

// Before launch Core verifies the queue and reservation. After launch the
// report stays bound to this attempt, even if the proposal changes.
function evaluationDependency(s, task) {
  const a = task.attempts.at(-1);
  if (s.tasks.some((t) => t.continuation?.task === task.id && t.continuation.status === "pending"))
    return Boolean(pendingEvaluation(s, task, {})) || (active(a) && evaluationCurrent(s, task));
  const reviewer = s.tasks.find((t) => t.id === task.deps[0]);
  const q = reviewer?.evaluation;
  if (!s.evaluationPolicy || !q || q.task !== task.id) return false;
  const queued = q.status === "pending" && !active(a);
  if (!queued && (task.stale || task.pins?.[reviewer.id] !== q.commit)) return false;
  if (queued || a?.state === "reserved") return Boolean(pendingEvaluation(s, task, {}));
  if (!evaluationCurrent(s, task)) return false;
  if (q.status === "pending") return active(a);
  if (q.status !== "complete" || a.state !== "completed" || task.commit !== q.commit) return false;

  // Verify this result alone. Other verdicts on the same work may still be queued.
  const worker = s.tasks.find((t) => t.id === q.worker);
  const report = [...worker.reviews, ...(worker.clarifications ?? [])].find((r) => r.key === q.review);
  return worker.assignment?.role === "implementation" && report.rev > q.resultRev &&
    !evaluationGate(s, { ...worker, reviews: [report], clarifications: [] });
}

function clearResult(t, a) {
  if (a.state !== "completed" || a.identityMismatch || t.hold ||
      (t.assessment?.hold && t.assessment.commit === a.commit)) return false;
  const result = { ...t, attempts: [a], commit: a.commit };
  return !["failed", "unavailable"].includes(checkStatus(result)) &&
    !t.reviews.some((r) => r.commit === a.commit && r.reject && !t.resolved?.includes(r.key));
}

// A new verdict replaces the reviewer's queue, even on the same attempt and SHA.
// Only the implementation retains the settled evaluation of each earlier report.
function priorEvaluation(s, tasks, task, a, pending) {
  if (!clearResult(task, a) || a.evidenceDigest === pending.evidenceDigest) return;
  const reviewer = tasks.get(task.deps[0]);
  if (reviewer?.assignment?.role !== "review" || !reviewer.evaluation ||
      !same(task.deps, task.assignment.deps)) return;
  if (a === task.attempts.at(-1) &&
      (task.commit !== a.commit || task.pins?.[reviewer.id] !== a.commit)) return;
  const worker = tasks.get(reviewer.deps[0]);
  const saved = worker?.evaluations?.find((q) => q.task === task.id && q.evaluatorAttempt === a.key);
  if (!saved || saved.review === pending.review || saved.evidenceDigest !== a.evidenceDigest) return;
  const report = [...worker.reviews, ...(worker.clarifications ?? [])].find((e) => e.key === saved.review);
  const author = worker.attempts.find((b) => b.key === saved.attempt);
  const review = reviewer.attempts.find((b) => b.key === saved.reviewerAttempt);
  if (worker.assignment?.role !== "implementation" || author?.state !== "completed" ||
      author.identityMismatch || !review || review.identityMismatch ||
      !count(saved.resultRev) || review.reviewedResult !== saved.resultRev ||
      report?.id !== worker.id || report.attempt !== saved.attempt || report.commit !== saved.commit ||
      !(report.rev > review.resultRev && report.rev > saved.resultRev)) return;

  // Validate just this verdict through Core's integration gate. A correction can
  // overwrite the author's result in place, and later reports may still be pending.
  if (author.resultRev !== saved.resultRev && !(author.resultRev > a.resultRev)) return;
  if (author.resultRev === saved.resultRev && author.commit !== saved.commit) return;
  const inspected = {
    ...worker, commit: saved.commit, attempts: [{ ...author, commit: saved.commit, resultRev: saved.resultRev }],
    reviews: [report], clarifications: [], evaluations: [saved],
  };
  if (!evaluationGate(s, inspected)) return saved;
}

// Read actual progress from the board. A proposed check, a different SHA and
// a passed check without an acceptance decision are separate facts. The
// result revision distinguishes in-place changes that return to the same SHA.
export function progressEvidence(s, id) {
  const t = s.tasks.find((task) => task.id === id);
  const a = t?.attempts.at(-1);
  if (!a) return { id, verified: false, changed: false, check: "missing" };
  const { key: attempt, commit, resultRev } = a;
  const result = a.state === "completed" && text(attempt) && commit === t.commit &&
    /^[a-f0-9]{40}$/.test(commit) && count(resultRev);
  const status = result ? checkStatus(t) : "missing";
  const passed = result && lastCheck(t);
  const accepted = t.decisions?.findLast((d) =>
    d.id === id && d.attempt === attempt && d.commit === commit &&
    d.op === "accept" && d.rev > resultRev && stated(d.reason));
  const onResult = (e) => e.id === id && e.attempt === attempt && e.commit === commit &&
    e.rev > resultRev;
  const verification = accepted && t.checks.findLast((e) => onResult(e) && e.rev < accepted.rev);
  const verified = Boolean(result && t.state === "accepted" && !t.stale && !inspectionMismatch(s, t) &&
    status === "passed" && stated(passed.proof) && verification?.pass === true &&
    stated(verification.proof) && !t.checks.some((e) => onResult(e) && !e.pass && e.rev > accepted.rev) &&
    !t.reviews.some((e) => onResult(e) && e.reject && e.rev > accepted.rev) && clearResult(t, a) &&
    !openQuestions(t).length && t.deps.every((dep) => {
      const upstream = s.tasks.find((task) => task.id === dep);
      return dependencyAccepted(s, dep) && !upstream.stale && upstream.commit === t.pins?.[dep];
    }));
  const baseline = t.remedies?.findLast((r) => r.attempt === attempt)?.baseline ??
    t.attempts.slice(0, -1).findLast((prior) => prior.commit)?.commit ?? a.base;
  return {
    id, attempt, commit, resultRev, check: status, verified,
    changed: Boolean(result && text(baseline) && commit !== baseline),
    ...(verified && { acceptedRev: accepted.rev }),
  };
}

// A later attempt can return the same SHA. Bind the original review to the
// result that was checked and accepted before that reviewer finished.
function inspectedResult(worker, review) {
  if (!count(review.reviewedResult) || !count(review.resultRev)) return false;
  const author = worker.attempts.find((a) => a.resultRev === review.reviewedResult);
  if (author?.state !== "completed" || author.identityMismatch || author.commit !== review.commit)
    return false;
  const accepted = worker.decisions.findLast((e) =>
    e.op === "accept" && e.id === worker.id && e.attempt === author.key &&
    e.commit === author.commit && e.rev > author.resultRev && e.rev < review.resultRev);
  if (!accepted || !stated(accepted.reason)) return false;
  const before = (e) => e.rev < accepted.rev;
  const result = {
    ...worker, commit: author.commit, attempts: [author],
    checks: worker.checks.filter(before),
    unavailableChecks: worker.unavailableChecks?.filter(before),
  };
  return checkStatus(result) === "passed" && stated(lastCheck(result).proof);
}

// A recheck replaces the review task's pins. The implementation keeps the
// verdict bound to the original attempt, reviewer and inspected commit.
function recordedReview(s, tasks, review, attempt, current) {
  const latest = attempt === review.attempts.at(-1);
  const { commit } = attempt;
  const reviewer = attempt.childThreadId ?? attempt.remoteChild?.threadId;
  if (!text(reviewer) || !text(commit) || (latest && commit !== review.commit) ||
      !clearResult(review, attempt)) return false;
  const matches = (r) =>
    r.reviewerAttempt === attempt.key &&
    r.reviewer === reviewer &&
    r.commit === commit &&
    (attempt.resultRev == null || r.rev > attempt.resultRev);
  return current.assignment.deps.some((id) => {
    const worker = tasks.get(id);
    if (
      !review.assignment.deps?.includes(id) ||
      (latest && review.pins?.[id] !== commit) ||
      worker?.state !== "accepted" ||
      worker.assignment?.role !== "implementation" ||
      !text(worker.commit)
    )
      return false;
    const progress = progressEvidence(s, id);
    if (!progress.verified) return false;
    const reports = [...worker.reviews, ...(worker.clarifications ?? [])]
      .filter((r) => r.reviewerAttempt === attempt.key);
    const bound = (r) => {
      if (!matches(r) || r.id !== id || !text(r.key)) return false;
      // Only a rejection can have a recorded withdrawal.
      if (!r.reject && worker.resolved?.includes(r.key)) return false;
      const author = worker.attempts.find((a) => a.key === r.attempt);
      if (author?.state !== "completed") return false;
      // A change can overwrite the author's SHA and revision in place.
      // The earlier acceptance must still identify that inspected result.
      if (author.resultRev > r.rev)
        return worker.decisions.some((d) => d.op === "accept" && d.id === id &&
          d.attempt === author.key && d.commit === commit &&
          d.rev > attempt.reviewedResult && d.rev < attempt.resultRev);
      return author.commit === commit && author.resultRev < r.rev &&
        (attempt.reviewedResult == null || attempt.reviewedResult === author.resultRev);
    };
    if (!reports.every(bound)) return false;
    if (worker.commit !== commit)
      return reports.some((r) => typeof r.reject === "boolean");
    if (reports.some((r) => r.reject && r.rev < progress.acceptedRev && worker.resolved?.includes(r.key)))
      return true;

    // Invalidation can originate anywhere upstream. Verify both ends of
    // the lineage without inferring the cause from local failures.
    return attempt.resultRev < progress.acceptedRev && inspectedResult(worker, attempt);
  });
}

// The lead judges material differences. Detect identical strategies and remedies
// even after punctuation changes or reassignment. The review gate still validates corrections.
// Pass earlier recheck/continuation receipts as prior, excluding this action.
export function continuationDecision(s, plan, context = {}) {
  const { prior = [], verified, blocker, ownerQuestion, dependency, capacity } = context;
  if (record(verified) && verified.id === plan?.id) {
    const current = progressEvidence(s, verified.id);
    if (current.verified && verified.verified !== false &&
        ["attempt", "commit", "resultRev"].every((k) => current[k] === verified[k]) &&
        (verified.acceptedRev === undefined || verified.acceptedRev === current.acceptedRev))
      return hold("verified");
  }
  if (s.phase !== "open") return hold("suspended");
  if (dependency === true) return hold("dependency");
  if (capacity && capacity.allowed !== true) return hold("capacity");
  if (stated(ownerQuestion)) return hold("question");
  if (stated(blocker)) return hold("blocker");
  const fields = ["goal", "impact", "strategy", "expected", "verification", "stop"];
  if (!record(plan) || !fields.every((k) => stated(plan[k]))) return hold("evidence");

  const tasks = new Map(s.tasks.map((t) => [t.id, t]));
  const current = tasks.get(plan.id);
  const reviewing = approvedRole(s, current, "review");
  const pending = pendingEvaluation(s, current, plan);
  const scope = scopeOf(current?.assignment?.scope ?? plan.scope);
  function relatedScope(task, receipt) {
    if ((current && task === current) || (text(plan.id) && receipt?.id === plan.id)) return true;
    const source = task?.assignment ?? receipt;
    const target = current?.assignment ?? plan;
    if (["repository", "role"].some((k) => source?.[k] && target[k] && source[k] !== target[k]))
      return false;
    if (reviewing && source?.role === "review" && source.deps?.length && target.deps?.length &&
        !source.deps.some((id) => target.deps.includes(id))) return false;
    // Different reviewers can still inspect the same implementation.
    if (pending && task?.assignment?.role === "evaluation") {
      const reviewer = tasks.get(task.deps[0]);
      const worker = reviewer?.evaluation?.worker;
      if (worker && worker !== pending.worker && reviewer.assignment?.role === "review" &&
          same(task.deps, source.deps) && same(reviewer.deps, [worker]) &&
          same(reviewer.assignment.deps, [worker])) return false;
    }
    const other = scopeOf(source?.scope);
    return scope && other ? scope === other : plain(receipt?.goal) === plain(plan.goal);
  }
  const strategy = plain(plan.strategy);
  const remedy = plain(plan.correction?.remedy);
  const evidence = plain(plan.newEvidence ?? plan.correction?.newEvidence);
  let repeated = false,
    seen = false;
  function compare(previous, related) {
    const old = previous.correction;
    const changedRemedy = stated(old?.remedy) && stated(plan.correction?.remedy) &&
      remedy !== plain(old.remedy);
    if (related && !changedRemedy && strategy === plain(previous.strategy)) repeated = true;
    if (
      remedy &&
      remedy === plain(old?.remedy) &&
      (related || (stated(old.cause) && plain(old.cause) === plain(plan.correction.cause)))
    )
      repeated = true;
    if (
      evidence && [previous.newEvidence, previous.actual, old?.newEvidence, old?.reproduction]
        .some((v) => plain(v) === evidence)
    )
      seen = true;
  }
  // Exclude the same attempt in every representation, including receipts.
  // Earlier failures survive a later success on the same task.
  function independentAttempt(t, a) {
    if (t === current) return false;
    const latest = a === t.attempts.at(-1);
    const otherReview = reviewing && t.assignment?.role === "review";
    if (latest && otherReview && active(a)) return true;
    if (a.state !== "completed") return false;
    if (latest && t.state === "accepted") return progressEvidence(s, t.id).verified;
    if (!otherReview) return false;
    if (latest && t.state !== "stale") return t.state === "completed" && clearResult(t, a);
    return recordedReview(s, tasks, t, a, current);
  }
  const independent = new Map();
  for (const t of s.tasks) {
    const related = relatedScope(t);
    const remedies = new Map(t.remedies?.map((r) => [r.attempt, r]));
    for (const a of t.attempts) {
      const evaluation = pending && t.assignment?.role === "evaluation"
        ? priorEvaluation(s, tasks, t, a, pending) : undefined;
      if (evaluation || independentAttempt(t, a)) {
        independent.set(a.key, { task: t, attempt: a, evaluation });
        continue;
      }
      if (!["completed", "failed", "cancelled"].includes(a.state)) continue;
      const previous = a.continuation ?? a;
      compare({
        ...previous,
        strategy: previous.strategy ?? a.strategy,
        correction: previous.correction ?? remedies.get(a.key),
      }, related);
    }
    // A reservation already carries its proposed correction. It cannot be
    // evidence of failure when the same reservation reaches the claim gate.
    if (t.remedies?.length) {
      const done = new Set(t.attempts.filter((a) => a.state === "completed").map((a) => a.key));
      for (const correction of t.remedies) {
        if (!done.has(correction.attempt)) continue;
        // An in-place change can record several remedies under one attempt.
        if (correction === t.remedies.at(-1) && independent.get(correction.attempt)?.task === t)
          continue;
        compare({ correction }, related);
      }
    }
  }
  for (const past of prior) {
    const task = tasks.get(past.id);
    const match = independent.get(past.attempt);
    if (
      match &&
      match.task === task &&
      (!match.evaluation || citesReport(past, match.evaluation)) &&
      (past.commit === undefined || past.commit === match.attempt.commit) &&
      (past.resultRev === undefined || past.resultRev === match.attempt.resultRev) &&
      (past.reviewedResult === undefined || past.reviewedResult === match.attempt.reviewedResult) &&
      (past.reviewer === undefined || past.reviewer ===
        (match.attempt.childThreadId ?? match.attempt.remoteChild?.threadId)) &&
      (past.session === undefined || past.session === s.history[0].at) &&
      (past.proposal === undefined || past.proposal === match.attempt.proposal) &&
      (!past.strategy || plain(past.strategy) ===
        plain(match.attempt.continuation?.strategy ?? match.attempt.strategy)) &&
      (!past.correction || task.remedies?.some((r) => r.attempt === past.attempt &&
        plain(r.cause) === plain(past.correction.cause) &&
        plain(r.remedy) === plain(past.correction.remedy)))
    )
      continue;
    compare(past, relatedScope(task, past));
  }
  if (repeated && (!stated(evidence) || seen)) return hold("repeat");
  return { allowed: true };
}

const actions = {
  closed: ["finished", "none", "Refer to the final handoff."],
  superseded: ["superseded", "none", "Refer to the replacement proposal."],
  verified: ["finished", "none", "Record the verified result."],
  question: ["owner", "owner", "Answer the outstanding owner question."],
  consent: ["owner", "owner", "Decide on this specific start."],
  approval: ["owner", "owner", "Review the pending proposal."],
  capacity: ["capacity", "team", "Recheck available seats and host pressure."],
  dependency: ["dependency", "team", "Wait for the dependency and verify it."],
  repeat: ["team", "team", "Change approach or document new evidence."],
  evidence: ["team", "team", "Document the expected result and verification."],
  blocker: ["team", "team", "Report the concrete blocker."],
  suspended: ["team", "team", "Keep dispatch suspended."],
  limit: ["team", "team", "Report the reached limit and reconcile active work."],
  review: ["team", "team", "Resolve the outstanding review or check."],
  work: ["team", "team", "Check progress and the next eligible action."],
};

// Only fixed strings and the board revision may cross a status boundary.
export function actionOwnership(s, t, decision = {}) {
  const status = (reason) => {
    const [kind, actor, next] = actions[reason];
    return { revision: s.revision, kind, actor, reason, next };
  };
  if (
    s.proposal?.status === "approved" &&
    !approvedAssignments(s).some((item) => item.id === t.id) &&
    !active(t.attempts.at(-1)) &&
    (t.state !== "accepted" || inspectionMismatch(s, t)) &&
    !inspectionDependents(s, t).length
  )
    return status("superseded");
  if (s.phase === "closed") return status("closed");
  if (["approval", "question"].includes(decision.reason)) return status(decision.reason);
  if (decision.reason === "verified") return status("verified");
  if (t.state === "waiting" && stated(t.question)) return status("question");
  if (s.phase !== "open") return status("suspended");
  if (t.assignment?.role === "evaluation" && s.tasks.some((other) =>
    [other.evaluation, other.continuation].some((q) => q?.task === t.id && q.status === "unavailable")))
    return status("blocker");
  const ready = t.assignment?.role === "evaluation"
    ? evaluationDependency(s, t)
    : t.deps.every((id) => dependencyAccepted(s, id));
  if (!ready) return status("dependency");
  const { reason } = decision;
  if (["starts", "deadline", "assignments"].includes(reason)) return status("limit");
  if (typeof reason === "string" && Object.hasOwn(actions, reason)) return status(reason);
  return status(t.state === "blocked" || t.hold ? "review" : "work");
}
