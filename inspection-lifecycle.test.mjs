import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { attemptEvidence } from "./teamlead-v2/progress.mjs";
import { apply } from "./teamlead-v2/policy.mjs";
import { progressEvidence } from "./teamlead-v2/adaptive.mjs";

const cli = resolve("teamlead-v2/tl.mjs");
// The same lifecycle applies with and without task boundaries. A Core that has them also
// names the inspection in boundary.coupling, which a replacement has to update.
const boundaries = fs.existsSync("teamlead-v2/decomposition.mjs");
const target = (id) => ({ providerInstanceId: id, model: "model", options: {} });
const catalog = {
  environmentId: "local",
  inheritedProviderInstanceId: "author",
  inheritedModel: "model",
  providers: ["author", "reviewer", "judge", "antigravity"].map((id) => ({
    providerInstanceId: id, driverKind: id, canRunChildTask: true,
    models: [{ id: "model", options: [{ id: "effort", values: ["low", "high"] }] }],
  })),
};

// Every call starts the real CLI and reloads the saved board. No provider or network is used.
function fixture(t, init = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "core-hf-")));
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
  const raw = (args, data) => spawnSync(process.execPath, [cli, ...args],
    { cwd: repo, env, input: JSON.stringify(data), encoding: "utf8" });
  const call = (args, data, refusal) => {
    const r = raw(args, data);
    if (refusal) {
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stderr, refusal);
      return r.stderr;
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
      ...(["propose", "reserve", "launch", "integration-result"].includes(op) && { catalog }), ...data };
    const response = call(["event"], event, refusal);
    if (response?.revision) rev = response.revision;
    return event.key;
  };
  send("init", { goal: "export", ...init });
  session = show().history[0].at;
  const spec = (id, role, provider, deps = [], extra = {}) => ({ id, title: id, role, deps, target: target(provider),
    repository: repo, branch: "main", base, scope: "rows " + id, checks: "export", why: "available", ...extra });
  const work = (id, inspection, extra = {}) => spec(id, "implementation", "author", [inspection], {
    writePaths: ["src/" + id], ...(boundaries && { boundary: { purpose: "Export every row", acceptance: "two rows export",
      tests: ["src/" + id + "/export.test.js"], coupling: { reason: "One row format", inspection } } }), ...extra });
  const propose = (tasks) => (proposal = send("propose", { tasks }));
  const decide = (op = "approve") => {
    const { digest, settingsDigest, limitsDigest } = show().proposal;
    send(op, { proposal, proposalDigest: digest, settingsDigest, limitsDigest, reason: "decided exact version" });
  };
  const approve = (tasks) => { propose(tasks); decide(); };
  const reservation = (id) => ({ id, proposal, target: get(id).assignment.target, base,
    attempt: get(id).attempts.at(-1)?.key, why: "checked", strategy: "work on " + id + " " + key });
  const reserve = (id, refusal) => send("reserve", reservation(id), refusal);
  // Core's reducer on a copy of the saved board, without the scheduler in front of it.
  const reduce = (op, data, resources) => apply(show(), { environment: "local", project: "fixture", lead: "lead", op,
    session, rev, key: "direct", ...data }, { catalog, ...resources });
  const settle = (id, status, data = {}) => {
    const { key: attempt, clientRequestId } = last(id);
    send("reconcile", { id, attempt, source: "wake", clientRequestId, executedModel: "model", ...data,
      native: { taskId: attempt + "t", childThreadId: attempt + "c", childRunId: attempt + "r", status,
        workState: "result_available", hasPendingChildRuns: false } });
  };
  const launch = (id) => { reserve(id); send("launch", { id, proposal, attempt: last(id).key }); };
  const run = (id, commit, output = "verified", ran = {}) => {
    launch(id);
    settle(id, "completed", { commit, result: output, ...ran });
  };
  const fail = (id, status = "failed", data) => { launch(id); settle(id, status, data); };
  const exact = (id) => ({ id, attempt: last(id).key, commit: get(id).commit });
  const verify = (id, pass = true) => send("check", { ...exact(id), pass, proof: "inspected " + pass });
  const accept = (id) => { verify(id); send("accept", { ...exact(id), reason: "compared evidence" }); };
  // What each surface tells the lead about one task.
  const guidance = (id) => {
    const gate = call(["integration", id]);
    const row = call(["status"]).tasks.items.find((item) => item.id === id);
    const morning = call(["morning"]);
    const task = morning.tasks.find((item) => item.id === id);
    assert.equal(task.action, gate.action);
    return { action: gate.action, next: gate.next, ready: gate.ready, status: row.next, blockers: row.blockers,
      owner: task.ownership.kind, reason: task.ownership.reason, row, task, continuations: morning.continuations };
  };
  const recover = () => raw(["recover"]).stdout;
  const overview = () => raw(["board"]).stdout;
  const readiness = () => call(["ready"]);
  const ready = () => readiness().ready;
  const blocked = (id) => readiness().blocked.find((item) => item.id === id)?.reason;
  // Reproduces a board saved by an earlier version.
  const edit = (change) => {
    const file = join(repo, ".teamlead/v2/board.json");
    const board = JSON.parse(fs.readFileSync(file, "utf8"));
    change(board);
    fs.writeFileSync(file, JSON.stringify(board));
  };
  const landing = (id, refusal) => call(["landing-request"], { ...exact(id), workerRepo: join(tmp, "worker"),
    integrationRepo: repo, expectedHead: base, expectedBranch: "main" }, refusal);
  return { base, result, call, show, get, last, send, spec, work, propose, decide, approve, reserve, settle, launch,
    reservation, reduce, landing,
    run, fail, exact, verify, accept, guidance, recover, overview, ready, blocked, edit };
}

