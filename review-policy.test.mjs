import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateReviewEvidence, correctionScope } from "./teamlead-v2/review-policy.mjs";
import { applyDeferralDecision, deferralRequest, isDeferralProtocolActive } from "./teamlead-v2/deferral.mjs";
import { apply, occupancy, start } from "./teamlead-v2/policy.mjs";
import { integrationStatus } from "./teamlead-v2/integration.mjs";

const sha = "a".repeat(40);
const newSha = "b".repeat(40);
const blocker = (id = "lost-question", extra) => ({
  id,
  disposition: "blocker",
  actor: "lead",
  entryPoint: "tl reconcile",
  source: "native task_status",
  steps: ["Read two pending questions in order"],
  impact: "Second request is lost",
  expected: "Q2 visible",
  observed: "Q2 absent",
  method: "controlled",
  runs: 1,
  failures: 1,
  control: "Q2 delivered after receipt stays visible",
  evidence: ["local probe A"],
  ...extra,
});
const observation = (id, reason = "Preference") => ({ id, disposition: "observation", reason });
const question = (id, reason = "No producer named") => ({
  id,
  disposition: "needs-evidence",
  reason,
});
function evidence(items = [], checksNotRun = []) {
  const has = (disposition) => items.some((item) => item.disposition === disposition);
  const verdict = has("blocker") ? "block" : has("needs-evidence") ? "clarify" : "approve";
  return { version: 1, verdict, items, checksNotRun };
}
function verdict(...items) {
  const findings = items.filter((i) => i.disposition === "blocker").map((i) => i.id);
  return { reject: findings.length > 0, findings, reviewEvidence: evidence(items) };
}

test("accepts a reachable defect, a controlled race, a repeated failure and visible uncertainty", () => {
  for (const items of [
    [],
    [blocker()],
    [blocker("fixed", { method: "deterministic", runs: 3, failures: 3 })],
    [blocker("rare", { method: "repeated", runs: 40, failures: 2 })],
    [blocker("non-latin", { impact: "二番目の質問が失われる", control: "対照は成功" })],
    [blocker("empty", { expected: "one row", observed: "none" })],
    [observation("style"), question("skew")],
    [{ ...observation("one-off"), runs: 5, failures: 1 }],
    [{ ...observation("unseen"), runs: 5, failures: 0 }],
  ]) {
    const value = evidence(items, ["browser check"]);
    assert.equal(validateReviewEvidence(value), value);
  }
});

test("refuses missing, malformed and contradictory evidence", () => {
  const refuse = (value, pattern = /needs clarification/) =>
    assert.throws(() => validateReviewEvidence(value), pattern, JSON.stringify(value));
  for (const value of [undefined, null, [], "block", {}]) refuse(value);
  const valid = evidence([blocker()]);
  for (const key of Object.keys(valid)) refuse({ ...valid, [key]: undefined });
  for (const key of Object.keys(blocker()))
    refuse(evidence([blocker("x", { [key]: undefined })].map((i) => ({ ...i }))));
  for (const [extra, pattern] of [
    [{ impact: "  " }, /impact/],
    [{ control: "none" }, /control/],
    [{ source: "Unknown." }, /source/],
    [{ steps: [] }, /steps/],
    [{ steps: ["ok", ""] }, /steps/],
    [{ evidence: [] }, /evidence/],
    [{ evidence: ["https://example.invalid/log"] }, /local/],
    [{ observed: " Q2   visible" }, /no defect/],
    [{ method: "guess" }, /method/],
    [{ method: "repeated" }, /two repeated/],
    [{ method: "deterministic", runs: 3, failures: 2 }, /not deterministic/],
    [{ runs: 10 }, /failed once/],
    [{ failures: 2 }, /more failures/],
    [{ runs: 0, failures: 0 }, /positive/],
    [{ runs: 1.5 }, /count/],
    [{ runs: "1" }, /count/],
    [{ commit: sha }, /outside/],
    [{ disposition: "critical" }, /disposition/],
  ])
    refuse(evidence([blocker("x", extra)]), extra.disposition ? undefined : pattern);
  refuse(evidence([blocker(), blocker()]), /duplicate/);
  refuse(evidence([observation("x", "")]), /reason/);
  refuse(evidence([{ ...question("x"), runs: 1, failures: 2 }]), /more failures/);
  refuse({ ...valid, verdict: "approve" }, /contradicts/);
  refuse({ ...evidence([question("x")]), verdict: "approve" }, /contradicts/);
  refuse({ ...evidence([observation("x")]), verdict: "block" }, /contradicts/);
  refuse({ ...evidence(), reviewer: "me" }, /outside/);
  refuse({ ...evidence(), checksNotRun: [""] }, /checksNotRun/);
});

const bind = { lead: "lead", environment: "mac", project: "fixture" };
const drivers = ["codex", "claude", "gemini"];
const targetOf = (i) => ({ providerInstanceId: drivers[i], model: "m", options: {} });
const catalog = {
  providers: drivers.map((driverKind) => ({
    providerInstanceId: driverKind,
    driverKind,
    canRunChildTask: true,
    models: [{ id: "m" }],
  })),
};
const correction = (findings, extra) => ({
  baseline: sha,
  findings,
  priorities: findings.map((id) => ({
    id, exposure: "conditional", severity: "material", recovery: "difficult",
    benefit: "substantial", approach: "distinct", reason: "The second question otherwise disappears.",
  })),
  cause: "Receipt overwrites the queue",
  remedy: "Append to the queue",
  reproduction: "Probe A loses Q2 on this commit",
  control: "One question still arrives",
  ...extra,
});

// W is implemented and accepted. Reviewers R0.. have each inspected its exact commit.
function board(reviewers = 1, { limit = 3 } = {}) {
  const s = start({ ...bind, goal: "test", limit });
  // Exercise historical verdicts independently of the new evaluation gate.
  delete s.evaluationPolicy;
  const event = (op, fields) => ({ ...bind, rev: s.revision, key: "e" + s.revision, op, ...fields });
  const send = (op, fields) => {
    const e = event(op, fields);
    apply(s, e, { catalog, verifyBase: () => {} });
    return e;
  };
  const task = (id) => s.tasks.find((t) => t.id === id);
  const assign = (id, i, extra) => ({
    id,
    title: id,
    role: i ? "review" : "implementation",
    deps: i ? ["W"] : [],
    scope: "Fix the queue",
    checks: "node --test",
    base: sha,
    repository: "fixture",
    branch: "main",
    why: "fit",
    target: targetOf(i),
    ...extra,
  });
  send("init");
  const tasks = [
    assign("W", 0),
    ...Array.from({ length: reviewers }, (_, i) => assign("R" + i, 1 + (i % 2))),
  ];
  send("propose", { tasks });
  send("approve", { proposal: s.proposal.key, reason: "owner" });
  const reserve = (id, extra) => {
    const t = task(id);
    return send("reserve", {
      id,
      proposal: s.proposal.key,
      base: sha,
      target: t.assignment.target,
      why: "fit",
      strategy: "method " + t.attempts.length,
      ...(t.attempts.length && { attempt: t.attempts.at(-1).key }),
      ...extra,
    });
  };
  const settle = (id, commit = sha, status = "completed") => {
    const a = task(id).attempts.at(-1);
    const session = s.history[0].at;
    send("launch", { id, attempt: a.key, proposal: s.proposal.key, session });
    send("reconcile", {
      id,
      attempt: a.key,
      session,
      source: "wake",
      clientRequestId: a.clientRequestId,
      native: {
        taskId: a.key + "-task",
        childThreadId: a.key + "-thread",
        status,
        workState: "result_available",
        hasPendingChildRuns: false,
      },
      ...(status === "completed" && { commit, result: "done" }),
    });
  };
  const work = () => ({ id: "W", attempt: task("W").attempts.at(-1).key, commit: task("W").commit });
  const verify = () => {
    send("check", { ...work(), pass: true, proof: "node --test" });
    send("accept", { ...work(), reason: "checked" });
  };
  const who = (i) => {
    const { key } = task("R" + i).attempts.at(-1);
    return { reviewer: key + "-thread", reviewerAttempt: key };
  };
  const review = (i, ...items) =>
    send("review", { ...work(), ...who(i), proof: "proof " + s.revision, ...verdict(...items) });
  // A failed event must leave the caller's board as it was.
  const refuse = (pattern, call) => {
    const before = structuredClone(s);
    assert.throws(call, pattern);
    assert.deepEqual(s, before);
  };
  const status = (id = "W") => integrationStatus(s, id);
  reserve("W");
  settle("W");
  verify();
  for (let i = 0; i < reviewers; i++) {
    reserve("R" + i);
    settle("R" + i);
  }
  return {
    s, W: task("W"), assign, event, send, task, reserve, settle, work, verify, who, review, refuse, status,
  };
}

test("an evidenced approval passes, and observations never reject or escalate", () => {
  const { W, review, status } = board();
  assert.equal(status().action, "review");
  review(0, ...["a", "b", "c", "d", "e"].map((id) => observation(id)));
  assert.equal(status().action, "preflight");
  assert.deepEqual(status().disposition, {
    status: "approved",
    blockers: [],
    disputed: [],
    needsEvidence: [],
    observations: ["a", "b", "c", "d", "e"],
    check: "passed",
    checksNotRun: 0,
  });
  assert.deepEqual([W.rejections, W.corrections, W.hold], [0, 0, undefined]);
});

test("status covers planned, reserved and running work without a result", () => {
  const { s, send, assign, reserve, status } = board(0);
  send("propose", { tasks: [assign("W", 0), assign("next", 0, { scope: "Docs" })] });
  send("approve", { proposal: s.proposal.key, reason: "owner" });
  assert.equal(status("next").action, "dispatch");
  assert.equal(status("next").disposition.status, "none");
  assert.equal(status("next").disposition.check, "missing");
  reserve("next");
  assert.equal(status("next").action, "reconcile");
});

