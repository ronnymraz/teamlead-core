import { execFileSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { apply, start } from "./teamlead-v2/policy.mjs";
import { captureDelivery } from "./teamlead-v2/delivery.mjs";
import { git } from "./teamlead-v2/integration.mjs";
import { memory, locked } from "./teamlead-v2/files.mjs";
import { writer, selectBoard } from "./teamlead-v2/sessions.mjs";
import { sessionReport } from "./teamlead-v2/reports.mjs";
import {
  retirement,
  retirementAudit,
  retirementRequest,
  approveRetirement,
  verifyRetirementMemory,
} from "./teamlead-v2/retirement.mjs";

function fixture(t, paired = false) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "retirement ")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkouts = (paired ? ["api", "ui"] : ["api"]).map((name) => {
    const primary = join(dir, name);
    const worker = join(dir, "workspace", name);
    git(dir, ["init", "--template=", "-qb", "main", primary]);
    writeFileSync(join(primary, "code"), "accepted");
    git(primary, ["add", "--", "code"]);
    git(primary, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "test",
    ]);
    git(primary, ["worktree", "add", "-qb", "worker", worker]);
    const head = git(worker, ["rev-parse", "HEAD"]);
    return { primary, worker, branch: "worker", head, finalHead: head, finalBranch: "main" };
  });
  const [{ primary: root, worker, head: commit }] = checkouts;
  const project = { root, common: join(root, ".git") };
  const binding = { environment: "local", project: root, lead: "owner" };
  const board = start({ ...binding, goal: "test retirement" });
  const catalog = {
    providers: [
      {
        driverKind: "codex",
        providerInstanceId: "provider",
        canRunChildTask: true,
        models: [{ id: "model" }],
      },
    ],
  };
  const target = { providerInstanceId: "provider", model: "model", options: {} };
  const send = (op, fields = {}) =>
    apply(
      board,
      { ...binding, op, key: op, rev: board.revision, ...fields },
      { catalog, verifyBase() {}, captureDelivery },
    );
  send("init");
  const session = board.history[0].at;
  const result = { id: "W", attempt: "reserve", commit };
  send("propose", {
    tasks: [
      {
        id: "W",
        title: "Test",
        scope: "code",
        checks: "test",
        deps: [],
        role: "implementation",
        repository: root,
        branch: "main",
        base: commit,
        target,
        reviewWorkflow: "project",
        why: "test",
      },
    ],
  });
  send("approve", { proposal: "propose", reason: "approved" });
  send("reserve", {
    id: "W",
    target,
    base: commit,
    proposal: "propose",
    strategy: "test",
    why: "test",
  });
  send("launch", { session, id: "W", attempt: "reserve", proposal: "propose" });
  send("reconcile", {
    session,
    ...result,
    source: "wake",
    result: "accepted",
    branch: "worker",
    clientRequestId: board.tasks[0].attempts[0].clientRequestId,
    native: {
      taskId: "task",
      childThreadId: "child",
      childRunId: "run",
      status: "completed",
      workState: "result_available",
      hasPendingChildRuns: false,
      hasPendingQuestion: false,
    },
  });
  send("check", { ...result, pass: true, proof: "ran" });
  send("accept", { ...result, reason: "verified" });
  send("delivery", { ...result, workerRepo: worker, integrationRepo: root });
  const approval = {
    ...retirementRequest(board, { ...result, checkouts }),
    key: "opt-in",
    reason: "owner requested cleanup after delivery",
  };
  const before = structuredClone(board);
  apply(board, approval);
  writer(root, binding, {}).save(board, "test");
  const digest = sessionReport(project, board, binding.lead, "digest");
  const receipt = memory(project, "digest", "sessions/fixture.md", "new", digest);
  const live = {
    observedAt: new Date().toISOString(),
    environment: "local",
    project: root,
    childThreadId: "child",
    taskId: "task",
    runId: "run",
    isolation: "worktree",
    complete: true,
    checkouts: structuredClone(checkouts),
    status: "completed",
    active: false,
    queued: false,
    hasPendingChildRuns: false,
    hasPendingQuestion: false,
    pendingReview: false,
    otherUsers: false,
    locked: false,
    preservesBranches: true,
    nonForce: true,
  };
  const input = { ...result, approvalKey: approval.key, checkouts, memory: receipt, live };
  const run = (options, patch = {}) =>
    locked(project, () =>
      retirement(project, selectBoard(root, binding.lead), { ...input, ...patch }, options),
    );
  const journals = () =>
    readdirSync(project.common).filter((n) => n.startsWith("teamlead-retirement-"));
  return { checkouts, project, input, run, board, before, approval, journals };
}

