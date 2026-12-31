import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { applyIncrement, planIncrements, refreshIncrements } from "./teamlead-v2/increments.mjs";
import { captureDelivery } from "./teamlead-v2/delivery.mjs";
import { landingRequest } from "./teamlead-v2/landing.mjs";
import { apply, start } from "./teamlead-v2/policy.mjs";

const binding = { environment: "local", project: "app", lead: "owner" };
const base = "a".repeat(40);
const commit = "b".repeat(40);
const other = "c".repeat(40);
const prUrl = "https://forge.example.invalid/project/pull/24";

function fixture(tasks = [{ id: "A" }, { id: "B" }], head = base) {
  const board = start({ ...binding, goal: "Deliver changes as they are ready" });
  const checkout = { branch: "main", head };
  const target = { providerInstanceId: "provider", model: "model", options: {} };
  const catalog = {
    providers: [
      {
        ...target,
        canRunChildTask: true,
        driverKind: "codex",
        models: [{ id: "model", options: [] }],
      },
    ],
  };
  const event = (op, data = {}) => ({
    ...binding,
    op,
    rev: board.revision,
    key: op + board.revision,
    ...data,
  });
  const send = (op, data) => {
    const e = event(op, data);
    apply(board, e, { catalog, verifyBase: () => {}, captureDelivery });
    return e.key;
  };
  send("init");
  const session = board.history[0].at;
  const proposal = send("propose", {
    tasks: tasks.map((item) => ({
      title: item.id,
      role: "implementation",
      repository: "/app",
      branch: "main",
      base: head,
      target,
      checks: "tests",
      why: "approved",
      scope: item.id,
      writePaths: [item.id],
      reviewWorkflow: "pull-request",
      ...item,
    })),
  });
  send("approve", { proposal, reason: "approved" });
  function complete(id, commit, pass = true) {
    const attempt = send("reserve", {
      id,
      proposal,
      target,
      base: head,
      strategy: "work",
      why: "test",
    });
    send("launch", { id, attempt, proposal, session });
    const result = { id, attempt, commit };
    const task = board.tasks.find((t) => t.id === id);
    send("reconcile", {
      ...result,
      session,
      source: "wake",
      result: "implemented",
      clientRequestId: task.attempts.at(-1).clientRequestId,
      native: {
        taskId: id + "-task",
        childThreadId: id + "-thread",
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
      },
    });
    send("check", { ...result, pass, proof: "tests" });
    if (pass) send("accept", { ...result, reason: "local" });
    return result;
  }
  const plan = () => planIncrements(board, checkout);
  const request = (result, patch = {}) =>
    event("increment", {
      ...result,
      session,
      proposal,
      proposalDigest: board.proposal.digest,
      status: "intent",
      authority: "open-pr",
      reason: "owner approved this PR",
      proof: "preflight on current HEAD",
      expectedBranch: checkout.branch,
      expectedHead: checkout.head,
      prHead: result.commit,
      ...patch,
    });
  // The lead's event loop owns history and revision. Simulate a durable save
  // after every successful reduction to exercise the JSON restart boundary.
  const record = (e) => {
    applyIncrement(board, e, checkout);
    board.history.push({ key: e.key, payload: JSON.stringify(e) });
    board.revision++;
    Object.assign(board, JSON.parse(JSON.stringify(board)));
    return e.key;
  };
  const observe = (result, intentKey, status, extra = {}) =>
    record(
      event("increment", {
        ...result,
        intentKey,
        status,
        session,
        proof: "checked the forge",
        ...extra,
      }),
    );
  const recheck = (result, extra) => {
    const e = request(result, { status: "rechecked", ...extra });
    delete e.authority;
    delete e.prHead;
    return record(e);
  };
  return { board, checkout, complete, send, plan, request, record, observe, recheck };
}

