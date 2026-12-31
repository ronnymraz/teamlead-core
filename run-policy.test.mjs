import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { clearCapacity } from "./simulated-capacity.mjs";

const cli = resolve("teamlead-v2/tl.mjs");
const target = (id) => ({ providerInstanceId: id, model: "model", options: {} });
const catalog = {
  environmentId: "local",
  providers: ["author", "reviewer", "judge", "alternate"].map((id) => ({
    providerInstanceId: id, driverKind: id, canRunChildTask: true, models: [{ id: "model" }],
  })),
};
const blocker = (id) => ({ id, disposition: "blocker", actor: "reader", entryPoint: "export",
  source: "saved rows", steps: ["export two rows"], impact: "loss", expected: "two", observed: "one",
  method: "controlled", runs: 1, failures: 1, control: "one row works", evidence: ["trace"] });
const priority = (id, benefit = "substantial") => ({ id, benefit, exposure: "routine", severity: "material",
  recovery: "difficult", approach: "distinct", reason: "Verified impact on " + id });
const fix = (baseline, findings, remedy = "read both rows") => ({ baseline, findings, remedy,
  priorities: findings.map((id) => priority(id)), cause: "wrong index", reproduction: "one missing", control: "one works" });

// Every call reloads the board in a fresh process. No provider, host service or network.
function fixture(t, initial = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "core-run-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: tmp, T3CODE_THREAD_ID: "lead",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "test@example.invalid", GIT_ALLOW_PROTOCOL: "" };
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();
  function repository(name) {
    const root = join(tmp, name);
    fs.mkdirSync(root);
    git(root, "init", "-qb", "main");
    fs.writeFileSync(join(root, ".gitignore"), ".teamlead/\nsrc/cache/\n");
    git(root, "add", ".gitignore");
    git(root, "commit", "-qm", name);
    return root;
  }
  const repo = repository("primary");
  const base = git(repo, "rev-parse", "HEAD");
  const call = (args, data, refusal) => {
    const r = spawnSync(process.execPath, [cli, ...args], { cwd: repo, env,
      input: JSON.stringify(data), encoding: "utf8" });
    if (refusal) {
      assert.equal(r.status, 1, JSON.stringify(data));
      assert.match(r.stderr, refusal);
      return;
    }
    assert.equal(r.status, 0, args + " " + data?.op + " " + r.stderr);
    return JSON.parse(r.stdout);
  };
  let rev = 0, session, key = 0;
  const show = () => call(["show"]);
  const get = (id) => show().tasks.find((task) => task.id === id);
  const last = (id) => get(id).attempts.at(-1);
  const send = (op, data = {}, refusal) => {
    const event = { environment: "local", project: "fixture", lead: "lead", op, session, rev,
      key: "k" + ++key, ...(["propose", "reserve", "launch", "reassign-review"].includes(op) && { catalog }),
      ...data };
    const response = call(["event"], event, refusal);
    if (response) rev = response.revision;
    return event;
  };
  send("init", { goal: "overnight, report tomorrow", ...initial });
  session = show().history[0].at;
  function spec(id, role = "implementation", provider = "author", deps = [], root = repo) {
    return { id, title: id, role, deps, target: target(provider), repository: root, branch: "main",
      base: git(root, "rev-parse", "HEAD"), scope: "rows", checks: "export", why: "available",
      ...(role === "implementation" && { writePaths: ["src"] }) };
  }
  const team = [{ ...spec("W"), reviewWorkflow: "teamlead" }, spec("R", "review", "reviewer", ["W"]),
    spec("E", "evaluation", "judge", ["R"])];
  let proposal;
  function approve(tasks = team, extra = {}) {
    proposal = send("propose", { tasks, ...extra }).key;
    const { digest, settingsDigest, limitsDigest } = show().proposal;
    send("approve", { proposal, proposalDigest: digest, settingsDigest, limitsDigest, reason: "approved exact version" });
  }
  const reserve = (id, extra = {}, refusal) => {
    const task = get(id);
    return send("reserve", { id, proposal, attempt: task.attempts.at(-1)?.key, target: task.assignment.target,
      base: task.assignment.base, why: "checked", strategy: "inspect " + id, ...extra }, refusal);
  };
  const launch = (id, extra = {}, refusal) =>
    send("launch", { id, proposal, attempt: last(id).key, ...extra }, refusal);
  function finish(id, commit, result = "verified", status = "completed", data = {}, refusal) {
    const { key: attempt, clientRequestId } = last(id);
    return send("reconcile", { id, attempt, source: "wake", clientRequestId, executedModel: "model",
      ...(status === "completed" && { commit, result }),
      native: { taskId: attempt + "t", childThreadId: attempt + "c", childRunId: attempt + "r",
        status, workState: "result_available", hasPendingChildRuns: false }, ...data }, refusal);
  }
  const run = (id, commit, result, extra) => {
    reserve(id, extra);
    launch(id, { capacity: extra?.capacity });
    return finish(id, commit, result);
  };
  const exact = () => ({ id: "W", attempt: last("W").key, commit: get("W").commit });
  function accept() {
    send("check", { ...exact(), pass: true, proof: "export passed" });
    send("accept", { ...exact(), reason: "compared output" });
  }
  function review(priorities, decision = {}, reader = "R", evaluator = "E") {
    const { commit } = exact();
    run(reader, commit);
    const findings = priorities.map((p) => p.id);
    const a = last(reader);
    send("review", { ...exact(), reviewer: a.childThreadId, reviewerAttempt: a.key, proof: "verified",
      reject: !!findings.length, findings, reviewEvidence: { version: 1, verdict: findings.length ? "block" : "approve",
        items: findings.map(blocker), checksNotRun: [] } });
    const { review, evidenceDigest, reviewerAttempt } = get(reader).evaluation;
    run(evaluator, commit, JSON.stringify({ review, evidenceDigest, reviewerAttempt, commit, proof: "trace",
      priorities, ...decision }));
    assert.equal(get(reader).evaluation.status, "complete", get(reader).evaluation.reason);
    return review;
  }
  function judge(id, data, evaluator = "E", extra) {
    if (get(id).continuation?.status !== "pending")
      send("queue-continuation", { id, attempt: last(id).key });
    const { taskId, attempt, commit, evidenceDigest } = get(id).continuation;
    run(evaluator, commit ?? base, JSON.stringify({ taskId, attempt, commit, evidenceDigest,
      proof: "tested a different fixture", reason: "trace identifies a new path", ...data }), extra);
    return get(id).continuation;
  }
  const ready = () => call(["ready"]).ready;
  return { tmp, repo, repository, git, base, call, send, spec, team, approve, show, get, last,
    reserve, launch, finish, run, exact, accept, review, judge, ready };
}