// Only the fake native adapter in disposable test fixtures removes worktrees.
const cleanup = ({ primary, worker }) => git(primary, ["worktree", "remove", "--", worker]);

test("preview, single-use settlement, durable pending and verified paired cleanup", (t) => {
  const { checkouts, run, journals, project, board, input } = fixture(t, true);
  assert.equal(run().status, "ready");
  assert.deepEqual(journals(), []);
  const result = run({ preview: false });
  assert.equal(result.status, "pending");
  assert.deepEqual(result.action, { action: "settle", threadId: "child", environmentId: "local" });
  assert.equal(journals().length, 1);
  assert.equal(retirementAudit(project, board, input).status, "pending");
  const replay = () => run({ preview: false }, { live: undefined, memory: undefined });
  assert.equal(replay().action, undefined);
  checkouts.forEach(cleanup);
  assert.equal(replay().status, "removed");
  assert.equal(replay().status, "removed");
  assert.equal(retirementAudit(project, board, input).status, "removed");
  for (const c of checkouts) {
    assert.ok(existsSync(c.primary));
    assert.ok(!existsSync(c.worker));
    assert.equal(git(c.primary, ["rev-parse", c.branch]), c.head);
  }
});

test("interrupted cleanup retains the remaining pair and never repeats settlement", (t) => {
  const { checkouts, run, project, board, input } = fixture(t, true);
  let calls = 0;
  const settle = () => {
    calls++;
    cleanup(checkouts[0]);
    throw Error("reply lost");
  };
  const result = run({ preview: false, settle });
  assert.equal(result.status, "retained");
  assert.match(result.reason, /Partially/);
  assert.equal(retirementAudit(project, board, input).status, "retained");
  assert.equal(run({ preview: false, settle }).status, "retained");
  assert.equal(calls, 1);
  assert.ok(existsSync(checkouts[1].worker));
});

test("safe native cleanup can be observed even after a lost reply", (t) => {
  const { checkouts, run } = fixture(t);
  const result = run({
    preview: false,
    settle() {
      checkouts.forEach(cleanup);
      throw Error("reply lost");
    },
  });
  assert.equal(result.status, "removed");
  git(checkouts[0].primary, ["worktree", "add", "-q", checkouts[0].worker, "worker"]);
  assert.equal(run({ preview: false }).status, "retained");
  assert.ok(existsSync(checkouts[0].worker));
});

test("opt-in, session, attempt, commit, delivery, review and complete inventory are binding", (t) => {
  const { before, input, approval, project, run, journals } = fixture(t, true);
  for (const patch of [
    { session: "other" },
    { reason: "" },
    { attempt: "retry" },
    { childThreadId: "other" },
    { deliveryKey: "old" },
    { commit: "f".repeat(40) },
    { rev: 0 },
  ])
    assert.throws(() => approveRetirement(structuredClone(before), { ...approval, ...patch }));
  assert.equal(retirement(project, before, input, { preview: false }).status, "retained");
  for (const mutate of [
    (b) =>
      b.tasks.push({
        id: "R",
        assignment: { role: "review" },
        deps: ["W"],
        attempts: [],
        checks: [],
      }),
    (b) => {
      b.phase = "halt";
    },
    (b) => {
      b.tasks[0].attempts[0].remoteChild = { threadId: "child" };
    },
    (b) => {
      b.tasks[0].delivery.snapshot.integration.containsWorker = false;
    },
    (b) => {
      b.tasks[0].checks[0].pass = false;
    },
  ]) {
    const copy = structuredClone(before);
    mutate(copy);
    assert.throws(() => retirementRequest(copy, input));
  }
  for (const patch of [
    { checkouts: input.checkouts.slice(0, 1) },
    { approvalKey: "old" },
    { commit: "f".repeat(40) },
    { attempt: "other" },
  ])
    assert.equal(run({ preview: false }, patch).status, "retained");
  for (const patch of [
    { environment: "remote" },
    { isolation: "shared" },
    { childThreadId: "other" },
    { queued: true },
    { active: true },
    { hasPendingQuestion: true },
    { pendingReview: true },
    { locked: true },
    { otherUsers: true },
    { complete: undefined },
    { nonForce: false },
    { preservesBranches: false },
    { remoteChild: {} },
    { runId: "new" },
    { observedAt: "2020-01-01T00:00:00Z" },
    { checkouts: input.checkouts.slice(0, 1) },
  ])
    assert.equal(run({ preview: false }, { live: { ...input.live, ...patch } }).status, "retained");
  assert.deepEqual(journals(), []);
});

