import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DEFERRAL_PROTOCOL_VERSION,
  OWNER_DEFERRAL_DECISIONS,
  applyDeferralDecision,
  deferralGate,
  deferralRequest,
  deferralSummary,
  isDeferralProtocolActive,
  pendingDeferrals,
  resolvedDeferral,
  validateDeferralDecision,
} from "./teamlead-v2/deferral.mjs";
import { apply, start } from "./teamlead-v2/policy.mjs";
import { integrationStatus } from "./teamlead-v2/integration.mjs";
import { correctionScope } from "./teamlead-v2/review-policy.mjs";

const binding = { lead: "lead", environment: "local", project: "deferral-fixture" };
const base = "a".repeat(40);
const first = "b".repeat(40);
const second = "c".repeat(40);
const target = (providerInstanceId) => ({ providerInstanceId, model: "model", options: {} });
const catalog = {
  inheritedProviderInstanceId: "codex",
  inheritedModel: "model",
  providers: ["codex", "claude", "antigravity"].map((id) => ({
    providerInstanceId: id,
    driverKind: id,
    canRunChildTask: true,
    models: [{ id: "model" }],
  })),
};

const blocker = (id) => ({
  id,
  disposition: "blocker",
  actor: "user",
  entryPoint: "export",
  source: "saved data",
  steps: ["export rows"],
  impact: "missing row",
  expected: "two rows",
  observed: "one row",
  method: "controlled",
  runs: 1,
  failures: 1,
  control: "one row works",
  evidence: ["export.log"],
});

const priority = (id, overrides = {}) => ({
  id,
  exposure: "routine",
  severity: "material",
  recovery: "difficult",
  benefit: "substantial",
  approach: "distinct",
  reason: "Two rows lose the second row.",
  ...overrides,
});

function fixture({ reviewWorkflow = "teamlead", legacy = false } = {}) {
  let board = start({ ...binding, goal: "verify deferrals" });
  // Replay the original pre-upgrade policy contract.
  if (legacy) delete board.runProtocol;
  const env = {
    catalog,
    verifyBase: () => {},
    destination: () => ({ head: base, branch: "main", repository: "/fixture", dirty: false }),
  };
  const send = (op, data = {}) => {
    const e = {
      ...binding,
      op,
      key: op + board.revision,
      rev: board.revision,
      ...(board.revision && { session: board.history[0].at }),
      ...data,
    };
    apply(board, e, env);
    return e;
  };
  send("init");
  const tasks = [
    {
      id: "W",
      role: "implementation",
      deps: [],
      title: "W",
      scope: "export",
      checks: "node --test",
      repository: "/fixture",
      base,
      branch: "main",
      target: target("codex"),
      why: "author",
      reviewWorkflow,
    },
    {
      id: "R",
      role: "review",
      deps: ["W"],
      title: "R",
      scope: "export",
      checks: "node --test",
      repository: "/fixture",
      base,
      branch: "main",
      target: target("claude"),
      why: "reviewer",
    },
    {
      id: "E",
      role: "evaluation",
      deps: ["R"],
      title: "E",
      scope: "export",
      checks: "node --test",
      repository: "/fixture",
      base,
      branch: "main",
      target: target("antigravity"),
      why: "evaluator",
    },
  ];
  const proposal = send("propose", { tasks }).key;
  send("approve", { proposal, reason: "owner" });
  const get = (id) => board.tasks.find((t) => t.id === id);
  const last = (id) => get(id).attempts.at(-1);
  const run = (id, commit, result = "done") => {
    const a = send("reserve", {
      id,
      proposal,
      base,
      target: get(id).assignment.target,
      strategy: "s" + board.revision,
      why: "run",
      ...(last(id) && { attempt: last(id).key }),
    }).key;
    send("launch", { id, proposal, attempt: a });
    send("reconcile", {
      id,
      attempt: a,
      commit,
      result,
      executedModel: "model",
      source: "wake",
      clientRequestId: last(id).clientRequestId,
      native: {
        taskId: a + "-task",
        childThreadId: a + "-thread",
        childRunId: a + "-run",
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
      },
    });
  };
  const exact = () => ({ id: "W", attempt: last("W").key, commit: get("W").commit });
  run("W", first);
  send("check", { ...exact(), pass: true, proof: "tested" });
  send("accept", { ...exact(), reason: "verified" });

  const judgeAndEvaluate = (items, priorities) => {
    run("R", get("W").commit);
    const findings = items.filter((i) => i.disposition === "blocker").map((i) => i.id);
    const verdict = send("review", {
      ...exact(),
      reviewer: last("R").childThreadId,
      reviewerAttempt: last("R").key,
      proof: "review " + board.revision,
      reject: findings.length > 0,
      findings,
      reviewEvidence: {
        version: 1,
        verdict: findings.length ? "block" : items.some((i) => i.disposition === "needs-evidence") ? "clarify" : "approve",
        items,
        checksNotRun: [],
      },
    });
    const q = get("R").evaluation;
    run(
      "E",
      get("W").commit,
      JSON.stringify({
        review: q.review,
        reviewerAttempt: q.reviewerAttempt,
        commit: q.commit,
        evidenceDigest: q.evidenceDigest,
        proof: "independently verified",
        ...(findings.length && !legacy && { decision: "continue", reason: "verified edge case",
          nextStrategy: findings.includes("data") ? "fix loop bound" : "handle empty input" }),
        priorities,
      }),
    );
    return verdict;
  };

  return {
    get board() {
      return board;
    },
    get,
    last,
    send,
    exact,
    judgeAndEvaluate,
    restart: () => {
      board = JSON.parse(JSON.stringify(board));
    },
  };
}

