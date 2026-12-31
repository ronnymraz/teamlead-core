import assert from "node:assert/strict";
import test from "node:test";
import { apply, start } from "./teamlead-v2/policy.mjs";
import {
  CONTINUATION_DECISIONS,
  RETRY_TRIGGERS,
  assertNoRecursiveSelfRetry,
  assessProgress,
  attemptEvidence,
  checkOwnerLimits,
} from "./teamlead-v2/progress.mjs";

const binding = { lead: "lead", environment: "local", project: "progress-fixture" };
const base = "a".repeat(40);
const c1 = "1".repeat(40);
const c2 = "2".repeat(40);
const c3 = "3".repeat(40);
const target = (providerInstanceId) => ({ providerInstanceId, model: "model", options: {} });
const catalog = {
  inheritedProviderInstanceId: "codex",
  inheritedModel: "model",
  providers: ["codex", "claude", "antigravity", "grok-alias"].map((id) => ({
    providerInstanceId: id,
    driverKind: id === "grok-alias" ? "CoDeX" : id,
    canRunChildTask: true,
    models: [{ id: "model" }],
  })),
};

const blocker = (id) => ({
  id,
  disposition: "blocker",
  actor: "user",
  entryPoint: "cli",
  source: "state",
  steps: ["run export"],
  impact: "wrong output",
  expected: "two rows",
  observed: "one row",
  method: "controlled",
  runs: 1,
  failures: 1,
  control: "single row works",
  evidence: ["local.log"],
});

const priority = (id) => ({
  id,
  exposure: "routine",
  severity: "material",
  recovery: "difficult",
  benefit: "substantial",
  approach: "distinct",
  reason: "Two-row export loses the second row.",
});

function fixture({ limit, limits } = {}) {
  const s = start({ ...binding, goal: "verify progress", limit });
  delete s.evaluationPolicy;
  const env = { catalog, verifyBase: () => {} };
  const send = (op, data = {}) => {
    const e = {
      ...binding,
      op,
      key: op + s.revision,
      rev: s.revision,
      ...(s.revision && { session: s.history[0].at }),
      ...data,
    };
    apply(s, e, env);
    return e;
  };
  send("init");
  const tasks = [
    {
      id: "W",
      role: "implementation",
      deps: [],
      title: "W",
      scope: "src/export.mjs",
      checks: "node --test",
      repository: "/fixture",
      base,
      branch: "main",
      target: target("codex"),
      why: "author",
    },
    {
      id: "R",
      role: "review",
      deps: ["W"],
      title: "R",
      scope: "src/export.mjs",
      checks: "node --test",
      repository: "/fixture",
      base,
      branch: "main",
      target: target("claude"),
      why: "reviewer",
    },
  ];
  const proposal = send("propose", { tasks, ...(limits && { limits }) }).key;
  send("approve", {
    proposal,
    reason: "owner approved",
    ...(limits && { proposalDigest: s.proposal.digest, limitsDigest: s.proposal.limitsDigest }),
  });
  const get = (id) => s.tasks.find((t) => t.id === id);
  const last = (id) => get(id).attempts.at(-1);
  const reserve = (id, strategy, extra = {}) =>
    send("reserve", {
      id,
      proposal,
      base,
      target: get(id).assignment.target,
      strategy,
      why: "test",
      ...(last(id) && { attempt: last(id).key }),
      ...extra,
    });
  const launch = (id) => send("launch", { id, proposal, attempt: last(id).key });
  const finish = (id, status, commit, result) => {
    const a = last(id);
    send("reconcile", {
      id,
      attempt: a.key,
      source: "wake",
      clientRequestId: a.clientRequestId,
      ...(status === "completed" ? { commit, result: result ?? "done", executedModel: "model" } : {}),
      native: {
        taskId: a.key + "-task",
        childThreadId: a.key + "-thread",
        childRunId: a.key + "-run",
        status,
        workState: "result_available",
        hasPendingChildRuns: false,
      },
    });
  };
  const exact = () => ({ id: "W", attempt: last("W").key, commit: get("W").commit });
  const judge = (...ids) => {
    reserve("R", "inspect " + s.revision);
    launch("R");
    finish("R", "completed", get("W").commit, "reviewed");
    return send("review", {
      ...exact(),
      reviewer: last("R").childThreadId,
      reviewerAttempt: last("R").key,
      proof: "probe " + s.revision,
      reject: ids.length > 0,
      findings: ids,
      reviewEvidence: {
        version: 1,
        verdict: ids.length ? "block" : "approve",
        items: ids.map(blocker),
        checksNotRun: [],
      },
    });
  };
  return { s, send, get, last, reserve, launch, finish, exact, judge };
}