test("CLI survives four bare failures, verifies new evidence, and never grants an evaluator self-retry", (t) => {
  const f = fixture(t);
  f.approve([{ ...f.spec("W"), reviewWorkflow: "pull-request" }, f.spec("E", "evaluation", "judge", ["W"])]);
  for (let i = 0; i < 4; i++) {
    f.reserve("W"); f.launch("W"); f.finish("W", null, null, "failed");
    assert.deepEqual(f.ready(), []);
    f.reserve("W", { strategy: "different" }, /continuation/);
    const q = f.judge("W", { decision: "continue", nextStrategy: "inspect W", newEvidence: "restored shard " + i });
    assert.equal(q.status, "complete", q.reason);
    assert.deepEqual(f.ready(), ["W"]);
    f.send("queue-continuation", { id: "E", attempt: f.last("E").key }, /recursiv/);
  }
  f.run("W", f.base);
  assert.equal(f.get("W").continuations.length, 4);
  assert.equal(f.call(["startup"]).usage.policy.deadline, undefined);
});

test("explicit unattended deferrals retain all rationales and unblock dependencies and reviewed delivery", (t) => {
  const f = fixture(t);
  f.approve([...f.team, { ...f.spec("next"), deps: ["W"] }, f.spec("free")], { unattended: true });
  f.run("W", f.base); f.accept();
  const deferred = ["unknown-occupancy", "unavailable-provider", "missing-lineage"].map((id) => priority(id, "modest"));
  f.review(deferred);
  assert.equal(f.get("W").state, "accepted");
  assert.deepEqual(f.ready(), ["next", "free"]);
  assert.equal(f.call(["integration", "W"]).ready, true);
  assert.deepEqual(f.call(["increments"]).ready, ["W"]);
  const report = f.call(["morning"]);
  assert.deepEqual(report.ledger.map((r) => r.rationale), deferred.map((p) => p.reason));
  assert.ok(report.ledger.every((r) => r.authority === "unattended" && r.disposition === "approve-defer"));
  assert.equal(f.get("W").resolved, undefined);
  f.send("check", { ...f.exact(), pass: false, proof: "fresh failure" });
  assert.equal(f.call(["integration", "W"]).ready, false);
});

for (const unattended of [false, true]) test("mixed report and four blockers, unattended=" + unattended, (t) => {
  const f = fixture(t);
  f.approve(f.team, { unattended });
  f.run("W", f.base); f.accept();
  const ids = ["rows", "format", "order"];
  const review = f.review([...ids.map((id) => priority(id)), priority("minor", "modest")],
    { decision: "continue", reason: "Confirmed loss", nextStrategy: "read both rows" });
  assert.ok(!f.get("W").hold);
  const change = { ...f.exact(), commit: "b".repeat(40), correction: fix(f.base, ids) };
  if (!unattended) {
    const decide = (decision) => f.send("decide-deferral", {
      ...f.call(["deferral-request"], { id: "W", review, finding: "minor" }),
      authority: "owner", reason: "owner chose " + decision, decision });
    assert.deepEqual(f.ready(), []);
    f.send("change", change, /owner/);
    decide("stop");
    f.send("change", change, /stopped/);
    f.send("pause", { reason: "owner" });
    f.send("resume", { reason: "owner" });
    assert.deepEqual(f.ready(), []);
    decide("approve-defer");
  }
  assert.deepEqual(f.ready(), ["W"]);
  f.send("change", change);
  assert.equal(f.get("W").commit, change.commit);
  assert.equal(f.call(["handoff"]).run.ledger[0].disposition, "approve-defer");
  f.accept(); f.review([]);
  assert.equal(f.call(["integration", "W"]).ready, true);
});

test("stopped report plus failed check needs both independent judgment and one atomic owner override", (t) => {
  const f = fixture(t);
  f.approve();
  f.run("W", f.base); f.accept();
  f.review([priority("data")], { decision: "stop", reason: "no viable path" });
  f.send("check", { ...f.exact(), pass: false, proof: "new stack" });
  f.judge("W", { decision: "redirect", direction: "read both rows" });
  const correction = fix(f.base, ["data"]);
  const change = { ...f.exact(), commit: "c".repeat(40), correction };
  f.send("change", change, /stop/);
  const request = f.call(["continuation-request"], { id: "W" });
  f.send(request.op, { ...request, authority: "owner", decision: "continue", direction: correction.remedy,
    reason: "verified offline fixture" });
  f.send("change", { ...change, correction: { ...correction, baseline: "wrong" } }, /baseline/);
  const event = f.send("change", change);
  assert.equal(f.get("W").continuation.consumedBy, event.key);
  assert.equal(f.get("W").evaluations[0].continuation.consumedBy, event.key);
});

test("confirmed interrupted review rotates once, retaining scope, identity and distinct providers", (t) => {
  const f = fixture(t);
  f.approve();
  f.run("W", f.base); f.accept();
  f.reserve("R"); f.launch("R");
  const interruption = { kind: "refusal", verdict: false, safeToReassign: true, proof: "provider refused before review" };
  f.finish("R", f.base, "block", "completed", { interruption }, /interruption/);
  f.finish("R", null, null, "failed", { interruption: { ...interruption, safeToReassign: false } }, /interruption/);
  f.finish("R", null, null, "failed", { interruption });
  assert.deepEqual(f.ready(), ["E"]);
  f.reserve("R", {}, /reassign/);
  const request = (input, error) => f.call(["rotation-request"], { id: "R", catalog: input }, error);
  request(catalog, /continuation/);
  const q = f.judge("R", { decision: "redirect", direction: "use independent provider" });
  assert.equal(q.status, "complete", q.reason);
  const exhausted = { ...catalog, providers: catalog.providers.slice(0, 3) };
  request(exhausted, /No eligible/);
  const blocked = f.call(["ready", "--stdin"], { catalog: exhausted }).blocked;
  assert.match(blocked.find((row) => row.id === "R").reason, /No eligible/);
  f.call(["rotation-request"], { id: "R", catalog, capacity: { providers: { alternate: { available: false } } } },
    /No eligible/);
  const r = request(catalog);
  const [reviewer, evaluator] = r.assignments;
  assert.deepEqual(new Set([reviewer.driverKind, evaluator.driverKind]), new Set(["alternate", "judge"]));
  assert.equal(reviewer.scope, f.get("R").assignment.scope);
  f.send(r.op, { ...r, commit: "a".repeat(40) }, /replacement/);
  const event = f.send(r.op, r);
  f.call(["event"], event);
  assert.equal(f.show().tasks.length, 5);
  assert.equal(f.last("R").reassigned, event.key);
  request(catalog, /No eligible/);
  f.review([], {}, reviewer.id, evaluator.id);
  assert.equal(f.call(["integration", "W"]).ready, true);
  f.call(["rotation-request"], { id: reviewer.id, catalog }, /No eligible/);
  closeAndRestart(f);
});

