import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hash } from "./teamlead-v2/files.mjs";
import { apply, start } from "./teamlead-v2/policy.mjs";
import { claimLaunch, requestId } from "./teamlead-v2/controls.mjs";
import { decideProposal, propose } from "./teamlead-v2/proposal.mjs";
import {
  actionOwnership,
  continuationDecision,
  progressEvidence,
  resolvePolicy,
  startDecision,
  validatePolicy,
} from "./teamlead-v2/adaptive.mjs";

const session = "2026-01-01T00:00:00.000Z";
const now = Date.parse(session);
const deadline = "2026-01-02T00:00:00.000Z";
const base = "a".repeat(40);
const target = { providerInstanceId: "p", model: "fixture", options: {} };

function board(policy) {
  const tasks = ["a", "b"].map((id) => ({
    id,
    title: id,
    role: "implementation",
    scope: "parser",
    deps: [],
    host: "local",
    driverKind: "fixture",
    target,
    base,
  }));
  return {
    lead: "lead",
    environment: "local",
    project: "repo",
    goal: "Fix parser overnight",
    phase: "open",
    revision: 3,
    history: [{ at: session }],
    cap: 10,
    limit: 2,
    policy,
    proposal: { key: "plan", status: "approved", tasks, digest: hash(JSON.stringify(tasks)) },
    tasks: tasks.map((assignment) => ({
      assignment,
      id: assignment.id,
      title: assignment.title,
      deps: [],
      state: "planned",
      attempts: [],
      corrections: 0,
      checks: [],
      reviews: [],
    })),
  };
}

function event(s, id = "a", op = "reserve") {
  const { environment, project, lead, revision: rev } = s;
  return {
    op,
    id,
    key: "e" + rev,
    environment,
    project,
    lead,
    session,
    rev,
    proposal: s.proposal.key,
    base,
    target,
    attempt: s.tasks.find((t) => t.id === id).attempts.at(-1)?.key,
  };
}

function hold(s, id = "a") {
  const t = s.tasks.find((t) => t.id === id);
  const { key, proposal } = event(s, id);
  const a = {
    key,
    proposal,
    clientRequestId: requestId(s, key),
    state: "reserved",
    base,
    target,
    host: "local",
    driverKind: "fixture",
  };
  t.attempts.push(a);
  t.state = a.state;
  s.revision++;
  return a;
}

const restart = (s) => JSON.parse(JSON.stringify(s));

test("default has no inferred deadline, start or assignment limit, and no cost guarantee", () => {
  const s = board();
  const result = resolvePolicy(s, now);
  assert.deepEqual(result.policy, { mode: "adaptive", concurrency: "auto" });
  assert.equal(result.source, "default");
  assert.equal(result.scope, "session");
  assert.equal(result.cost, null);
  assert.equal(result.costLimitAvailable, false);
  assert.throws(() => validatePolicy({ maxCost: 0 }), /cost/i);
  for (const invalid of [
    null,
    [],
    { mode: "overnight" },
    { cap: 4 },
    { maxAssignments: 1.2 },
    { maxLaunches: -1 },
    { deadline: "2026-02-29T00:00:00Z" },
    { drainBy: "tomorrow" },
    { concurrency: 0 },
    { concurrency: 1.5 },
    { mode: "bounded" },
  ])
    assert.throws(() => validatePolicy(invalid));
  assert.throws(() => resolvePolicy(s), /time/);
});

test("only approved settings apply, and mode changes preserve caps and correction grants", () => {
  const s = board();
  s.budget = { limits: { maxLaunches: 0, deadline } };
  s.teamLimit = 4;
  s.tasks[0].allowance = 3;
  const initial = resolvePolicy(s, now);
  assert.equal(initial.source, "budget");
  assert.deepEqual(initial.policy, {
    mode: "bounded",
    concurrency: "auto",
    maxLaunches: 0,
    deadline,
  });
  for (const status of ["pending", "rejected"]) {
    const copy = restart(s);
    copy.proposal = { ...copy.proposal, status, policy: { mode: "adaptive" }, limits: {} };
    assert.deepEqual(resolvePolicy(copy, now), initial);
    assert.throws(() => startDecision(copy, event(copy), { now }), /approved/);
  }
  const previous = structuredClone(s);
  const edit = validatePolicy({ mode: "supervised", concurrency: 3 }, initial.policy);
  assert.equal(edit.maxLaunches, 0);
  assert.equal(edit.deadline, deadline);
  assert.equal(validatePolicy({ mode: "adaptive" }, edit).concurrency, 3);
  const released = validatePolicy({ maxLaunches: null }, edit);
  assert.equal(released.maxLaunches, undefined);
  assert.equal(released.deadline, deadline);
  assert.equal(resolvePolicy({ ...s, policy: released }, now).policy.maxLaunches, 0);
  assert.deepEqual(s, previous);
  s.policy = edit;
  assert.equal(startDecision(s, event(s), { now }).reason, "starts");
  assert.equal(resolvePolicy(restart(s), now).source, "approved");
  assert.equal(s.tasks[0].allowance, 3);
  assert.equal(s.teamLimit, 4);
});

test("reserve holds the last start, launch owns it, and retries still count on amendment", () => {
  const s = board({ mode: "bounded", maxLaunches: 1 });
  assert.ok(startDecision(s, event(s), { now }).allowed);
  const stale = event(s, "b");
  const a = hold(s);
  assert.throws(() => startDecision(s, stale, { now }), /revision/);
  assert.equal(startDecision(s, event(s, "b"), { now }).reason, "starts");
  const launch = event(s, "a", "launch");
  assert.ok(startDecision(s, launch, { now }).allowed);
  claimLaunch(s, s.tasks[0], a, launch, { target, driverKind: "fixture" }, () => {});
  s.history.push({ at: session, key: launch.key, payload: JSON.stringify(launch) });
  s.revision++;
  a.state = s.tasks[0].state = "failed";
  s.proposal.key = "amended";
  s.policy = validatePolicy({ mode: "adaptive" }, s.policy);
  const copy = restart(s);
  const summary = resolvePolicy(copy, now);
  assert.equal(summary.launchesUsed, 1);
  assert.equal(summary.launchesReserved, 0);
  assert.equal(startDecision(copy, event(copy), { now }).reason, "starts");
  copy.policy = validatePolicy({ maxLaunches: 2 }, copy.policy);
  assert.ok(startDecision(copy, event(copy), { now }).allowed);
});

