import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { boundaryOf } from "./teamlead-v2/decomposition.mjs";

const cli = resolve("teamlead-v2/tl.mjs");
const target = (id) => ({ providerInstanceId: id, model: "model", options: {} });
const catalog = {
  environmentId: "local",
  providers: ["author", "reviewer", "judge"].map((id) => ({
    providerInstanceId: id, driverKind: id, canRunChildTask: true, models: [{ id: "model" }],
  })),
};

// Every call starts the real CLI and reloads the saved board. No provider or network is used.
function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "core-h-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: tmp, T3CODE_THREAD_ID: "lead", GIT_ALLOW_PROTOCOL: "",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "test@example.invalid" };
  const repo = join(tmp, "repo");
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-qb", "main");
  fs.writeFileSync(join(repo, ".gitignore"), ".teamlead/\n");
  git("add", ".gitignore");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const result = git("commit-tree", "HEAD^{tree}", "-p", base, "-m", "result");
  const call = (args, data, refusal) => {
    const r = spawnSync(process.execPath, [cli, ...args], { cwd: repo, env, input: JSON.stringify(data), encoding: "utf8" });
    if (refusal) {
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stderr, refusal);
      return;
    }
    assert.equal(r.status, 0, args + " " + data?.op + " " + r.stderr);
    return JSON.parse(r.stdout);
  };
  let rev = 0, session, key = 0, proposal;
  const show = () => call(["show"]);
  const get = (id) => show().tasks.find((item) => item.id === id);
  const last = (id) => get(id).attempts.at(-1);
  const send = (op, data = {}, refusal) => {
    const event = { environment: "local", project: "fixture", lead: "lead", op, session, rev, key: "k" + ++key,
      ...(["propose", "reserve", "launch"].includes(op) && { catalog }), ...data };
    const response = call(["event"], event, refusal);
    if (response) rev = response.revision;
    return event.key;
  };
  send("init", { goal: "export" });
  session = show().history[0].at;
  const spec = (id, role, provider, deps = [], extra = {}) => ({ id, title: id, role, deps, target: target(provider),
    repository: repo, branch: "main", base, scope: "rows", checks: "export", why: "available", ...extra });
  const approve = (tasks) => {
    proposal = send("propose", { tasks });
    const { digest, settingsDigest } = show().proposal;
    send("approve", { proposal, proposalDigest: digest, settingsDigest, reason: "approved exact version" });
  };
  const reserve = (id, refusal) => send("reserve", { id, proposal, target: get(id).assignment.target, base,
    attempt: get(id).attempts.at(-1)?.key, why: "checked", strategy: "work on " + id }, refusal);
  const run = (id, commit, status = "completed", output = "verified") => {
    reserve(id);
    send("launch", { id, proposal, attempt: last(id).key });
    const { key: attempt, clientRequestId } = last(id);
    send("reconcile", { id, attempt, source: "wake", clientRequestId, executedModel: "model",
      ...(status === "completed" && { commit, result: output }),
      native: { taskId: attempt + "t", childThreadId: attempt + "c", childRunId: attempt + "r", status,
        workState: "result_available", hasPendingChildRuns: false } });
  };
  const exact = (id) => ({ id, attempt: last(id).key, commit: get(id).commit });
  const verify = (id, pass = true) => send("check", { ...exact(id), pass, proof: "inspected" });
  const settle = (id) => send("accept", { ...exact(id), reason: "compared evidence" });
  const accept = (id) => { verify(id); settle(id); };
  const ready = () => call(["ready"]).ready;
  const blocked = (id) => call(["ready"]).blocked.find((item) => item.id === id)?.reason;
  // What integration, status and morning each tell the lead about one task.
  const guidance = (id) => {
    const gate = call(["integration", id]);
    const row = call(["status"]).tasks.items.find((item) => item.id === id);
    const { tasks, continuations } = call(["morning"]);
    const { action, ownership } = tasks.find((item) => item.id === id);
    return { actions: [gate.action, row.next, action], next: gate.next, blockers: row.blockers,
      owner: ownership.kind, unavailable: continuations.unavailable, pending: continuations.pending };
  };
  return { base, result, call, show, get, last, send, spec, approve, reserve, run, exact, verify, settle, accept,
    ready, blocked, guidance };
}

