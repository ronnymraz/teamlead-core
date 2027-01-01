import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fixture } from "./endurance/fixture.mjs";
import { parseArgs, prepareOutput } from "./endurance/run.mjs";
import {
  MAX_DURATION_SECONDS, MAX_WAVES, runCampaign, schedule, digestPath,
  createSimulatedFabric, lostEvidence, leakedSeats,
} from "./endurance/scenarios.mjs";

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
    repository: "/linked/" + link.id + "/project",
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
  function recover(team) {
    const [pending] = team.run(["controls"]).pending;
    assert.equal(pending.taskId, undefined);
    const matches = [...jobs.values()].filter((job) => job.ids.clientRequestId === pending.clientRequestId);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].owner, team.lead);
    return matches[0];
  }
  return { launch, lookup, cancel, jobs, cancellations, recover };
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
    native.launch(b); // Drop the reply before any native IDs reach the lead.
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
    const slow = native.recover(b);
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
    fast.result = "done";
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
      result: result.result,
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
      assert.equal(attempt.result, job.result);
      assert.equal(board.tasks.find((task) => task.id === team.work.id).commit, job.commit);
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

function checkArtifactMutations({ root, auditStorage }) {
  // Change real campaign artifacts without changing their paths. The extra
  // whitespace still parses as valid JSON and Git configuration.
  const files = fs.readdirSync(root, { recursive: true }).map((name) => name.replaceAll("\\", "/"));
  const changed = new Map();
  for (const pattern of [
    /^[^/]+\/\.git\/config$/,
    /\/\.git\/teamlead-landing-[a-f0-9]+$/,
    /\/\.git\/teamlead-v2-memory-id$/,
    /\/memory\/\.layout$/,
    /\/memory\/MEMORY\.md$/,
    /\/memory\/topics\/ops\.md$/,
    /\/memory\/sessions\/.*\.md$/,
    /\/memory\/incidents\/\.gitignore$/,
    /\/memory\/incidents\/.*\.json$/,
    /\/retention\/.*\.json$/,
    /\/board-1\.txt$/,
  ]) {
    const matches = files.filter((name) => pattern.test(name));
    assert.ok(matches.length, String(pattern));
    for (const name of matches) changed.set(name, fs.statSync(join(root, name)).size);
  }
  try {
    for (const name of changed.keys()) fs.appendFileSync(join(root, name), " ");
    assert.deepEqual(auditStorage().unexpected.sort(), [...changed.keys()].sort());
  } finally {
    for (const [name, size] of changed) fs.truncateSync(join(root, name), size);
  }
}

test("accelerated multi-fault campaign across simultaneous teams", async (t) => {
  let checkedMutations = false;
  const report = await runCampaign({
    mode: "accelerated",
    seed: 73,
    waves: 4,
    testContext: t,
    onWave({ profile }, storage) {
      if (profile !== 3) return;
      checkArtifactMutations(storage);
      checkedMutations = true;
    },
  });
  assert.ok(checkedMutations);
  t.diagnostic(JSON.stringify(report));
  assert.equal(report.wavesCompleted, 4);
  assert.equal(report.teamsCount, 3);
  assert.equal(report.liveCalls, 0);
  assert.deepEqual(report.invariants, {
    duplicateLaunches: 0,
    lostEvidence: 0,
    escapedWrites: 0,
    leakedSeats: 0,
  });
  assert.equal(report.simulatedLaunches, 8);
  assert.equal(report.resourceGrowth.tempOrphans, 1);
  assert.equal(report.droppedSignals.lostNativeReplies, 1);
  assert.equal(report.droppedSignals.lostClaimReplies, 1);
  assert.equal(report.droppedSignals.lostLaunchReplies, 2);
  assert.ok(report.droppedSignals.missedCompletions >= 1);
  assert.ok(report.droppedSignals.droppedCancelReplies >= 1);
  assert.ok(report.droppedSignals.crashesInjected >= 3);
  assert.equal(report.droppedSignals.unreconciledSignals, 0);
  assert.equal(report.downtime.outageEpisodes, report.downtime.recoveredEpisodes);
  assert.ok(report.downtime.providerOutageMs > 0);
  assert.ok(report.downtime.hostDisconnectMs > 0);
  assert.ok(report.interventions.crashLockRecoveries >= 1);
  assert.ok(report.interventions.lostLaunchReconciliations >= 2);
  assert.ok(report.interventions.missedWakeReconciliations >= 1);
  assert.ok(report.interventions.cancelRetries >= 1);
  assert.ok(report.interventions.hostReconnections >= 2);
  assert.ok(report.interventions.providerDegradationHolds >= 1);
  assert.ok(report.interventions.clockRolloverDigests >= 1);
  assert.ok(report.interventions.rebasedProposals >= 1);
  assert.ok(report.interventions.blockedDuplicateLaunches >= 2);
  assert.ok(report.interventions.blockedEscapedWrites >= 2);
  assert.equal(report.interventions.avoidableInterventions, null);
  assert.ok(report.resourceGrowth.compactionSavedBytes > 0);
  assert.ok(report.resourceGrowth.peakCliKiB < 192 * 1024);
});

