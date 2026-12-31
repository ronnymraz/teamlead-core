import assert from "node:assert/strict";
import test from "node:test";
import { apply, start } from "./teamlead-v2/policy.mjs";
import { integrationStatus } from "./teamlead-v2/integration.mjs";
import { statusSnapshot } from "./teamlead-v2/status.mjs";
import { readiness } from "./teamlead-v2/scheduling.mjs";
import { selectModel } from "./teamlead-v2/selection.mjs";
import { restore } from "./teamlead-v2/recovery.mjs";

const binding = { lead: "lead", environment: "local", project: "fixture" };
const base = "a".repeat(40);
const first = "b".repeat(40);
const target = (providerInstanceId) => ({
  providerInstanceId, model: providerInstanceId === "antigravity" ? "gemini-4-neon" : "model", options: {},
});
const catalog = {
  inheritedProviderInstanceId: "codex", inheritedModel: "model",
  providers: ["codex", "claude", "antigravity", "alias"].map((id) => ({
    providerInstanceId: id, driverKind: id === "alias" ? "ClAuDe" : id,
    canRunChildTask: true, models: [{ id: target(id).model }],
  })),
};
const task = (id, role, provider, deps = []) => ({
  id, role, deps, title: id, scope: "export", checks: "compare rows", repository: "/fixture",
  base, branch: "main", target: target(provider), why: "verified model",
});
const author = { ...task("W", "implementation", "codex"), reviewWorkflow: "teamlead" };
const review = task("R", "review", "claude", ["W"]);
const evaluation = task("E", "evaluation", "antigravity", ["R"]);
const blocker = (id) => ({
  id, disposition: "blocker", actor: "user", entryPoint: "export", source: "saved data",
  steps: ["export two rows"], impact: "missing data", expected: "two rows", observed: "one row",
  method: "controlled", runs: 1, failures: 1, control: "one row works", evidence: ["export.log"],
});
const priority = (id, benefit = "substantial") => ({
  id, exposure: "routine", severity: "material", recovery: "difficult", benefit, approach: "distinct",
  reason: "A valid selection loses the second row.",
});
const fix = (baseline, remedy = "Read both rows") => ({
  baseline, findings: ["data"], priorities: [priority("data")], cause: "off by one", remedy,
  reproduction: "second row missing", control: "one row works",
});

