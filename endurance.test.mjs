import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fixture } from "./endurance/fixture.mjs";

const target = { providerInstanceId: "sim", model: "fixture", options: {} };
const catalog = {
  providers: [
    {
      providerInstanceId: "sim",
      driverKind: "codex",
      canRunChildTask: true,
      models: [{ id: target.model }],
    },
  ],
};

function team(f, lead, host, peer) {
  const binding = { environment: "local", project: "fixture", lead };
  const run = (...args) => f.run(lead, ...args);
  const history = [];
  let session;
  const event = (op, fields, offset = 0) => {
    const rev = history.length + offset;
    return { ...binding, session, rev, op, key: "k" + rev, ...fields };
  };
  function send(...events) {
    const result = run(["event"], events);
    for (const { catalog, capacity, ...e } of events) {
      if (e.rev === history.length) history.push(JSON.parse(JSON.stringify(e)));
    }
    assert.equal(result.revision, history.length);
    return result;
  }
  function verify() {
    const board = run(["show"]);
    assert.equal(board.lead, lead);
    assert.equal(board.revision, history.length);
    assert.deepEqual(board.history.map((h) => h.key), history.map((e) => e.key));
    assert.deepEqual(board.history.map((h) => JSON.parse(h.payload)), history);
    return board;
  }
  const task = (id, link, path) => ({
    id,
    title: "Edit " + path,
    role: "implementation",
    scope: path,
    checks: "diff",
    repository: link.repo,
    host: link.id,
    writePaths: [path],
    branch: "main",
    base: f.base,
    target,
    why: "scripted",
  });
  const tasks = [
    task("work", host, "src/" + host.id),
    task("overlap", peer, "src/" + peer.id + "/file"),
    task("spare", host, "docs"),
  ];
  send(event("init", { goal: lead }));
  session = verify().history[0].at;
  send(event("propose", { catalog, tasks }));
  const proposal = verify().proposal;
  send(event("approve", { proposal: proposal.key, proposalDigest: proposal.digest, reason: "owner" }));
  const reserve = (id, fields) =>
    event("reserve", {
      id,
      host: tasks.find((task) => task.id === id).host,
      target,
      catalog: { ...catalog, environmentId: tasks.find((task) => task.id === id).host },
      proposal: proposal.key,
      base: f.base,
      strategy: "initial",
      why: "approved",
      ...fields,
    });
  const resources = (id) => ({ catalog: { ...catalog, environmentId: id } });
  const byHost = { [host.id]: resources(host.id), [peer.id]: resources(peer.id) };
  function ticket(id) {
    const request = reserve(id);
    request.catalog = byHost[request.host].catalog;
    request.ticket = run(["ready", "--stdin"], { byHost }).tickets[id];
    assert.ok(request.ticket);
    return request;
  }
  const work = reserve("work");
  const launch = () => {
    Object.assign(work, ticket("work"));
    send(work);
    send(work);
    const claim = event("launch", {
      id: work.id, attempt: work.key, proposal: proposal.key, catalog: work.catalog,
    });
    const receipt = send(claim);
    assert.ok(receipt.clientRequestId);
    reject(claim, /already claimed/);
    return receipt.clientRequestId;
  };
  const observe = (state, fields) =>
    event("observe", { id: work.id, attempt: work.key, state, ...fields });
  const reject = (input, pattern) => run(["event"], input, pattern);
  const ready = () => run(["ready", "--stdin"], { byHost });
  return { lead, host, event, run, ready, send, verify, reserve, work, observe, reject, ticket, launch };
}

function compete(a, b) {
  const path = "topics/shared.md";
  const write = (team, rev, text, error) => team.run(["memory", "write", path, rev], text, error);
  const initial = write(a, "new", "original");
  const first = write(b, initial.revision, "original\n" + b.lead);
  write(a, initial.revision, a.lead, /edited since read/);
  const current = a.run(["memory", "read", path]);
  assert.equal(current.content, "original\n" + b.lead);
  const merged = write(a, current.revision, current.content + "\n" + a.lead);
  assert.equal(fs.readFileSync(first.backup, "utf8"), "original");
  assert.equal(fs.readFileSync(merged.backup, "utf8"), current.content);
  return () => assert.equal(b.run(["memory", "read", path]).content, current.content + "\n" + a.lead);
}

function reconcile(team, phase, state) {
  const report = team.run(["handoff"]);
  assert.equal(report.board.lead, team.lead);
  assert.equal(report.board.phase, phase);
  assert.equal(report.proposal.status, "approved");
  assert.equal(report.reconcile.length, 1);
  const [row] = report.reconcile;
  assert.equal(row.attempt, team.work.key);
  assert.equal(row.id, team.work.id);
  assert.equal(row.host, team.host.id);
  assert.equal(row.recordedState, state);
  return row;
}