test("distinct IDs count once across retries, unused reservations release only their own slot", () => {
  const s = board({ maxAssignments: 1 });
  const cancelled = hold(s);
  assert.equal(resolvePolicy(s, now).assignmentsReserved, 1);
  assert.equal(startDecision(s, event(s, "b"), { now }).reason, "assignments");
  cancelled.state = s.tasks[0].state = "cancelled";
  assert.ok(startDecision(s, event(s, "b"), { now }).allowed);
  delete cancelled.clientRequestId; // Older attempts cannot prove non-submission.
  assert.equal(resolvePolicy(s, now).launchesUsed, 1);
  assert.equal(startDecision(s, event(s, "b"), { now }).reason, "assignments");
  assert.ok(startDecision(s, event(s), { now }).allowed);
  hold(s);
  assert.equal(resolvePolicy(s, now).assignmentsUsed, 1);
  assert.equal(resolvePolicy(s, now).assignmentsReserved, 0);
  assert.ok(startDecision(s, event(s, "a", "launch"), { now }).allowed);
  s.policy = { maxAssignments: 0 };
  assert.equal(startDecision(s, event(s, "a", "launch"), { now }).reason, "assignments");
});

test("a start cutoff is exclusive even at claim, a drain target is advisory only", () => {
  const s = board({ deadline });
  const end = Date.parse(deadline);
  assert.ok(startDecision(s, event(s), { now: end - 1 }).allowed);
  assert.equal(startDecision(s, event(s), { now: end }).reason, "deadline");
  hold(s);
  const launch = event(s, "a", "launch");
  assert.equal(startDecision(s, launch, { now: end }).reason, "deadline");
  assert.equal(resolvePolicy(s, end).drainDue, false);
  s.policy = { drainBy: deadline };
  const before = structuredClone(s);
  assert.equal(resolvePolicy(s, end).drainDue, true);
  assert.match(resolvePolicy(s, end).drainNotice, /cancel.*shutdown/);
  assert.ok(startDecision(s, launch, { now: end }).allowed);
  assert.deepEqual(s, before);
});

test("supervision requires an exact trusted decision at claim and never launches by itself", () => {
  const s = board({ mode: "supervised" });
  assert.ok(startDecision(s, event(s), { now }).allowed);
  const a = hold(s);
  const launch = event(s, "a", "launch");
  const before = structuredClone(s);
  const pending = startDecision(s, launch, { now });
  assert.equal(pending.allowed, false);
  assert.equal(pending.reason, "consent");
  const consent = { ...pending.request, approved: true };
  assert.ok(startDecision(s, launch, { now, consent }).allowed);
  assert.deepEqual(s, before);
  for (const key of [
    "approved",
    "environment",
    "project",
    "lead",
    "session",
    "proposal",
    "proposalDigest",
    "policyDigest",
    "id",
    "attempt",
    "rev",
  ]) {
    const changed = { ...consent, [key]: key === "approved" ? false : "other" };
    assert.equal(startDecision(s, launch, { now, consent: changed }).allowed, false, key);
  }
  assert.equal(startDecision(s, { ...launch, consent }, { now }).allowed, false);
  const amended = restart(s);
  amended.policy.concurrency = 2;
  assert.equal(startDecision(amended, launch, { now, consent }).allowed, false);
  amended.revision++;
  assert.equal(
    startDecision(amended, event(amended, "a", "launch"), { now, consent }).allowed,
    false,
  );
  for (const phase of ["pause", "halt", "closed"])
    assert.throws(() => startDecision({ ...s, phase }, launch, { now, consent }), /suspended/);
  claimLaunch(s, s.tasks[0], a, launch, { target, driverKind: "fixture" }, () => {});
  assert.throws(() => startDecision(s, launch, { now, consent }), /reservation/);
  s.revision++;
  assert.throws(() => startDecision(s, launch, { now, consent }), /revision/);
});

test("no policy bypasses proposal, assignment, correction or session boundaries", () => {
  for (const policy of [undefined, { maxLaunches: 5 }, { mode: "supervised" }]) {
    const s = board(policy);
    const e = event(s);
    for (const change of [{ proposal: "other" }, { session: "wrong" }, { scope: "other" }])
      assert.throws(() => startDecision(s, { ...e, ...change }, { now }));
    const a = hold(s);
    claimLaunch(
      s,
      s.tasks[0],
      a,
      event(s, "a", "launch"),
      { target, driverKind: "fixture" },
      () => {},
    );
    s.revision++;
    a.state = "completed";
    s.tasks[0].state = "blocked";
    s.tasks[0].corrections = 2;
    assert.throws(() => startDecision(s, event(s), { now }), /orrection/);
    s.teamLimit = s.tasks[0].allowance = 3;
    assert.ok(startDecision(s, event(s), { now }).allowed);
  }
});

const plan = {
  id: "a",
  goal: "Parse nested arrays",
  impact: "Valid input is lost",
  strategy: "Trace token boundaries",
  expected: "Identify the first incorrect offset",
  verification: "Compare offsets with a known valid array",
  stop: "Stop at first divergence",
};

test("useful work survives history length, restart, new IDs, elapsed time and amendments", () => {
  for (const n of [0, 1, 2, 3, 4, 1000]) {
    const s = board();
    for (let i = 0; i < n; i++) {
      const a = hold(s);
      a.launch = "claim" + i;
      a.strategy = "Prior distinct approach " + i;
      a.state = s.tasks[0].state = "failed";
    }
    const amended = restart(s);
    amended.proposal.key = "revised";
    for (const candidate of [s, amended]) {
      for (const at of [now, now + 365 * 86400000]) {
        assert.ok(startDecision(candidate, event(candidate), { now: at }).allowed);
        assert.ok(continuationDecision(candidate, plan).allowed);
        assert.equal(actionOwnership(candidate, candidate.tasks[0]).actor, "team");
      }
      if (n) {
        const retry = { ...plan, strategy: "PRIOR distinct approach 0!" };
        assert.equal(continuationDecision(candidate, retry).reason, "repeat");
        assert.equal(
          continuationDecision(candidate, { ...retry, id: "replacement", scope: ["parser"] })
            .reason,
          "repeat",
        );
        assert.ok(
          continuationDecision(candidate, {
            ...retry,
            newEvidence: "New lexer trace shows a missing close token",
          }).allowed,
        );
      }
    }
  }
});

test("Remedy history and continuation receipts survive a renamed strategy and task", () => {
  const s = board();
  const a = hold(s);
  a.strategy = "Patch close token";
  a.launch = "claim";
  a.state = "completed";
  const t = s.tasks[0];
  t.state = "blocked";
  const correction = {
    cause: "Token index wraps",
    remedy: "Widen index",
    reproduction: "Array fails at offset 256",
    newEvidence: "Byte trace wraps to zero",
  };
  t.remedies = [{ attempt: a.key, ...correction }];
  const repeat = { ...plan, id: "b", correction: { ...correction, remedy: "WIDEN   index!" } };
  for (const newEvidence of [undefined, "unknown", correction.reproduction, correction.newEvidence])
    assert.equal(continuationDecision(s, { ...repeat, newEvidence }).allowed, false);
  assert.ok(
    continuationDecision(s, { ...repeat, newEvidence: "New ABI supports larger fields" }).allowed,
  );
  assert.ok(
    continuationDecision(s, {
      ...repeat,
      correction: { ...correction, remedy: "Chunk token stream" },
    }).allowed,
  );
  const prior = [{ ...plan, newEvidence: "Lexer recovered" }];
  assert.equal(
    continuationDecision(s, { ...plan, newEvidence: "lexer recovered." }, { prior }).reason,
    "repeat",
  );
  assert.ok(
    continuationDecision(s, { ...plan, newEvidence: "A new trace reports overflow" }, { prior })
      .allowed,
  );
});

