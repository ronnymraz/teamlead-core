import { fileURLToPath } from "node:url";
import { writer } from "./teamlead-v2/sessions.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { start, apply } from "./teamlead-v2/policy.mjs";
import { land, landingRequest, validateLandingApproval } from "./teamlead-v2/landing.mjs";

function git(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: devNull,
        GIT_ALLOW_PROTOCOL: "",
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
}

function record(repo, name, content) {
  writeFileSync(join(repo, name), content);
  git(repo, "add", "--", name);
  git(repo, "commit", "-qm", "fixture");
  return git(repo, "rev-parse", "HEAD");
}

function fixture(t, { path = "code", allowed = "code", diverge, workflow } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "landing test ")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workerRepo = join(dir, "worker");
  const integrationRepo = join(dir, "destination");
  git(dir, "init", "--template=", "-q", "-b", "main", workerRepo);
  const base = record(workerRepo, "code", "original");
  cpSync(workerRepo, integrationRepo, { recursive: true });
  const commit = record(workerRepo, path, "reviewed");
  const expectedHead = diverge ? record(integrationRepo, diverge, "lead") : base;
  const binding = { environment: "host", project: integrationRepo, lead: "owner-thread" };
  const board = start({ ...binding, goal: "land a reviewed change" });
  const catalog = {
    providers: ["codex", "claude", "antigravity"].map((driverKind) => ({
      driverKind,
      providerInstanceId: driverKind,
      canRunChildTask: true,
      models: [{ id: "model", options: [{ id: "reasoningEffort", values: ["high"] }] }],
    })),
  };
  const send = (op, key, fields = {}) =>
    apply(
      board,
      { ...binding, op, key, rev: board.revision, ...fields },
      { catalog, verifyBase: () => {}, destination: () => ({ head: expectedHead, branch: "main" }) },
    );
  send("init", "init");
  const tasks = [
    { id: "W", role: "implementation", deps: [] },
    { id: "R", role: "review", deps: ["W"] },
    { id: "E", role: "evaluation", deps: ["R"] },
  ].map(({ id, role, deps }, i) => ({
    id,
    title: id,
    role,
    deps,
    repository: integrationRepo,
    base,
    branch: "main",
    checks: "test",
    why: "fixture",
    scope: "inspect or change code",
    ...(id === "W" && { writePaths: [allowed] }),
    target: {
      providerInstanceId: catalog.providers[i].providerInstanceId,
      model: "model",
      options: { reasoningEffort: "high" },
    },
  }));
  tasks[0].reviewWorkflow = workflow ?? "teamlead";
  if (tasks[0].reviewWorkflow !== "teamlead") tasks.splice(1);
  send("propose", "plan", { tasks });
  send("approve", "dispatch", { proposal: "plan", reason: "owner approved dispatch" });
  const result = { id: "W", attempt: "W-run", commit };
  const input = {
    ...result,
    workerRepo,
    integrationRepo,
    expectedHead,
    expectedBranch: "main",
    approvalKey: "once",
  };
  for (const { id, target } of tasks) {
    // Exercise landing before the approved review has run.
    if (workflow === "teamlead" && id === "R") break;
    send("reserve", id + "-run", {
      id,
      base,
      target,
      why: "fixture",
      strategy: "test",
      proposal: "plan",
    });
    const session = board.history[0].at;
    send("launch", id + "-launch", { id, attempt: id + "-run", proposal: "plan", session });
    const evaluation = board.tasks[1]?.evaluation;
    send("reconcile", id + "-done", {
      id,
      attempt: id + "-run",
      session,
      source: "wake",
      clientRequestId: board.tasks.find((t) => t.id === id).attempts.at(-1).clientRequestId,
      actualOptions: [
        { id: "reasoningEffort", value: "high" },
        { id: "serviceTier", value: "default" },
      ],
      native: {
        taskId: id + "-task",
        childThreadId: id + "-thread",
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
      },
      commit,
      executedModel: target.model,
      result: id === "E" ? JSON.stringify({
        review: evaluation.review,
        reviewerAttempt: evaluation.reviewerAttempt,
        evidenceDigest: evaluation.evidenceDigest,
        commit,
        priorities: [],
        proof: "Verified the clean review",
      }) : "reviewed",
    });
    if (id === "W") {
      send("check", "tests", { ...result, pass: true, proof: "tested" });
      send("accept", "local", { ...result, reason: "ready for review" });
    } else if (id === "R") {
      send("review", "reviewed", {
        ...result,
        reviewerAttempt: "R-run",
        reviewer: "R-thread",
        proof: "verified",
        findings: [],
        reject: false,
        reviewEvidence: { version: 1, verdict: "approve", items: [], checksNotRun: [] },
      });
      assert.throws(() => landingRequest(board, input), /Await independent evaluation/);
    }
  }
  if (diverge) {
    assert.throws(() => landingRequest(board, input), /Recheck/);
    send("increment", "rechecked", {
      ...result, session: board.history[0].at, status: "rechecked",
      proposal: board.proposal.key, proposalDigest: board.proposal.digest,
      expectedHead, expectedBranch: "main", proof: "checked changed destination",
    });
  }
  const decision = {
    ...landingRequest(board, input),
    key: "once",
    reason: "Owner authorized this one local landing",
  };
  function approve() {
    validateLandingApproval(board, decision);
    apply(board, decision);
  }
  const run = (patch) => land(structuredClone(board), { ...input, ...patch });
  return {
    board,
    decision,
    input,
    approve,
    run,
    workerRepo,
    integrationRepo,
    head: () => git(integrationRepo, "rev-parse", "HEAD"),
  };
}