test("every evaluated DEFER holds for the owner's explicit decision when activated and never silently defers", () => {
  const f = fixture();
  assert.equal(DEFERRAL_PROTOCOL_VERSION, 1);
  assert.equal(isDeferralProtocolActive(f.board), true);
  const verdict = f.judgeAndEvaluate(
    [blocker("data"), blocker("minor"), { id: "style", disposition: "observation", reason: "note" }],
    [priority("data"), priority("minor", { benefit: "modest" })],
  );

  const pending = pendingDeferrals(f.board);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].finding, "minor");
  assert.equal(pending[0].status, "pending-owner-decision");
  assert.equal(pending[0].action, "raise-to-owner");
  assert.match(deferralGate(f.board, f.get("W")), /owner's explicit deferral decision.*minor/i);
  assert.ok(!/ronny/i.test(deferralGate(f.board, f.get("W"))));
  assert.ok(!/ronny/i.test(pending[0].next));

  // Mixed report MUST NOT silently defer `minor` even though `data` is fix-now!
  const scope = correctionScope(f.board, f.get("W"), false);
  assert.equal(scope.blocked, true);
  assert.deepEqual(scope.unapprovedDeferrals, ["minor"]);
  assert.throws(
    () =>
      f.send("change", {
        ...f.exact(),
        commit: second,
        correction: {
          baseline: first,
          findings: ["data"],
          priorities: [priority("data")],
          cause: "off by one",
          remedy: "fix loop bound",
          reproduction: "second row dropped",
          control: "single row works",
        },
      }),
    /owner's explicit deferral decision/i,
  );

  // Non-owner authority cannot approve a deferral.
  const req = deferralRequest(f.board, { id: "W", review: verdict.key, finding: "minor" });
  assert.deepEqual(req.allowedDecisions, OWNER_DEFERRAL_DECISIONS);
  const { allowedDecisions: _unused, ...baseEvent } = req;
  for (const badAuth of [undefined, "evaluator", "reviewer", "worker", "lead", "preference"]) {
    assert.throws(
      () =>
        applyDeferralDecision(f.board, {
          ...baseEvent,
          key: "bad-auth",
          decision: "approve-defer",
          authority: badAuth,
          reason: "deferring",
        }),
      /explicit owner authority/i,
    );
  }

  // Record the owner's explicit approve-defer decision.
  const saved = applyDeferralDecision(f.board, {
    ...baseEvent,
    key: "owner-defer-1",
    decision: "approve-defer",
    authority: "owner",
    reason: "Owner accepts temporary workaround while fixing data loss first",
    workaround: "Use single-row export flag",
    revisitWhen: "Before next release cut",
  });
  assert.equal(saved.decision, "approve-defer");
  assert.equal(pendingDeferrals(f.board).length, 0);
  assert.equal(deferralGate(f.board, f.get("W")), undefined);

  // Restart preserves verified decision; duplicate identical decision is refused; exact replay returns false.
  f.restart();
  assert.equal(
    applyDeferralDecision(f.board, {
      ...baseEvent,
      key: "owner-defer-1",
      decision: "approve-defer",
      authority: "owner",
      reason: "Owner accepts temporary workaround while fixing data loss first",
      workaround: "Use single-row export flag",
      revisitWhen: "Before next release cut",
    }),
    false,
  );
  assert.throws(
    () =>
      applyDeferralDecision(f.board, {
        ...baseEvent,
        key: "owner-defer-dup",
        decision: "approve-defer",
        authority: "owner",
        reason: "duplicate decision",
      }),
    /Duplicate deferral decision/,
  );

  // Unresolved objections and reviewer verdicts are strictly preserved — approve-defer never withdraws them!
  assert.equal(f.get("W").reviews.length, 1);
  assert.equal(f.get("W").resolved, undefined);
  assert.equal(integrationStatus(f.board, "W").objections.length, 1);
  assert.throws(
    () => f.send("accept", { ...f.exact(), reason: "try bypassing objection" }),
    /Outstanding rejection/,
  );

  // Now fixing `data` proceeds while the approved deferral remains in the ledger.
  f.send("change", {
    ...f.exact(),
    commit: second,
    correction: {
      baseline: first,
      findings: ["data"],
      priorities: [priority("data")],
      cause: "off by one",
      remedy: "fix loop bound",
      reproduction: "second row dropped",
      control: "single row works",
    },
  });
  assert.deepEqual(f.get("W").carry ?? [], []);
  assert.equal(f.get("W").deferrals.at(-1).finding, "minor");
  assert.equal(integrationStatus(f.board, "W").priorObjections.length, 1);
});