const boundary = { purpose: "Export every row", acceptance: ["two rows export"], tests: ["src/export.test.js"] };
const coupling = { reason: "The writer and reader share one row format", inspection: "D" };
const writes = { writePaths: ["src"] };
const pair = (f, extra = {}) => [f.spec("D", "review", "reviewer"),
  f.spec("W", "implementation", "author", ["D"], { ...writes, boundary: { ...boundary, coupling }, ...extra })];

test("a small change is approved and dispatched as one task without a design inspection", (t) => {
  const f = fixture(t);
  f.approve([f.spec("W", "implementation", "author", [], { ...writes, boundary })]);
  assert.deepEqual(f.show().tasks.map((item) => item.id), ["W"]);
  assert.deepEqual(f.ready(), ["W"]);
  f.run("W", f.result);
  f.accept("W");
  assert.equal(f.call(["integration", "W"]).ready, true);
});

test("coupled work waits for the accepted design inspection, which never becomes a verdict", (t) => {
  const f = fixture(t);
  f.approve(pair(f));
  const { proposal } = f.call(["show", "proposal"]);
  assert.equal(proposal.digest, createHash("sha256").update(JSON.stringify(proposal.tasks)).digest("hex"));
  assert.deepEqual(boundaryOf(proposal.tasks[1]),
    { ...boundary, verification: "export", noTests: null, deps: ["D"], coupling });
  assert.deepEqual(f.ready(), ["D"]);
  f.reserve("W", /Dependency pending/);
  f.run("D", f.base);
  assert.deepEqual(f.ready(), []);
  f.reserve("W", /Dependency pending/);
  f.accept("D");
  assert.deepEqual(f.ready(), ["W"]);
  f.run("W", f.result);
  assert.equal(f.get("W").pins.D, f.base);
  f.accept("W");
  const inspector = f.last("D");
  f.send("review", { id: "W", attempt: f.last("W").key, commit: f.result, reviewer: inspector.childThreadId,
    reviewerAttempt: inspector.key, proof: "design inspected", reject: false, findings: [],
    reviewEvidence: { version: 1, verdict: "approve", items: [], checksNotRun: [] } }, /fresh independent review/);
  const status = f.call(["integration", "W"]);
  assert.equal(status.ready, true);
  assert.equal(status.review, null);
  assert.equal(f.get("D").evaluation, undefined);
});

test("a design inspection does not satisfy the TeamLead review of the implementation", (t) => {
  const f = fixture(t);
  f.send("propose", { tasks: pair(f, { reviewWorkflow: "teamlead" }) }, /independent review task/);
  f.approve([...pair(f, { reviewWorkflow: "teamlead" }), f.spec("R", "review", "reviewer", ["W"]),
    f.spec("E", "evaluation", "judge", ["R"])]);
  f.run("D", f.base);
  f.accept("D");
  f.run("W", f.result);
  f.accept("W");
  const status = f.call(["integration", "W"]);
  assert.equal(status.ready, false);
  assert.match(status.next, /clean review/);
  assert.deepEqual(f.ready(), ["R"]);
});

test("a failed design inspection holds the work until an approved replacement is accepted", (t) => {
  const f = fixture(t);
  f.approve(pair(f));
  f.run("D", null, "failed");
  assert.deepEqual(f.ready(), []);
  f.reserve("W", /Dependency pending/);
  const [, work] = pair(f);
  f.approve([f.spec("D2", "review", "judge"), { ...work, deps: ["D2"],
    boundary: { ...boundary, coupling: { ...coupling, inspection: "D2" } } }]);
  assert.deepEqual(f.ready(), ["D2"]);
  f.run("D2", f.base);
  f.accept("D2");
  assert.deepEqual(f.ready(), ["W"]);
});

