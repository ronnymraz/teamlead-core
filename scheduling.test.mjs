import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { atomic, locked, read } from "./teamlead-v2/files.mjs";
import { apply, current, start } from "./teamlead-v2/policy.mjs";
import {
  assertBudget,
  assertReservation,
  readiness,
  reserve as admit,
} from "./teamlead-v2/scheduling.mjs";

const base = "a".repeat(40);
const target = { providerInstanceId: "p", model: "exact", options: { effort: "high" } };
const catalog = {
  providers: ["p", "alternative"].map((providerInstanceId) => ({
    providerInstanceId,
    driverKind: providerInstanceId,
    canRunChildTask: true,
    models: [{ id: "exact", options: [{ id: "effort", values: ["high"] }] }],
  })),
};

function temp(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "scheduler-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function event(s, op, fields) {
  const { lead, environment, project, revision: rev } = s;
  return { lead, environment, project, rev, key: "e" + rev, op, ...fields };
}

function send(s, op, fields) {
  return apply(s, event(s, op, fields), { catalog, verifyBase: () => {} });
}

function board(lead, items = [{}], settings = {}) {
  const s = start({ lead, environment: "local", project: "repo", goal: "test", ...settings });
  send(s, "init");
  const tasks = items.map((item, i) => ({
    id: "t" + i,
    title: "Task " + i,
    checks: "test",
    why: "approved",
    target,
    base,
    repository: process.cwd(),
    branch: "main",
    scope: "src",
    role: "implementation",
    ...item,
  }));
  send(s, "propose", { tasks });
  send(s, "approve", { proposal: s.proposal.key, reason: "owner" });
  return s;
}

function reservation(s, i = 0) {
  const t = s.tasks[i];
  const { id, host } = t.assignment;
  const last = current(t);
  return event(s, "reserve", {
    id,
    host,
    target,
    base,
    proposal: s.proposal.key,
    strategy: "method" + t.attempts.length,
    why: "fit",
    ...(last && { attempt: last.key }),
  });
}

function reserve(s, i = 0, boards = [s], resources = { catalog }) {
  const e = reservation(s, i);
  return admit(s, e, boards, resources);
}

function observe(s, i, state, fields = {}) {
  const t = s.tasks[i];
  const a = current(t);
  const work = { id:t.id,attempt:a.key,session:s.history[0].at };
  if (a.state === "reserved" && state !== "cancelled")
    send(s,"launch",{...work,proposal:s.proposal.key});
  if (fields.taskId && ["completed","failed"].includes(state)) {
    const {taskId,childThreadId, ...result} = fields;
    send(s,"reconcile",{...work, source:"wake", clientRequestId:a.clientRequestId, ...result,
      native:{ taskId,childThreadId,status:state,workState:"result_available",hasPendingChildRuns:false }});
  } else send(s, "observe", { ...work, clientRequestId:a.clientRequestId, state, ...fields });
}

test("two leads see one slot, but only the first locked reservation can take it", (t) => {
  const common = temp(t);
  const file = join(common, "boards.json");
  const teams = ["left", "right"].map((lead) => {
    const s = board(lead, [{}, {}]);
    reserve(s);
    return s;
  });
  send(teams[0], "budget", { external: 5 });
  atomic(file, null, JSON.stringify(teams));
  for (const s of teams) {
    const report = readiness(s, teams);
    assert.equal(report.seats.free, 1);
    assert.deepEqual(report.ready, ["t1"]);
  }
  const compete = (index) =>
    locked({ common }, () => {
      const before = read(file);
      const boards = JSON.parse(before);
      reserve(boards[index], 1, boards);
      atomic(file, before, JSON.stringify(boards));
    });
  compete(1);
  assert.throws(() => compete(0), /project slot/);
  const after = JSON.parse(read(file));
  assert.deepEqual(after[0], teams[0]);
  assert.deepEqual(readiness(after[0], after).seats, {
    occupied: 10,
    limit: 10,
    local: 7,
    cap: 10,
    free: 0,
  });
});