test("pre-activation boards keep base mixed-report carry without granting silent deferral, and public messages stay neutral", () => {
  const f = fixture({ legacy: true });
  assert.equal(isDeferralProtocolActive(f.board), false);
  f.judgeAndEvaluate(
    [blocker("data"), blocker("minor")],
    [priority("data"), priority("minor", { benefit: "modest" })],
  );
  // Pre-activation correctionScope allows fix-now `data` and carries `minor` without withdrawing the objection.
  const pre = correctionScope(f.board, f.get("W"), false);
  assert.equal(pre.blocked, false);
  assert.deepEqual(pre.findings, ["data"]);
  assert.deepEqual(pre.pending, ["minor"]);
  // Direct deferralGate still reports pending owner decision (never grants silent deferral).
  assert.match(deferralGate(f.board, f.get("W")), /owner's explicit deferral decision.*minor/i);
  // Explicit option activates the hold on demand.
  const optActive = correctionScope(f.board, f.get("W"), false, { deferralProtocol: true });
  assert.equal(optActive.blocked, true);
  assert.deepEqual(optActive.unapprovedDeferrals, ["minor"]);

  // Neutral public wording check across all W core modules.
  for (const file of [
    "teamlead-v2/deferral.mjs",
    "teamlead-v2/review-policy.mjs",
    "teamlead-v2/evaluation.mjs",
    "teamlead-v2/progress.mjs",
    "teamlead-v2/delivery-mode.mjs",
  ]) {
    const content = readFileSync(new URL("./" + file, import.meta.url), "utf8");
    assert.ok(!/\bronny\b/i.test(content), "Neutral owner wording required in " + file);
  }
});

test("the owner can override a DEFER to fix-now, stop, or investigate and supersede investigate later", () => {
  // Override DEFER -> fix-now with honest priority metadata (no need to falsify benefit).
  const f1 = fixture();
  const v1 = f1.judgeAndEvaluate([blocker("minor")], [priority("minor", { benefit: "modest" })]);
  const { allowedDecisions: _u1, ...req1 } = deferralRequest(f1.board, {
    id: "W",
    review: v1.key,
    finding: "minor",
  });
  applyDeferralDecision(f1.board, {
    ...req1,
    key: "ronny-fix-now",
    decision: "fix-now",
    authority: "owner",
    reason: "Ronny wants this fixed now in this release",
  });
  const scope1 = correctionScope(f1.board, f1.get("W"), false);
  assert.equal(scope1.blocked, false);
  assert.deepEqual(scope1.findings, ["minor"]);
  assert.deepEqual(scope1.ownerFixNow, ["minor"]);
  f1.send("change", {
    ...f1.exact(),
    commit: second,
    correction: {
      baseline: first,
      findings: ["minor"],
      priorities: [priority("minor", { benefit: "modest" })],
      cause: "minor edge case",
      remedy: "handle empty input",
      reproduction: "empty input drops row",
      control: "non-empty input passes",
    },
  });
  assert.equal(f1.get("W").corrections, 1);

  // Override DEFER -> investigate, then supersede with stop.
  const f2 = fixture();
  const v2 = f2.judgeAndEvaluate([blocker("minor")], [priority("minor", { benefit: "modest" })]);
  const { allowedDecisions: _u2, ...req2 } = deferralRequest(f2.board, {
    id: "W",
    review: v2.key,
    finding: "minor",
  });
  applyDeferralDecision(f2.board, {
    ...req2,
    key: "ronny-inv",
    decision: "investigate",
    authority: "owner",
    reason: "Check user telemetry first",
  });
  assert.equal(correctionScope(f2.board, f2.get("W"), false).blocked, true);
  assert.equal(resolvedDeferral(f2.board, f2.get("W"), v2.key, "minor").decision, "investigate");

  applyDeferralDecision(f2.board, {
    ...req2,
    key: "ronny-stop",
    decision: "stop",
    authority: "owner",
    reason: "Stop work on this approach completely",
  });
  assert.match(deferralGate(f2.board, f2.get("W")), /Owner stopped/);
  assert.equal(correctionScope(f2.board, f2.get("W"), true).blocked, true);
});

test("fix-now, investigate, and dismiss never create pending deferrals, and project/PR workflows stay intact", () => {
  for (const reviewWorkflow of ["project", "pull-request", "teamlead"]) {
    const f = fixture({ reviewWorkflow });
    const v = f.judgeAndEvaluate(
      [
        blocker("real"),
        blocker("unclear"),
        { id: "note", disposition: "observation", reason: "stylistic" },
      ],
      [priority("real"), priority("unclear", { exposure: "unknown" })],
    );
    assert.equal(pendingDeferrals(f.board).length, 0);
    assert.equal(deferralGate(f.board, f.get("W")), undefined);
    assert.throws(
      () => deferralRequest(f.board, { id: "W", review: v.key, finding: "real" }),
      /evaluated DEFER/,
    );
    assert.equal(f.get("W").assignment.reviewWorkflow, reviewWorkflow);
  }
});

test("tampered, stale, or cross-session deferral decisions fail closed and summary hides raw prose", () => {
  const f = fixture({ reviewWorkflow: "pull-request" });
  const v = f.judgeAndEvaluate([blocker("minor")], [priority("minor", { benefit: "modest" })]);
  const { allowedDecisions: _u, ...req } = deferralRequest(f.board, {
    id: "W",
    review: v.key,
    finding: "minor",
  });
  const secret = "SECRET-OWNER-NOTE-123";
  applyDeferralDecision(f.board, {
    ...req,
    key: "ronny-1",
    decision: "approve-defer",
    authority: "owner",
    reason: secret,
  });

  // Summary exposes only safe identifiers, counts, workflow, and decision.
  const summary = deferralSummary(f.board);
  assert.equal(summary.pending, 0);
  assert.equal(summary.decided, 1);
  assert.equal(summary.items[0].reviewWorkflow, "pull-request");
  assert.ok(!JSON.stringify(summary).includes(secret));

  // Negative control: tampering with recorded decision or integrity fails closed!
  const before = structuredClone(f.board);
  f.get("W").deferrals[0].decision = "fix-now";
  assert.equal(resolvedDeferral(f.board, f.get("W"), v.key, "minor"), null);
  assert.equal(pendingDeferrals(f.board).length, 1);
  assert.match(deferralGate(f.board, f.get("W")), /owner's explicit deferral decision/i);

  // Negative control: session change invalidates prior owner decision.
  f.board.history[0].at = "2027-01-01T00:00:00.000Z";
  before.history[0].at = "2027-01-01T00:00:00.000Z";
  assert.equal(resolvedDeferral(before, before.tasks[0], v.key, "minor"), null);
  assert.equal(pendingDeferrals(before).length, 1);

  // Negative control: unknown field or placeholder reason rejected.
  assert.throws(
    () =>
      validateDeferralDecision(f.board, {
        ...req,
        key: "bad-extra",
        decision: "approve-defer",
        authority: "owner",
        reason: "valid reason",
        bypass: true,
      }),
    /Unexpected field/,
  );
  assert.throws(
    () =>
      validateDeferralDecision(f.board, {
        ...req,
        key: "bad-placeholder",
        decision: "approve-defer",
        authority: "owner",
        reason: "TBD",
      }),
    /concrete owner rationale/,
  );
});
