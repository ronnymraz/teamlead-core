import assert from "node:assert/strict";
import { clearCapacity } from "./simulated-capacity.mjs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { hostStatus, updateHost } from "./teamlead-v2/claims.mjs";

const cli = fileURLToPath(new URL("./teamlead-v2/tl.mjs", import.meta.url));
const env = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: devNull,
  GIT_ALLOW_PROTOCOL: "",
};
const catalog = {
  providers: ["codex", "claude", "antigravity"].map((driverKind) => ({
    driverKind,
    providerInstanceId: driverKind + "-test",
    canRunChildTask: true,
    models: [{ id: "m" }],
  })),
};
const [author, reviewer, evaluator] = catalog.providers.map(({ providerInstanceId }) => ({
  providerInstanceId,
  model: "m",
  options: {},
}));

function evaluateApproval(team, reviewerId, id) {
  const state = team.run(["show"]);
  const pending = state.tasks.find((t) => t.id === reviewerId).evaluation;
  assert.equal(pending.status, "pending");
  const { commit, review, reviewerAttempt, evidenceDigest } = pending;
  const proposal = state.proposal.key;
  const base = state.tasks.find((t) => t.id === id).assignment.base;
  const reserve = team.event("reserve", {
    id, proposal, catalog, base, target: evaluator, strategy: "inspect exact report", why: "independent",
  });
  team.send(reserve);
  const attempt = reserve.key;
  const { clientRequestId } = team.send(team.event("launch", { id, attempt, proposal, catalog }));
  team.send(team.event("reconcile", {
    id, attempt, commit, source: "wake", clientRequestId, executedModel: evaluator.model,
    native: { taskId: "assessment-" + id, childThreadId: "independent-" + id,
      childRunId: "run-" + id, status: "completed", workState: "result_available", hasPendingChildRuns: false },
    result: JSON.stringify({ commit, review, reviewerAttempt, evidenceDigest, priorities: [],
      proof: "Verified the exact clean report and controls" }),
  }));
  assert.equal(team.run(["show"]).tasks.find((t) => t.id === reviewerId).evaluation.status, "complete");
}

// Stop immediately before atomic publication, then exit after the real rename,
// losing both the CLI reply and lock cleanup. Pipe EOF releases the writer.
const barrier = `
  import fs from "node:fs";
  import { basename } from "node:path";
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (!["board.json", "MEMORY.md"].includes(basename(to))) return rename(from, to);
    fs.writeSync(1, "!");
    fs.readFileSync(3);
    rename(from, to);
    process.exit(77);
  };
`;

async function interrupt(options, args, input, contend) {
  const preload = "data:text/javascript," + encodeURIComponent(barrier);
  const child = spawn(process.execPath, ["--import", preload, cli, ...args], {
    ...options,
    stdio: ["pipe", "pipe", "inherit", "pipe"],
  });
  const closed = once(child, "close");
  child.stdin.end(input);
  try {
    const [signal] = await Promise.race([once(child.stdout, "data"), closed]);
    assert.equal(String(signal), "!");
    contend();
  } finally {
    child.stdio[3].end();
    const [code] = await closed;
    assert.equal(code, 77);
  }
}

function git(cwd, ...args) {
  const identity = ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid"];
  return execFileSync("git", [...identity, ...args], { cwd, env, encoding: "utf8" }).trim();
}

