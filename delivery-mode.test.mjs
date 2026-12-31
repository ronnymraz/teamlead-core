import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DELIVERY_MODES,
  DELIVERY_PERMISSIONS,
  REVOCATION_SCOPES,
  applyDeliveryPermission,
  applyDeliveryPolicy,
  authorizeDeliveryAction,
  deliveryModeStatus,
  deliveryPermissionRequest,
  deliveryPolicyRequest,
  preferenceOnly,
  revokeDeliveryPolicy,
  verifyDeliveryPolicy,
} from "./teamlead-v2/delivery-mode.mjs";
import { apply, start } from "./teamlead-v2/policy.mjs";

const binding = { lead: "lead", environment: "local", project: "delivery-mode-fixture" };
const base = "a".repeat(40);
const c1 = "b".repeat(40);
const c2 = "c".repeat(40);
const c3 = "d".repeat(40);
const prUrl = "https://forge.example.invalid/org/repo/pull/42";
const prEvidenceFor = (head, { review = true, members } = {}) => ({
  prUrl,
  prHead: head,
  checks: { passed: true, head, proof: "CI checks passed on " + head.slice(0, 7) },
  ...(review && { review: { approved: true, head, proof: "Approved PR review on " + head.slice(0, 7) } }),
  ...(members && {
    correspondence: { verified: true, prHead: head, members, proof: "Verified group head contains all reviewed member commits" },
  }),
});
const targetOf = (providerInstanceId) => ({ providerInstanceId, model: "model", options: {} });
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

