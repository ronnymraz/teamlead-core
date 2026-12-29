import assert from "node:assert/strict";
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
  providers: ["codex", "claude"].map((driverKind) => ({
    driverKind,
    providerInstanceId: driverKind + "-test",
    canRunChildTask: true,
    models: [{ id: "m" }],
  })),
};
const [author, reviewer] = catalog.providers.map(({ providerInstanceId }) => ({
  providerInstanceId,
  model: "m",
  options: {},
}));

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
      op,
      ...data,
    });
    function send(...events) {
      const result = run(["event"], events);
      revision = result.revision;
      return result;
    }
    const ready = () => run(["ready", "--stdin"], { catalog, capacity: { freeSlots: 1 } });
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
    proof: "clean",
  });
  a.run(["event"], { ...verdict, reviewerAttempt: first.key }, /fresh independent review/);
  a.send(verdict);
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
