import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hostStatus, updateHost } from "./teamlead-v2/claims.mjs";
import { locked } from "./teamlead-v2/files.mjs";
import { apply, current, start } from "./teamlead-v2/policy.mjs";
import { assertDispatch, readiness, reserve } from "./teamlead-v2/scheduling.mjs";
import { projectBoards, selectBoard, writer } from "./teamlead-v2/sessions.mjs";

const environment = "primary";
const host = "linked";
const target = {
  providerInstanceId: "cursor",
  model: "grok-4.7",
  options: { reasoning_effort: "xhigh", fastMode: false },
};
const catalog = {
  environmentId: host,
  providers: [
    {
      driverKind: "cursor",
      providerInstanceId: "cursor",
      canRunChildTask: true,
      models: [
        {
          id: target.model,
          options: [
            { id: "reasoning_effort", values: ["low", "medium", "high", "xhigh"] },
            { id: "fastMode", values: [false, true] },
          ],
        },
      ],
    },
  ],
};
const local = { ...catalog, environmentId: environment };
const resources = { catalog: local, byHost: { [host]: { catalog } } };

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "claims-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const p = { root, common: join(root, ".git") };
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.email=test@example.invalid", "-c", "user.name=Test", ...args],
      { cwd: root, encoding: "utf8" },
    ).trim();
  git("init", "-q", "--template=");
  fs.mkdirSync(join(root, ".agents/skills"), { recursive: true });
  fs.mkdirSync(join(root, ".claude"));
  fs.symlinkSync("../.agents/skills", join(root, ".claude/skills"));
  git("add", "--", ".claude/skills");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const status = () => hostStatus(p, { environment, host });
  const connect = (observed = status()) =>
    updateHost(p, {
      ...observed,
      connected: true,
      link: { environmentId: host, epoch: observed.epoch, status: "reachable" },
      signals: observed.attempts.map((a) => ({
        epoch: observed.epoch,
        taskId: a.taskId,
        remoteChild: a.remoteChild,
        childRunId: null,
        status: "running",
        workState: "working",
      })),
    });
  const disconnect = () => updateHost(p, { ...status(), connected: false });
  function team(lead, destination, paths) {
    const binding = { lead, environment, project: root };
    const read = () => selectBoard(root, lead);
    const ready = (input = resources) =>
      readiness(read(), projectBoards(root), input, undefined, p);
    function send(op, fields, live = catalog) {
      return locked(p, () => {
        const store = writer(root, binding, { includePeers: true });
        const s = store.state ?? start({ ...binding, goal: "fixture" });
        const e = { ...binding, op, rev: s.revision, key: "k" + s.revision, ...fields };
        const changed =
          op === "reserve"
            ? reserve(s, e, store.peers, { catalog: live }, p)
            : apply(s, e, { catalog: live, verifyBase: () => {} });
        if (changed) store.save(s, "fixture");
        return e;
      });
    }
    send("init");
    send("propose", {
      tasks: paths.map((path, i) => ({
        id: "T" + i,
        role: "implementation",
        title: "task",
        scope: "source",
        checks: "test",
        repository: destination === environment ? root : "C:\\Repo",
        branch: "main",
        base,
        host: destination,
        target,
        why: "approved",
        writePaths: [path],
      })),
    });
    send("approve", { proposal: "k1", reason: "owner" });
    function request(id = "T0") {
      const s = read();
      return {
        id,
        host: destination,
        target,
        proposal: "k1",
        base,
        session: s.history[0].at,
        rev: s.revision,
        ticket: ready().tickets[id],
        strategy: "edit",
        why: "fit",
      };
    }
    return { read, send, request, ready };
  }
  return { p, team, connect, disconnect, status };
}