test("explicit one-shot decision fast-forwards a separate checkout and recovers a lost reply", (t) => {
  const { approve, run, head, input, integrationRepo, board } = fixture(t);
  assert.throws(() => run({ approvalKey: board.history.at(-1).key }), /approval/);
  assert.equal(head(), input.expectedHead);
  approve();
  assert.equal(run().outcome, "landed");
  assert.equal(head(), input.commit);
  assert.equal(readFileSync(join(integrationRepo, "code"), "utf8"), "reviewed");
  const history = git(integrationRepo, "reflog", "show", "main");
  const replay = run();
  assert.equal(replay.outcome, "landed");
  assert.equal(replay.replay, true);
  assert.equal(git(integrationRepo, "reflog", "show", "main"), history);
  writeFileSync(join(integrationRepo, "code"), "later edit");
  assert.equal(run().outcome, "unknown");
  assert.equal(readFileSync(join(integrationRepo, "code"), "utf8"), "later edit");
  git(integrationRepo, "update-ref", "refs/heads/main", input.expectedHead, input.commit);
  assert.equal(run().outcome, "unknown");
  assert.equal(head(), input.expectedHead);
});

test("proposal, session, revision, result, checks and independent review must still match", (t) => {
  const { approve, run, input, decision, board, head } = fixture(t);
  for (const patch of [
    { session: "other" },
    { project: "other" },
    { rev: -1 },
    { reason: "" },
    { proposal: "other" },
    { check: "other" },
    { review: "other" },
    { op: "approve" },
    { push: true },
  ])
    assert.throws(() => validateLandingApproval(board, { ...decision, ...patch }));
  approve();
  for (const patch of [
    { approvalKey: "dispatch" },
    { commit: input.expectedHead },
    { attempt: "other" },
    { integrationRepo: input.workerRepo },
    { workerRepo: input.integrationRepo },
    { expectedBranch: "other" },
    { expectedHead: "a".repeat(40) },
    { transfer: true },
  ])
    assert.throws(() => run(patch));
  for (const change of [
    (b) => (b.phase = "halt"),
    (b) => b.revision++,
    (b) => (b.proposal.status = "pending"),
    (b) => (b.proposal.tasks[0].writePaths = ["."]),
    (b) => (b.tasks[0].checks[0].pass = false),
    (b) => (b.tasks[0].attempts[0].executedModel = "other"),
    (b) => (b.tasks[0].attempts[0].actualOptions[0].value = "low"),
    (b) => (b.tasks[1].attempts[0].actualOptions = []),
    (b) => (b.tasks[0].attempts[0].actualOptions[1].id = "reasoningEffort"),
    (b) => (b.tasks[0].reviews[0].commit = input.expectedHead),
    (b) => (b.tasks[1].attempts[0].driverKind = "codex"),
    (b) => (b.tasks[1].attempts[0].resultRev = b.revision),
    (b) => (b.tasks[2].attempts[0].result = "{}"),
    (b) => (b.tasks[0].evaluations = []),
  ]) {
    const copy = structuredClone(board);
    change(copy);
    assert.throws(() => land(copy, input));
  }
  assert.equal(head(), input.expectedHead);
});

