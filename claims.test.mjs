import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { clearCapacity } from "./simulated-capacity.mjs";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hostStatus, overlaps, updateHost, writeClaim } from "./teamlead-v2/claims.mjs";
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
const resources = () => ({ catalog: local, capacity: clearCapacity(local), byHost: { [host]: { catalog, capacity: clearCapacity(catalog) } } });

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
    const ready = (input = resources()) =>
      readiness(read(), projectBoards(root), input, undefined, p);
    function send(op, fields, live = catalog) {
      return locked(p, () => {
        const store = writer(root, binding, { includePeers: true });
        const s = store.state ?? start({ ...binding, goal: "fixture" });
        const e = { ...binding, op, rev: s.revision, key: "k" + s.revision, ...fields };
        const changed =
          op === "reserve"
            ? reserve(s, e, store.peers, { catalog: live, capacity: clearCapacity(live) }, p)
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
  assert.deepEqual(a.ready().ready, ["T1"]);
  assert.match(a.ready().blocked[0].reason, /continuation/);
  assert.throws(() => b.send("reserve", competing, local), /Stale reservation/);
  b.send("reserve", b.request(), local);
  assert.deepEqual(current(b.read().tasks[0]).target, target);
  assert.equal(a.ready().seats.occupied, 3);
  const peer = team("fresh", host, ["Src"]);
  assert.match(peer.ready().blocked[0].reason, /Overlapping/);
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

test("claims in two repositories overlap only through the same root, file or enclosing path", (t) => {
  const { p } = fixture(t);
  const other = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "claims-other-")));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  const nested = join(p.root, "vendor/nested");
  for (const root of [other, nested]) {
    fs.mkdirSync(join(root, "src"), { recursive: true });
    fs.writeFileSync(join(root, "src/file"), "source");
    execFileSync("git", ["init", "-q", "--template="], { cwd: root });
  }
  fs.symlinkSync("src", join(other, "lib"));
  fs.symlinkSync(other, join(p.root, "outside"));
  const claim = (repository, ...writePaths) =>
    writeClaim(
      { environment },
      { role: "implementation", host: environment, repository, writePaths },
      p,
    );
  assert.equal(overlaps(claim(p.root, "src"), claim(other, "src")), false);
  assert.equal(overlaps(claim(other, "src/file"), claim(other, "lib")), true);
  assert.equal(overlaps(claim(other, "docs"), claim(other, "src")), false);
  assert.equal(overlaps(claim(p.root, "vendor"), claim(nested, "src/file")), true);
  assert.throws(() => claim(p.root, "outside/src"), /outside repository/);
  fs.linkSync(join(other, "src/file"), join(p.root, "shared"));
  assert.equal(overlaps(claim(p.root, "shared"), claim(other, "src/file")), true);
});