test("a linked reservation needs the primary's current ticket, matching host and live capabilities", (t) => {
  const { p, team, connect, disconnect, status } = fixture(t);
  const a = team("A", host, ["Src", "docs"]);
  const before = a.read();
  assert.deepEqual(a.ready().ready, []);
  assert.throws(() => a.send("reserve", a.request()), /disconnected/);
  connect();
  const first = a.request();
  assert.ok(first.ticket);
  assert.deepEqual(a.ready({ catalog }).ready, []);
  assert.throws(() => a.send("reserve", first, local), /approved host/);
  assert.throws(() => a.send("reserve", { ...first, ticket: undefined }), /Stale reservation/);
  assert.throws(() => a.send("reserve", { ...first, id: "T1" }), /Stale reservation/);
  assert.throws(() => hostStatus(p, { environment: "other", host }), /scheduler/);
  const old = status();
  disconnect();
  assert.throws(() => connect(old), /Stale host epoch/);
  assert.throws(() => a.send("reserve", first), /disconnected/);
  connect();
  assert.throws(() => a.send("reserve", first), /Stale reservation/);
  assert.deepEqual(a.read(), before);
  const fresh = a.send("reserve", a.request());
  const reserved = a.read();
  const dispatch = {
    id: fresh.id,
    attempt: fresh.key,
    rev: reserved.revision,
    session: fresh.session,
  };
  assertDispatch(reserved, dispatch, { catalog }, p);
  const disabled = structuredClone(catalog);
  disabled.providers[0].models[0].enabled = false;
  assert.throws(() => assertDispatch(reserved, dispatch, { catalog: disabled }, p), /unavailable/);
  a.send("pause", { reason: "owner" });
  assert.throws(() => assertDispatch(reserved, dispatch, { catalog }, p), /Stale dispatch board/);
  const paused = a.read();
  disconnect();
  assert.throws(() => assertDispatch(reserved, dispatch, { catalog }, p), /disconnected/);
  assert.throws(() => connect(), /Reconcile/);
  a.send("reserve", fresh);
  assert.deepEqual(a.read(), paused);
  a.send("observe", {
    id: fresh.id,
    attempt: fresh.key,
    state: "cancelled",
    reason: "confirmed no launch",
  });
  connect();
  assert.throws(() => assertDispatch(reserved, dispatch, { catalog }, p), /epoch/);
  assert.throws(() => assertDispatch(a.read(), dispatch, { catalog }, p), /Stale/);
});

test("restart and reconciliation preserve uncertain seats, paths and native identity across teams", (t) => {
  const { p, team, connect, disconnect, status } = fixture(t);
  const a = team("A", host, ["Src", "docs"]);
  const b = team("B", environment, ["src/file", "unrelated"]);
  connect();
  const competing = b.request();
  const first = a.send("reserve", a.request());
  assert.throws(() => b.send("reserve", competing, local), /Overlapping/);
  a.send("launch",{id:"T0", attempt:first.key,proposal:"k1",session:a.read().history[0].at});
  const identity = {
    clientRequestId: a.read().tasks[0].attempts[0].clientRequestId,
    id: "T0",
    attempt: first.key,
    taskId: "native",
    runId: "run",
    remoteChild: { environmentId: host, threadId: "child" },
  };
  a.send("observe", { ...identity, state: "running" });
  disconnect();
  a.send("observe", { id: identity.id, attempt: first.key, state: "unknown" });
  a.send("halt", { reason: "stop" });
  const saved = a.read();
  assert.deepEqual(a.ready().ready, []);
  assert.deepEqual(b.ready().ready, ["T1"]);
  assert.equal(b.ready().seats.occupied, 3);
  assert.throws(() => connect(), /Reconcile/);
  assert.throws(() => connect({ ...status(), attempts: [] }), /Reconcile/);
  assert.throws(() => b.send("reserve", competing, local), /Overlapping/);
  assert.deepEqual(a.read(), saved);
  assert.deepEqual(current(saved.tasks[0]).target, target);
  assert.equal(current(saved.tasks[0]).taskId, "native");
  const stale = status();
  a.send("observe", { ...identity, state: "running" });
  assert.throws(() => connect(stale), /Reconcile/);
  const wrong = status();
  wrong.attempts[0].remoteChild.threadId = "someone-else";
  assert.throws(() => connect(wrong), /Reconcile/);
  assert.throws(() => updateHost(p, { ...status(), connected: true }), /Reconcile/);
  assert.throws(() => locked(p, () => connect()), /Writer busy/);
  connect();
  assert.deepEqual(a.ready().ready, []);
  assert.deepEqual(b.ready().ready, ["T1"]);
  assert.throws(() => a.send("resume", { reason: "owner" }), /Reconcile/);
  a.send("reconcile", {
    id: identity.id,
    attempt: identity.attempt,
    session: saved.history[0].at,
    source: "recovery",
    remoteStop:{...identity.remoteChild,taskId:identity.taskId,runId:identity.runId,active:false,queued:false,evidence:"verified remote idle"},
    native: {
      taskId: identity.taskId,
      childRunId: identity.runId,
      remoteChild: identity.remoteChild,
      status: "cancelled",
      workState: "result_available",
      hasPendingChildRuns: false,
    },
  });
  a.send("resume", { reason: "owner" });
  assert.deepEqual(a.ready().ready, ["T0", "T1"]);
  assert.throws(() => b.send("reserve", competing, local), /Stale reservation/);
  b.send("reserve", b.request(), local);
  assert.deepEqual(current(b.read().tasks[0]).target, target);
  assert.equal(a.ready().seats.occupied, 3);
  assert.match(a.ready().blocked[0].reason, /Overlapping/);
});