test("one blocked change does not block a ready peer or turn review workflow into PR authority", () => {
  const { complete, board, plan, record, request, checkout } = fixture();
  const a = complete("A", commit);
  complete("B", other, false);
  const saved = structuredClone(board);
  assert.deepEqual(plan().ready, ["A"]);
  assert.equal(plan().tasks[1].status, "blocked");
  assert.deepEqual(saved, board);
  for (const patch of [
    { authority: "merge" },
    { authority: "install" },
    { authority: undefined },
    { reason: "" },
    { proof: "" },
    { rev: 0 },
    { project: "other" },
    { session: "other" },
    { proposalDigest: "stale" },
    { expectedBranch: "wrong" },
    { expectedHead: other },
    { attempt: "previous" },
    { prHead: other },
    { prUrl },
    { merge: true },
  ])
    assert.throws(() => record(request(a, patch)));
  assert.deepEqual(saved, board);
  board.tasks[0].assignment.reviewWorkflow = "project";
  assert.deepEqual(plan().ready, []);
  Object.assign(board, saved);
  checkout.branch = "other";
  assert.deepEqual(plan().ready, []);
  checkout.branch = "main";
  board.phase = "halt";
  assert.throws(() => record(request(a)));
});

test("restart reconciles intent and unknown outcomes without reissuing a PR", () => {
  const { complete, plan, request, record, observe, board } = fixture();
  const a = complete("A", commit);
  complete("B", other);
  const intent = request(a);
  const key = record(intent);
  assert.equal(plan().tasks[0].status, "intent");
  assert.deepEqual(plan().ready, ["B"]);
  assert.throws(() => record(intent));
  assert.throws(() => record(request(a)));
  assert.throws(() => observe(a, "wrong", "unknown"));
  observe(a, key, "unknown");
  assert.equal(plan().tasks[0].status, "unknown");
  assert.throws(() => record(request(a)));
  for (const patch of [
    { prHead: other },
    { prUrl: "https://token@forge.invalid/pr/1" },
    { prUrl: "file:///tmp/private" },
    { proof: "" },
  ])
    assert.throws(() => observe(a, key, "pr-open", { prUrl, prHead: commit, ...patch }));
  observe(a, key, "pr-open", { prUrl, prHead: commit });
  assert.equal(board.tasks[0].increment.prUrl, prUrl);
  assert.equal(board.tasks[0].increment.integrationCommit, null);
  assert.equal(plan().tasks[0].status, "pr-open");
  assert.throws(() => observe(a, key, "absent"));
  assert.throws(() =>
    observe(a, key, "merged", { prUrl, prHead: commit, integrationCommit: commit }),
  );
  assert.throws(() => record(request(a)));
  assert.deepEqual(plan().ready, ["B"]);
});

test("same attempt returning to the same SHA cannot reuse PR evidence or bypass reconciliation", () => {
  const { complete, plan, request, record, observe, send, board, checkout } = fixture();
  const a = complete("A", commit);
  const key = record(request(a));
  send("change", { ...a, commit: other });
  send("change", a);
  send("check", { ...a, pass: true, proof: "new pass" });
  send("accept", { ...a, reason: "new decision" });
  refreshIncrements(board, checkout);
  assert.equal(plan().tasks[0].status, "unknown");
  assert.throws(() => record(request(a)));
  observe(a, key, "absent");
  assert.deepEqual(plan().ready, ["A"]);
  const next = record(request(a));
  assert.throws(() => observe(a, key, "absent"));
  observe(a, next, "pr-open", { prUrl, prHead: commit });
  send("change", { ...a, commit: other });
  assert.equal(plan().tasks[0].prUrl, null);
  assert.equal(plan().tasks[0].status, "unknown");
  observe(a, next, "closed", { prUrl, prHead: commit });
  assert.deepEqual(plan().ready, []);
});