function acceptResult(task, a, commit, resultRev) {
  a.commit = task.commit = commit;
  a.resultRev = resultRev;
  a.state = "completed";
  task.state = "accepted";
  const pin = { id: task.id, attempt: a.key, commit };
  task.checks.push({ ...pin, rev: resultRev + 1, pass: true, proof: "Fixture passed" });
  (task.decisions ??= []).push({ ...pin, op: "accept", rev: resultRev + 2, reason: "Verified" });
  return pin;
}

test("a proven remedy transfers to another file, a failed one survives a later success", () => {
  const s = board();
  const [order, invoice] = s.tasks;
  order.assignment.scope = "src/order.js";
  invoice.assignment.scope = "src/invoice.js";
  s.proposal.digest = hash(JSON.stringify(s.proposal.tasks));
  const correction = { cause: "Truncated cents", remedy: "Round to integer cents" };
  const candidate = { ...plan, id: invoice.id, correction };
  const a = hold(s);
  a.strategy = plan.strategy;
  const result = acceptResult(order, a, "c".repeat(40), 6);
  order.remedies = [{ attempt: a.key, ...correction }];
  order.reviews.push({ ...result, key: "verdict", reject: false });
  order.state = "accepted";
  assert.ok(continuationDecision(restart(s), candidate).allowed);
  const prior = [{ ...plan, ...result, scope: order.assignment.scope, correction }];
  assert.ok(continuationDecision(s, candidate, { prior }).allowed);

  order.reviews[0].reject = true;
  order.state = "blocked";
  assert.equal(continuationDecision(s, candidate).reason, "repeat");
  order.state = "stale";
  assert.equal(continuationDecision(s, candidate, { prior }).reason, "repeat");
  order.state = "blocked";
  const other = { ...correction, remedy: "Use a decimal type" };
  assert.ok(continuationDecision(s, { ...candidate, correction: other }).allowed);
  const next = hold(s);
  order.remedies.push({ attempt: next.key, ...other });
  assert.equal(continuationDecision(s, candidate).reason, "repeat");
  acceptResult(order, next, "d".repeat(40), 15);
  s.proposal.key = "amended";
  assert.equal(continuationDecision(restart(s), candidate).reason, "repeat");
  assert.ok(continuationDecision(s, { ...candidate, correction: other }).allowed);
});

function reviewPair() {
  const s = board();
  const [first, second] = s.tasks;
  const worker = structuredClone(first);
  worker.id = worker.assignment.id = "worker";
  const original = { key: "worker-first", base };
  worker.attempts.push(original);
  acceptResult(worker, original, "b".repeat(40), 5);
  for (const t of s.tasks) {
    t.deps = [worker.id];
    Object.assign(t.assignment, {
      role: "review",
      scope: "Review worker",
      deps: t.deps,
      target: { ...target, providerInstanceId: t.id },
    });
  }
  s.tasks.unshift(worker);
  s.proposal.tasks.unshift(worker.assignment);
  s.proposal.digest = hash(JSON.stringify(s.proposal.tasks));
  const a = hold(s);
  a.target = first.assignment.target;
  a.strategy = plan.strategy;
  const candidate = { ...plan, id: second.id };
  const prior = [{ ...plan, attempt: a.key, scope: first.assignment.scope }];
  return { s, worker, first, second, a, candidate, prior };
}

test("a second approved review can use the same method before and after the first verdict", () => {
  const { s, worker, first, a, candidate, prior } = reviewPair();
  assert.ok(continuationDecision(s, candidate).allowed);
  assert.ok(continuationDecision(s, candidate, { prior }).allowed);
  a.state = first.state = "running";
  assert.ok(continuationDecision(s, candidate, { prior }).allowed);
  a.state = first.state = "completed";
  a.commit = first.commit = worker.commit;
  assert.ok(continuationDecision(s, candidate).allowed);
  worker.reviews.push({ reviewerAttempt: a.key, commit: worker.commit, reject: false });
  assert.ok(continuationDecision(restart(s), candidate, { prior }).allowed);
  assert.equal(continuationDecision(s, plan).reason, "repeat");
  const unapproved = { ...candidate, id: "new", scope: "Review worker" };
  assert.equal(continuationDecision(s, unapproved).reason, "repeat");
  const pending = restart(s);
  pending.proposal.status = "pending";
  assert.equal(continuationDecision(pending, candidate).reason, "repeat");
  for (const state of ["failed", "blocked"]) {
    first.state = state;
    a.state = state === "failed" ? state : "completed";
    assert.equal(continuationDecision(s, candidate).reason, "repeat");
  }
});

function correctedReview() {
  const pair = reviewPair();
  const { worker, first, a, prior } = pair;
  a.state = "completed";
  a.resultRev = 10;
  a.reviewedResult = 5;
  a.childThreadId = "reviewer";
  a.commit = first.commit = prior[0].commit = worker.commit;
  first.pins = { [worker.id]: worker.commit };
  first.state = "stale";
  first.stale = true;
  worker.reviews.push({
    key: "verdict",
    id: worker.id,
    attempt: worker.attempts[0].key,
    rev: 11,
    reviewer: a.childThreadId,
    reviewerAttempt: a.key,
    commit: worker.commit,
    reject: true,
  });
  const replacement = { key: "worker-second", base };
  worker.attempts.push(replacement);
  acceptResult(worker, replacement, "c".repeat(40), 14);
  return pair;
}

function assertSecondReview({ s, candidate, prior }, allowed) {
  for (const context of [{}, { prior }]) {
    assert.deepEqual(
      continuationDecision(restart(s), candidate, context),
      allowed ? { allowed: true } : { allowed: false, reason: "repeat" },
    );
    const other = { ...candidate, strategy: "Inspect the syntax tree" };
    assert.ok(continuationDecision(s, other, context).allowed);
  }
  assert.equal(continuationDecision(s, plan).reason, "repeat");
}

function recheckingReview() {
  const pair = correctedReview();
  const { s, first, worker } = pair;
  const recheck = hold(s, first.id);
  recheck.strategy = "Check offsets by hand";
  first.pins[worker.id] = worker.commit;
  delete first.commit;
  return { ...pair, recheck };
}