test("real multi-root worktrees enforce all writer paths after setup and on HEAD changes", (t) => {
  const f = fixture(t);
  const sibling = f.repository("sibling");
  const folders = [f.repo, sibling];
  const [primary, secondary] = folders.map((root, index) => {
    const wt = join(f.tmp, "child" + index);
    f.git(root, "worktree", "add", "-q", "--detach", wt);
    return wt;
  });
  const writers = [f.spec("W"), f.spec("P", "implementation", "author", [], sibling)];
  f.send("propose", { tasks: [{ ...writers[0], writePaths: undefined }, writers[1]] }, /writePaths/);
  f.approve([f.spec("probe", "review", "reviewer"), ...writers]);
  const routing = { environment: "local", project: "fixture", folders,
    observed: { threadId: "observed", folders: [primary, secondary] } };
  const resources = { routing, capacity: clearCapacity(catalog) };
  const observe = (id, childThreadId) => {
    const a = f.last(id);
    f.send("observe", { id, attempt: a.key, clientRequestId: a.clientRequestId,
      taskId: a.key + "t", childThreadId, state: "running" });
  };
  f.reserve("probe"); f.launch("probe"); observe("probe", "observed");
  f.reserve("W", resources); f.reserve("P", resources);
  f.launch("W", resources);
  const threadId = f.last("W").key + "c";
  observe("W", threadId);
  const check = { id: "W", attempt: f.last("W").key, threadId, checkout: primary, setupComplete: true };
  f.send("worker-check", { ...check, checkout: secondary }, /separate worktree/);
  const folder = join(primary, "src/cache/deep");
  fs.mkdirSync(folder, { recursive: true });
  const link = join(folder, "shared");
  fs.symlinkSync(sibling, link);
  f.send("worker-check", check, /write path|link|overlap|outside/i);
  fs.unlinkSync(link);
  f.send("worker-check", check);
  assert.equal(f.last("W").workerCheckout.nativeRouting, "reported");
  fs.writeFileSync(join(primary, "src/output"), "ok");
  f.git(primary, "add", "src/output");
  f.git(primary, "commit", "-qm", "worker");
  const head = f.git(primary, "rev-parse", "HEAD");
  fs.symlinkSync(sibling, link);
  f.finish("W", head);
  assert.match(f.last("W").checkoutFailure, /write path|link|overlap|outside/i);
  assert.equal(f.call(["integration", "W"]).ready, false);
});

test("owner limits, deadlines and revision-bound supervised launches survive process restarts", (t) => {
  const f = fixture(t);
  const tasks = [f.spec("W"), f.spec("B")];
  f.approve(tasks, { policy: { maxLaunches: 0 } });
  f.reserve("W", {}, /starts/);
  f.approve(tasks, { policy: { maxLaunches: 1, deadline: "2020-01-01T00:00:00Z" } });
  f.reserve("W", {}, /deadline/);
  f.approve(tasks, { policy: { deadline: null, mode: "supervised" } });
  f.reserve("W");
  f.launch("W", {}, /consent/);
  const approve = () => {
    const req = f.call(["start-request"], { id: "W" });
    f.send(req.op, { ...req, authority: "owner", reason: "start only this attempt" });
  };
  approve();
  f.send("pause", { reason: "owner" });
  f.launch("W", {}, /suspended/);
  f.send("resume", { reason: "owner" });
  f.launch("W", {}, /consent/);
  approve(); f.launch("W"); f.finish("W", f.base);
  f.reserve("B", {}, /starts/);
  assert.equal(f.call(["morning"]).usage.launchesUsed, 1);
});