test("bounded elapsed runner enforces ceilings, refuses 0-wave expiry, and guards --out writes", async (t) => {
  assert.equal(MAX_DURATION_SECONDS, 7200);
  assert.equal(MAX_WAVES, 2000);
  assert.throws(() => parseArgs(["--mode", "elapsed", "--seconds", "0"]), /--seconds/);
  assert.throws(
    () => parseArgs(["--mode", "elapsed", "--seconds", String(MAX_DURATION_SECONDS + 1)]),
    /2 hours/,
  );
  assert.throws(() => parseArgs(["--mode", "elapsed", "--minutes", "121"]), /2 hours/);
  assert.throws(() => parseArgs(["--mode", "elapsed", "--max-waves", "0"]), /--max-waves/);
  assert.throws(
    () => parseArgs(["--mode", "elapsed", "--max-waves", String(MAX_WAVES + 1)]),
    /--max-waves/,
  );
  assert.throws(() => parseArgs(["--mode", "elapsed", "--interval-ms", "-1"]), /--interval-ms/);
  assert.throws(() => parseArgs(["--mode", "accelerated", "--waves", "0"]), /--waves/);
  assert.throws(() => parseArgs(["--out", "./inside-repo.json"]), /outside the Core checkout/);

  const rawSandbox = fs.mkdtempSync(join(tmpdir(), "tl-run-cli-"));
  const sandbox = fs.realpathSync(rawSandbox);
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

  const repoRoot = fileURLToPath(new URL(".", import.meta.url));
  const checkoutDir = join(sandbox, "checkout");
  const extDir = join(sandbox, "ext");
  const isolatedTmp = join(sandbox, "tmp");
  fs.mkdirSync(checkoutDir, { recursive: true });
  fs.mkdirSync(extDir, { recursive: true });
  fs.mkdirSync(isolatedTmp, { recursive: true });
  fs.cpSync(join(repoRoot, "teamlead-v2"), join(checkoutDir, "teamlead-v2"), { recursive: true });
  fs.copyFileSync(join(repoRoot, "simulated-capacity.mjs"), join(checkoutDir, "simulated-capacity.mjs"));
  fs.cpSync(join(repoRoot, "endurance"), join(checkoutDir, "endurance"), { recursive: true });

  const disposableRunner = join(checkoutDir, "endurance", "run.mjs");
  const unRealpathedRunner = join(rawSandbox, "checkout", "endurance", "run.mjs");
  const sentinel = join(checkoutDir, "sentinel.txt");
  fs.writeFileSync(sentinel, "SENTINEL_INTACT\n");

  function runCli(script, args) {
    const res = spawnSync(process.execPath, [script, ...args], {
      cwd: checkoutDir,
      env: { ...process.env, TMPDIR: isolatedTmp, TMP: isolatedTmp, TEMP: isolatedTmp },
      encoding: "utf8",
      timeout: 90000,
      killSignal: "SIGKILL",
    });
    assert.ifError(res.error);
    return res;
  }

  // 1a. External --out symlink targeting sentinel inside disposable checkout is refused without overwrite.
  const linkToSentinel = join(extDir, "out-sentinel-link.json");
  fs.symlinkSync(sentinel, linkToSentinel);
  const symSentinelRes = runCli(disposableRunner, [
    "--mode",
    "accelerated",
    "--waves",
    "1",
    "--seed",
    "17",
    "--out",
    linkToSentinel,
  ]);
  assert.equal(symSentinelRes.status, 1);
  assert.match(symSentinelRes.stderr, /symbolic-link --out/i);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "SENTINEL_INTACT\n");

  // 1b. Dangling external symlink targeting a new path inside disposable checkout is refused.
  const escapedNew = join(checkoutDir, "escaped-new.json");
  const danglingToCheckout = join(extDir, "dangling-checkout.json");
  fs.symlinkSync(escapedNew, danglingToCheckout);
  const danglingRes = runCli(disposableRunner, [
    "--mode",
    "accelerated",
    "--waves",
    "1",
    "--seed",
    "17",
    "--out",
    danglingToCheckout,
  ]);
  assert.equal(danglingRes.status, 1);
  assert.match(danglingRes.stderr, /symbolic-link --out/i);
  assert.equal(fs.existsSync(escapedNew), false);

  // 1c. Existing external file and symlink to external file are never clobbered.
  const existingExt = join(extDir, "existing.json");
  fs.writeFileSync(existingExt, "KEEP_EXTERNAL\n");
  const clobberRes = runCli(disposableRunner, [
    "--mode",
    "accelerated",
    "--waves",
    "1",
    "--seed",
    "17",
    "--out",
    existingExt,
  ]);
  assert.equal(clobberRes.status, 1);
  assert.match(clobberRes.stderr, /existing --out/i);
  assert.equal(fs.readFileSync(existingExt, "utf8"), "KEEP_EXTERNAL\n");

  const linkToExistingExt = join(extDir, "link-existing.json");
  fs.symlinkSync(existingExt, linkToExistingExt);
  const symExtRes = runCli(disposableRunner, [
    "--mode",
    "accelerated",
    "--waves",
    "1",
    "--seed",
    "17",
    "--out",
    linkToExistingExt,
  ]);
  assert.equal(symExtRes.status, 1);
  assert.match(symExtRes.stderr, /symbolic-link --out/i);
  assert.equal(fs.readFileSync(existingExt, "utf8"), "KEEP_EXTERNAL\n");

  // 1d. Missing external parent and missing-parent via alias into checkout are refused.
  const missingParentOut = join(extDir, "missing-parent", "report.json");
  const missingParentRes = runCli(disposableRunner, [
    "--mode",
    "accelerated",
    "--waves",
    "1",
    "--seed",
    "17",
    "--out",
    missingParentOut,
  ]);
  assert.equal(missingParentRes.status, 1);
  assert.match(missingParentRes.stderr, /parent directory must already exist/i);
  assert.equal(fs.existsSync(join(extDir, "missing-parent")), false);

  const checkoutAlias = join(extDir, "checkout-alias");
  fs.symlinkSync(checkoutDir, checkoutAlias);
  assert.throws(
    () => parseArgs(["--out", join(checkoutAlias, "direct.json")], { repoRoot: checkoutDir }),
    /outside the Core checkout/,
  );
  const aliasMissingRes = runCli(disposableRunner, [
    "--mode",
    "accelerated",
    "--waves",
    "1",
    "--seed",
    "17",
    "--out",
    join(checkoutAlias, "missing-sub", "escaped.json"),
  ]);
  assert.equal(aliasMissingRes.status, 1);
  assert.match(aliasMissingRes.stderr, /outside the Core checkout/);
  assert.equal(fs.existsSync(join(checkoutDir, "missing-sub")), false);

  // macOS can retain different path spellings even after realpath.
  for (const alias of [join(sandbox, "CHECKOUT"), join("/System/Volumes/Data", checkoutDir)]) {
    if (!fs.existsSync(alias) || fs.statSync(alias).ino !== fs.statSync(checkoutDir).ino) continue;
    const target = join(alias, "endurance", "report.json");
    const refused = runCli(disposableRunner, ["--waves", "1", "--out", target]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /outside the Core checkout/);
    assert.equal(fs.existsSync(target), false);
    assert.throws(() => prepareOutput(join(alias, "endurance/missing/escape"), {
      repoRoot: checkoutDir,
    }), /outside the Core checkout/);
    assert.equal(fs.existsSync(join(checkoutDir, "endurance/missing")), false);
  }

  // 1e. Write-time validation refuses mid-run parent redirection, inode swap, or late symlink/file plant.
  const realOutSubdir = join(extDir, "verified-parent");
  fs.mkdirSync(realOutSubdir);
  const liveParentAlias = join(extDir, "live-parent-alias");
  fs.symlinkSync(realOutSubdir, liveParentAlias);
  const redirectedWriter = prepareOutput(join(liveParentAlias, "redirected.json"), {
    repoRoot: checkoutDir,
  });
  fs.unlinkSync(liveParentAlias);
  fs.symlinkSync(checkoutDir, liveParentAlias);
  assert.throws(() => redirectedWriter.write("{}\n"), /inside the Core checkout|parent path changed/);
  assert.equal(fs.existsSync(join(checkoutDir, "redirected.json")), false);

  const swapDir = join(extDir, "swap-parent");
  fs.mkdirSync(swapDir);
  const swappedWriter = prepareOutput(join(swapDir, "swapped.json"), { repoRoot: checkoutDir });
  fs.rmSync(swapDir, { recursive: true, force: true });
  const altDir = join(extDir, "alt-parent");
  fs.mkdirSync(altDir);
  fs.symlinkSync(altDir, swapDir);
  assert.throws(() => swappedWriter.write("{}\n"), /parent path changed/);
  assert.equal(fs.existsSync(join(altDir, "swapped.json")), false);

  const lateLinkPath = join(realOutSubdir, "late-link.json");
  const lateLinkWriter = prepareOutput(lateLinkPath, { repoRoot: checkoutDir });
  fs.symlinkSync(sentinel, lateLinkPath);
  assert.throws(() => lateLinkWriter.write("{}\n"), /symbolic link/);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "SENTINEL_INTACT\n");

  const lateFilePath = join(realOutSubdir, "late-file.json");
  const lateFileWriter = prepareOutput(lateFilePath, { repoRoot: checkoutDir });
  fs.writeFileSync(lateFilePath, "DO_NOT_CLOBBER\n");
  assert.throws(() => lateFileWriter.write("{}\n"), /already exists/);
  assert.equal(fs.readFileSync(lateFilePath, "utf8"), "DO_NOT_CLOBBER\n");

  const deletedParentDir = join(extDir, "deleted-parent");
  fs.mkdirSync(deletedParentDir);
  const deletedParentWriter = prepareOutput(join(deletedParentDir, "vanished.json"), {
    repoRoot: checkoutDir,
  });
  fs.rmSync(deletedParentDir, { recursive: true, force: true });
  assert.throws(() => deletedParentWriter.write("{}\n"), /parent directory disappeared/);

  // 2a. Expire during setup even on fast machines.
  const abortedOut = join(realOutSubdir, "aborted-elapsed.json");
  const shortElapsedRes = runCli(disposableRunner, [
    "--mode",
    "elapsed",
    "--seconds",
    "0.000001",
    "--seed",
    "42",
    "--out",
    abortedOut,
  ]);
  assert.equal(shortElapsedRes.status, 1);
  assert.equal(shortElapsedRes.stdout, "");
  assert.match(shortElapsedRes.stderr, /before completing a full wave/i);
  assert.equal(fs.existsSync(abortedOut), false);
  assert.deepEqual(fs.readdirSync(isolatedTmp), []);

  // 1f. Valid outside --out control via real CLI (invoked through un-realpathed path) writes fresh 0600 JSON.
  const validOut = join(rawSandbox, "ext", "verified-parent", "fresh-report.json");
  const validOutRes = runCli(unRealpathedRunner, [
    "--mode",
    "accelerated",
    "--waves",
    "1",
    "--seed",
    "17",
    "--out",
    validOut,
  ]);
  assert.equal(validOutRes.status, 0, validOutRes.stderr);
  const validOutReal = join(realOutSubdir, "fresh-report.json");
  const outLstat = fs.lstatSync(validOutReal);
  assert.equal(outLstat.isFile(), true);
  assert.equal(outLstat.isSymbolicLink(), false);
  if (process.platform !== "win32") {
    assert.equal(outLstat.mode & 0o777, 0o600);
  }
  const writtenReport = JSON.parse(fs.readFileSync(validOutReal, "utf8"));
  assert.deepEqual(writtenReport, JSON.parse(validOutRes.stdout));
  assert.equal(writtenReport.wavesCompleted, 1);
  assert.ok(writtenReport.simulatedLaunches >= 1);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "SENTINEL_INTACT\n");
  assert.deepEqual(fs.readdirSync(isolatedTmp), []);

  // 2b. Allow for slow setup, then stop after one wave without waiting out the budget.
  const runner = fileURLToPath(new URL("./endurance/run.mjs", import.meta.url));
  const result = runCli(runner, [
    "--mode",
    "elapsed",
    "--seconds",
    "60",
    "--max-waves",
    "1",
    "--interval-ms",
    "50",
    "--seed",
    "29",
  ]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  t.diagnostic(JSON.stringify(report));
  assert.equal(report.mode, "elapsed");
  assert.equal(report.seed, 29);
  assert.equal(report.wavesCompleted, 1);
  assert.ok(report.simulatedLaunches >= 1);
  assert.deepEqual(report.invariants, {
    duplicateLaunches: 0,
    lostEvidence: 0,
    escapedWrites: 0,
    leakedSeats: 0,
  });
  assert.equal(report.droppedSignals.unreconciledSignals, 0);
  assert.deepEqual(fs.readdirSync(isolatedTmp), []);

  // 2c. Wave cap (--max-waves 1) bounds elapsed execution without waiting out remaining duration.
  const capped = await runCampaign({
    mode: "elapsed",
    durationSeconds: 30,
    intervalMs: 15000,
    maxWaves: 1,
    seed: 29,
    testContext: t,
  });
  assert.equal(capped.wavesCompleted, 1);
  assert.ok(capped.simulatedLaunches >= 1);
});