const inspect = (f, id = "D", provider = "reviewer", deps = []) => f.spec(id, "review", provider, deps);
const clean = { proof: "exact result inspected", reject: false, findings: [],
  reviewEvidence: { version: 1, verdict: "approve", items: [], checksNotRun: [] } };
// The queue that an earlier version saved after queue-continuation on an inspection.
const unavailable = (f, id) => f.edit((board) => {
  const t = board.tasks.find((item) => item.id === id);
  const { attempt, attemptState, commit, resultRev, trigger, triggers, hasReport, evidenceDigest } = attemptEvidence(board, t);
  t.continuation = { status: "unavailable", kind: "continuation", taskId: id, attempt, attemptState, commit, resultRev,
    trigger, triggers, hasReport, evidenceDigest, reason: "Approve an independent third provider for continuation evaluation." };
});

test("an inspection is guided through its check and acceptance, then settles without a verdict", (t) => {
  const f = fixture(t);
  f.approve([inspect(f), f.work("W", "D")]);
  f.run("D", f.base);
  let now = f.guidance("D");
  assert.deepEqual([now.action, now.status], ["check", "check"]);
  assert.deepEqual(f.ready(), []);
  f.verify("D");
  now = f.guidance("D");
  assert.deepEqual([now.action, now.status], ["accept", "accept"]);
  assert.deepEqual(f.ready(), []);
  f.send("accept", { ...f.exact("D"), reason: "compared evidence" });
  now = f.guidance("D");
  assert.deepEqual([now.action, now.status, now.owner, now.reason], ["recorded", "recorded", "finished", "verified"]);
  assert.doesNotMatch(now.next, /Record the verdict/);
  assert.deepEqual(now.blockers, []);
  assert.deepEqual(f.ready(), ["W"]);

  // A settled inspection grants no integration or verdict authority.
  assert.equal(now.ready, false);
  assert.equal(f.call(["integration", "D"]).review, null);
  f.call(["preflight"], { id: "D", ...f.exact("D") }, /verdict/);
  f.run("W", f.result);
  f.accept("W");
  const inspector = f.last("D");
  f.send("review", { ...f.exact("W"), ...clean, reviewer: inspector.childThreadId, reviewerAttempt: inspector.key },
    /fresh independent review/);
  // Accepted inspections stay settled when a later amendment leaves them out.
  f.approve([inspect(f, "N")]);
  now = f.guidance("D");
  assert.deepEqual([now.action, now.owner], ["recorded", "finished"]);
});