test("a new verdict cannot use the older shape or disagree with its evidence", () => {
  const { send, work, who, refuse, review, status } = board();
  const base = { ...work(), ...who(0), proof: "inspected" };
  for (const [fields, pattern] of [
    [{ reject: false, findings: [] }, /supply a version 1/],
    [{ reject: true, findings: ["might race"] }, /supply a version 1/],
    [{ ...verdict(blocker()), reject: false }, /reject contradicts/],
    [{ ...verdict(question("q")), reject: true }, /reject contradicts/],
    [{ ...verdict(blocker()), findings: [] }, /each confirmed/],
    [{ ...verdict(blocker("a"), blocker("b")), findings: ["a", "a"] }, /each confirmed/],
    [{ ...verdict(observation("a")), findings: ["a"] }, /each confirmed/],
    [verdict(blocker("a", { control: "" })), /control/],
  ])
    refuse(pattern, () => send("review", { ...base, ...fields }));
  assert.equal(status().action, "review");
  review(0);
  assert.equal(status().ready, true);
});

test("a verdict binds to the exact worker attempt, commit, reviewer attempt and provider", () => {
  const { s, W, send, work, who, refuse, task, reserve, settle } = board(2);
  const good = { ...work(), ...who(0), proof: "inspected" };
  for (const outcome of [verdict(), verdict(blocker()), verdict(question("q"))]) {
    for (const wrong of [
      { reviewer: "advisory" },
      { reviewer: "lead" },
      { reviewer: W.attempts[0].childThreadId },
      { reviewer: who(1).reviewer },
      { reviewerAttempt: undefined },
      { reviewerAttempt: "missing" },
      { reviewerAttempt: W.attempts[0].key },
      { proof: " " },
    ])
      refuse(/independent review/, () => send("review", { ...good, ...outcome, ...wrong }));
    refuse(/Stale attempt/, () => send("review", { ...good, ...outcome, attempt: "old" }));
    refuse(/Stale result/, () => send("review", { ...good, ...outcome, commit: newSha }));
    const { driverKind } = task("R0").attempts[0];
    task("R0").attempts[0].driverKind = "codex";
    refuse(/another provider/, () => send("review", { ...good, ...outcome }));
    task("R0").attempts[0].driverKind = driverKind;
  }
  // A verdict on the previous commit cannot carry over to a changed result.
  send("change", { ...work(), commit: newSha });
  refuse(/exact result/, () => send("review", { ...good, commit: newSha, ...verdict() }));
  refuse(/exact result/, () => send("review", { ...good, commit: newSha, ...verdict(blocker()) }));
  send("check", { ...work(), pass: true, proof: "again" });
  send("accept", { ...work(), reason: "checked" });
  reserve("R0");
  settle("R0", newSha);
  refuse(/independent review/, () => send("review", { ...good, commit: newSha, ...verdict() }));
  send("review", { ...work(), ...who(0), proof: "inspected new commit", ...verdict() });
  assert.equal(integrationStatus(s, "W").ready, true);
});

test("a request for evidence holds the result without approving, charging or dispatching", () => {
  const { s, W, send, review, reserve, refuse, status, work, verify } = board(2);
  review(1);
  assert.equal(status().ready, true);
  const seats = occupancy(s);
  review(0, question("skew"), observation("naming"));
  assert.deepEqual([W.state, W.rejections, W.corrections, W.hold], ["accepted", 0, 0, undefined]);
  assert.equal(W.reviews.length, 1);
  assert.equal(occupancy(s), seats);
  assert.equal(status().action, "clarify");
  assert.equal(status().ready, false);
  assert.equal(status("R0").action, "clarify");
  assert.deepEqual(status().disposition.needsEvidence, ["skew"]);
  refuse(/Cannot dispatch|attempt/, () => reserve("W", { correction: correction([]) }));
  refuse(/evidence request/, () => send("accept", { ...work(), reason: "bypass" }));
  // Another reviewer must address the item by name. A general approval is not an answer.
  review(1, observation("unrelated"));
  assert.equal(status().action, "clarify");
  review(0);
  assert.equal(status().action, "preflight");
  review(0, question("later"));
  review(1, observation("later", "The producer never sends that field"));
  assert.equal(status().action, "preflight");
  verify();
  assert.equal(status().ready, true);
});

test("a gap recorded with a blocker survives that blocker's withdrawal", () => {
  const { send, review, status, work, verify, refuse, who } = board();
  const rejected = review(0, blocker("a"), question("gap"));
  send("resolve", { ...work(), review: rejected.key, ...who(0), proof: "traced", reason: "wrong" });
  assert.equal(status().action, "clarify");
  refuse(/evidence request/, () => send("accept", { ...work(), reason: "withdrawn" }));
  // The reviewer can answer from its original inspection. Approval still needs a current review.
  review(0);
  verify();
  assert.equal(status().action, "review");
});

const settled = { proof: "Full trace shows both rows", reason: "The trace was truncated" };

test("a no-edit correction leaves the evidence request answerable without approving anything", () => {
  const { s, W, send, review, status, work, who, reserve, settle, refuse, verify, task } = board(2);
  const asked = review(0, blocker("a"), question("trace"));
  const approved = review(1);
  reserve("W", { correction: correction(["a"]) });
  settle("W", sha);
  const answer = { ...work(), review: asked.key, question: "trace", ...who(0), ...settled };
  send("dispute", { ...work(), review: asked.key, findings: ["a"], proof: "No loss", reason: "ask" });
  // An answer leaves the objection, its counts and the need for checks as they are.
  const before = [W.state, W.rejections, W.corrections, W.reviews.length, W.checks.length];
  const answered = send("answer", answer);
  assert.deepEqual([W.state, W.rejections, W.corrections, W.reviews.length, W.checks.length], before);
  assert.deepEqual(status().objections, [asked.key]);
  assert.deepEqual(status().disposition.disputed, ["a"]);
  assert.equal(apply(s, answered), false);
  assert.equal(W.answers.length, 1);
  refuse(/outstanding evidence request/, () => send("answer", { ...answer, proof: "again" }));
  refuse(/Outstanding rejection|Missing checks/, () => send("accept", { ...work(), reason: "no" }));
  send("resolve", { ...work(), review: asked.key, ...who(0), proof: "traced", reason: "wrong" });
  assert.equal(status().action, "check");
  refuse(/Missing checks/, () => send("accept", { ...work(), reason: "answered" }));
  verify();
  // The approval from before the retry does not count, and neither old review can approve now.
  assert.deepEqual([status().action, status().review, status().ready], ["review", null, false]);
  for (const i of [0, 1])
    refuse(/fresh independent review/, () => review(i, observation("fine")));
  reserve("R1");
  settle("R1");
  review(1);
  assert.equal(status().action, "preflight");
  assert.deepEqual([W.rejections, W.corrections, task("R1").corrections], [1, 1, 0]);
  assert.ok(W.reviews.some((e) => e.key === asked.key) && W.reviews.some((e) => e.key === approved.key));
});

test("a request answered after a failed check and a no-edit retry still needs every later step", () => {
  const { W, send, review, status, work, who, reserve, settle, refuse, verify } = board();
  const asked = review(0, question("trace"));
  assert.match(status().next, /fresh verdict/);
  send("check", { ...work(), pass: false, proof: "Lookup table incomplete" });
  assert.equal(status().action, "correct");
  reserve("W", { correction: correction([]) });
  settle("W", sha);
  send("check", { ...work(), pass: true, proof: "Lookup table restored" });
  assert.deepEqual([status().action, status("R0").action], ["clarify", "clarify"]);
  for (const id of ["W", "R0"]) assert.match(status(id).next, /answer/);
  refuse(/Dependency pending/, () => reserve("R0"));
  refuse(/evidence request/, () => send("accept", { ...work(), reason: "bypass" }));
  refuse(/fresh independent review/, () => review(0, observation("trace")));

  const answer = { ...work(), review: asked.key, question: "trace", ...who(0), ...settled };
  for (const [wrong, pattern] of [
    [{ attempt: W.attempts[0].key }, /Stale attempt/],
    [{ commit: newSha }, /Stale result/],
    [{ review: "missing" }, /outstanding evidence request/],
    [{ question: "other" }, /outstanding evidence request/],
    [{ question: undefined }, /outstanding evidence request/],
    [{ reviewer: "lead" }, /original reviewer/],
    [{ reviewer: W.attempts[1].childThreadId }, /original reviewer/],
    [{ reviewer: undefined }, /original reviewer/],
    [{ reviewerAttempt: W.attempts[1].key }, /original reviewer/],
    [{ reviewerAttempt: undefined }, /original reviewer/],
    [{ proof: " " }, /Supply the evidence/],
    [{ proof: "not run" }, /Supply the evidence/],
    [{ reason: "" }, /Supply the evidence/],
  ])
    refuse(pattern, () => send("answer", { ...answer, ...wrong }));
  send("answer", answer);
  assert.equal(status().action, "accept");
  verify();
  assert.equal(status().action, "review");
  reserve("R0");
  settle("R0");
  review(0);
  assert.equal(status().action, "preflight");
  assert.deepEqual([W.rejections, W.corrections, W.clarifications.length], [0, 1, 1]);
});