function team({ limit, leadIntegration, effort, upstream, pr, deliveryGroup } = {}) {
  let board = start({ ...binding, goal: "verify export", limit });
  let head = first;
  const env = {
    catalog, verifyBase: () => {},
    destination: () => ({ head, branch: "main", repository: "/fixture", dirty: false }),
  };
  if (effort) {
    env.catalog = structuredClone(catalog);
    env.catalog.providers[2].models[0].options = [{ id: "thought_level", values: ["high"] }];
  }
  const get = (id) => board.tasks.find((t) => t.id === id);
  const last = (id) => get(id).attempts.at(-1);
  const send = (op, data = {}) => {
    const e = { ...binding, op, key: op + board.revision, rev: board.revision,
      ...(board.revision && { session: board.history[0].at }), ...data };
    apply(board, e, env);
    return e;
  };
  send("init");
  const assignments = structuredClone([leadIntegration ? { ...author, leadIntegration } : author, review, evaluation]);
  if (pr) {
    assignments[0].reviewWorkflow = "pull-request";
    if (deliveryGroup) assignments[0].deliveryGroup = deliveryGroup;
    assignments[0].writePaths = ["export"];
    env.destination = () => ({ head: base, branch: "main" });
  }
  if (effort) assignments[2].target.options.thought_level = effort;
  if (upstream) {
    assignments[0].deps = ["U"];
    assignments.unshift(task("U", "implementation", "codex"));
  }
  const proposal = send("propose", { tasks: assignments }).key;
  send("approve", { proposal, reason: "approved exact assignments" });
  const reserve = (id, extra = {}) => send("reserve", {
    id, proposal, base, target: get(id).assignment.target, strategy: "method " + board.revision,
    why: "test", attempt: last(id)?.key, ...extra,
  });
  const launch = (id) => send("launch", { id, proposal, attempt: last(id).key });
  const finish = (id, commit, result = "done", overrides = {}) => {
    const a = last(id);
    send("reconcile", {
      id, commit, attempt: a.key, result, executedModel: a.target.model,
      source: "wake", clientRequestId: a.clientRequestId,
      native: { taskId: a.key + "-task", childThreadId: a.key + "-thread", childRunId: a.key + "-run",
        status: "completed", workState: "result_available", hasPendingChildRuns: false },
      ...overrides,
    });
  };
  const run = (id, commit) => { reserve(id); launch(id); finish(id, commit); };
  const exact = () => ({ id: "W", attempt: last("W").key, commit: get("W").commit });
  const verify = () => {
    send("check", { ...exact(), pass: true, proof: "compared rows" });
    send("accept", { ...exact(), reason: "verified" });
  };
  const acceptUpstream = () => {
    const result = { id: "U", attempt: last("U").key, commit: get("U").commit };
    send("check", { ...result, pass: true, proof: "tested upstream" });
    send("accept", { ...result, reason: "ready" });
  };
  if (upstream) {
    run("U", "c".repeat(40));
    acceptUpstream();
  }
  if (leadIntegration) send("integration-result", { id: "W", proposal, result: "combined", commit: head });
  else run("W", first);
  verify();
  const judge = (items = []) => {
    run("R", get("W").commit);
    const findings = items.filter((item) => item.disposition === "blocker").map(({ id }) => id);
    return send("review", {
      ...exact(), reviewer: last("R").childThreadId, reviewerAttempt: last("R").key,
      proof: "export trace " + board.revision, reject: !!findings.length, findings,
      reviewEvidence: { version: 1, verdict: findings.length ? "block" : "approve", items, checksNotRun: [] },
    });
  };
  const report = (priorities = [], fields = {}) => {
    const { commit, review, reviewerAttempt, evidenceDigest } = get("R").evaluation;
    return JSON.stringify({ commit, review, reviewerAttempt, evidenceDigest, priorities,
      proof: "checked export independently", ...fields });
  };
  const evaluate = (priorities, fields, overrides) => {
    reserve("E");
    launch("E");
    finish("E", get("W").commit, report(priorities, fields), overrides);
  };
  const change = (commit, correction) => {
    head = commit;
    return send("change", { ...exact(), commit, correction });
  };
  return {
    get board() { return board; }, get, env, send, reserve, launch, finish, run, acceptUpstream, judge, verify, evaluate,
    report, exact, change, status: () => integrationStatus(board, "W"),
    restart: () => { board = JSON.parse(JSON.stringify(board)); },
    ready: () => readiness(board, [], { catalog: env.catalog }).ready,
  };
}

test("planner refuses missing, aliased and ineligible roles and selects an independent third driver", () => {
  const b = start({ ...binding, goal: "test" });
  for (const tasks of [[author], [author, review], [author, review, { ...evaluation, deps: ["W"] }],
    [author, { ...review, target: author.target }, evaluation],
    ...["codex", "claude", "alias"].map((id) => [author, review, { ...evaluation, target: target(id) }])])
    assert.throws(() => apply(b, { ...binding, op: "propose", key: "p", rev: 0, tasks }, { catalog }),
      /independent review|third provider/);
  const input = { catalog, role: "evaluation", complexity: "high",
    implementationProvider: "codex", reviewerProvider: "claude" };
  assert.deepEqual(selectModel(input).target, evaluation.target);
  assert.equal(selectModel({ ...input, preferred: target("alias") }).target, null);
  assert.equal(selectModel({ ...input, reviewerProvider: undefined }).target, null);
  assert.equal(selectModel({ ...input, exclude: { providers: ["antigravity"] } }).target, null);
});

for (const leadIntegration of [false, true]) {
  test("clean review survives restart and requires exactly one evaluator launch, lead=" + leadIntegration, () => {
    const f = team({ leadIntegration });
    assert.deepEqual(f.ready(), ["R"]);
    const review = f.judge();
    f.restart();
    assert.equal(apply(f.board, review), false);
    assert.match(restore(f.board, binding.lead), /1 pending/);
    assert.deepEqual(f.ready(), ["E"]);
    assert.equal(f.status().action, "evaluate");
    const items = statusSnapshot(f.board).tasks.items;
    assert.equal(items[1].evaluation, "pending");
    assert.ok(!items[2].blockers.includes("dependency"));
    assert.throws(() => f.change("c".repeat(40)), /evaluation/);
    assert.throws(() => f.send("delivery", f.exact()), /evaluation/);
    f.reserve("E");
    const claim = f.launch("E");
    f.restart();
    assert.throws(() => apply(f.board, claim), /already claimed/);
    assert.deepEqual(f.ready(), []);
    f.finish("E", first, f.report());
    assert.equal(f.status().ready, true);
    assert.deepEqual(f.get("R").evaluation.decisions, []);
    const checked = { id: "E", attempt: f.get("R").evaluation.evaluatorAttempt, commit: first };
    f.send("check", { ...checked, unavailable: true, proof: "probe offline" });
    assert.equal(f.status().ready, false);
    f.send("check", { ...checked, pass: true, proof: "probe restored" });
    assert.equal(f.status().ready, true);
    assert.deepEqual(f.ready(), []);
    f.get("W").reviews[0].proof = "changed evidence";
    assert.equal(f.status().ready, false);
  });
}