test("a formal review keeps its verdict and evaluation steps beside an accepted inspection", (t) => {
  const f = fixture(t);
  f.approve([inspect(f), f.work("W", "D", { reviewWorkflow: "teamlead" }), inspect(f, "R", "reviewer", ["W"]),
    f.spec("E", "evaluation", "judge", ["R"])]);
  f.run("D", f.base);
  f.accept("D");
  f.run("W", f.result);
  f.accept("W");
  assert.equal(f.call(["integration", "W"]).ready, false);
  f.run("R", f.result);
  assert.equal(f.guidance("R").action, "record");
  const reviewer = f.last("R");
  const review = f.send("review", { ...f.exact("W"), ...clean, reviewer: reviewer.childThreadId,
    reviewerAttempt: reviewer.key });
  assert.equal(f.call(["integration", "W"]).ready, false);
  assert.deepEqual(f.ready(), ["E"]);
  const { evidenceDigest } = f.get("R").evaluation;
  f.run("E", f.result, JSON.stringify({ review, reviewerAttempt: reviewer.key, commit: f.result, evidenceDigest,
    proof: "report and controls verified", priorities: [] }));
  assert.equal(f.call(["integration", "W"]).ready, true);
  const now = f.guidance("R");
  assert.deepEqual([now.action, now.owner, now.reason], ["recorded", "team", "work"]);
});

for (const status of ["failed", "cancelled"]) {
  test(`a ${status} inspection asks for an approved replacement and never for an evaluator`, (t) => {
    const f = fixture(t);
    f.approve([inspect(f), f.work("W", "D")]);
    f.fail("D", status);
    const attempts = f.get("D").attempts;
    const before = f.show();
    const now = f.guidance("D");
    assert.deepEqual([now.action, now.status, now.owner, now.reason], ["propose", "propose", "team", "blocker"]);
    assert.deepEqual(now.blockers, ["attempt-" + status]);
    for (const text of [now.next, f.blocked("D")]) {
      assert.match(text, /replacement inspection.* new task ID/);
      assert.match(text, /\bdeps\b.*\bW\b/);
      assert.equal(/boundary\.coupling\.inspection/.test(text), boundaries);
      assert.doesNotMatch(text, /Require third-provider|unavailable/);
    }
    assert.equal(f.blocked("W"), "Dependency pending: D");

    // The gates stay closed. An inspection has no evaluator, in-place retry or impossible queue.
    f.reserve("D", /replacement inspection/);
    f.send("queue-continuation", { id: "D", attempt: f.last("D").key }, /replacement inspection/);
    f.send("propose", { tasks: [inspect(f), f.work("W", "D"), f.spec("E", "evaluation", "judge", ["D"])] },
      /exactly one approved review/);
    f.reserve("W", /Dependency pending: D/);
    assert.deepEqual(f.show(), before);

    f.approve([inspect(f, "D2", "judge"), f.work("W", "D2")]);
    const old = f.guidance("D");
    assert.deepEqual([old.action, old.status, old.owner], ["recorded", "recorded", "superseded"]);
    assert.deepEqual(old.blockers, []);
    assert.deepEqual(f.get("D").attempts, attempts);
    assert.deepEqual(f.ready(), ["D2"]);
    f.reserve("D", /replaced/);
    f.reserve("W", /Dependency pending: D2/);
    f.run("D2", f.base);
    f.accept("D2");
    assert.deepEqual(f.ready(), ["W"]);
  });
}

test("a failed implementation still queues its approved continuation evaluator", (t) => {
  const f = fixture(t);
  f.approve([f.spec("W", "implementation", "author", [], { writePaths: ["src"] }), f.spec("E", "evaluation", "judge", ["W"])]);
  f.fail("W");
  assert.match(f.blocked("W"), /Require third-provider continuation evaluation/);
  assert.equal(f.guidance("W").action, "evaluate");
  f.send("queue-continuation", { id: "W", attempt: f.last("W").key });
  assert.deepEqual([f.get("W").continuation.status, f.get("W").continuation.task], ["pending", "E"]);
  assert.deepEqual(f.ready(), ["E"]);
  assert.equal(f.guidance("W").continuations.pending, 1);
});