test("count a live team once, including remote uncertainty, until reconciliation", () => {
  const s = board("main", [{}, {}], { cap: 3 });
  const remote = board("other", [{ host: "windows" }]);
  const idle = board("idle");
  const closed = board("past");
  send(closed, "close", { reason: "done" });
  assert.deepEqual(readiness(closed, []).ready, []);
  assert.equal(readiness(closed, []).seats.occupied, 0);
  const boards = [structuredClone(s), remote, idle, closed];
  const seats = () => readiness(s, [...boards, structuredClone(remote)]).seats;
  assert.equal(seats().occupied, 1);
  send(s, "budget", { external: 1 });
  reserve(s, 0, boards);
  assert.deepEqual(seats(), { occupied: 3, limit: 10, local: 3, cap: 3, free: 0 });
  assert.throws(() => reserve(s, 1, boards), /team/);
  // Recover a pre-fence remote attempt from an earlier board.
  apply(remote, reservation(remote), { catalog });
  observe(remote, 0, "unknown");
  send(remote, "pause", { reason: "wait" });
  assert.equal(seats().occupied, 5);
  send(remote, "halt", { reason: "stop" });
  assert.equal(seats().occupied, 5);
  assert.equal(readiness(remote, boards).seats.free, 0);
  assert.throws(() => send(remote, "resume", { reason: "owner" }), /Reconcile/);
  assert.throws(() => reserve(remote), /suspended/);
  observe(remote, 0, "running", {
    taskId: "native",
    remoteChild: { environmentId: "windows", threadId: "worker" },
  });
  for (const state of ["waiting", "stopping"]) {
    observe(remote, 0, state);
    assert.equal(seats().occupied, 5);
  }
  assert.throws(() => observe(remote, 0, "failed"), /Reconcile/);
  send(remote, "reconcile", {
    session: remote.history[0].at,
    source: "recovery",
    id: "t0",
    attempt: current(remote.tasks[0]).key,
    remoteStop:{taskId:"native",environmentId:"windows",threadId:"worker",active:false,queued:false,evidence:"remote thread idle"},
    native: {
      taskId: "native",
      remoteChild: { environmentId: "windows", threadId: "worker" },
      status: "failed",
      workState: "result_available",
      hasPendingChildRuns: false,
    },
  });
  send(remote, "resume", { reason: "owner" });
  assert.equal(seats().occupied, 3);
});

test("approval, suspension, dependencies, holds and correction ceilings stay team-local", () => {
  const s = board("owner", [{}, { deps: ["t0"] }, {}], { limit: 0 });
  const peer = board("peer");
  const report = () => readiness(s, [peer, s], { catalog });
  const before = structuredClone(s);
  assert.deepEqual(report().ready, ["t0", "t2"]);
  assert.match(report().blocked[0].reason, /Dependency pending: t0/);
  assert.deepEqual(s, before);
  send(s, "pause", { reason: "wait" });
  assert.deepEqual(report().ready, []);
  assert.deepEqual(readiness(peer, [s]).ready, ["t0"]);
  send(s, "resume", { reason: "owner" });
  reserve(s);
  assert.throws(() => reserve(s), /reserved/);
  const evidence = { id: "t0", attempt: current(s.tasks[0]).key, commit: base };
  observe(s, 0, "completed", { commit: base, result: "ok", taskId: "native", childThreadId: "w" });
  send(s, "check", { ...evidence, proof: "ok", pass: true });
  send(s, "accept", { ...evidence, reason: "verified" });
  assert.deepEqual(report().ready, ["t1", "t2"]);
  send(s, "review", {
    ...evidence,
    proof: "defects",
    reviewer: "r",
    reject: true,
    findings: ["a", "b", "c", "d"],
  });
  assert.match(report().blocked[0].reason, /Gemini/);
  send(s, "assess", { ...evidence, model: "gemini-test", reviewer: "g", proof: "fix", hold: true });
  send(s, "permission", { limit: 1, reason: "ceiling" });
  assert.throws(() => reserve(s), /Correction limit/);
  send(s, "extend", { targets: [evidence], rounds: 1, reason: "grant" });
  assert.deepEqual(report().ready, ["t0", "t2"]);
  send(s, "permission", { limit: 0, reason: "revoke" });
  assert.throws(() => reserve(s), /Correction limit/);
  send(s, "propose", { tasks: [s.tasks[0].assignment] });
  assert.deepEqual(report().ready, []);
  send(s, "reject", { proposal: s.proposal.key, reason: "owner" });
  assert.deepEqual(report().ready, []);
});

