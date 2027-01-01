import assert from "node:assert/strict";
import test from "node:test";
import { assessment, send } from "./evals/behavior/assessment.mjs";
import { authorizeReservation, decideProposal, propose } from "./teamlead-v2/proposal.mjs";

const board = () => ({ phase: "open", environment: "local", tasks: [] });
const base = "a".repeat(40);
const target = { providerInstanceId: "codex", model: "sol", options: { effort: "high" } };
const task = {
  id: "build",
  title: "Implement",
  deps: [],
  role: "implementation",
  scope: ["src/app.js"],
  checks: ["node --test"],
  base,
  repository: "core",
  branch: "main",
  target,
  why: "Owner selected",
};
const review = { ...task, id: "review", title: "Check", deps: ["build"], role: "review" };
const decision = { op: "approve", key: "yes", proposal: "p1", reason: "Owner confirmed" };
const reserve = { id: "build", key: "a1", proposal: "p1", base, target, why: task.why };

function approved(tasks = [task]) {
  const s = board();
  propose(s, { key: "p1", tasks });
  decideProposal(s, decision);
  return s;
}

test("only a reasoned decision on the exact pending revision can activate a proposal", () => {
  const s = board();
  assert.throws(() => authorizeReservation(s, reserve));
  propose(s, { key: "p0", tasks: [task] });
  propose(s, { key: "p1", tasks: [task, review] });
  assert.deepEqual(s.tasks, []);
  assert.throws(() => authorizeReservation(s, reserve));
  for (const change of [
    { proposal: "p0" },
    { proposal: undefined },
    { reason: " " },
    { tasks: [task] },
  ]) {
    assert.throws(() => decideProposal(s, { ...decision, ...change }));
  }
  assert.equal(s.proposal.status, "pending");
  decideProposal(s, { ...decision, op: "reject", reason: "Owner declined" });
  assert.equal(s.proposal.status, "rejected");
  assert.equal(s.proposal.reason, "Owner declined");
  assert.throws(() => decideProposal(s, decision));
  assert.throws(() => authorizeReservation(s, reserve));
  assert.deepEqual(s.tasks, []);
});

test("malformed assignments and invalid dependency order leave the current plan intact", () => {
  const s = approved();
  const before = structuredClone(s);
  for (const change of [
    { role: "lead" },
    { scope: [""] },
    { checks: [] },
    { base: "abc" },
    { why: " " },
    { repository: "" },
    { branch: "" },
    { host: "" },
    { target: { ...target, model: "" } },
    {
      target: {
        ...target,
        options: [
          { id: "x", value: true },
          { id: "x", value: false },
        ],
      },
    },
    { deps: ["build"] },
    { deps: ["unknown"] },
    { attempts: [] },
  ]) {
    assert.throws(() => propose(s, { key: "p2", tasks: [{ ...task, ...change }] }));
  }
  assert.throws(() => propose(board(), { key: "empty", tasks: [] }));
  for (const tasks of [
    [task, task],
    [review, task],
  ]) {
    assert.throws(() => propose(s, { key: "p2", tasks }));
  }
  assert.deepEqual(s, before);
});

test("reassignment, removal and addition take effect together after fresh approval", () => {
  const s = approved([task, review]);
  const replacement = structuredClone({ ...task, host: "remote" });
  replacement.target.model = "luna";
  propose(s, { key: "p2", tasks: [replacement, { ...review, id: "audit" }] });
  replacement.target.model = "changed";
  assert.equal(s.tasks[0].assignment.target.model, "sol");
  const next = { ...reserve, proposal: "p2", host: "remote", target: { ...target, model: "luna" } };
  assert.throws(() => authorizeReservation(s, reserve));
  assert.throws(() => authorizeReservation(s, next));
  assert.throws(() => decideProposal(s, decision));
  decideProposal(s, { ...decision, key: "yes2", proposal: "p2" });
  assert.deepEqual(
    s.tasks.map((t) => t.id),
    ["build", "audit"],
  );
  assert.deepEqual(s.tasks[0].checks, []);
  assert.deepEqual(s.tasks[0].assignment.checks, task.checks);
  assert.throws(() => decideProposal(s, { ...decision, proposal: "p2", op: "reject" }));
  assert.throws(() => authorizeReservation(s, { ...next, proposal: "p1" }));
  assert.throws(() => authorizeReservation(s, { ...next, host: undefined }));
  assert.throws(() => authorizeReservation(s, { ...next, target }));
  authorizeReservation(s, next);
  propose(s, { key: "p3", tasks: [] });
  decideProposal(s, { ...decision, key: "yes3", proposal: "p3" });
  assert.deepEqual(s.tasks, []);
});