test("a claim on a whole repository covers the files it shares with another", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "claims-whole-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const make = (...names) => {
    const root = join(dir, ...names);
    fs.mkdirSync(join(root, "src"), { recursive: true });
    fs.writeFileSync(join(root, "src/file"), "source");
    fs.writeFileSync(join(root, ".gitignore"), "ignored\n");
    execFileSync("git", ["init", "-q", "--template="], { cwd: root });
    return root;
  };
  const a = make("a");
  const b = make("b");
  const outside = join(dir, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(join(outside, "file"), "");
  const claim = (repository, ...writePaths) =>
    writeClaim({ environment }, { role: "implementation", host: environment, repository, writePaths });
  const shares = (left, right) => {
    const result = overlaps(left, right);
    assert.equal(overlaps(right, left), result, "the order does not matter");
    return result;
  };
  const link = join(a, "link");
  const file = join(b, "src/file");
  assert.equal(shares(claim(a, "."), claim(b, ".")), false);

  // [create the link, paths in b that share it, paths in b that do not]
  for (const [create, covered, separate] of [
    [() => fs.linkSync(file, link), [".", "src", "src/file"], ["docs"]],
    [() => fs.symlinkSync(file, link), [".", "src", "src/file"], ["docs"]],
    [() => fs.symlinkSync("../b/src/new", link), [".", "src", "src/new"], ["src/file"]],
    [() => fs.symlinkSync(join(outside, "file"), link), [], [".", "src"]],
  ]) {
    create();
    for (const name of covered) assert.equal(shares(claim(a, "."), claim(b, name)), true, name);
    for (const name of separate) assert.equal(shares(claim(a, "."), claim(b, name)), false, name);
    assert.equal(shares(claim(a, "src"), claim(b, ".")), false, "the link is not in src");
    fs.unlinkSync(link);
  }

  // Both repositories reach one file that belongs to neither.
  fs.symlinkSync(join(outside, "file"), link);
  fs.linkSync(join(outside, "file"), join(b, "shared"));
  assert.equal(shares(claim(a, "."), claim(b, ".")), true);
  assert.equal(shares(claim(a, "."), claim(b, "src")), false);
  fs.unlinkSync(join(b, "shared"));
  fs.unlinkSync(link);

  // The files in a linked folder are unknown, so it can only be claimed alone.
  fs.symlinkSync(outside, link, "junction");
  assert.equal(shares(claim(a, "."), claim(b, "docs")), true);
  assert.equal(shares(claim(a, "src"), claim(b, "docs")), false);
  assert.throws(() => claim(a, "link"), /outside repository/, "a narrow claim is still refused");
  fs.unlinkSync(link);

  // A narrow path can lead back to the whole repository, and a nested one has its own index.
  fs.linkSync(file, join(a, "hard"));
  fs.symlinkSync("..", join(a, "src/up"), "junction");
  assert.equal(shares(claim(a, "src"), claim(b, "src/file")), true);
  assert.equal(shares(claim(a, "src/file"), claim(b, "src/file")), false);
  fs.unlinkSync(join(a, "src/up"));
  fs.unlinkSync(join(a, "hard"));
  const nested = make("a", "vendor", "nested");
  fs.linkSync(file, join(nested, "src/hard"));
  for (const name of [".", "vendor", "vendor/nested"])
    assert.equal(shares(claim(a, name), claim(b, "src")), true, name);
  assert.equal(shares(claim(a, "src"), claim(b, "src")), false);
  fs.rmSync(join(a, "vendor"), { recursive: true });

  // Links that lead nowhere and ignored files do not block unrelated work.
  fs.symlinkSync("link", link);
  fs.symlinkSync("absent/file", join(a, "dangling"));
  fs.linkSync(file, join(a, "ignored"));
  assert.equal(shares(claim(a, "."), claim(b, ".")), false);
  assert.equal(shares(claim(a, "ignored"), claim(b, ".")), true);
});

test("a missing link target follows linked folders before it leaves them", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "claims-alias-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const [a, b] = ["a", "b"].map((name) => {
    const root = join(dir, name);
    fs.mkdirSync(join(root, "src/deep"), { recursive: true });
    fs.writeFileSync(join(root, "src/file"), "source");
    fs.writeFileSync(join(root, ".gitignore"), "ignored\n");
    execFileSync("git", ["init", "-q", "--template="], { cwd: root });
    return root;
  });
  const claim = (repository, name) =>
    writeClaim(
      { environment },
      { role: "implementation", host: environment, repository, writePaths: [name] },
    );
  const shares = (name) => {
    const [left, right] = [claim(a, "."), claim(b, name)];
    assert.equal(overlaps(right, left), overlaps(left, right));
    return overlaps(left, right);
  };
  const link = join(a, "shared");
  fs.symlinkSync(join(b, "src"), join(dir, "bridge"), "junction");
  fs.symlinkSync("bridge", join(dir, "second"));
  fs.symlinkSync(join(b, "src"), join(a, "ignored"), "junction");
  fs.symlinkSync("loop-b", join(dir, "loop-a"));
  fs.symlinkSync("loop-a", join(dir, "loop-b"));
  // Without the ignored link, a and b share nothing.
  assert.equal(shares("new"), false);

  // [link text, path in b where a write lands, paths in b that it does not reach]
  for (const [target, lands, separate] of [
    ["../b/new", "new", ["src", "docs"]],
    ["../bridge/../new", "new", ["src", "src/new", "docs"]],
    ["../bridge/new", "src/new", ["new", "src/file"]],
    ["../second/../new", "new", ["src", "docs"]],
    ["ignored/../new", "new", ["src", "docs"]],
    ["ignored/deep/../../new", "new", ["src", "docs"]],
    [dir + "/bridge/../new", "new", ["src", "docs"]],
    ["../bridge/./..//absent/new", "absent/new", ["src", "new"]],
    ["../bridge/../absent/../new", "new", ["src", "docs"]],
    ["../bridge/../src/file", "src/file", ["new", "src/deep"]],
    ["../new", undefined, ["new", "src"]],
    ["../loop-a/../b/new", undefined, ["new", "src"]],
    ["shared/../../b/new", undefined, ["new", "src"]],
  ]) {
    fs.symlinkSync(target, link);
    if (lands) {
      const file = join(b, lands);
      const existing = fs.existsSync(file);
      if (!existing && !target.includes("absent")) {
        fs.writeFileSync(link, "landed");
        assert.equal(fs.readFileSync(file, "utf8"), "landed", target);
        assert.equal(shares(lands), true, target + " exists");
        fs.unlinkSync(file);
      }
      assert.equal(shares(lands), true, target);
      assert.equal(shares("."), true, target);
    }
    for (const name of separate) assert.equal(shares(name), false, target + " and " + name);
    fs.unlinkSync(link);
  }

  // A chain that the system refuses to follow ends the search.
  for (let i = 0; i < 64; i++) fs.symlinkSync("../b/chain-" + (i + 1), join(b, "chain-" + i));
  fs.symlinkSync("../b/chain-0", link);
  assert.equal(shares("src"), false);
});