for (const [mode, confirm] of [
  ["local"], ["pr-only"], ["iterative-reviewed-pr-landing"], ["iterative-reviewed-pr-landing", true],
]) {
  const scenario = confirm ? " confirms only the claimed merge" : " enforces permissions and reconciles one-use host claims";
  test("standing " + mode + scenario, (t) => {
    const f = fixture(t);
    const root = join(f.tmp, "topic");
    f.git(f.repo, "worktree", "add", "-q", "--detach", root);
    fs.mkdirSync(join(root, "src"));
    fs.writeFileSync(join(root, "src/output"), "ok");
    f.git(root, "add", "src/output");
    f.git(root, "commit", "-qm", "reviewed");
    const head = f.git(root, "rev-parse", "HEAD");
    const remote = "https://example.test/group/project.git";
    const prUrl = "https://example.test/group/project/pull/8";
    const destination = { repository: f.repo, branch: "main", remote };
    f.git(f.repo, "remote", "add", "origin", remote);
    const tracking = "refs/remotes/origin/main";
    f.git(f.repo, "update-ref", tracking, f.base);
    f.approve([{ ...f.spec("W"), reviewWorkflow: "pull-request" }], { deliveryMode: mode });
    f.run("W", head); f.accept();
    const { key: proposal, digest: proposalDigest } = f.show().proposal;
    const approve = (request) => f.send(request.op, { ...request, authority: "owner", reason: "authorize exact target" });
    const grant = (permission, refusal) => {
      const request = f.call(["delivery-permission-request"], { permission }, refusal);
      if (request) return approve(request).key;
    };
    const hostEvidence = { branch: "main", repository: remote, base: f.base, head, conflict: false,
      protectedChecksSatisfied: true, proof: "fresh host result", existingPr: false };
    const exact = { ...f.exact(), proof: "verified head", prHead: head };
    const action = { ...exact, proposal, proposalDigest, expectedHead: f.base, expectedBranch: "main", reason: "approved" };
    const intent = { ...action, authority: "open-pr", status: "intent", hostEvidence };
    const policy = approve(f.call(["delivery-policy-request"], { mode, destination, target: { scope: "proposal" } }));
    intent.policyKey = policy.key;
    if (mode === "local") {
      grant("open-pr", /does not allow/);
      f.send("increment", intent, /does not permit/);
      return;
    }
    f.send("increment", intent, /Missing/);
    intent.permissionKey = grant("open-pr");
    f.git(f.repo, "update-ref", tracking, head);
    f.send("increment", intent, /Refresh the approved origin/);
    f.git(f.repo, "update-ref", tracking, f.base);
    const opened = f.send("increment", intent);
    f.call(["event"], opened, /claimed/);
    const observed = { ...exact, prUrl, intentKey: opened.key };
    f.send("increment", { ...exact, prHead: undefined, status: "absent", intentKey: opened.key }, /definitive/);
    f.send("increment", { ...observed, status: "pr-open", prUrl: "https://example.test/other/repo/pull/8" }, /destination/);
    f.send("increment", { ...observed, status: "pr-open" });
    const merge = { ...action, ...observed, authority: "merge-pr", status: "merge-intent", policyKey: policy.key,
      hostEvidence: { ...hostEvidence, state: "open", prUrl, mergeable: true, reviewBlocked: false, checksFailed: false },
      prEvidence: { prUrl, prHead: head, checks: { passed: true, head, proof: "verified" },
        review: { approved: true, head, proof: "confirmed" } } };
    if (mode === "pr-only") {
      grant("merge-pr", /does not allow/);
      f.send("increment", merge, /does not permit/);
      return;
    }
    f.send("increment", merge, /Missing/);
    merge.permissionKey = grant("merge-pr");
    f.send("increment", { ...merge, prReviewed: false }, /not approved/);
    f.send("increment", { ...merge, hostEvidence: { ...merge.hostEvidence, conflict: true } }, /conflict/);
    const claimed = f.send("increment", merge);
    f.call(["event"], claimed, /claimed/);
    f.send("increment", merge, /claimed/);
    assert.deepEqual(f.call(["morning"]).mergeClaims, ["W"]);
    if (confirm) {
      const bare = join(f.tmp, "destination.git");
      f.git(f.tmp, "init", "-qb", "main", "--bare", "--template=", bare);
      f.git(f.repo, "merge", "-q", "--no-ff", "-m", "PR 8", head);
      const integrationCommit = f.git(f.repo, "rev-parse", "HEAD");
      fs.cpSync(join(f.repo, ".git/objects"), join(bare, "objects"), { recursive: true });
      f.git(bare, "update-ref", "refs/heads/main", integrationCommit);
      f.send("delivery", { ...f.exact(), workerRepo: root, integrationRepo: f.repo,
        destinationRepo: bare, destinationBranch: "main" });
      const done = { ...observed, status: "merged", integrationCommit };
      f.send("increment", done, /already claimed/);
      f.send("increment", { ...done, mergeKey: opened.key }, /already claimed/);
      const receipt = f.send("increment", { ...done, mergeKey: claimed.key });
      f.call(["event"], receipt);
      assert.equal(f.get("W").increment.pr.mergedBy, claimed.key);
      assert.deepEqual(f.call(["morning"]).mergeClaims, []);
      return;
    }
    const absent = { ...observed, status: "merge-absent", mergeKey: claimed.key, hostEvidence: {
      ...merge.hostEvidence, mergeKey: claimed.key, pending: false, definitiveFailure: true } };
    f.send("increment", { ...absent, hostEvidence: { ...absent.hostEvidence, pending: true } }, /definitive/);
    f.send("increment", absent);
    f.send("halt", { reason: "owner" });
    f.send("revoke-delivery-policy", { policyKey: policy.key, policyDigest: policy.policyDigest,
      authority: "owner", reason: "no more merges", scope: "merge-pr" });
    f.send("resume", { reason: "owner" });
    f.send("increment", merge, /revoked/);
    assert.equal(f.call(["delivery-mode"]).permissions.mergePr, "revoked");
  });
}

test("charged retry remains eligible after upstream moves at a correction limit of one", (t) => {
  const f = fixture(t, { limit: 1 });
  const [w, r, e] = f.team;
  f.approve([f.spec("U"), { ...w, deps: ["U"] }, r, e]);
  const acceptUpstream = () => {
    const exact = { id: "U", attempt: f.last("U").key, commit: f.get("U").commit };
    f.send("check", { ...exact, pass: true, proof: "verified" });
    f.send("accept", { ...exact, reason: "verified" });
  };
  f.run("U", f.base); acceptUpstream();
  f.run("W", f.base); f.accept();
  f.review([priority("rows")], { decision: "continue", nextStrategy: "read both rows", reason: "impact confirmed" });
  f.reserve("W", { strategy: "read both rows", correction: fix(f.base, ["rows"]) });
  f.launch("W"); f.finish("W", null, null, "failed");
  f.send("change", { id: "U", attempt: f.last("U").key, commit: "e".repeat(40) });
  acceptUpstream();
  assert.equal(f.get("W").state, "stale");
  assert.equal(f.get("W").corrections, 1);
  assert.equal(f.judge("W", { decision: "redirect", direction: "stream rows" }).status, "complete");
  assert.ok(f.ready().includes("W"));
  f.run("W", "b".repeat(40), "corrected", { strategy: "stream rows" });
  assert.equal(f.get("W").corrections, 1);
  f.accept(); f.review([]);
  assert.equal(f.call(["integration", "W"]).ready, true);
  f.send("check", { ...f.exact(), pass: false, proof: "new check failed" });
  f.reserve("W", { strategy: "another strategy" }, /limit/);
});

test("peer failure invalidates unused directions and active evaluator must settle before replacement", (t) => {
  const f = fixture(t);
  f.approve([...f.team, f.spec("peer")]);
  f.run("W", f.base);
  const fail = (proof) => f.send("check", { ...f.exact(), pass: false, proof });
  fail("first failure");
  const queue = () => ({ id: "W", attempt: f.last("W").key });
  f.send("queue-continuation", queue());
  f.reserve("E"); f.launch("E");
  fail("new evidence");
  f.send("queue-continuation", queue(), /in-flight/);
  f.finish("E", f.base, "stale");
  assert.equal(f.get("W").continuation.status, "unavailable");
  const q = f.judge("W", { decision: "redirect", direction: "stream rows" });
  assert.equal(q.status, "complete", q.reason);
  assert.ok(f.ready().includes("W"));
  f.reserve("peer", { strategy: "stream rows" }); f.launch("peer"); f.finish("peer", null, null, "failed");
  assert.ok(!f.ready().includes("W"));
  const fresh = f.judge("W", { decision: "redirect", direction: "read in batches" });
  assert.notEqual(fresh.evidenceDigest, q.evidenceDigest);
  assert.equal(fresh.status, "complete", fresh.reason);
  assert.ok(f.ready().includes("W"));
});