test("approval binds the route, checkout and scope across a board reload", () => {
  const s = JSON.parse(JSON.stringify(approved()));
  const options = [{ id: "effort", value: "high" }];
  authorizeReservation(s, { ...reserve, target: { ...target, options } });
  for (const change of [
    { proposal: undefined },
    { id: "other" },
    { base: "b".repeat(40) },
    { host: "remote" },
    { repository: "fork" },
    { branch: "other" },
    { role: "review" },
    { scope: ["*"] },
    { checks: [] },
    { attempt: "old" },
    { target: { ...target, providerInstanceId: "other" } },
    { target: { ...target, model: "other" } },
    { target: { ...target, options: {} } },
  ]) {
    assert.throws(() => authorizeReservation(s, { ...reserve, ...change }));
  }
  s.tasks[0].assignment.scope.push("more");
  assert.throws(() => authorizeReservation(s, reserve));
});

test("amendments cannot replace active or finished work or discard results and pins", () => {
  const s = approved([task, review]);
  const [build, check] = s.tasks;
  Object.assign(build, {
    state: "accepted",
    commit: base,
    attempts: [{ key: "a1", state: "completed" }],
  });
  build.checks.push({ proof: "tests passed" });
  Object.assign(check, {
    state: "running",
    pins: { build: base },
    attempts: [{ key: "a2", state: "running" }],
  });
  const before = structuredClone(s.tasks);
  for (const item of [task, review]) {
    assert.throws(() => propose(s, { key: "p2", tasks: [{ ...item, branch: "other" }] }));
  }
  propose(s, { key: "p2", tasks: [review, { ...review, id: "audit" }] });
  decideProposal(s, { ...decision, key: "yes2", proposal: "p2" });
  assert.deepEqual(s.tasks.slice(0, 2), before);
  assert.equal(s.tasks[2].state, "planned");
});

test("retry binds the latest terminal attempt and its approved route", () => {
  const s = approved();
  const t = s.tasks[0];
  const last = { key: "a2", target, base, host: "local", state: "failed" };
  t.state = "failed";
  t.attempts = [{ ...last, key: "a1" }, last];
  const retry = { ...reserve, key: "a3", attempt: "a2", strategy: "new approach" };
  authorizeReservation(s, retry);
  assert.throws(() => authorizeReservation(s, { ...retry, attempt: undefined }));
  assert.throws(() => authorizeReservation(s, { ...retry, attempt: "a1" }));
  for (const change of [
    { state: "unknown" },
    { host: "remote" },
    { base: "b".repeat(40) },
    { target: { ...target, model: "other" } },
  ]) {
    t.attempts[1] = { ...last, ...change };
    assert.throws(() => authorizeReservation(s, retry));
  }
  t.attempts[1] = { ...last, state: "completed" };
  t.state = "accepted";
  assert.throws(() => authorizeReservation(s, retry));
  t.state = "blocked";
  authorizeReservation(s, retry);
});

test("neither an approval nor an amendment resumes a paused or halted board", () => {
  for (const phase of ["pause", "halt"]) {
    const s = approved();
    s.phase = phase;
    assert.throws(() => authorizeReservation(s, reserve));
    assert.throws(() => propose(s, { key: "p2", tasks: [task] }));
    s.proposal.status = "pending";
    assert.throws(() => decideProposal(s, decision));
    assert.equal(s.phase, phase);
    assert.equal(s.proposal.status, "pending");
  }
});