test("a new reservation and verdict do not erase the earlier review of the old pin", () => {
  const pair = recheckingReview();
  const { s, first, worker, recheck, candidate, prior } = pair;
  assertSecondReview(pair, true);
  first.state = recheck.state = "unknown";
  assertSecondReview(pair, true);
  first.state = recheck.state = "completed";
  first.commit = recheck.commit = worker.commit;
  recheck.childThreadId = "recheck";
  assertSecondReview(pair, true);
  worker.reviews.push({
    reviewer: recheck.childThreadId,
    reviewerAttempt: recheck.key,
    commit: worker.commit,
    reject: false,
  });
  assertSecondReview(pair, true);
  for (const change of [
    { attempt: "missing" },
    { commit: worker.commit },
    { attempt: recheck.key },
    { attempt: recheck.key, commit: worker.commit },
  ]) {
    const unrelated = { ...prior[0], ...change };
    assert.equal(continuationDecision(s, candidate, { prior: [unrelated] }).reason, "repeat");
  }
  worker.reviews.shift();
  assertSecondReview(pair, false);
});

test("failed runs and reviewer checks stay attached to their original attempt", () => {
  for (const change of [
    ({ a }) => (a.state = "failed"),
    ({ a }) => (a.state = "cancelled"),
    ({ a, first }) =>
      first.checks.push({ id: first.id, attempt: a.key, commit: a.commit, rev: 12, pass: false }),
    ({ a, first }) =>
      (first.unavailableChecks = [{ id: first.id, attempt: a.key, commit: a.commit, rev: 12 }]),
    ({ a, worker }) => (a.resultRev = worker.reviews[0].rev = 11),
    ({ worker }) => (worker.reviews[0].reviewer = "another child"),
    ({ first }) => (first.assignment.deps = first.deps = ["other"]),
    ({ worker }) => (worker.state = "blocked"),
  ]) {
    const pair = recheckingReview();
    change(pair);
    assertSecondReview(pair, false);
  }
});

test("only withdrawal of the matching rejection and reacceptance allow the unchanged pin", () => {
  const pair = correctedReview();
  const { worker, a } = pair;
  worker.attempts.pop();
  worker.commit = a.commit;
  worker.decisions.push({ ...worker.decisions[0], rev: 19 });
  worker.resolved = ["unrelated"];
  assertSecondReview(pair, false);
  worker.resolved = [worker.reviews[0].key];
  worker.state = "blocked";
  assertSecondReview(pair, false);
  worker.state = "accepted";
  assertSecondReview(pair, true);
  worker.reviews[0].reject = false;
  assertSecondReview(pair, false);
});

test("a clarification on the old result counts only after a different result is accepted", () => {
  const pair = correctedReview();
  const { worker, a } = pair;
  const request = {
    ...worker.reviews.pop(),
    reject: false,
    reviewEvidence: {
      version: 1,
      verdict: "clarify",
      items: [{ id: "offset", disposition: "needs-evidence", reason: "Missing failing offset" }],
      checksNotRun: [],
    },
  };
  worker.clarifications = [request];
  const corrected = worker.commit;
  worker.commit = a.commit;
  assertSecondReview(pair, false);
  worker.commit = corrected;
  worker.state = "completed";
  assertSecondReview(pair, false);
  worker.state = "accepted";
  assertSecondReview(pair, true);
  request.reviewerAttempt = "unrelated";
  assertSecondReview(pair, false);
});

test("an approved reviewer can repeat a recorded review on a corrected, accepted dependency", () => {
  const { s, first, second, candidate, prior } = correctedReview();
  function checkReview(next) {
    assert.ok(continuationDecision(restart(s), next).allowed);
    assert.ok(continuationDecision(restart(s), next, { prior }).allowed);
    assert.equal(continuationDecision(s, plan).reason, "repeat");
    const earlier = [{ ...prior[0], attempt: "failed" }];
    assert.equal(continuationDecision(s, next, { prior: earlier }).reason, "repeat");
    assert.equal(continuationDecision(s, next, { capacity: { allowed: false } }).reason, "capacity");
  }
  checkReview(candidate);
  const replacement = {
    ...second.assignment,
    id: "replacement",
    repository: "core",
    branch: "main",
    checks: "test",
    why: "Review correction",
  };
  const next = { ...candidate, id: replacement.id, scope: replacement.scope };
  propose(s, { key: "amended", tasks: [replacement] });
  assert.equal(continuationDecision(s, next).reason, "repeat");
  decideProposal(s, { op: "approve", key: "yes", proposal: "amended", reason: "Owner confirmed" });
  checkReview(next);
  first.attempts.unshift({ key: "failed", state: "failed", strategy: plan.strategy });
  assert.equal(continuationDecision(s, next).reason, "repeat");
});

test("a stale review alone cannot clear a repeat hold under another ID", () => {
  for (const change of [
    ({ worker, first }) => (worker.commit = first.commit),
    ({ worker }) => (worker.state = "completed"),
    ({ worker }) => (worker.reviews.length = 0),
    ({ worker }) => (worker.reviews[0].reviewerAttempt = "other"),
    ({ worker }) => (worker.reviews[0].reviewer = "other"),
    ({ worker }) => (worker.reviews[0].commit = base),
    ({ first }) => (first.pins.worker = base),
    ({ a }) => (a.state = "failed"),
    ({ a, first }) =>
      first.checks.push({ id: first.id, attempt: a.key, commit: a.commit, rev: 12, pass: false }),
    ({ first }) => first.reviews.push({ commit: first.commit, reject: true }),
    ({ s }) => (s.proposal.status = "pending"),
    ({ second }) => (second.assignment.deps = second.deps = []),
  ]) {
    const pair = correctedReview();
    change(pair);
    assert.equal(continuationDecision(pair.s, pair.candidate).reason, "repeat", String(change));
  }
});

test("a receipt's goal matches only when more specific scopes are unavailable or equivalent", () => {
  const s = board();
  const prior = [{ ...plan, id: "old", scope: "src/order.js" }];
  s.tasks[0].assignment.scope = "src/invoice.js";
  assert.ok(continuationDecision(s, plan, { prior }).allowed);
  for (const scope of ["./src/order.js", undefined]) {
    const replacement = { ...plan, id: "new", scope };
    assert.equal(continuationDecision(s, replacement, { prior }).reason, "repeat");
  }
});

test("assess progress before work, stop on verification or a concrete blocker, wait for known prerequisites", () => {
  const s = board();
  for (const key of ["goal", "impact", "strategy", "expected", "verification", "stop"]) {
    for (const value of [null, "", "TBD", "???"])
      assert.equal(continuationDecision(s, { ...plan, [key]: value }).reason, "evidence");
  }
  for (const [context, reason] of [
    [{ blocker: "No available build for this target" }, "blocker"],
    [{ dependency: true }, "dependency"],
    [{ capacity: { allowed: false } }, "capacity"],
    [{ ownerQuestion: "Which target is authorized?" }, "question"],
  ])
    assert.deepEqual(continuationDecision(s, plan, context), { allowed: false, reason });
  for (const phase of ["pause", "halt", "closed"])
    assert.equal(continuationDecision({ ...s, phase }, plan).allowed, false);
});