const everywhere = (action) => [action, action, action];
const verdict = { proof: "exact result inspected", reject: false, findings: [],
  reviewEvidence: { version: 1, verdict: "approve", items: [], checksNotRun: [] } };
const coupled = (f, id, inspection) => f.spec(id, "implementation", "author", [inspection], {
  writePaths: ["src/" + id], boundary: { ...boundary, tests: ["src/" + id + "/export.test.js"],
    coupling: { ...coupling, inspection } } });

test("a design inspection is guided through check and acceptance and then settles", (t) => {
  const f = fixture(t);
  f.approve(pair(f));
  f.run("D", f.base);
  let now = f.guidance("D");
  assert.deepEqual(now.actions, everywhere("check"));
  assert.doesNotMatch(now.next, /verdict against/);
  f.verify("D");
  now = f.guidance("D");
  assert.deepEqual(now.actions, everywhere("accept"));
  assert.deepEqual(f.ready(), []);
  f.settle("D");
  const settled = () => {
    now = f.guidance("D");
    assert.deepEqual([now.actions, now.owner, now.blockers], [everywhere("recorded"), "finished", []]);
    assert.doesNotMatch(now.next, /verdict against/);
  };
  settled();
  assert.deepEqual(f.ready(), ["W"]);
  f.run("W", f.result);
  f.accept("W");
  settled();
});

test("a formal review beside a design inspection still has to record its verdict", (t) => {
  const f = fixture(t);
  f.approve([...pair(f, { reviewWorkflow: "teamlead" }), f.spec("R", "review", "reviewer", ["W"]),
    f.spec("E", "evaluation", "judge", ["R"])]);
  f.run("D", f.base);
  f.accept("D");
  f.run("W", f.result);
  f.accept("W");
  f.run("R", f.result);
  const review = (id, refusal) => f.send("review", { ...f.exact("W"), ...verdict, reviewer: f.last(id).childThreadId,
    reviewerAttempt: f.last(id).key }, refusal);
  let now = f.guidance("R");
  assert.deepEqual(now.actions, everywhere("record"));
  assert.match(now.next, /Record the verdict against the exact implementation attempt/);
  review("D", /fresh independent review/);
  assert.deepEqual(f.guidance("R").actions, everywhere("record"));
  const key = review("R");
  assert.equal(f.call(["integration", "W"]).ready, false);
  f.run("E", f.result, "completed", JSON.stringify({ review: key, reviewerAttempt: f.last("R").key, commit: f.result,
    evidenceDigest: f.get("R").evaluation.evidenceDigest, proof: "report and controls verified", priorities: [] }));
  assert.deepEqual(f.guidance("R").actions, everywhere("recorded"));
  assert.equal(f.call(["integration", "W"]).ready, true);
});

for (const status of ["failed", "cancelled"])
  test(`a ${status} design inspection asks for a replacement that every waiting task has to name`, (t) => {
    const f = fixture(t);
    const tasks = [f.spec("D", "review", "reviewer"), coupled(f, "W", "D"), coupled(f, "X", "D")];
    f.approve(tasks);
    f.run("D", null, status);
    const before = f.show();
    let now = f.guidance("D");
    assert.deepEqual(now.actions, everywhere("propose"));
    for (const text of [now.next, f.blocked("D")]) {
      assert.match(text, /replacement inspection.* new task ID.*deps and boundary\.coupling\.inspection.*\bW, X\b/);
      assert.doesNotMatch(text, /third-provider/);
    }

    // No instruction leads to an evaluator that Core refuses, and the closed gates stay closed.
    f.send("queue-continuation", { id: "D", attempt: f.last("D").key }, /replacement inspection/);
    f.send("propose", { tasks: [...tasks, f.spec("E", "evaluation", "judge", ["D"])] }, /exactly one approved review/);
    f.reserve("D", /replacement inspection/);
    f.reserve("W", /Dependency pending: D/);
    assert.deepEqual(f.show(), before);

    // Accepting the replacement releases only the tasks that name it.
    f.approve([f.spec("D2", "review", "judge"), coupled(f, "W", "D2"), coupled(f, "X", "D")]);
    f.run("D2", f.base);
    f.accept("D2");
    assert.deepEqual(f.ready(), ["W"]);
    now = f.guidance("D");
    assert.deepEqual([now.actions, now.owner, now.blockers], [everywhere("propose"), "team", ["attempt-" + status]]);
    assert.match(now.next, /\bX\b/);
    assert.doesNotMatch(now.next, /\bW\b/);

    f.approve([f.spec("D2", "review", "judge"), coupled(f, "W", "D2"), coupled(f, "X", "D2")]);
    assert.deepEqual(f.ready(), ["W", "X"]);
    now = f.guidance("D");
    assert.deepEqual([now.actions, now.owner, now.blockers, now.unavailable],
      [everywhere("recorded"), "superseded", [], 0]);
    assert.deepEqual(f.get("D").attempts, before.tasks.find((item) => item.id === "D").attempts);
  });