test("a failed, stale or incomplete evaluator stays unavailable until an explicit retry", () => {
  for (const [data, native] of [
    [{ evidenceDigest: "different" }], [{ reviewerAttempt: "earlier" }], [{ proof: "" }],
    [{ commit: base }], [{} , { executedModel: "substituted" }], [{} , { commit: base }],
    [{}, { native: { taskId: "failed", childThreadId: "x", status: "failed",
      workState: "result_available", hasPendingChildRuns: false } }],
    [{}, { native: { taskId: "wrong", childThreadId: binding.lead, status: "completed",
      workState: "result_available", hasPendingChildRuns: false } }],
  ]) {
    const f = team();
    f.judge([blocker("data")]);
    f.evaluate([priority("data")], data, native);
    assert.equal(f.get("R").evaluation.status, "unavailable");
    assert.deepEqual(f.ready(), []);
    assert.throws(() => f.change(base, fix(first)), /unavailable/);
    const { review, reviewerAttempt, commit } = f.get("R").evaluation;
    f.send("retry-evaluation", { id: "R", review, reviewerAttempt, commit, reason: "model restored" });
    f.evaluate([priority("data")]);
    assert.equal(f.get("R").evaluation.status, "complete");
  }
});

test("provider outages, incomplete priorities and low benefit never authorize a first correction", () => {
  const f = team();
  f.judge([blocker("data")]);
  const { review, reviewerAttempt, commit } = f.get("R").evaluation;
  const ref = { id: "R", review, reviewerAttempt, commit, reason: "provider offline" };
  f.send("evaluation-unavailable", ref);
  assert.deepEqual(f.ready(), []);
  f.send("retry-evaluation", { ...ref, reason: "provider restored" });
  f.evaluate([]);
  assert.equal(f.get("R").evaluation.status, "unavailable");
  f.send("retry-evaluation", { ...ref, reason: "returned complete priorities" });
  f.evaluate([priority("data", "modest")]);
  assert.equal(f.status().action, "clarify");
  assert.throws(() => f.change(base, fix(first)), /fix-now/);
  assert.throws(() => f.reserve("W", { correction: fix(first) }), /fix-now/);
  assert.equal(f.get("W").corrections, 0);
  assert.deepEqual(f.ready(), []);
});

test("adaptive rechecks support a third correction but retain explicit caps and remedy history", () => {
  for (const limit of [undefined, 2]) {
    const f = team({ limit });
    for (let round = 0; round < 3; round++) {
      f.judge([blocker("data")]);
      f.evaluate([priority("data")]);
      const next = "cde"[round].repeat(40);
      const baseline = f.get("W").commit;
      if (limit && round === 2) {
        assert.throws(() => f.change(next, fix(baseline, "third approach")), /limit/);
        break;
      }
      if (round) assert.throws(() => f.change(next, fix(baseline, "method 0")), /already failed/);
      f.change(next, fix(baseline, "method " + round));
      f.verify();
      assert.equal(f.status().ready, false);
    }
    assert.equal(f.get("W").corrections, limit ?? 3);
    if (!limit) {
      f.judge();
      f.evaluate([]);
      assert.equal(f.status().ready, true);
      assert.equal(f.get("W").evaluations.length, 4);
    }
  }
});

test("mixed reports retain objections across corrections, even after a clean recheck", () => {
  const f = team();
  f.judge([blocker("data"), blocker("minor"), { id: "style", disposition: "observation", reason: "optional" }]);
  f.evaluate([priority("data"), priority("minor", "modest")]);
  assert.deepEqual(f.get("R").evaluation.decisions.map((d) => d.decision), ["fix-now", "defer", "dismiss"]);
  f.change("d".repeat(40), fix(first));
  f.verify();
  f.judge();
  f.evaluate([]);
  assert.equal(f.status().ready, false);
  assert.deepEqual(f.status().revisit, ["minor"]);
  assert.equal(f.status().priorObjections.length, 1);
});