test("safe status excludes ordinary blockers, dependency waits, capacity and superseded work from owner totals", () => {
  const s = board();
  const secret = "private wording, path and model";
  const [old, waiting] = s.tasks;
  old.state = "blocked";
  old.question = secret;
  waiting.state = "waiting";
  waiting.question = secret;
  assert.equal(actionOwnership(s, old).actor, "team");
  assert.equal(actionOwnership(s, old, { reason: "dependency" }).kind, "dependency");
  assert.equal(actionOwnership(s, old, { reason: "capacity" }).kind, "capacity");
  assert.equal(actionOwnership(s, old, { reason: secret }).actor, "team");
  s.proposal.tasks = [waiting.assignment];
  const reported = s.tasks.map((task) => actionOwnership(s, task));
  assert.deepEqual(
    reported.map((r) => r.kind),
    ["superseded", "owner"],
  );
  assert.equal(reported.filter((r) => r.actor === "owner").length, 1);
  assert.equal(reported[1].reason, "question");
  assert.ok(reported.every((r) => r.next && r.revision === s.revision));
  assert.ok(!JSON.stringify(reported).includes(secret));
  assert.deepEqual(
    reported,
    restart(s).tasks.map((task) => actionOwnership(restart(s), task)),
  );
  waiting.question = null;
  assert.equal(actionOwnership(s, waiting).actor, "team");
});

test("rechecking a reserved correction at launch does not compare it with itself", () => {
  const s = board();
  const a = hold(s);
  const correction = { cause: "Incorrect index", remedy: "Switch to byte offsets" };
  a.continuation = { ...plan, correction };
  s.tasks[0].remedies = [{ attempt: a.key, ...correction }];
  assert.ok(continuationDecision(s, a.continuation).allowed);
  a.state = "completed";
  s.tasks[0].state = "blocked";
  assert.equal(continuationDecision(s, a.continuation).reason, "repeat");
  s.phase = "closed";
  assert.equal(actionOwnership(s, s.tasks[0]).reason, "closed");
});

test("a changed file scope permits useful work while equivalent paths keep the hold", () => {
  const s = board();
  const t = s.tasks[0];
  const a = hold(s);
  a.strategy = "Add missing rows";
  a.state = "completed";
  t.state = "blocked";
  t.assignment.scope = "src/order-items.js";
  const replacement = { ...plan, id: "new", strategy: "add missing rows." };
  for (const scope of ["src/order/items.js", "src/order_items.js", "src/orders.js"])
    assert.ok(continuationDecision(s, { ...replacement, scope }).allowed, scope);
  for (const scope of ["src/order-items.js", ["src/order-items.js"], "`./src/order-items.js`."])
    assert.equal(continuationDecision(s, { ...replacement, scope }).reason, "repeat");
});

test("verification binds to an accepted attempt, SHA, check and result revision", () => {
  const s = board();
  const t = s.tasks[0];
  const a = hold(s);
  a.strategy = "Check parser offsets";
  const pin = acceptResult(t, a, "c".repeat(40), 5);
  const verified = progressEvidence(s, t.id);
  assert.equal(verified.changed, true);
  assert.equal(verified.verified, true);
  assert.equal(continuationDecision(s, plan, { verified }).reason, "verified");
  for (const stale of [
    "tests passed", { ...verified, id: "other" }, { ...verified, attempt: "old" },
    { ...verified, commit: base }, { ...verified, resultRev: 4 }, { ...verified, acceptedRev: 2 },
  ]) assert.ok(continuationDecision(s, plan, { verified: stale }).allowed);

  for (const change of [
    (t) => t.decisions.length = 0,
    (t) => t.decisions[0].attempt = "other",
    (t) => t.checks[0].rev = 4,
    (t) => t.checks[0].proof = "not checked",
    (t) => t.checks[0].attempt = "old",
    (t) => t.checks.push({ ...pin, rev: 9, pass: false, proof: "Regression" }),
    (t) => t.unavailableChecks = [{ ...pin, rev: 9 }],
    (t) => t.hold = true,
    (t) => t.stale = true,
    (t) => t.attempts[0].identityMismatch = true,
    (t) => t.attempts[0].state = "failed",
  ]) {
    const modified = restart(s);
    change(modified.tasks[0]);
    assert.equal(progressEvidence(modified, t.id).verified, false, String(change));
  }
  // An in-place change back to the old SHA still needs new proof.
  a.resultRev = 10;
  assert.equal(progressEvidence(s, t.id).verified, false);
  acceptResult(t, a, a.commit, 10);
  assert.equal(progressEvidence(s, t.id).verified, true);
  assert.ok(continuationDecision(s, plan, { verified }).allowed);
  const retry = hold(s);
  acceptResult(t, retry, a.commit, 13);
  assert.equal(progressEvidence(s, t.id).changed, false);
  assert.ok(continuationDecision(s, plan, { verified }).allowed);
});

test("a transient worker failure or another withdrawal releases a completed review on the same SHA", () => {
  for (const cause of ["check", "withdrawal"]) {
    const pair = correctedReview();
    const { worker, first, a, prior, s, candidate } = pair;
    worker.attempts.pop();
    worker.commit = a.commit;
    worker.reviews = [];
    const pin = { id: worker.id, attempt: worker.attempts[0].key, commit: worker.commit };
    if (cause === "check") {
      worker.checks.push({ ...pin, rev: 11, pass: false, proof: "Temporary loss" });
    } else {
      worker.reviews.push({ ...pin, key: "other", reviewerAttempt: "other", rev: 11, reject: true });
      worker.resolved = ["other"];
    }
    worker.checks.push({ ...pin, rev: 12, pass: true, proof: "Recovered" });
    assertSecondReview(pair, false);
    worker.decisions.push({ ...worker.decisions[0], rev: 13 });
    assertSecondReview(pair, true);
    for (const change of [
      { attempt: undefined }, { attempt: "missing" }, { commit: base },
      { resultRev: 9 }, { session: "other" }, { proposal: "other" },
    ]) {
      const receipt = { ...prior[0], ...change };
      assert.equal(continuationDecision(s, candidate, { prior: [receipt] }).reason, "repeat");
    }
    a.reviewedResult++;
    assertSecondReview(pair, false);
    a.reviewedResult--;
    first.checks.push({ id: first.id, attempt: a.key, commit: a.commit, rev: 12, pass: false });
    assertSecondReview(pair, false);
  }
});

test("a new attempt returning the inspected SHA needs both verified results and the exact receipt", () => {
  const pair = correctedReview();
  const { s, worker, a, prior, candidate } = pair;
  worker.reviews = [];
  const current = worker.attempts.at(-1);
  current.commit = worker.commit = worker.checks.at(-1).commit = worker.decisions.at(-1).commit = a.commit;
  assertSecondReview(pair, true);
  for (const change of [
    { attempt: "another" }, { commit: base }, { resultRev: current.resultRev },
    { reviewer: "another-child" }, { reviewedResult: current.resultRev },
    { session: "other" }, { proposal: "other" },
  ]) {
    const receipt = { ...prior[0], ...change };
    assert.equal(continuationDecision(s, candidate, { prior: [receipt] }).reason, "repeat");
  }
  for (const corrupt of [
    (w) => (w.attempts[0].commit = base),
    (w) => w.attempts[0].resultRev++,
    (w) => (w.attempts[0].identityMismatch = true),
    (w) => (w.checks[0].pass = false),
    (w) => (w.checks[0].attempt = current.key),
    (w) => (w.decisions[0].rev = a.resultRev),
    (w) => w.decisions.shift(),
    (w) => w.decisions.pop(),
    (w) => w.checks.pop(),
  ]) {
    const copy = restart(s);
    corrupt(copy.tasks.find((t) => t.id === worker.id));
    assertSecondReview({ ...pair, s: copy }, false);
  }
});