function provider() {
  const jobs = new Map();
  const cancellations = [];
  function launch(team) {
    const clientRequestId = team.launch();
    const row = reconcile(team, "open", "unknown");
    const taskId = "native-" + row.host;
    assert.ok(!jobs.has(taskId), "duplicate dispatch");
    const ids = {
      clientRequestId,
      taskId,
      runId: "run-" + row.host,
      remoteChild: { environmentId: row.host, threadId: "child-" + row.host },
    };
    const job = { owner: team.lead, ids, state: "running" };
    jobs.set(taskId, job);
    return job;
  }
  function lookup(team, row) {
    const job = jobs.get(row.taskId);
    assert.equal(job?.owner, team.lead);
    assert.equal(row.runId, job.ids.runId);
    assert.equal(row.childThreadId, job.ids.remoteChild.threadId);
    assert.equal(row.host, job.ids.remoteChild.environmentId);
    if (!team.host.connected) throw Error("link down");
    return job;
  }
  function cancel(team, row) {
    const job = lookup(team, row);
    assert.equal(job.state, "running");
    cancellations.push(row.taskId);
    if (cancellations.length === 1) throw Error("cancel refused");
    job.state = "cancelled";
  }
  return { launch, lookup, cancel, jobs, cancellations };
}

function exercise(f, a, b, seed) {
  let state = seed;
  const before = f.footprint();
  for (let wave = 0; wave < 8; wave++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    for (const team of state >>> 31 ? [a, b] : [b, a]) {
      const batch = Array.from({ length: 16 }, (_, i) =>
        team.event("note", { reason: [team.lead, wave, state, i].join("/") }, i),
      );
      team.send(...batch);
      const size = f.footprint();
      team.send(...batch);
      assert.deepEqual(f.footprint(), size, "duplicate delivery grew the repository");
      const { ready, seats } = team.ready();
      assert.deepEqual(ready, ["spare"]);
      assert.equal(seats.occupied, 4);
    }
    const size = f.footprint();
    assert.ok(size.bytes - before.bytes <= (wave + 1) * 16 * 1024, "growth per unique note");
    assert.equal(size.files, before.files);
  }
  return f.footprint().bytes - before.bytes;
}