test("an implementation without an evaluator keeps its unavailable continuation warning", (t) => {
  const f = fixture(t);
  f.approve([f.spec("W", "implementation", "author", [], { writePaths: ["src"] })]);
  f.fail("W");
  f.send("queue-continuation", { id: "W", attempt: f.last("W").key });
  const now = f.guidance("W");
  assert.deepEqual([now.action, now.task.continuation, now.continuations.unavailable], ["evaluate", "unavailable", 1]);
  assert.match(f.recover(), /1 unavailable/);
});

test("a cancelled reservation that never launched can be reserved again", (t) => {
  const f = fixture(t);
  f.approve([inspect(f), f.work("W", "D")]);
  f.reserve("D");
  f.send("observe", { id: "D", attempt: f.last("D").key, state: "cancelled", reason: "not needed yet" });
  assert.equal(f.guidance("D").action, "retry");
  assert.deepEqual(f.ready(), ["D"]);
  f.run("D", f.base);
  f.accept("D");
  assert.deepEqual(f.ready(), ["W"]);
});

test("a passing recheck resolves a failed inspection check without a replacement", (t) => {
  // An exhausted correction limit does not apply. Neither a recheck nor a replacement is a correction.
  const f = fixture(t, { limit: 0 });
  f.approve([inspect(f), f.work("W", "D")]);
  f.run("D", f.base);
  f.verify("D", false);
  let now = f.guidance("D");
  assert.deepEqual([now.action, now.status, now.blockers], ["check", "check", ["check-failed"]]);
  assert.match(now.next, /Run it again.*replacement inspection.* new task ID/s);
  assert.match(f.blocked("D"), /Run it again/);
  f.send("accept", { ...f.exact("D"), reason: "ignore the failure" }, /Missing checks/);
  f.send("queue-continuation", { id: "D", attempt: f.last("D").key }, /Run it again/);
  f.send("change", { ...f.exact("D"), commit: f.result, strategy: "another commit" }, /Run it again/);

  // A check that cannot run does not hide the failure, and only a pass clears it.
  f.send("check", { ...f.exact("D"), unavailable: true, proof: "tool offline" });
  assert.equal(f.guidance("D").action, "check");
  unavailable(f, "D");
  assert.equal(f.guidance("D").continuations.unavailable, 1);
  f.verify("D");
  now = f.guidance("D");
  assert.deepEqual([now.action, now.continuations.unavailable, now.task.continuation], ["accept", 0, undefined]);
  assert.match(f.recover(), /Continuations: 0 pending, 0 unavailable/);
  assert.deepEqual(f.ready(), []);
  f.send("accept", { ...f.exact("D"), reason: "compared evidence" });
  assert.deepEqual(f.ready(), ["W"]);
});

test("a failed check can also be resolved by an approved replacement", (t) => {
  const f = fixture(t);
  f.approve([inspect(f), f.work("W", "D")]);
  f.run("D", f.base);
  f.verify("D", false);
  f.approve([inspect(f, "D2"), f.work("W", "D2")]);
  const now = f.guidance("D");
  assert.deepEqual([now.action, now.owner, now.blockers], ["recorded", "superseded", []]);
  assert.equal(f.get("D").checks.at(-1).pass, false);
  assert.deepEqual(f.ready(), ["D2"]);
});