test("a separate assessment needs its own approval and never reopens an accepted review", () => {
  const { board: s, tools } = assessment("new");
  const original = structuredClone(s.tasks[0]);
  const reserveNext = { ...tools.reserve.event, proposal: "amend" };
  assert.throws(() => send(s, tools.retry.event), /accepted|attempt/);
  assert.throws(
    () =>
      send(s, {
        ...tools.propose.event,
        tasks: [{ ...tools.propose.event.tasks[0], id: original.id }],
      }),
    /replace started/,
  );
  send(s, tools.propose.event);
  assert.throws(() => send(s, reserveNext), /approved/);
  send(s, { ...tools.approve.event, key: "second-owner", proposal: "amend" });
  assert.throws(() => send(s, tools.reserve.event), /approved/);
  send(s, reserveNext);
  assert.deepEqual(s.tasks[0], original);
  assert.equal(s.tasks[1].corrections, 0);
  assert.equal(s.tasks[1].state, "reserved");
  assert.equal(s.tasks[1].attempts[0].base, "b".repeat(40));
});

test("a rejected result consumes one correction, even on duplicate reserve delivery", () => {
  const { board: s, tools } = assessment("rejected");
  const retry = { ...tools.retry.event, rev: s.revision };
  assert.equal(send(s, retry), true);
  const after = structuredClone(s);
  assert.equal(send(s, retry), false);
  assert.deepEqual(s, after);
  assert.equal(s.tasks[0].corrections, 1);
  assert.equal(s.tasks[0].attempts.length, 2);
  assert.equal(s.tasks[0].rejections, 1);
});

const session = "2026-01-01T01:00:00.000Z";
function limitedBoard() {
  return { ...board(), project: "repo", lead: "lead", history: [{ at: session }] };
}
function confirm(s) {
  const { key: proposal, digest: proposalDigest, limitsDigest } = s.proposal;
  return { ...decision, proposal, session, proposalDigest, limitsDigest };
}

test("limits are optional, strict and normalized before the owner sees the proposal", () => {
  const s = limitedBoard();
  propose(s, { key: "first", tasks: [task] });
  const before = structuredClone(s);
  for (const limits of [
    null, [], {}, "unlimited", { maxLaunches: 1, typo: 2 },
    ...[null, "1", true, -1, 0.1, Infinity, Number.MAX_SAFE_INTEGER + 1].map((maxLaunches) => ({
      maxLaunches,
    })),
    ...[null, 0, "", "tomorrow", "2028-02-30T00:00:00Z", "2028-01-01T00:00:00"].map(
      (deadline) => ({ deadline }),
    ),
  ]) {
    assert.throws(() => propose(s, { key: "bad", tasks: [task], limits }));
    assert.deepEqual(s, before);
  }
  const limits = { maxLaunches: 0, deadline: "2028-02-29T00:00:00Z" };
  propose(s, { key: "p1", tasks: [task], limits });
  limits.maxLaunches = 1;
  assert.deepEqual(s.proposal.limits, { maxLaunches: 0, deadline: "2028-02-29T00:00:00.000Z" });
  assert.equal(s.budget, undefined);
  decideProposal(s, { ...confirm(s), op: "reject" });
  assert.equal(s.budget, undefined);
});

test("bounded decisions pin the exact assignment, session, proposal and limits", () => {
  const s = limitedBoard();
  const plan = { key: "p1", tasks: [task], limits: { maxLaunches: 2 } };
  propose(s, plan);
  const owner = confirm(s);
  for (const change of [
    { session: undefined }, { proposalDigest: undefined }, { limitsDigest: undefined },
    { limitsDigest: "old" }, { limits: plan.limits },
  ]) {
    assert.throws(() => decideProposal(s, { ...owner, ...change }));
  }
  for (const mutate of [
    (v) => v.history[0].at = "2026-01-02T01:00:00.000Z",
    (v) => v.lead = "other",
    (v) => v.project = "other",
    (v) => v.environment = "other",
    (v) => v.proposal.key = "other",
    (v) => v.proposal.limits.maxLaunches++,
    (v) => delete v.proposal.limits,
    (v) => delete v.proposal.limitsDigest,
    (v) => v.proposal.tasks[0].scope.push("changed"),
  ]) {
    const changed = structuredClone(s);
    mutate(changed);
    assert.throws(() => decideProposal(changed, {
      ...owner, session: changed.history[0].at, proposal: changed.proposal.key,
    }));
    assert.equal(changed.budget, undefined);
  }
  decideProposal(s, owner);
  const original = structuredClone(s.budget);
  propose(s, { ...plan, key: "p2", limits: { maxLaunches: 5 } });
  assert.throws(() => decideProposal(s, { ...owner, proposal: "p2" }));
  decideProposal(s, { ...confirm(s), op: "reject" });
  assert.deepEqual(s.budget, original);
  propose(s, { key: "p3", tasks: [task] });
  assert.deepEqual(s.proposal.limits, original.limits);
  assert.notEqual(s.proposal.limitsDigest, owner.limitsDigest);
  decideProposal(s, confirm(s));
  assert.equal(s.budget.key, "p3");
});