async function cycle(t, reverse) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tl concurrency ")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const workerRepo = join(root, "worker");
  git(root, "init", "--template=", "-q", "-b", "main", project);
  git(project, "commit", "--allow-empty", "-qm", "base");
  const base = git(project, "rev-parse", "HEAD");
  cpSync(project, workerRepo, { recursive: true });

  function team(lead, path, external) {
    const options = { cwd: project, env: { ...env, T3CODE_THREAD_ID: lead } };
    function run(args, input, rejection) {
      const { status, stdout, stderr, error } = spawnSync(process.execPath, [cli, ...args], {
        ...options,
        input: typeof input === "string" ? input : JSON.stringify(input),
        encoding: "utf8",
      });
      assert.ifError(error);
      assert.equal(status, rejection ? 1 : 0, [lead, ...args, stderr, stdout].join(" "));
      if (rejection) return assert.match(stderr, rejection);
      return args[0] === "recover" ? stdout : JSON.parse(stdout);
    }
    let revision = 0,
      session;
    const event = (op, data, rev = revision) => ({
      environment: "local",
      project,
      lead,
      session,
      rev,
      key: op + rev,
      ...(["reserve", "launch"].includes(op) && { capacity: clearCapacity(catalog) }),
      op,
      ...data,
    });
    function send(...events) {
      const result = run(["event"], events);
      revision = result.revision;
      return result;
    }
    const ready = () => run(["ready", "--stdin"], { catalog, capacity: { ...clearCapacity(catalog), freeSlots: 1 } });
    const common = {
      repository: project,
      branch: "main",
      base,
      scope: path,
      checks: "diff",
      why: "fit",
    };
    const tasks = [
      {
        ...common,
        id: "W",
        title: "Edit",
        target: author,
        role: "implementation",
        writePaths: [path],
      },
      { ...common, id: "R", title: "Inspect", target: reviewer, role: "review", deps: ["W"] },
      { ...common, id: "E", title: "Evaluate", target: evaluator, role: "evaluation", deps: ["R"] },
    ];
    const plan = event("propose", { catalog, tasks }, 1);
    send(event("init", { goal: lead }), plan, event("budget", { external }, 2));
    const board = run(["show"]);
    session = board.history[0].at;
    const proposal = plan.key;
    const approval = event("approve", {
      proposal,
      proposalDigest: board.proposal.digest,
      reason: "owner",
    });
    const reserve = (id = "W") =>
      event("reserve", {
        proposal,
        id,
        base,
        catalog,
        target: id === "W" ? author : reviewer,
        strategy: "first",
        why: "fit",
      });
    return { options, run, send, event, ready, approval, reserve };
  }

  const teams = [team("left", "src", 3), team("right", "src/file", 4)];
  const [a, b] = reverse ? teams.reverse() : teams;
  a.send(a.approval);
  b.run(
    ["event"],
    { ...b.approval, proposalDigest: a.approval.proposalDigest },
    /contents changed/,
  );
  assert.deepEqual(b.ready().ready, []);
  b.send(b.approval);
  b.send(b.event("pause", { reason: "owner" }));
  assert.match(b.run(["recover"]), /Phase pause/);
  b.run(["event"], b.reserve(), /suspended/);
  assert.deepEqual(a.ready().ready, ["W"]);
  b.send(b.event("resume", { reason: "owner" }));
  for (const team of teams) {
    const report = team.ready();
    assert.equal(report.seats.free, 1);
    assert.deepEqual(report.ready, ["W"]);
  }

  const scheduler = { root: project, common: join(project, ".git") };
  const link = { environment: "local", host: "simulated" };
  const connected = updateHost(scheduler, {
    ...link,
    link: { environmentId: link.host, epoch: null, status: "reachable" },
    epoch: null,
    connected: true,
    attempts: [],
  });
  const disconnect = () => updateHost(scheduler, { ...connected, connected: false });
  const first = { ...a.reserve(), ticket: a.ready().tickets.W },
    other = b.reserve();
  await interrupt(a.options, ["event"], JSON.stringify(first), () => {
    b.run(["event"], other, /Writer busy/);
    assert.throws(disconnect, /Writer busy/);
  });
  assert.equal(hostStatus(scheduler, link).epoch, connected.epoch);
  disconnect();
  assert.throws(disconnect, /Stale host epoch/);
  assert.equal(hostStatus(scheduler, link).connected, false);
  assert.match(a.run(["recover"]), /Reconcile saved reservations/);
  assert.equal(a.run(["handoff"]).reconcile[0].attempt, first.key);
  assert.equal(b.ready().seats.occupied, 10);
  b.run(["event"], other, /project slot/);
  assert.equal(a.send(first).revision, first.rev + 1);
  const work = { id: "W", attempt: first.key };
  const {clientRequestId} = a.send(a.event("launch", { ...work, proposal:first.proposal,catalog }));
  assert.equal(a.run(["handoff"]).reconcile[0].recordedState, "unknown");
  a.run(["event"], { ...a.reserve(), ...work }, /Unresolved attempt/);
  a.send(a.event("budget", { external: 1 }));
  b.run(["event"], other, /Overlapping write paths/);
  assert.deepEqual(b.run(["show"]).tasks[0].attempts, []);

  const note = ["memory", "write", "MEMORY.md"];
  const initial = a.run([...note, "new"], "base");
  const edit = [...note, initial.revision];
  await interrupt(b.options, edit, "peer", () => a.run(edit, "mine", /Writer busy/));
  a.run(edit, "mine", /Conflict: edited since read/);
  const latest = a.run(["memory", "read"]);
  assert.equal(latest.content, "peer");
  const backup = join(project, ".git", "teamlead-v2-backups", initial.revision + ".md");
  assert.equal(readFileSync(backup, "utf8"), "base");
  const merged = a.run([...note, latest.revision], latest.content + "+mine");
  assert.equal(readFileSync(merged.backup, "utf8"), "peer");
  assert.equal(b.run(["memory", "read"]).content, "peer+mine");

  const launch = a.event("observe", {
    ...work,clientRequestId,
    state: "running",
    taskId: "worker",
    childThreadId: "author",
  });
  a.send(launch);
  assert.equal(a.send(launch).revision, launch.rev + 1);
  const attempts = a.run(["show"]).tasks[0].attempts;
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].taskId, launch.taskId);

  mkdirSync(join(workerRepo, "src"));
  writeFileSync(join(workerRepo, "src", "file"), "change\n");
  git(workerRepo, "add", "src/file");
  git(workerRepo, "commit", "-qm", "worker");
  const commit = git(workerRepo, "rev-parse", "HEAD");
  git(workerRepo, "diff", "--check", base, commit);
  const result = { ...work, commit };
  const completed = { source:"wake", commit, result: "inspected" };
  const terminal = { status:"completed",workState:"result_available",hasPendingChildRuns:false };
  a.send(a.event("reconcile", { ...completed, ...work,native:{...terminal,taskId:launch.taskId,childThreadId:launch.childThreadId} }));
  assert.deepEqual(b.ready().ready, ["W"]);
  a.send(a.event("check", { ...result, pass: true, proof: "git diff --check" }));
  a.send(a.event("accept", { ...result, reason: "checked" }));
  const input = {
    ...result,
    workerRepo,
    integrationRepo: project,
    expectedHead: base,
    expectedBranch: "main",
  };
  assert.equal(a.run(["integration", "W"]).action, "review");
  a.run(["preflight"], input, /clean review/);
  const review = a.reserve("R");
  a.send(review);
  const claimed = a.send(a.event("launch",{id:"R",attempt:review.key,proposal:review.proposal,catalog}));
  a.send(
    a.event("reconcile", {
      ...completed,clientRequestId:claimed.clientRequestId,
      id: "R",
      attempt: review.key,
      native:{...terminal,taskId: "review",childThreadId: "reader"},
    }),
  );
  const verdict = a.event("review", {
    ...result,
    reviewer: "reader",
    reviewerAttempt: review.key,
    findings: [],
    reject: false,
    reviewEvidence: { version: 1, verdict: "approve", items: [], checksNotRun: [] },
    proof: "clean",
  });
  a.run(["event"], { ...verdict, reviewerAttempt: first.key }, /fresh independent review/);
  a.send(verdict);
  evaluateApproval(a, "R", "E");
  assert.equal(a.run(["integration", "W"]).action, "preflight");
  a.run(["preflight"], { ...input, commit: base }, /Stale worker result/);
  assert.equal(a.run(["preflight"], input).mode, "merge");
  assert.equal(git(project, "rev-parse", "HEAD"), base);
}