test("stale branch, dirty checkout, shallow history and changed destination block before landing", (t) => {
  const { approve, run, input, workerRepo, integrationRepo, head } = fixture(t);
  approve();
  git(integrationRepo, "switch", "-qc", "other");
  assert.throws(() => run(), /branch changed/);
  git(integrationRepo, "switch", "-q", "main");
  for (const repo of [integrationRepo, workerRepo]) {
    const shallow = join(repo, ".git", "shallow");
    writeFileSync(shallow, input.expectedHead + "\n");
    assert.throws(() => run(), /complete history/);
    rmSync(shallow);
  }
  writeFileSync(join(integrationRepo, "code"), "user edit");
  assert.throws(() => run(), /Dirty/);
  assert.equal(readFileSync(join(integrationRepo, "code"), "utf8"), "user edit");
  assert.equal(head(), input.expectedHead);
  const changed = record(integrationRepo, "code", "user edit");
  assert.throws(() => run(), /HEAD changed/);
  assert.equal(head(), changed);
});

test("conflict, divergent clean merge and out-of-scope changes cannot inherit a worker verdict", (t) => {
  for (const [options, message] of [
    [{ diverge: "code" }, /conflict/],
    [{ diverge: "extra" }, /destination commit/],
    [{ path: "unexpected" }, /write paths/],
  ]) {
    const { approve, run, head, input } = fixture(t, options);
    approve();
    assert.throws(() => run(), message);
    assert.equal(head(), input.expectedHead);
  }
});

test("ignored destination file survives a landing attempt", (t) => {
  const { approve, run, integrationRepo } = fixture(t, { path: "cache", allowed: "." });
  approve();
  mkdirSync(join(integrationRepo, ".git", "info"), { recursive: true });
  writeFileSync(join(integrationRepo, ".git", "info", "exclude"), "cache\n", { flag: "a" });
  writeFileSync(join(integrationRepo, "cache"), "mine");
  assert.throws(() => run(), /ignored/);
  assert.equal(readFileSync(join(integrationRepo, "cache"), "utf8"), "mine");
});