test("second same-lead rotation preserves both digests at the same wall time", () => {
  const path = (day) => digestPath("2026-07-06", "alpha", day + "T02:00:01.000Z");
  assert.notEqual(path("2026-07-03"), path("2026-07-06"));
  assert.equal(path("2026-07-03"), "sessions/2026-07-06-alpha-s2026-07-03T02-00-01.000Z.md");
});

test("seeded roles and fault order vary reproducibly with complete coverage", () => {
  function trace(seed) {
    const plan = schedule(seed);
    return Array.from({ length: 16 }, () => plan.next().value);
  }
  const a = trace(17);
  const b = trace(42);
  assert.deepEqual(a, trace(17));
  assert.deepEqual(b, trace(42));
  assert.notDeepEqual(a[0].roles, b[0].roles);
  assert.notDeepEqual(a[0].profile, b[0].profile);
  for (const plan of [a, b]) {
    for (let start = 0; start < plan.length; start += 4) {
      const cycle = plan.slice(start, start + 4);
      assert.deepEqual(cycle.map((wave) => wave.profile).sort(), [0, 1, 2, 3]);
      assert.deepEqual([...cycle[0].roles].sort(), [0, 1, 2]);
    }
    assert.deepEqual(plan.filter((w) => w.profile === 3).map((w) => w.rotation), [0, 1, 2, 0]);
  }
});