const cycles = Number(process.env.TEAMLEAD_STRESS_CYCLES ?? 1);
assert.ok(Number.isSafeInteger(cycles) && cycles > 0, "Expected positive TEAMLEAD_STRESS_CYCLES");
for (let i = 0; i < cycles; i++)
  test("contending leads survive interrupted CLI writes and exact review " + (i + 1), (t) =>
    cycle(t, i % 2),
  );

test("three simultaneous leads survive dead-lock crash, scoped landing rebase and session archival", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tl concurrency multi ")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const workerRepo = join(root, "worker");
  git(root, "init", "--template=", "-q", "-b", "main", project);
  mkdirSync(join(project, "src", "left"), { recursive: true });
  mkdirSync(join(project, "src", "right"), { recursive: true });
  writeFileSync(join(project, "src", "left", "init.txt"), "base\n");
  git(project, "add", "src");
  git(project, "commit", "-qm", "base");
  const base = git(project, "rev-parse", "HEAD");
  cpSync(project, workerRepo, { recursive: true });

  const preRenameCrash = `
    import fs from "node:fs";
    import { basename } from "node:path";
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (basename(to) === "board.json") process.exit(78);
      return rename(from, to);
    };
  `;

  function makeLead(lead, writePath) {
    const options = { cwd: project, env: { ...env, T3CODE_THREAD_ID: lead } };
    function run(args, input, rejection, extraArgv = []) {
      const { status, stdout, stderr, error } = spawnSync(
        process.execPath,
        [...extraArgv, cli, ...args],
        {
          ...options,
          input: input === undefined ? "" : typeof input === "string" ? input : JSON.stringify(input),
          encoding: "utf8",
        },
      );
      assert.ifError(error);
      if (rejection === 78) return assert.equal(status, 78, stderr);
      assert.equal(status, rejection ? 1 : 0, [lead, ...args, stderr, stdout].join(" "));
      if (rejection) return assert.match(stderr, rejection);
      return args[0] === "recover" ? stdout : JSON.parse(stdout);
    }
    let revision = 0;
    let session;
    const event = (op, data = {}, rev = revision) => ({
      environment: "local",
      project,
      lead,
      ...(session ? { session } : {}),
      rev,
      key: `${lead}-${op}-${rev}-${data.id ?? ""}`,
      op,
      ...data,
    });
    const send = (...events) => {
      const out = run(["event"], events);
      revision = out.revision;
      return out;
    };
    const tasksFor = (baseSha, suffix = "") => [
      {
        id: "W" + suffix,
        title: "Edit " + writePath,
        role: "implementation",
        scope: writePath,
        checks: "diff",
        repository: project,
        branch: "main",
        base: baseSha,
        writePaths: [writePath],
        target: author,
        why: "fit",
      },
      {
        id: "R" + suffix,
        title: "Inspect " + writePath,
        role: "review",
        deps: ["W" + suffix],
        scope: writePath,
        checks: "diff",
        repository: project,
        branch: "main",
        base: baseSha,
        target: reviewer,
        why: "independent",
      },
      {
        id: "E" + suffix, title: "Evaluate " + writePath, role: "evaluation",
        deps: ["R" + suffix], scope: writePath, checks: "report", repository: project,
        branch: "main", base: baseSha, target: evaluator, why: "independent",
      },
    ];
    send(event("init", { goal: lead }));
    session = run(["show"]).history[0].at;
    const prop = event("propose", { catalog, tasks: tasksFor(base) });
    send(prop);
    send(event("approve", { proposal: prop.key, proposalDigest: run(["show"]).proposal.digest, reason: "go" }));
    return {
      lead,
      run,
      event,
      send,
      tasksFor,
      proposal: prop.key,
      get session() {
        return session;
      },
      setSession(s, rev) {
        session = s;
        revision = rev;
      },
    };
  }

  const left = makeLead("left", "src/left");
  const right = makeLead("right", "src/right");
  const third = makeLead("third", "docs");

  // Crash third BEFORE board.json rename while holding .git/teamlead-v2.lock!
  const crashPreload = "data:text/javascript," + encodeURIComponent(preRenameCrash);
  const thirdNote = third.event("note", { reason: "crash-before-rename" });
  third.run(["event"], thirdNote, 78, ["--import", crashPreload]);
  assert.equal(
    readFileSync(join(project, ".git", "teamlead-v2.lock", readdirOrFail()), "utf8").length > 0,
    true,
  );
  function readdirOrFail() {
    const entries = spawnSync(
      process.execPath,
      ["-e", `import fs from "node:fs"; process.stdout.write(fs.readdirSync(${JSON.stringify(join(project, ".git", "teamlead-v2.lock"))})[0] ?? "")`],
      { encoding: "utf8" },
    ).stdout;
    assert.ok(entries.length > 0, "Expected dead lock marker");
    return entries;
  }
  // Contending peer left automatically reaps the dead PID lock and commits its reservation!
  const resW = left.event("reserve", {
    proposal: left.proposal,
    id: "W",
    base,
    catalog,
    target: author,
    strategy: "s1",
    why: "fit",
  });
  left.send(resW);
  third.send(thirdNote);

  const { clientRequestId: reqW } = left.send(
    left.event("launch", { id: "W", attempt: resW.key, proposal: left.proposal, catalog }),
  );

  // Worker first commits an out-of-scope file in src/right; land must reject it!
  writeFileSync(join(workerRepo, "src", "right", "escape.txt"), "bad\n");
  git(workerRepo, "add", "src/right/escape.txt");
  git(workerRepo, "commit", "-qm", "escaped");
  const badSha = git(workerRepo, "rev-parse", "HEAD");
  const terminal = { status: "completed", workState: "result_available", hasPendingChildRuns: false };
  left.send(
    left.event("reconcile", {
      id: "W",
      attempt: resW.key,
      source: "wake",
      clientRequestId: reqW,
      commit: badSha,
      result: "escaped",
      native: { ...terminal, taskId: "tW", childThreadId: "cW" },
    }),
  );
  left.send(left.event("check", { id: "W", attempt: resW.key, commit: badSha, pass: true, proof: "provisional" }));
  left.send(left.event("accept", { id: "W", attempt: resW.key, commit: badSha, reason: "stage" }));
  const resR1 = left.event("reserve", {
    proposal: left.proposal,
    id: "R",
    base,
    catalog,
    target: reviewer,
    strategy: "r1",
    why: "fit",
  });
  left.send(resR1);
  const { clientRequestId: reqR1 } = left.send(
    left.event("launch", { id: "R", attempt: resR1.key, proposal: left.proposal, catalog }),
  );
  left.send(
    left.event("reconcile", {
      id: "R",
      attempt: resR1.key,
      source: "wake",
      clientRequestId: reqR1,
      commit: badSha,
      result: "provisional",
      native: { ...terminal, taskId: "tR1", childThreadId: "cR1" },
    }),
  );
  left.send(
    left.event("review", {
      id: "W",
      attempt: resW.key,
      commit: badSha,
      reviewer: "cR1",
      reviewerAttempt: resR1.key,
      findings: [],
      reject: false,
      reviewEvidence: { version: 1, verdict: "approve", items: [], checksNotRun: [] },
      proof: "provisional",
    }),
  );
  evaluateApproval(left, "R", "E");
  const badInput = {
    id: "W",
    attempt: resW.key,
    commit: badSha,
    workerRepo,
    integrationRepo: project,
    expectedHead: base,
    expectedBranch: "main",
  };
  const badReq = left.run(["landing-request"], badInput);
  left.send({ ...badReq, key: "ap-bad", reason: "test scope" });
  left.run(["land"], { ...badInput, approvalKey: "ap-bad" }, /Change outside approved write paths/);
  assert.equal(git(project, "rev-parse", "HEAD"), base);

  // Clean in-scope commit lands fast-forward and replays idempotently.
  git(workerRepo, "reset", "--hard", base);
  writeFileSync(join(workerRepo, "src", "left", "ok.txt"), "clean\n");
  git(workerRepo, "add", "src/left/ok.txt");
  git(workerRepo, "commit", "-qm", "clean");
  const cleanSha = git(workerRepo, "rev-parse", "HEAD");
  left.send(left.event("change", { id: "W", attempt: resW.key, commit: cleanSha }));
  left.send(left.event("check", { id: "W", attempt: resW.key, commit: cleanSha, pass: true, proof: "scoped" }));
  left.send(left.event("accept", { id: "W", attempt: resW.key, commit: cleanSha, reason: "scoped" }));
  const prop2 = left.event("propose", {
    catalog,
    tasks: [...left.tasksFor(base), ...left.tasksFor(base, "2").slice(1)],
  });
  prop2.tasks[3].deps = ["W"];
  left.send(prop2);
  left.send(left.event("approve", { proposal: prop2.key, proposalDigest: left.run(["show"]).proposal.digest, reason: "re-review" }));
  const resR2 = left.event("reserve", {
    proposal: prop2.key,
    id: "R2",
    base,
    catalog,
    target: reviewer,
    strategy: "r2",
    why: "fit",
  });
  left.send(resR2);
  const { clientRequestId: reqR2 } = left.send(
    left.event("launch", { id: "R2", attempt: resR2.key, proposal: prop2.key, catalog }),
  );
  left.send(
    left.event("reconcile", {
      id: "R2",
      attempt: resR2.key,
      source: "wake",
      clientRequestId: reqR2,
      commit: cleanSha,
      result: "clean",
      native: { ...terminal, taskId: "tR2", childThreadId: "cR2" },
    }),
  );
  left.send(
    left.event("review", {
      id: "W",
      attempt: resW.key,
      commit: cleanSha,
      reviewer: "cR2",
      reviewerAttempt: resR2.key,
      findings: [],
      reject: false,
      reviewEvidence: { version: 1, verdict: "approve", items: [], checksNotRun: [] },
      proof: "clean",
    }),
  );
  evaluateApproval(left, "R2", "E2");
  const cleanInput = { ...badInput, commit: cleanSha };
  const cleanReq = left.run(["landing-request"], cleanInput);
  left.send({ ...cleanReq, key: "ap-clean", reason: "owner approved" });
  assert.equal(left.run(["land"], { ...cleanInput, approvalKey: "ap-clean" }).outcome, "landed");
  assert.equal(left.run(["land"], { ...cleanInput, approvalKey: "ap-clean" }).replay, true);
  assert.equal(git(project, "rev-parse", "HEAD"), cleanSha);

  // Simultaneous peer right sees changed checkout until re-proposed on cleanSha.
  right.run(
    ["event"],
    right.event("reserve", {
      proposal: right.proposal,
      id: "W",
      base,
      catalog,
      target: author,
      strategy: "s1",
      why: "fit",
    }),
    /Dispatch checkout changed/,
  );
  const rebased = right.event("propose", { catalog, tasks: right.tasksFor(cleanSha, "new") });
  right.send(rebased);
  right.send(right.event("approve", { proposal: rebased.key, proposalDigest: right.run(["show"]).proposal.digest, reason: "rebased" }));
  assert.deepEqual(right.run(["ready", "--stdin"], { catalog }).ready, ["Wnew"]);

  // Close & archive third while compacting & restoring right; verify zero leaked seats.
  const sessions = third.run(["sessions"]);
  const thirdId = sessions.find((s) => s.lead === "third").id;
  const rightId = sessions.find((s) => s.lead === "right").id;
  const oldSession = third.session;
  third.send(third.event("close", { reason: "done" }));
  const closedRev = third.run(["show"]).revision;
  const arch = third.run(["retention", "archive"], { id: thirdId, session: oldSession, revision: closedRev });
  const rightRef = { id: rightId, session: right.session, revision: right.run(["show"]).revision };
  assert.ok(right.run(["retention", "compact"], rightRef).outputBytes > 0);
  right.run(["retention", "restore"], rightRef);
  assert.equal(third.run(["retention", "inspect"], { id: thirdId, session: oldSession, revision: closedRev }).sha256, arch.sha256);

  for (const activeLead of [left, right]) {
    assert.deepEqual(activeLead.run(["handoff"]).reconcile, []);
    const r = activeLead.run(["ready", "--stdin"], { catalog });
    assert.equal(r.seats.local, 1);
    assert.equal(r.seats.occupied, 1);
  }
});
