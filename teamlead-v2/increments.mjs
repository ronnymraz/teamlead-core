import { standingAction, matchesPrDestination } from "./delivery-mode.mjs";
import { isDeepStrictEqual as same } from "node:util";
import { deliveryReport } from "./delivery.mjs";
import { hash, requireThat as check } from "./files.mjs";
import { cleanPrMerge, integrationStatus } from "./integration.mjs";
import { approvedTask } from "./proposal.mjs";
import { workflowOf } from "./workflow.mjs";

const text = (v) => typeof v === "string" && !!v.trim();
const sha = (v) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
const last = (t) => t.attempts.at(-1);
const binding = (t) => ({
  id: t.id,
  attempt: last(t)?.key ?? null,
  commit: t.commit ?? null,
  resultRev: last(t)?.resultRev ?? null,
});

// A published PR result is an observation. It grants no permission to
// publish a local integration or to substitute unrelated changes.
export function verifiedPrResult(board, task, snapshot) {
  const pr = task.increment?.pr;
  const { integration, destination, transfer } = snapshot;
  if (destination?.containsIntegration !== true || destination.branch !== task.assignment.branch)
    return false;
  const members = units(board).find((group) => group.includes(task));
  if (!members) return false;
  if (pr) {
    if (!["pr-open", "merged"].includes(pr.status) ||
        !same(members.map(binding), pr.members) ||
        (pr.status === "merged" && (pr.integrationCommit !== integration.commit ||
          pr.destinationRepo !== destination.repo))) return false;
  } else {
    // An owner merge needs a published capture before adopt-merged can record
    // host proof. Without a recorded PR only the single worker head is known.
    if (task.assignment.deliveryGroup || members.length !== 1 ||
        workflowOf(task.assignment) !== "pull-request") return false;
  }
  if (!members.every((member) => same(member.increment?.pr, pr) &&
      integrationStatus(board, member.id).ready)) return false;
  // A synthetic group head may have extra edits. It still needs its own review.
  const prHead = pr ? pr.prHead : task.commit;
  const head = members.find((member) => member.commit === prHead);
  if (!head || !integrationStatus(board, head.id).review) return false;
  if (transfer) return ["squash", "rebase"].includes(transfer.kind) &&
    transfer.matches === true && transfer.commit === integration.commit &&
    transfer.base === task.assignment.base && (transfer.groupHead ?? task.commit) === prHead;
  return integration.containsWorker === true &&
    cleanPrMerge(integration, task.assignment.base, prHead);
}

function approvedProposal(board) {
  const p = board.proposal;
  return (
    p?.status === "approved" &&
    text(p.decisionKey) &&
    text(p.key) &&
    Array.isArray(p.tasks) &&
    p.digest === hash(JSON.stringify(p.tasks))
  );
}

function approved(board, t, status) {
  approvedTask(board, t);
  if (status.review) {
    const review = t.reviews.find((r) => r.key === status.review);
    const reviewer = board.tasks.find((r) => last(r)?.key === review.reviewerAttempt);
    approvedTask(board, reviewer);
  }
}

// Only Git captures can link a worker to an integration SHA. A PR URL, remote
// tracking ref or local checkout alone cannot establish a merge.
function destination(t, evidence) {
  const { integrated, transferred, pushed, snapshot, installed, running } = evidence;
  const linked = integrated || transferred === true;
  const local = linked && snapshot.integration.branch === t.assignment.branch;
  const published = pushed && snapshot.destination.branch === t.assignment.branch;
  return {
    integrationCommit: local || published ? snapshot.integration.commit : null,
    published: !!published,
    installed,
    running,
  };
}

// Trust only a previously observed PR head for this exact group of results.
// Caller-supplied transfer metadata cannot select a different aggregate.
export function deliveryGroupHead(board, task) {
  const pr = task.increment?.pr;
  if (!task.assignment.deliveryGroup || !["pr-open", "merged"].includes(pr?.status)) return;
  const group = units(board).find((members) => members.includes(task));
  if (group?.length > 1 && same(group.map(binding), pr.members) &&
      group.every((member) => same(member.increment?.pr, pr))) return pr.prHead;
}