test("missing memory, an edited receipt, and a last-minute untracked file prevent cleanup", (t) => {
  const { input, project, run, board, journals } = fixture(t);
  assert.equal(run({ preview: false }, { memory: undefined }).status, "retained");
  assert.ok(verifyRetirementMemory(project, board, input));
  let calls = 0;
  const result = run({
    preview: false,
    verifyMemory() {
      writeFileSync(join(input.checkouts[0].worker, "new-file"), "mine");
      return true;
    },
    settle() {
      calls++;
    },
  });
  assert.equal(result.status, "retained");
  assert.equal(calls, 0);
  writeFileSync(join(project.root, ".teamlead/memory", input.memory.path), "changed");
  assert.throws(() => verifyRetirementMemory(project, board, input));
  assert.deepEqual(journals(), []);
});

test("a dirty companion or unlisted workspace member vetoes the entire operation", (t) => {
  const { checkouts, run, journals } = fixture(t, true);
  const extra = join(checkouts[0].worker, "../extra");
  writeFileSync(extra, "unknown");
  assert.match(run({ preview: false }).reason, /Unlisted/);
  rmSync(extra);
  writeFileSync(join(checkouts[1].worker, "code"), "mine");
  assert.equal(run({ preview: false }).status, "retained");
  assert.deepEqual(journals(), []);
  assert.ok(checkouts.every((c) => existsSync(c.worker)));
});

test("conflicting peer on the companion primary prevents settlement", (t) => {
  const { checkouts, run, board, journals } = fixture(t, true);
  const peer = structuredClone(board);
  peer.project = checkouts[1].primary;
  peer.lead = "companion-owner";
  writer(peer.project, peer, {}).save(peer, "peer");
  assert.match(run({ preview: false }).reason, /Shared worker/);
  assert.deepEqual(journals(), []);
});

test("damaged journal blocks another settlement even if all files are clean", (t) => {
  const { run, journals, project } = fixture(t);
  assert.ok(run({ preview: false }).action);
  writeFileSync(join(project.common, journals()[0]), "{");
  const replay = run({ preview: false });
  assert.equal(replay.status, "retained");
  assert.equal(replay.action, undefined);
});

test("the CLI binds retirement to captured memory and persists paired cleanup only once", (t) => {
  const { checkouts, project, input, approval } = fixture(t, true);
  const run = cliFor(project);
  const receipt = run(["memory", "capture"]);
  assert.equal(receipt.verified, true);
  input.memory = receipt.digest;
  input.live.observedAt = new Date().toISOString();
  assert.equal(run(["retirement", "preview"], input).status, "ready");
  assert.equal(run(["retirement", "claim"], input).action?.action, "settle");
  assert.equal(run(["retirement", "claim"], input).action, undefined);
  const current = () => run(["show", "task", "W"]).task.retirement.status;
  assert.equal(current(), "pending");
  assert.throws(() => run(["retirement-request"], input), /already claimed/);
  const rev = run(["show"]).revision;
  assert.throws(() => run(["event"], { ...approval, rev, key: "renew" }), /already claimed/);
  assert.equal(current(), "pending");
  checkouts.forEach(cleanup);
  assert.equal(run(["retirement", "verify"], input).status, "removed");
  assert.equal(current(), "removed");
});