test("tracked aliases at a linked base follow linked folders before they leave them", (t) => {
  const { p } = fixture(t);
  const git = (...args) =>
    execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=T", ...args], {
      cwd: p.root,
      encoding: "utf8",
    }).trim();
  const links = {
    bridge: "ui/src",
    shared: "bridge/../new",
    plain: "ui/../new",
    chain: "shared",
    "loop-a": "loop-b",
    "loop-b": "loop-a",
    top: "ui/..",
    self: "self",
    escape: "bridge/../../../outside",
  };
  for (const [name, target] of Object.entries(links)) fs.symlinkSync(target, join(p.root, name));
  git("add", "--all");
  git("commit", "-qm", "links");
  const base = git("rev-parse", "HEAD");
  const claim = (destination, name) =>
    writeClaim(
      { environment },
      {
        role: "implementation",
        host: destination,
        repository: destination === host ? "C:\\Repo" : p.root,
        writePaths: [name],
        base,
      },
      p,
    );
  const shares = (name, local) => overlaps(claim(host, name), claim(environment, local));
  for (const [name, covered, separate] of [
    ["shared", ["ui/new", "ui"], ["new", "ui/src", "docs"]],
    ["chain", ["ui/new"], ["new", "docs"]],
    ["plain", ["new"], ["ui/new", "docs"]],
    ["bridge/file", ["ui/src/file"], ["ui/new"]],
    ["loop-a", [], ["ui", "docs"]],
    ["top", ["ui/new", "docs"], []],
  ]) {
    for (const local of covered) assert.equal(shares(name, local), true, name + " and " + local);
    for (const local of separate) assert.equal(shares(name, local), false, name + " and " + local);
  }
  assert.equal(overlaps(claim(host, "shared"), claim(host, "chain")), true);
  assert.throws(() => claim(host, "self"), /Cyclic/);
  assert.throws(() => claim(host, "escape"), /outside repository/);
});