function fixture({ workflow = "pull-request", grouped = false, withReview = false, repository = "/fixture" } = {}) {
  let board = start({ ...binding, goal: "verify standing delivery policy" });
  const checkout = { verifyRemote() {}, head: base, branch: "main", repository, dirty: false };
  const env = {
    catalog,
    verifyBase: () => {},
    destination: () => checkout,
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

  const mkImpl = (id, extra = {}) => ({
    id,
    role: "implementation",
    deps: [],
    title: id,
    scope: id,
    checks: "node --test",
    repository,
    base,
    branch: "main",
    target: targetOf("codex"),
    why: "author",
    reviewWorkflow: workflow,
    writePaths: [id],
    ...extra,
  });

  const tasks = grouped
    ? [mkImpl("A", { deliveryGroup: "grp1" }), mkImpl("B", { deliveryGroup: "grp1" }), mkImpl("C")]
    : withReview
      ? [mkImpl("A")]
      : [mkImpl("A"), mkImpl("C")];
  if (withReview) {
    const reviewTargets = grouped ? ["A", "B", "C"] : ["A"];
    for (const id of reviewTargets) {
      tasks.push(
        {
          id: "R" + id,
          role: "review",
          deps: [id],
          title: "R" + id,
          scope: id,
          checks: "node --test",
          repository,
          base,
          branch: "main",
          target: targetOf("claude"),
          why: "reviewer",
        },
        {
          id: "E" + id,
          role: "evaluation",
          deps: ["R" + id],
          title: "E" + id,
          scope: id,
          checks: "node --test",
          repository,
          base,
          branch: "main",
          target: targetOf("antigravity"),
          why: "evaluator",
        },
      );
    }
  }
  const proposal = send("propose", { tasks }).key;
  send("approve", { proposal, reason: "owner approved plan" });

  const get = (id) => board.tasks.find((t) => t.id === id);
  const last = (id) => get(id).attempts.at(-1);
  const run = (id, commit, result = "done") => {
    const key = send("reserve", {
      id,
      proposal,
      base,
      target: get(id).assignment.target,
      strategy: "s" + board.revision,
      why: "run",
      ...(last(id) && { attempt: last(id).key }),
    }).key;
    send("launch", { id, proposal, attempt: key });
    send("reconcile", {
      id,
      attempt: key,
      commit,
      result,
      executedModel: "model",
      source: "wake",
      clientRequestId: last(id).clientRequestId,
      native: {
        taskId: key + "-task",
        childThreadId: key + "-thread",
        childRunId: key + "-run",
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
      },
    });
  };
  const accept = (id) => {
    const ref = { id, attempt: last(id).key, commit: get(id).commit };
    send("check", { ...ref, pass: true, proof: "all tests pass" });
    send("accept", { ...ref, reason: "verified locally" });
  };
  const reviewAndEval = (id = "A") => {
    const rid = "R" + id;
    const eid = "E" + id;
    run(rid, get(id).commit);
    send("review", {
      id,
      attempt: last(id).key,
      commit: get(id).commit,
      reviewer: last(rid).childThreadId,
      reviewerAttempt: last(rid).key,
      proof: "clean review",
      reject: false,
      findings: [],
      reviewEvidence: { version: 1, verdict: "approve", items: [], checksNotRun: [] },
    });
    const q = get(rid).evaluation;
    run(
      eid,
      get(id).commit,
      JSON.stringify({
        review: q.review,
        reviewerAttempt: q.reviewerAttempt,
        commit: q.commit,
        evidenceDigest: q.evidenceDigest,
        proof: "clean evaluation",
        priorities: [],
      }),
    );
  };
  const reviewAndEvalA = () => reviewAndEval("A");
  const openPr = (id, prHead, members) => {
    const policy = board.deliveryPolicy;
    const intent = send("increment", {
      id,
      attempt: last(id).key,
      commit: get(id).commit,
      proposal: board.proposal.key,
      proposalDigest: board.proposal.digest,
      status: "intent",
      authority: "open-pr",
      reason: "standing open-pr approved",
      policyKey: policy.key, permissionKey: policy.permissions["open-pr"].key,
      hostEvidence: { branch: "main", repository: policy.destination.remote, base, head: prHead,
        conflict: false, protectedChecksSatisfied: true, existingPr: false, proof: "verified host" },
      proof: "preflight verified",
      expectedBranch: "main",
      expectedHead: base,
      prHead,
      ...(members && { members }),
    });
    send("increment", {
      id,
      attempt: last(id).key,
      commit: get(id).commit,
      status: "pr-open",
      intentKey: intent.key,
      prHead,
      prUrl: "https://forge.example.invalid/org/repo/pull/42",
      proof: "confirmed PR #42 open",
    });
    return intent;
  };

  return {
    get board() {
      return board;
    },
    checkout,
    get,
    last,
    send,
    run,
    accept,
    reviewAndEval,
    reviewAndEvalA,
    openPr,
    restart: () => {
      board = JSON.parse(JSON.stringify(board));
    },
  };
}

const approvePolicy = (board, { key, mode, destination, target, reason = "owner approved" }) => {
  const req = deliveryPolicyRequest(board, { mode, destination, target });
  return applyDeliveryPolicy(board, { ...req, key, authority: "owner", reason });
};

const approvePerm = (board, { key, permission, reason = "owner granted permission" }) => {
  const req = deliveryPermissionRequest(board, { permission });
  return applyDeliveryPermission(board, { ...req, key, authority: "owner", reason });
};

test("exports canonical modes, permissions, revocation scopes, and refuses inferred permissions from preferences", () => {
  assert.deepEqual(DELIVERY_MODES, ["local", "pr-only", "iterative-reviewed-pr-landing"]);
  assert.deepEqual(DELIVERY_PERMISSIONS, ["open-pr", "merge-pr"]);
  assert.deepEqual(REVOCATION_SCOPES, ["all", "open-pr", "merge-pr"]);

  const pref = preferenceOnly({ mode: "iterative-reviewed-pr-landing", source: "git-global" });
  assert.equal(pref.advisory, true);
  assert.equal(pref.authorized, false);
  assert.equal(pref.openPr, false);
  assert.equal(pref.mergePr, false);

  // Even when tasks have reviewWorkflow: "pull-request", no standing permission exists without explicit owner approval.
  const f = fixture({ workflow: "pull-request" });
  f.run("A", c1);
  f.accept("A");
  assert.equal(authorizeDeliveryAction(f.board, { action: "open-pr", id: "A", checkout: f.checkout }).allowed, false);
  assert.equal(authorizeDeliveryAction(f.board, { action: "merge-pr", id: "A", checkout: f.checkout }).allowed, false);

  // Non-owner authority (preference, git-config, memory, workflow, lead, worker) is strictly refused.
  const req = deliveryPolicyRequest(f.board, {
    mode: "pr-only",
    destination: { repository: "/fixture", branch: "main" },
    target: { scope: "proposal" },
  });
  for (const authority of [undefined, "preference", "git-config", "memory", "workflow", "lead", "worker"]) {
    assert.throws(
      () => applyDeliveryPolicy(f.board, { ...req, key: "bad-auth", authority, reason: "inferred" }),
      /explicit owner authority/,
    );
  }
  // Bundling openPr/mergePr/permissions inside approve-delivery-policy is strictly refused.
  for (const extra of [{ openPr: true }, { mergePr: true }, { permissions: { "open-pr": true } }]) {
    assert.throws(
      () =>
        applyDeliveryPolicy(f.board, {
          ...req,
          key: "bundled",
          authority: "owner",
          reason: "bundle attempt",
          ...extra,
        }),
      /Unexpected field/,
    );
  }
});

test("local and pr-only modes strictly enforce permission boundaries", () => {
  // local mode forbids both open-pr and merge-pr and preserves one-use approve-landing.
  const local = fixture({ workflow: "project" });
  local.run("A", c1);
  local.accept("A");
  approvePolicy(local.board, {
    key: "pol-local",
    mode: "local",
    destination: { repository: "/fixture", branch: "main" },
    target: { scope: "proposal" },
  });
  assert.throws(() => deliveryPermissionRequest(local.board, { permission: "open-pr" }), /does not allow/);
  assert.throws(() => deliveryPermissionRequest(local.board, { permission: "merge-pr" }), /does not allow/);
  const landAuth = authorizeDeliveryAction(local.board, { action: "local-land", id: "A", checkout: local.checkout });
  assert.equal(landAuth.allowed, false);
  assert.equal(landAuth.requiresOneUseApproval, true);
  assert.equal(authorizeDeliveryAction(local.board, { action: "open-pr", id: "A", checkout: local.checkout }).allowed, false);

  // pr-only mode permits separate open-pr approval, strictly forbids merge-pr.
  const prOnly = fixture({ workflow: "pull-request" });
  prOnly.run("A", c1);
  prOnly.accept("A");
  approvePolicy(prOnly.board, {
    key: "pol-pr",
    mode: "pr-only",
    destination: { repository: "/fixture", branch: "main" },
    target: { scope: "proposal" },
  });
  // Before explicit open-pr grant, opening PR is still denied.
  assert.equal(authorizeDeliveryAction(prOnly.board, { action: "open-pr", id: "A", checkout: prOnly.checkout }).allowed, false);
  assert.throws(() => deliveryPermissionRequest(prOnly.board, { permission: "merge-pr" }), /does not allow/);

  approvePerm(prOnly.board, { key: "perm-open", permission: "open-pr" });
  const openAuth = authorizeDeliveryAction(prOnly.board, { action: "open-pr", id: "A", checkout: prOnly.checkout });
  assert.equal(openAuth.allowed, true);
  assert.equal(openAuth.nextStep, "record-increment-intent");
  // Opening the PR still cannot authorize merge-pr under pr-only!
  prOnly.openPr("A", c1);
  assert.equal(
    authorizeDeliveryAction(prOnly.board, {
      action: "merge-pr",
      id: "A",
      checkout: prOnly.checkout,
      prChecksPassed: true,
      prReviewed: true,
    }).allowed,
    false,
  );
});

test("iterative-reviewed-pr-landing requires separate open/merge approvals, reuses groups, and checks PR review", () => {
  const f = fixture({ workflow: "pull-request", grouped: true });
  f.run("A", c1);
  f.accept("A");

  // Cannot target only half of an atomic deliveryGroup!
  assert.throws(
    () =>
      deliveryPolicyRequest(f.board, {
        mode: "iterative-reviewed-pr-landing",
        destination: { repository: "/fixture", branch: "main", remote: "https://forge.example.invalid/org/repo.git" },
        target: { scope: "subset", tasks: ["A"] },
      }),
    /cannot split atomic deliveryGroup/,
  );

  // Target the whole deliveryGroup `grp1` (leaves independent task `C` outside standing target).
  approvePolicy(f.board, {
    key: "pol-iter",
    mode: "iterative-reviewed-pr-landing",
    destination: { repository: "/fixture", branch: "main", remote: "https://forge.example.invalid/org/repo.git" },
    target: { scope: "subset", groups: ["grp1"] },
  });
  approvePerm(f.board, { key: "perm-open", permission: "open-pr" });

  // Group member B isn't finished yet -> planIncrements blocks opening group PR!
  assert.equal(
    authorizeDeliveryAction(f.board, { action: "open-pr", id: "A", checkout: f.checkout }).allowed,
    false,
  );
  // Task C is outside target subset even if ready!
  f.run("C", c1);
  f.accept("C");
  assert.equal(
    authorizeDeliveryAction(f.board, { action: "open-pr", id: "C", checkout: f.checkout }).allowed,
    false,
  );

  // Finish B -> whole group grp1 is ready; representative A is authorized to open PR, non-rep B is refused.
  f.run("B", c2);
  f.accept("B");
  assert.equal(
    authorizeDeliveryAction(f.board, { action: "open-pr", id: "B", checkout: f.checkout }).allowed,
    false,
  );
  const openAuth = authorizeDeliveryAction(f.board, { action: "open-pr", id: "A", checkout: f.checkout });
  assert.equal(openAuth.allowed, true);
  assert.equal(openAuth.group, "grp1");
  assert.equal(openAuth.members.length, 2);

  // Open the grouped PR.
  f.openPr("A", c2, openAuth.members);
  // open-pr alone NEVER implies merge-pr!
  assert.equal(
    authorizeDeliveryAction(f.board, {
      action: "merge-pr",
      id: "A",
      checkout: f.checkout,
      prChecksPassed: true,
      prReviewed: true,
    }).allowed,
    false,
  );

  // Separately grant merge-pr permission.
  approvePerm(f.board, { key: "perm-merge", permission: "merge-pr" });
  // Unbound boolean flags without head-bound prEvidence are strictly denied!
  assert.equal(
    authorizeDeliveryAction(f.board, {
      action: "merge-pr",
      id: "A",
      checkout: f.checkout,
      prChecksPassed: true,
      prReviewed: true,
    }).allowed,
    false,
  );
  // Missing PR review, failing checks, wrong head, or missing group correspondence are all denied!
  for (const badEvidence of [
    { ...prEvidenceFor(c2, { members: openAuth.members }), review: undefined },
    { ...prEvidenceFor(c2, { members: openAuth.members }), checks: { passed: false, head: c2, proof: "red" } },
    { ...prEvidenceFor(c2, { members: openAuth.members }), checks: { passed: true, head: c1, proof: "stale head" } },
    { ...prEvidenceFor(c2, { members: openAuth.members }), review: { approved: true, head: c1, proof: "stale review" } },
    { ...prEvidenceFor(c2, { members: openAuth.members }), prUrl: "https://forge.example.invalid/org/repo/pull/99" },
    { ...prEvidenceFor(c2) }, // missing correspondence for parallel group members
  ]) {
    assert.equal(
      authorizeDeliveryAction(f.board, {
        action: "merge-pr",
        id: "A",
        checkout: f.checkout,
        prEvidence: badEvidence,
      }).allowed,
      false,
    );
  }
  // With head-bound PR checks, project PR review, and verified group correspondence -> merge-pr authorized!
  const validEvidence = prEvidenceFor(c2, { members: openAuth.members });
  const mergeAuth = authorizeDeliveryAction(f.board, {
    action: "merge-pr",
    id: "A",
    checkout: f.checkout,
    prEvidence: validEvidence,
  });
  assert.equal(mergeAuth.allowed, true);
  assert.equal(mergeAuth.prUrl, prUrl);
  assert.equal(mergeAuth.prHead, c2);

  // Status reports separate permissions and never overstates unverified pull-request merges.
  const stUnverified = deliveryModeStatus(f.board, f.checkout);
  assert.equal(stUnverified.permissions.openPr, "granted");
  assert.equal(stUnverified.permissions.mergePr, "granted");
  assert.equal(stUnverified.increments.find((i) => i.id === "A").mergePr, false);
  const stVerified = deliveryModeStatus(f.board, f.checkout, {
    prEvidence: { A: validEvidence },
  });
  assert.equal(stVerified.increments.find((i) => i.id === "A").mergePr, true);
});

test("merge-pr requires head-bound checks, applicable review, and reviewed-head correspondence across TeamLead and PR workflows", () => {
  // 1. Grouped TeamLead PR with synthetic head matching NO member commit is denied even with positive evidence.
  const tlSynth = fixture({ workflow: "teamlead", grouped: true, withReview: true });
  tlSynth.run("A", c1);
  tlSynth.accept("A");
  tlSynth.reviewAndEval("A");
  tlSynth.run("B", c2);
  tlSynth.accept("B");
  tlSynth.reviewAndEval("B");
  approvePolicy(tlSynth.board, {
    key: "pol-tl-synth",
    mode: "iterative-reviewed-pr-landing",
    destination: { repository: "/fixture", branch: "main" },
    target: { scope: "subset", groups: ["grp1"] },
  });
  approvePerm(tlSynth.board, { key: "perm-open", permission: "open-pr" });
  approvePerm(tlSynth.board, { key: "perm-merge", permission: "merge-pr" });
  const openSynth = authorizeDeliveryAction(tlSynth.board, { action: "open-pr", id: "A", checkout: tlSynth.checkout });
  tlSynth.openPr("A", c3, openSynth.members);
  // Both flags false AND positive synthetic head evidence are denied!
  assert.equal(
    authorizeDeliveryAction(tlSynth.board, {
      action: "merge-pr",
      id: "A",
      checkout: tlSynth.checkout,
      prChecksPassed: false,
      prReviewed: false,
    }).allowed,
    false,
  );
  const deniedSynth = authorizeDeliveryAction(tlSynth.board, {
    action: "merge-pr",
    id: "A",
    checkout: tlSynth.checkout,
    prEvidence: prEvidenceFor(c3, { review: false, members: openSynth.members }),
  });
  assert.equal(deniedSynth.allowed, false);
  assert.match(deniedSynth.reason, /does not match any reviewed member commit/i);

  // 2. Grouped pull-request PR with unrelated synthetic head c3 is ALSO denied even with positive PR review & checks.
  const prSynth = fixture({ workflow: "pull-request", grouped: true });
  prSynth.run("A", c1);
  prSynth.accept("A");
  prSynth.run("B", c2);
  prSynth.accept("B");
  approvePolicy(prSynth.board, {
    key: "pol-pr-synth",
    mode: "iterative-reviewed-pr-landing",
    destination: { repository: "/fixture", branch: "main" },
    target: { scope: "subset", groups: ["grp1"] },
  });
  approvePerm(prSynth.board, { key: "perm-open", permission: "open-pr" });
  approvePerm(prSynth.board, { key: "perm-merge", permission: "merge-pr" });
  const openPrSynth = authorizeDeliveryAction(prSynth.board, { action: "open-pr", id: "A", checkout: prSynth.checkout });
  prSynth.openPr("A", c3, openPrSynth.members);
  assert.equal(
    authorizeDeliveryAction(prSynth.board, {
      action: "merge-pr",
      id: "A",
      checkout: prSynth.checkout,
      prEvidence: prEvidenceFor(c3, { members: openPrSynth.members }),
    }).allowed,
    false,
  );

  // 3. Grouped TeamLead PR at reviewed member head c2: denied without head-bound checks or correspondence, allowed with both.
  const tlValid = fixture({ workflow: "teamlead", grouped: true, withReview: true });
  tlValid.run("A", c1);
  tlValid.accept("A");
  tlValid.reviewAndEval("A");
  tlValid.run("B", c2);
  tlValid.accept("B");
  tlValid.reviewAndEval("B");
  approvePolicy(tlValid.board, {
    key: "pol-tl-valid",
    mode: "iterative-reviewed-pr-landing",
    destination: { repository: "/fixture", branch: "main" },
    target: { scope: "subset", groups: ["grp1"] },
  });
  approvePerm(tlValid.board, { key: "perm-open", permission: "open-pr" });
  approvePerm(tlValid.board, { key: "perm-merge", permission: "merge-pr" });
  const openValid = authorizeDeliveryAction(tlValid.board, { action: "open-pr", id: "A", checkout: tlValid.checkout });
  tlValid.openPr("A", c2, openValid.members);
  assert.equal(
    authorizeDeliveryAction(tlValid.board, {
      action: "merge-pr",
      id: "A",
      checkout: tlValid.checkout,
      prChecksPassed: false,
      prReviewed: false,
    }).allowed,
    false,
  );
  assert.equal(
    authorizeDeliveryAction(tlValid.board, {
      action: "merge-pr",
      id: "A",
      checkout: tlValid.checkout,
      prEvidence: prEvidenceFor(c2, { review: false, members: openValid.members }),
    }).allowed,
    true,
  );
  // Explicit negative PR review on TeamLead PR still fails closed.
  assert.equal(
    authorizeDeliveryAction(tlValid.board, {
      action: "merge-pr",
      id: "A",
      checkout: tlValid.checkout,
      prEvidence: {
        ...prEvidenceFor(c2, { review: false, members: openValid.members }),
        review: { approved: false, head: c2, proof: "changes requested" },
      },
    }).allowed,
    false,
  );
});

test("revocation works per-permission and globally, survives restart, and blocks silent reactivation", () => {
  const f = fixture({ workflow: "teamlead", withReview: true });
  f.run("A", c1);
  f.accept("A");
  f.reviewAndEvalA();

  const pol = approvePolicy(f.board, {
    key: "pol-1",
    mode: "iterative-reviewed-pr-landing",
    destination: { repository: "/fixture", branch: "main" },
    target: { scope: "subset", tasks: ["A"] },
  });
  approvePerm(f.board, { key: "perm-open-1", permission: "open-pr" });
  approvePerm(f.board, { key: "perm-merge-1", permission: "merge-pr" });

  // Survives restart intact.
  f.restart();
  assert.equal(verifyDeliveryPolicy(f.board).valid, true);
  f.openPr("A", c1);
  const c1Evidence = prEvidenceFor(c1, { review: false });
  assert.equal(
    authorizeDeliveryAction(f.board, { action: "merge-pr", id: "A", checkout: f.checkout, prEvidence: c1Evidence }).allowed,
    true,
  );

  // Revoke ONLY merge-pr -> open-pr stays granted, merge-pr immediately denied even after restart.
  const revokeMerge = {
    op: "revoke-delivery-policy",
    key: "rev-merge-1",
    rev: f.board.revision,
    session: f.board.history[0].at,
    ...binding,
    policyKey: pol.key,
    policyDigest: pol.policyDigest,
    scope: "merge-pr",
    authority: "owner",
    reason: "Owner wants manual merge for this release",
  };
  assert.equal(revokeDeliveryPolicy(f.board, revokeMerge).status, "revoked");
  // Exact replay is idempotent.
  assert.equal(revokeDeliveryPolicy(f.board, revokeMerge), false);
  f.restart();
  const afterMergeRev = verifyDeliveryPolicy(f.board);
  assert.equal(afterMergeRev.valid, true);
  assert.equal(afterMergeRev.permissions["open-pr"].status, "granted");
  assert.equal(afterMergeRev.permissions["merge-pr"].status, "revoked");
  assert.equal(
    authorizeDeliveryAction(f.board, { action: "merge-pr", id: "A", checkout: f.checkout, prEvidence: c1Evidence }).allowed,
    false,
  );

  // Explicit fresh owner re-approval restores merge-pr; then global revoke cancels everything.
  approvePerm(f.board, { key: "perm-merge-2", permission: "merge-pr", reason: "Owner re-approved merge" });
  assert.equal(
    authorizeDeliveryAction(f.board, { action: "merge-pr", id: "A", checkout: f.checkout, prEvidence: c1Evidence }).allowed,
    true,
  );
  revokeDeliveryPolicy(f.board, {
    ...revokeMerge,
    key: "rev-all-1",
    scope: "all",
    reason: "Freeze all standing deliveries",
  });
  f.restart();
  assert.equal(verifyDeliveryPolicy(f.board).status, "revoked");
  assert.equal(
    authorizeDeliveryAction(f.board, { action: "merge-pr", id: "A", checkout: f.checkout, prEvidence: c1Evidence }).allowed,
    false,
  );
  assert.throws(() => deliveryPermissionRequest(f.board, { permission: "open-pr" }), /revoked/);
});

test("validated revocation succeeds during pause and halt without enabling delivery and persists after resume", () => {
  for (const suspendOp of ["pause", "halt"]) {
    // 1. Scoped merge-pr revocation while suspended keeps open-pr suspended during pause/halt,
    //    and after resume allows open-pr while denying merge-pr.
    const f1 = fixture({ workflow: "teamlead", withReview: true });
    f1.run("A", c1);
    f1.accept("A");
    f1.reviewAndEvalA();
    const pol1 = approvePolicy(f1.board, {
      key: "pol-susp-" + suspendOp,
      mode: "iterative-reviewed-pr-landing",
      destination: { repository: "/fixture", branch: "main" },
      target: { scope: "proposal" },
    });
    approvePerm(f1.board, { key: "open-susp-" + suspendOp, permission: "open-pr" });
    approvePerm(f1.board, { key: "merge-susp-" + suspendOp, permission: "merge-pr" });
    f1.openPr("A", c1);
    f1.send(suspendOp, { reason: "owner " + suspendOp });
    assert.equal(verifyDeliveryPolicy(f1.board).status, "suspended");
    // Delivery stays denied while suspended.
    assert.equal(
      authorizeDeliveryAction(f1.board, {
        action: "merge-pr",
        id: "A",
        checkout: f1.checkout,
        prEvidence: prEvidenceFor(c1, { review: false }),
      }).allowed,
      false,
    );
    // Scoped revocation succeeds while suspended!
    const revMerge = {
      op: "revoke-delivery-policy",
      key: "rev-merge-" + suspendOp,
      rev: f1.board.revision,
      session: f1.board.history[0].at,
      ...binding,
      policyKey: pol1.key,
      policyDigest: pol1.policyDigest,
      scope: "merge-pr",
      authority: "owner",
      reason: "Revoke merge while " + suspendOp,
    };
    assert.equal(revokeDeliveryPolicy(f1.board, revMerge).status, "revoked");
    // Still suspended after scoped revocation (never enables delivery!).
    assert.equal(verifyDeliveryPolicy(f1.board).status, "suspended");
    f1.send("resume", { reason: "owner resumed" });
    f1.restart();
    const after1 = verifyDeliveryPolicy(f1.board);
    assert.equal(after1.valid, true);
    assert.equal(after1.permissions["open-pr"].status, "granted");
    assert.equal(after1.permissions["merge-pr"].status, "revoked");
    assert.equal(
      authorizeDeliveryAction(f1.board, {
        action: "merge-pr",
        id: "A",
        checkout: f1.checkout,
        prEvidence: prEvidenceFor(c1, { review: false }),
      }).allowed,
      false,
    );

    // 2. Global scope: "all" revocation while suspended stays revoked after resume and restart.
    const f2 = fixture({ workflow: "pull-request" });
    f2.run("A", c1);
    f2.accept("A");
    const pol2 = approvePolicy(f2.board, {
      key: "pol-all-" + suspendOp,
      mode: "pr-only",
      destination: { repository: "/fixture", branch: "main" },
      target: { scope: "proposal" },
    });
    approvePerm(f2.board, { key: "open-all-" + suspendOp, permission: "open-pr" });
    f2.send(suspendOp, { reason: "owner " + suspendOp });
    assert.equal(
      revokeDeliveryPolicy(f2.board, {
        op: "revoke-delivery-policy",
        key: "rev-all-" + suspendOp,
        rev: f2.board.revision,
        session: f2.board.history[0].at,
        ...binding,
        policyKey: pol2.key,
        policyDigest: pol2.policyDigest,
        scope: "all",
        authority: "owner",
        reason: "Revoke all while " + suspendOp,
      }).status,
      "revoked",
    );
    f2.send("resume", { reason: "owner resumed" });
    f2.restart();
    assert.equal(verifyDeliveryPolicy(f2.board).status, "revoked");
    assert.equal(
      authorizeDeliveryAction(f2.board, { action: "open-pr", id: "A", checkout: f2.checkout }).allowed,
      false,
    );
  }
});

test("equivalent checkout paths accepted by matchesRepository or realpath succeed while mismatched paths fail closed", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dm-path-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const realRepo = join(root, "real-repo");
  const linkRepo = join(root, "link-repo");
  mkdirSync(realRepo);
  symlinkSync(realRepo, linkRepo);

  const f = fixture({ workflow: "pull-request", repository: realRepo });
  f.run("A", c1);
  f.accept("A");
  approvePolicy(f.board, {
    key: "pol-path",
    mode: "pr-only",
    destination: { repository: realRepo, branch: "main" },
    target: { scope: "proposal" },
  });
  approvePerm(f.board, { key: "perm-path", permission: "open-pr" });

  // Symlink path resolves via matchesRepository (as tl.mjs provides) and policy destination accepts symlink alias.
  const matchesRealpath = (task) => realpathSync(task.assignment.repository) === realpathSync(linkRepo);
  assert.equal(
    authorizeDeliveryAction(f.board, {
      action: "open-pr",
      id: "A",
      checkout: { head: base, branch: "main", repository: linkRepo, dirty: false, matchesRepository: matchesRealpath },
    }).allowed,
    true,
  );
  // Policy destination itself can use the symlink form of the approved repository.
  const fSymDest = fixture({ workflow: "pull-request", repository: realRepo });
  fSymDest.run("A", c1);
  fSymDest.accept("A");
  approvePolicy(fSymDest.board, {
    key: "pol-sym-dest",
    mode: "pr-only",
    destination: { repository: linkRepo, branch: "main" },
    target: { scope: "proposal" },
  });
  approvePerm(fSymDest.board, { key: "perm-sym-dest", permission: "open-pr" });
  assert.equal(
    authorizeDeliveryAction(fSymDest.board, {
      action: "open-pr",
      id: "A",
      checkout: { head: base, branch: "main", repository: realRepo, dirty: false },
    }).allowed,
    true,
  );
  // Equivalent path validated by checkout.matchesRepository succeeds; negative control fails closed.
  assert.equal(
    authorizeDeliveryAction(f.board, {
      action: "open-pr",
      id: "A",
      checkout: { head: base, branch: "main", repository: "/remote/alias", dirty: false, matchesRepository: () => true },
    }).allowed,
    true,
  );
  assert.equal(
    authorizeDeliveryAction(f.board, {
      action: "open-pr",
      id: "A",
      checkout: { head: base, branch: "main", repository: linkRepo, dirty: false, matchesRepository: () => false },
    }).allowed,
    false,
  );
});