function cliFor(project) {
  return (args, data = {}) =>
    JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, "teamlead-v2/tl.mjs"), ...args], {
      cwd: project.root,
      env: { ...process.env, T3CODE_THREAD_ID: "owner" },
      input: JSON.stringify(data),
      encoding: "utf8",
      stdio: "pipe",
    }));
}

test("the CLI records why an unsafe checkout was retained without issuing settlement", (t) => {
  const { project, input, journals, checkouts } = fixture(t);
  const run = cliFor(project);
  writeFileSync(join(checkouts[0].worker, "local"), "unsaved");
  const result = run(["retirement", "claim"], input);
  assert.equal(result.status, "retained");
  assert.equal(result.action, undefined);
  assert.deepEqual(journals(), []);
  const saved = run(["show", "task", "W"]).task.retirement;
  assert.equal(saved.status, "retained");
  assert.equal(saved.reason, result.reason);
});

test("retirement observes the approved ancestry after later landings and local edits", (t) => {
  const { run, checkouts } = fixture(t);
  const [c] = checkouts;
  assert.equal(run({ preview: false }).action.action, "settle");
  writeFileSync(join(c.primary, "later"), "new work");
  git(c.primary, ["add", "--", "later"]);
  git(c.primary, ["-c", "user.name=Test", "-c", "user.email=t@example.invalid", "commit", "-qm", "later"]);
  writeFileSync(join(c.primary, "later"), "unsaved");
  const pending = run({ preview: false });
  assert.equal(pending.status, "pending");
  assert.equal(pending.action, undefined);
  cleanup(c);
  assert.equal(run({ preview: false }).status, "removed");
  const tree = git(c.primary, ["rev-parse", "HEAD^{tree}"]);
  const unrelated = git(c.primary, ["-c", "user.name=Test", "-c", "user.email=t@example.invalid", "commit-tree", tree, "-m", "unrelated"]);
  git(c.primary, ["update-ref", "refs/heads/main", unrelated]);
  assert.equal(run({ preview: false }).status, "retained");
});

test("a sibling registered with this repository never joins a single checkout's claim", (t) => {
  const { run, checkouts } = fixture(t);
  const [c] = checkouts;
  const other = join(c.worker, "../other");
  git(c.primary, ["worktree", "add", "-qb", "other", other]);
  writeFileSync(join(other, "code"), "unsaved");
  assert.equal(run().status, "ready");
  assert.equal(run({ preview: false }).action.action, "settle");
  cleanup(c);
  assert.equal(run({ preview: false }).status, "removed");
  assert.ok(existsSync(join(other, "code")));
});

test("an unlisted repository or a changed primary before settlement still vetoes the claim", (t) => {
  const { run, checkouts, journals } = fixture(t);
  const [c] = checkouts;
  const extra = join(c.worker, "../other");
  git(c.primary, ["init", "--template=", "-qb", "main", extra]);
  assert.match(run({ preview: false }).reason, /Unlisted/);
  rmSync(extra, { recursive: true });
  writeFileSync(join(c.primary, "code"), "unsaved");
  assert.equal(run({ preview: false }).status, "retained");
  assert.deepEqual(journals(), []);
});

test("later delivery evidence cannot strand a claimed removal or authorize a second settlement", (t) => {
  const { run, checkouts, project, input } = fixture(t);
  const [checkout] = checkouts;
  assert.equal(run({ preview: false }).action.action, "settle");
  const store = writer(project.root, selectBoard(project.root, "owner"), {});
  const board = store.state;
  const { id, attempt, commit } = input;
  apply(board, {
    environment: board.environment, project: board.project, lead: board.lead,
    session: board.history[0].at, rev: board.revision, key: "new-capture", op: "delivery",
    id, attempt, commit, workerRepo: checkout.worker, integrationRepo: checkout.primary,
  }, { captureDelivery });
  store.save(board, "test");
  const verify = (patch) => run({ preview: false }, patch);
  assert.equal(verify().status, "pending");
  assert.equal(verify().action, undefined);
  cleanup(checkout);
  assert.equal(verify({ checkouts: [{ ...checkout, branch: "different" }] }).status, "retained");
  assert.equal(verify({ approvalKey: "other" }).status, "retained");
  assert.equal(verify().status, "removed");
  assert.equal(verify().action, undefined);
});