test("a stale dependent must wait for renewed upstream acceptance before retrying", () => {
  const s = board("owner", [{}, { deps: ["t0"] }]);
  reserve(s);
  const evidence = { id: "t0", attempt: current(s.tasks[0]).key, commit: base };
  observe(s, 0, "completed", { commit: base, result: "ok", taskId: "native", childThreadId: "w" });
  send(s, "check", { ...evidence, proof: "ok", pass: true });
  send(s, "accept", { ...evidence, reason: "verified" });
  reserve(s, 1);
  observe(s, 1, "completed", { commit: base, result: "ok", taskId: "other", childThreadId: "x" });
  const next = { ...evidence, commit: "b".repeat(40) };
  send(s, "change", next);
  assert.equal(s.tasks[1].state, "stale");
  assert.throws(() => reserve(s, 1), /Dependency pending/);
  send(s, "check", { ...next, proof: "ok", pass: true });
  send(s, "accept", { ...next, reason: "verified" });
  assert.deepEqual(readiness(s, [s]).ready, ["t1"]);
  reserve(s, 1);
  assert.equal(s.tasks[1].pins.t0, next.commit);
});

test("provider outages, missing options and changed targets never trigger substitution", () => {
  const s = board("owner", [{}, { host: "remote" }]);
  const before = structuredClone(s);
  assert.deepEqual(readiness(s, [s], { capacity: { freeSlots: 0 } }).ready, []);
  const missing = { providers: [catalog.providers[1]] };
  const noOptions = { providers: [{ ...catalog.providers[0], models: [{ id: target.model }] }] };
  for (const resources of [
    { catalog: missing },
    { catalog: noOptions },
    { catalog, capacity: { freeSlots: 0 } },
    { catalog, capacity: { providers: { p: { available: false } } } },
    { catalog, capacity: { providers: { p: { remaining: 0 } } } },
  ]) {
    assert.deepEqual(readiness(s, [s], resources).ready, []);
    assert.throws(() => reserve(s, 0, [s], resources), /unavailable|option|slots/);
  }
  assert.deepEqual(readiness(s, [s], { catalog, byHost: { remote: { catalog: missing } } }).ready, [
    "t0",
  ]);
  assert.throws(() => assertReservation(s, reservation(s), [s]), /live provider catalog/);
  const alternate = { ...target, providerInstanceId: "alternative" };
  assert.throws(
    () => assertReservation(s, { ...reservation(s), target: alternate }, [s], { catalog }),
    /differs/,
  );
  assert.deepEqual(s, before);
  reserve(s, 0, [s], { catalog, capacity: { providers: { p: { remaining: 0.01 } } } });
  assert.deepEqual(current(s.tasks[0]).target, target);
});

test("two changed-strategy retries, exact replay only, and no correction charges for outages", () => {
  const s = board("left", [{}], { limit: 0 });
  const e = reservation(s);
  reserve(s);
  assertReservation(s, e, [s]);
  assert.equal(apply(s, e), false);
  const changed = { ...e, why: "different" };
  assertReservation(s, changed, [s]);
  assert.throws(() => apply(s, changed), /already used/);
  observe(s, 0, "failed", { taskId: "failure-1", childThreadId: "thread-1" });
  assert.throws(
    () => apply(s, { ...reservation(s), strategy: e.strategy }, { catalog }),
    /strategy/,
  );
  reserve(s);
  observe(s, 0, "cancelled", { reason: "confirmed no launch" });
  reserve(s);
  observe(s, 0, "failed", { taskId: "failure-2", childThreadId: "thread-2" });
  assert.equal(s.tasks[0].corrections, 0);
  assert.match(readiness(s, [s]).blocked[0].reason, /retry limit/);
  assert.throws(() => reserve(s), /retry limit/);
  const peer = board("right");
  assert.deepEqual(readiness(peer, [s]).ready, ["t0"]);
});