test("serialized pressure, ordered claims and starts since observation across restarts", (t) => {
  const f = fixture(t);
  f.approve([f.spec("A", "review", "author"), f.spec("B", "review", "reviewer"), f.spec("C", "review", "judge")]);
  const severe = clearCapacity(catalog);
  severe.machine.pressure.memory = "severe";
  f.reserve("A", { capacity: severe }, /pressure/);
  f.reserve("A", {}, /pressure/);
  f.reserve("A", { capacity: clearCapacity(catalog, severe.observedAt) }, /pressure/);
  for (const id of ["A", "B", "C"]) f.reserve(id, { capacity: clearCapacity(catalog) });
  f.launch("B", {}, /pressure/);
  f.launch("B", { capacity: { providers: { author: { available: false } } } });
  assert.equal(f.last("A").state, "reserved");
  const slots = { ...clearCapacity(catalog), freeSlots: 1 };
  f.launch("A", { capacity: slots });
  f.launch("C", { capacity: slots }, /capacity/);
  f.launch("C", { capacity: clearCapacity(catalog) });
});

test("a local delivery preference is advisory, and only the owner can activate unattended operation", (t) => {
  const f = fixture(t);
  f.send("decide-deferral", {}, /Name the implementation/);
  f.call(["start-request"], { id: "W" }, /approved supervised reservation/);
  f.git(f.repo, "config", "--local", "teamlead.deliveryMode", "iterative-reviewed-pr-landing");
  const draft = f.call(["workflow"]).deliveryPreference;
  assert.equal(draft.authorized, false);
  assert.equal(draft.mode, "iterative-reviewed-pr-landing");
  const proposal = f.send("propose", { tasks: f.team, unattended: true }).key;
  const { digest: proposalDigest } = f.show().proposal;
  f.send("approve", { proposal, proposalDigest, reason: "missing pins" }, /settings digest/);
  assert.equal(f.call(["startup"]).unattended, false);
  assert.equal(f.call(["delivery-mode"]).status, "none");
  assert.deepEqual(f.ready(), []);
});

test("migrated review reports retain their original meaning, including incidental decision text", (t) => {
  const f = fixture(t);
  const path = join(f.repo, ".teamlead/v2/board.json");
  const prior = f.show();
  delete prior.runProtocol;
  prior.cap = 7;
  fs.writeFileSync(path, JSON.stringify(prior, null, 2) + "\n");
  f.approve();
  f.run("W", f.base); f.accept();
  f.review([], { decision: "approved" });
  const saved = f.get("W").evaluations;
  assert.equal(f.call(["integration", "W"]).ready, true);
  f.approve(f.show().proposal.tasks, { upgrade: true });
  assert.equal(f.show().runProtocol, 3);
  assert.equal(f.show().cap, 7);
  assert.deepEqual(f.get("W").evaluations, saved);
  assert.equal(f.call(["integration", "W"]).ready, true);
});

test("four independent rejections do not create a hold, including in status replay", (t) => {
  const f = fixture(t);
  f.approve();
  f.run("W", f.base);
  for (let round = 1; round <= 4; round++) {
    f.accept();
    const id = "case-" + round;
    const remedy = "correct boundary " + round;
    f.review([priority(id)], { decision: "redirect", direction: remedy, reason: "distinct failure " + round });
    const w = f.get("W");
    assert.equal(w.rejections, round);
    assert.ok(!w.hold);
    assert.ok(f.ready().includes("W"));
    const status = f.call(["status"]);
    assert.ok(!JSON.stringify(status).includes("assessment-required"));
    assert.ok(!JSON.stringify(status).includes("retry-limit"));
    f.send("change", { ...f.exact(), commit: String(round).repeat(40), correction: fix(w.commit, [id], remedy) });
  }
  f.accept(); f.review([]);
  assert.equal(f.call(["integration", "W"]).ready, true);
});

test("same SHA after upstream replacement requires a fresh review and evaluation with unchanged strategies", (t) => {
  const f = fixture(t);
  const [w, r, e] = f.team;
  f.approve([f.spec("U"), { ...w, deps: ["U"] }, r, e]);
  const accept = () => {
    const exact = { id: "U", attempt: f.last("U").key, commit: f.get("U").commit };
    f.send("check", { ...exact, pass: true, proof: "checked input" });
    f.send("accept", { ...exact, reason: "verified input" });
  };
  f.run("U", f.base); accept();
  f.run("W", f.base); f.accept(); f.review([]);
  const first = f.get("R").evaluation;
  f.send("change", { id: "U", attempt: f.last("U").key, commit: "a".repeat(40) });
  accept();
  f.run("W", f.base, "unchanged output", { strategy: "verify updated input" });
  f.accept();
  assert.equal(f.call(["integration", "W"]).ready, false);
  f.review([]);
  const second = f.get("R").evaluation;
  assert.notEqual(second.evidenceDigest, first.evidenceDigest);
  assert.notEqual(second.evaluatorAttempt, first.evaluatorAttempt);
  assert.equal(f.call(["integration", "W"]).ready, true);
});

test("attended defer-only result waits across restart and resumes on the exact owner decision", (t) => {
  const f = fixture(t);
  f.approve([...f.team, { ...f.spec("next"), deps: ["W"] }, f.spec("independent")]);
  f.run("W", f.base); f.accept();
  const review = f.review([priority("minor", "modest")]);
  assert.deepEqual(f.ready(), ["independent"]);
  assert.deepEqual(f.call(["increments"]).ready, []);
  const req = f.call(["deferral-request"], { id: "W", review, finding: "minor" });
  const decision = { ...req, decision: "approve-defer", authority: "owner", reason: "agreed follow-up" };
  f.send(req.op, { ...decision, authority: "lead" }, /owner/);
  f.send(req.op, decision);
  assert.deepEqual(f.ready(), ["next", "independent"]);
  assert.deepEqual(f.call(["increments"]).ready, ["W"]);
  const w = f.get("W");
  assert.ok(w.reviews[0].reject);
  assert.equal(w.resolved, undefined);
  assert.equal(f.call(["morning"]).ledger[0].authority, "owner");
});