test("an answer on a current result does not revive an earlier approval", () => {
  const { send, review, status, work, who, refuse } = board(2);
  review(1);
  const asked = review(0, question("trace"));
  send("pause", { reason: "owner" });
  const answer = { ...work(), review: asked.key, question: "trace", ...who(0), ...settled };
  refuse(/Resume first/, () => send("answer", answer));
  send("resume", { reason: "owner" });
  send("answer", answer);
  assert.deepEqual([status().action, status().ready, status().review], ["review", false, null]);
  review(0);
  assert.equal(status().action, "preflight");
  // A second request under the same ID is a new one.
  const again = review(0, question("trace", "The trace ends early"));
  assert.equal(status().action, "clarify");
  refuse(/outstanding evidence request/, () => send("answer", { ...answer, proof: "reused" }));
  send("answer", { ...answer, review: again.key, proof: "Complete trace" });
  assert.equal(status().action, "review");
});

test("each reviewer answers its own request, and an answer binds one commit", () => {
  const { W, send, review, status, work, who, reserve, settle, refuse } = board(2);
  const first = review(0, question("trace"));
  const second = review(1, question("trace"), question("clock"));
  assert.deepEqual(status().disposition.needsEvidence, ["trace", "clock"]);
  const answer = (i, asked, id) =>
    send("answer", { ...work(), review: asked.key, question: id, ...who(i), ...settled });
  refuse(/original reviewer/, () => answer(1, first, "trace"));
  answer(0, first, "trace");
  assert.deepEqual(status().disposition.needsEvidence, ["trace", "clock"]);
  answer(1, second, "trace");
  assert.deepEqual(status().disposition.needsEvidence, ["clock"]);
  // A changed commit leaves the request behind. Returning to the old commit brings it back.
  send("check", { ...work(), pass: false, proof: "Rows missing" });
  reserve("W", { correction: correction([]) });
  settle("W", newSha);
  refuse(/outstanding evidence request/, () => answer(1, second, "clock"));
  send("check", { ...work(), pass: false, proof: "Rows still missing" });
  reserve("W", { correction: correction([], { baseline: newSha, remedy: "Restore the table" }) });
  settle("W", sha);
  assert.deepEqual(status().disposition.needsEvidence, ["clock"]);
  answer(1, second, "clock");
  assert.equal(status().action, "check");
  assert.equal(W.corrections, 2);
});

test("a reviewer whose own check fails can answer, and its failure still holds the result", () => {
  const { send, review, status, work, who, refuse, verify, reserve, settle } = board(2);
  const asked = review(0, question("trace"));
  const own = { id: "R0", attempt: who(0).reviewerAttempt, commit: sha, proof: "Simulator" };
  send("check", { ...own, pass: false });
  send("check", { ...work(), pass: false, proof: "Rows missing" });
  send("check", { ...work(), pass: true, proof: "Fixture restored" });
  // The review is stale while the implementation waits, so its check cannot be recorded yet.
  refuse(/Stale result/, () => send("check", { ...own, pass: true }));
  assert.match(status().next, /answer/);
  send("answer", { ...work(), review: asked.key, question: "trace", ...who(0), ...settled });
  verify();
  reserve("R1");
  settle("R1");
  review(1);
  assert.match(status().next, /R0 failed on this commit/);
  send("check", { ...own, pass: true });
  assert.equal(status().action, "preflight");
});

test("two reviewers can finish in either order, and a later approval erases nothing", () => {
  for (const order of [[0, 1], [1, 0]]) {
    const { W, review, status, refuse, send, work } = board(2);
    for (const i of order) i ? review(1) : review(0, blocker("a"));
    assert.equal(W.reviews.length, 2);
    assert.equal(W.rejections, 1);
    assert.equal(W.state, "blocked");
    assert.equal(status().action, "correct");
    refuse(/Outstanding rejection/, () => send("accept", { ...work(), reason: "outvoted" }));
  }
});

test("only four distinct confirmed blockers on one result require assessment", () => {
  const { W, review, status, refuse, reserve } = board(3);
  review(0, blocker("a"), blocker("b"), blocker("c"), observation("d"), question("e"));
  assert.equal(W.hold, undefined);
  review(1, blocker("a"), blocker("b"), observation("f"));
  assert.equal(W.hold, undefined);
  assert.equal(W.rejections, 2);
  review(2, blocker("e"));
  assert.equal(W.hold, true);
  assert.equal(status().action, "assess");
  refuse(/Gemini/, () => reserve("W", { correction: correction(["a", "b", "c", "e"]) }));
});

test("a withdrawn finding no longer counts as confirmed", () => {
  const { W, review, send, work, who } = board(2);
  const first = review(0, blocker("a"), blocker("b"));
  send("resolve", { ...work(), review: first.key, ...who(0), proof: "traced", reason: "wrong" });
  review(1, blocker("c"), blocker("d"));
  assert.equal(W.hold, undefined);
  assert.equal(W.rejections, 2);
});

test("the fourth actual rejection requires fresh assessment, clarifications do not", () => {
  const { W, review, send, work, who, refuse } = board(5);
  review(4, question("q"));
  for (let i = 0; i < 4; i++) {
    assert.equal(W.hold, undefined);
    review(i, blocker("a"));
  }
  assert.equal(W.rejections, 4);
  assert.equal(W.hold, true);
  const assess = { ...work(), model: "gemini-4-neon", proof: "exact diff", hold: false };
  for (const i of [0, 4])
    refuse(/Gemini evidence/, () => send("assess", { ...assess, reviewer: who(i).reviewer }));
  send("assess", { ...assess, reviewer: "fresh" });
  assert.equal(W.hold, false);
});

test("repeated delivery of one verdict is recorded once", () => {
  const { s, W, review, send, work, who, refuse } = board();
  const first = review(0, blocker("a"));
  assert.equal(apply(s, first), false);
  const again = { ...work(), ...who(0), ...verdict(blocker("a")) };
  refuse(/Duplicate/, () => send("review", { ...again, proof: "same report, new wake" }));
  const reworded = verdict(blocker("a", { impact: "Q2 disappears" }));
  refuse(/Duplicate/, () => send("review", { ...again, ...reworded, proof: "paraphrase" }));
  assert.equal(W.rejections, 1);
  const clean = board();
  clean.review(0, question("q"));
  clean.refuse(/Duplicate/, () => clean.review(0, question("q")));
});

test("a correction needs a reproduction on the blocked commit and every open finding", () => {
  const { W, review, reserve, refuse } = board();
  review(0, blocker("a"), blocker("b"));
  for (const [fields, pattern] of [
    [undefined, /Reproduce the problem first/],
    [correction(["a", "b"], { control: "" }), /Reproduce the problem first/],
    [correction(["a", "b"], { reproduction: "not run" }), /Reproduce the problem first/],
    [correction(["a", "b"], { baseline: newSha }), /exact commit/],
    [correction(["a"]), /every outstanding/],
    [correction(["a", "c"]), /every outstanding/],
  ])
    refuse(pattern, () => reserve("W", { correction: fields }));
  assert.equal(W.corrections, 0);
  reserve("W", { correction: correction(["b", "a"]) });
  assert.equal(W.corrections, 1);
  assert.equal(W.attempts.length, 2);
});

test("a correction requires fresh priorities for every finding before consuming a round", () => {
  const { W, review, reserve, refuse, send, work } = board();
  review(0, blocker("a"), blocker("b"));
  const [a, b] = correction(["a", "b"]).priorities;
  for (const [priorities, pattern] of [
    [undefined, /one priority/],
    [[a], /one priority/],
    [[a, a], /duplicate/],
    [[a, { ...b, id: "old" }], /unknown/],
    [[a, { ...b, severity: "minor", decision: "fix-now" }], /defer/],
    [[a, { ...b, approach: "repeat" }], /investigate/],
  ]) {
    const fields = correction(["a", "b"], { priorities });
    refuse(pattern, () => reserve("W", { correction: fields }));
    refuse(pattern, () => send("change", { ...work(), commit: newSha, correction: fields }));
  }
  assert.equal(W.corrections, 0);
  assert.equal(W.state, "blocked");
  reserve("W", { correction: correction(["a", "b"]) });
  assert.deepEqual(W.remedies.at(-1).priorities, [a, b]);
});

test("a failed remedy cannot be reused under another finding ID without new evidence", () => {
  const { W, review, send, work, verify, reserve, settle, refuse, status } = board(2);
  review(0, blocker("a"));
  send("change", { ...work(), commit: newSha, correction: correction(["a"]) });
  assert.equal(W.corrections, 1);
  assert.deepEqual(status().priorObjections.length, 1);
  verify();
  reserve("R1");
  settle("R1", newSha);
  review(1, blocker("renamed"));
  const next = (extra) => correction(["renamed"], { baseline: newSha, ...extra });
  const recycled = { remedy: "append to  the QUEUE.", cause: "Another explanation" };
  refuse(/already failed/, () => reserve("W", { correction: next(recycled) }));
  refuse(/already failed/, () =>
    reserve("W", { correction: next({ newEvidence: "Probe A loses Q2 on this commit" }) }),
  );
  assert.equal(W.corrections, 1);
  reserve("W", { correction: next({ newEvidence: "The queue was replaced after a restart" }) });
  assert.equal(W.corrections, 2);
});

test("a rejected strategy is not new because its task has a new ID", () => {
  const { s, review, send, assign, reserve, refuse } = board();
  review(0, blocker("a"));
  send("propose", {
    tasks: [...s.tasks.map((t) => t.assignment), assign("W2", 0), assign("other", 0, { scope: "Docs" })],
  });
  send("approve", { proposal: s.proposal.key, reason: "owner" });
  refuse(/Change the failed strategy/, () => reserve("W2", { strategy: "Method 0." }));
  reserve("other", { strategy: "method 0" });
  reserve("W2", { strategy: "Rebuild the queue from receipts" });
});