test("exports canonical continuation decisions and retry triggers", () => {
  assert.deepEqual(CONTINUATION_DECISIONS, ["continue", "redirect", "stop", "escalate"]);
  assert.deepEqual(RETRY_TRIGGERS, ["failure", "review", "assessment", "check", "correction"]);
});

test("attemptEvidence binds bare failures without commit or report and detects state mutations", () => {
  const f = fixture();
  assert.equal(attemptEvidence(f.s, f.get("W")).needed, false);

  f.reserve("W", "first attempt");
  assert.equal(attemptEvidence(f.s, f.get("W")).needed, false);
  f.launch("W");
  f.finish("W", "failed");

  const ev1 = attemptEvidence(f.s, f.get("W"));
  assert.equal(ev1.needed, true);
  assert.equal(ev1.trigger, "failure");
  assert.equal(ev1.hasReport, false);
  assert.equal(ev1.commit, null);
  assert.ok(typeof ev1.evidenceDigest === "string" && ev1.evidenceDigest.length === 64);

  // Another attempt changes both attempt key and evidenceDigest.
  f.reserve("W", "second distinct strategy");
  f.launch("W");
  f.finish("W", "cancelled");
  const ev2 = attemptEvidence(f.s, f.get("W"));
  assert.equal(ev2.needed, true);
  assert.equal(ev2.trigger, "failure");
  assert.notEqual(ev2.attempt, ev1.attempt);
  assert.notEqual(ev2.evidenceDigest, ev1.evidenceDigest);
});

test("attemptEvidence binds failed checks without review and changes digest on new evidence", () => {
  const f = fixture();
  f.reserve("W", "initial implementation");
  f.launch("W");
  f.finish("W", "completed", c1);
  assert.equal(attemptEvidence(f.s, f.get("W")).needed, false);

  f.send("check", { ...f.exact(), pass: false, proof: "unit test failed on row 2" });
  const ev = attemptEvidence(f.s, f.get("W"));
  assert.equal(ev.needed, true);
  assert.equal(ev.trigger, "check");
  assert.equal(ev.hasReport, true);
  assert.equal(ev.commit, c1);
  assert.equal(ev.checkStatus, "failed");

  // Passing check clears the trigger.
  f.send("check", { ...f.exact(), pass: true, proof: "reran after fixing fixture" });
  assert.equal(attemptEvidence(f.s, f.get("W")).needed, false);
});