function units(board) {
  const groups = new Map();
  for (const t of board.tasks) {
    if (t.assignment?.role !== "implementation") continue;
    const key = t.assignment.deliveryGroup ?? t;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  return [...groups.values()];
}

function assessment(board, members, byId, checkout, authorized) {
  const ids = new Set(members.map((t) => t.id));
  const deps = new Set();
  // Walk through reviews as well, so a dependency cannot be hidden behind
  // an accepted review task. Members of one atomic unit move together.
  function collect(t) {
    for (const id of t.deps) {
      if (ids.has(id) || deps.has(id)) continue;
      deps.add(id);
      const dep = byId.get(id);
      if (dep) for (const peer of dep.members ?? [dep.task]) collect(peer);
    }
  }
  for (const t of members) {
    const { status } = byId.get(t.id);
    if (!status.ready) return { blocked: t.id + ": " + status.next };
    if (!authorized) return { blocked: "Confirm the current proposal and its exact assignments." };
    try {
      approved(board, t, status);
    } catch (error) {
      return { blocked: t.id + ": " + error.message };
    }
    collect(t);
  }
  const dependencies = [];
  for (const id of deps) {
    const dep = byId.get(id);
    if (!dep) return { blocked: "Missing dependency " + id };
    if (dep.task.assignment?.role !== "implementation") continue;
    for (const peer of dep.members) {
      const { status, delivery, merged, pr } = byId.get(peer.id);
      if (
        !status.ready ||
        !delivery.integrationCommit ||
        delivery.integrationCommit !== dep.delivery.integrationCommit ||
        ((pr || workflowOf(peer.assignment) === "pull-request") && !merged)
      )
        return { blocked: "Verify delivery of dependency " + peer.id };
      dependencies.push([
        binding(peer),
        peer.delivery.key,
        delivery.integrationCommit,
        status.check,
        status.review,
      ]);
    }
  }
  const { head, branch } = checkout ?? {};
  if (
    !sha(head) ||
    checkout.dirty === true ||
    members.some(
      (t) =>
        t.assignment.branch !== branch ||
        (checkout.matchesRepository
          ? !checkout.matchesRepository(t, board.environment)
          : checkout.repository !== undefined && checkout.repository !== t.assignment.repository),
    )
  )
    return { blocked: "Verify the approved repository, branch, clean checkout and current HEAD." };
  const inputs = members.map((t) => {
    const { status } = byId.get(t.id);
    return [binding(t), t.pins, status.check, status.review];
  });
  const stamp = hash(
    JSON.stringify([board.proposal.decisionKey, head, branch, inputs, dependencies]),
  );
  const changed = members.some((t) => t.assignment.base !== head) || dependencies.length > 0;
  return {
    stamp,
    needsRecheck: changed && members.some((t) => t.increment?.recheck?.stamp !== stamp),
  };
}

// Read-only. Pass a trusted, current {branch, head} observation, never a saved
// board path. The first member represents the whole group in the ready queue.
export function planIncrements(board, checkout) {
  const groups = units(board);
  const authorized = approvedProposal(board);
  const reports = deliveryReport(board).tasks;
  const byId = new Map(board.tasks.map((task, i) => [task.id, { task, report: reports[i] }]));
  for (const members of groups) {
    const bindings = members.map(binding);
    for (const t of members) {
      const entry = byId.get(t.id);
      const delivery = destination(t, entry.report);
      const pr = t.increment?.pr;
      const current = pr && same(pr.members, bindings);
      const merged =
        current &&
        pr.status === "merged" &&
        delivery.published &&
        delivery.integrationCommit === pr.integrationCommit &&
        entry.report.snapshot.destination.repo === pr.destinationRepo;
      Object.assign(entry, {
        members,
        delivery,
        pr,
        current,
        merged,
        status: integrationStatus(board, t.id),
      });
    }
  }
  const tasks = [];
  const ready = [];
  for (const members of groups) {
    const { blocked, needsRecheck, stamp } = assessment(board, members, byId, checkout, authorized);
    const entries = members.map((t) => byId.get(t.id));
    const prior = entries.find((e) => e.pr)?.pr;
    const stale = prior && entries.some((e) => !e.current || !same(prior, e.pr));
    let status = "ready";
    let reason = "Run preflight and obtain explicit authority for the next action.";
    if (stale) {
      status = "unknown";
      reason =
        prior.status === "merged"
          ? "The previous PR merged a different result. Propose a new assignment for follow-up work."
          : "The result changed. Reconcile the previous PR before any new request.";
    } else if (prior) {
      status = prior.status;
      if (status === "merged" && !entries.every((e) => e.merged)) status = "unknown";
      reason = {
        intent: "PR opening was claimed. Reconcile the outcome before retrying.",
        unknown: "Verify the existing PR and destination. Do not open a duplicate.",
        "pr-open": "Follow project review and checks. Merging requires separate permission.",
        merged: "Merge confirmed against the captured destination.",
      }[status];
    } else if (entries.some((e) => e.delivery.integrationCommit)) {
      const commits = new Set(entries.map((e) => e.delivery.integrationCommit));
      if (commits.size !== 1) {
        status = "unknown";
        reason = "Verify every group member against the same integration commit.";
      } else {
        status = entries.every((e) => e.delivery.published) ? "published" : "integrated";
        reason =
          status === "published"
            ? "Destination verified. PR merge is separate."
            : "Local integration verified. Publication is unconfirmed.";
      }
    } else if (blocked) {
      status = "blocked";
      reason = blocked;
    } else if (needsRecheck) {
      status = "recheck";
      reason = "Recheck this result and its dependencies against the current destination HEAD.";
    } else ready.push(members[0].id);
    for (const t of members) {
      const entry = byId.get(t.id);
      tasks.push({
        ...binding(t),
        group: t.assignment.deliveryGroup ?? null,
        members: members.map(binding),
        reviewWorkflow: workflowOf(t.assignment),
        status,
        reason,
        ready: status === "ready",
        blocked: blocked ?? null,
        needsRecheck: !!needsRecheck,
        stamp: stamp ?? null,
        intentKey: prior?.intentKey ?? null,
        ...(prior?.mergeClaim && { mergeClaim: prior.mergeClaim }),
        prHead: (!stale && prior?.prHead) || null,
        prUrl: (!stale && prior?.prUrl) || null,
        ...entry.delivery,
      });
    }
  }
  return { ready, tasks };
}

// Optional persisted view for board readers. Keep the PR claim even across a
// retry or changed SHA. Never reuse its evidence for the new result.
export function refreshIncrements(board, checkout) {
  const plan = planIncrements(board, checkout);
  const byId = new Map(board.tasks.map((t) => [t.id, t]));
  for (const row of plan.tasks) {
    const t = byId.get(row.id);
    const { status, reason, attempt, commit, resultRev, group, prUrl, integrationCommit } = row;
    t.increment = {
      ...t.increment,
      status,
      reason,
      attempt,
      commit,
      resultRev,
      group,
      prUrl,
      integrationCommit,
    };
  }
  return plan;
}

function validUrl(value) {
  if (!text(value) || !/^https:\/\//.test(value) || /[\\\s?#]/.test(value)) return false;
  const url = URL.parse(value);
  return !!url && !url.username && !url.password && url.pathname !== "/";
}

// Reconciliation is an observation, never a second claim. A corrected head
// may be observed on the same open PR only after checking the new result.
function observedPr(e, prior, members, row) {
  const { status, prUrl, prHead, integrationCommit } = e;
  check(
    prior &&
      text(e.intentKey) &&
      prior.intentKey === e.intentKey &&
      members.every((t) => same(t.increment?.pr, prior)),
    "Reconcile the exact previous PR intent",
  );
  if (status === "pr-open" && prior.status === "pr-open") {
    check(
      prior.prUrl === prUrl &&
        !same(prior.members, row.members) &&
        !row.blocked &&
        !row.needsRecheck &&
        e.attempt === row.attempt &&
        e.commit === row.commit &&
        sha(prHead) &&
        (members.length > 1 ? same(e.members, row.members) : prHead === row.commit),
      "Verify the corrected result on the same PR",
    );
    return { ...prior, rev: e.rev, prHead, members: row.members };
  }
  check(
    prior.members[0].attempt === e.attempt && prior.members[0].commit === e.commit,
    "Reconcile the exact previous result",
  );
  const pending = ["intent", "unknown"].includes(prior.status);
  if (status === "unknown" || status === "absent") {
    check(pending, "Cannot discard a confirmed PR");
    return status === "absent" ? null : { ...prior, status };
  }
  check(validUrl(prUrl) && prHead === prior.prHead, "Verify the exact PR URL and head");
  if (status === "pr-open") {
    check(pending, "PR already recorded");
    return { ...prior, status, prUrl };
  }
  check(prior.status === "pr-open" && prior.prUrl === prUrl, "Need the confirmed open PR");
  if (status === "closed") return null;
  const destinationRepo = members[0].delivery?.snapshot?.destination?.repo;
  const reports = deliveryReport({ tasks: members }).tasks;
  check(
    status === "merged" &&
      same(row.members, prior.members) &&
      sha(integrationCommit) &&
      members.every((t, i) => {
        const result = destination(t, reports[i]);
        return (
          result.published &&
          result.integrationCommit === integrationCommit &&
          t.delivery.rev > prior.rev &&
          reports[i].snapshot.destination.repo === destinationRepo
        );
      }),
    "Capture the exact published integration commit for every member before confirming merge",
  );
  return { ...prior, status, integrationCommit, destinationRepo };
}

// Inside policy.apply, after the normal binding/replay checks and before
// recording history. Persist intent as its own event BEFORE calling the host.
// Nothing here makes a network request or authorizes merge, installation or push.
export function applyIncrement(board, e, checkout) {
  check(
    e.op === "increment" &&
      text(e.key) &&
      board.phase === "open" &&
      e.rev === board.revision &&
      text(e.session) &&
      e.session === board.history[0]?.at &&
      ["environment", "project", "lead"].every((k) => text(e[k]) && e[k] === board[k]) &&
      !board.history.some((h) => h.key === e.key),
    "Need a fresh increment event for this open session",
  );
  const row = planIncrements(board, checkout).tasks.find((r) => r.id === e.id);
  check(row && row.members[0].id === e.id, "Use the first implementation of the increment");
  const members = row.members.map(({ id }) => board.tasks.find((t) => t.id === id));
  const prior = members[0].increment?.pr;
  const { status, proof, reason } = e;
  const adopt = status === "adopt-merged";
  const merge = status === "merge-intent";
  const clearing = status === "merge-absent";
  if (status === "intent" && board.proposal?.settings?.deliveryMode)
    check(board.deliveryPolicy, "Approve the selected standing delivery policy and open-pr permission first.");
  const standing = merge || (status === "intent" && board.deliveryPolicy);
  const remote = prior?.authorization?.destination?.remote;
  if (remote && e.prUrl) check(matchesPrDestination(e.prUrl, remote), "Verify the approved PR destination.");
  const release = (remote || prior?.mergeClaim) && ["absent", "closed"].includes(status);
  if (release) {
    const h = e.hostEvidence;
    const destination = prior.mergeClaim?.destination ?? prior.authorization.destination;
    check(h && h.state === status && h.pending === false && h.repository === destination.remote &&
      h.branch === destination.branch && h.head === prior.prHead && h.intentKey === prior.intentKey &&
      (status === "absent" || (h.prUrl === prior.prUrl && h.merged === false)) &&
      (!prior.mergeClaim || h.mergeKey === prior.mergeClaim.key),
      "Verify definitive host outcome, destination and exact request before releasing a claim.");
  }
  const action = status === "intent" || status === "rechecked" || merge || adopt;
  if (prior?.mergeClaim) {
    check(["merged", "closed", "merge-absent"].includes(status) && e.mergeKey === prior.mergeClaim.key,
      "Merge already claimed. Reconcile that exact host operation first.");
  }
  const allowed = [
    "op",
    "key",
    "rev",
    "session",
    "lead",
    "environment",
    "project",
    "id",
    "attempt",
    "commit",
    "status",
    "proof",
    "reason",
    ...(action
      ? ["proposal", "proposalDigest", "expectedHead", "expectedBranch", "members"]
      : ["intentKey"]),
    ...(status === "intent" ? ["authority", "prHead"] : []),
    ...(release ? ["hostEvidence"] : []),
    ...(standing ? ["permissionKey", "policyKey", "hostEvidence"] : []),
    ...(prior?.mergeClaim ? ["mergeKey"] : []),
    ...(merge ? ["authority", "prUrl", "prHead", "prEvidence", "prReviewed", "prChecksPassed", "intentKey"] : []),
    ...(clearing ? ["prUrl", "prHead", "hostEvidence"] : []),
    ...(["pr-open", "merged", "closed", "adopt-merged"].includes(status) ? ["prUrl", "prHead"] : []),
    ...(status === "pr-open" && prior?.status === "pr-open" && members.length > 1
      ? ["members"]
      : []),
    ...(status === "merged" || adopt ? ["integrationCommit"] : []),
  ];
  check(
    Object.keys(e).every((k) => allowed.includes(k)) && text(proof),
    "Supply only exact increment evidence",
  );
  let pr = prior;
  if (action) {
    check(!row.blocked, row.blocked);
    check(
      e.proposal === board.proposal.key &&
        e.proposalDigest === board.proposal.digest &&
        e.expectedHead === checkout.head &&
        e.expectedBranch === checkout.branch &&
        e.attempt === row.attempt &&
        e.commit === row.commit &&
        ((members.length === 1 && e.members === undefined) || same(e.members, row.members)),
      "Stale proposal, destination or increment members",
    );
    const authorization = standing && standingAction(board, checkout, e);
    if (merge) {
      check(prior && !prior.mergeClaim && e.intentKey === prior.intentKey &&
        e.prUrl === row.prUrl && e.prHead === row.prHead && same(prior.members, row.members) &&
        members.every((m) => same(m.increment?.pr, prior)), "Verify the exact confirmed PR and head.");
      pr = { ...prior, rev: e.rev, mergeClaim: { ...authorization, key: e.key, base: checkout.head } };
    } else if (adopt) {
      // A host observation can reconcile an owner-opened or pre-upgrade PR.
      // It never creates an intent or supersedes a pending host request.
      check(!prior && members.length === 1 && row.reviewWorkflow === "pull-request" &&
        row.published && row.integrationCommit === e.integrationCommit &&
        validUrl(e.prUrl) && e.prHead === row.commit,
        "Verify an existing merged PR and capture its exact published result first");
      pr = {
        status: "merged", rev: e.rev, members: row.members,
        prUrl: e.prUrl, prHead: e.prHead, integrationCommit: e.integrationCommit,
        destinationRepo: members[0].delivery.snapshot.destination.repo,
        proposal: e.proposal, proposalDigest: e.proposalDigest,
      };
    } else if (status === "intent") {
      check(row.ready && !prior, row.reason);
      check(
        e.authority === "open-pr" &&
          text(reason) &&
          sha(e.prHead) &&
          (members.length > 1 || e.prHead === e.commit),
        "Need explicit authority to open this exact PR",
      );
      pr = {
        status,
        intentKey: e.key,
        ...(authorization && { authorization }),
        rev: e.rev,
        members: row.members,
        prHead: e.prHead,
        expectedHead: e.expectedHead,
        expectedBranch: e.expectedBranch,
        proposal: e.proposal,
        proposalDigest: e.proposalDigest,
      };
    } else check(row.needsRecheck, "No pending base recheck");
  } else if (clearing) {
    const h = e.hostEvidence;
    check(prior?.mergeClaim && h?.state === "open" && h.pending === false && h.definitiveFailure === true &&
      h.mergeKey === e.mergeKey && h.repository === prior.mergeClaim.destination.remote &&
      h.branch === prior.mergeClaim.destination.branch && h.prUrl === prior.prUrl && e.prUrl === h.prUrl &&
      h.head === prior.prHead && e.prHead === h.head && e.intentKey === prior.intentKey &&
      e.attempt === prior.members[0].attempt && e.commit === prior.members[0].commit &&
      members.every((m) => same(m.increment?.pr, prior)), "Require definitive host failure for this exact merge request.");
    pr = { ...prior };
    delete pr.mergeClaim;
  } else {
    pr = observedPr(e, prior, members, row);
    if (status === "merged" && pr.mergeClaim) {
      pr.mergedBy = pr.mergeClaim.key;
      delete pr.mergeClaim;
    }
  }
  for (const t of members) {
    const increment = (t.increment ??= {});
    if (status === "rechecked") increment.recheck = { key: e.key, stamp: row.stamp };
    else if (pr) increment.pr = structuredClone(pr);
    else delete increment.pr;
  }
  refreshIncrements(board, checkout);
}