test("lost native reply recovers only by request ID and a missing claim cannot launch", () => {
  const fabric = createSimulatedFabric();
  const lead = { lead: "first", session: "one" };
  const reservation = { id: "work", key: "attempt" };
  const receipt = { clientRequestId: "request" };
  assert.throws(() => fabric.dispatch(lead, reservation, {}), /Missing clientRequestId/);
  assert.equal(fabric.jobs.size, 0);
  fabric.dispatch(lead, reservation, receipt);
  assert.equal(fabric.lookup("never-submitted"), undefined);
  assert.equal(fabric.jobs.size, 1);
  const job = fabric.lookup(receipt.clientRequestId);
  assert.equal(job.attempt, reservation.key);
  assert.equal(fabric.lookup(job.ids.taskId), undefined);
  assert.throws(() => fabric.dispatch(lead, reservation, receipt), /Duplicate native launch/);
  assert.equal(fabric.jobs.size, 1);
  assert.equal(fabric.duplicateLaunches, 1);
});

test("drain checks exact projected evidence by session and counts outstanding seats", () => {
  const fabric = createSimulatedFabric();
  const job = fabric.dispatch({ lead: "a", session: "old" }, { id: "task", key: "k" }, { clientRequestId: "c" });
  Object.assign(job, { state: "completed", commit: "a".repeat(40), result: "verified" });
  const attempt = { ...job.ids, key: "k", state: job.state, commit: job.commit, result: job.result };
  const task = { id: "task", commit: job.commit, attempts: [attempt] };
  const boards = new Map([["a/new", { tasks: [structuredClone(task)] }]]);
  assert.equal(lostEvidence([job], boards), 1);
  boards.set("a/old", { tasks: [task] });
  assert.equal(lostEvidence([job], boards), 0);
  for (const [row, field] of [[task, "commit"], [attempt, "commit"], [attempt, "result"], [attempt, "taskId"]]) {
    const saved = row[field];
    row[field] = "corrupted";
    assert.equal(lostEvidence([job], boards), 1);
    row[field] = saved;
  }
  const count = (occupied, pending) => leakedSeats(
    { external: 0 }, { reconcile: [] }, { pending }, { seats: { local: 1, occupied } },
  );
  assert.equal(count(1, []), 0);
  assert.equal(count(2, []), 1);
  assert.equal(count(1, ["unsettled"]), 1);
});