test("a new remedy can use the same diagnostic method, a new label cannot recycle a remedy", () => {
  const s = board();
  const t = s.tasks[0];
  const a = hold(s);
  a.strategy = plan.strategy;
  a.state = "completed";
  t.state = "blocked";
  const correction = { cause: "Wrapping index", remedy: "Truncate input" };
  t.remedies = [{ attempt: a.key, ...correction }];
  const distinct = { ...plan, correction: { ...correction, remedy: "Use a wider index" } };
  assert.ok(continuationDecision(restart(s), distinct).allowed);
  const renamed = { ...plan, strategy: "Rework scanner", correction };
  assert.equal(continuationDecision(s, renamed).reason, "repeat");
  const prior = [{ ...renamed, actual: "Index overflow at token 255" }];
  const repeated = { ...renamed, newEvidence: "INDEX overflow at token 255!" };
  assert.equal(continuationDecision(s, repeated, { prior }).reason, "repeat");
  assert.ok(continuationDecision(s, { ...renamed, newEvidence: "New compact token format" }, { prior }).allowed);
  t.assignment.repository = "one";
  s.tasks[1].assignment.repository = "two";
  assert.ok(continuationDecision(s, { ...plan, id: "b" }).allowed);
});

test("lead integrations do not consume launch or child assignment allowances", () => {
  const s = board({ maxLaunches: 1, maxAssignments: 1 });
  s.tasks[0].assignment.leadIntegration = true;
  s.tasks[0].attempts.push({ key: "integration", lead: s.lead, state: "completed" });
  const usage = resolvePolicy(s, now);
  assert.equal(usage.assignmentsUsed, 0);
  assert.equal(usage.launchesUsed, 0);
  assert.equal(validatePolicy({ concurrency: 64 }).concurrency, 64);
});

test("CLI reacceptance after a transient failure permits a replacement on the unchanged SHA", (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tl-reaccept-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("./teamlead-v2/tl.mjs", import.meta.url));
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, T3CODE_THREAD_ID: "lead",
    GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "",
  };
  const run = (file, args, input) => execFileSync(file, args, {
    cwd, env, input: JSON.stringify(input), encoding: "utf8", stdio: "pipe",
  }).trim();
  run("git", ["init", "--template=", "-q", "-b", "main"]);
  run("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit", "--allow-empty", "-qm", "base", "-m", "Co-Authored-By: Codex/gpt-6.3-astra"]);
  const head = run("git", ["rev-parse", "HEAD"]);
  const show = () => JSON.parse(run(process.execPath, [cli, "show"]));
  const drivers = ["author", "reader", "evaluator"];
  const catalog = { providers: drivers.map((driverKind) => ({
    providerInstanceId: driverKind, driverKind, canRunChildTask: true, models: [{ id: "m" }],
  })) };
  const tasks = ["U", "W", "R", "S", "ER", "ES"].map((id) => {
    const position = ["U", "W"].includes(id) ? 0 : id.startsWith("E") ? 2 : 1;
    return {
      id, title: id, role: ["implementation", "review", "evaluation"][position],
      deps: position === 0 ? (id === "W" ? ["U"] : []) : [position === 1 ? "W" : id.slice(1)],
      repository: cwd, branch: "main", base: head, scope: "code", checks: "test", why: "fit",
      target: { providerInstanceId: drivers[position], model: "m", options: {} },
      ...(position === 0 && { writePaths: [id] }),
    };
  });
  let rev = 0, session;
  const send = (op, fields) => {
    const key = "k" + rev;
    const response = JSON.parse(run(process.execPath, [cli, "event"], {
      op, key, rev, lead: "lead", environment: "local", project: cwd, session, ...fields,
    }));
    rev = response.revision;
    return { key, ...response };
  };
  send("init", { goal: "Repair parser" });
  session = show().history[0].at;
  const proposal = send("propose", { catalog, tasks }).key;
  send("approve", { proposal, reason: "fixture" });
  const execute = (id) => {
    const { target } = tasks.find((task) => task.id === id);
    const attempt = send("reserve", {
      id, proposal, base: head, catalog, target, strategy: plan.strategy, why: "fit",
    }).key;
    const { clientRequestId } = send("launch", { id, proposal, attempt, catalog });
    const pin = { id, attempt, commit: head };
    send("reconcile", {
      ...pin, source: "wake", clientRequestId, executedModel: "m", result: "inspected",
      native: {
        taskId: id + "-task", childThreadId: id + "-child", status: "completed",
        workState: "result_available", hasPendingChildRuns: false,
      },
    });
    return pin;
  };
  const accept = (work) => {
    send("check", { ...work, pass: true, proof: "fixture passed" });
    send("accept", { ...work, reason: "verified" });
  };
  const upstream = execute("U");
  accept(upstream);
  const work = execute("W");
  accept(work);
  const original = execute("R");
  const candidate = { ...plan, id: "S" };
  const prior = [{ ...plan, ...original }];
  for (const failed of [upstream, work]) {
    send("check", { ...failed, pass: false, proof: "temporary outage" });
    if (failed === upstream) accept(upstream);
    assert.equal(continuationDecision(show(), candidate, { prior }).reason, "repeat");
    accept(work);
    const saved = show();
    assert.equal(saved.tasks.find((task) => task.id === "R").state, "stale");
    assert.ok(continuationDecision(saved, candidate).allowed);
    assert.ok(continuationDecision(saved, candidate, { prior }).allowed);
  }
  assert.equal(execute("S").commit, original.commit);
});

