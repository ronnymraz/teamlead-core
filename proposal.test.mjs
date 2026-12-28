import assert from "node:assert/strict";
import test from "node:test";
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