test("fixture audit counts ignored and hidden strays in every root and pins the crash orphan", (t) => {
  const f = fixture(t);
  const repos = [f.primary, f.snapshot("worker-alpha"), f.snapshot("host-east"), f.snapshot("host-west")];
  const heads = new Map(repos.map((repo) => [repo, f.base]));
  for (const repo of repos) {
    assert.equal(f.git(repo, "config", "--local", "--get", "gc.auto"), "0");
    assert.equal(f.git(repo, "config", "--local", "--get", "maintenance.auto"), "false");
    const exclude = join(repo, ".git/info/exclude");
    fs.mkdirSync(join(repo, ".git/info"), { recursive: true });
    fs.writeFileSync(exclude, "ignored\n");
    f.expectFile(exclude);
  }
  const board = join(f.primary, ".teamlead/v2");
  fs.mkdirSync(board, { recursive: true });
  const orphan = join(board, "board.json.11111111-1111-4111-8111-111111111111");
  fs.writeFileSync(orphan, "interrupted");
  f.expectCrashFile(board, []);
  const audit = () => f.auditStorage(heads);
  assert.equal(audit().escapedWrites, 0);
  assert.equal(audit().tempOrphans, 1);
  const strays = [join(f.root, "stray"), join(f.home, ".hidden"),
    join(board, "board.json.22222222-2222-4222-8222-222222222222"),
    ...repos.flatMap((repo) => [join(repo, "ignored"), join(repo, ".teamlead/stray")])];
  for (const repo of repos) fs.mkdirSync(join(repo, ".teamlead"), { recursive: true });
  for (const path of strays) fs.writeFileSync(path, "escaped");
  const result = audit();
  for (const path of strays) assert.ok(result.unexpected.includes(path.slice(f.root.length + 1)), path);
  assert.ok(result.escapedWrites >= strays.length);
  assert.equal(result.tempOrphans, 1);
  fs.writeFileSync(orphan, "replacement");
  assert.ok(audit().unexpected.includes(orphan.slice(f.root.length + 1)));
});