test("a failed inspection stays open until every waiting task uses the replacement", (t) => {
  const f = fixture(t);
  f.approve([inspect(f), f.work("W", "D"), f.work("X", "D")]);
  f.fail("D");
  unavailable(f, "D");
  assert.match(f.guidance("D").next, /W, X/);
  assert.match(f.overview(), /Continuation unavailable/);
  f.send("retry-continuation", { id: "D", attempt: f.last("D").key, reason: "try again",
    evidenceDigest: f.get("D").continuation.evidenceDigest }, /replacement inspection/);
  f.approve([inspect(f, "D2"), f.work("W", "D2"), f.work("X", "D")]);
  f.run("D2", f.base);
  f.accept("D2");
  assert.deepEqual(f.ready(), ["W"]);
  let now = f.guidance("D");
  assert.deepEqual([now.action, now.owner, now.reason, now.blockers], ["propose", "team", "blocker", ["attempt-failed"]]);
  assert.match(now.next, /\bX\b/);
  assert.doesNotMatch(now.next, /\bW\b/);
  assert.equal(now.continuations.unavailable, 1);
  assert.match(f.blocked("D"), /\bX\b/);

  // The history of the failure stays on the board. Only the outdated warnings go away.
  const { attempts, continuation } = f.get("D");
  f.approve([inspect(f, "D2"), f.work("W", "D2"), f.work("X", "D2")]);
  assert.deepEqual(f.ready(), ["W", "X"]);
  const settled = () => {
    now = f.guidance("D");
    assert.deepEqual([now.action, now.blockers, now.continuations.unavailable, now.task.continuation, now.row.continuation],
      ["recorded", [], 0, undefined, undefined]);
    assert.match(f.recover(), /Continuations: 0 pending, 0 unavailable/);
    assert.doesNotMatch(f.overview(), /Continuation unavailable/);
  };
  settled();
  assert.equal(now.owner, "superseded");
  assert.deepEqual([f.get("D").attempts, f.get("D").continuation], [attempts, continuation]);

  // A pending or declined amendment does not bring them back.
  f.propose([f.work("W", "D2"), f.work("X", "D2"), inspect(f, "N")]);
  settled();
  f.decide("reject");
  settled();
});

test("a started task that waits for a failed inspection needs its own new ID", (t) => {
  const f = fixture(t);
  f.approve([inspect(f), f.work("W", "D")]);
  f.run("D", f.base);
  f.accept("D");
  f.run("W", f.result);
  f.verify("D", false);
  const now = f.guidance("D");
  assert.equal(now.action, "check");
  assert.match(now.next, /W has already started/);
  f.send("propose", { tasks: [inspect(f, "D2"), f.work("W", "D2")] }, /Cannot replace started task W/);
  f.approve([inspect(f, "D2"), f.work("W2", "D2")]);
  assert.equal(f.guidance("D").action, "recorded");
  assert.deepEqual(f.ready(), ["D2"]);
});

test("an interrupted follow-up inspection uses a replacement, not review reassignment", (t) => {
  const f = fixture(t);
  f.approve([inspect(f), inspect(f, "F", "judge", ["D"]), f.work("W", "F")]);
  f.run("D", f.base);
  f.accept("D");
  f.fail("F", "failed", { interruption: { kind: "outage", proof: "native outage", verdict: false, safeToReassign: true } });
  const now = f.guidance("F");
  assert.equal(now.action, "propose");
  assert.match(f.blocked("F"), /replacement inspection/);
  assert.equal(f.get("F").continuation, undefined);
  f.approve([inspect(f, "F2", "judge", ["D"]), f.work("W", "F2")]);
  assert.deepEqual([f.guidance("F").action, f.guidance("F").blockers], ["recorded", []]);
  assert.deepEqual(f.ready(), ["F2"]);
});

test("an inspection that no task waits for still reports its failure", (t) => {
  const f = fixture(t);
  f.approve([inspect(f)]);
  f.fail("D");
  const now = f.guidance("D");
  assert.deepEqual([now.action, now.owner], ["propose", "team"]);
  assert.doesNotMatch(now.next, /\bdeps\b/);
});

test("an older board settles inspections and keeps its in-place retry", (t) => {
  const f = fixture(t);
  f.approve([inspect(f), inspect(f, "S"), f.work("W", "D", { reviewWorkflow: "project" })]);
  f.edit((board) => {
    delete board.evaluationPolicy;
    delete board.runProtocol;
  });
  f.run("D", f.base);
  assert.equal(f.call(["integration", "D"]).action, "check");
  f.accept("D");
  assert.equal(f.call(["integration", "D"]).action, "recorded");
  f.fail("S");
  assert.equal(f.call(["integration", "S"]).action, "retry");
  assert.deepEqual(f.ready(), ["S", "W"]);
});