for (const previous of [false, true])
  test("cleared check retires an unclaimed queue with " + (previous ? "used" : "new") + " evaluator", (t) => {
    const f = fixture(t);
    f.approve();
    f.run("W", f.base);
    if (previous) { f.accept(); f.review([]); }
    f.send("check", { ...f.exact(), pass: false, proof: "port occupied" });
    f.send("queue-continuation", { id: "W", attempt: f.last("W").key });
    assert.deepEqual(f.ready(), ["E"]);
    f.accept();
    assert.equal(f.call(["morning"]).continuations.pending, 0);
    f.run("R", f.base, "verified", { strategy: "recheck after freeing port" });
    const a = f.last("R");
    f.send("review", { ...f.exact(), reviewer: a.childThreadId, reviewerAttempt: a.key, proof: "verified",
      reject: false, findings: [], reviewEvidence: { version: 1, verdict: "approve", items: [], checksNotRun: [] } });
    assert.deepEqual(f.ready(), ["E"]);
    assert.equal(f.get("R").evaluation.status, "pending");
  });

test("cleared check leaves a claimed evaluator to reconcile against its original evidence", (t) => {
  const f = fixture(t);
  f.approve(); f.run("W", f.base);
  f.send("check", { ...f.exact(), pass: false, proof: "port occupied" });
  f.send("queue-continuation", { id: "W", attempt: f.last("W").key });
  f.reserve("E"); f.launch("E");
  f.accept();
  assert.equal(f.get("W").continuation.evaluatorAttempt, f.last("E").key);
  f.finish("E", f.base, "{}");
  assert.equal(f.get("W").continuation.status, "unavailable");
  f.review([]);
  assert.equal(f.call(["integration", "W"]).ready, true);
});

for (const withdraw of [true, false])
  test("cleared objection retires unclaimed progress work on " + (withdraw ? "withdrawal" : "deferral"), (t) => {
    const f = fixture(t);
    f.approve(); f.run("W", f.base); f.accept();
    const review = f.review([priority("rows", withdraw ? "substantial" : "modest")]);
    f.send("queue-continuation", { id: "W", attempt: f.last("W").key });
    if (withdraw) {
      f.send("resolve", { ...f.exact(), review, reviewer: f.last("R").childThreadId,
        reason: "wrong fixture", proof: "original reviewer verified both rows" });
      f.accept();
    } else {
      const req = f.call(["deferral-request"], { id: "W", review, finding: "rows" });
      f.send(req.op, { ...req, decision: "approve-defer", authority: "owner", reason: "follow up later" });
      assert.equal(f.call(["integration", "W"]).ready, true);
    }
    assert.equal(f.call(["morning"]).continuations.pending, 0);
    assert.equal(f.get("W").reviews[0].key, review);
  });

const outage = { kind: "outage", verdict: false, safeToReassign: true, proof: "outage before any verdict" };

function closeAndRestart(f) {
  const before = f.show();
  f.send("close", { reason: "done" });
  const closed = f.show();
  assert.equal(closed.phase, "closed");
  assert.deepEqual(closed.history.slice(0, -1), before.history);
  const { environment, project, lead } = closed;
  f.call(["event"], { environment, project, lead, rev: 0, op: "init", key: "next", goal: "next" });
  const session = closed.history[0].at;
  assert.equal(f.show().previousSession, session);
  const archive = join(f.repo, ".teamlead/v2/history", session.replaceAll(":", "-") + ".json");
  assert.deepEqual(JSON.parse(fs.readFileSync(archive)), closed);
}

for (const [kind, halt] of [["outage", false], ["refusal", true], ["provider-error", true], ["safety-flag", false]])
  test("settled review interruption allows close and same-lead restart - " + kind, (t) => {
    const f = fixture(t);
    f.approve(); f.run("W", f.base); f.accept();
    f.reserve("R"); f.launch("R");
    f.send("close", { reason: "still live" }, /Reconcile live/);
    const interruption = { ...outage, kind, proof: kind + " before verdict" };
    f.finish("R", null, null, halt ? "interrupted" : "failed", { interruption });
    if (halt) f.send("halt", { reason: "owner stopped" });
    assert.equal(f.last("R").interruption.kind, kind);
    closeAndRestart(f);
  });

test("close checks native history independently of a saved interrupted review", (t) => {
  const f = fixture(t);
  f.approve(); f.run("W", f.base); f.accept();
  f.reserve("R"); f.launch("R");
  f.finish("R", null, null, "failed", { interruption: outage });
  const file = join(f.repo, ".teamlead/v2/board.json");
  const saved = fs.readFileSync(file);
  for (const change of [
    (e) => (e.native.hasPendingChildRuns = true),
    (e) => (e.native.hasPendingQuestion = true),
    (e) => (e.native.workState = "working"),
    (e) => (e.native.status = "running"),
    (e) => (e.clientRequestId = "different"),
    (e) => e.rev--,
    (e) => (e.session = "other"),
    (e) => (e.id = "W"),
    (e) => (e.op = "note"),
    (e, a) => (a.runId = "different"),
    (e, a) => (a.state = "cancelled"),
    (e, a, worker) => delete worker.commit,
    (e, a, worker) => delete worker.result,
  ]) {
    const board = JSON.parse(saved);
    const row = board.history.at(-1);
    const completion = board.history.find((h) => JSON.parse(h.payload).op === "reconcile");
    const event = JSON.parse(row.payload);
    const worker = JSON.parse(completion.payload);
    change(event, board.tasks.find((t) => t.id === "R").attempts[0], worker);
    row.payload = JSON.stringify(event);
    completion.payload = JSON.stringify(worker);
    fs.writeFileSync(file, JSON.stringify(board));
    f.send("close", { reason: String(change) }, /unresolved work/);
  }
  fs.writeFileSync(file, saved);
  closeAndRestart(f);
});