// Adds an unstarted replacement for W, which has the same base and scope.
function replacement(f, extra) {
  const tasks = f.s.tasks.map((t) => t.assignment);
  f.send("propose", { tasks: [...tasks, f.assign("N", 0, extra)] });
  f.send("approve", { proposal: f.s.proposal.key, reason: "owner" });
  return (strategy, fields) => f.reserve("N", { strategy, ...fields });
}

test("a rejected strategy stays rejected through a live, failed or no-edit correction and a dispute", () => {
  const f = board();
  const { W, review, send, work, verify, reserve, settle, refuse } = f;
  review(0, blocker("a"));
  reserve("W", { strategy: "Append each receipt", correction: correction(["a"]) });
  settle("W", newSha);
  verify();
  reserve("R0");
  settle("R0", newSha);
  const { key } = review(0, blocker("b"));
  const start = replacement(f);
  const refused = () => {
    for (const strategy of ["append each receipt.", "method 0"])
      refuse(/Change the failed strategy/, () => start(strategy));
  };
  refused();
  const second = { baseline: newSha, remedy: "Rebuild from receipts" };
  reserve("W", { strategy: "Rebuild", correction: correction(["b"], second) });
  refused();
  settle("W", undefined, "failed");
  assert.equal(W.state, "failed");
  refused();
  reserve("W", { strategy: "Rebuild again" });
  settle("W", newSha);
  assert.equal(W.state, "completed");
  refused();
  send("dispute", { ...work(), review: key, findings: ["b"], proof: "Q2 kept", reason: "ask" });
  refused();
  // The worker made no edit, so its own approach has not failed.
  start("Rebuild again");
});

test("a changed result, a passing check or a withdrawal releases the strategy", () => {
  const changed = board();
  changed.review(0, blocker("a"));
  const start = replacement(changed);
  changed.refuse(/Change the failed strategy/, () => start("method 0"));
  changed.send("change", { ...changed.work(), commit: newSha, correction: correction(["a"]) });
  start("method 0");

  const f = board();
  const { send, work, reserve, settle, refuse } = f;
  const again = replacement(f);
  send("check", { ...work(), pass: false, proof: "Queue test fails" });
  reserve("W", { correction: correction([]) });
  settle("W", sha);
  refuse(/Change the failed strategy/, () => again("method 0"));
  send("check", { ...work(), pass: true, proof: "Queue test passes" });
  again("method 0");

  const withdrawn = board();
  const { key } = withdrawn.review(0, blocker("a"));
  const retry = replacement(withdrawn);
  withdrawn.reserve("W", { correction: correction(["a"]) });
  withdrawn.settle("W", sha);
  withdrawn.refuse(/Change the failed strategy/, () => retry("method 0"));
  withdrawn.send("resolve", {
    ...withdrawn.work(), review: key, ...withdrawn.who(0), proof: "traced", reason: "wrong",
  });
  retry("method 0");
});

test("another task cannot reuse a failed remedy after its correction became stale", () => {
  const f = board();
  const { W, review, send, verify, reserve, settle, refuse, task } = f;
  review(0, blocker("a"));
  reserve("W", { correction: correction(["a"]) });
  settle("W", newSha);
  verify();
  reserve("R0");
  settle("R0", newSha);
  review(0, blocker("b"));
  replacement(f)("Rebuild from receipts");
  settle("N", "c".repeat(40));
  const N = task("N");
  const result = { id: "N", attempt: N.attempts[0].key, commit: N.commit };
  send("check", { ...result, pass: false, proof: "Queue test fails" });
  const next = (extra) => ({
    strategy: "retry",
    correction: correction([], { baseline: N.commit, ...extra }),
  });
  refuse(/already failed/, () => reserve("N", next()));
  // An upstream change marks W stale. Its rejection still stands.
  W.state = "stale";
  refuse(/already failed/, () => reserve("N", next()));
  reserve("N", next({ remedy: "Store each receipt separately" }));
});

test("comparisons keep different files apart and still match one file or wording", () => {
  const scoped = (first, second) => {
    const f = board(0);
    const tasks = [f.assign("A", 0, { scope: first }), f.assign("B", 0, { scope: second })];
    f.send("propose", { tasks: [f.W.assignment, ...tasks] });
    f.send("approve", { proposal: f.s.proposal.key, reason: "owner" });
    f.reserve("A", { strategy: "Add missing rows" });
    f.settle("A");
    const result = { id: "A", attempt: f.task("A").attempts[0].key, commit: sha };
    f.send("check", { ...result, pass: false, proof: "Rows missing" });
    return { ...f, retry: () => f.reserve("B", { strategy: "add missing  rows." }) };
  };
  const file = "src/order-items.js";
  for (const other of [
    "src/order/items.js",
    "src/order_items.js",
    "src/order.items.js",
    ["src/order", "items.js"],
    [file, "src/order/items.js"],
    "src/orders.js",
  ])
    scoped(file, other).retry();
  for (const [first, second] of [
    [".env", "env"],
    ["order-items", "order/items"],
    ["Dockerfile-dev", "Dockerfile.dev"],
  ])
    scoped(first, second).retry();
  for (const [first, second] of [
    [file, file],
    [file, [file]],
    [file, "`./src/order-items.js`."],
    ["Fix " + file + ", then src/list.js", "fix (" + file + ") then: src/list.js."],
    [[file, "src/list.js"], file + ", src/list.js"],
    ["src/orders/", "src/orders"],
    ["Fix the re-order queue!", "fix  the re order QUEUE"],
  ]) {
    const { refuse, retry } = scoped(first, second);
    refuse(/Change the failed strategy/, retry);
  }
});

test("a launch failure keeps the approved correction without another charge", () => {
  const { W, review, reserve, settle, verify, refuse } = board();
  review(0, blocker("a"));
  reserve("W", { correction: correction(["a"]) });
  settle("W", undefined, "failed");
  refuse(/only when a blocked task/, () => reserve("W", { correction: correction(["a"]) }));
  reserve("W");
  assert.equal(W.corrections, 1);
  assert.equal(W.remedies.at(-1).attempt, W.attempts.at(-1).key);
  settle("W", newSha);
  verify();
  assert.equal(W.state, "accepted");
});