test("destination change, proposal amendment, pause/halt, session drift, and tampering fail closed", () => {
  const f = fixture({ workflow: "pull-request" });
  f.run("A", c1);
  f.accept("A");
  approvePolicy(f.board, {
    key: "pol-1",
    mode: "pr-only",
    destination: { repository: "/fixture", branch: "main" },
    target: { scope: "proposal" },
  });
  approvePerm(f.board, { key: "perm-open-1", permission: "open-pr" });
  assert.equal(
    authorizeDeliveryAction(f.board, { action: "open-pr", id: "A", checkout: f.checkout }).allowed,
    true,
  );

  // Wrong branch or repository or dirty checkout denied.
  for (const badCheckout of [
    { ...f.checkout, branch: "release" },
    { ...f.checkout, repository: "/other" },
    { ...f.checkout, dirty: true },
  ]) {
    assert.equal(
      authorizeDeliveryAction(f.board, { action: "open-pr", id: "A", checkout: badCheckout }).allowed,
      false,
    );
  }

  // Pause suspends standing policy; resume restores it.
  f.send("pause", { reason: "owner pause" });
  assert.equal(verifyDeliveryPolicy(f.board).status, "suspended");
  assert.equal(
    authorizeDeliveryAction(f.board, { action: "open-pr", id: "A", checkout: f.checkout }).allowed,
    false,
  );
  f.send("resume", { reason: "owner resume" });
  assert.equal(verifyDeliveryPolicy(f.board).valid, true);

  // Tampering with mode, destination, or permissions fails closed after restart.
  for (const mutate of [
    (b) => { b.deliveryPolicy.mode = "iterative-reviewed-pr-landing"; },
    (b) => { b.deliveryPolicy.destination.branch = "evil"; },
    (b) => { b.deliveryPolicy.permissions["merge-pr"] = structuredClone(b.deliveryPolicy.permissions["open-pr"]); },
    (b) => { b.history[0].at = "2027-02-02T00:00:00.000Z"; },
  ]) {
    const copy = structuredClone(f.board);
    mutate(copy);
    assert.equal(verifyDeliveryPolicy(copy).valid, false);
    assert.equal(
      authorizeDeliveryAction(copy, { action: "open-pr", id: "A", checkout: f.checkout }).allowed,
      false,
    );
  }

  // Proposal amendment invalidates old standing policy until re-approved on the new proposal.
  const newTasks = [...f.board.proposal.tasks, {
    ...f.board.proposal.tasks[0],
    id: "D",
    title: "D",
    scope: "D",
    writePaths: ["D"],
  }];
  const p2 = f.send("propose", { tasks: newTasks }).key;
  f.send("approve", { proposal: p2, reason: "amended" });
  assert.equal(verifyDeliveryPolicy(f.board).status, "stale");
  assert.equal(
    authorizeDeliveryAction(f.board, { action: "open-pr", id: "A", checkout: f.checkout }).allowed,
    false,
  );
});