test("evaluation cannot lift disputes, assessment holds or mandatory check failures", () => {
  const f = team();
  const ids = ["data", "trace", "clock", "queue"];
  const verdict = f.judge(ids.map(blocker));
  f.send("dispute", { ...f.exact(), review: verdict.key, findings: ["data"],
    reason: "probe passed", proof: "four controls passed" });
  f.evaluate(ids.map((id) => priority(id)));
  assert.equal(f.status().action, "assess");
  assert.throws(() => f.change(base, fix(first)), /changed result/);
  f.send("assess", { ...f.exact(), reviewer: "fresh", model: "gemini-4-neon", proof: "checked", hold: false });
  assert.equal(f.status().action, "clarify");
  assert.throws(() => f.change(base, fix(first)), /disputed/);
  f.send("check", { ...f.exact(), pass: false, proof: "failed export" });
  f.send("resolve", { ...f.exact(), review: verdict.key, reviewer: verdict.reviewer,
    proof: "fixture mismatch", reason: "reviewer withdrew report" });
  assert.equal(f.status().disposition.check, "failed");
  assert.equal(f.status().ready, false);
});

test("route drift, tampered priorities and missing evaluator proof cannot unlock delivery", () => {
  for (const mutate of [
    (f) => { f.get("E").attempts[0].executedModel = "other"; },
    (f) => { f.get("E").attempts[0].target.providerInstanceId = "claude"; },
    (f) => { f.get("E").attempts[0].result = "{}"; },
    (f) => { f.get("W").evaluations[0].decisions.push({ id: "made-up" }); },
  ]) {
    const f = team();
    f.judge();
    f.evaluate([]);
    assert.equal(f.status().ready, true);
    mutate(f);
    assert.equal(f.status().ready, false);
  }
  const t = team();
  t.judge();
  t.evaluate([], {}, { native: { taskId: "drift", childThreadId: "drift", status: "completed",
    providerInstanceId: "claude", workState: "result_available", hasPendingChildRuns: false } });
  assert.equal(t.get("R").evaluation.status, "unavailable");
});

test("a legacy numeric limit changes only with explicit permission and exact extension", () => {
  const f = team({ limit: 0 });
  f.judge([blocker("data")]);
  f.evaluate([priority("data")]);
  delete f.board.evaluationPolicy;
  f.restart();
  assert.equal(f.status().remaining, 0);
  f.send("permission", { limit: "unlimited", reason: "owner lifted the team ceiling" });
  assert.equal(f.status().remaining, 0);
  f.send("extend", { targets: [f.exact()], rounds: "unlimited", reason: "owner approved this attempt" });
  assert.equal(f.status().remaining, "unlimited");
  f.send("permission", { limit: null, reason: "revoked" });
  assert.equal(f.status().remaining, 0);
});

test("Antigravity can report its approved thought level without changing the model", () => {
  for (const [executedModel, level, valid] of [
    ["gemini-4-neon-high", "high", true],
    ["gemini-4-neon", "high", true],
    ["gemini-4-neon-low", "high", false],
    ["gemini-4-neon-high", "low", false],
    ["gemini-4-pro-high", "high", false],
  ]) {
    const f = team({ effort: "high" });
    f.judge();
    f.evaluate([], {}, { executedModel, actualOptions: [{ id: "thought_level", value: level }] });
    assert.equal(f.get("R").evaluation.status, valid ? "complete" : "unavailable");
    assert.equal(f.status().ready, valid);
    assert.equal(f.get("E").attempts[0].executedModel, executedModel);
    if (valid) assert.equal(statusSnapshot(f.board).tasks.items[2].model.matches, true);
  }
  const f = team();
  f.judge();
  f.evaluate([], {}, { executedModel: "gemini-4-neon-high" });
  assert.equal(f.status().ready, false);
});

test("an upstream change preserves evaluation of the pinned report but requires fresh downstream work", () => {
  for (const phase of ["pending", "reserved", "running", "complete"]) {
    const f = team({ upstream: true });
    f.judge();
    if (phase !== "pending") f.reserve("E");
    if (phase === "running" || phase === "complete") f.launch("E");
    if (phase === "complete") f.finish("E", first, f.report());
    f.send("change", { id: "U", attempt: f.get("U").attempts[0].key, commit: "d".repeat(40) });
    f.acceptUpstream();
    f.restart();
    assert.equal(f.get("W").stale, true);
    if (phase !== "complete") {
      assert.throws(() => f.reserve("W"), /evaluation/);
      if (phase === "pending") {
        assert.ok(f.ready().includes("E"));
        f.reserve("E");
      }
      if (phase !== "running") f.launch("E");
      f.finish("E", first, f.report());
    }
    assert.equal(f.get("R").evaluation.status, "complete");
    assert.equal(f.status().ready, false);
    assert.ok(f.ready().includes("W"));
    f.run("W", first);
    f.verify();
    assert.equal(f.status().ready, false);
    f.judge();
    assert.equal(f.status().action, "evaluate");
    f.evaluate([]);
    assert.equal(f.status().ready, true);
  }
});