test("an atomic group waits for all members and pins one request to their exact results", () => {
  const f = fixture([
    { id: "A", deliveryGroup: "feature" },
    { id: "B", deliveryGroup: "feature", deps: ["A"] },
    { id: "C" },
  ]);
  const a = f.complete("A", commit);
  f.complete("C", base);
  assert.deepEqual(f.plan().ready, ["C"]);
  const b = f.complete("B", other);
  assert.deepEqual(f.plan().ready, ["A", "C"]);
  const { members } = f.plan().tasks[0];
  assert.throws(() => f.record(f.request(b)));
  assert.throws(() => f.record(f.request(a)));
  assert.throws(() => f.record(f.request(a, { members: members.slice(0, 1) })));
  const key = f.record(f.request(a, { members, prHead: other }));
  f.observe(a, key, "pr-open", { prUrl, prHead: other });
  assert.deepEqual(
    f.plan().tasks.map((t) => t.prUrl),
    [prUrl, prUrl, null],
  );
  f.send("change", { ...b, commit: base });
  assert.deepEqual(
    f.plan().tasks.map((t) => t.status),
    ["unknown", "unknown", "ready"],
  );
});

test("a changed head requires fresh checks without changing the approved base or stale pins", () => {
  const f = fixture([{ id: "A" }, { id: "B", deps: ["A"] }]);
  const a = f.complete("A", commit);
  f.complete("B", other);
  const prior = structuredClone(f.board.proposal);
  const intent = f.request(a);
  f.checkout.head = other;
  assert.deepEqual(
    f.plan().tasks.map((t) => t.status),
    ["recheck", "blocked"],
  );
  assert.throws(() => f.record(intent));
  f.recheck(a);
  assert.deepEqual(f.plan().ready, ["A"]);
  assert.deepEqual(f.board.proposal, prior);
  assert.equal(f.board.tasks[0].attempts[0].base, base);
  f.checkout.head = "d".repeat(40);
  assert.deepEqual(f.plan().ready, []);
  f.recheck(a);
  f.send("check", { ...a, pass: true, proof: "changed evidence" });
  assert.deepEqual(f.plan().ready, []);
  f.send("change", { ...a, commit: other });
  assert.equal(f.board.tasks[1].stale, true);
  assert.deepEqual(f.plan().ready, []);
});