test("interruption after index update preserves unknown outcome, local edits and the original branch", (t) => {
  const { approve, run, input, head, integrationRepo } = fixture(t);
  approve();
  const lock = join(integrationRepo, ".git", "refs", "heads", "main.lock");
  writeFileSync(lock, "owned elsewhere");
  assert.throws(() => run(), /pending Git operation/);
  assert.equal(readFileSync(join(integrationRepo, "code"), "utf8"), "original");
  rmSync(lock);
  const spawn = childProcess.spawnSync;
  const hook = t.mock.method(childProcess, "spawnSync", (command, args, options) => {
    if (args.includes("update-ref")) writeFileSync(lock, "interrupted", { flag: "wx" });
    return spawn(command, args, options);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(run().outcome, "unknown");
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(join(integrationRepo, "code"), "utf8"), "reviewed");
  assert.equal(existsSync(lock), true);
  rmSync(lock);
  writeFileSync(join(integrationRepo, "code"), "manual edit");
  assert.equal(run().outcome, "unknown");
  assert.equal(readFileSync(join(integrationRepo, "code"), "utf8"), "manual edit");
  assert.equal(head(), input.expectedHead);
});

test("new ignored files created while importing the pack survive", (t) => {
  const { approve, run, input, integrationRepo, head } = fixture(t, {
    path: "cache",
    allowed: ".",
  });
  approve();
  const file = join(integrationRepo, "cache");
  mkdirSync(join(integrationRepo, ".git", "info"), { recursive: true });
  writeFileSync(join(integrationRepo, ".git", "info", "exclude"), "cache\n", { flag: "a" });
  const spawn = childProcess.spawnSync;
  const hook = t.mock.method(childProcess, "spawnSync", (command, args, options) => {
    const result = spawn(command, args, options);
    if (args.includes("unpack-objects")) writeFileSync(file, "mine", { flag: "wx" });
    return result;
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => run(), /ignored/);
    assert.equal(readFileSync(file, "utf8"), "mine");
    assert.equal(head(), input.expectedHead);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a concurrent ref update after checkout cannot be overwritten or retried", (t) => {
  const { approve, run, input, integrationRepo, head } = fixture(t);
  const tree = git(integrationRepo, "rev-parse", "HEAD^{tree}");
  const concurrent = git(
    integrationRepo,
    "commit-tree",
    tree,
    "-p",
    input.expectedHead,
    "-m",
    "concurrent",
  );
  approve();
  const spawn = childProcess.spawnSync;
  const hook = t.mock.method(childProcess, "spawnSync", (command, args, options) => {
    if (args.includes("update-ref"))
      git(integrationRepo, "update-ref", "refs/heads/main", concurrent, input.expectedHead);
    return spawn(command, args, options);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(run().outcome, "unknown");
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(head(), concurrent);
  assert.equal(run().outcome, "unknown");
  assert.equal(head(), concurrent);
});

test("the CLI binds a single landing decision to the owning lead and exact review", (t) => {
  const { board, input, head, integrationRepo } = fixture(t);
  writer(integrationRepo, board, {}).save(board, "fixture");
  const cli = (op, data, lead = board.lead) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [fileURLToPath(new URL("./teamlead-v2/tl.mjs", import.meta.url)), op],
        {
          cwd: integrationRepo,
          env: { PATH: process.env.PATH, T3CODE_THREAD_ID: lead },
          input: JSON.stringify(data),
          encoding: "utf8",
          stdio: "pipe",
        },
      ),
    );
  const { approvalKey, ...ask } = input;
  const request = cli("landing-request", ask);
  assert.throws(() => cli("landing-request", ask, "other"));
  assert.throws(() => cli("land", input), /approval/);
  const approval = { ...request, key: approvalKey, reason: "owner confirmed" };
  assert.throws(() => cli("event", { ...approval, review: "other" }), /decision/);
  assert.throws(() => cli("event", [approval, approval]), /separately/);
  assert.equal(head(), input.expectedHead);
  cli("event", approval);
  assert.equal(cli("land", input).outcome, "landed");
  assert.equal(cli("land", input).replay, true);
  assert.equal(head(), input.commit);
});

test("project workflow requires exact landing consent without manufacturing a verdict", (t) => {
  const f = fixture(t, { workflow: "project" });
  assert.equal(f.decision.review, null);
  assert.equal(f.decision.reviewWorkflow, "project");
  assert.throws(() => f.run(), /approval/);
  assert.throws(() => validateLandingApproval(f.board, { ...f.decision, reviewWorkflow: "teamlead" }));
  assert.equal(f.head(), f.input.expectedHead);
  f.approve();
  assert.equal(f.run().outcome, "landed");
  assert.equal(f.head(), f.input.commit);
});

test("PR and independent workflows cannot use a project-only fast-forward", (t) => {
  assert.throws(() => fixture(t, { workflow: "pull-request" }), /pull request workflow/);
  assert.throws(() => fixture(t, { workflow: "teamlead" }), /clean review/);
});

test("an independent result also needs a recheck after the destination moves", (t) => {
  const { board, input } = fixture(t, { workflow: "project" });
  assert.throws(() => landingRequest(board, { ...input, expectedHead: "f".repeat(40) }), /Recheck/);
});