test("a finding that does not reproduce goes back to its reviewer, not to another correction", () => {
  const { W, review, send, work, who, reserve, refuse, status, verify } = board(2);
  const rejected = review(0, blocker("a"));
  const dispute = { review: rejected.key, findings: ["a"], proof: "Probe A kept Q2", reason: "ask" };
  for (const wrong of [{ review: "none" }, { findings: [] }, { findings: ["z"] }, { proof: "" }])
    refuse(/outstanding rejection/, () => send("dispute", { ...work(), ...dispute, ...wrong }));
  send("dispute", { ...work(), ...dispute });
  assert.equal(status().action, "clarify");
  assert.deepEqual(status().disposition.disputed, ["a"]);
  assert.deepEqual([W.state, W.rejections, W.corrections], ["blocked", 1, 0]);
  refuse(/original reviewer's clarification/, () => reserve("W", { correction: correction([]) }));
  refuse(/original reviewer's clarification/, () =>
    send("change", { ...work(), commit: newSha, correction: correction(["a"]) }),
  );
  refuse(/Outstanding rejection/, () => send("accept", { ...work(), reason: "disputed" }));
  // The same claim is not an answer. New evidence is, and it is not another rejection.
  refuse(/Duplicate/, () => review(0, blocker("a")));
  refuse(/did not reproduce/, () => review(0, blocker("a"), blocker("b")));
  review(0, blocker("a", { steps: ["Restart first", "Read two questions"], evidence: ["probe B"] }));
  assert.equal(W.rejections, 1);
  assert.equal(status().action, "correct");
  assert.equal(W.reviews.length, 2);
  const withdrawal = { ...work(), proof: "traced", reason: "wrong" };
  for (const { key } of [...W.reviews]) {
    refuse(/original reviewer/, () => send("resolve", { ...withdrawal, review: key, ...who(1) }));
    send("resolve", { ...withdrawal, review: key, ...who(0) });
  }
  assert.equal(status().action, "accept");
  verify();
  assert.equal(status().action, "review");
});

test("a no-edit correction keeps its start and cannot become an uncharged change", () => {
  const { s, W, review, send, work, reserve, settle, refuse, status } = board(1, { limit: 1 });
  const { key } = review(0, blocker("a"));
  reserve("W", { correction: correction(["a"]) });
  settle("W", sha);
  assert.deepEqual([W.state, W.corrections, W.attempts.length], ["completed", 1, 2]);
  send("check", { ...work(), pass: true, proof: "unrelated tests" });
  refuse(/Outstanding rejection/, () => send("accept", { ...work(), reason: "tests pass" }));
  refuse(/Correction limit/, () => send("change", { ...work(), commit: newSha }));
  send("dispute", { ...work(), review: key, findings: ["a"], proof: "No loss", reason: "ask" });
  assert.equal(status().action, "clarify");
  // The original reviewer inspected this same commit and can still answer.
  review(0, blocker("a", { evidence: ["probe B"] }));
  assert.deepEqual([W.state, W.rejections, W.corrections], ["blocked", 1, 1]);
  assert.equal(status().action, "limit");
  send("extend", { targets: [work()], rounds: 0, reason: "none" });
  assert.equal(integrationStatus(s, "W").action, "limit");
});

test("missing, failed and unavailable checks stay separate and stay required", () => {
  const { W, send, work, review, status, refuse, verify } = board();
  review(0);
  const absent = { ...work(), unavailable: true, proof: "No simulator on this host" };
  for (const wrong of [{ pass: true }, { pass: false }, { proof: "" }, { unavailable: "yes" }])
    refuse(/check evidence/, () => send("check", { ...absent, ...wrong }));
  send("check", absent);
  assert.deepEqual([W.state, W.corrections, W.checks.length], ["accepted", 0, 1]);
  assert.equal(status().disposition.check, "unavailable");
  assert.equal(status().action, "check");
  assert.equal(status().ready, false);
  refuse(/Missing checks/, () => send("accept", { ...work(), reason: "skip it" }));
  verify();
  assert.equal(status().ready, true);
  send("check", { ...work(), pass: false, proof: "Simulator test failed" });
  send("check", absent);
  assert.equal(status().disposition.check, "failed");
  assert.equal(status().action, "correct");
  send("change", { ...work(), commit: newSha, correction: correction([]) });
  assert.equal(status().disposition.check, "missing");
  assert.equal(W.rejections, 0);
});

test("older boards keep their records, holds and replay, but not their submission shape", () => {
  const { s, W, send, event, work, who, refuse, status, reserve } = board();
  // Written the way earlier versions of Core stored them.
  const legacy = (fields) => {
    const e = event("review", { ...work(), proof: "old proof " + s.revision, ...fields });
    W.reviews.push(e);
    s.history.push({ key: e.key, at: "2026-01-01T00:00:00.000Z", payload: JSON.stringify(e) });
    s.revision++;
    return e;
  };
  const approved = legacy({ ...who(0), reject: false, findings: [] });
  assert.equal(status().action, "preflight");
  assert.equal(apply(s, structuredClone(approved)), false);
  refuse(/supply a version 1/, () =>
    send("review", { ...work(), ...who(0), proof: "new", reject: false, findings: [] }),
  );
  const rejected = legacy({ reviewer: "advisor", reject: true, findings: ["Long prose: /private/x"] });
  Object.assign(W, { state: "blocked", rejections: 1, hold: true });
  assert.equal(status().action, "assess");
  assert.equal(apply(s, structuredClone(rejected)), false);
  assert.equal(W.hold, true);
  W.hold = false;
  assert.equal(status().action, "correct");
  assert.deepEqual(status().disposition.blockers, ["unnamed"]);
  assert.ok(!JSON.stringify(status()).includes("private"));
  refuse(/Reproduce the problem first/, () => reserve("W"));
  reserve("W", { correction: correction(rejected.findings) });
  assert.equal(W.corrections, 1);
});

test("a review without an approved driver keeps its records but cannot add a verdict", () => {
  const { s, W, event, send, work, who, refuse, status, task, assign, reserve, settle } = board();
  delete task("R0").assignment.driverKind;
  assert.match(status("R0").next, /Propose a new review assignment/);
  const fields = { ...work(), ...who(0), proof: "inspected" };
  for (const outcome of [verdict(), verdict(blocker()), verdict(question("q"))])
    refuse(/no approved driver/, () => send("review", { ...fields, ...outcome }));
  task("R0").assignment.driverKind = "another";
  refuse(/no approved driver/, () => send("review", { ...fields, ...verdict() }));
  delete task("R0").assignment.driverKind;
  // Stored before the upgrade, when Core accepted the reserved driver alone.
  const old = event("review", { ...fields, reject: false, findings: [] });
  W.reviews.push(old);
  s.history.push({ key: old.key, at: "2026-01-01T00:00:00.000Z", payload: JSON.stringify(old) });
  s.revision++;
  assert.equal(status().action, "preflight");
  assert.equal(status("R0").action, "recorded");
  assert.equal(apply(s, structuredClone(old)), false);
  W.reviews.pop();
  assert.equal(status().action, "review");
  send("propose", { tasks: [assign("R9", 2)] });
  send("approve", { proposal: s.proposal.key, reason: "owner" });
  reserve("R9");
  settle("R9");
  const { key } = task("R9").attempts[0];
  const reviewer = { reviewer: key + "-thread", reviewerAttempt: key };
  send("review", { ...fields, ...reviewer, ...verdict() });
  assert.equal(status().action, "preflight");
});

test("an unavailable reviewer check withholds approval and keeps objections", () => {
  const { W, send, review, status, who, task, work, refuse, verify } = board();
  const own = { id: "R0", attempt: who(0).reviewerAttempt, commit: sha, proof: "No simulator" };
  send("check", { ...own, unavailable: true });
  assert.equal(status("R0").action, "check");
  review(0);
  assert.deepEqual([status().action, status().ready], ["review", false]);
  assert.match(status().next, /R0 could not run/);
  send("check", { ...own, pass: true, proof: "Simulator passes" });
  assert.equal(status().action, "preflight");
  assert.equal(status("R0").action, "recorded");
  send("check", { ...own, unavailable: true });
  assert.equal(status().ready, false);
  assert.equal(task("R0").state, "completed");
  const rejected = review(0, blocker("a"));
  assert.deepEqual([W.state, W.rejections], ["blocked", 1]);
  assert.equal(status().action, "correct");
  refuse(/Outstanding rejection/, () => send("accept", { ...work(), reason: "skip" }));
  send("resolve", { ...work(), review: rejected.key, ...who(0), proof: "traced", reason: "wrong" });
  verify();
  assert.match(status().next, /R0 could not run/);
});

test("a failed reviewer check withholds readiness in either voting order until it passes", () => {
  for (const order of ["failure first", "approval first", "unavailable first"]) {
    const { W, send, review, status, who, task } = board(2);
    const own = { id: "R0", attempt: who(0).reviewerAttempt, commit: sha };
    const fail = () => send("check", { ...own, pass: false, proof: "Simulator lost a row" });
    const absent = () => send("check", { ...own, unavailable: true, proof: "No simulator" });
    if (order === "failure first") fail();
    if (order === "unavailable first") absent();
    review(1);
    assert.equal(status().ready, order === "approval first", order);
    if (order !== "failure first") fail();
    const held = () => {
      assert.deepEqual([status().action, status().ready], ["review", false], order);
      assert.match(status().next, /R0 failed on this commit/);
      assert.equal(status("R0").disposition.check, "failed");
    };
    held();
    // Neither a later vote nor a later unavailable run hides the failure.
    review(1, observation("naming"));
    absent();
    held();
    assert.deepEqual([W.state, W.rejections, W.corrections], ["accepted", 0, 0]);
    send("check", { ...own, pass: true, proof: "Simulator kept every row" });
    assert.equal(status().action, "preflight");
    absent();
    assert.match(status().next, /R0 could not run/);
    send("check", { ...own, pass: true, proof: "Simulator is back" });
    assert.equal(status().ready, true);
    assert.equal(task("R0").state, "blocked");
  }
});

test("a review whose check failed counts again only after a pass and local acceptance", () => {
  const { send, review, status, who, work, refuse } = board();
  const own = { id: "R0", attempt: who(0).reviewerAttempt, commit: sha, proof: "Simulator" };
  review(0);
  assert.equal(status().ready, true);
  send("check", { ...own, pass: false });
  refuse(/independent review/, () =>
    send("review", { ...work(), ...who(0), proof: "insists", ...verdict(observation("x")) }),
  );
  refuse(/Missing checks/, () => send("accept", { ...own, reason: "skip it" }));
  send("check", { ...own, pass: true });
  assert.deepEqual([status().action, status().ready], ["review", false]);
  assert.equal(status("R0").action, "accept");
  send("accept", { ...own, reason: "The failure was a stale simulator cache" });
  assert.equal(status("R0").action, "recorded");
  assert.equal(status().action, "preflight");
});

test("starting a review again does not clear its failed check, and a new commit does", () => {
  const { W, send, review, status, who, work, reserve, settle, verify } = board(2);
  const own = () => ({ id: "R0", attempt: who(0).reviewerAttempt, proof: "Simulator" });
  review(1);
  send("check", { ...own(), commit: sha, pass: false });
  const held = () => {
    assert.equal(status().ready, false);
    assert.match(status().next, /R0 failed on this commit/);
  };
  reserve("R0");
  held();
  settle("R0", undefined, "failed");
  held();
  reserve("R0");
  settle("R0");
  held();
  assert.equal(status("R0").action, "check");
  // Its approval does not replace the missing rerun either.
  review(0);
  held();
  send("check", { ...own(), commit: sha, pass: true });
  assert.equal(status().action, "preflight");
  assert.equal(status("R0").action, "recorded");
  send("check", { ...own(), commit: sha, pass: false });
  held();
  // The same failure on the implementation is what a correction can address.
  send("check", { ...work(), pass: false, proof: "Simulator" });
  assert.equal(status().action, "correct");
  send("change", { ...work(), commit: newSha, correction: correction([]) });
  verify();
  reserve("R1");
  settle("R1", newSha);
  review(1);
  assert.equal(W.commit, newSha);
  assert.equal(status().action, "preflight");
});

test("an older rejection without finding names can be corrected or disputed as a whole", () => {
  const { W, event, work, send, status, refuse, reserve } = board();
  const e = event("review", { ...work(), reviewer: "advisor", proof: "bad", reject: true, findings: [] });
  W.reviews.push({ ...e, key: "old" });
  W.state = "blocked";
  assert.equal(status().action, "correct");
  send("dispute", { ...work(), review: "old", findings: [], proof: "Passes", reason: "ask" });
  assert.equal(status().action, "clarify");
  refuse(/clarification/, () => reserve("W", { correction: correction([]) }));
  send("resolve", { ...work(), review: "old", reviewer: "advisor", proof: "ok", reason: "wrong" });
  assert.equal(status().action, "accept");
});

test("pause and halt stay in force through verdicts and disputes", () => {
  for (const phase of ["pause", "halt"]) {
    const { s, W, review, send, work, reserve, refuse, status } = board();
    send(phase, { reason: "owner" });
    const { key } = review(0, blocker("a"));
    send("dispute", { ...work(), review: key, findings: ["a"], proof: "Passes", reason: "ask" });
    assert.equal(s.phase, phase);
    assert.equal(status().action, "stop");
    refuse(/suspended/, () => reserve("W", { correction: correction(["a"]) }));
    refuse(/changed result/, () =>
      send("change", { ...work(), commit: newSha, correction: correction(["a"]) }),
    );
    assert.equal(W.corrections, 0);
  }
});

test("the documented examples are accepted by Core and match its status", () => {
  const guide = readFileSync(new URL("./teamlead-v2/EVENTS.md", import.meta.url), "utf8");
  const example = (start) =>
    JSON.parse(guide.split("\n").find((line) => line.startsWith("    " + start)));
  const documented = example('{"version":1');
  assert.deepEqual(documented, evidence([blocker()]));
  const { W, send, work, who, status, reserve } = board();
  send("review", { ...work(), ...who(0), proof: "probe", ...verdict(...documented.items) });
  reserve("W", { correction: { ...example('{"baseline"'), baseline: sha } });
  assert.equal(W.corrections, 1);
  const waiting = board();
  waiting.send("review", {
    ...waiting.work(),
    ...waiting.who(0),
    proof: "probe",
    ...verdict(question("clock-skew"), observation("naming")),
    reviewEvidence: evidence([question("clock-skew"), observation("naming")], ["browser"]),
  });
  const { action, next, disposition } = waiting.status();
  assert.deepEqual({ action, next, disposition }, example('{"action":"clarify"'));
  const documentedAnswer = example('{"op":"answer"');
  const asked = waiting.W.clarifications[0].key;
  waiting.send("answer", { ...documentedAnswer, ...waiting.work(), review: asked, ...waiting.who(0) });
  assert.deepEqual(waiting.status().disposition.needsEvidence, []);
  assert.equal(status().action, "reconcile");
});

test("status exposes identifiers and counts, never evidence text", () => {
  const { status, send, who, work } = board();
  const secret = "token=private-value";
  const item = blocker("race", { observed: secret, evidence: [secret], steps: [secret] });
  send("review", {
    ...work(),
    ...who(0),
    proof: secret,
    ...verdict(item, question("Prose with " + secret, secret)),
    reviewEvidence: evidence([item, question("Prose with " + secret, secret)], [secret]),
  });
  const report = status();
  assert.ok(!JSON.stringify(report).includes(secret));
  assert.deepEqual(report.disposition.blockers, ["race"]);
  assert.deepEqual(report.disposition.needsEvidence, ["unnamed"]);
  assert.equal(report.disposition.checksNotRun, 1);
});

// Installs the packaged skill in a temporary project and drives it only through its CLI.
function packaged(t, reviewers = 1) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "review-policy-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const worker = join(root, "worker");
  const git = (cwd, ...args) =>
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const commit = (cwd, value) => {
    writeFileSync(join(cwd, "code"), value);
    git(cwd, "add", "--", "code");
    git(cwd, "commit", "-qm", value);
    return git(cwd, "rev-parse", "HEAD");
  };
  git(root, "init", "-q", "-b", "main", project);
  writeFileSync(join(project, ".gitignore"), ".agents/\n.teamlead/\n");
  git(project, "add", "--", ".gitignore");
  const base = commit(project, "base");
  execFileSync(process.execPath, ["install.mjs", project], { stdio: "pipe" });
  git(root, "clone", "-q", project, worker);
  const first = commit(worker, "first");
  const second = commit(worker, "second");
  const cli = (args, input, refused) => {
    const run = spawnSync(process.execPath, [".agents/skills/teamlead-v2/tl.mjs", ...args], {
      cwd: project,
      input: JSON.stringify(input),
      encoding: "utf8",
      env: { ...process.env, T3CODE_THREAD_ID: "lead" },
    });
    assert.equal(run.status, refused ? 1 : 0, run.stderr);
    return refused ? assert.match(run.stderr, refused) : JSON.parse(run.stdout);
  };
  let rev = 0;
  let session;
  const send = (op, fields, refused) => {
    const e = { ...bind, op, rev, key: "k" + rev, ...(session && { session }), ...fields };
    const result = cli(["event"], e, refused);
    if (!refused) rev = result.revision;
    return { ...result, key: e.key };
  };
  const target = (i) => targetOf(i);
  send("init", { goal: "trial" });
  session = cli(["show"]).history[0].at;
  const tasks = ["W", "R", "S"].slice(0, 1 + reviewers).map((id, i) => ({
    id,
    title: id,
    role: i ? "review" : "implementation",
    deps: i ? ["W"] : [],
    scope: "code",
    checks: "node --test",
    base,
    repository: project,
    branch: "main",
    why: "fit",
    target: target(i),
    ...(!i && { writePaths: ["code"] }),
  }));
  for (const [i, reviewer] of tasks.slice(1).entries())
    tasks.push({ ...reviewer, id: "E" + reviewer.id, role: "evaluation", deps: [reviewer.id], target: target(2 - i) });
  const proposal = send("propose", { catalog, tasks }).key;
  send("approve", { proposal, reason: "owner" });
  const run = (id, i, sha, extra, result = "done") => {
    const { key } = send("reserve", {
      id, proposal, base, catalog, target: target(i), strategy: "try " + rev, why: "fit", ...extra,
    });
    const { clientRequestId } = send("launch", { id, attempt: key, proposal, catalog });
    const native = {
      taskId: key + "-task",
      childThreadId: key + "-thread",
      status: "completed",
      workState: "result_available",
      hasPendingChildRuns: false,
    };
    send("reconcile", {
      id, attempt: key, source: "wake", clientRequestId, native, commit: sha, result, executedModel: target(i).model,
    });
    return key;
  };
  const accept = (result) => {
    send("check", { ...result, pass: true, proof: "node --test" });
    send("accept", { ...result, reason: "checked" });
  };
  const next = () => cli(["integration", "W"]);
  const evaluate = (id = "R") => {
    const board = cli(["show"]);
    const task = board.tasks.find((t) => t.id === "E" + id);
    const { review, reviewerAttempt, commit, evidenceDigest } = board.tasks.find((t) => t.id === id).evaluation;
    const { findings } = [...board.tasks[0].reviews, ...(board.tasks[0].clarifications ?? [])].find((r) => r.key === review);
    assert.equal(next().action, "evaluate");
    assert.equal(cli(["startup"]).evaluations.pending, 1);
    assert.ok(cli(["ready"]).ready.includes(task.id));
    run(task.id, id === "R" ? 2 : 1, commit, { attempt: task.attempts.at(-1)?.key },
      JSON.stringify({ review, reviewerAttempt, commit, evidenceDigest, proof: "Probed the assigned result.",
        ...(findings.length && { decision: "continue", reason: "Independent probe confirms the loss.",
          nextStrategy: correction(findings).remedy }),
        priorities: correction(findings).priorities }));
    assert.equal(cli(["startup"]).evaluations.pending, 0);
  };
  const from = (key) => ({ reviewer: key + "-thread", reviewerAttempt: key });
  const result = { id: "W", attempt: run("W", 0, first), commit: first };
  accept(result);
  const input = {
    ...result, workerRepo: worker, integrationRepo: project, expectedHead: base, expectedBranch: "main",
  };
  const head = () => git(project, "rev-parse", "HEAD");
  const checkout = (commit) => git(worker, "checkout", "-q", commit);
  return {
    cli, send, run, accept, next, evaluate, from, target, result, input, head, checkout, proposal, base, first, second,
  };
}