test("linked and local aliases share ownership even when linked paths are not mounted", (t) => {
  const { team, connect } = fixture(t);
  const a = team("A", host, [".claude/skills/task"]);
  const b = team("B", environment, [".agents/skills/task"]);
  const c = team("C", host, [".agents/skills/task"]);
  connect();
  a.send("reserve", a.request());
  assert.deepEqual(b.ready().ready, []);
  assert.deepEqual(c.ready().ready, []);
});

test("a later reservation does not strand an earlier one and atomic saves preserve ownership", (t) => {
  const { p, team } = fixture(t);
  fs.writeFileSync(join(p.root, "one"), "before");
  const a = team("A", environment, ["one", "two"]);
  const first = a.send("reserve", a.request(), local);
  a.send("reserve", a.request("T1"), local);
  const s = a.read();
  const dispatch = () =>
    assertDispatch(
      s,
      { id: "T0", attempt: first.key, rev: s.revision, session: first.session },
      { catalog: local },
      p,
    );
  dispatch();
  fs.writeFileSync(join(p.root, "temp"), "after");
  fs.renameSync(join(p.root, "temp"), join(p.root, "one"));
  dispatch();
  fs.unlinkSync(join(p.root, "one"));
  fs.symlinkSync("two", join(p.root, "one"));
  fs.writeFileSync(join(p.root, "two"), "other");
  assert.throws(dispatch, /changed|Overlapping/);
});

test("unreadable host registry blocks linked scheduling without disabling local work", (t) => {
  const { p, team } = fixture(t);
  const a = team("A", environment, ["app"]);
  const b = team("B", host, ["lib"]);
  fs.writeFileSync(join(p.common, "teamlead-v2-hosts.json"), "torn");
  assert.deepEqual(a.ready().ready, ["T0"]);
  assert.deepEqual(b.ready().ready, []);
});

test("Unicode case aliases and aliases within a directory stay exclusive", (t) => {
  const { p, team } = fixture(t);
  fs.mkdirSync(join(p.root, "folder"));
  fs.mkdirSync(join(p.root, "other"));
  fs.symlinkSync("../other", join(p.root, "folder/link"));
  const a = team("A", environment, ["folder", "straße/ς/ſ/µ"]);
  const b = team("B", environment, ["other/a", "STRASSE/σ/s/μ"]);
  a.send("reserve", a.request(), local);
  a.send("reserve", a.request("T1"), local);
  assert.deepEqual(b.ready().ready, []);
});

test("package claims skip ignored dependencies but retain tracked and unignored aliases", (t) => {
  const { p, team } = fixture(t);
  fs.writeFileSync(join(p.root, ".gitignore"), "node_modules/\n.venv\nbuild\n");
  fs.mkdirSync(join(p.root, "dependency"));
  for (const name of ["a", "b"]) {
    const dir = join(p.root, "packages", name);
    fs.mkdirSync(join(dir, "node_modules"), { recursive: true });
    fs.symlinkSync("../../../dependency", join(dir, "node_modules/shared"));
    fs.symlinkSync("../../../", join(dir, ".venv"));
    fs.symlinkSync("missing", join(dir, "build"));
  }
  fs.mkdirSync(join(p.root, "source"));
  fs.symlinkSync("../../../source", join(p.root, "packages/a/node_modules/tracked"));
  execFileSync("git", ["add", "-f", "--", "packages/a/node_modules/tracked"], { cwd: p.root });
  const a = team("A", environment, ["packages/a"]);
  const b = team("B", environment, ["packages/b", "source/file"]);
  a.send("reserve", a.request(), local);
  assert.deepEqual(b.ready().ready, ["T0"]);
  fs.symlinkSync("../a", join(p.root, "packages/b/link"));
  assert.deepEqual(b.ready().ready, []);
});