test("only a verified transfer of the reviewed head on the published PR can skip a lead result", () => {
  const f = team({ pr: true });
  f.judge();
  f.evaluate([]);
  const intent = f.send("increment", {
    ...f.exact(), proposal: f.board.proposal.key, proposalDigest: f.board.proposal.digest,
    status: "intent", authority: "open-pr", reason: "approved", proof: "preflight",
    expectedBranch: "main", expectedHead: base, prHead: first,
  });
  const commit = "c".repeat(40);
  const snapshot = {
    commit: first, integration: { commit, head: "d".repeat(40) },
    destination: { repo: "/published", branch: "main", containsIntegration: true },
    transfer: { kind: "squash", base, commit, matches: true },
  };
  const capture = (data) => {
    f.env.captureDelivery = () => data;
    f.send("delivery", f.exact());
  };
  assert.throws(() => capture(snapshot), /lead integration/);
  f.send("increment", { ...f.exact(), status: "pr-open", intentKey: intent.key, prHead: first,
    prUrl: "https://forge.example.invalid/test/pull/1", proof: "confirmed" });
  for (const patch of [
    { destination: null },
    { destination: { ...snapshot.destination, containsIntegration: false } },
    { destination: { ...snapshot.destination, branch: "other" } },
    { transfer: { ...snapshot.transfer, matches: false } },
    { transfer: { ...snapshot.transfer, kind: "transfer" } },
    { transfer: { ...snapshot.transfer, groupHead: base } },
    { transfer: { ...snapshot.transfer, commit: base } },
  ]) assert.throws(() => capture({ ...snapshot, ...patch }), /lead integration/);
  capture(snapshot);
  assert.equal(f.get("W").delivery.snapshot.integration.commit, commit);
});

test("a reviewed owner merge can be observed before adoption without giving PR authority", () => {
  const commit = "c".repeat(40);
  const head = "d".repeat(40);
  const snapshot = {
    commit: first, capturedAt: new Date().toISOString(),
    worker: { repo: "/worker", commit: first, head: first },
    integration: { repo: "/fixture", branch: "main", commit, head },
    destination: { repo: "/published", branch: "main", head, containsIntegration: true },
    transfer: { kind: "squash", base, commit, expectedHead: base, tree: first, actualTree: first, matches: true },
  };
  const capture = (f, patch = {}) => {
    f.env.captureDelivery = () => ({ ...snapshot, ...patch });
    f.send("delivery", f.exact());
  };
  for (const options of [{}, { pr: true, deliveryGroup: "group" }]) {
    const f = team(options);
    f.judge();
    f.evaluate([]);
    assert.throws(() => capture(f), /lead integration/);
  }
  const f = team({ pr: true });
  f.judge();
  assert.throws(() => capture(f), /evaluat/i);
  f.evaluate([]);
  f.env.destination = () => ({ head, branch: "main" });
  for (const patch of [
    { destination: null },
    { destination: { ...snapshot.destination, branch: "other" } },
    { destination: { ...snapshot.destination, containsIntegration: false } },
    { transfer: { ...snapshot.transfer, base: head } },
    { transfer: { ...snapshot.transfer, matches: false, actualTree: head } },
    { transfer: { ...snapshot.transfer, groupHead: base } },
  ]) assert.throws(() => capture(f, patch), /lead integration/);
  capture(f);
  assert.equal(f.get("W").increment?.pr, undefined);
  const adopt = (prHead) => f.send("increment", {
    ...f.exact(), proposal: f.board.proposal.key, proposalDigest: f.board.proposal.digest,
    status: "adopt-merged", expectedBranch: "main", expectedHead: head, integrationCommit: commit,
    prHead, prUrl: "https://forge.example.invalid/test/pull/1", proof: "verified host merge",
  });
  assert.throws(() => adopt(base), /existing merged PR/);
  adopt(first);
  assert.equal(f.get("W").increment.pr.status, "merged");
});