function evaluationBoard({ unrelated = false } = {}) {
  const binding = { lead: "lead", project: "fixture", environment: "local" };
  const s = start({ ...binding, goal: plan.goal });
  // Replay the original pre-upgrade policy contract.
  delete s.runProtocol;
  const catalog = { providers: ["author", "reader", "evaluator"].map((driverKind) => ({
    driverKind, providerInstanceId: driverKind, canRunChildTask: true, models: [{ id: "fixture" }],
  })) };
  const get = (id) => s.tasks.find((task) => task.id === id);
  const send = (op, fields) => {
    const e = { ...binding, op, key: "k" + s.revision, rev: s.revision, ...fields };
    if (s.revision) e.session = s.history[0].at;
    apply(s, e, { catalog, verifyBase: () => {} });
    return e.key;
  };
  const spec = (id, role, providerInstanceId, deps = []) => ({
    id, title: id, role, deps, scope: "src/parser.js", checks: "test", why: "fit",
    repository: "/fixture", branch: "main", base, target: { ...target, providerInstanceId },
    ...(role === "implementation" && { writePaths: [id] }),
  });
  send("init");
  const proposal = send("propose", { tasks: [
    spec("W", "implementation", "author"), spec("U", "implementation", "author"),
    spec("R", "review", "reader", ["W"]), spec("S", "review", "reader", [unrelated ? "U" : "W"]),
    spec("ER", "evaluation", "evaluator", ["R"]), spec("ES", "evaluation", "evaluator", ["S"]),
  ] });
  send("approve", { proposal, reason: "approved" });
  const reserve = (id, strategy = plan.strategy) => send("reserve", {
    id, proposal, base, strategy, target: get(id).assignment.target, why: "fit",
    attempt: get(id).attempts.at(-1)?.key,
  });
  const run = (id, commit, result = "done") => {
    const attempt = reserve(id);
    send("launch", { id, attempt, proposal });
    send("reconcile", {
      id, attempt, commit, result, executedModel: target.model, source: "wake",
      clientRequestId: get(id).attempts.at(-1).clientRequestId,
      native: { taskId: id + "-task", childThreadId: id + "-thread", status: "completed",
        workState: "result_available", hasPendingChildRuns: false },
    });
    return { id, attempt, commit };
  };
  const accept = (pin) => {
    send("check", { ...pin, pass: true, proof: "tested" });
    send("accept", { ...pin, reason: "verified" });
  };
  const report = (id, pin, items = [], verdict = "approve") => {
    const reviewerAttempt = get(id).attempts.at(-1)?.key ?? run(id, pin.commit).attempt;
    send("review", {
      ...pin, reviewer: id + "-thread", reviewerAttempt, proof: "inspected " + s.revision,
      reject: verdict === "block", findings: items.filter((i) => i.disposition === "blocker").map((i) => i.id),
      reviewEvidence: { version: 1, verdict, items, checksNotRun: [] },
    });
    return get(id).evaluation;
  };
  const work = run("W", base);
  accept(work);
  return { s, get, send, run, reserve, accept, report, work };
}

function evaluationTeam({ unrelated = false, invalid = false } = {}) {
  const f = evaluationBoard({ unrelated });
  const { review, commit, reviewerAttempt, evidenceDigest } = f.report("R", f.work);
  const prior = f.run("ER", commit, invalid ? "invalid" : JSON.stringify({
    review, commit, reviewerAttempt, evidenceDigest, priorities: [], proof: "checked logs",
  }));
  assert.equal(f.get("R").evaluation.status, invalid ? "unavailable" : "complete");
  return { ...f, receipt: { ...plan, ...prior, review, reviewerAttempt, evidenceDigest } };
}

test("each queued verdict exposes evaluation work, team holds and supervised owner consent", () => {
  for (const [verdict, items] of [
    ["approve", []],
    ["clarify", [{ id: "offset", disposition: "needs-evidence", reason: "Missing offset" }]],
    ["block", [{
      id: "offset", disposition: "blocker", actor: "user", entryPoint: "parser", source: "input",
      steps: ["Parse 256 tokens"], impact: "Input lost", expected: "256 tokens", observed: "0 tokens",
      method: "controlled", runs: 1, failures: 1, control: "255 tokens pass", evidence: ["parser.log"],
    }]],
  ]) {
    const f = evaluationBoard();
    const { s } = f;
    const task = f.get("ER");
    f.report("R", f.work, items, verdict);
    assert.equal(f.get("R").state, verdict === "block" ? "stale" : "completed");
    assert.equal(f.get("R").attempts.at(-1).state, "completed");
    assert.equal(actionOwnership(s, task).reason, "work", verdict);
    for (const reason of ["capacity", "blocker", "repeat", "starts", "deadline", "assignments"]) {
      const owner = actionOwnership(s, task, { reason });
      assert.equal(owner.actor, "team");
      assert.equal(owner.reason, ["starts", "deadline", "assignments"].includes(reason) ? "limit" : reason);
    }
    const attempt = f.reserve("ER");
    const copy = restart(s);
    copy.policy = validatePolicy({ mode: "supervised" });
    const decision = startDecision(copy, {
      ...event(copy, "ER", "launch"), session: copy.history[0].at,
    }, { now });
    assert.equal(decision.reason, "consent");
    const owner = actionOwnership(copy, copy.tasks.find((t) => t.id === "ER"), decision);
    assert.deepEqual([owner.actor, owner.reason], ["owner", "consent"]);
    f.send("launch", { id: "ER", attempt, proposal: s.proposal.key });
    assert.equal(actionOwnership(s, task).reason, "work");
    f.send("reconcile", {
      id: "ER", attempt, clientRequestId: task.attempts.at(-1).clientRequestId, source: "wake",
      native: { taskId: "in-flight", childThreadId: "evaluator", status: "running" },
    });
    assert.equal(task.state, "running");
    assert.equal(actionOwnership(s, task).reason, "work");
    const digest = task.attempts.at(-1).evidenceDigest;
    task.attempts.at(-1).evidenceDigest = "changed";
    assert.equal(actionOwnership(s, task).reason, "dependency");
    task.attempts.at(-1).evidenceDigest = digest;
    f.send("pause", { reason: "Stop starts" });
    assert.equal(actionOwnership(s, task, decision).reason, "suspended");
  }
});

test("review acceptance cannot substitute for a current evaluation report", () => {
  const f = evaluationBoard();
  const task = f.get("ER");
  const reason = () => actionOwnership(f.s, task, { reason: "consent" }).reason;
  f.accept(f.run("R", base));
  assert.equal(reason(), "dependency");
  const q = f.report("R", f.work);
  assert.equal(reason(), "consent");
  const { review, reviewerAttempt, commit } = q;
  const pin = { id: "R", review, reviewerAttempt, commit, reason: "provider outage" };
  f.send("evaluation-unavailable", pin);
  assert.equal(reason(), "blocker");
  f.send("retry-evaluation", pin);
  f.reserve("ER");
  assert.equal(reason(), "consent");
  for (const [object, key] of [
    [q, "task"], [q, "evaluatorAttempt"], [q, "reviewerAttempt"], [q, "commit"],
    [task.attempts.at(-1), "evidenceDigest"], [task.pins, "R"], [f.get("W").reviews[0], "proof"],
  ]) {
    const saved = object[key];
    object[key] = "wrong";
    assert.equal(reason(), "dependency", key);
    object[key] = saved;
  }
});