test("the packaged skill takes one result from evidence request to preflight through its CLI", (t) => {
  const {
    cli, send, run, accept, next, evaluate, from, target, result, input, head, proposal, base, first, second,
  } = packaged(t);
  const attempt = run("R", 1, first);
  const bare = { ...result, ...from(attempt), proof: "looks unsafe" };
  send("review", { ...bare, reject: true, findings: ["might race"] }, /needs clarification/);
  send("review", { ...bare, reject: false, findings: [] }, /needs clarification/);
  assert.equal(next().action, "review");
  send("review", { ...bare, ...verdict(question("race")) });
  evaluate();
  assert.equal(next().action, "clarify");
  cli(["preflight"], input, /fresh verdict/);
  cli(["landing-request"], input, /fresh verdict/);
  send("review", { ...bare, proof: "forced order", ...verdict(blocker("race")) });
  evaluate();
  let state = cli(["show"]).tasks[0];
  assert.deepEqual([state.state, state.rejections, state.corrections], ["blocked", 1, 0]);
  const retry = { attempt: result.attempt };
  const deferred = correction(["race"], { baseline: first });
  deferred.priorities[0].benefit = "modest";
  const report = cli(["triage"], {
    reviewEvidence: state.reviews.at(-1).reviewEvidence,
    priorities: deferred.priorities,
  });
  assert.equal(report.decisions[0].decision, "defer");
  send("reserve", {
    ...retry, id: "W", proposal, base, catalog, target: target(0), strategy: "again", why: "fit",
    correction: deferred,
  }, /defer/);
  assert.deepEqual(cli(["show"]).tasks[0], state);
  send("reserve", {
    ...retry, id: "W", proposal, base, catalog, target: target(0), strategy: "again", why: "fit",
  }, /Reproduce the problem first/);
  const fixed = {
    id: "W",
    commit: second,
    attempt: run("W", 0, second, {
      ...retry,
      correction: correction(["race"], { baseline: first }),
    }),
  };
  state = cli(["show"]).tasks[0];
  assert.deepEqual([state.rejections, state.corrections, state.attempts.length], [1, 1, 2]);
  accept(fixed);
  assert.equal(next().action, "review");
  assert.equal(next().priorObjections.length, 1);
  const stale = { ...fixed, ...from(attempt), proof: "old inspection", ...verdict() };
  send("review", stale, /exact result/);
  const recheck = run("R", 1, second, { attempt });
  send("review", { ...stale, ...from(recheck), proof: "probe passes" });
  evaluate();
  assert.equal(next().action, "preflight");
  // The worker checkout holds both commits. Destination history is unchanged by preflight.
  cli(["preflight"], input, /Stale worker result/);
  assert.equal(cli(["preflight"], { ...input, ...fixed }).mode, "merge");
  assert.equal(head(), base);
});