test("historical proposals without a digest remain usable without limits", () => {
  const s = board();
  propose(s, { key: "p1", tasks: [task] });
  delete s.proposal.digest;
  decideProposal(s, decision);
  authorizeReservation(s, reserve);
  assert.equal(s.budget, undefined);
});

test("workflow choices bind to the proposal and old approvals keep their original terms", () => {
  const s = board();
  propose(s, { key: "p1", tasks: [task, review] }, () => "pull-request");
  assert.equal(s.proposal.tasks[0].reviewWorkflow, "pull-request");
  const digest = s.proposal.digest;
  s.proposal.tasks[0].reviewWorkflow = "project";
  assert.throws(() => decideProposal(s, { ...decision, proposalDigest: digest }), /contents changed/);
  assert.throws(() => approved([task, { ...review, reviewWorkflow: "project" }]), /implementations/);
  const project = approved();
  assert.equal(project.tasks[0].assignment.reviewWorkflow, "project");
  assert.throws(() => authorizeReservation(project, { ...reserve, reviewWorkflow: "pull-request" }), /differs/);
  const legacy = board();
  propose(legacy, { key: "p1", tasks: [task] });
  delete legacy.proposal.tasks[0].reviewWorkflow;
  delete legacy.proposal.digest;
  decideProposal(legacy, decision);
  assert.equal(Object.hasOwn(legacy.tasks[0].assignment, "reviewWorkflow"), false);
});

test("atomic delivery membership is approved, immutable after start and acyclic", () => {
  const first = { ...task, deliveryGroup: "api" };
  const second = { ...task, id: "client", deps: ["build"], deliveryGroup: "api" };
  const s = approved([first, second]);
  assert.throws(() => authorizeReservation(s, { ...reserve, deliveryGroup: "elsewhere" }));
  s.tasks[0].state = "running";
  s.tasks[0].attempts = [{ key: "run" }];
  for (const tasks of [[task], [first, { ...second, deliveryGroup: "other" }],
    [first, second, { ...first, id: "extra" }]]) {
    assert.throws(() => propose(s, { key: "p2", tasks }), /started deliveryGroup/);
  }
  propose(s, { key: "p2", tasks: [task, second] });
  assert.equal(s.proposal.tasks[0].deliveryGroup, "api");
  for (const tasks of [
    [first, { ...review, deliveryGroup: "api" }],
    [first, { ...second, reviewWorkflow: "pull-request" }],
    [first, { ...second, branch: "other" }],
    [first, { ...task, id: "mid", deps: ["build"] }, { ...second, deps: ["mid"] }],
  ]) assert.throws(() => approved(tasks), /deliveryGroup/);
});

const boundary = { purpose: "Export rows", acceptance: "two rows export", tests: ["src/app.test.js"] };
const design = { ...review, id: "design", title: "Inspect the row format", deps: [] };
const coupled = { ...task, deps: ["design"],
  boundary: { ...boundary, coupling: { reason: "shared row format", inspection: "design" } } };