test("standing delivery policy never bypasses pending deferrals or pending evaluations", () => {
  const f = fixture({ workflow: "teamlead", withReview: true });
  f.run("A", c1);
  f.accept("A");
  approvePolicy(f.board, {
    key: "pol-safe",
    mode: "iterative-reviewed-pr-landing",
    destination: { repository: "/fixture", branch: "main" },
    target: { scope: "proposal" },
  });
  approvePerm(f.board, { key: "perm-open-safe", permission: "open-pr" });
  approvePerm(f.board, { key: "perm-merge-safe", permission: "merge-pr" });

  // Pending evaluation blocks open-pr even with standing open-pr granted.
  f.run("RA", c1);
  f.send("review", {
    id: "A",
    attempt: f.last("A").key,
    commit: c1,
    reviewer: f.last("RA").childThreadId,
    reviewerAttempt: f.last("RA").key,
    proof: "found minor defect",
    reject: true,
    findings: ["minor"],
    reviewEvidence: {
      version: 1,
      verdict: "block",
      items: [
        {
          id: "minor",
          disposition: "blocker",
          actor: "user",
          entryPoint: "cli",
          source: "input",
          steps: ["run"],
          impact: "minor glitch",
          expected: "clean",
          observed: "glitch",
          method: "controlled",
          runs: 1,
          failures: 1,
          control: "normal input clean",
          evidence: ["trace.log"],
        },
      ],
      checksNotRun: [],
    },
  });
  const blockedEval = authorizeDeliveryAction(f.board, {
    action: "open-pr",
    id: "A",
    checkout: f.checkout,
  });
  assert.equal(blockedEval.allowed, false);
  assert.match(blockedEval.reason, /Await independent evaluation/);

  // After evaluator returns DEFER, standing policy STILL blocks until the owner decides!
  const q = f.get("RA").evaluation;
  f.run(
    "EA",
    c1,
    JSON.stringify({
      review: q.review,
      reviewerAttempt: q.reviewerAttempt,
      commit: c1,
      evidenceDigest: q.evidenceDigest,
      proof: "verified minor defect",
      priorities: [
        {
          id: "minor",
          exposure: "exceptional",
          severity: "minor",
          recovery: "practical",
          benefit: "modest",
          approach: "distinct",
          reason: "Rare minor edge case",
        },
      ],
    }),
  );
  const blockedDefer = authorizeDeliveryAction(f.board, {
    action: "open-pr",
    id: "A",
    checkout: f.checkout,
  });
  assert.equal(blockedDefer.allowed, false);
  assert.match(blockedDefer.reason, /owner|continuation/i);
});