test("completed evaluations retain their verified report dependency until it changes", () => {
  const f = evaluationTeam();
  const task = f.get("ER");
  assert.equal(actionOwnership(f.s, task).reason, "work");
  assert.equal(actionOwnership(f.s, task, { reason: "verified" }).actor, "none");
  const result = task.attempts.at(-1).result;
  task.attempts.at(-1).result = "invalid";
  assert.equal(actionOwnership(f.s, task).reason, "dependency");
  task.attempts.at(-1).result = result;
  f.report("S", f.work);
  assert.equal(actionOwnership(f.s, task).reason, "work");
  f.get("W").reviews[0].proof = "changed";
  assert.equal(actionOwnership(f.s, task).reason, "dependency");
  const bad = evaluationTeam({ invalid: true });
  assert.equal(actionOwnership(bad.s, bad.get("ER")).reason, "blocker");
});

test("failed evaluations hold retries on the same work but not unrelated implementations", () => {
  for (const outcome of ["invalid", "failed", "cancelled"]) {
    for (const unrelated of [false, true]) {
      const f = evaluationBoard({ unrelated });
      const { review, reviewerAttempt, commit, evidenceDigest } = f.report("R", f.work);
      const id = "ER";
      const attempt = f.reserve(id);
      if (outcome === "cancelled") {
        f.send("observe", { id, attempt, state: "cancelled", reason: "unused" });
      } else {
        f.send("launch", { id, attempt, proposal: f.s.proposal.key });
        f.send("reconcile", {
          id, attempt, commit, result: "invalid", source: "wake", executedModel: target.model,
          clientRequestId: f.get(id).attempts.at(-1).clientRequestId,
          native: { taskId: "first", childThreadId: "first-child",
            status: outcome === "failed" ? "failed" : "completed",
            workState: "result_available", hasPendingChildRuns: false },
        });
      }
      assert.equal(f.get("R").evaluation.status, "unavailable");
      const prior = [{ ...plan, id, attempt, review, reviewerAttempt, commit, evidenceDigest }];
      f.send("retry-evaluation", { id: "R", review, reviewerAttempt, commit, reason: "retry" });
      const retry = continuationDecision(f.s, { ...plan, id }, { prior });
      assert.equal(retry.reason, "repeat");
      assert.equal(actionOwnership(f.s, f.get(id), retry).reason, "repeat");
      const next = unrelated ? f.run("U", base) : f.work;
      if (unrelated) f.accept(next);
      const q = f.report("S", next);
      const decide = () => continuationDecision(restart(f.s), { ...plan, id: "ES" }, { prior });
      if (!unrelated) {
        assert.equal(decide().reason, "repeat");
        continue;
      }
      assert.ok(decide().allowed, outcome);
      f.reserve("ES");
      assert.ok(decide().allowed, outcome);
      q.evidenceDigest = evidenceDigest;
      assert.equal(decide().reason, "repeat");
    }
  }
});

test("a verified evaluation does not block a second, replacement or unrelated report", () => {
  for (const kind of ["second", "replacement", "unrelated"]) {
    const f = evaluationTeam({ unrelated: kind === "unrelated" });
    let pin = f.work;
    if (kind === "replacement") {
      f.send("check", { ...pin, pass: false, proof: "failed fixture" });
      const commit = "b".repeat(40);
      f.send("change", { ...pin, commit, correction: {
        baseline: pin.commit, findings: [], cause: "overflow", remedy: "widen counter",
        reproduction: "256 wraps", control: "255 succeeds",
      } });
      pin = { ...pin, commit };
      f.accept(pin);
    }
    if (kind === "unrelated") {
      pin = f.run("U", base);
      f.accept(pin);
    }
    const next = f.report("S", pin);
    assert.notEqual(next.evidenceDigest, f.receipt.evidenceDigest);
    const decide = () => continuationDecision(restart(f.s), { ...plan, id: "ES" }, { prior: [f.receipt] });
    assert.deepEqual(decide(), { allowed: true }, kind);
    f.reserve("ES");
    assert.deepEqual(decide(), { allowed: true }, kind);
    next.evidenceDigest = f.receipt.evidenceDigest;
    assert.equal(decide().reason, "repeat");
  }
});

test("one evaluator can assess a new verdict on the same reviewer attempt and SHA", () => {
  const f = evaluationTeam();
  const candidate = { ...plan, id: "ER" };
  const decide = (receipt = f.receipt) =>
    continuationDecision(restart(f.s), candidate, { prior: [receipt] });
  assert.equal(decide().reason, "repeat");
  const next = f.report("R", f.work, [{ id: "note", disposition: "observation", reason: "extra fixture" }]);
  assert.equal(next.reviewerAttempt, f.receipt.reviewerAttempt);
  assert.notEqual(next.evidenceDigest, f.receipt.evidenceDigest);
  assert.deepEqual(decide(), { allowed: true });
  assert.equal(continuationDecision(f.s, { ...candidate, evidenceDigest: f.receipt.evidenceDigest }).reason,
    "repeat");
  for (const field of ["review", "reviewerAttempt", "evidenceDigest", "attempt", "commit"])
    assert.equal(decide({ ...f.receipt, [field]: "different" }).reason, "repeat", field);
  // Core's separate reservation check requires a different strategy on a reused task.
  f.reserve("ER", "Replay logs");
  assert.deepEqual(decide(), { allowed: true });
  f.get("ER").attempts.at(-1).evidenceDigest = f.receipt.evidenceDigest;
  assert.equal(decide().reason, "repeat");
});

test("invalid same-report retries and unverifiable evaluation history retain the repeat hold", () => {
  const f = evaluationTeam({ invalid: true });
  const { review, reviewerAttempt, commit } = f.receipt;
  f.send("retry-evaluation", { id: "R", review, reviewerAttempt, commit, reason: "retry" });
  assert.equal(continuationDecision(f.s, { ...plan, id: "ER" }).reason, "repeat");
  const check = (team, outcome) => {
    const { id, attempt, commit } = team.receipt;
    team.send("check", { id, attempt, commit, ...outcome });
  };
  for (const change of [
    (w) => { w.reviews[0].proof = "changed"; },
    (w) => { w.reviews[1].proof = "changed"; },
    (w) => { w.evaluations[0].status = "unavailable"; },
    (w) => { w.evaluations[0].executionDigest = "different"; },
    (w, r) => { r.evaluation.status = "unavailable"; },
    (w, r) => { r.evaluation.commit = "c".repeat(40); },
    (w, r, a) => { a.state = "failed"; },
    (w, r, a) => { a.identityMismatch = true; },
    (w, r, a) => { a.evidenceDigest = "stale"; },
    (w, r, a, team) => { team.get("ER").pins.R = "stale"; },
    (w, r, a, team) => { team.s.proposal.status = "pending"; },
    (w, r, a, team) => check(team, { pass: false, proof: "failed" }),
    (w, r, a, team) => check(team, { unavailable: true, proof: "offline" }),
  ]) {
    const team = evaluationTeam();
    team.report("S", team.work);
    change(team.get("W"), team.get("R"), team.get("ER").attempts[0], team);
    assert.equal(continuationDecision(team.s, { ...plan, id: "ES" }).reason, "repeat", String(change));
  }
});