for (const scenario of ["amend while running", "amend after interruption", "corrected result"])
  test("review rotation pins the current accepted result - " + scenario, (t) => {
    const f = fixture(t);
    const amend = () => f.approve([...f.team, f.spec("extra")], { unattended: true });
    f.approve(f.team, { unattended: true }); f.run("W", f.base); f.accept();
    f.reserve("R"); f.launch("R");
    if (scenario === "amend while running") amend();
    f.finish("R", null, null, "failed", { interruption: outage });
    if (scenario === "amend after interruption") amend();
    f.judge("R", { decision: "redirect", direction: "use an independent provider" });
    const request = (refusal) => f.call(["rotation-request"], { id: "R", catalog }, refusal);
    if (scenario === "corrected result") {
      const old = request();
      f.send("check", { ...f.exact(), pass: false, proof: "late regression" });
      request(/No eligible/);
      f.judge("W", { decision: "redirect", direction: "read both rows" });
      f.send("change", { ...f.exact(), commit: "b".repeat(40), correction: fix(f.base, []) });
      request(/No eligible/);
      f.accept();
      f.send(old.op, { ...old, rev: f.show().revision }, /replacement/);
      assert.match(f.call(["morning"]).tasks.find((t) => t.id === "R").next, /fresh/i);
    }
    const reason = f.call(["ready"]).blocked.find((row) => row.id === "R").reason;
    assert.equal(reason, f.call(["morning"]).tasks.find((row) => row.id === "R").next);
    f.reserve("R", { strategy: "use an independent provider" }, /reassign/);
    const result = request();
    assert.equal(result.commit, f.exact().commit);
    assert.equal(result.proposal, f.show().proposal.key);
    const [r, e] = result.assignments;
    assert.deepEqual(new Set([r.driverKind, e.driverKind]), new Set(["alternate", "judge"]));
    f.send(result.op, result);
    assert.ok(f.ready().includes(r.id));
    f.review([], {}, r.id, e.id);
    assert.equal(f.last(r.id).reviewedResult, f.last("W").resultRev);
    assert.equal(f.call(["integration", "W"]).ready, true);
  });

function interruptedReview(f) {
  f.approve(f.team, { unattended: true }); f.run("W", f.base); f.accept();
  f.reserve("R"); f.launch("R"); f.finish("R", null, null, "failed", { interruption: outage });
  f.judge("R", { decision: "redirect", direction: "use an independent provider" });
  return f.call(["rotation-request"], { id: "R", catalog });
}

function rotate(f) {
  const request = interruptedReview(f);
  f.send(request.op, request);
  return request.assignments;
}

test("a second settled interruption on the replacement review permits close", (t) => {
  const f = fixture(t);
  const [r] = rotate(f);
  f.reserve(r.id); f.launch(r.id);
  f.finish(r.id, null, null, "failed", { interruption: outage });
  assert.equal(f.last("R").interruption.kind, "outage");
  assert.equal(f.last(r.id).interruption.kind, "outage");
  closeAndRestart(f);
});

for (const reserved of [false, true])
  test("rotation follows a correction before launch - " + (reserved ? "released reservation" : "planned"), (t) => {
    const f = fixture(t);
    const [r, e] = rotate(f);
    const prior = f.last("R");
    const replaces = f.get(r.id).replaces;
    if (reserved) f.reserve(r.id);
    f.send("check", { ...f.exact(), pass: false, proof: "late regression" });
    f.judge("W", { decision: "redirect", direction: "read both rows" }, e.id, { capacity: clearCapacity(catalog) });
    const commit = "b".repeat(40);
    f.send("change", { ...f.exact(), commit, correction: fix(f.base, []) });
    if (!reserved) f.reserve(r.id, {}, /Replacement review evidence changed/);
    f.accept();
    if (reserved) {
      f.launch(r.id, {}, /Stale or claimed reservation/);
      const old = f.last(r.id);
      assert.equal(old.launch, undefined);
      f.send("observe", { id: r.id, attempt: old.key, state: "cancelled", reason: "unused stale reservation" });
    }
    f.call(["startup"]);
    assert.deepEqual(f.ready(), [r.id]);
    f.review([], {}, r.id, e.id);
    assert.equal(f.get(r.id).pins.W, commit);
    assert.equal(f.last(r.id).reviewedResult, f.last("W").resultRev);
    assert.equal(f.get(r.id).attempts.length, reserved ? 2 : 1);
    assert.deepEqual(f.last("R"), prior);
    assert.deepEqual(f.get(r.id).replaces, replaces);
    assert.equal(f.call(["integration", "W"]).ready, true);
  });

test("rotation requires a new reservation even when the corrected SHA returns to the original", (t) => {
  const f = fixture(t);
  const [r, e] = rotate(f);
  f.reserve(r.id);
  for (const commit of ["b".repeat(40), f.base]) {
    f.send("change", { ...f.exact(), commit });
    f.accept();
  }
  assert.equal(f.get(r.id).pins.W, f.exact().commit);
  assert.notEqual(f.last(r.id).reviewedResult, f.last("W").resultRev);
  f.launch(r.id, {}, /Replacement review evidence changed/);
  f.send("observe", { id: r.id, attempt: f.last(r.id).key, state: "cancelled", reason: "unused" });
  f.review([], {}, r.id, e.id);
  assert.equal(f.last(r.id).reviewedResult, f.last("W").resultRev);
  assert.equal(f.call(["integration", "W"]).ready, true);
});

test("rotation cannot reserve a released replacement for an omitted worker or excluded provider", (t) => {
  const f = fixture(t);
  const [r, e] = rotate(f);
  f.reserve(r.id);
  f.send("observe", { id: r.id, attempt: f.last(r.id).key, state: "cancelled", reason: "unused" });
  f.send("propose", { tasks: [f.team[0], r, e], exclude: { providers: [r.target.providerInstanceId] } }, /excluded/);
  f.approve([r, e]);
  assert.ok(!f.ready().includes(r.id));
  f.reserve(r.id, {}, /approved assignment/);
  f.approve([f.team[0], r, f.spec("E2", "evaluation", "reviewer", [r.id])]);
  f.reserve(r.id, {}, /independent replacement pair/);
  f.approve([f.team[0], r, e]);
  assert.deepEqual(f.ready(), [r.id]);
});

test("rotation rejects a stale worker pin and an unapproved interrupted attempt independently", (t) => {
  const f = fixture(t);
  assert.equal(interruptedReview(f).commit, f.base);
  const request = (error) => f.call(["rotation-request"], { id: "R", catalog }, error);
  const path = join(f.repo, ".teamlead/v2/board.json");
  const board = f.show();
  const reviewer = board.tasks.find((v) => v.id === "R");
  reviewer.pins.W = "c".repeat(40);
  fs.writeFileSync(path, JSON.stringify(board));
  request(/No eligible/);
  reviewer.pins.W = f.base;
  // Leave the continuation evidence intact so only the approval check can refuse this route.
  reviewer.attempts.at(-1).target.model = "unapproved";
  fs.writeFileSync(path, JSON.stringify(board));
  request(/No eligible/);
});