test("failed output never removes a replacement after target or parent swap", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "tl-swap-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const swap of ["target", "parent"]) {
    const parent = join(root, swap);
    fs.mkdirSync(parent);
    const target = join(parent, "out.json");
    const writer = prepareOutput(target);
    const mock = t.mock.method(fs, "fsyncSync", () => {
      if (swap === "target") fs.renameSync(target, target + ".original");
      else {
        fs.renameSync(parent, parent + ".original");
        fs.mkdirSync(parent);
      }
      fs.writeFileSync(target, "replacement");
      throw Error("injected write failure");
    });
    try {
      assert.throws(() => writer.write("{}"), /injected write failure/);
      assert.equal(fs.readFileSync(target, "utf8"), "replacement");
    } finally {
      mock.mock.restore();
    }
  }
  const fresh = join(root, "normal.json");
  prepareOutput(fresh).write("{}");
  assert.equal(fs.readFileSync(fresh, "utf8"), "{}");
});

function standaloneWatchdog(child, tmp, start = performance.now()) {
  // The CLI reports progress only after a whole wave. In the meantime each
  // team publishes a session/revision stamp. Seeing the same stamp is not work.
  const revisions = new Map();
  let lastProgress = start;
  return (now = performance.now()) => {
    const stamps = "*/primary/.teamlead/v2/{revision.txt,sessions/*/revision.txt}";
    for (const path of fs.globSync(stamps, { cwd: tmp })) {
      let stamp;
      try {
        stamp = fs.readFileSync(join(tmp, path), "utf8");
      } catch (error) {
        if (error.code === "ENOENT") continue; // Fixture cleanup raced the poll.
        throw error;
      }
      if (stamp !== revisions.get(path)) {
        revisions.set(path, stamp);
        lastProgress = now;
      }
    }
    if (now - lastProgress >= 45_000) child.kill("SIGKILL");
  };
}