test("the packaged skill refuses preflight and landing while another review's check fails", (t) => {
  const { cli, send, run, next, evaluate, from, result, input, head, checkout, base, first } = packaged(t, 2);
  checkout(first);
  const own = { id: "R", attempt: run("R", 1, first), commit: first };
  const other = { id: "S", attempt: run("S", 2, first), commit: first };
  const refused = (pattern) => {
    assert.equal(next().ready, false);
    cli(["preflight"], input, pattern);
    cli(["landing-request"], input, pattern);
  };
  send("check", { ...own, unavailable: true, proof: "No simulator" });
  send("check", { ...other, pass: true, proof: "Titles match" });
  send("review", { ...result, ...from(other.attempt), proof: "read", ...verdict() });
  evaluate("S");
  refused(/review R could not run/);
  send("check", { ...own, pass: false, proof: "Two rows gave one" });
  refused(/review R failed/);
  const again = { reviewEvidence: evidence([observation("titles")]), reject: false, findings: [] };
  send("review", { ...result, ...from(other.attempt), proof: "read again", ...again });
  evaluate("S");
  refused(/review R failed/);
  send("check", { ...own, pass: true, proof: "Two rows gave two" });
  assert.equal(next().action, "preflight");
  assert.equal(cli(["preflight"], input).mode, "merge");
  assert.equal(cli(["landing-request"], input).op, "approve-landing");
  assert.equal(head(), base);
});

test("the packaged skill takes an unchanged result from an answered request to a fresh review", (t) => {
  const {
    cli, send, run, next, evaluate, from, result, input, head, checkout, base, first,
  } = packaged(t, 2);
  checkout(first);
  const attempt = run("R", 1, first);
  const asked = send("review", {
    ...result, ...from(attempt), proof: "forced order", ...verdict(blocker("race"), question("trace")),
  });
  evaluate();
  const work = {
    ...result,
    attempt: run("W", 0, first, {
      attempt: result.attempt,
      correction: correction(["race"], { baseline: first }),
    }),
  };
  const target = { ...input, ...work };
  const refused = (pattern) => {
    cli(["preflight"], target, pattern);
    cli(["landing-request"], target, pattern);
  };
  const by = { ...work, review: asked.key, ...from(attempt) };
  send("dispute", { ...work, review: asked.key, findings: ["race"], proof: "0 of 5", reason: "ask" });
  send("resolve", { ...by, proof: "traced", reason: "wrong fixture" });
  send("check", { ...work, pass: true, proof: "node --test" });
  assert.equal(next().action, "clarify");
  send("accept", { ...work, reason: "checked" }, /evidence request/);
  const late = { ...work, ...from(attempt), proof: "trace", ...verdict(observation("trace")) };
  send("review", late, /fresh independent review/);
  refused(/record it with answer/);
  const answer = { ...by, question: "trace", ...settled };
  send("answer", { ...answer, reviewer: "lead" }, /original reviewer/);
  send("answer", answer);
  send("answer", answer, /outstanding evidence request/);
  refused(/local acceptance/);
  send("accept", { ...work, reason: "checked" });
  refused(/clean review/);
  const state = cli(["show"]).tasks[0];
  assert.deepEqual([state.rejections, state.corrections, state.answers.length], [1, 1, 1]);
  const other = run("S", 2, first);
  send("review", { ...work, ...from(other), proof: "probe passes", ...verdict() });
  evaluate("S");
  assert.equal(next().action, "preflight");
  assert.equal(cli(["landing-request"], target).op, "approve-landing");
  assert.equal(head(), base);
});

test("DEFER activation preserves base mixed-report carry before activation and enforces explicit owner decisions when activated", () => {
  const s = start({ ...bind, goal: "defer hold check" });
  // Replay the original pre-upgrade policy contract.
  delete s.runProtocol;
  const env = { catalog, verifyBase: () => {} };
  const send = (op, fields = {}) => {
    const e = { ...bind, rev: s.revision, key: "k" + s.revision, op, ...(s.revision && { session: s.history[0].at }), ...fields };
    apply(s, e, env);
    return e;
  };
  const get = (id) => s.tasks.find((t) => t.id === id);
  const last = (id) => get(id).attempts.at(-1);
  send("init");
  const tasks = [
    { id: "W", title: "W", role: "implementation", deps: [], scope: "code", checks: "test", base: sha, repository: "/repo", branch: "main", why: "w", target: targetOf(0), reviewWorkflow: "pull-request" },
    { id: "R", title: "R", role: "review", deps: ["W"], scope: "code", checks: "test", base: sha, repository: "/repo", branch: "main", why: "r", target: targetOf(1) },
    { id: "E", title: "E", role: "evaluation", deps: ["R"], scope: "code", checks: "test", base: sha, repository: "/repo", branch: "main", why: "e", target: targetOf(2) },
  ];
  const proposal = send("propose", { tasks }).key;
  send("approve", { proposal, reason: "owner" });
  const run = (id, commit, result = "done") => {
    const k = send("reserve", { id, proposal, base: sha, target: get(id).assignment.target, strategy: "s" + s.revision, why: "fit", ...(last(id) && { attempt: last(id).key }) }).key;
    send("launch", { id, proposal, attempt: k });
    send("reconcile", {
      id, attempt: k, commit, result, executedModel: "m", source: "wake", clientRequestId: last(id).clientRequestId,
      native: { taskId: k + "-t", childThreadId: k + "-th", status: "completed", workState: "result_available", hasPendingChildRuns: false },
    });
  };
  run("W", sha);
  const work = () => ({ id: "W", attempt: last("W").key, commit: get("W").commit });
  send("check", { ...work(), pass: true, proof: "ok" });
  send("accept", { ...work(), reason: "ok" });
  run("R", sha);
  const rev = send("review", {
    ...work(), reviewer: last("R").childThreadId, reviewerAttempt: last("R").key, proof: "probe",
    ...verdict(blocker("a"), blocker("b"), observation("c")),
  });
  const q = get("R").evaluation;
  run("E", sha, JSON.stringify({
    review: q.review, reviewerAttempt: q.reviewerAttempt, commit: sha, evidenceDigest: q.evidenceDigest,
    proof: "checked",
    priorities: [
      { id: "a", exposure: "routine", severity: "material", recovery: "difficult", benefit: "substantial", approach: "distinct", reason: "Material defect." },
      { id: "b", exposure: "exceptional", severity: "minor", recovery: "practical", benefit: "modest", approach: "distinct", reason: "Rare minor defect." },
    ],
  }));

  // Pre-activation: base mixed-report behavior proceeds on fix-now `a` and carries `b`.
  assert.equal(isDeferralProtocolActive(s), false);
  const preScope = correctionScope(s, get("W"), false);
  assert.equal(preScope.blocked, false);
  assert.deepEqual(preScope.findings, ["a"]);
  assert.deepEqual(preScope.pending, ["b"]);

  // Explicit activation via options or the saved run protocol holds unapproved DEFER `b` even with a failed check.
  assert.equal(correctionScope(s, get("W"), true, { deferralProtocol: true }).blocked, true);
  s.runProtocol = 3;
  assert.equal(isDeferralProtocolActive(s), true);
  assert.equal(correctionScope(s, get("W"), true).blocked, true);
  assert.deepEqual(correctionScope(s, get("W"), true).unapprovedDeferrals, ["b"]);

  // Owner explicitly directs fix-now on `b` -> both `a` and `b` proceed while workflow stays pull-request.
  const { allowedDecisions: _u, ...req } = deferralRequest(s, { id: "W", review: rev.key, finding: "b" });
  applyDeferralDecision(s, { ...req, key: "owner-fix-b", decision: "fix-now", authority: "owner", reason: "Fix b too" });
  const scope = correctionScope(s, get("W"), false);
  assert.equal(scope.blocked, false);
  assert.deepEqual(scope.findings.sort(), ["a", "b"]);
  assert.equal(get("W").assignment.reviewWorkflow, "pull-request");
});