test("a failed check on a design inspection is resolved by a passing recheck", (t) => {
  const f = fixture(t);
  f.approve(pair(f));
  f.run("D", f.base);
  f.verify("D", false);
  let now = f.guidance("D");
  assert.deepEqual([now.actions, now.blockers], [everywhere("check"), ["check-failed"]]);
  f.send("queue-continuation", { id: "D", attempt: f.last("D").key }, /Run it again/);
  f.send("accept", { ...f.exact("D"), reason: "ignore the failure" }, /Missing checks/);
  f.reserve("W", /Dependency pending: D/);
  f.verify("D");
  now = f.guidance("D");
  assert.deepEqual([now.actions, now.blockers, now.unavailable], [everywhere("accept"), [], 0]);
  f.reserve("W", /Dependency pending: D/);
  f.settle("D");
  assert.deepEqual(f.ready(), ["W"]);
});

test("a failed implementation after its design inspection still needs its continuation evaluator", (t) => {
  const f = fixture(t);
  f.approve([...pair(f, { reviewWorkflow: "project" }), f.spec("E", "evaluation", "judge", ["W"])]);
  f.run("D", f.base);
  f.accept("D");
  f.run("W", null, "failed");
  assert.deepEqual(f.guidance("W").actions, everywhere("evaluate"));
  assert.match(f.blocked("W"), /Require third-provider continuation evaluation/);
  f.reserve("W", /third-provider continuation evaluation/);
  f.send("queue-continuation", { id: "W", attempt: f.last("W").key });
  const { status, task } = f.get("W").continuation;
  assert.deepEqual([status, task], ["pending", "E"]);
  const now = f.guidance("W");
  assert.deepEqual([now.pending, now.unavailable], [1, 0]);
  assert.deepEqual(f.ready(), ["E"]);
});

test("invalid boundaries are refused before the board changes", (t) => {
  const f = fixture(t);
  const before = f.show();
  const [design, work] = pair(f);
  const other = f.spec("P", "implementation", "author", [], writes);
  for (const [tasks, refusal] of [
    [[{ ...work, deps: [] }], /design inspection as a review task/],
    [[design, { ...work, deps: [] }], /in deps/],
    [[{ ...design, writePaths: ["src"] }, work], /read-only/],
    [[{ ...design, base: f.result }, work], /starting commit/],
    [[other, { ...design, deps: ["P"] }, f.spec("E", "evaluation", "judge", ["D"]), work], /does not review an implementation/],
    [[design, { ...work, boundary: { ...work.boundary, tests: ["test/export.js"] } }], /own writePaths/],
    [[{ ...other, boundary: { ...boundary, maxLines: 200 } }], /Use only/],
    [[{ ...other, boundary: { ...boundary, tests: undefined } }], /Name the tests/],
    [[{ ...design, boundary }], /Only implementations/],
    [[design, work, f.spec("E", "evaluation", "judge", ["D"])], /exactly one approved review/],
  ]) f.send("propose", { tasks }, refusal);
  assert.deepEqual(f.show(), before);
});