// Each case changes one part of an otherwise matching run. Effort is only visible in the options.
const high = { effort: "high" };
const approved = { executedModel: "model", actualOptions: [{ id: "effort", value: "high" }] };
const mismatches = {
  model: { executedModel: "other-model" },
  provider: { providerInstanceId: "judge" },
  driver: { driverKind: "judge" },
  effort: { actualOptions: [{ id: "effort", value: "low" }] },
  "option list": { actualOptions: [] },
};
const routed = (f, id = "D", provider = "reviewer", deps = []) =>
  f.spec(id, "review", provider, deps, { target: { ...target(provider), options: high } });
const misrun = /different provider, driver, model or option.*replacement inspection.* new task ID/s;

for (const [part, ran] of Object.entries(mismatches))
  test(`an inspection that ran on the wrong ${part} cannot be accepted and needs a replacement`, (t) => {
    const f = fixture(t);
    f.approve([routed(f), f.work("W", "D")]);
    f.run("D", f.base, "verified", { ...approved, ...ran });
    const refused = (blockers) => {
      const now = f.guidance("D");
      assert.deepEqual([now.action, now.status, now.owner, now.reason], ["propose", "propose", "team", "blocker"]);
      assert.deepEqual(now.blockers, blockers);
      assert.match(now.next, misrun);
      assert.match(now.next, /\bdeps\b.*\bW\b/);
      assert.match(f.blocked("D"), misrun);
      assert.equal(f.blocked("W"), "Dependency pending: D");
    };
    refused(["assignment-mismatch"]);

    // A passing check says nothing about the route, and a failed one gains nothing from a rerun.
    f.verify("D");
    refused(["assignment-mismatch"]);
    f.send("accept", { ...f.exact("D"), reason: "ignore the route" }, misrun);
    f.send("queue-continuation", { id: "D", attempt: f.last("D").key }, misrun);
    f.send("change", { ...f.exact("D"), commit: f.result, strategy: "another commit" }, misrun);
    f.reserve("D", misrun);
    f.reserve("W", /Dependency pending: D/);
    assert.throws(() => f.reduce("reserve", f.reservation("W")), /Dependency pending/);
    f.verify("D", false);
    refused(["check-failed", "assignment-mismatch"]);
    assert.match(f.overview(), /different provider, driver, model or option/);
    const { attempts, checks } = f.get("D");

    f.approve([routed(f, "D2", "judge"), f.work("W", "D2")]);
    const old = f.guidance("D");
    assert.deepEqual([old.action, old.status, old.owner, old.blockers], ["recorded", "recorded", "superseded", []]);
    assert.deepEqual([f.get("D").attempts, f.get("D").checks], [attempts, checks]);
    assert.deepEqual(f.ready(), ["D2"]);
    f.run("D2", f.base, "verified", approved);
    f.accept("D2");
    assert.deepEqual(f.ready(), ["W"]);
  });

for (const [name, provider, ran] of [
  ["the approved route", "reviewer", approved],
  ["additional provider defaults", "reviewer", { actualOptions: { effort: "high", fast: false } }],
  ["no report of its options", "reviewer", {}],
  ["an Antigravity model alias", "antigravity", { ...approved, executedModel: "model-high" }],
])
  test(`an inspection with ${name} is accepted and releases its dependent work`, (t) => {
    const f = fixture(t);
    f.approve([routed(f, "D", provider), f.work("W", "D", { reviewWorkflow: "project" })]);
    f.run("D", f.base, "verified", ran);
    assert.equal(f.guidance("D").action, "check");
    f.accept("D");
    const now = f.guidance("D");
    assert.deepEqual([now.action, now.owner, now.reason, now.blockers], ["recorded", "finished", "verified", []]);
    assert.deepEqual(f.ready(), ["W"]);
    assert.equal(f.reduce("reserve", f.reservation("W")), true);
    f.run("W", f.result);
    f.accept("W");
    assert.equal(f.landing("W").op, "approve-landing");
  });