test("real CLI verifies both pre-activation and activated mixed-report protocol states across restart, reserve, change and clean recheck", (t) => {
  const tlPath = join(process.cwd(), "teamlead-v2", "tl.mjs");
  const runScenario = (mode, legacy = true) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "tl-defer-cli-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, "home");
    const repo = join(root, "repo");
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      T3CODE_THREAD_ID: "lead",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
    };
    execFileSync("mkdir", ["-p", home, repo]);
    const git = (...a) => execFileSync("git", a, { cwd: repo, env, encoding: "utf8" }).trim();
    git("init", "-qb", "main");
    writeFileSync(join(repo, ".gitignore"), ".teamlead/\n");
    git("add", ".gitignore");
    git("commit", "-qm", "init");
    const baseSha = git("rev-parse", "HEAD");
    const tl = (args, input) => {
      const r = spawnSync(process.execPath, [tlPath, ...args], { cwd: repo, env, input, encoding: "utf8" });
      return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
    };
    const boardPath = () => {
      const baseDir = join(repo, ".teamlead", "v2");
      const files = execFileSync("find", [baseDir, "-name", "board.json"], { encoding: "utf8" }).trim().split("\n");
      return files[0];
    };
    const loadBoard = () => JSON.parse(readFileSync(boardPath(), "utf8"));
    const saveBoard = (b) => writeFileSync(boardPath(), JSON.stringify(b, null, 2));
    const cat = {
      environmentId: "local",
      inheritedProviderInstanceId: "codex",
      inheritedModel: "model",
      providers: ["codex", "claude", "antigravity"].map((id) => ({
        providerInstanceId: id,
        driverKind: id,
        enabled: true,
        canRunChildTask: true,
        models: [{ id: "model" }],
      })),
    };
    const T = (p) => ({ providerInstanceId: p, model: "model", options: {} });
    let rev = 0;
    let n = 0;
    let session;
    const baseEv = { lead: "lead", environment: "local", project: repo };
    const send = (op, d = {}, must = true) => {
      const e = {
        ...baseEv,
        op,
        key: op + "-" + ++n,
        rev,
        ...(session && { session }),
        ...d,
        ...(["propose", "reserve", "launch"].includes(op) && { catalog: cat }),
      };
      const r = tl(["event"], JSON.stringify(e));
      if (r.code) {
        if (must) throw Error(op + ": " + r.err);
        return { op, exit: r.code, err: r.err };
      }
      rev = JSON.parse(r.out).revision;
      if (!session) session = loadBoard().history[0].at;
      return { op, exit: 0, key: e.key };
    };
    const get = (id) => loadBoard().tasks.find((task) => task.id === id);
    const last = (id) => get(id).attempts.at(-1);
    const mk = (id, role, p, deps = []) => ({
      id, role, deps, title: id, scope: "export", checks: "compare", repository: repo,
      base: baseSha, branch: "main", target: T(p), why: "w", host: "local",
      ...(role === "implementation" && { reviewWorkflow: "teamlead", writePaths: ["src"] }),
    });
    send("init", { goal: "cli deferral test" });
    if (legacy) {
      const prior = loadBoard();
      delete prior.runProtocol;
      saveBoard(prior);
    }
    const proposal = send("propose", {
      tasks: [mk("W", "implementation", "codex"), mk("R", "review", "claude", ["W"]), mk("E", "evaluation", "antigravity", ["R"])],
    }).key;
    send("approve", { proposal, reason: "ok" });
    const run = (id, commit, result = "done", extra = {}) => {
      const k = send("reserve", {
        id, proposal, base: baseSha, target: T(get(id).assignment.target.providerInstanceId),
        strategy: "s" + n, why: "w", host: "local", ...(last(id) && { attempt: last(id).key }), ...extra,
      }).key;
      send("launch", { id, proposal, attempt: k });
      send("reconcile", {
        id, attempt: k, commit, result, executedModel: "model", source: "wake",
        clientRequestId: last(id).clientRequestId,
        native: { taskId: k + "t", childThreadId: k + "c", childRunId: k + "r", status: "completed", workState: "result_available", hasPendingChildRuns: false },
      });
    };
    const c1 = "b".repeat(40);
    const c2 = "c".repeat(40);
    const ex = () => ({ id: "W", attempt: last("W").key, commit: get("W").commit });
    run("W", c1);
    send("check", { ...ex(), pass: true, proof: "ok" });
    send("accept", { ...ex(), reason: "ok" });
    run("R", c1);
    const ids = mode === "defer-only" ? ["minor"] : ["data", "minor"];
    const reviewKey = send("review", {
      ...ex(), reviewer: last("R").childThreadId, reviewerAttempt: last("R").key, proof: "trace",
      reject: true, findings: ids,
      reviewEvidence: { version: 1, verdict: "block", items: ids.map((id) => blocker(id)), checksNotRun: [] },
    }).key;
    const pr = (id, benefit = "substantial") => ({
      id, exposure: "routine", severity: "material", recovery: "difficult", benefit, approach: "distinct", reason: "defect",
    });
    const q = get("R").evaluation;
    run("E", c1, JSON.stringify({
      review: q.review, reviewerAttempt: q.reviewerAttempt, commit: q.commit, evidenceDigest: q.evidenceDigest,
      proof: "checked", priorities: ids.map((id) => pr(id, id === "minor" ? "modest" : "substantial")),
      ...(!legacy && { decision: "continue", nextStrategy: "read both", reason: "impact verified" }),
    }));
    const fix = (f) => ({
      baseline: c1, findings: f, priorities: f.map((id) => pr(id)),
      cause: "off by one", remedy: "read both", reproduction: "second row missing", control: "one row works",
    });
    const ready = () => JSON.parse(tl(["ready", "--stdin"], JSON.stringify({ catalog: cat })).out);
    const integ = () => JSON.parse(tl(["integration", "W"]).out);
    return { tl, send, get, last, run, ex, fix, ready, integ, loadBoard, saveBoard, reviewKey, c1, c2 };
  };

  // 1. Pre-activation standalone CLI: mixed report advances via reserve or change, carries minor across restart, blocks generic clean recheck.
  for (const pathMode of ["change", "reserve"]) {
    const cli = runScenario("mixed");
    assert.equal(cli.integ().action, "correct");
    assert.deepEqual(cli.ready().ready, ["W"]);
    if (pathMode === "change") {
      assert.equal(cli.send("change", { ...cli.ex(), commit: cli.c2, correction: cli.fix(["data"]) }).exit, 0);
    } else {
      cli.run("W", cli.c2, "fixed data", { correction: cli.fix(["data"]) });
    }
    assert.equal(cli.get("W").commit, cli.c2);
    assert.deepEqual(cli.get("W").carry, ["minor"]);
    // After restart (each CLI call reloads board.json), generic clean recheck cannot erase carried `minor`.
    cli.send("check", { ...cli.ex(), pass: true, proof: "rechecked" });
    cli.send("accept", { ...cli.ex(), reason: "ok" });
    cli.run("R", cli.c2);
    cli.send("review", {
      ...cli.ex(), reviewer: cli.last("R").childThreadId, reviewerAttempt: cli.last("R").key,
      proof: "generic clean", reject: false, findings: [],
      reviewEvidence: { version: 1, verdict: "approve", items: [], checksNotRun: [] },
    });
    const q2 = cli.get("R").evaluation;
    cli.run("E", cli.c2, JSON.stringify({
      review: q2.review, reviewerAttempt: q2.reviewerAttempt, commit: q2.commit,
      evidenceDigest: q2.evidenceDigest, proof: "checked", priorities: [],
    }));
    assert.equal(cli.integ().ready, false);
    assert.equal(cli.integ().action, "review");
    assert.deepEqual(cli.integ().revisit, ["minor"]);
    // Explicitly addressing `minor` on the new result clears carry and unlocks readiness.
    cli.send("review", {
      ...cli.ex(), reviewer: cli.last("R").childThreadId, reviewerAttempt: cli.last("R").key,
      proof: "explicitly checked minor", reject: false, findings: [],
      reviewEvidence: {
        version: 1, verdict: "approve",
        items: [{ id: "minor", disposition: "observation", reason: "Verified minor stays acceptable on new result" }],
        checksNotRun: [],
      },
    });
    const q3 = cli.get("R").evaluation;
    cli.run("E", cli.c2, JSON.stringify({
      review: q3.review, reviewerAttempt: q3.reviewerAttempt, commit: q3.commit,
      evidenceDigest: q3.evidenceDigest, proof: "checked", priorities: [],
    }));
    assert.equal(cli.integ().ready, true);
    assert.deepEqual(cli.integ().revisit, []);
  }

  // 2. Contrasting control: pre-activation defer-only report NEVER silently defers or advances.
  {
    const cli = runScenario("defer-only");
    assert.equal(cli.integ().action, "clarify");
    assert.deepEqual(cli.ready().ready, []);
    assert.equal(cli.send("change", { ...cli.ex(), commit: cli.c2, correction: cli.fix(["minor"]) }, false).exit, 1);
  }

  // 3. New sessions enforce the owner decision without a feature flag.
  {
    const cli = runScenario("mixed", false);
    assert.equal(cli.integ().action, "clarify");
    assert.deepEqual(cli.ready().ready, []);
    const blockedChange = cli.send("change", { ...cli.ex(), commit: cli.c2, correction: cli.fix(["data"]) }, false);
    assert.equal(blockedChange.exit, 1);
    assert.match(blockedChange.err, /owner's explicit deferral decision.*minor/i);
    assert.ok(!/ronny/i.test(blockedChange.err));

    const req = JSON.parse(cli.tl(["deferral-request"], JSON.stringify({
      id: "W", review: cli.reviewKey, finding: "minor",
    })).out);
    cli.send(req.op, { ...req, decision: "approve-defer", authority: "owner",
      reason: "Owner defers minor while fixing data loss" });

    assert.equal(cli.integ().action, "correct");
    assert.deepEqual(cli.ready().ready, ["W"]);
    assert.equal(cli.send("change", { ...cli.ex(), commit: cli.c2, correction: cli.fix(["data"]) }).exit, 0);
    assert.equal(cli.get("W").commit, cli.c2);
    assert.deepEqual(cli.get("W").carry ?? [], []);
    assert.equal(cli.get("W").resolved, undefined);
    // Clean recheck is sufficient after the owner decision.
    cli.send("check", { ...cli.ex(), pass: true, proof: "rechecked" });
    cli.send("accept", { ...cli.ex(), reason: "ok" });
    cli.run("R", cli.c2);
    cli.send("review", {
      ...cli.ex(), reviewer: cli.last("R").childThreadId, reviewerAttempt: cli.last("R").key,
      proof: "generic clean", reject: false, findings: [],
      reviewEvidence: { version: 1, verdict: "approve", items: [], checksNotRun: [] },
    });
    const q2 = cli.get("R").evaluation;
    cli.run("E", cli.c2, JSON.stringify({
      review: q2.review, reviewerAttempt: q2.reviewerAttempt, commit: q2.commit,
      evidenceDigest: q2.evidenceDigest, proof: "checked", priorities: [],
    }));
    assert.equal(cli.integ().ready, true);
    assert.deepEqual(cli.integ().revisit ?? [], []);
  }
});