test("assessProgress distinguishes real progress from stagnation, no-edit, and oscillation", () => {
  const f = fixture();
  // Attempt 1: 2 blockers -> no prior attempt, so madeProgress is false and credible approach is required.
  f.reserve("W", "Parse rows with split");
  f.launch("W");
  f.finish("W", "completed", c1);
  f.send("check", { ...f.exact(), pass: true, proof: "ok" });
  f.send("accept", { ...f.exact(), reason: "ready" });
  f.judge("row-2", "header");

  const p1WithoutApproach = assessProgress(f.s, f.get("W"));
  assert.equal(p1WithoutApproach.madeProgress, false);
  assert.equal(p1WithoutApproach.qualifiesToContinue, false);

  const p1Repeat = assessProgress(f.s, f.get("W"), {
    nextStrategy: "parse rows with split!",
    reason: "Try the exact same parser again",
  });
  assert.equal(p1Repeat.credibleApproach.valid, false);
  assert.equal(p1Repeat.qualifiesToContinue, false);

  const p1Credible = assessProgress(f.s, f.get("W"), {
    nextStrategy: "Stream rows with state machine parser",
    reason: "Handles embedded newlines that broke split()",
  });
  assert.equal(p1Credible.credibleApproach.valid, true);
  assert.equal(p1Credible.qualifiesToContinue, true);

  // Attempt 2: new commit c2 reduces blockers from 2 -> 1 => REAL PROGRESS!
  f.reserve("W", "Stream rows with state machine parser", {
    correction: {
      baseline: c1,
      findings: ["row-2", "header"],
      priorities: [priority("row-2"), priority("header")],
      cause: "split breaks on quoted newline",
      remedy: "Use state machine parser",
      reproduction: "quoted newline drops row 2",
      control: "unquoted rows pass",
    },
  });
  f.launch("W");
  f.finish("W", "completed", c2);
  f.send("check", { ...f.exact(), pass: true, proof: "ok" });
  f.send("accept", { ...f.exact(), reason: "ready" });
  f.judge("header");

  const p2 = assessProgress(f.s, f.get("W"));
  assert.equal(p2.madeProgress, true);
  assert.equal(p2.signals.blockersReduced, true);
  assert.equal(p2.qualifiesToContinue, true);
  // Even with real progress, explicitly repeating an approach or marking repeat/uncertain is blocked.
  assert.equal(assessProgress(f.s, f.get("W"), { approach: "repeat" }).qualifiesToContinue, false);
  assert.equal(assessProgress(f.s, f.get("W"), { approach: "uncertain" }).qualifiesToContinue, false);
  assert.equal(
    assessProgress(f.s, f.get("W"), { remedy: "use state machine parser", reason: "again" })
      .qualifiesToContinue,
    false,
  );

  // Attempt 3: new commit c3 still has identical blocker ["header"] => STAGNANT!
  f.reserve("W", "Trim header whitespace", {
    correction: {
      baseline: c2,
      findings: ["header"],
      priorities: [priority("header")],
      cause: "BOM prefix",
      remedy: "Trim leading spaces",
      reproduction: "header mismatch",
      control: "plain ascii passes",
    },
  });
  f.launch("W");
  f.finish("W", "completed", c3);
  f.send("check", { ...f.exact(), pass: true, proof: "ok" });
  f.send("accept", { ...f.exact(), reason: "ready" });
  f.judge("header");

  const p3 = assessProgress(f.s, f.get("W"));
  assert.equal(p3.madeProgress, false);
  assert.equal(p3.stagnant, true);
  assert.equal(p3.signals.unchangedBlockers, true);
  assert.equal(p3.qualifiesToContinue, false);

  // Attempt 4: oscillates back to previously failed commit c1 => OSCILLATION (never real progress!).
  f.reserve("W", "Revert to c1 baseline", {
    correction: {
      baseline: c3,
      findings: ["header"],
      priorities: [priority("header")],
      cause: "strip UTF-8 BOM",
      remedy: "Strip BOM byte sequence before header parse",
      reproduction: "BOM breaks header check",
      control: "plain ascii passes",
    },
  });
  f.launch("W");
  f.finish("W", "completed", c1);
  const p4 = assessProgress(f.s, f.get("W"));
  assert.equal(p4.signals.oscillating, true);
  assert.equal(p4.madeProgress, false);
  assert.equal(p4.qualifiesToContinue, false);

  // Same failed remedy with genuinely distinct newEvidence qualifies.
  const p4WithNewEvidence = assessProgress(f.s, f.get("W"), {
    remedy: "Trim leading spaces",
    newEvidence: "Hex dump revealed U+FEFF zero-width space was normalized only after UTF-8 decode",
  });
  assert.equal(p4WithNewEvidence.credibleApproach.valid, true);
  assert.equal(p4WithNewEvidence.qualifiesToContinue, true);
  // Reusing an old reproduction as newEvidence is rejected.
  const p4Recycled = assessProgress(f.s, f.get("W"), {
    remedy: "Trim leading spaces",
    newEvidence: "header mismatch",
  });
  assert.equal(p4Recycled.credibleApproach.valid, false);
});

test("assertNoRecursiveSelfRetry blocks evaluator self-retry, lead self-eval, and same/aliased providers", () => {
  const f = fixture();
  f.reserve("W", "impl");
  f.launch("W");
  f.finish("W", "failed");

  const evalTask = { id: "E", assignment: { role: "evaluation" }, attempts: [] };
  assert.equal(attemptEvidence(f.s, evalTask).recursive, true);
  assert.equal(attemptEvidence(f.s, evalTask).needed, false);
  assert.throws(() => assertNoRecursiveSelfRetry(f.s, evalTask), /recursive|self-retry/i);

  const wAttempt = f.last("W");
  const validThird = {
    evaluatorTaskId: "E",
    taskId: "e-task",
    thread: "e-thread",
    providerInstanceId: "antigravity",
    driverKind: "antigravity",
  };
  assert.doesNotThrow(() => assertNoRecursiveSelfRetry(f.s, f.get("W"), validThird));

  for (const bad of [
    { ...validThird, evaluatorTaskId: "W" },
    { ...validThird, thread: binding.lead },
    { ...validThird, thread: wAttempt.childThreadId },
    { ...validThird, taskId: wAttempt.taskId },
    { ...validThird, providerInstanceId: "codex", driverKind: "codex" },
    { ...validThird, providerInstanceId: "grok-alias", driverKind: "CoDeX" },
    { ...validThird, providerInstanceId: "claude", driverKind: "claude" },
  ]) {
    assert.throws(() => assertNoRecursiveSelfRetry(f.s, f.get("W"), bad));
  }
});