test("links in the approved commit are claimed where a worker checkout would follow them", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "claims-approved-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (cwd, ...args) =>
    execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=T", ...args], {
      cwd,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  const [core, ui] = ["core", "ui"].map((name) => {
    const root = join(dir, name, "src");
    for (const folder of ["a", "b"]) fs.mkdirSync(join(root, folder), { recursive: true });
    for (const file of ["file", "a/file", "b/file", "../outside"])
      fs.writeFileSync(join(root, file), name);
    git(root, "init", "-q", "--template=");
    git(root, "add", "--all");
    git(root, "commit", "-qm", "base");
    return root;
  });
  const one = join(dir, "one");
  const two = join(dir, "two");
  for (const file of [one, two]) fs.writeFileSync(file, "");
  fs.symlinkSync("loop", join(dir, "core/loop"));
  const worker = join(dir, "worker");
  git(ui, "worktree", "add", "-q", "--detach", worker);
  // Commit these links, and optionally leave the primary checkout without them.
  const commit = (root, links, dirty) => {
    git(root, "checkout", "-q", "--force", "HEAD");
    git(root, "rm", "-q", "--ignore-unmatch", "a/link", "a/chain", "out");
    fs.mkdirSync(join(root, "a"), { recursive: true });
    for (const [name, target] of Object.entries(links)) {
      fs.symlinkSync(target, join(root, "a", name));
      git(root, "add", "a/" + name);
    }
    git(root, "commit", "-q", "--allow-empty", "-m", "links");
    if (dirty) for (const name of Object.keys(links)) fs.unlinkSync(join(root, "a", name));
    return git(root, "rev-parse", "HEAD");
  };
  const claim = (repository, base, ...writePaths) =>
    writeClaim(
      { environment },
      { role: "implementation", host: environment, repository, base, writePaths },
    );
  const shares = (left, right) => {
    assert.equal(overlaps(right, left), overlaps(left, right), "the order does not matter");
    return overlaps(left, right);
  };
  const plain = commit(ui, {});
  const relative = "../../outside";

  for (const dirty of [false, true]) {
    // [links in core, link in ui, whether whole claims share a file]
    for (const [links, other, expected] of [
      [{}, undefined, false],
      [{ link: "../b/file" }, "../b/file", false],
      [{ link: "../../src/a/../b/file" }, undefined, true],
      [{ link: relative }, relative, true],
      [{ link: relative }, undefined, true],
      [{ link: "chain", chain: relative }, undefined, true],
      [{ link: one }, one, true],
      [{ link: "chain", chain: one }, one, true],
      [{ link: one }, two, false],
      [{ link: one }, undefined, false],
      [{ link: join(dir, "missing") }, undefined, true],
      [{ link: dir }, undefined, true],
      [{ link: join(worker, "file") }, undefined, true],
      [{ link: "link" }, undefined, false],
      [{ link: "../../loop/../outside" }, undefined, true],
    ]) {
      const base = commit(core, links, dirty);
      const right = other ? commit(ui, { link: other }) : plain;
      const label = JSON.stringify([links, other, dirty]);
      assert.equal(shares(claim(core, base, "."), claim(ui, right, ".")), expected, label);
      // Paths without the link stay usable next to any claim, and one with it is refused.
      assert.equal(shares(claim(core, base, "b", "file"), claim(ui, plain, ".")), false, label);
      const { link, chain = link } = links;
      if (link && link !== "link" && !chain.startsWith("../b"))
        for (const name of ["a", "a/link"])
          assert.throws(() => claim(core, base, name), /outside repository|Unresolved|ELOOP/, label);
    }

    // A link to another folder of the same repository is claimed by that name as well.
    const base = commit(core, { link: "chain", chain: "../b" }, dirty);
    for (const name of ["a", "a/link", "a/link/new"]) {
      assert.equal(shares(claim(core, base, name), claim(core, base, "b/new")), true, name);
      assert.equal(shares(claim(core, base, name), claim(core, base, "file")), false, name);
      assert.equal(shares(claim(core, base, name), claim(ui, plain, ".")), false, name);
    }

    // A narrow path can lead back to the whole repository.
    const back = commit(core, { link: "..", "../out": relative }, dirty);
    assert.equal(shares(claim(core, back, "a"), claim(ui, plain, "file")), true);
    assert.equal(shares(claim(core, back, "a"), claim(core, back, "b")), true);
  }

  // Links that stay inside a clean checkout leave an existing claim as it was saved.
  const inner = commit(core, { link: "../b", chain: "../file" });
  for (const name of [".", "a", "a/link", "a/link/new"])
    assert.deepEqual(claim(core, inner, name), claim(core, undefined, name));
  // A base that Git cannot read proves nothing about its links.
  assert.equal(shares(claim(core, "0".repeat(40), "file"), claim(ui, plain, "file")), true);
  assert.equal(shares(claim(core, "0".repeat(40), "b"), claim(core, inner, "file")), false);
});

test("a moved primary keeps its saved aliases and follows the links that it has now", (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "claims-moved-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const p = { root: join(dir, "core") };
  fs.mkdirSync(join(p.root, "src"), { recursive: true });
  for (const name of ["first", "second", "third"]) fs.writeFileSync(join(p.root, name), "");
  execFileSync("git", ["init", "-q", "--template="], { cwd: p.root });
  const link = join(p.root, "src/link");
  fs.symlinkSync("../first", link);
  const task = (id, repository, ...writePaths) => ({
    id,
    attempts: [],
    assignment: { id, role: "implementation", host: environment, repository, writePaths },
  });
  const own = task("own", p.root, "src");
  const board = { environment, tasks: [own] };
  const claimOf = (t) => writeClaim(board, t.assignment, p);
  const before = claimOf(own);
  own.attempts.push({ state: "running", claim: before });
  assert.deepEqual(claimOf(own), before, "nothing changes without a move");

  fs.renameSync(p.root, join(dir, "moved"));
  p.root = join(dir, "moved");
  fs.unlinkSync(join(p.root, "src/link"));
  fs.symlinkSync("../second", join(p.root, "src/link"));
  const live = claimOf(own);
  for (const [name, expected] of [
    ["src", true],
    ["src/file", true],
    [".", true],
    ["first", true],
    ["second", true],
    ["third", false],
  ]) {
    const next = claimOf(task("next", p.root, name));
    assert.equal(overlaps(next, live), expected, name);
    assert.equal(overlaps(live, next), expected, name + " in the other order");
  }
  assert.deepEqual(JSON.parse(JSON.stringify(live)), live, "a claim is plain data");
});