test("literal claims cover ancestors and local aliases, while review and legacy prose stay unlocked", (t) => {
  assert.deepEqual(readiness(board("dynamic", [{ writePaths: ["app/[id]/page.tsx"] }]), []).ready, [
    "t0",
  ]);
  const dir = temp(t);
  const repository = join(dir, "repo");
  fs.mkdirSync(join(repository, "src"), { recursive: true });
  fs.symlinkSync(repository, join(dir, "alias"), "junction");
  fs.symlinkSync(join(repository, "src"), join(repository, "lib"), "junction");
  const peer = board("left", [{ repository: join(dir, "alias"), writePaths: ["lib/new/file"] }]);
  reserve(peer);
  observe(peer, 0, "unknown");
  send(peer, "halt", { reason: "stop" });
  const s = board(
    "right",
    [
      { writePaths: ["src/"] },
      { writePaths: ["src/new/file"] },
      { writePaths: ["."] },
      { writePaths: ["src/new/file/nested"] },
      { writePaths: ["src/new/files"] },
      { writePaths: ["src"], role: "review" },
      { scope: ["src"] },
      { writePaths: ["src"], host: "remote" },
      { writePaths: ["src"], repository: dir },
    ].map((item) => ({ repository, ...item })),
  );
  const before = structuredClone(peer);
  assert.deepEqual(readiness(s, [peer]).ready, ["t4", "t5", "t6", "t8"]);
  assert.throws(() => reserve(s, 0, [peer]), /Overlapping/);
  if (process.platform === "darwin") {
    const other = board("third", [{ repository, writePaths: ["src/New/File"] }]);
    assert.throws(() => reserve(other, 0, [peer]), /Overlapping/);
  }
  reserve(s, 5, [peer]);
  reserve(s, 6, [peer]);
  assert.deepEqual(peer, before);
  assert.throws(() => observe(peer, 0, "cancelled", { reason: "no launch" }), /Reconcile/);
  observe(peer, 0, "cancelled", {
    reason: "no launch",
    notLaunched: true,
    proof: "fixture launcher was never called",
  });
  assert.throws(
    () => assertReservation(s, { ...reservation(s), writePaths: ["other"] }, [peer], { catalog }),
    /differs/,
  );
  reserve(s, 0, [peer]);
  assert.throws(() => reserve(s, 1, [peer]), /Overlapping/);
});

test("legacy Windows claims overlap a local checkout without resolving remote paths on disk", () => {
  const remote = { host: "windows", repository: "C:\\Project", writePaths: ["Src"] };
  const peer = board("left", [remote]);
  apply(peer, reservation(peer), { catalog });
  const s = board("right", [{ writePaths: ["src/a"] }, { writePaths: ["src2"] }]);
  assert.deepEqual(readiness(s, [peer]).ready, ["t1"]);
});

test("reject ambiguous, absolute and escaping claims", (t) => {
  for (const paths of [
    [],
    "src",
    [""],
    ["../x"],
    ["C:/x"],
    ["/x"],
    ["a\\b"],
    ["src/**"],
    ["a//b"],
  ]) {
    assert.throws(() => board("invalid", [{ writePaths: paths }]), /writePaths/);
  }
  const dir = temp(t);
  const repository = join(dir, "repo");
  fs.mkdirSync(repository);
  fs.symlinkSync(dir, join(repository, "outside"), "junction");
  assert.throws(
    () => reserve(board("a", [{ repository, writePaths: ["outside/new"] }])),
    /outside/,
  );
  fs.symlinkSync(join(dir, "missing"), join(repository, "broken"), "junction");
  assert.throws(() => reserve(board("a", [{ repository, writePaths: ["broken/new"] }])), /alias/);
});