test("local integration, publication and a confirmed PR merge are independent facts", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "increment ")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workerRepo = join(root, "worker");
  const integrationRepo = join(root, "integration");
  const destinationRepo = join(root, "published.git");
  const git = (cwd, ...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      {
        cwd,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: devNull,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_ALLOW_PROTOCOL: "",
        },
      },
    ).trim();
  git(root, "init", "-qb", "main", "--template=", workerRepo);
  function add(name) {
    writeFileSync(join(workerRepo, name), name);
    git(workerRepo, "add", name);
    git(workerRepo, "commit", "-qm", name);
    return git(workerRepo, "rev-parse", "HEAD");
  }
  const initial = add("start");
  const head = add("change");
  cpSync(workerRepo, integrationRepo, { recursive: true });
  const f = fixture([{ id: "A" }, { id: "B", deps: ["A"] }], initial);
  const a = f.complete("A", head);
  const b = f.complete("B", other);
  const key = f.record(f.request(a));
  const pr = { prUrl, prHead: head };
  f.observe(a, key, "pr-open", pr);
  f.checkout.head = head;
  f.send("delivery", { ...a, workerRepo, integrationRepo });
  assert.equal(f.plan().tasks[0].integrationCommit, head);
  assert.equal(f.plan().tasks[0].published, false);
  const merge = () => f.observe(a, key, "merged", { ...pr, integrationCommit: head });
  assert.throws(merge);
  git(root, "init", "-q", "--bare", "--template=", destinationRepo);
  cpSync(join(integrationRepo, ".git", "objects"), join(destinationRepo, "objects"), {
    recursive: true,
  });
  git(destinationRepo, "update-ref", "refs/heads/other", head);
  f.send("delivery", {
    ...a,
    workerRepo,
    integrationRepo,
    destinationRepo,
    destinationBranch: "other",
  });
  assert.throws(merge);
  git(destinationRepo, "update-ref", "refs/heads/main", head);
  f.send("delivery", { ...a, workerRepo, integrationRepo, destinationRepo });
  assert.equal(f.plan().tasks[0].published, true);
  assert.equal(f.plan().tasks[0].status, "pr-open");
  assert.equal(f.plan().tasks[1].status, "blocked");
  assert.throws(() => f.observe(a, key, "merged", { ...pr, integrationCommit: other }));
  merge();
  assert.equal(f.plan().tasks[0].status, "merged");
  assert.equal(f.plan().tasks[1].status, "recheck");
  f.recheck(b);
  assert.deepEqual(f.plan().ready, ["B"]);
  assert.equal(f.plan().tasks[0].installed, null);

  const legacy = fixture([{ id: "A" }, { id: "B", deps: ["A"] }], initial);
  const prior = legacy.complete("A", head);
  legacy.complete("B", other);
  legacy.checkout.head = head;
  const adoption = () => {
    const e = legacy.request(prior, { ...pr, status: "adopt-merged", integrationCommit: head });
    delete e.authority;
    return e;
  };
  assert.throws(() => legacy.record(adoption()));
  legacy.send("delivery", { ...prior, workerRepo, integrationRepo, destinationRepo });
  assert.equal(legacy.plan().tasks[1].status, "blocked");
  for (const patch of [{ prHead: other }, { integrationCommit: other }, { prUrl: "" },
    { proposalDigest: "wrong" }, { authority: "open-pr" }, { proof: "" }])
    assert.throws(() => legacy.record({ ...adoption(), ...patch }));
  legacy.record(adoption());
  assert.equal(legacy.plan().tasks[0].status, "merged");
  assert.equal(legacy.plan().tasks[0].intentKey, null);
  assert.equal(legacy.plan().tasks[1].status, "recheck");
  assert.throws(() => legacy.record(adoption()));

  const group = fixture([{ id: "A", deliveryGroup: "g" }, { id: "B", deliveryGroup: "g" }], initial);
  const first = group.complete("A", head);
  const second = group.complete("B", add("second"));
  const combined = second.commit;
  const intent = group.record(group.request(first, {
    members: group.plan().tasks[0].members, prHead: combined,
  }));
  const open = { prHead: combined, prUrl };
  group.observe(first, intent, "pr-open", open);
  const tree = git(workerRepo, "rev-parse", combined + "^{tree}");
  cpSync(join(workerRepo, ".git", "objects"), join(integrationRepo, ".git", "objects"), { recursive: true, force: false });
  const squash = git(integrationRepo, "commit-tree", tree, "-p", initial, "-m", "squash both");
  git(integrationRepo, "reset", "--hard", squash);
  cpSync(join(integrationRepo, ".git", "objects"), join(destinationRepo, "objects"), { recursive: true, force: false });
  git(destinationRepo, "update-ref", "refs/heads/main", squash);
  const transfer = { kind: "squash", base: initial, expectedHead: initial };
  const confirm = () => group.observe(first, intent, "merged", { ...open, integrationCommit: squash });
  for (const member of [first, second]) {
    assert.throws(confirm);
    group.send("delivery", { ...member, workerRepo, integrationRepo, destinationRepo, transfer });
  }
  confirm();
  for (const member of [first, second]) {
    group.send("delivery", { ...member, workerRepo, integrationRepo, destinationRepo, transfer });
    assert.equal(group.plan().tasks[1].status, "merged");
  }

  // Replay both changes on top of an unrelated destination commit.
  git(integrationRepo, "reset", "--hard", initial);
  writeFileSync(join(integrationRepo, "peer"), "peer");
  git(integrationRepo, "add", "peer");
  git(integrationRepo, "commit", "-qm", "peer");
  const parent = git(integrationRepo, "rev-parse", "HEAD");
  git(integrationRepo, "cherry-pick", head, combined);
  const tip = git(integrationRepo, "rev-parse", "HEAD");
  const replay = (integrationCommit) => captureDelivery({
    workerRepo, commit: combined, integrationRepo, integrationCommit, assignedBase: initial,
    transfer: { kind: "rebase", base: initial, expectedHead: parent },
  });
  assert.equal(replay(tip).transfer.matches, true);
  const forged = git(integrationRepo, "commit-tree", tip + "^{tree}", "-p", parent, "-m", "early");
  const sameTree = git(integrationRepo, "commit-tree", tip + "^{tree}", "-p", forged, "-m", "late");
  git(integrationRepo, "reset", "--hard", sameTree);
  assert.throws(() => replay(sameTree), /Rebased commit differs/);
  git(integrationRepo, "reset", "--hard", forged);
  assert.throws(() => replay(forged), /Rebase length changed/);
  assert.throws(
    () =>
      landingRequest(f.board, {
        ...a,
        workerRepo,
        integrationRepo,
        expectedHead: initial,
        expectedBranch: "main",
      }),
    /pull request/,
  );
});