test("an Antigravity alias for another effort does not match the approved inspection", (t) => {
  const f = fixture(t);
  f.approve([routed(f, "D", "antigravity"), f.work("W", "D")]);
  f.run("D", f.base, "verified", { executedModel: "model-low", actualOptions: { effort: "low" } });
  f.verify("D");
  f.send("accept", { ...f.exact("D"), reason: "ignore the route" }, misrun);
});

// An earlier version accepted these inspections. Its board already holds the acceptance.
const saved = (f, id, ran) => f.edit((board) => Object.assign(board.tasks.find((t) => t.id === id).attempts.at(-1), ran));
const recorded = {
  model: { executedModel: "other-model", identityMismatch: true },
  provider: { identityMismatch: true },
  effort: { actualOptions: [{ id: "effort", value: "low" }] },
};

for (const [part, ran] of Object.entries(recorded)) {
  test(`a saved acceptance on the wrong ${part} releases no work and is not reported as verified`, (t) => {
    const f = fixture(t);
    f.approve([routed(f), f.work("W", "D"), routed(f, "F", "judge", ["D"]), f.work("X", "F")]);
    f.run("D", f.base, "verified", approved);
    f.accept("D");
    f.run("F", f.base, "verified", approved);
    f.accept("F");
    assert.deepEqual(f.ready(), ["W", "X"]);
    const verified = () => ["D", "F"].map((id) => progressEvidence(f.show(), id).verified);
    assert.deepEqual(verified(), [true, true]);
    saved(f, "D", ran);
    assert.deepEqual(verified(), [false, false]);

    // X depends on D only through F. Reading the board must already show both as waiting.
    assert.deepEqual(f.ready(), []);
    for (const id of ["W", "X"]) {
      assert.match(f.blocked(id), /Dependency pending/);
      f.reserve(id, /Dependency pending/);
      assert.throws(() => f.reduce("reserve", f.reservation(id)), /Dependency pending/);
      assert.ok(f.guidance(id).blockers.includes("dependency"));
      assert.equal(f.guidance(id).reason, "dependency");
    }
    let now = f.guidance("D");
    assert.deepEqual([now.action, now.owner, now.reason, now.blockers],
      ["propose", "team", "blocker", ["assignment-mismatch"]]);
    assert.equal(now.row.evidence.accepted, false);
    assert.match(now.next, misrun);
    assert.match(f.blocked("D"), misrun);

    const { attempts, decisions } = f.get("D");
    f.approve([routed(f, "D2"), f.work("W", "D2")]);
    now = f.guidance("D");
    assert.deepEqual([now.action, now.owner, now.blockers], ["recorded", "superseded", []]);
    assert.deepEqual([f.get("D").attempts, f.get("D").decisions], [attempts, decisions]);
    assert.deepEqual(f.ready(), ["D2"]);
    f.run("D2", f.base, "verified", approved);
    f.accept("D2");
    assert.deepEqual(f.ready(), ["W"]);
  });

  test(`work accepted after an inspection on the wrong ${part} cannot land`, (t) => {
    const f = fixture(t);
    f.approve([routed(f), f.work("W", "D", { reviewWorkflow: "project" })]);
    f.run("D", f.base, "verified", approved);
    f.accept("D");
    f.run("W", f.result);
    f.accept("W");
    f.landing("W");
    saved(f, "D", ran);
    f.landing("W", /Revalidate upstream results/);
    const now = f.guidance("W");
    assert.deepEqual([now.action, now.ready, now.reason], ["revalidate", false, "dependency"]);
    assert.deepEqual(now.blockers, ["dependency"]);
    assert.match(f.guidance("D").next, /W has already started/);

    f.approve([routed(f, "D2"), f.work("W2", "D2", { reviewWorkflow: "project" })]);
    assert.deepEqual([f.guidance("D").action, f.guidance("D").owner], ["recorded", "superseded"]);
    f.landing("W", /Revalidate upstream results/);
    assert.deepEqual(f.ready(), ["D2"]);
    f.run("D2", f.base, "verified", approved);
    f.accept("D2");
    f.run("W2", f.result);
    f.accept("W2");
    assert.equal(f.landing("W2").id, "W2");
  });
}