test("budget increases include the waking lead, reductions and replays can drain a full project", () => {
  const s = board("owner");
  const peer = board("other");
  const boards = [s, peer];
  const increase = event(peer, "budget", { external: 7 });
  assertBudget(peer, increase, boards);
  apply(peer, increase);
  assert.throws(
    () => assertBudget(s, event(s, "budget", { external: 2 }), boards),
    /project limit/,
  );
  reserve(s, 0, boards);
  assertBudget(peer, increase, boards);
  assert.equal(apply(peer, increase), false);
  const decrease = event(peer, "budget", { external: 0 });
  assertBudget(peer, decrease, boards);
  apply(peer, decrease);
  assert.equal(readiness(s, boards).seats.occupied, 2);
});

test("reservation pins existing aliases even if a link is retargeted during a partition", (t) => {
  const repository = temp(t);
  for (const name of ["one", "two"]) fs.mkdirSync(join(repository, name));
  const alias = join(repository, "alias");
  fs.symlinkSync(join(repository, "one"), alias, "junction");
  const first = board("A", [{ repository, writePaths: ["alias/new"] }]);
  const other = board(
    "B",
    ["one/new", "two/new", "three"].map((name) => ({
      repository,
      writePaths: [name],
    })),
  );
  reserve(first);
  observe(first, 0, "unknown");
  fs.unlinkSync(alias);
  fs.symlinkSync(join(repository, "two"), alias, "junction");
  const recovered = JSON.parse(JSON.stringify(first));
  assert.deepEqual(readiness(other, [recovered]).ready, ["t2"]);
  assert.throws(() => reserve(other, 0, [recovered]), /Overlapping/);
  assert.throws(() => reserve(other, 1, [recovered]), /Overlapping/);
});

test("hard links, nested roots and Unicode names cannot bypass ownership", (t) => {
  const repository = temp(t);
  fs.mkdirSync(join(repository, "nested"));
  fs.writeFileSync(join(repository, "nested", "a"), "");
  fs.linkSync(join(repository, "nested", "a"), join(repository, "b"));
  const first = board("A", [{ repository, writePaths: ["nested/a", "café"] }]);
  reserve(first);
  const other = board("B", [
    { repository, writePaths: ["b"] },
    { repository: join(repository, "nested"), writePaths: ["."] },
    { repository, writePaths: ["CAFE\u0301/new"] },
    { repository, writePaths: ["nested/ab"] },
  ]);
  assert.deepEqual(readiness(other, [first]).ready, ["t3"]);
});

test("a stale project view or catalog cannot replace approved identity", () => {
  const s = board("A");
  const other = board("B");
  const before = structuredClone(s);
  const ticket = readiness(s, [other], { catalog }).tickets.t0;
  const e = { ...reservation(s), ticket };
  send(other, "note", { reason: "progress" });
  assert.throws(() => admit(s, e, [other], { catalog }), /Stale reservation ticket/);
  assert.throws(() => admit(s, reservation(s), [other, board("B")], { catalog }), /conflicting/);
  const updated = { ...e, ticket: readiness(s, [other], { catalog }).tickets.t0 };
  for (const alter of [
    (p) => {
      p.driverKind = "replacement";
    },
    (p) => {
      p.enabled = false;
    },
    (p) => {
      p.models[0].disabled = true;
    },
    (p) => {
      p.models[0].available = false;
    },
    (p) => {
      p.models[0].options[0].values = ["low"];
    },
    (p) => {
      p.models.push(p.models[0]);
    },
    (p) => {
      p.models[0].options.push(p.models[0].options[0]);
    },
  ]) {
    const changed = structuredClone(catalog);
    alter(changed.providers[0]);
    assert.throws(
      () => admit(s, updated, [other], { catalog: changed }),
      /Stale|driver changed|unavailable|option/,
    );
    assert.deepEqual(s, before);
  }
  assert.throws(() => admit(s, { ...updated, session: "old" }, [other], { catalog }), /Stale/);
  assert.equal(admit(s, updated, [other], { catalog }), true);
  assert.equal(admit(s, updated, [other], {}), false);
});