test("a local one-use approval cannot split a group or override a pending PR", () => {
  const project = { reviewWorkflow: "project" };
  const input = {
    workerRepo: "/worker",
    integrationRepo: "/app",
    expectedHead: base,
    expectedBranch: "main",
  };
  const f = fixture([
    { ...project, id: "A", deliveryGroup: "pair" },
    { ...project, id: "B", deliveryGroup: "pair" },
  ]);
  const a = f.complete("A", commit);
  f.complete("B", other);
  assert.throws(() => landingRequest(f.board, { ...a, ...input }), /atomic/);
  const solo = fixture([{ ...project, id: "C" }]);
  const c = solo.complete("C", commit);
  assert.equal(landingRequest(solo.board, { ...c, ...input }).op, "approve-landing");
  solo.record(solo.request(c));
  assert.throws(() => landingRequest(solo.board, { ...c, ...input }), /Reconcile/);
});

test("corrected results can be observed on the original PR without issuing new authority", () => {
  const f = fixture();
  const a = f.complete("A", commit);
  const key = f.record(f.request(a));
  f.observe(a, key, "pr-open", { prUrl, prHead: commit });
  const changed = { ...a, commit: other };
  f.send("change", changed);
  const observe = (patch) => f.observe(changed, key, "pr-open", { prUrl, prHead: other, ...patch });
  assert.throws(() => observe());
  f.send("check", { ...changed, pass: true, proof: "checked corrected result" });
  f.send("accept", { ...changed, reason: "accepted correction" });
  assert.throws(() => f.record(f.request(changed)));
  assert.throws(() => observe({ prUrl: prUrl + "0" }));
  assert.throws(() => observe({ prHead: commit }));
  observe();
  assert.equal(f.plan().tasks[0].prUrl, prUrl);
  assert.equal(f.plan().tasks[0].prHead, other);
  assert.equal(f.plan().tasks[0].intentKey, key);
});

test("old boards retain independent review requirements and current proposals remain pinned", () => {
  const f = fixture([{ id: "A" }, { id: "B" }]);
  f.complete("A", commit);
  f.complete("B", other);
  delete f.board.tasks[0].assignment.reviewWorkflow;
  assert.equal(f.plan().tasks[0].reviewWorkflow, "teamlead");
  assert.equal(f.plan().tasks[0].status, "blocked");
  assert.deepEqual(f.plan().ready, ["B"]);
  f.checkout.repository = "/elsewhere";
  assert.deepEqual(f.plan().ready, []);
  f.checkout.matchesRepository = (task, environment) =>
    environment === binding.environment && task.assignment.repository === "/app";
  assert.deepEqual(f.plan().ready, ["B"]);
  f.checkout.matchesRepository = () => false;
  assert.deepEqual(f.plan().ready, []);
  delete f.checkout.matchesRepository;
  f.checkout.repository = "/app";
  f.checkout.dirty = true;
  assert.deepEqual(f.plan().ready, []);
  f.checkout.dirty = false;
  assert.deepEqual(f.plan().ready, ["B"]);
  f.board.proposal.tasks[1].base = other;
  assert.deepEqual(f.plan().ready, []);
  delete f.board.proposal;
  assert.deepEqual(f.plan().ready, []);
});
