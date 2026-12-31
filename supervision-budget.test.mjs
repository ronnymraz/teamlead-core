import assert from "node:assert/strict";
import { clearCapacity } from "./simulated-capacity.mjs";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

test("a single allowed launch agrees across readiness, recovery and the dashboard snapshot", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "tl-supervision-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "",
    T3CODE_THREAD_ID: "lead",
  };
  const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  git("init", "--template=", "-q", "-b", "main");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "-qm", "base", "--allow-empty");
  const base = git("rev-parse", "HEAD");
  const cli = resolve("teamlead-v2/tl.mjs");
  const call = (args, input) => JSON.parse(execFileSync(process.execPath, [cli, ...args], {
    cwd, env, encoding: "utf8", stdio: "pipe", input: JSON.stringify(input),
  }));
  const binding = { lead: "lead", project: "demo", environment: "local" };
  const target = { providerInstanceId: "test", model: "fixture", options: {} };
  const catalog = { providers: [{ providerInstanceId: "test", driverKind: "test",
    canRunChildTask: true, models: [{ id: "fixture" }] }] };
  const tasks = ["a", "b"].map(id => ({
    id, title: id, deps: [], role: "implementation", scope: id, checks: "test", why: "fixture",
    repository: cwd, branch: "main", base, target, writePaths: [id],
  }));
  let rev = 0;
  const event = (op, key, data = {}) => {
    const result = call(["event"], { ...binding, rev, op, key, ...data });
    rev = result.revision;
    return result;
  };
  event("init", "init", { goal: "one launch", cap: 3, limit: 2 });
  binding.session = call(["show"]).history[0].at;
  event("propose", "plan", { tasks, catalog, limits: { maxLaunches: 1 } });
  const board = () => execFileSync(process.execPath, [cli, "board"], { cwd, env, encoding: "utf8" });
  const { proposal } = call(["show"]);
  assert.match(board(), /Proposed launch allowance: 1/);
  assert.doesNotMatch(board(), /Approved launch claims/);
  assert.ok(proposal.limitsDigest, "the proposal must bind owner limits before approval");
  event("approve", "decision", { proposal: "plan", proposalDigest: proposal.digest,
    limitsDigest: proposal.limitsDigest, reason: "fixture" });
  const ready = () => call(["ready", "--stdin"], { catalog });
  assert.deepEqual(ready().ready, ["a", "b"]);
  const task = { id: "a", catalog, capacity: clearCapacity(catalog), proposal: "plan" };
  event("reserve", "first", { ...task, base, target, strategy: "isolated", why: "fixture" });
  assert.deepEqual(ready().ready, []);
  // Simulate a peer restored between reservation and launch. Its lead and eight
  // external seats would bring the project to eleven. The claim must stay unused.
  const peer = { lead: "peer", project: binding.project, environment: binding.environment };
  const peerCall = (data) => JSON.parse(execFileSync(process.execPath, [cli, "event"], {
    cwd, env: { ...env, T3CODE_THREAD_ID: peer.lead }, encoding: "utf8",
    input: JSON.stringify({ ...peer, ...data }),
  }));
  peerCall({ op: "init", key: "peer-init", rev: 0, goal: "peer", cap: 10 });
  const row = call(["sessions"]).find((item) => item.lead === peer.lead);
  const peerPath = join(cwd, ".teamlead/v2/sessions", row.id, "board.json");
  const restored = JSON.parse(readFileSync(peerPath, "utf8"));
  restored.external = 8;
  writeFileSync(peerPath, JSON.stringify(restored));
  const launch = () => event("launch", "claim", { ...task, attempt: "first" });
  assert.throws(launch, /Project seat limit exceeded/);
  assert.equal(call(["show"]).revision, rev);
  assert.equal(ready().budget.launchesUsed, 0);
  peerCall({ op: "budget", key: "release", session: row.session, rev: 1, external: 7 });
  assert.equal(ready().seats.occupied, 10);
  assert.ok(launch().clientRequestId);
  assert.match(board(), /Approved launch claims: 1 used, 0 reserved, 0 remaining/);
  const status = ready();
  assert.deepEqual(status.ready, []);
  assert.equal(status.budget.launchesRemaining, 0);
  assert.equal(status.budget.launchesUsed, 1);
  const summary = JSON.parse(readFileSync(join(cwd, ".teamlead/v2/supervision.json"), "utf8"));
  assert.equal(summary.revision, rev);
  assert.equal(summary.session, binding.session);
  assert.equal(summary.budget.launchesRemaining, 0);
  assert.equal(summary.budget.launchesUsed, 1);
  assert.equal(summary.budget.cost, null);
  assert.ok(Buffer.byteLength(JSON.stringify(summary) + "\n") <= 4096);
  const handoff = call(["handoff"]);
  assert.deepEqual(handoff.budget, summary.budget);
  const live = call(["handoff", "--stdin"], {
    resources: { catalog }, snapshot: { ...binding, signals: [] },
  });
  assert.deepEqual(live.recovery.eligible, []);
  assert.deepEqual(live.budget, summary.budget);
  assert.equal(summary.recovery.unknown, 1);
  assert.equal(handoff.reconcile.length, 1);
  assert.equal(handoff.reconcile[0].id, "a");
  const file = join(cwd, ".teamlead/v2/board.json");
  const damaged = JSON.parse(readFileSync(file, "utf8"));
  damaged.budget.limits.maxLaunches = 99;
  writeFileSync(file, JSON.stringify(damaged));
  event("pause", "stop", { reason: "fixture" });
  assert.match(board(), /Approved limits unavailable/);
  const paused = JSON.parse(readFileSync(join(cwd, ".teamlead/v2/supervision.json"), "utf8"));
  assert.equal(paused.budget, undefined);
  assert.equal(paused.budgetUnavailable, true);
  assert.equal(call(["handoff"]).budgetUnavailable, true);
});