for (const seed of [17, 42]) {
  test("linked workers and interrupted owner controls, seed " + seed, async (t) => {
    const start = process.hrtime.bigint();
    const f = fixture(t);
    const [west, east] = ["west", "east"].map((id) => ({
      id,
      repo: f.snapshot(id),
      connected: true,
    }));
    const teams = [team(f, "alpha", west, east), team(f, "beta", east, west)];
    const [a, b] = seed % 2 ? teams : teams.reverse();
    const checkMemory = compete(a, b);
    const native = provider();
    for (const host of [west, east]) {
      a.run(["host", "update"], {
        environment: "local", host: host.id, link:{environmentId:host.id,epoch:null,status:"reachable"},epoch: null, connected: true, attempts: [],
      });
    }
    const offlineRequest = a.ticket("overlap");
    const stale = f.snapshot("copy");
    const dirty = join(f.primary, "owner.txt");
    fs.writeFileSync(dirty, "uncommitted");
    const fast = native.launch(a);
    const slow = native.launch(b);
    a.send(a.observe("running", fast.ids));
    b.host.connected = false; // Launch reply lost before the lead has any native IDs.
    b.send(b.observe("unknown"));
    b.reject(b.reserve("work", { attempt: b.work.key, strategy: "retry" }), /Unresolved attempt/);
    a.reject(a.reserve("overlap"), /Overlapping write paths/);
    assert.deepEqual(a.ready().ready, ["spare"]);
    assert.equal(reconcile(b, "open", "unknown").taskId, null);

    // Measure the boundary separately. A stale checkout has its own lock and no
    // knowledge of the primary's claims. Never dispatch from this copy.
    const offlineOverlap = f.offlineClaim(stale, offlineRequest);

    b.host.connected = true;
    b.send(b.observe("running", slow.ids));
    a.reject(a.observe("running", { ...slow.ids, clientRequestId: fast.ids.clientRequestId }), /Remote child mismatch|Native ID mismatch/);
    b.reject(b.observe("running", { taskId: fast.ids.taskId }), /Native ID mismatch/);
    a.reject(b.event("halt", { reason: "wrong team" }), /owning T3 thread/);
    assert.equal(f.run("unrelated", ["recover"]), "");
    assert.equal(f.run("unrelated", ["handoff"]).board, null);

    fs.mkdirSync(join(a.host.repo, "src", a.host.id), { recursive: true });
    fs.writeFileSync(join(a.host.repo, "src", a.host.id, "file"), "done");
    f.git(a.host.repo, "add", "src/" + a.host.id + "/file");
    f.git(a.host.repo, "commit", "-qm", "result");
    fast.state = "completed";
    fast.commit = f.git(a.host.repo, "rev-parse", "HEAD");
    // Drop the completion wake. Leave the other job running through every wave.
    const waveGrowthBytes = exercise(f, a, b, seed);
    for (const team of teams) {
      team.verify();
      team.reject(
        team.reserve("work", { attempt: team.work.key, strategy: "retry" }),
        /Unresolved attempt/,
      );
    }
    const pause = a.event("pause", { reason: "owner pause" });
    const halt = b.event("halt", { reason: "owner halt" });
    await f.interrupt(halt, () => a.reject(pause, /Writer busy/));
    assert.match(b.run(["recover"]), /Phase halt/);
    b.send(halt);
    const index = JSON.parse(fs.readFileSync(join(f.primary, ".teamlead/v2/sessions.json"), "utf8"));
    const haltHint = index.sessions.find((row) => row.lead === b.lead).phase;
    assert.equal(b.run(["sessions"]).find((row) => row.lead === b.lead).phase, "halt");
    assert.equal(b.send(b.work).phase, "halt");
    b.reject(b.reserve("spare"), /suspended/);
    a.send(pause);
    a.reject(a.reserve("spare"), /suspended/);

    const first = reconcile(b, "halt", "running");
    const cancel = { id: b.work.id, attempt: b.work.key, taskId: first.taskId };
    const initial = b.event("cancel", { ...cancel, status: "requested" });
    b.send(initial);
    assert.throws(() => native.cancel(b, first), /cancel refused/);
    b.send(b.event("cancel", { ...cancel, status: "failed", request: initial.key, reason: "refused" }));
    b.send(b.observe("stopping", { reason: "cancellation failed, still live" }));
    b.reject(b.event("close", { reason: "premature" }), /Reconcile live attempts/);
    b.host.connected = false;
    const pending = reconcile(b, "halt", "stopping");
    assert.throws(() => native.lookup(b, pending), /link down/);
    assert.equal(slow.state, "running");
    assert.match(a.run(["recover"]), /Phase pause/);
    const result = native.lookup(a, reconcile(a, "pause", "running"));
    assert.equal(result.state, "completed");
    const terminal = (job) => ({
      taskId: job.ids.taskId,
      childRunId: null,
      remoteChild: job.ids.remoteChild,
      status: job.state,
      workState: "result_available",
      hasPendingChildRuns: false,
    });
    const report = a.run(["reconcile"], {
      ...a.event("snapshot", {}), signals: [terminal(result)],
    });
    assert.equal(report.missed[0].taskId, fast.ids.taskId);
    const completion = a.event("reconcile", {
      id: a.work.id, attempt: a.work.key, source: "recovery", native: terminal(result),
      commit: result.commit,
      result: "done",
    });
    a.send(completion);
    a.send(completion);
    a.send(a.event("resume", { reason: "owner resumed paused work" }));
    a.reject(a.reserve("overlap"), /Overlapping write paths/);
    assert.match(b.run(["recover"]), /Phase halt/);
    b.host.connected = true;
    const retry = reconcile(b, "halt", "stopping");
    const retried = b.event("cancel", {
      ...cancel, status: "requested", request: initial.key, reason: "reconnected",
    });
    b.send(retried);
    native.cancel(b, retry);
    const confirmed = native.lookup(b, retry);
    assert.equal(confirmed.state, "cancelled");
    b.send(b.event("reconcile", {
      id: b.work.id, attempt: b.work.key, source: "recovery", native: terminal(confirmed),
      remoteStop:{...confirmed.ids.remoteChild,taskId:confirmed.ids.taskId,runId:confirmed.ids.runId,active:false,queued:false,evidence:"simulated peer confirmed stopped"},
    }));
    assert.deepEqual(a.ready().ready, ["overlap", "spare"]);
    assert.deepEqual(b.ready().ready, []);
    assert.equal(native.jobs.size, 2);
    assert.deepEqual(native.cancellations, [slow.ids.taskId, slow.ids.taskId]);

    for (const team of teams) {
      const board = team.verify();
      assert.equal(board.phase, team === a ? "open" : "halt");
      assert.deepEqual(team.run(["handoff"]).reconcile, []);
      const job = team === a ? fast : slow;
      const attempts = board.tasks.flatMap((task) => task.attempts);
      assert.equal(attempts.length, 1);
      const [attempt] = attempts;
      assert.equal(attempt.state, job.state);
      assert.equal(attempt.taskId, job.ids.taskId);
      assert.equal(attempt.runId, job.ids.runId);
      assert.deepEqual(attempt.remoteChild, job.ids.remoteChild);
      assert.equal(attempt.commit, job.commit);
    }
    checkMemory();
    assert.equal(f.git(f.primary, "rev-parse", "HEAD"), f.base);
    assert.equal(fs.readFileSync(dirty, "utf8"), "uncommitted");
    assert.equal(f.git(a.host.repo, "show", fast.commit + ":src/" + a.host.id + "/file"), "done");
    t.diagnostic(
      JSON.stringify({
        seed,
        paused: a.lead,
        halted: b.lead,
        haltHint,
        offlineOverlap,
        simulatedLaunches: native.jobs.size,
        liveCalls: 0,
        waveGrowthBytes,
        ...f.stats,
        ...f.footprint(),
        wallMs: Number((process.hrtime.bigint() - start) / 1000000n),
      }),
    );
    {
      assert.equal(haltHint, "halt");
      assert.equal(offlineOverlap, false, "disconnected scheduler admitted an overlapping claim");
    }
  });
}
