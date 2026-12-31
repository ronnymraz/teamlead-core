import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { setImmediate as yieldTurn, setTimeout as delay } from "node:timers/promises";
import { fixture } from "./fixture.mjs";

export const MAX_DURATION_SECONDS = 7200;
export const MAX_WAVES = 2000;

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function prng(seed) {
  let state = Number.parseInt(sha256(String(seed)).slice(0, 8), 16);
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

// Each cycle exercises every fault. Rotate storage independently so every lead
// closes once per three cycles, even when the lead roles change.
export function* schedule(seed) {
  const random = prng(seed);
  function shuffle(items) {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor((random() / 2 ** 32) * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
    return items;
  }
  for (let cycle = 0; ; cycle++) {
    const roles = shuffle([0, 1, 2]);
    for (const profile of [...shuffle([0, 1, 2]), 3]) {
      yield { profile, roles, clockStep: 5000 + (random() % 5000), rotation: cycle % 3 };
    }
  }
}

export function digestPath(date, lead, session) {
  return `sessions/${date}-${lead}-s${session.replaceAll(":", "-")}.md`;
}

function localDateIso(clockMs, tzOffsetMinutes = 0) {
  return new Date(clockMs + tzOffsetMinutes * 60_000).toISOString().slice(0, 10);
}

const fullCatalog = {
  inheritedProviderInstanceId: "codex-sim",
  inheritedModel: "codex-main",
  providers: [
    {
      providerInstanceId: "codex-sim",
      driverKind: "codex",
      canRunChildTask: true,
      models: [
        { id: "codex-main", favorite: true, options: [{ id: "effort", values: ["low", "medium", "high"] }] },
        { id: "codex-fast", options: [{ id: "effort", values: ["low", "medium"] }] },
      ],
    },
    {
      providerInstanceId: "claude-sim",
      driverKind: "claude",
      canRunChildTask: true,
      models: [
        { id: "claude-rev", favorite: true, options: [{ id: "effort", values: ["low", "medium", "high"] }] },
        { id: "claude-alt", options: [{ id: "effort", values: ["low", "medium", "high"] }] },
      ],
    },
    {
      providerInstanceId: "antigravity-sim",
      driverKind: "antigravity",
      canRunChildTask: true,
      models: [{ id: "gemini-4-neon" }],
    },
  ],
};

const evalTarget = { providerInstanceId: "antigravity-sim", model: "gemini-4-neon", options: {} };
const implTarget = { providerInstanceId: "codex-sim", model: "codex-main", options: { effort: "medium" } };
const revTarget = { providerInstanceId: "claude-sim", model: "claude-rev", options: { effort: "medium" } };

export function createSimulatedFabric() {
  const byRequest = new Map();
  const seenTaskIds = new Set();
  const jobs = new Map();
  let seq = 0;
  let duplicateLaunches = 0;

  function dispatch(team, reservation, { clientRequestId }) {
    const { host = "local" } = reservation;
    assert.ok(typeof clientRequestId === "string" && clientRequestId.length > 0, "Missing clientRequestId");
    if (byRequest.has(clientRequestId)) {
      duplicateLaunches++;
      assert.fail(`Duplicate native launch for clientRequestId ${clientRequestId}`);
    }
    const num = ++seq;
    const taskId = `sim-task-${host}-${num}`;
    if (seenTaskIds.has(taskId)) {
      duplicateLaunches++;
      assert.fail(`Duplicate native taskId ${taskId}`);
    }
    seenTaskIds.add(taskId);
    const runId = `sim-run-${num}`;
    const threadId = `sim-child-${host}-${num}`;
    const ids =
      host === "local"
        ? { clientRequestId, taskId, runId, childThreadId: threadId }
        : { clientRequestId, taskId, runId, remoteChild: { environmentId: host, threadId } };
    const job = {
      owner: team.lead,
      session: team.session,
      id: reservation.id,
      attempt: reservation.key,
      host,
      ids,
      state: "running",
      followups: [],
      commit: null,
    };
    jobs.set(taskId, job);
    byRequest.set(clientRequestId, job);
    return job;
  }

  function addFollowup(job) {
    const num = ++seq;
    const followup = { taskId: `sim-followup-${num}`, runId: `sim-followup-run-${num}`, state: "running" };
    assert.ok(!seenTaskIds.has(followup.taskId), "Duplicate follow-up taskId");
    seenTaskIds.add(followup.taskId);
    job.followups.push(followup);
    return followup;
  }

  function snapshot(job, { status = job.state, workState = "result_available", runOverride, epoch } = {}) {
    const taskId = runOverride?.taskId ?? job.ids.taskId;
    const childRunId =
      job.host === "local" ? (runOverride?.runId ?? job.ids.runId) : (runOverride?.runId ?? null);
    return {
      taskId,
      childRunId,
      ...(job.host === "local"
        ? { childThreadId: job.ids.childThreadId }
        : { remoteChild: job.ids.remoteChild }),
      status,
      workState,
      hasPendingChildRuns: false,
      ...(epoch !== undefined ? { epoch } : {}),
    };
  }

  function remoteStop(job, evidence = "simulated peer verified stopped") {
    assert.notEqual(job.host, "local");
    return {
      ...job.ids.remoteChild,
      taskId: job.ids.taskId,
      runId: job.ids.runId,
      active: false,
      queued: false,
      evidence,
    };
  }

  return {
    lookup(clientRequestId) {
      assert.ok(clientRequestId, "Missing request identity");
      return byRequest.get(clientRequestId);
    },
    jobs,
    dispatch,
    addFollowup,
    snapshot,
    remoteStop,
    get duplicateLaunches() {
      return duplicateLaunches;
    },
  };
}

export function lostEvidence(jobs, boards) {
  let missing = 0;
  for (const job of jobs) {
    const board = boards.get(`${job.owner}/${job.session}`);
    const task = board?.tasks.find((item) => item.id === job.id);
    const attempt = task?.attempts.find((item) => item.key === job.attempt);
    const last = job.followups.at(-1);
    if (!attempt || attempt.taskId !== job.ids.taskId || attempt.runId !== job.ids.runId ||
        attempt.clientRequestId !== job.ids.clientRequestId || attempt.state !== job.state ||
        (last && (attempt.followups?.at(-1)?.taskId !== last.taskId ||
          attempt.followups.at(-1).runId !== last.runId ||
          attempt.followups.at(-1).outcome?.status !== last.state)) ||
        (job.state === "completed" && (!job.commit || !job.result ||
          task.commit !== job.commit || attempt.commit !== job.commit || attempt.result !== job.result))) {
      missing++;
    }
  }
  return missing;
}

export function leakedSeats(board, handoff, controls, ready) {
  // The same outstanding attempt may appear in all four projections.
  return Math.max(board.external, handoff.reconcile.length, controls.pending.length,
    Math.abs(ready.seats.local - 1), Math.abs(ready.seats.occupied - 1));
}

function complete(job, commit, result) {
  Object.assign(job, { state: "completed", commit, result });
  return { commit, result };
}

function createTeamHandle(f, lead, storageId, writeRoot) {
  const binding = { environment: "local", project: "endurance-fixture", lead };
  let history = [];
  let session;
  let sessionGen = 0;
  let keyCounter = 0;
  const boardDir = join(f.primary, ".teamlead/v2", storageId === "legacy" ? "" : `sessions/${storageId}`);
  const nextKey = (prefix) => `${lead}-s${sessionGen}-${prefix}-${++keyCounter}`;

  const run = (args, data, rejection, extraEnv) => f.run(lead, args, data, rejection, extraEnv);
  const event = (op, fields = {}, offset = 0) => ({
    ...binding,
    ...(session !== undefined ? { session } : {}),
    rev: history.length + offset,
    key: fields.key ?? nextKey(op),
    op,
    ...fields,
  });

  function recordInShadow(events) {
    for (const { catalog, capacity, ...raw } of events) {
      const clean = JSON.parse(JSON.stringify(raw));
      if (clean.op === "init" && clean.rev === 0 && !history.some((e) => e.key === clean.key)) {
        history = [clean];
      } else if (!history.some((e) => e.key === clean.key)) {
        history.push(clean);
      }
    }
  }

  const capturedDigests = new Map();
  function send(...events) {
    const payload = events.length === 1 ? events[0] : events;
    const result = run(["event"], payload);
    recordInShadow(events);
    assert.equal(result.revision, history.length, `${lead} revision mismatch`);
    if (result.learning) {
      const { verified, digest, revision, session: capturedSession } = result.learning;
      assert.equal(verified, true);
      assert.equal(capturedSession, session);
      assert.equal(revision, history.length);
      const id = sha256(JSON.stringify([binding.environment, binding.project, lead]));
      const suffix = sha256(id + "/" + session);
      const path = `sessions/${localDateIso(f.getClock())}-000000-tl-${suffix}.md`;
      assert.equal(digest.path, path);
      assert.match(digest.revision, /^[a-f0-9]{64}$/);
      const prior = capturedDigests.get(path);
      if (prior && prior !== digest.revision)
        f.expectFile(join(f.primary, ".git/teamlead-v2-backups", prior + ".md"), prior);
      f.expectFile(join(f.primary, ".teamlead/memory", path), digest.revision);
      capturedDigests.set(path, digest.revision);
    }
    return result;
  }

  function reject(input, pattern, extraEnv) {
    return run(["event"], input, pattern, extraEnv);
  }

  function verify() {
    const board = run(["show"]);
    assert.equal(board.lead, lead);
    assert.equal(board.revision, history.length);
    assert.deepEqual(
      board.history.map((h) => h.key),
      history.map((e) => e.key),
    );
    assert.deepEqual(
      board.history.map((h) => JSON.parse(h.payload)),
      history,
    );
    return board;
  }

  function initSession(goal, priorClosedSession) {
    sessionGen++;
    session = priorClosedSession;
    const initEv = event("init", { goal, cap: 10, rev: 0 });
    send(initEv);
    const board = verify();
    if (priorClosedSession) {
      assert.equal(board.previousSession, priorClosedSession);
    }
    session = board.history[0].at;
    return board;
  }

  return {
    lead,
    storageId,
    writeRoot,
    binding,
    run,
    event,
    nextKey,
    send,
    reject,
    recordInShadow,
    verify,
    initSession,
    boardDir,
    get session() {
      return session;
    },
    get revision() {
      return history.length;
    },
  };
}

export async function runCampaign(options = {}) {
  const mode = options.mode ?? "accelerated";
  assert.ok(["accelerated", "elapsed"].includes(mode), "Expected mode accelerated or elapsed");
  const seed = options.seed ?? 17;
  assert.ok(Number.isSafeInteger(seed) && seed > 0, "Expected positive integer seed");

  let targetWaves = options.waves ?? 4;
  let durationSeconds = options.durationSeconds ?? 4;
  let intervalMs = options.intervalMs;
  const maxWaves = options.maxWaves ?? (mode === "elapsed" ? 600 : targetWaves);
  assert.ok(Number.isSafeInteger(maxWaves) && maxWaves >= 1 && maxWaves <= MAX_WAVES, "Invalid maxWaves");

  if (mode === "accelerated") {
    assert.ok(
      Number.isSafeInteger(targetWaves) && targetWaves >= 1 && targetWaves <= MAX_WAVES,
      `Expected accelerated waves between 1 and ${MAX_WAVES}`,
    );
  } else {
    assert.ok(
      typeof durationSeconds === "number" &&
        Number.isFinite(durationSeconds) &&
        durationSeconds > 0 &&
        durationSeconds <= MAX_DURATION_SECONDS,
      `Expected elapsed durationSeconds in (0, ${MAX_DURATION_SECONDS}]`,
    );
    if (intervalMs === undefined) {
      intervalMs = durationSeconds <= 15 ? 250 : durationSeconds <= 300 ? 3000 : 15000;
    }
    assert.ok(
      Number.isSafeInteger(intervalMs) && intervalMs >= 0 && intervalMs <= 60_000,
      "Expected intervalMs between 0 and 60000",
    );
  }

  const budgetWaves =
    mode === "accelerated"
      ? targetWaves
      : Math.min(maxWaves, Math.max(4, Math.ceil((durationSeconds * 1000) / Math.max(intervalMs, 500)) + 2));
  const initialClockMs = Date.parse("2026-07-01T23:58:00.000Z");
  const runnerStartMem = process.memoryUsage();
  const startHr = process.hrtime.bigint();

  const f = fixture(options.testContext, {
    signal: options.signal,
    initialClockMs,
    tz: "UTC",
    maxCalls: 160 + budgetWaves * 95,
    maxCpuMicros: (25 + budgetWaves * 16) * 1_000_000,
    maxCliKiB: 192 * 1024,
    maxBytes: Math.min(128 * 2 ** 20, (8 + Math.ceil(budgetWaves / 2)) * 2 ** 20),
    maxFiles: 256 + budgetWaves * 18,
  });

  // CLI invocations are synchronous. Yield between bounded batches to let
  // signal handlers cancel the next batch without abandoning an active child.
  async function checkpoint() {
    await yieldTurn();
    options.signal?.throwIfAborted();
  }
  const metrics = {
    droppedSignals: {
      totalDropped: 0,
      lostLaunchReplies: 0,
      lostNativeReplies: 0,
      lostClaimReplies: 0,
      missedCompletions: 0,
      droppedCancelReplies: 0,
      crashesInjected: 0,
      duplicateReplaysIgnored: 0,
      reconciledSignals: 0,
      unreconciledSignals: 0,
    },
    downtime: {
      simulatedTotalMs: 0,
      hostDisconnectMs: 0,
      providerOutageMs: 0,
      suspendedMs: 0,
      wallLockRecoveryMs: 0,
      wallOutageWindowsMs: 0,
      outageEpisodes: 0,
      recoveredEpisodes: 0,
    },
    interventions: {
      total: 0,
      ownerDecisions: 0,
      crashLockRecoveries: 0,
      lostLaunchReconciliations: 0,
      missedWakeReconciliations: 0,
      cancelRetries: 0,
      hostReconnections: 0,
      providerDegradationHolds: 0,
      clockRolloverDigests: 0,
      rebasedProposals: 0,
      blockedDuplicateLaunches: 0,
      blockedEscapedWrites: 0,
      // Scripted recovery counts cannot determine what a human could avoid.
      avoidableInterventions: null,
    },
    compactionSavedBytes: 0,
  };

  let peakBytes = 0;
  let peakFiles = 0;
  const waveRecords = [];

  try {
    await checkpoint();
    const plan = schedule(seed);
    const fabric = createSimulatedFabric();

    // Seed primary repository with team directories and an uncommitted owner file.
    for (const sub of ["alpha", "beta", "gamma", "shared"]) {
      fs.mkdirSync(join(f.primary, "src", sub), { recursive: true });
      fs.writeFileSync(join(f.primary, "src", sub, "seed.txt"), `${sub}-initial\n`);
    }
    f.git(f.primary, "add", "src");
    f.git(f.primary, "commit", "-qm", "seed layout");
    let primaryHead = f.git(f.primary, "rev-parse", "HEAD");

    const worker = f.snapshot("worker-alpha");
    const hosts = {
      west: { id: "west", repo: f.snapshot("host-west"), epoch: null, connected: false },
      east: { id: "east", repo: f.snapshot("host-east"), epoch: null, connected: false },
    };
    const ownerDirtyPath = join(f.primary, "owner-dirty.txt");
    fs.writeFileSync(ownerDirtyPath, "uncommitted-owner-note\n");

    const idFor = (lead) => sha256(JSON.stringify(["local", "endurance-fixture", lead]));
    const alpha = createTeamHandle(f, "alpha", "legacy", "src/alpha");
    const beta = createTeamHandle(f, "beta", idFor("beta"), "src/beta");
    const gamma = createTeamHandle(f, "gamma", idFor("gamma"), "src/gamma");
    const teams = [alpha, beta, gamma];

    const heads = new Map([f.primary, worker, hosts.east.repo, hosts.west.repo].map((repo) => [repo, primaryHead]));
    const archives = new Map();
    const memory = join(f.primary, ".teamlead/memory");
    const common = join(f.primary, ".git");
    f.expectFile(ownerDirtyPath, sha256("uncommitted-owner-note\n"));
    f.expectFile(join(common, "teamlead-v2-hosts.json"));
    f.expectFile(join(f.primary, ".teamlead/v2/sessions.json"));
    for (const team of teams) {
      for (const file of ["BOARD.md", "board.json", "revision.txt", "supervision.json"]) {
        f.expectFile(join(team.boardDir, file));
      }
    }
    f.expectFile(join(memory, ".layout"), sha256("2\n"));
    await checkpoint();
    for (const t of teams) t.initSession(`Endurance ${t.lead}`);

    // Connect linked hosts west and east under the primary scheduler lock.
    function connectHost(team, host, signals = []) {
      const status = team.run(["host", "status"], { environment: "local", host: host.id });
      const updated = team.run(["host", "update"], {
        environment: "local",
        host: host.id,
        epoch: status.epoch,
        connected: true,
        link: { environmentId: host.id, epoch: status.epoch, status: "reachable" },
        attempts: status.attempts,
        signals,
      });
      host.epoch = updated.epoch;
      host.connected = true;
      return updated;
    }
    function disconnectHost(team, host) {
      const status = team.run(["host", "status"], { environment: "local", host: host.id });
      const updated = team.run(["host", "update"], {
        environment: "local",
        host: host.id,
        epoch: status.epoch,
        connected: false,
      });
      host.epoch = updated.epoch;
      host.connected = false;
      return updated;
    }
    connectHost(alpha, hosts.west);
    connectHost(alpha, hosts.east);

    const byHostCatalogs = () => ({
      west: { catalog: { ...fullCatalog, environmentId: "west" } },
      east: { catalog: { ...fullCatalog, environmentId: "east" } },
    });

    function approveTasks(team, tasks, reason = "owner approved") {
      const evaluations = tasks.filter((a) => a.role === "review").map((r) => ({
        ...r, id: "E_" + r.id, title: "Evaluate " + r.id, role: "evaluation", deps: [r.id],
        target: evalTarget, why: "Independent evaluation of practical impact",
      }));
      const prop = team.event("propose", { catalog: fullCatalog, tasks: [...tasks, ...evaluations] });
      team.send(prop);
      const digest = team.verify().proposal.digest;
      team.send(team.event("approve", { proposal: prop.key, proposalDigest: digest, reason }));
      metrics.interventions.ownerDecisions++;
      return prop.key;
    }

    function evaluate(team, reviewerId, proposal) {
      const board = team.verify();
      const { review, reviewerAttempt, evidenceDigest, commit, task: id } =
        board.tasks.find((t) => t.id === reviewerId).evaluation;
      const base = board.tasks.find((t) => t.id === id).assignment.base;
      const reservation = team.event("reserve", {
        id, base, proposal, catalog: fullCatalog, target: evalTarget, strategy: "Inspect evidence " + review,
        why: "Third provider",
      });
      team.send(reservation);
      const { clientRequestId } = team.send(team.event("launch", {
        id, attempt: reservation.key, proposal, catalog: fullCatalog,
      }));
      const job = fabric.dispatch(team, reservation, { clientRequestId });
      const result = JSON.stringify({ review, reviewerAttempt, evidenceDigest, commit, priorities: [],
        proof: "Rechecked the clean report and its controls." });
      team.send(team.event("reconcile", {
        id, attempt: reservation.key, source: "wake", clientRequestId, executedModel: evalTarget.model,
        ...complete(job, commit, result), native: fabric.snapshot(job),
      }));
      assert.equal(team.verify().tasks.find((t) => t.id === reviewerId).evaluation.status, "complete");
    }

    function makeLocalPair(team, suffix, baseSha, extraPath) {
      const wId = `W_${suffix}`;
      const rId = `R_${suffix}`;
      const paths = extraPath ? [team.writeRoot, extraPath] : [team.writeRoot];
      return {
        wId,
        rId,
        tasks: [
          {
            id: wId,
            title: `Implement ${wId}`,
            role: "implementation",
            scope: paths.join(", "),
            checks: "git diff --check",
            repository: f.primary,
            branch: "main",
            base: baseSha,
            writePaths: paths,
            target: implTarget,
            why: "approved implementation",
          },
          {
            id: rId,
            title: `Review ${wId}`,
            role: "review",
            deps: [wId],
            scope: paths.join(", "),
            checks: "independent diff review",
            repository: f.primary,
            branch: "main",
            base: baseSha,
            target: revTarget,
            why: "cross-provider review",
          },
        ],
      };
    }

    function makeRemoteTask(id, host, baseSha, writePath) {
      return {
        id,
        title: `Remote ${id} on ${host.id}`,
        role: "implementation",
        scope: writePath,
        checks: "git diff --check",
        repository: "/linked/" + host.id + "/project",
        host: host.id,
        branch: "main",
        base: baseSha,
        writePaths: [writePath],
        target: implTarget,
        why: "linked host execution",
      };
    }

    await checkpoint();
    // Initialize project memory index, shared topic and day-0 digests.
    for (const [path, text] of [
      ["topics/ops.md", "# Operations\n\nBaseline runbook.\n"],
      ["MEMORY.md", "# Memory Index\n\n- [ops](topics/ops.md): operational runbook\n"],
    ]) {
      alpha.run(["memory", "write", path, "new"], text);
      f.expectFile(join(memory, path), sha256(text));
    }
    const activeDigests = new Map();
    function refreshDigest(team, expectedDate) {
      const body = team.run(["handoff", "digest"]);
      const path = digestPath(expectedDate, team.lead, team.session);
      const existing = activeDigests.get(team.lead);
      const prior = existing?.path === path ? existing.revision : "new";
      const { revision, backup } = team.run(["memory", "digest", path, prior], body);
      if (backup) f.expectFile(backup, prior);
      f.expectFile(join(memory, path), revision);
      activeDigests.set(team.lead, { path, date: expectedDate, revision });
      return path;
    }
    const day0 = localDateIso(f.getClock());
    for (const t of teams) refreshDigest(t, day0);

    const invariants = { escapedWrites: 0, leakedSeats: 0, lostEvidence: 0 };
    function recordCheckpoint() {
      const snap = f.auditStorage(heads);
      peakBytes = Math.max(peakBytes, snap.bytes);
      peakFiles = Math.max(peakFiles, snap.files);
      invariants.escapedWrites += snap.escapedWrites;
      assert.equal(snap.escapedWrites, 0, `Unexpected fixture writes: ${snap.unexpected.join(", ")}`);
      return snap;
    }
    const initialStorage = recordCheckpoint();
    await checkpoint();

    async function drain() {
      // Archived projections were verified on rotation and their exact file
      // hashes are checked on every scan. Keep only the task evidence in RAM.
      const boards = new Map(archives);
      for (const team of teams) {
        await checkpoint();
        const board = team.verify();
        assert.equal(board.phase, "open");
        boards.set(`${team.lead}/${team.session}`, board);
        const handoff = team.run(["handoff"]);
        const controls = team.run(["controls"]);
        const ready = team.run(["ready", "--stdin"], { catalog: fullCatalog, byHost: byHostCatalogs() });
        invariants.leakedSeats += leakedSeats(board, handoff, controls, ready);
      }
      const snap = recordCheckpoint();
      const jobs = [...fabric.jobs.values()];
      invariants.leakedSeats += jobs.filter((job) => !["completed", "cancelled"].includes(job.state)).length;
      invariants.lostEvidence += lostEvidence(jobs, boards);
      assert.equal(invariants.lostEvidence, 0, "Lost simulated job evidence");
      assert.equal(invariants.leakedSeats, 0, "Leaked seats after drain");
      await checkpoint();
      return snap;
    }

    function resetWorker() {
      f.expectFile(join(worker, ".git/ORIG_HEAD"), sha256(heads.get(worker) + "\n"));
      f.git(worker, "reset", "--hard", primaryHead);
      heads.set(worker, primaryHead);
    }

    function commitInRepo(repo, relPath, content, message) {
      const full = join(repo, relPath);
      fs.mkdirSync(join(full, ".."), { recursive: true });
      fs.writeFileSync(full, content);
      f.git(repo, "add", "--", relPath);
      f.git(repo, "commit", "-qm", message);
      const commit = f.git(repo, "rev-parse", "HEAD");
      heads.set(repo, commit);
      return commit;
    }

    async function executeWave(wave) {
      await checkpoint();
      const { profile, roles, clockStep, rotation } = plan.next().value;
      const order = roles.map((index) => teams[index]);
      const [alpha, beta, gamma] = order;
      const firstCycle = wave < 4;
      f.advanceClock(clockStep);

      if (profile === 0) {
        // Profile 0: Simultaneous teams, 10-seat ceiling, overlapping writePaths,
        // lost launch replies (both dispatched & non-dispatched) and pre-rename crash (SIGKILL in cycle one).
        const pAlpha = makeLocalPair(alpha, `w${wave}`, primaryHead, "src/shared/sub");
        const propA = approveTasks(alpha, pAlpha.tasks);
        const remoteOverlap = makeRemoteTask(`WR_${wave}`, hosts.west, primaryHead, "src/shared");
        const pBetaLocal = makeLocalPair(beta, `w${wave}`, primaryHead);
        const propB = approveTasks(beta, [...pBetaLocal.tasks, remoteOverlap]);
        const pGamma = makeLocalPair(gamma, `w${wave}`, primaryHead);
        const propG = approveTasks(gamma, pGamma.tasks);

        await checkpoint();
        // Disconnected stale copy control before active claims.
        const staleName = `stale-copy-${wave}`;
        const staleCopy = f.snapshot(staleName);
        const readyB0 = beta.run(["ready", "--stdin"], {
          catalog: fullCatalog,
          byHost: byHostCatalogs(),
        });
        const staleReq = beta.event("reserve", {
          id: remoteOverlap.id,
          host: "west",
          proposal: propB,
          base: primaryHead,
          target: implTarget,
          catalog: byHostCatalogs().west.catalog,
          ticket: readyB0.tickets[remoteOverlap.id],
          strategy: "offline-probe",
          why: "probe",
        });
        assert.equal(f.offlineClaim(staleCopy, staleReq), false, "Stale copy must not schedule");
        fs.rmSync(staleCopy, { recursive: true, force: true });

        // The first lead reserves W (touches src/shared/sub).
        const resA = alpha.event("reserve", {
          id: pAlpha.wId,
          proposal: propA,
          base: primaryHead,
          target: implTarget,
          catalog: fullCatalog,
          strategy: `s-${wave}`,
          why: "fit",
        });
        alpha.send(resA);
        // Duplicate delivery replay must add zero state transitions.
        const beforeReplayBytes = f.footprint().bytes;
        alpha.send(resA);
        assert.equal(f.footprint().bytes, beforeReplayBytes);
        metrics.droppedSignals.duplicateReplaysIgnored++;

        // Beta overlapping claim on linked host west (src/shared overlaps src/shared/sub) is blocked!
        const readyB1 = beta.run(["ready", "--stdin"], {
          catalog: fullCatalog,
          byHost: byHostCatalogs(),
        });
        assert.ok(
          readyB1.blocked.some((b) => b.id === remoteOverlap.id && /Overlapping write paths/.test(b.reason)),
        );

        await checkpoint();
        // Seat ceiling check across 3 simultaneous teams:
        // alpha: 1 lead + 1 reserved + 3 external = 5
        // beta: 1 lead + 2 external = 3
        // gamma: 1 lead + 1 external = 2  => total 10 seats!
        alpha.send(alpha.event("budget", { external: 3 }));
        beta.send(beta.event("budget", { external: 2 }));
        gamma.send(gamma.event("budget", { external: 1 }));
        assert.equal(gamma.run(["ready", "--stdin"], { catalog: fullCatalog }).seats.occupied, 10);
        gamma.reject(
          gamma.event("reserve", {
            id: pGamma.wId,
            proposal: propG,
            base: primaryHead,
            target: implTarget,
            catalog: fullCatalog,
            strategy: "full",
            why: "fit",
          }),
          /project slot/,
        );
        // Release external seats so beta and gamma can proceed.
        alpha.send(alpha.event("budget", { external: 0 }));
        beta.send(beta.event("budget", { external: 0 }));
        gamma.send(gamma.event("budget", { external: 0 }));

        await checkpoint();
        // A valid CLI claim authorizes exactly one submission. Discard the
        // native response before consulting any recovery controls.
        const launchA = alpha.event("launch", {
          id: pAlpha.wId,
          attempt: resA.key,
          proposal: propA,
          catalog: fullCatalog,
        });
        const receipt = alpha.send(launchA);
        fabric.dispatch(alpha, resA, receipt);
        metrics.droppedSignals.lostNativeReplies++;
        metrics.droppedSignals.lostLaunchReplies++;
        metrics.droppedSignals.totalDropped++;

        // Controls on lost launch reply: second launch and retry reserve are both rejected!
        alpha.reject(launchA, /already claimed/);
        alpha.reject(
          alpha.event("launch", { id: pAlpha.wId, attempt: resA.key, proposal: propA, catalog: fullCatalog }),
          /already claimed|unresolved dispatch/i,
        );
        metrics.interventions.blockedDuplicateLaunches += 2;
        alpha.reject(
          alpha.event("reserve", {
            id: pAlpha.wId,
            attempt: resA.key,
            proposal: propA,
            base: primaryHead,
            target: implTarget,
            catalog: fullCatalog,
            strategy: "dup-retry",
            why: "fit",
          }),
          /Unresolved attempt/,
        );

        // Alpha recovers saved clientRequestId from controls; native task DID launch once.
        assert.match(alpha.run(["recover"]), /Reconcile saved reservations/);
        const ctrlA = alpha.run(["controls"]);
        assert.equal(ctrlA.pending.length, 1);
        const pending = ctrlA.pending[0];
        assert.equal(pending.taskId, undefined);
        assert.equal(pending.attempt, resA.key);
        const jobA = fabric.lookup(pending.clientRequestId);
        assert.equal(jobA?.attempt, resA.key);
        assert.equal(jobA.owner, alpha.lead);
        alpha.send(alpha.event("observe", { id: pAlpha.wId, attempt: resA.key, state: "running", ...jobA.ids }));
        metrics.interventions.lostLaunchReconciliations++;
        metrics.droppedSignals.reconciledSignals++;

        resetWorker();
        const shaA = commitInRepo(
          worker,
          `${alpha.writeRoot}/p0-${wave}.txt`,
          `wave-${wave}\n`,
          `alpha-w${wave}`,
        );
        alpha.send(
          alpha.event("reconcile", {
            id: pAlpha.wId,
            attempt: resA.key,
            source: "wake",
            ...complete(jobA, shaA, "implemented"),
            native: fabric.snapshot(jobA),
          }),
        );

        await checkpoint();
        // Lose the CLI claim reply after rename. No receipt means no submission.
        const resB = beta.event("reserve", {
          id: pBetaLocal.wId,
          proposal: propB,
          base: primaryHead,
          target: implTarget,
          catalog: fullCatalog,
          strategy: `s1-${wave}`,
          why: "fit",
        });
        beta.send(resB);
        const launchB = beta.event("launch", {
          id: pBetaLocal.wId, attempt: resB.key, proposal: propB, catalog: fullCatalog,
        });
        const peerNote = alpha.event("note", { reason: `contend-${wave}` });
        await f.crash(beta.lead, ["event"], launchB, {
          mode: "after",
          target: "board.json",
          contend: () => alpha.reject(peerNote, /Writer busy/),
        });
        beta.recordInShadow([launchB]);
        alpha.send(peerNote);
        beta.reject(launchB, /already claimed/);
        assert.match(beta.run(["recover"]), /Reconcile saved reservations/);
        beta.reject({ ...launchB, key: beta.nextKey("launch"), rev: beta.revision }, /already claimed|unresolved dispatch/i);
        beta.reject({ ...resB, key: beta.nextKey("reserve"), rev: beta.revision, attempt: resB.key }, /Unresolved attempt/);
        metrics.interventions.blockedDuplicateLaunches += 2;
        const absent = beta.run(["controls"]).pending;
        assert.equal(absent.length, 1);
        assert.equal(absent[0].attempt, resB.key);
        assert.equal(fabric.lookup(absent[0].clientRequestId), undefined);
        metrics.droppedSignals.crashesInjected++;
        metrics.droppedSignals.lostClaimReplies++;
        metrics.droppedSignals.lostLaunchReplies++;
        metrics.droppedSignals.totalDropped++;
        // Control: cancelling unknown attempt without notLaunched proof is refused.
        beta.reject(
          beta.event("observe", { id: pBetaLocal.wId, attempt: resB.key, state: "cancelled", reason: "guess" }),
          /confirm no launch/,
        );
        beta.send(
          beta.event("observe", {
            id: pBetaLocal.wId,
            attempt: resB.key,
            state: "cancelled",
            reason: "verified absent in T3 task ledger",
            notLaunched: true,
            proof: "no matching clientRequestId in live T3 tasks",
          }),
        );
        metrics.interventions.lostLaunchReconciliations++;
        metrics.droppedSignals.reconciledSignals++;

        await checkpoint();
        // Gamma suffers pre-rename crash (real SIGKILL in cycle one, abrupt exit 78 thereafter),
        // leaving dead PID lock + temp orphan before board.json commit!
        const beforeCrash = fs.readdirSync(gamma.boardDir);
        const gammaNote = gamma.event("note", { reason: `pre-crash-${wave}` });
        await f.crash(gamma.lead, ["event"], gammaNote, {
          mode: "before",
          target: "board.json",
          sigkill: firstCycle,
        });
        metrics.droppedSignals.crashesInjected++;
        f.expectCrashFile(gamma.boardDir, beforeCrash);
        assert.equal(fs.existsSync(join(f.primary, ".git", "teamlead-v2.lock")), true, "Expected dead writer lock");
        assert.equal(gamma.run(["show"]).revision, gamma.revision, "Uncommitted pre-rename crash mutated board");

        const reapStart = process.hrtime.bigint();
        gamma.send(gammaNote);
        const reapMs = Number((process.hrtime.bigint() - reapStart) / 1_000_000n);
        metrics.downtime.wallLockRecoveryMs += reapMs;
        metrics.interventions.crashLockRecoveries++;
        assert.equal(fs.existsSync(join(f.primary, ".git", "teamlead-v2.lock")), false);
      } else if (profile === 1) {
        // Profile 1: Escaped-write rejection on land, missed completion with follow-up & signal conflict,
        // cross-provider review, local fast-forward landing + journal replay, and peer base re-proposal.
        const pAlpha = makeLocalPair(alpha, `land${wave}`, primaryHead);
        const propA = approveTasks(alpha, pAlpha.tasks);
        const pBetaStale = makeLocalPair(beta, `stale${wave}`, primaryHead);
        const propBStale = approveTasks(beta, pBetaStale.tasks);

        const resW = alpha.event("reserve", {
          id: pAlpha.wId,
          proposal: propA,
          base: primaryHead,
          target: implTarget,
          catalog: fullCatalog,
          strategy: `land-${wave}`,
          why: "fit",
        });
        alpha.send(resW);
        const { clientRequestId: reqW } = alpha.send(
          alpha.event("launch", { id: pAlpha.wId, attempt: resW.key, proposal: propA, catalog: fullCatalog }),
        );
        const jobW = fabric.dispatch(alpha, resW, { clientRequestId: reqW });

        await checkpoint();
        // Inject an out-of-scope commit in the disposable worker only.
        resetWorker();
        const escapedSha = commitInRepo(
          worker,
          `${beta.writeRoot}/escaped-${wave}.txt`,
          "unauthorized\n",
          "escaped write",
        );
        alpha.send(
          alpha.event("reconcile", {
            id: pAlpha.wId,
            attempt: resW.key,
            source: "wake",
            clientRequestId: reqW,
            ...complete(jobW, escapedSha, "candidate with out-of-scope file"),
            native: fabric.snapshot(jobW),
          }),
        );
        await checkpoint();
        // Even if provisionally checked & reviewed, land must refuse out-of-scope writePaths!
        alpha.send(alpha.event("check", { id: pAlpha.wId, attempt: resW.key, commit: escapedSha, pass: true, proof: "syntax ok" }));
        alpha.send(alpha.event("accept", { id: pAlpha.wId, attempt: resW.key, commit: escapedSha, reason: "stage for review" }));

        const resR1 = alpha.event("reserve", {
          id: pAlpha.rId,
          proposal: propA,
          base: primaryHead,
          target: revTarget,
          catalog: fullCatalog,
          strategy: `rev1-${wave}`,
          why: "independent",
        });
        alpha.send(resR1);
        const { clientRequestId: reqR1 } = alpha.send(
          alpha.event("launch", { id: pAlpha.rId, attempt: resR1.key, proposal: propA, catalog: fullCatalog }),
        );
        const jobR1 = fabric.dispatch(alpha, resR1, { clientRequestId: reqR1 });
        alpha.send(
          alpha.event("reconcile", {
            id: pAlpha.rId,
            attempt: resR1.key,
            source: "wake",
            clientRequestId: reqR1,
            ...complete(jobR1, escapedSha, "checked"),
            native: fabric.snapshot(jobR1),
          }),
        );
        alpha.send(
          alpha.event("review", {
            id: pAlpha.wId,
            attempt: resW.key,
            commit: escapedSha,
            reviewer: jobR1.ids.childThreadId,
            reviewerAttempt: resR1.key,
            findings: [],
            reject: false,
            reviewEvidence: { version: 1, verdict: "approve", items: [], checksNotRun: [] },
            proof: "provisional",
          }),
        );
        evaluate(alpha, pAlpha.rId, propA);
        const badLandInput = {
          id: pAlpha.wId,
          attempt: resW.key,
          commit: escapedSha,
          workerRepo: worker,
          integrationRepo: f.primary,
          expectedHead: primaryHead,
          expectedBranch: "main",
        };
        const badLandReq = alpha.run(["landing-request"], badLandInput);
        const badApproveKey = alpha.nextKey("bad-land");
        alpha.send({ ...badLandReq, key: badApproveKey, reason: "test scope barrier" });
        if (firstCycle) {
          // Dirty untracked owner file blocks preflight/land before touching working files.
          alpha.run(
            ["land"],
            { ...badLandInput, approvalKey: badApproveKey },
            /Dirty checkout.*owner-dirty\.txt/,
          );
          metrics.interventions.blockedEscapedWrites++;
          f.expectFile(join(common, "info/exclude"), sha256("owner-dirty.txt\n"));
          fs.mkdirSync(join(f.primary, ".git", "info"), { recursive: true });
          fs.writeFileSync(join(f.primary, ".git", "info", "exclude"), "owner-dirty.txt\n", { flag: "a" });
        }
        alpha.run(
          ["land"],
          { ...badLandInput, approvalKey: badApproveKey },
          /Change outside approved write paths/,
        );
        metrics.interventions.blockedEscapedWrites++;
        assert.equal(f.git(f.primary, "rev-parse", "HEAD"), primaryHead, "Escaped commit moved primary HEAD");

        await checkpoint();
        // Now worker produces clean in-scope commit; R2 runs with follow-up & dropped completion wake!
        resetWorker();
        const cleanSha = commitInRepo(
          worker,
          `${alpha.writeRoot}/landed-${wave}.txt`,
          `clean-${wave}\n`,
          `clean-land-${wave}`,
        );
        const beforeChange = new Map([[`${alpha.lead}/${alpha.session}`, alpha.verify()]]);
        assert.equal(lostEvidence([jobW, jobR1], beforeChange), 0, "Lost pre-change evidence");
        jobW.commit = cleanSha; // Explicit change supersedes both projected commits.
        alpha.send(alpha.event("change", { id: pAlpha.wId, attempt: resW.key, commit: cleanSha }));
        alpha.send(alpha.event("check", { id: pAlpha.wId, attempt: resW.key, commit: cleanSha, pass: true, proof: "scoped diff" }));
        alpha.send(alpha.event("accept", { id: pAlpha.wId, attempt: resW.key, commit: cleanSha, reason: "scoped local ok" }));

        const rev2Id = `R2_${wave}`;
        const propA2 = approveTasks(alpha, [
          ...pAlpha.tasks.filter((task) => task.id !== pAlpha.rId),
          {
            id: rev2Id,
            title: `Re-review ${pAlpha.wId}`,
            role: "review",
            deps: [pAlpha.wId],
            scope: alpha.writeRoot,
            checks: "diff",
            repository: f.primary,
            branch: "main",
            base: primaryHead,
            target: revTarget,
            why: "fresh review after change",
          },
        ]);
        await checkpoint();
        const resR2 = alpha.event("reserve", {
          id: rev2Id,
          proposal: propA2,
          base: primaryHead,
          target: revTarget,
          catalog: fullCatalog,
          strategy: `rev2-${wave}`,
          why: "independent",
        });
        alpha.send(resR2);
        const { clientRequestId: reqR2 } = alpha.send(
          alpha.event("launch", { id: rev2Id, attempt: resR2.key, proposal: propA2, catalog: fullCatalog }),
        );
        const jobR2 = fabric.dispatch(alpha, resR2, { clientRequestId: reqR2 });
        alpha.send(
          alpha.event("observe", {
            id: rev2Id,
            attempt: resR2.key,
            state: "waiting",
            question: "confirm path scope?",
            ...jobR2.ids,
          }),
        );
        const followup = fabric.addFollowup(jobR2);
        alpha.send(alpha.event("observe", { id: rev2Id, attempt: resR2.key, state: "running", followup: { taskId: followup.taskId, runId: followup.runId } }));
        // First run finishes, follow-up still live -> seat must stay occupied!
        const firstDone = alpha.send(
          alpha.event("reconcile", {
            id: rev2Id,
            attempt: resR2.key,
            source: "wake",
            native: fabric.snapshot(jobR2, { status: "cancelled" }),
          }),
        );
        assert.equal(firstDone.occupied, 2, "Prematurely released seat while follow-up still running");

        await checkpoint();
        // Follow-up completes, but completion wake is DROPPED!
        followup.state = "completed";
        const followupResult = complete(jobR2, cleanSha, "verified scoped diff");
        metrics.droppedSignals.missedCompletions++;
        metrics.droppedSignals.totalDropped++;

        // Read-only recoveryPlan detects conflict on wrong runId and missed on valid snapshot without mutating board.
        const badPlan = alpha.run(["reconcile"], {
          ...alpha.binding,
          session: alpha.session,
          signals: [
            {
              ...fabric.snapshot(jobR2, { status: "completed", runOverride: followup }),
              childRunId: "corrupted-run-id",
            },
          ],
        });
        assert.equal(badPlan.conflicts.length, 1);
        const goodSignal = fabric.snapshot(jobR2, { status: "completed", runOverride: followup });
        const goodPlan = alpha.run(["reconcile"], {
          ...alpha.binding,
          session: alpha.session,
          signals: [goodSignal],
        });
        assert.equal(goodPlan.missed.length, 1);
        assert.equal(goodPlan.missed[0].taskId, followup.taskId);

        alpha.send(
          alpha.event("reconcile", {
            id: rev2Id,
            attempt: resR2.key,
            source: "recovery",
            ...followupResult,
            native: goodSignal,
          }),
        );
        metrics.interventions.missedWakeReconciliations++;
        metrics.droppedSignals.reconciledSignals++;

        alpha.send(
          alpha.event("review", {
            id: pAlpha.wId,
            attempt: resW.key,
            commit: cleanSha,
            reviewer: jobR2.ids.childThreadId,
            reviewerAttempt: resR2.key,
            findings: [],
            reject: false,
            reviewEvidence: { version: 1, verdict: "approve", items: [], checksNotRun: [] },
            proof: "verified clean scope",
          }),
        );

        await checkpoint();
        evaluate(alpha, rev2Id, propA2);
        const cleanLandInput = {
          id: pAlpha.wId,
          attempt: resW.key,
          commit: cleanSha,
          workerRepo: worker,
          integrationRepo: f.primary,
          expectedHead: primaryHead,
          expectedBranch: "main",
        };
        assert.equal(alpha.run(["preflight"], cleanLandInput).fastForward, true);
        const landReq = alpha.run(["landing-request"], cleanLandInput);
        const landKey = alpha.nextKey("approve-land");
        const approval = { ...landReq, key: landKey, reason: "owner approved fast-forward" };
        alpha.send(approval);
        metrics.interventions.ownerDecisions++;
        const landed = alpha.run(["land"], { ...cleanLandInput, approvalKey: landKey });
        assert.equal(landed.outcome, "landed");
        assert.equal(landed.replay, false);
        // Single-use landing journal replay check (lost land reply recovery).
        const replayedLand = alpha.run(["land"], { ...cleanLandInput, approvalKey: landKey });
        assert.equal(replayedLand.outcome, "landed");
        assert.equal(replayedLand.replay, true);

        primaryHead = f.git(f.primary, "rev-parse", "HEAD");
        assert.equal(primaryHead, cleanSha);
        heads.set(f.primary, cleanSha);
        const token = sha256(JSON.stringify(["local", "endurance-fixture", alpha.lead, alpha.session, landKey]));
        f.expectFile(join(common, "teamlead-landing-" + token), sha256(sha256(JSON.stringify(approval))));
        alpha.send(
          alpha.event("delivery", {
            id: pAlpha.wId,
            attempt: resW.key,
            commit: cleanSha,
            workerRepo: worker,
            integrationRepo: f.primary,
            integrationCommit: primaryHead,
          }),
        );
        assert.equal(
          alpha.run(["delivery"]).tasks.find((t) => t.id === pAlpha.wId).integrated,
          true,
        );

        await checkpoint();
        // Simultaneous peer team beta sees Dispatch checkout changed for its old-base local task!
        const betaReady = beta.run(["ready", "--stdin"], { catalog: fullCatalog });
        assert.ok(
          betaReady.blocked.some((b) => b.id === pBetaStale.wId && /Dispatch checkout changed/.test(b.reason)),
        );
        beta.reject(
          beta.event("reserve", {
            id: pBetaStale.wId,
            proposal: propBStale,
            base: badLandInput.expectedHead,
            target: implTarget,
            catalog: fullCatalog,
            strategy: "stale-base",
            why: "fit",
          }),
          /Dispatch checkout changed/,
        );
        const rebased = makeLocalPair(beta, `rebased${wave}`, primaryHead);
        approveTasks(beta, rebased.tasks, "rebased to new HEAD");
        metrics.interventions.rebasedProposals++;
        assert.deepEqual(beta.run(["ready", "--stdin"], { catalog: fullCatalog }).ready, [rebased.wId]);
      } else if (profile === 2) {
        // Profile 2: Simulated provider/network degradation, cancellation refusal + retry + receipt guard,
        // host partition & epoch fencing, and completion-before-cancel race preserving worker evidence.
        const outageWallStart = process.hrtime.bigint();
        metrics.downtime.outageEpisodes++;

        // Low capacity reranking check in select, then full provider outage on codex-sim.
        const lowSelect = beta.run(["select"], {
          catalog: fullCatalog,
          role: "implementation",
          complexity: "medium",
          capacity: { providers: { "codex-sim": { available: true, remaining: 0.05 } } },
        });
        assert.equal(lowSelect.target.providerInstanceId, "claude-sim", "Low capacity should prefer healthy peer");

        const pBeta = [makeRemoteTask(`BE_${wave}`, hosts.east, primaryHead, `${beta.writeRoot}/rem-${wave}`)];
        const propB = approveTasks(beta, pBeta);
        const pGamma = [makeRemoteTask(`GW_${wave}`, hosts.west, primaryHead, `${gamma.writeRoot}/rem-${wave}`)];
        const propG = approveTasks(gamma, pGamma);

        // Provider outage blocks reservation (both 503 unavailable and driverKind mismatch).
        const degradedCapacity = {
          providers: { "codex-sim": { available: false, reason: "simulated 503 outage" } },
        };
        const readyDegraded = beta.run(["ready", "--stdin"], {
          catalog: fullCatalog,
          byHost: { east: { catalog: byHostCatalogs().east.catalog, capacity: degradedCapacity } },
        });
        assert.deepEqual(readyDegraded.ready, []);
        metrics.interventions.providerDegradationHolds++;

        const wrongDriverCatalog = structuredClone(byHostCatalogs().east.catalog);
        wrongDriverCatalog.providers[0].driverKind = "tampered";
        const readyHealthy = beta.run(["ready", "--stdin"], {
          catalog: fullCatalog,
          byHost: byHostCatalogs(),
        });
        beta.reject(
          beta.event("reserve", {
            id: `BE_${wave}`,
            host: "east",
            proposal: propB,
            base: primaryHead,
            target: implTarget,
            catalog: wrongDriverCatalog,
            ticket: readyHealthy.tickets[`BE_${wave}`],
            strategy: `rem-${wave}`,
            why: "fit",
          }),
          /driver changed/,
        );

        f.advanceClock(45_000);
        metrics.downtime.providerOutageMs += 45_000;
        metrics.downtime.simulatedTotalMs += 45_000;
        metrics.downtime.recoveredEpisodes++;
        metrics.downtime.wallOutageWindowsMs += Number(
          (process.hrtime.bigint() - outageWallStart) / 1_000_000n,
        );

        await checkpoint();
        // Healthy dispatch on linked hosts east (beta) and west (gamma).
        const ticketB = beta.run(["ready", "--stdin"], { catalog: fullCatalog, byHost: byHostCatalogs() })
          .tickets[`BE_${wave}`];
        const resB = beta.event("reserve", {
          id: `BE_${wave}`,
          host: "east",
          proposal: propB,
          base: primaryHead,
          target: implTarget,
          catalog: byHostCatalogs().east.catalog,
          ticket: ticketB,
          strategy: `rem-${wave}`,
          why: "fit",
        });
        beta.send(resB);
        const { clientRequestId: reqB } = beta.send(
          beta.event("launch", {
            id: `BE_${wave}`,
            attempt: resB.key,
            proposal: propB,
            catalog: byHostCatalogs().east.catalog,
          }),
        );
        const jobB = fabric.dispatch(beta, resB, { clientRequestId: reqB });
        beta.send(beta.event("observe", { id: `BE_${wave}`, attempt: resB.key, state: "running", ...jobB.ids }));

        const ticketG = gamma.run(["ready", "--stdin"], { catalog: fullCatalog, byHost: byHostCatalogs() })
          .tickets[`GW_${wave}`];
        const resG = gamma.event("reserve", {
          id: `GW_${wave}`,
          host: "west",
          proposal: propG,
          base: primaryHead,
          target: implTarget,
          catalog: byHostCatalogs().west.catalog,
          ticket: ticketG,
          strategy: `race-${wave}`,
          why: "fit",
        });
        gamma.send(resG);
        const { clientRequestId: reqG } = gamma.send(
          gamma.event("launch", {
            id: `GW_${wave}`,
            attempt: resG.key,
            proposal: propG,
            catalog: byHostCatalogs().west.catalog,
          }),
        );
        const jobG = fabric.dispatch(gamma, resG, { clientRequestId: reqG });
        gamma.send(gamma.event("observe", { id: `GW_${wave}`, attempt: resG.key, state: "running", ...jobG.ids }));

        await checkpoint();
        // Test live host disconnect & reconnect while gamma's remote job is still running on west!
        const netWallStart = process.hrtime.bigint();
        metrics.downtime.outageEpisodes++;
        disconnectHost(gamma, hosts.west);
        f.advanceClock(30_000);
        metrics.downtime.hostDisconnectMs += 30_000;
        metrics.downtime.simulatedTotalMs += 30_000;
        // Reconnect without signals fails; reconnect with exact live working signal succeeds!
        const westStatus = gamma.run(["host", "status"], { environment: "local", host: "west" });
        gamma.run(
          ["host", "update"],
          {
            environment: "local",
            host: "west",
            epoch: westStatus.epoch,
            connected: true,
            link: { environmentId: "west", epoch: westStatus.epoch, status: "reachable" },
            attempts: westStatus.attempts,
            signals: [],
          },
          /Reconcile linked host attempts/,
        );
        connectHost(gamma, hosts.west, [
          fabric.snapshot(jobG, { status: "running", workState: "working", epoch: westStatus.epoch }),
        ]);
        metrics.interventions.hostReconnections++;
        metrics.downtime.recoveredEpisodes++;

        // Halt both beta and gamma!
        beta.send(beta.event("halt", { reason: "owner halt during degradation" }));
        gamma.send(gamma.event("halt", { reason: "owner halt race check" }));
        metrics.interventions.ownerDecisions += 2;

        await checkpoint();
        // Beta cancellation: requested -> failed -> stopping -> host east disconnects -> premature close/resume/reconnect blocked.
        const cancelReq1 = beta.event("cancel", {
          id: `BE_${wave}`,
          attempt: resB.key,
          taskId: jobB.ids.taskId,
          status: "requested",
        });
        beta.send(cancelReq1);
        beta.send(
          beta.event("cancel", {
            id: `BE_${wave}`,
            attempt: resB.key,
            taskId: jobB.ids.taskId,
            status: "failed",
            request: cancelReq1.key,
            reason: "peer transport timeout",
          }),
        );
        beta.send(beta.event("observe", { id: `BE_${wave}`, attempt: resB.key, state: "stopping" }));
        beta.reject(beta.event("close", { reason: "too early" }), /Reconcile live attempts/);
        beta.reject(beta.event("resume", { reason: "too early" }), /Reconcile outstanding/);

        metrics.downtime.outageEpisodes++;
        disconnectHost(beta, hosts.east);
        const eastDown = beta.run(["host", "status"], { environment: "local", host: "east" });
        beta.run(
          ["host", "update"],
          {
            environment: "local",
            host: "east",
            epoch: eastDown.epoch,
            connected: true,
            link: { environmentId: "east", epoch: eastDown.epoch, status: "reachable" },
            attempts: eastDown.attempts,
            signals: [],
          },
          /Reconcile linked host attempts/,
        );

        f.advanceClock(35_000);
        metrics.downtime.hostDisconnectMs += 35_000;
        metrics.downtime.suspendedMs += 35_000;
        metrics.downtime.simulatedTotalMs += 35_000;

        await checkpoint();
        // Retry cancel -> cancel_requested receipt (receipt alone MUST NOT release seat!).
        const cancelReq2 = beta.event("cancel", {
          id: `BE_${wave}`,
          attempt: resB.key,
          taskId: jobB.ids.taskId,
          status: "requested",
          request: cancelReq1.key,
          reason: "peer reachable for cancellation retry",
        });
        beta.send(cancelReq2);
        metrics.interventions.cancelRetries++;
        const ackRes = beta.send(
          beta.event("cancel", {
            id: `BE_${wave}`,
            attempt: resB.key,
            taskId: jobB.ids.taskId,
            status: "cancel_requested",
            request: cancelReq2.key,
          }),
        );
        assert.equal(ackRes.occupied, 2, "Cancellation receipt must not release occupied seat");
        metrics.droppedSignals.droppedCancelReplies++;
        metrics.droppedSignals.totalDropped++;
        beta.reject(
          beta.event("reconcile", {
            id: `BE_${wave}`,
            attempt: resB.key,
            source: "cancel",
            native: fabric.snapshot(jobB, { status: "cancelled" }),
          }),
          /receipt alone/,
        );

        // Settled remote cancellation with remoteStop releases beta's seat; east reconnects!
        jobB.state = "cancelled";
        const settledB = beta.send(
          beta.event("reconcile", {
            id: `BE_${wave}`,
            attempt: resB.key,
            source: "recovery",
            native: fabric.snapshot(jobB, { status: "cancelled" }),
            remoteStop: fabric.remoteStop(jobB),
          }),
        );
        assert.equal(settledB.occupied, 1);
        metrics.droppedSignals.reconciledSignals++;
        connectHost(beta, hosts.east);
        metrics.interventions.hostReconnections++;
        metrics.downtime.recoveredEpisodes++;
        metrics.downtime.wallOutageWindowsMs += Number(
          (process.hrtime.bigint() - netWallStart) / 1_000_000n,
        );

        await checkpoint();
        // Gamma completion-before-cancel race: worker finished & committed on west before halt stopped it!
        const raceSha = commitInRepo(
          hosts.west.repo,
          `${gamma.writeRoot}/rem-${wave}/done.txt`,
          `race-${wave}\n`,
          `gamma-race-${wave}`,
        );
        const raceResult = complete(jobG, raceSha, "finished before stop");
        // Remote completion during halt requires remoteStop proof and preserves exact commit & result!
        gamma.reject(
          gamma.event("reconcile", {
            id: `GW_${wave}`,
            attempt: resG.key,
            source: "recovery",
            ...raceResult,
            native: fabric.snapshot(jobG, { status: "completed" }),
          }),
          /Verify remote thread stopped/,
        );
        gamma.send(
          gamma.event("reconcile", {
            id: `GW_${wave}`,
            attempt: resG.key,
            source: "recovery",
            ...raceResult,
            native: fabric.snapshot(jobG, { status: "completed" }),
            remoteStop: fabric.remoteStop(jobG, "west thread idle after commit"),
          }),
        );
        assert.equal(
          gamma.verify().tasks.find((t) => t.id === `GW_${wave}`).commit,
          raceSha,
          "Lost race completion evidence during halt",
        );

        beta.send(beta.event("resume", { reason: "owner resumed beta after stop" }));
        gamma.send(gamma.event("resume", { reason: "owner resumed gamma after race verification" }));
        metrics.interventions.ownerDecisions += 2;
      } else {
        // Profile 3: Clock changes (backward jump, TZ shift, forward midnight rollover),
        // concurrent memory conflict + incident + health, restored sessions (recover/hook/MCP,
        // retention compact + mid-retention crash + >1 MiB UTF-8 pages + restore),
        // and session close -> archive -> duplicate-timestamp guard -> re-init -> inspect.
        const beforeJump = f.getClock();

        // 1. Backward clock jump (-2 hours) + concurrent memory edit conflict + sanitized incident.
        f.advanceClock(-2 * 3_600_000);
        for (const t of order) t.send(t.event("note", { reason: `clock-back-${wave}` }));

        const readOpsA = alpha.run(["memory", "read", "topics/ops.md"]);
        const readOpsB = beta.run(["memory", "read", "topics/ops.md"]);
        const writeB = beta.run(
          ["memory", "write", "topics/ops.md", readOpsB.revision],
          `${readOpsB.content}Wave ${wave} update from beta.\n`,
        );
        alpha.run(
          ["memory", "write", "topics/ops.md", readOpsA.revision],
          "stale edit\n",
          /edited since read/,
        );
        const mergedRead = alpha.run(["memory", "read", "topics/ops.md"]);
        const writeA = alpha.run(
          ["memory", "write", "topics/ops.md", mergedRead.revision],
          `${mergedRead.content}Wave ${wave} merged by alpha.\n`,
        );
        f.expectFile(join(memory, "topics/ops.md"), writeA.revision);
        f.expectFile(writeB.backup, readOpsA.revision);
        f.expectFile(writeA.backup, mergedRead.revision);
        assert.equal(fs.readFileSync(writeB.backup, "utf8"), readOpsA.content);
        assert.equal(fs.readFileSync(writeA.backup, "utf8"), mergedRead.content);

        const ctrlAlpha = alpha.run(["controls"]);
        const inc = alpha.run(["memory", "incident", "record"], {
          session: ctrlAlpha.incidentSession,
          attempt: `wave-${wave}`,
          sourceEvent: `clock-${wave}`,
          behavior: "clock step during active multi-team wave",
          cause: "simulated NTP step backward",
          taskType: "endurance",
          component: "scheduler",
          version: "v2",
          paths: [alpha.writeRoot],
          expected: "preserve board and memory integrity",
          observed: "non-monotonic event timestamp committed cleanly",
          intervention: "verified retention and digest invariants",
          evidence: `endurance/wave-${wave}`,
          classification: "infrastructure",
          reproduction: `node endurance/run.mjs --mode accelerated --seed ${seed}`,
          caseIds: ["endurance:clock-step"],
        });
        assert.equal(inc.duplicate, false);
        const incident = join(memory, "incidents", inc.id + ".json");
        if (firstCycle) {
          const { project } = JSON.parse(fs.readFileSync(incident, "utf8"));
          f.expectFile(join(common, "teamlead-v2-memory-id"), sha256(project));
          f.expectFile(join(memory, "incidents/.gitignore"), sha256("*\n"));
        }
        f.expectFile(incident, inc.revision);
        assert.equal(alpha.run(["memory", "health"]).counts.findings, 0, "Unexpected memory health warnings");

        await checkpoint();
        // 2. Forward clock jump across UTC midnight (+26 hours from beforeJump) + TZ offset boundary check!
        f.setClock(beforeJump + 26 * 3_600_000);
        // Set exact 02:00 UTC so UTC date is next day while America/New_York (-04:00) is prior day.
        const nextDayUtcMs =
          Math.floor(f.getClock() / 86_400_000) * 86_400_000 + 2 * 3_600_000;
        f.setClock(nextDayUtcMs);
        const newUtcDate = localDateIso(nextDayUtcMs, 0);
        const nyDate = localDateIso(nextDayUtcMs, -240);
        assert.notEqual(newUtcDate, nyDate);

        const priorDigest = activeDigests.get(alpha.lead);
        if (priorDigest && priorDigest.date !== newUtcDate) {
          const priorRead = alpha.run(["memory", "read", priorDigest.path]);
          const newBody = alpha.run(["handoff", "digest"]);
          // Under UTC, prior day's digest is now historical and read-only!
          alpha.run(
            ["memory", "digest", priorDigest.path, priorRead.revision],
            newBody,
            /Historical note is read-only/,
          );
          assert.equal(
            alpha.run(["memory", "read", priorDigest.path]).content,
            priorRead.content,
            "Historical digest mutated on rollover",
          );
        }
        // Under America/New_York at 02:00 UTC (22:00 prior evening), tomorrow's UTC date is rejected!
        alpha.run(
          ["memory", "digest", `sessions/${newUtcDate}-tzprobe-${wave}.md`, "new"],
          alpha.run(["handoff", "digest"]),
          /Historical note is read-only/,
          { TZ: "America/New_York" },
        );
        for (const t of teams) {
          const created = refreshDigest(t, newUtcDate);
          assert.equal(t.run(["handoff"]).latestDigest?.path, created);
        }
        metrics.interventions.clockRolloverDigests++;

        await checkpoint();
        // 3. Restored sessions: recover CLI, Claude/Codex hook, MCP stock tool, and unrelated isolation.
        for (const t of teams) {
          assert.match(t.run(["recover"]), /TeamLead V2 recovery/);
          const hookOut = f.probeScript(
            "hook.mjs",
            t.lead,
            ["claude"],
            { cwd: f.primary, hook_event_name: "SessionStart" },
            { TEAMLEAD_HOOK: "claude" },
          );
          assert.match(hookOut?.hookSpecificOutput?.additionalContext ?? "", /TeamLead V2 recovery/);
          const mcpOut = f.probeScript("stock.mjs", t.lead, [], {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "teamlead_recover" },
          });
          assert.match(mcpOut?.result?.content?.[0]?.text ?? "", /TeamLead V2 recovery/);
        }
        assert.equal(f.run("unrelated-viewer", ["recover"]), "");
        const unrelatedMcp = f.probeScript("stock.mjs", "unrelated-viewer", [], {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "teamlead_recover" },
        });
        assert.match(unrelatedMcp?.result?.content?.[0]?.text ?? "", /No active/);

        await checkpoint();
        // 4. Compact and restore across a crash, using multi-page UTF-8 in the first cycle.
        const rotating = teams[rotation];
        const heavyPayload = firstCycle ? "🧭".repeat(270_000) : "compact-note-".repeat(1200);
        rotating.send(rotating.event("note", { reason: heavyPayload }));
        const preCompact = rotating.verify();
        const retRef = {
          id: rotating.storageId,
          session: rotating.session,
          revision: preCompact.revision,
        };
        const stamp = rotating.session.replaceAll(":", "-");
        const snapshotPath = (ref) => join(rotating.boardDir, "retention", `${stamp}-${ref.revision}.json`);
        // Mid-retention crash after snapshot rename, before board.json commit.
        await f.crash(rotating.lead, ["retention", "compact"], retRef, {
          mode: "after",
          target: "*",
          occurrence: 1,
        });
        metrics.droppedSignals.crashesInjected++;
        // Pin the exact bytes that compact and restore independently verify.
        f.expectFile(snapshotPath(retRef), sha256(fs.readFileSync(snapshotPath(retRef))));
        assert.deepEqual(rotating.run(["show"]), preCompact);

        const compacted = rotating.run(["retention", "compact"], retRef);
        assert.ok(compacted.outputBytes < compacted.bytes, "Expected compact encoding savings");
        metrics.compactionSavedBytes += compacted.bytes - compacted.outputBytes;
        if (firstCycle) {
          const page = join(rotating.boardDir, "board-1.txt");
          assert.ok(fs.existsSync(page), "Expected multi-page UTF-8 continuation");
        }
        // Append an event while compact, then compact & restore losslessly!
        rotating.send(rotating.event("note", { reason: `while-compact-${wave}` }));
        const afterNoteRef = {
          id: rotating.storageId,
          session: rotating.session,
          revision: rotating.revision,
        };
        rotating.run(["retention", "compact"], afterNoteRef);
        f.expectFile(snapshotPath(afterNoteRef), sha256(fs.readFileSync(snapshotPath(afterNoteRef))));
        rotating.run(["retention", "restore"], afterNoteRef);
        const restoredState = rotating.verify();

        await checkpoint();
        // 5. Close session -> archive -> duplicate-timestamp clock guard -> re-init -> inspect historical archive!
        const closedSessionAt = rotating.session;
        rotating.send(rotating.event("close", { reason: `rotate-${wave}` }));
        if (firstCycle) {
          const page = join(rotating.boardDir, "board-1.txt");
          f.expectFile(page, sha256(fs.readFileSync(page)));
        }
        metrics.interventions.ownerDecisions++;
        const closedRef = {
          id: rotating.storageId,
          session: closedSessionAt,
          revision: rotating.revision,
        };
        const archived = rotating.run(["retention", "archive"], closedRef);
        assert.equal(archived.revision, restoredState.revision + 1);

        // Frozen-clock duplicate session timestamp guard:
        const resumeClock = f.getClock();
        f.setClock(Date.parse(closedSessionAt));
        rotating.reject(
          {
            ...rotating.binding,
            session: closedSessionAt,
            rev: 0,
            key: `dup-ts-${wave}`,
            op: "init",
            goal: "duplicate clock check",
          },
          /Duplicate session timestamp/,
        );
        f.setClock(resumeClock + 1_000);
        rotating.initSession(`Endurance ${rotating.lead} gen-${wave}`, closedSessionAt);
        // Stale event referencing the closed session must be rejected.
        rotating.reject(
          {
            ...rotating.binding,
            session: closedSessionAt,
            rev: 1,
            key: `stale-sess-${wave}`,
            op: "note",
            reason: "old session",
          },
          /Session changed/,
        );
        const inspected = rotating.run(["retention", "inspect"], closedRef);
        assert.equal(inspected.historical, true);
        assert.equal(inspected.sha256, archived.sha256);
        assert.equal(inspected.state.phase, "closed");
        const archive = join(rotating.boardDir, "history", stamp + ".json");
        f.expectFile(archive, archived.sha256);
        archives.set(`${rotating.lead}/${closedSessionAt}`, { tasks: inspected.state.tasks });
        refreshDigest(rotating, localDateIso(f.getClock()));
      }

      const snap = await drain();
      assert.equal(metrics.droppedSignals.totalDropped, metrics.droppedSignals.reconciledSignals);
      assert.equal(metrics.downtime.outageEpisodes, metrics.downtime.recoveredEpisodes);
      const summary = {
        wave,
        profile,
        roles: order.map((team) => team.lead),
        bytes: snap.bytes,
        files: snap.files,
        tempOrphans: snap.tempOrphans,
        cliCalls: f.stats.calls,
        wallMs: Number((process.hrtime.bigint() - startHr) / 1_000_000n),
      };
      waveRecords.push(summary);
      options.onWave?.(summary, { root: f.root, auditStorage: () => f.auditStorage(heads) });
    }

    if (mode === "accelerated") {
      for (let wave = 0; wave < targetWaves; wave++) {
        await executeWave(wave);
      }
    } else {
      const deadlineNs = startHr + BigInt(Math.round(durationSeconds * 1_000_000_000));
      let wave = 0;
      while (wave < maxWaves && process.hrtime.bigint() < deadlineNs) {
        await executeWave(wave++);
        const remainingNs = deadlineNs - process.hrtime.bigint();
        if (remainingNs <= 0n || wave >= maxWaves) break;
        if (intervalMs > 0) {
          const remainingMs = Math.max(0, Math.ceil(Number(remainingNs) / 1_000_000));
          await delay(Math.min(intervalMs, remainingMs), undefined, { signal: options.signal });
        }
      }
    }

    if (waveRecords.length < 1 || fabric.jobs.size < 1) {
      const wallElapsedMs = Number((process.hrtime.bigint() - startHr) / 1_000_000n);
      throw Error(
        `Elapsed duration (${durationSeconds}s) expired after ${wallElapsedMs}ms before completing a full wave (${waveRecords.length} waves, ${fabric.jobs.size} simulated launches)`,
      );
    }

    const finalStorage = await drain();

    metrics.droppedSignals.unreconciledSignals =
      metrics.droppedSignals.totalDropped - metrics.droppedSignals.reconciledSignals;
    assert.equal(metrics.droppedSignals.unreconciledSignals, 0, "Unreconciled dropped signals remain");
    assert.equal(
      metrics.downtime.outageEpisodes,
      metrics.downtime.recoveredEpisodes,
      "Unrecovered outage episode",
    );

    metrics.interventions.total =
      metrics.interventions.ownerDecisions +
      metrics.interventions.crashLockRecoveries +
      metrics.interventions.lostLaunchReconciliations +
      metrics.interventions.missedWakeReconciliations +
      metrics.interventions.cancelRetries +
      metrics.interventions.hostReconnections +
      metrics.interventions.providerDegradationHolds +
      metrics.interventions.clockRolloverDigests +
      metrics.interventions.rebasedProposals;

    const cycles = Math.ceil(waveRecords.length / 4);
    assert.ok(metrics.interventions.total <= cycles * 25, "Intervention budget");
    assert.ok(metrics.droppedSignals.totalDropped <= cycles * 4, "Dropped signal budget");
    assert.ok(metrics.downtime.simulatedTotalMs <= cycles * 110_000, "Simulated outage budget");
    const runnerEndMem = process.memoryUsage();
    const wallMs = Number((process.hrtime.bigint() - startHr) / 1_000_000n);
    const wavesCompleted = waveRecords.length;
    const netByteGrowth = finalStorage.bytes - initialStorage.bytes;

    const report = {
      mode,
      seed,
      wavesCompleted,
      teamsCount: teams.length,
      schedule: waveRecords.map(({ profile, roles }) => ({ profile, roles })),
      simulatedLaunches: fabric.jobs.size,
      liveCalls: 0,
      simulatedClockSpanMs: f.getClock() - initialClockMs,
      wallMs,
      resourceGrowth: {
        initialBytes: initialStorage.bytes,
        peakBytes,
        finalBytes: finalStorage.bytes,
        netByteGrowth,
        meanBytesPerWave: wavesCompleted ? Math.round(netByteGrowth / wavesCompleted) : 0,
        compactionSavedBytes: metrics.compactionSavedBytes,
        initialFiles: initialStorage.files,
        peakFiles,
        finalFiles: finalStorage.files,
        netFileGrowth: finalStorage.files - initialStorage.files,
        tempOrphans: finalStorage.tempOrphans,
        tempOrphanBytes: finalStorage.tempOrphanBytes,
        cliCalls: f.stats.calls,
        cliCpuMicros: f.stats.cpuMicros,
        peakCliKiB: f.stats.peakCliKiB,
        runnerRssStartKiB: Math.round(runnerStartMem.rss / 1024),
        runnerRssEndKiB: Math.round(runnerEndMem.rss / 1024),
        runnerRssDeltaKiB: Math.round((runnerEndMem.rss - runnerStartMem.rss) / 1024),
        runnerHeapDeltaKiB: Math.round((runnerEndMem.heapUsed - runnerStartMem.heapUsed) / 1024),
      },
      droppedSignals: metrics.droppedSignals,
      downtime: metrics.downtime,
      interventions: metrics.interventions,
      invariants: {
        duplicateLaunches: fabric.duplicateLaunches,
        ...invariants,
      },
    };

    assert.deepEqual(report.invariants, {
      duplicateLaunches: 0,
      lostEvidence: 0,
      escapedWrites: 0,
      leakedSeats: 0,
    });
    return report;
  } finally {
    f.cleanup();
  }
}
