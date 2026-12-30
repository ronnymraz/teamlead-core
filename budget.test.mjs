import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { budgetSummary } from "./teamlead-v2/budget.mjs";

const cli = fileURLToPath(new URL("./teamlead-v2/tl.mjs", import.meta.url));
const target = { providerInstanceId: "fixture", model: "m", options: {} };
const catalog = {
  providers: [{
    providerInstanceId: "fixture",
    driverKind: "fixture",
    canRunChildTask: true,
    models: [{ id: "m" }],
  }],
};
const deadline = "2099-03-01T00:00:00.000Z";

function fixture(t, limits, cap = 10) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "tl-budget-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_ALLOW_PROTOCOL: "",
    T3CODE_THREAD_ID: "owner",
  };
  const options = { cwd, env, encoding: "utf8" };
  const git = (...args) => execFileSync("git", args, options).trim();
  git("init", "--template=", "-q", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  function run(args, input, rejection, now) {
    const clock = now === undefined ? [] : ["--import", "data:text/javascript,Date.now=()=>" + now];
    const { status, stdout, stderr, error } = spawnSync(process.execPath, [...clock, cli, ...args], {
      ...options, input: JSON.stringify(input),
    });
    assert.ifError(error);
    assert.equal(status, rejection ? 1 : 0, stderr + stdout);
    if (rejection) return assert.match(stderr, rejection);
    return JSON.parse(stdout);
  }
  const show = () => run(["show"]);
  const send = (input, rejection, now) => run(["event"], input, rejection, now);
  const ready = (now) => run(["ready", "--stdin"], { catalog, now: 0 }, undefined, now);
  const compete = (event) => new Promise((resolve) => {
    const child = execFile(process.execPath, [cli, "event"], options, (error, stdout, stderr) => {
      resolve({ event, error, stdout, stderr });
    });
    child.stdin.end(JSON.stringify(event));
  });
  let session;
  const event = (op, rev, fields) => ({
    op, rev, lead: "owner", environment: "local", project: cwd, session, key: op + rev, ...fields,
  });
  const tasks = ["a", "b"].map((id) => ({
    id, title: id, scope: id, checks: "test", role: "implementation", why: "fixture",
    target, base, repository: cwd, branch: "main",
  }));
  send([event("init", 0, { cap, goal: "test" }), event("propose", 1, { catalog, tasks, limits })]);
  const pending = show();
  session = pending.history[0].at;
  const { key: proposal, digest: proposalDigest, limitsDigest } = pending.proposal;
  const approval = event("approve", 2, { proposal, proposalDigest, limitsDigest, reason: "owner" });
  if (limits) send({ ...approval, limitsDigest: undefined }, /limits digest/);
  send(approval);
  const reserve = (id, rev = 3) => event("reserve", rev, {
    key: "reserve-" + id, id, proposal, catalog, base, target, strategy: "first", why: "test",
  });
  const launch = (id, rev = 4) => event("launch", rev, {
    id, attempt: "reserve-" + id, proposal, catalog,
  });
  return { send, ready, show, compete, reserve, launch, event };
}

test("CLI writers race for the last seat and start, then claim its launch exactly once", async (t) => {
  const { send, ready, show, compete, reserve, launch, event } = fixture(t, { maxLaunches: 1 }, 2);
  const report = ready();
  assert.deepEqual(report.ready, ["a", "b"]);
  assert.equal(report.seats.free, 1);
  assert.equal(report.budget.launchesRemaining, 1);
  const before = show();
  send([reserve("a"), reserve("b", 4)], /allowance|slot/);
  assert.deepEqual(show(), before, "failed batch must not hold a seat or start");

  async function race(events) {
    const results = await Promise.all(events.map(compete));
    const winners = results.filter((r) => !r.error);
    const losers = results.filter((r) => r.error);
    assert.equal(winners.length, 1, JSON.stringify(results));
    assert.equal(losers.length, 1);
    assert.match(losers[0].stderr, /busy|Stale|changed|claimed/);
    return winners[0];
  }
  const { event: winner } = await race([reserve("a"), reserve("b")]);
  assert.equal(ready().budget.launchesReserved, 1);
  assert.deepEqual(ready().ready, []);
  assert.equal(send(winner).revision, 4);
  const request = launch(winner.id);
  send({ ...request, capacity: { freeSlots: 0 } }, /provider slots/);
  const claimed = await race([request, request]);
  assert.equal(JSON.parse(claimed.stdout).clientRequestId.length, 64);
  send(request, /already claimed/);
  send({ ...request, rev: 5, key: "again" }, /already claimed/);
  const state = show();
  assert.equal(state.revision, 5);
  assert.deepEqual(budgetSummary(state, Date.now()), {
    deadline: null, remainingMs: null, expired: false,
    maxLaunches: 1, launchesUsed: 1, launchesReserved: 0, launchesRemaining: 0,
    seatsOccupied: 2, seatCap: 2, seatsFree: 0, providerCapacity: null, cost: null,
  });
  send(event("halt", 5, { reason: "owner" }));
  send(event("observe", 6, {
    id: winner.id, attempt: winner.key, state: "cancelled",
    notLaunched: true, proof: "fixture made no native call", reason: "halt",
  }));
  send(event("resume", 7, { reason: "owner" }));
  const remaining = ready();
  assert.equal(remaining.seats.free, 1);
  assert.equal(remaining.budget.launchesUsed, 1);
  assert.deepEqual(remaining.ready, []);
  send(reserve(winner.id === "a" ? "b" : "a", 8), /allowance/);
});

test("CLI expiry after reserve refuses dispatch, preserves state and permits cleanup", (t) => {
  const { send, ready, show, reserve, launch, event } = fixture(t, { deadline });
  const at = Date.parse(deadline);
  send(reserve("a"));
  const before = show();
  const copy = structuredClone(before);
  const summary = budgetSummary(before, at - 1);
  assert.equal(summary.remainingMs, 1);
  assert.equal(summary.maxLaunches, null);
  assert.equal(summary.launchesRemaining, null);
  assert.equal(budgetSummary(before, NaN), undefined);
  assert.equal(budgetSummary(before, at).expired, true);
  assert.deepEqual(before, copy);
  assert.deepEqual(ready(at).ready, []);
  send({ ...launch("a"), now: 0 }, /deadline/, at);
  send(reserve("b", 4), /deadline/, at);
  assert.deepEqual(show(), before);
  send(event("halt", 4, { reason: "stop" }), undefined, at);
  send(launch("a", 5), /suspended/, at);
  send(event("observe", 5, {
    id: "a", attempt: "reserve-a", state: "cancelled", reason: "unused",
  }), undefined, at);
  assert.equal(ready(at).budget.launchesReserved, 0);
});

test("CLI distinguishes omitted limits, zero starts and an already expired deadline", (t) => {
  const legacy = fixture(t);
  assert.equal(legacy.ready().budget, undefined);
  legacy.send(legacy.reserve("a"));
  legacy.send(legacy.launch("a"));
  for (const limits of [{ maxLaunches: 0 }, { deadline: "2000-01-01T00:00:00Z" }]) {
    const { ready, reserve, send } = fixture(t, limits);
    assert.deepEqual(ready().ready, []);
    send(reserve("a"), /deadline|allowance/);
  }
});