test("rotation rejects a replacement with no matching historical acceptance", (t) => {
  const f = fixture(t);
  const [r] = rotate(f);
  assert.deepEqual(f.ready(), [r.id]);
  const board = f.show();
  const original = JSON.stringify(board);
  board.tasks.find((v) => v.id === r.id).replaces.commit = "c".repeat(40);
  const path = join(f.repo, ".teamlead/v2/board.json");
  fs.writeFileSync(path, JSON.stringify(board));
  f.reserve(r.id, {}, /Replacement review evidence changed/);
  fs.writeFileSync(path, original);
  f.send("change", { ...f.exact(), commit: "b".repeat(40) });
  f.accept();
  assert.deepEqual(f.ready(), [r.id]);
  const corrected = f.show();
  corrected.tasks.find((v) => v.id === "W").decisions.shift();
  fs.writeFileSync(path, JSON.stringify(corrected));
  f.reserve(r.id, {}, /Replacement review evidence changed/);
});

function release(f, refusal) {
  f.send("observe", { id: "W", attempt: f.last("W").key, state: "cancelled", reason: "unused" }, refusal);
}

for (const owner of [true, false])
  test("unused retry returns the exact " + (owner ? "owner" : "evaluator") + " direction only", (t) => {
    const f = fixture(t);
    f.approve([{ ...f.spec("W"), reviewWorkflow: "pull-request" }, f.spec("E", "evaluation", "judge", ["W"])]);
    f.reserve("W"); f.launch("W"); f.finish("W", null, null, "failed");
    const direction = "stream rows only";
    f.judge("W", owner ? { decision: "stop" } : { decision: "redirect", direction });
    if (owner) {
      const req = f.call(["continuation-request"], { id: "W" });
      f.send(req.op, { ...req, authority: "owner", decision: "continue", direction, reason: "one narrow try" });
    }
    const wrong = () => f.reserve("W", { strategy: "delete and rebuild the index" }, /exact evaluated/);
    wrong();
    const approved = { strategy: direction };
    for (let i = 0; i < 2; i++) {
      f.reserve("W", approved);
      assert.equal(f.get("W").continuation.consumedBy, f.last("W").key);
      release(f);
      assert.deepEqual(f.ready(), ["W"]);
      wrong();
      assert.equal(f.call(["morning"]).tasks.find((v) => v.id === "W").plan.direction, direction);
    }
    f.reserve("W", approved); f.launch("W");
    release(f, /Reconcile/);
    const launched = f.last("W").key;
    f.finish("W", null, null, "failed");
    assert.equal(f.get("W").continuation.consumedBy, launched);
    f.reserve("W", { strategy: "another approach" }, /continuation/);
  });

test("unused correction retains full obligations and charges exactly once at the limit", (t) => {
  const f = fixture(t, { limit: 1 });
  f.approve(); f.run("W", f.base); f.accept();
  f.review([priority("rows")], { decision: "continue", nextStrategy: "read both rows", reason: "confirmed" });
  const retry = { strategy: "reproduce the missing row", correction: fix(f.base, ["rows"]) };
  f.reserve("W", retry); release(f);
  assert.deepEqual(f.ready(), ["W"]);
  f.reserve("W", { strategy: retry.strategy }, /Supply correction/);
  f.reserve("W", { ...retry, correction: fix(f.base, []) }, /correction.findings/);
  f.reserve("W", { ...retry, strategy: "rewrite index" }, /exact evaluated/);
  f.reserve("W", { strategy: "read both rows", correction: fix(f.base, ["rows"], "rewrite index") }, /exact evaluated/);
  f.reserve("W", { strategy: "rewrite index", correction: fix(f.base, ["rows"], "rewrite index") }, /exact evaluated/);
  f.run("W", "b".repeat(40), "corrected", retry);
  const w = f.get("W");
  assert.equal(w.corrections, 1);
  assert.deepEqual(w.remedies.map((r) => r.attempt), [f.last("W").key]);
  assert.equal(w.evaluations[0].continuation.consumedBy, f.last("W").key);
  f.accept(); f.review([]);
  assert.equal(f.call(["integration", "W"]).ready, true);
});

test("protocol upgrade refuses an active native attempt until settlement", (t) => {
  const f = fixture(t);
  const prior = f.show();
  delete prior.runProtocol;
  prior.cap = 7;
  fs.writeFileSync(join(f.repo, ".teamlead/v2/board.json"), JSON.stringify(prior));
  f.approve(); f.reserve("W"); f.launch("W");
  const proposal = f.send("propose", { tasks: f.team, upgrade: true }).key;
  const { digest: proposalDigest, settingsDigest } = f.show().proposal;
  const decision = { proposal, proposalDigest, settingsDigest, reason: "upgrade" };
  f.send("approve", decision, /Reconcile active/);
  f.finish("W", f.base);
  f.send("approve", decision);
  assert.equal(f.show().runProtocol, 3);
});

test("an amendment omitting the interrupted pair cannot authorize its rotation", (t) => {
  const f = fixture(t);
  f.approve(); f.run("W", f.base); f.accept();
  f.reserve("R"); f.launch("R"); f.finish("R", null, null, "failed", { interruption: outage });
  f.judge("R", { decision: "redirect", direction: "use an independent provider" });
  f.approve([f.spec("R2", "review", "alternate", ["W"]), f.spec("E2", "evaluation", "judge", ["R2"])]);
  f.call(["rotation-request"], { id: "R", catalog }, /No eligible/);
  assert.doesNotMatch(f.call(["morning"]).tasks.find((v) => v.id === "R").next, /rotation-request/);
  assert.deepEqual(f.ready(), ["R2"]);
});

test("released correction after a failed check revalidates the baseline and peer evidence", (t) => {
  const f = fixture(t, { limit: 1 });
  f.approve([...f.team, f.spec("peer")]);
  f.run("W", f.base);
  f.send("check", { ...f.exact(), pass: false, proof: "export missing a row" });
  const direction = "read both rows";
  const retry = { strategy: direction, correction: fix(f.base, []) };
  f.judge("W", { decision: "redirect", direction });
  f.reserve("W", retry); release(f);
  f.reserve("W", { ...retry, correction: fix("a".repeat(40), []) }, /baseline/);
  f.reserve("peer", { strategy: "separate export" }); f.launch("peer"); f.finish("peer", null, null, "failed");
  f.reserve("W", retry, /continuation/);
  const fresh = f.judge("W", { decision: "redirect", direction: "batch rows" });
  assert.equal(fresh.status, "complete", fresh.reason);
  f.reserve("W", retry, /exact evaluated/);
  f.reserve("W", { strategy: "batch rows", correction: fix(f.base, [], "batch rows") });
  assert.equal(f.get("W").corrections, 1);
});
