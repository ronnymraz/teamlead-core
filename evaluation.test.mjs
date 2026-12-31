import assert from "node:assert/strict";
import test from "node:test";
import { applyDeferralDecision, deferralRequest, pendingDeferrals } from "./teamlead-v2/deferral.mjs";
import {
  CONTINUATION_PROTOCOL_VERSION,
  OWNER_CONTINUATION_DECISIONS,
  applyContinuationResolution,
  consumeContinuationDecision,
  continuationAvailability,
  continuationCounts,
  continuationCurrent,
  continuationGate,
  continuationReady,
  continuationResolutionRequest,
  isContinuationProtocolActive,
  queueContinuationEvaluation,
  reserveContinuationEvaluation,
  settleContinuationEvaluation,
  validateContinuationResolution,
} from "./teamlead-v2/evaluation.mjs";
import { apply, start } from "./teamlead-v2/policy.mjs";
import { correctionScope } from "./teamlead-v2/review-policy.mjs";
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
  // Replay the original pre-upgrade policy contract.
  delete board.runProtocol;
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

test("mixed reports preserve pre-activation carry and hold deferrals when activated while retaining objections across rechecks", () => {
  // Pre-activation: carries `minor` while letting `data` proceed and retains objections across clean recheck.
  const pre = team();
  pre.judge([blocker("data"), blocker("minor"), { id: "style", disposition: "observation", reason: "optional" }]);
  pre.evaluate([priority("data"), priority("minor", "modest")]);
  assert.deepEqual(pre.get("R").evaluation.decisions.map((d) => d.decision), ["fix-now", "defer", "dismiss"]);
  pre.change("d".repeat(40), fix(first));
  pre.verify();
  pre.judge();
  pre.evaluate([]);
  assert.equal(pre.status().ready, false);
  assert.deepEqual(pre.status().revisit, ["minor"]);
  assert.equal(pre.status().priorObjections.length, 1);

  // Activated deferral protocol: holds `minor` for the owner's explicit decision before correcting `data`.
  const f = team();
  f.board.runProtocol = 3;
  const verdict = f.judge([blocker("data"), blocker("minor"), { id: "style", disposition: "observation", reason: "optional" }]);
  f.evaluate([priority("data"), priority("minor", "modest")],
    { decision: "continue", reason: "verified impact", nextStrategy: "Read both rows" });
  assert.deepEqual(f.get("R").evaluation.decisions.map((d) => d.decision), ["fix-now", "defer", "dismiss"]);
  assert.equal(pendingDeferrals(f.board).length, 1);
  assert.throws(() => f.change("d".repeat(40), fix(first)), /owner's explicit deferral decision/i);
  const { allowedDecisions: _unused, ...req } = deferralRequest(f.board, {
    id: "W", review: verdict.key, finding: "minor",
  });
  applyDeferralDecision(f.board, {
    ...req, key: "owner-defer-minor", decision: "approve-defer", authority: "owner",
    reason: "Owner approves deferring minor until data loss is fixed",
  });
  f.change("d".repeat(40), fix(first));
  f.verify();
  f.judge();
  f.evaluate([]);
  assert.equal(f.status().ready, true);
  assert.deepEqual(f.status().revisit ?? [], []);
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

function runContinuationEval(f, subjectId, evaluatorId, decisionPayload, overrides = {}) {
  const subject = f.get(subjectId);
  const evaluator = f.get(evaluatorId);
  const q = subject.continuation;
  assert.equal(q.status, "pending");
  const resKey = "cont-res-" + f.board.revision + "-" + evaluator.attempts.length;
  const digest = reserveContinuationEvaluation(f.board, evaluator, resKey);
  assert.equal(digest, q.evidenceDigest);
  const launchKey = "cont-launch-" + resKey;
  evaluator.attempts.push({
    key: resKey,
    proposal: f.board.proposal.key,
    base,
    host: binding.environment,
    target: structuredClone(evaluator.assignment.target),
    driverKind: evaluator.assignment.driverKind,
    strategy: "evaluate continuation " + resKey,
    why: "independent continuation check",
    evidenceDigest: digest,
    launch: launchKey,
    state: overrides.state ?? "completed",
    taskId: overrides.taskId ?? resKey + "-task",
    runId: resKey + "-run",
    childThreadId: overrides.childThreadId ?? resKey + "-thread",
    executedModel: overrides.executedModel ?? evaluator.assignment.target.model,
    actualOptions: overrides.actualOptions ?? {},
    outcome: overrides.outcome ?? { status: overrides.state ?? "completed" },
    commit: "commit" in overrides ? overrides.commit : q.commit,
    resultRev: f.board.revision + 100 + evaluator.attempts.length,
    result:
      typeof decisionPayload === "string"
        ? decisionPayload
        : JSON.stringify({
            taskId: q.taskId,
            attempt: q.attempt,
            commit: q.commit,
            evidenceDigest: q.evidenceDigest,
            proof: "Verified exact failure evidence and approach",
            ...decisionPayload,
          }),
  });
  evaluator.state = overrides.state ?? "completed";
  settleContinuationEvaluation(f.board, evaluator);
  return resKey;
}

test("third provider decides continue/redirect/stop/escalate for bare failures without reports", () => {
  const f = team();
  // Simulate a bare failure with NO commit and NO report on a fresh attempt.
  f.get("W").attempts.push({
    key: "w-fail-1",
    proposal: f.board.proposal.key,
    base,
    host: binding.environment,
    target: structuredClone(f.get("W").assignment.target),
    driverKind: f.get("W").assignment.driverKind,
    strategy: "Parse rows with split",
    why: "initial",
    state: "failed",
    taskId: "w-fail-1-task",
    childThreadId: "w-fail-1-thread",
    outcome: { status: "failed" },
  });
  delete f.get("W").commit;
  f.get("W").state = "failed";

  // Before third-provider continuation evaluation, retry is blocked!
  assert.match(continuationGate(f.board, f.get("W")), /Require third-provider continuation evaluation/);

  const q = queueContinuationEvaluation(f.board, f.get("W"));
  assert.equal(q.status, "pending");
  assert.equal(q.trigger, "failure");
  assert.equal(q.hasReport, false);
  assert.equal(q.commit, null);
  assert.equal(continuationCounts(f.board).pending, 1);

  // Duplicate queue on the same attempt & evidence is blocked.
  assert.throws(() => queueContinuationEvaluation(f.board, f.get("W")), /Finish the queued/);

  // Negative control: continue with repeated strategy and no newEvidence fails and marks unavailable.
  runContinuationEval(f, "W", "E", {
    decision: "continue",
    reason: "Try again",
    nextStrategy: "parse rows with split!",
  });
  assert.equal(f.get("W").continuation.status, "unavailable");
  assert.match(continuationGate(f.board, f.get("W")), /unavailable/);

  // Explicit retry-continuation restores pending; evaluator decides continue with credible new approach.
  continuationAvailability(f.board, f.get("W"), {
    op: "retry-continuation",
    attempt: q.attempt,
    evidenceDigest: q.evidenceDigest,
    reason: "Provide credible new approach",
  });
  runContinuationEval(f, "W", "E", {
    decision: "continue",
    reason: "Switch from split() to streaming CSV parser after crash on multiline field",
    nextStrategy: "Use streaming CSV state machine",
  });
  assert.equal(f.get("W").continuation.status, "complete");
  assert.equal(f.get("W").continuation.decision, "continue");
  assert.equal(continuationGate(f.board, f.get("W")), undefined);

  // Survives restart intact; single-use consumption blocks duplicate retry reuse!
  f.restart();
  assert.equal(continuationCurrent(f.board, f.get("E")), true);
  const consumed = consumeContinuationDecision(f.board, f.get("W"), "w-retry-2");
  assert.equal(consumed.decision, "continue");
  assert.match(continuationGate(f.board, f.get("W")), /already consumed by w-retry-2/);
  assert.throws(() => consumeContinuationDecision(f.board, f.get("W"), "w-retry-3"), /already consumed/);
});

test("continuation evaluation enforces redirect/stop/escalate, failed checks without reviews, and blocks stale or recursive self-retry", () => {
  // Check failure without any review report requires third-provider decision.
  const f = team();
  f.send("check", { ...f.exact(), pass: false, proof: "regression test failed" });
  assert.match(continuationGate(f.board, f.get("W")), /Require third-provider continuation evaluation.*check/);

  const q = queueContinuationEvaluation(f.board, f.get("W"));
  assert.equal(q.trigger, "check");
  assert.equal(q.commit, first);

  // Evaluator deciding "stop" blocks continuation.
  runContinuationEval(f, "W", "E", {
    decision: "stop",
    reason: "Upstream schema does not support this feature without an architectural change",
  });
  assert.match(continuationGate(f.board, f.get("W")), /decided stop/);
  assert.equal(continuationCounts(f.board).stop, 1);

  // If check changes, old stop decision is stale and cannot apply.
  f.send("check", { ...f.exact(), pass: false, proof: "new stack trace after fixture update" });
  assert.match(continuationGate(f.board, f.get("W")), /Require third-provider continuation evaluation/);

  // Re-queue on new evidence and decide "escalate" -> holds for owner!
  const q2 = queueContinuationEvaluation(f.board, f.get("W"));
  assert.notEqual(q2.evidenceDigest, q.evidenceDigest);
  runContinuationEval(f, "W", "E", {
    decision: "escalate",
    reason: "Requires owner decision on breaking API migration",
  });
  assert.match(continuationGate(f.board, f.get("W")), /escalated W for explicit owner decision/);
  assert.equal(continuationCounts(f.board).escalate, 1);

  // Re-queue after another check update and decide "redirect" -> requires distinct concrete direction!
  f.send("check", { ...f.exact(), pass: false, proof: "narrowed to parser edge case" });
  const q3 = queueContinuationEvaluation(f.board, f.get("W"));
  runContinuationEval(f, "W", "E", {
    decision: "redirect",
    reason: "Split into two-phase schema validation and export",
    direction: "Validate schema before streaming export rows",
  });
  assert.equal(f.get("W").continuation.decision, "redirect");
  assert.equal(continuationGate(f.board, f.get("W")), undefined);

  // Tampering with recorded decision fails closed.
  const tampered = structuredClone(f.board);
  tampered.tasks[0].continuations.at(-1).reason = "rewritten";
  assert.match(continuationGate(tampered, tampered.tasks[0]), /changed|Stale/);

  // Recursive self-retry prevention: evaluator task can NEVER queue or pass continuation gate!
  assert.throws(() => queueContinuationEvaluation(f.board, f.get("E")), /recursive|self-retry/i);
  assert.match(continuationGate(f.board, f.get("E")), /recursive|self-retry/i);

  // Lead or same-provider impersonation in evaluator attempt fails settlement -> unavailable.
  f.send("check", { ...f.exact(), pass: false, proof: "another check failure" });
  queueContinuationEvaluation(f.board, f.get("W"));
  runContinuationEval(
    f,
    "W",
    "E",
    { decision: "continue", reason: "Valid", nextStrategy: "Different strategy X" },
    { childThreadId: binding.lead },
  );
  assert.equal(f.get("W").continuation.status, "unavailable");
  assert.throws(() => continuationReady(f.board, f.get("E")), /unavailable|Await/);
});

test("no default numerical retry caps apply when unlimited, while explicit owner limits still enforce", () => {
  const f = team();
  // Run 5 consecutive bare failures with third-provider approval — no arbitrary default cap of 2 or 3!
  for (let round = 1; round <= 5; round++) {
    f.get("W").attempts.push({
      key: "bare-fail-" + round,
      proposal: f.board.proposal.key,
      base,
      host: binding.environment,
      target: structuredClone(f.get("W").assignment.target),
      driverKind: f.get("W").assignment.driverKind,
      strategy: "distinct strategy round " + round,
      why: "retry",
      state: "failed",
      taskId: "t-" + round,
      childThreadId: "th-" + round,
      outcome: { status: "failed" },
    });
    delete f.get("W").commit;
    f.get("W").state = "failed";
    queueContinuationEvaluation(f.board, f.get("W"));
    runContinuationEval(f, "W", "E", {
      decision: "continue",
      reason: "New diagnosis for round " + round,
      nextStrategy: "distinct strategy round " + (round + 1),
    });
    assert.equal(continuationGate(f.board, f.get("W")), undefined);
    consumeContinuationDecision(f.board, f.get("W"), "next-" + round);
  }
  assert.equal(f.get("W").continuations.length, 5);

  // Explicit owner correction limit IS enforced by continuationGate.
  const capped = team({ limit: 0 });
  capped.send("check", { ...capped.exact(), pass: false, proof: "failed" });
  assert.match(continuationGate(capped.board, capped.get("W")), /Explicit owner correction limit/);
});

test("explicit owner resolution handles stop and escalate without automatic retries, including bare failures", () => {
  assert.equal(CONTINUATION_PROTOCOL_VERSION, 1);
  assert.deepEqual(OWNER_CONTINUATION_DECISIONS, ["continue", "redirect", "stop"]);

  // Bare failure (commit: null) decided "stop" -> blocked until explicit owner resolution.
  const f = team();
  f.get("W").attempts.push({
    key: "w-bare-fail",
    proposal: f.board.proposal.key,
    base,
    host: binding.environment,
    target: structuredClone(f.get("W").assignment.target),
    driverKind: f.get("W").assignment.driverKind,
    strategy: "first bare strategy",
    why: "work",
    state: "failed",
    taskId: "w-bf-task",
    childThreadId: "w-bf-thread",
    outcome: { status: "failed" },
  });
  delete f.get("W").commit;
  f.get("W").state = "failed";

  queueContinuationEvaluation(f.board, f.get("W"));
  runContinuationEval(f, "W", "E", {
    decision: "stop",
    reason: "Dependency outage cannot be fixed locally without owner scope change",
  });
  assert.match(continuationGate(f.board, f.get("W")), /decided stop.*explicit owner resolution/i);

  // Re-queueing and retry-continuation stay refused on unchanged evidence.
  assert.throws(() => queueContinuationEvaluation(f.board, f.get("W")), /already recorded/);
  assert.throws(
    () =>
      continuationAvailability(f.board, f.get("W"), {
        op: "retry-continuation",
        attempt: f.get("W").continuation.attempt,
        evidenceDigest: f.get("W").continuation.evidenceDigest,
        reason: "try again",
      }),
    /Approve a replacement|unavailable/i,
  );

  const req = continuationResolutionRequest(f.board, { id: "W" });
  assert.equal(req.op, "resolve-continuation");
  assert.equal(req.evaluatorDecision, "stop");
  assert.equal(req.commit, null);
  const { allowedDecisions: _unused, ...baseEvent } = req;

  // Non-owner authority or missing direction for continue/redirect is refused.
  for (const authority of [undefined, "lead", "evaluator", "reviewer", "worker"]) {
    assert.throws(
      () =>
        validateContinuationResolution(f.board, {
          ...baseEvent,
          key: "bad-auth",
          decision: "redirect",
          authority,
          reason: "override",
          direction: "Use offline mock",
        }),
      /explicit owner authority/i,
    );
  }
  assert.throws(
    () =>
      validateContinuationResolution(f.board, {
        ...baseEvent,
        key: "no-dir",
        decision: "redirect",
        authority: "owner",
        reason: "override without direction",
      }),
    /concrete owner direction/i,
  );

  // Owner confirming "stop" keeps task stopped.
  applyContinuationResolution(f.board, {
    ...baseEvent,
    key: "owner-stop-1",
    decision: "stop",
    authority: "owner",
    reason: "Owner agrees to pause until upstream recovers",
  });
  assert.match(continuationGate(f.board, f.get("W")), /Owner confirmed stop/);
  // Exact replay returns false; duplicate same decision with new key rejected.
  assert.equal(
    applyContinuationResolution(f.board, {
      ...baseEvent,
      key: "owner-stop-1",
      decision: "stop",
      authority: "owner",
      reason: "Owner agrees to pause until upstream recovers",
    }),
    false,
  );
  assert.throws(
    () =>
      applyContinuationResolution(f.board, {
        ...baseEvent,
        key: "owner-stop-dup",
        decision: "stop",
        authority: "owner",
        reason: "duplicate stop",
      }),
    /Duplicate owner continuation resolution/,
  );

  // Owner explicitly redirects with concrete direction -> unblocks single-use retry and survives restart.
  applyContinuationResolution(f.board, {
    ...baseEvent,
    key: "owner-redirect-1",
    decision: "redirect",
    authority: "owner",
    reason: "Owner authorizes offline fixture fallback",
    direction: "Run against pinned local fixture snapshot instead of live service",
  });
  f.restart();
  assert.equal(f.get("W").continuation.decision, "stop");
  assert.equal(continuationGate(f.board, f.get("W")), undefined);

  // Tampering with recorded ownerResolution fails closed.
  const tampered = structuredClone(f.board);
  tampered.tasks[0].continuations.at(-1).ownerResolution.direction = "tampered";
  assert.match(continuationGate(tampered, tampered.tasks[0]), /changed/i);

  // Consuming the resolved decision is strictly single-use.
  const consumed = consumeContinuationDecision(f.board, f.get("W"), "w-owner-retry-1");
  assert.equal(consumed.decision, "redirect");
  assert.equal(consumed.evaluatorDecision, "stop");
  assert.match(continuationGate(f.board, f.get("W")), /already consumed by w-owner-retry-1/);
});

test("legacy boards without evaluationPolicy and charged retries with correction cap remain compatible", () => {
  // Legacy board without evaluationPolicy: continuationGate does not demand unplannable third-provider eval.
  const legacy = team();
  delete legacy.board.evaluationPolicy;
  legacy.get("W").attempts.push({
    key: "legacy-fail",
    proposal: legacy.board.proposal.key,
    base,
    host: binding.environment,
    target: structuredClone(legacy.get("W").assignment.target),
    driverKind: legacy.get("W").assignment.driverKind,
    strategy: "legacy retry",
    why: "work",
    state: "failed",
    taskId: "lf-t",
    childThreadId: "lf-th",
    outcome: { status: "failed" },
  });
  delete legacy.get("W").commit;
  legacy.get("W").state = "failed";
  assert.equal(readiness(legacy.board, [], { catalog }, () => {}).ready.includes("W"), true);
  assert.equal(continuationGate(legacy.board, legacy.get("W")), undefined);
  assert.throws(() => queueContinuationEvaluation(legacy.board, legacy.get("W")), /evaluationPolicy/);

  // Explicit owner correction cap of 1: retrying an already-charged failed correction is NOT blocked by cap.
  const capped = team({ limit: 1 });
  capped.send("check", { ...capped.exact(), pass: false, proof: "row 2 dropped" });
  const k = capped.send("reserve", {
    id: "W",
    proposal: capped.board.proposal.key,
    base,
    target: capped.get("W").assignment.target,
    strategy: "charged correction strategy",
    why: "fix",
    attempt: capped.get("W").attempts.at(-1).key,
    correction: {
      baseline: first,
      findings: [],
      cause: "off by one",
      remedy: "fix loop",
      reproduction: "row 2 dropped",
      control: "row 1 works",
    },
  }).key;
  capped.send("launch", { id: "W", proposal: capped.board.proposal.key, attempt: k });
  capped.send("reconcile", {
    id: "W",
    attempt: k,
    source: "wake",
    clientRequestId: capped.get("W").attempts.at(-1).clientRequestId,
    native: { taskId: k + "-t", childThreadId: k + "-th", status: "failed", workState: "result_available", hasPendingChildRuns: false },
  });
  assert.equal(capped.get("W").corrections, 1);
  assert.equal(capped.get("W").state, "failed");
  assert.equal(readiness(capped.board, [], { catalog }, () => {}).ready.includes("W"), true);
  // continuationGate demands third-provider continuation eval, NOT "correction limit reached"!
  assert.match(continuationGate(capped.board, capped.get("W")), /Require third-provider continuation evaluation/);
  queueContinuationEvaluation(capped.board, capped.get("W"));
  runContinuationEval(capped, "W", "E", {
    decision: "continue",
    reason: "Transient worker crash on charged correction; retry with isolated fixture",
    nextStrategy: "Retry charged correction with isolated temp dir",
  });
  assert.equal(continuationGate(capped.board, capped.get("W")), undefined);
});

test("embedded review evaluation directives stay inert pre-activation and reconcile cleanly when activated", () => {
  // Pre-activation: unrecognized `decision` emitted under the existing brief never invalidates evaluation.
  const pre = team();
  assert.equal(isContinuationProtocolActive(pre.board), false);
  pre.judge();
  pre.evaluate([], { decision: "approve" });
  assert.equal(pre.get("R").evaluation.status, "complete");
  assert.equal(pre.get("R").evaluation.continuation, undefined);
  assert.equal(pre.status().ready, true);

  // Activated: clean/approve review with embedded `decision: "stop"` is rejected -> unavailable -> NOT ready!
  const cleanStop = team();
  cleanStop.board.runProtocol = 3;
  assert.equal(isContinuationProtocolActive(cleanStop.board), true);
  cleanStop.judge();
  cleanStop.evaluate([], { decision: "stop", reason: "Should not silently stay ready" });
  assert.equal(cleanStop.get("R").evaluation.status, "unavailable");
  assert.equal(cleanStop.status().ready, false);

  // Activated: rejecting review with stagnant embedded `continue` is rejected -> unavailable.
  const f = team();
  f.board.runProtocol = 3;
  f.judge([blocker("data")]);
  f.evaluate([priority("data")], {
    decision: "continue",
    approach: "repeat",
    reason: "Repeating same approach",
  });
  assert.equal(f.get("R").evaluation.status, "unavailable");

  // Activated: embedded `stop` on rejecting review blocks BOTH correctionScope/change AND continuationGate,
  // and owner resolution unblocks both for a single use across restart.
  const { review: revKey, reviewerAttempt, commit } = f.get("R").evaluation;
  f.send("retry-evaluation", { id: "R", review: revKey, reviewerAttempt, commit, reason: "re-evaluate" });
  f.evaluate([priority("data")], {
    decision: "stop",
    reason: "Architecture cannot satisfy requirement without owner approval",
  });
  assert.equal(f.get("R").evaluation.status, "complete");
  assert.equal(f.get("R").evaluation.continuation.decision, "stop");
  assert.equal(correctionScope(f.board, f.get("W"), false).blocked, true);
  assert.throws(() => f.change("c".repeat(40), fix(first)), /evaluator (directed|decided) stop/i);
  assert.match(continuationGate(f.board, f.get("W")), /decided stop.*explicit owner resolution/i);

  const req = continuationResolutionRequest(f.board, { id: "W" });
  assert.equal(req.source, "review-evaluation");
  assert.equal(req.review, revKey);
  const { allowedDecisions: _unused, ...resEvent } = req;
  applyContinuationResolution(f.board, {
    ...resEvent,
    key: "owner-emb-1",
    decision: "redirect",
    authority: "owner",
    reason: "Owner approves narrower fix",
    direction: "Fix row boundary without changing schema",
  });
  f.restart();
  assert.equal(correctionScope(f.board, f.get("W"), false).blocked, false);
  assert.equal(continuationGate(f.board, f.get("W")), undefined);
  assert.equal(f.status().action, "correct");
  const consumed = consumeContinuationDecision(f.board, f.get("W"), "w-emb-consume-1");
  assert.equal(consumed.source, "review-evaluation");
  assert.match(continuationGate(f.board, f.get("W")), /already consumed by w-emb-consume-1/);

  // Activated: embedded `continue` satisfies continuationGate directly for that exact single review,
  // and becomes stale if a new failed check arrives.
  const f2 = team();
  f2.board.runProtocol = 3;
  f2.judge([blocker("data")]);
  f2.evaluate([priority("data")], {
    decision: "continue",
    reason: "New boundary check handles second row",
    nextStrategy: "Iterate inclusive index <= lastRow",
  });
  assert.equal(f2.get("R").evaluation.status, "complete");
  assert.equal(f2.get("R").evaluation.continuation.decision, "continue");
  assert.equal(continuationGate(f2.board, f2.get("W")), undefined);
  // Adding a new failed check changes evidence -> old embedded directive is now stale!
  f2.send("check", { ...f2.exact(), pass: false, proof: "new unrelated regression" });
  assert.match(continuationGate(f2.board, f2.get("W")), /Require third-provider continuation evaluation/);
});

test("failed reviewer task requires third-provider continuation distinct from both author and reviewer", () => {
  const f = team();
  // Reviewer R fails without producing a report or commit.
  f.get("R").attempts.push({
    key: "r-fail-1",
    proposal: f.board.proposal.key,
    base,
    host: binding.environment,
    target: structuredClone(f.get("R").assignment.target),
    driverKind: f.get("R").assignment.driverKind,
    strategy: "inspect commit",
    why: "review",
    state: "failed",
    taskId: "r-fail-1-task",
    childThreadId: "r-fail-1-thread",
    outcome: { status: "failed" },
  });
  f.get("R").state = "failed";
  assert.match(continuationGate(f.board, f.get("R")), /Require third-provider continuation evaluation/);
  const q = queueContinuationEvaluation(f.board, f.get("R"));
  assert.equal(q.task, "E");
  assert.equal(q.commit, null);
  assert.equal(q.hasReport, false);
  // Third provider E (antigravity) is distinct from both W (codex) and R (claude).
  runContinuationEval(f, "R", "E", {
    decision: "continue",
    reason: "Reviewer crashed on memory spike; retry with scoped diff inspection",
    nextStrategy: "Inspect changed files incrementally",
  });
  assert.equal(continuationGate(f.board, f.get("R")), undefined);
});