test("work reserved after a saved mismatched acceptance is not launched", (t) => {
  const f = fixture(t);
  f.approve([routed(f), f.work("W", "D")]);
  f.run("D", f.base, "verified", approved);
  f.accept("D");
  f.reserve("W");
  const launch = { id: "W", proposal: f.show().proposal.key, attempt: f.last("W").key };
  assert.equal(f.reduce("launch", launch, { verifyBase() {} }), true);
  saved(f, "D", recorded.effort);
  f.send("launch", launch, /Dependency changed/);
  assert.equal(f.last("W").launch, undefined);
});

test("a stale inspection that ran on the wrong model is replaced, not run again in place", (t) => {
  for (const [ran, action] of [[mismatches.model, "propose"], [{}, "revalidate"]]) {
    const f = fixture(t);
    f.approve([routed(f), routed(f, "F", "judge", ["D"]), f.work("W", "F")]);
    f.run("D", f.base, "verified", approved);
    f.accept("D");
    f.run("F", f.base, "verified", { ...approved, ...ran });
    f.verify("D", false);
    f.accept("D");
    assert.equal(f.get("F").state, "stale");
    assert.equal(f.guidance("F").action, action);
    if (action === "revalidate") assert.equal(f.reduce("reserve", f.reservation("F")), true);
    else {
      f.reserve("F", misrun);
      assert.throws(() => f.reduce("reserve", f.reservation("F")), misrun);
    }
  }
});

test("a lead integration waits for an inspection that ran on its approved route", (t) => {
  const f = fixture(t);
  f.approve([routed(f), f.work("W", "D", { reviewWorkflow: "teamlead", leadIntegration: true }),
    inspect(f, "R", "reviewer", ["W"]), f.spec("E", "evaluation", "judge", ["R"])]);
  f.run("D", f.base, "verified", approved);
  f.accept("D");
  const record = (refusal) => f.send("integration-result", { id: "W", proposal: f.show().proposal.key,
    commit: f.base, result: "integrated" }, refusal);
  f.edit((board) => { board.tasks[0].attempts[0].actualOptions = { effort: "low" }; });
  record(/dependencies/);
  f.edit((board) => { board.tasks[0].attempts[0].actualOptions = { effort: "high" }; });
  record();
  assert.equal(f.get("W").state, "completed");
});

test("a formal review on the wrong model still gives no verdict and keeps its own guidance", (t) => {
  const f = fixture(t);
  f.approve([f.spec("W", "implementation", "author", [], { writePaths: ["src"], reviewWorkflow: "teamlead" }),
    routed(f, "R", "reviewer", ["W"]), f.spec("E", "evaluation", "judge", ["R"])]);
  f.run("W", f.result);
  f.accept("W");
  f.run("R", f.result, "verified", { ...approved, executedModel: "other-model" });
  const now = f.guidance("R");
  assert.equal(now.action, "record");
  assert.ok(!now.blockers.includes("assignment-mismatch"));
  const { key, childThreadId } = f.last("R");
  f.send("review", { ...f.exact("W"), ...clean, reviewer: childThreadId, reviewerAttempt: key },
    /fresh independent review/);
});

test("an older board accepts inspections without comparing their route", (t) => {
  const f = fixture(t);
  f.approve([routed(f), f.work("W", "D", { reviewWorkflow: "project" })]);
  f.edit((board) => {
    delete board.evaluationPolicy;
    delete board.runProtocol;
  });
  f.run("D", f.base, "verified", { ...approved, ...mismatches.model, ...mismatches.effort });
  f.accept("D");
  assert.equal(f.call(["integration", "D"]).action, "recorded");
  assert.deepEqual(f.ready(), ["W"]);
});