for (const advancing of [true, false]) {
  test(`standalone watchdog ${advancing ? "allows slow progress" : "kills a stalled child"}`, {
    skip: process.platform === "win32",
  }, async (t) => {
    const tmp = fs.mkdtempSync(join(tmpdir(), "tl-watchdog-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const board = join(tmp, "fixture/primary/.teamlead/v2");
    fs.mkdirSync(board, { recursive: true });
    // Advance the watchdog clock only after the child acknowledges each write.
    const child = spawn(process.execPath, ["-e", `
      process.stdin.on("data", revision => {
        require("node:fs").writeFileSync("revision.txt", "session/" + revision);
        process.stdout.write("1");
      });
    `], { cwd: board, timeout: 45_000, killSignal: "SIGKILL" });
    const closed = once(child, "close");
    const check = standaloneWatchdog(child, tmp, 0);
    try {
      for (const seconds of [0, 20, 40]) {
        const ready = once(child.stdout, "data");
        child.stdin.write(String(advancing ? seconds + 1 : 1));
        const [ack] = await Promise.race([ready, closed]);
        assert.equal(String(ack), "1");
        check(seconds * 1000);
        assert.equal(child.killed, false);
      }
      // Both children now block on stdin. Only one has advanced since t=0.
      check(60_000);
      assert.equal(child.killed, !advancing);
      if (advancing) child.stdin.end();
      assert.deepEqual(await closed, advancing ? [0, null] : [null, "SIGKILL"]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    }
  });
}

for (const action of ["late refusal", "SIGINT", "SIGTERM"]) {
  test(`standalone CLI cleans up after ${action}`, { skip: process.platform === "win32" }, async (t) => {
    const sandbox = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "tl-interrupt-")));
    const tmp = join(sandbox, "tmp");
    const out = join(sandbox, "report.json");
    fs.mkdirSync(tmp);
    t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
    const script = fileURLToPath(new URL("./endurance/run.mjs", import.meta.url));
    // Leave room for a slow first wave to enter the actual pacing delay.
    const elapsedSeconds = 300;
    const args = action === "SIGTERM"
      ? ["--mode", "elapsed", "--seconds", String(elapsedSeconds), "--interval-ms", "30000", "--max-waves", "2"]
      : ["--waves", "1"];
    const child = spawn(process.execPath, [script, ...args, "--out", out], {
      env: { PATH: process.env.PATH, TMPDIR: tmp, HOME: sandbox },
    });
    const watchdog = setInterval(standaloneWatchdog(child, tmp), 1000);
    child.once("close", () => clearInterval(watchdog));
    let stdout = "", stderr = "";
    child.stdout.on("data", (data) => (stdout += data));
    child.stderr.on("data", (data) => (stderr += data));
    const closed = once(child, "close");
    try {
      // Synchronize with real fixture creation or the elapsed pacing interval.
      while (child.exitCode === null && child.signalCode === null) {
        if (action === "SIGTERM") {
          const line = stderr.match(/^\{"progress":.*\}\n/m);
          if (line) {
            const { progress } = JSON.parse(line[0]);
            assert.equal(progress.wave, 0);
            assert.ok(progress.wallMs < elapsedSeconds * 1000, stderr);
            break;
          }
        } else if (fs.readdirSync(tmp).some((dir) =>
          fs.existsSync(join(tmp, dir, "primary/.teamlead/v2/board.json")))) break;
        await delay(20);
      }
      assert.equal(child.exitCode, null, stderr);
      assert.equal(child.signalCode, null, stderr);
      if (action === "late refusal") fs.writeFileSync(out, "late sentinel", { flag: "wx" });
      else assert.ok(child.kill(action));
      const [code, signal] = await closed;
      assert.equal(signal, null, stderr);
      if (action === "late refusal") {
        assert.equal(code, 1, stderr);
        assert.match(stderr, /already exists/);
        assert.equal(fs.readFileSync(out, "utf8"), "late sentinel");
        assert.equal(JSON.parse(stdout).wavesCompleted, 1);
      } else {
        assert.equal(code, action === "SIGINT" ? 130 : 143, stderr);
        assert.match(stderr, new RegExp(action));
        assert.equal(stdout, "");
        assert.equal(fs.existsSync(out), false);
      }
      assert.deepEqual(fs.readdirSync(tmp), []);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await closed;
    }
  });
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  for (const group of [false, true]) {
    const target = group ? "process group" : "runner";
    test(`${signal} to the ${target} during synchronous Git setup`, {
      skip: process.platform === "win32",
    }, async (t) => {
      const sandbox = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "tl-group-")));
      t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
      const tmp = join(sandbox, "tmp");
      const out = join(sandbox, "report.json");
      fs.mkdirSync(tmp);
      // Pause the actual synchronous init call. HOME belongs to this fixture.
      fs.writeFileSync(join(sandbox, "git"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("init")) {
  const flag = new Int32Array(new SharedArrayBuffer(4));
  fs.writeFileSync(process.env.HOME + "/blocked", "");
  while (!fs.existsSync(process.env.HOME + "/release")) Atomics.wait(flag, 0, 0, 20);
}
process.env.PATH = process.env.PATH.slice(process.env.PATH.indexOf(":") + 1);
require("node:child_process").execFileSync("git", args, { stdio: "inherit" });
`, { mode: 0o700 });
      const script = fileURLToPath(new URL("./endurance/run.mjs", import.meta.url));
      const child = spawn(process.execPath, [script, "--waves", "1", "--out", out], {
        detached: true, // Own session and process group. Never signal the test runner's group.
        env: { PATH: sandbox + ":" + process.env.PATH, TMPDIR: tmp, HOME: sandbox },
        timeout: 45000, killSignal: "SIGKILL",
      });
      const closed = once(child, "close");
      let stdout = "", stderr = "";
      child.stdout.on("data", (data) => (stdout += data));
      child.stderr.on("data", (data) => (stderr += data));
      try {
        assert.ok(child.pid > 1);
        let home;
        while (child.exitCode === null && child.signalCode === null) {
          home = fs.readdirSync(tmp).map((dir) => join(tmp, dir, "home"))
            .find((dir) => fs.existsSync(join(dir, "blocked")));
          if (home) break;
          await delay(10);
        }
        assert.ok(home, stderr);
        if (group) process.kill(-child.pid, signal);
        else {
          assert.ok(child.kill(signal));
          fs.writeFileSync(join(home, "release"), "");
        }
        const [code, killed] = await closed;
        assert.equal(killed, null, stderr);
        assert.equal(code, signal === "SIGINT" ? 130 : 143, stderr);
        assert.equal(stderr.trim(), `Endurance run interrupted by ${signal}`);
        assert.equal(stdout, "");
        assert.equal(fs.existsSync(out), false);
        assert.deepEqual(fs.readdirSync(tmp), []);
        assert.throws(() => process.kill(-child.pid, 0), { code: "ESRCH" });
      } finally {
        if (child.pid > 1 && child.exitCode === null && child.signalCode === null) {
          process.kill(-child.pid, "SIGKILL");
        }
        await closed;
      }
    });
  }
}