test("checkOwnerLimits enforces no default deadline or numerical caps and honors explicit owner limits", () => {
  // Default board: no deadline, no maxLaunches, unlimited corrections -> never imposes arbitrary caps.
  const open = fixture();
  for (let i = 0; i < 6; i++) {
    open.reserve("W", "attempt " + i);
    open.launch("W");
    open.finish("W", "failed");
  }
  const unlimited = checkOwnerLimits(open.s, open.get("W"));
  assert.equal(unlimited.allowed, true);
  assert.equal(unlimited.hasDefaultCaps, false);
  assert.equal(unlimited.hasDefaultDeadline, false);
  assert.deepEqual(unlimited.explicit, {
    deadline: null,
    maxLaunches: null,
    correctionLimit: "unlimited",
  });

  // Explicit owner correction cap.
  const capped = fixture({ limit: 1 });
  capped.get("W").corrections = 1;
  const capResult = checkOwnerLimits(capped.s, capped.get("W"));
  assert.equal(capResult.allowed, false);
  assert.equal(capResult.reached.corrections, true);
  assert.match(capResult.reason, /correction limit/i);

  // Explicit owner correction cap: retrying an already-charged failed correction is NOT double-charged,
  // while a new correction on a blocked result IS capped (matching policy.mjs and scheduling.mjs).
  const retryCap = fixture({ limit: 1 });
  retryCap.reserve("W", "first try");
  retryCap.launch("W");
  retryCap.finish("W", "completed", c1);
  retryCap.send("check", { ...retryCap.exact(), pass: false, proof: "row 2 missing" });
  retryCap.reserve("W", "charged correction", {
    correction: {
      baseline: c1,
      findings: [],
      cause: "off by one",
      remedy: "fix bound",
      reproduction: "row 2 missing",
      control: "row 1 works",
    },
  });
  retryCap.launch("W");
  retryCap.finish("W", "failed");
  assert.equal(retryCap.get("W").corrections, 1);
  assert.equal(retryCap.get("W").state, "failed");
  const chargedRetryLimit = checkOwnerLimits(retryCap.s, retryCap.get("W"));
  assert.equal(chargedRetryLimit.allowed, true);
  assert.equal(chargedRetryLimit.chargedRetry, true);
  assert.equal(chargedRetryLimit.reached.corrections, false);

  // Contrasting control: once the charged correction completes and fails a check (blocked), cap applies.
  retryCap.reserve("W", "retry charged correction");
  retryCap.launch("W");
  retryCap.finish("W", "completed", c2);
  retryCap.send("check", { ...retryCap.exact(), pass: false, proof: "still failing" });
  const nextCorrectionLimit = checkOwnerLimits(retryCap.s, retryCap.get("W"));
  assert.equal(nextCorrectionLimit.allowed, false);
  assert.equal(nextCorrectionLimit.chargedRetry, false);
  assert.equal(nextCorrectionLimit.reached.corrections, true);
  assert.match(nextCorrectionLimit.reason, /correction limit/i);

  // Explicit owner launch cap and deadline.
  const deadline = "2099-01-01T00:00:00.000Z";
  const budgeted = fixture({ limits: { maxLaunches: 1, deadline } });
  const now = Date.now() + 1000;
  const before = checkOwnerLimits(budgeted.s, budgeted.get("W"), now);
  assert.equal(before.allowed, true);
  assert.equal(before.explicit.maxLaunches, 1);
  assert.equal(before.explicit.deadline, deadline);

  // Backwards clock fails closed via budgetUnavailable.
  const backwards = checkOwnerLimits(budgeted.s, budgeted.get("W"), Date.parse("2020-01-01T00:00:00.000Z"));
  assert.equal(backwards.allowed, false);
  assert.equal(backwards.budgetUnavailable, true);

  // Exceeding explicit deadline blocks.
  const expired = checkOwnerLimits(budgeted.s, budgeted.get("W"), Date.parse("2099-01-01T00:00:00.000Z"));
  assert.equal(expired.allowed, false);
  assert.equal(expired.reached.deadline, true);

  // Using the 1 allowed launch blocks a 2nd launch.
  budgeted.reserve("W", "only launch");
  budgeted.launch("W");
  budgeted.finish("W", "failed");
  const exhausted = checkOwnerLimits(budgeted.s, budgeted.get("W"), Date.now() + 1000);
  assert.equal(exhausted.allowed, false);
  assert.equal(exhausted.reached.maxLaunches, true);
});