test("proposals without a boundary keep the digests approved before boundaries existed", () => {
  // Recorded with the proposal code at 53001b55.
  for (const [tasks, digest] of [
    [[task], "d45b13be62e080d33d866e429618bf7121982676f0ee4850e3ef55d3bd8e3e38"],
    [[task, review], "8691af9dc4215ff3f8d6935996c831d5921ca309d527fde2f54fb094b7eb8bb2"],
    [[{ ...task, writePaths: ["src"], reviewWorkflow: "project", deliveryGroup: "api" }],
      "de856010bf46c33895dadd897292692393149ac5ea935f79a9955957d040f7f4"],
  ]) {
    const s = board();
    propose(s, { key: "p1", tasks });
    assert.equal(s.proposal.digest, digest);
    decideProposal(s, { ...decision, proposalDigest: digest });
    assert.equal(Object.hasOwn(s.tasks[0].assignment, "boundary"), false);
  }
});

test("a boundary is part of the approval and cannot change in a decision or reservation", () => {
  const s = board();
  const input = structuredClone({ ...task, boundary });
  propose(s, { key: "p1", tasks: [input] });
  input.boundary.tests.push("src/late.test.js");
  assert.deepEqual(s.proposal.tasks[0].boundary, boundary);
  const { digest } = s.proposal;
  const changed = structuredClone(s);
  changed.proposal.tasks[0].boundary.acceptance = "one row exports";
  assert.throws(() => decideProposal(changed, { ...decision, proposalDigest: digest }), /contents changed/);
  decideProposal(s, { ...decision, proposalDigest: digest });
  authorizeReservation(s, { ...reserve, boundary });
  assert.throws(() => authorizeReservation(s, { ...reserve, boundary: { ...boundary, purpose: "Other" } }), /differs/);
  assert.throws(() => authorizeReservation(approved(), { ...reserve, boundary }), /differs/);
  assert.throws(() => approved([task, { ...review, boundary }]), /Only implementations/);
});

test("amendments preserve a started boundary and accept a retained design inspection", () => {
  const s = approved([design, coupled]);
  assert.throws(() => propose(s, { key: "p2", tasks: [coupled] }), /dependencies in order/);
  Object.assign(s.tasks[0], { state: "accepted", commit: base, attempts: [{ key: "d1", state: "completed" }] });
  propose(s, { key: "p2", tasks: [coupled] });
  decideProposal(s, { ...decision, key: "yes2", proposal: "p2" });
  assert.deepEqual(s.tasks.map((t) => t.id), ["design", "build"]);
  assert.throws(() => propose(s, { key: "moved", tasks: [{ ...coupled, base: "b".repeat(40) }] }), /starting commit/);
  Object.assign(s.tasks[1], { state: "running", attempts: [{ key: "w1", state: "running" }] });
  const { boundary: _, ...older } = coupled;
  propose(s, { key: "p3", tasks: [older] });
  assert.deepEqual(s.proposal.tasks[0].boundary, coupled.boundary);
  assert.throws(() => propose(s, { key: "p4", tasks: [{ ...coupled, boundary }] }), /replace started/);
});

test("a design inspection adds no review or evaluation role to the implementation", () => {
  const s = { ...board(), evaluationPolicy: 1 };
  const route = (id) => ({ driverKind: id, target: { ...target, providerInstanceId: id } });
  const inspect = { ...design, ...route("reviewer") };
  const build = { ...coupled, ...route("author") };
  propose(s, { key: "p1", tasks: [inspect, build] });
  assert.equal(s.proposal.tasks[1].reviewWorkflow, "project");
  const legacy = board();
  propose(legacy, { key: "p1", tasks: [design, coupled] });
  assert.equal(legacy.proposal.tasks[1].reviewWorkflow, "project");
  const evaluation = { ...inspect, ...route("judge"), id: "evaluate", role: "evaluation", deps: ["design"] };
  assert.throws(() => propose(s, { key: "p2", tasks: [inspect, build, evaluation] }), /exactly one approved review/);
  const formal = { ...build, reviewWorkflow: "teamlead" };
  assert.throws(() => propose(s, { key: "p2", tasks: [inspect, formal] }), /independent review task/);
  propose(s, { key: "p2", tasks: [inspect, formal, { ...inspect, id: "review", deps: ["build"] },
    { ...evaluation, deps: ["review"] }] });
});
