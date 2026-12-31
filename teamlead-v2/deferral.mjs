import { protocol } from "./protocol.mjs";
import { verifySettings } from "./proposal.mjs";
import { isDeepStrictEqual as same } from "node:util";
import { hash, requireThat as check } from "./files.mjs";
import { workflowOf } from "./workflow.mjs";

export const DEFERRAL_PROTOCOL_VERSION = 1;
export const OWNER_DEFERRAL_DECISIONS = ["approve-defer", "fix-now", "investigate", "stop"];
export const ALLOWED_NON_DEFER_DECISIONS = ["fix-now", "investigate", "dismiss"];

// Only the saved run protocol activates live boards. Options support offline policy comparisons.
export function isDeferralProtocolActive(board, options = {}) {
  if (!board?.evaluationPolicy) return false;
  if (protocol(board)) return true;
  if (typeof options?.deferralProtocol === "boolean") return options.deferralProtocol;
  return false;
}

const text = (v) => typeof v === "string" && v.trim().length > 0;
const PLACEHOLDER =
  /^(?:n\/?a|none|unknown|tbd|todo|not (?:run|tested|checked|available)|[^\p{L}\p{N}]+)\.?$/iu;
const stated = (v) => text(v) && !PLACEHOLDER.test(v.trim());
const last = (t) => t?.attempts?.at(-1);
const sha = (v) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
const find = (board, id) => board?.tasks?.find((t) => t.id === id);

const unresolvedOnCommit = (task) =>
  (task?.reviews ?? []).filter(
    (r) => r.reject && r.commit === task.commit && !task.resolved?.includes(r.key),
  );

function evaluationFor(task, review) {
  const q = task?.evaluations?.find((item) => item.review === review.key);
  if (!q || q.status !== "complete" || q.commit !== task.commit || !text(q.evidenceDigest))
    return null;
  if (!text(q.executionDigest) || !Array.isArray(q.decisions)) return null;
  return q;
}

export function deferralDigest(board, task, review, finding, evaluation) {
  const a = last(task);
  return hash(
    JSON.stringify([
      board.environment,
      board.project,
      board.lead,
      board.history?.[0]?.at ?? null,
      task.id,
      a?.key ?? null,
      task.commit ?? null,
      a?.resultRev ?? null,
      review.key,
      finding,
      evaluation.evidenceDigest,
      evaluation.executionDigest,
      workflowOf(task.assignment),
    ]),
  );
}

function decisionIntegrity(record) {
  return hash(
    JSON.stringify([
      record.key,
      record.rev,
      record.deferralDigest,
      record.decision,
      record.authority,
      record.reason,
      record.revisitWhen ?? null,
      record.workaround ?? null,
    ]),
  );
}

function validRecordedDecision(board, task, review, finding, evaluation, record) {
  if (!record || typeof record !== "object") return false;
  const expected = deferralDigest(board, task, review, finding, evaluation);
  return (
    text(record.key) &&
    Number.isSafeInteger(record.rev) &&
    record.rev >= 0 &&
    record.taskId === task.id &&
    record.attempt === last(task)?.key &&
    record.commit === task.commit &&
    record.resultRev === last(task)?.resultRev &&
    record.review === review.key &&
    record.finding === finding &&
    record.evidenceDigest === evaluation.evidenceDigest &&
    record.executionDigest === evaluation.executionDigest &&
    record.reviewWorkflow === workflowOf(task.assignment) &&
    record.deferralDigest === expected &&
    (record.authority === "owner" || (record.authority === "unattended" &&
      record.decision === "approve-defer" && task.unattendedGrants?.some((grant) =>
        grant.key === record.key && grant.digest === record.deferralDigest &&
        board.history.some((h) => h.key === grant.decision && JSON.parse(h.payload).settingsDigest === grant.settingsDigest)))) &&
    OWNER_DEFERRAL_DECISIONS.includes(record.decision) &&
    stated(record.reason) &&
    (record.revisitWhen === undefined || stated(record.revisitWhen)) &&
    (record.workaround === undefined || stated(record.workaround)) &&
    record.integrityDigest === decisionIntegrity(record)
  );
}

// Finds the latest verified owner deferral decision bound to this exact finding,
// review, evaluation, attempt, commit, workflow and session. Returns null if absent,
// stale or tampered.
export function resolvedDeferral(board, task, reviewKey, finding) {
  if (!board || !task || !sha(task.commit) || !last(task)) return null;
  const review = unresolvedOnCommit(task).find(
    (r) => r.key === reviewKey && r.findings?.includes(finding),
  );
  if (!review) return null;
  const evaluation = evaluationFor(task, review);
  if (!evaluation) return null;
  const item = evaluation.decisions.find((d) => d.id === finding);
  if (item?.decision !== "defer") return null;
  const expected = deferralDigest(board, task, review, finding, evaluation);
  const matching = (task.deferrals ?? []).filter((d) => d?.deferralDigest === expected);
  const latest = matching.at(-1);
  if (!latest || !validRecordedDecision(board, task, review, finding, evaluation, latest))
    return null;
  return latest;
}

function deferredEntries(board, task) {
  if (!board?.evaluationPolicy || task?.assignment?.role !== "implementation") return [];
  if (!sha(task.commit) || !last(task)) return [];
  const entries = [];
  for (const review of unresolvedOnCommit(task)) {
    const evaluation = evaluationFor(task, review);
    if (!evaluation) continue;
    for (const finding of review.findings ?? []) {
      const item = evaluation.decisions.find((d) => d.id === finding);
      if (item?.decision !== "defer") continue;
      const digest = deferralDigest(board, task, review, finding, evaluation);
      const decided = resolvedDeferral(board, task, review.key, finding);
      entries.push({
        task,
        review,
        finding,
        evaluation,
        evaluationReason: item.reason ?? null,
        deferralDigest: digest,
        decided,
      });
    }
  }
  return entries;
}

// Every evaluated DEFER must hold for the owner's explicit decision. Never silently defer.
export function pendingDeferrals(board, task) {
  const tasks = task ? [task] : (board?.tasks ?? []);
  const pending = [];
  for (const t of tasks) {
    for (const entry of deferredEntries(board, t)) {
      if (entry.decided) continue;
      const a = last(t);
      pending.push({
        taskId: t.id,
        attempt: a.key,
        commit: t.commit,
        resultRev: a.resultRev ?? null,
        review: entry.review.key,
        finding: entry.finding,
        evidenceDigest: entry.evaluation.evidenceDigest,
        executionDigest: entry.evaluation.executionDigest,
        deferralDigest: entry.deferralDigest,
        reviewWorkflow: workflowOf(t.assignment),
        evaluationReason: entry.evaluationReason,
        status: "pending-owner-decision",
        action: "raise-to-owner",
        next:
          "Hold for the owner's explicit deferral decision on " +
          entry.finding +
          ". Never silently defer.",
      });
    }
  }
  return pending;
}

// Builds the exact request the lead presents to the owner before recording an explicit decision.
export function deferralRequest(board, { id, review: reviewKey, finding }) {
  check(board?.phase === "open", "Resume before requesting a deferral decision.");
  const task = find(board, id);
  check(task && task.assignment?.role === "implementation", "Unknown implementation task.");
  const entry = deferredEntries(board, task).find(
    (item) => item.review.key === reviewKey && item.finding === finding,
  );
  check(entry, "Finding does not have an evaluated DEFER on the current commit.");
  const session = board.history?.[0]?.at;
  check(
    [board.environment, board.project, board.lead, session].every(text) &&
      Number.isSafeInteger(board.revision),
    "Need current open session to request a deferral decision.",
  );
  const a = last(task);
  return {
    op: "decide-deferral",
    environment: board.environment,
    project: board.project,
    lead: board.lead,
    session,
    rev: board.revision,
    id: task.id,
    attempt: a.key,
    commit: task.commit,
    resultRev: a.resultRev ?? null,
    review: entry.review.key,
    finding: entry.finding,
    evidenceDigest: entry.evaluation.evidenceDigest,
    executionDigest: entry.evaluation.executionDigest,
    reviewWorkflow: workflowOf(task.assignment),
    deferralDigest: entry.deferralDigest,
    allowedDecisions: [...OWNER_DEFERRAL_DECISIONS],
  };
}

const ALLOWED_KEYS = new Set([
  "op",
  "key",
  "rev",
  "session",
  "environment",
  "project",
  "lead",
  "id",
  "attempt",
  "commit",
  "resultRev",
  "review",
  "finding",
  "evidenceDigest",
  "executionDigest",
  "reviewWorkflow",
  "deferralDigest",
  "decision",
  "authority",
  "reason",
  "revisitWhen",
  "workaround",
]);

function recordFromEvent(event) {
  const record = {
    key: event.key,
    rev: event.rev,
    taskId: event.id,
    attempt: event.attempt,
    commit: event.commit,
    resultRev: event.resultRev ?? null,
    review: event.review,
    finding: event.finding,
    evidenceDigest: event.evidenceDigest,
    executionDigest: event.executionDigest,
    reviewWorkflow: event.reviewWorkflow,
    deferralDigest: event.deferralDigest,
    decision: event.decision,
    authority: event.authority,
    reason: event.reason,
    ...(event.revisitWhen !== undefined && { revisitWhen: event.revisitWhen }),
    ...(event.workaround !== undefined && { workaround: event.workaround }),
  };
  record.integrityDigest = decisionIntegrity(record);
  return record;
}

export function validateDeferralDecision(board, event) {
  check(event && typeof event === "object" && !Array.isArray(event), "Supply a deferral decision event.");
  check(
    Object.keys(event).every((k) => ALLOWED_KEYS.has(k)),
    "Unexpected field in deferral decision event.",
  );
  check(event.op === "decide-deferral" && text(event.key), "Supply op decide-deferral and a unique key.");
  check(
    event.authority === "owner",
    "Deferral decisions require explicit owner authority, never inferred or delegated.",
  );
  check(
    OWNER_DEFERRAL_DECISIONS.includes(event.decision),
    "Choose an owner deferral decision: " + OWNER_DEFERRAL_DECISIONS.join(", "),
  );
  check(stated(event.reason), "Supply a concrete owner rationale for the deferral decision.");
  check(
    event.revisitWhen === undefined || stated(event.revisitWhen),
    "Supply a concrete revisit condition or omit revisitWhen.",
  );
  check(
    event.workaround === undefined || stated(event.workaround),
    "Supply a concrete workaround or omit workaround.",
  );
  const task = find(board, event.id);
  check(task, "Unknown implementation task.");
  const priorByKey = (task.deferrals ?? []).find((d) => d.key === event.key);
  if (priorByKey) {
    const candidate = recordFromEvent(event);
    check(same(priorByKey, candidate), "Deferral decision key already used.");
    return { replay: true, record: priorByKey };
  }
  const expected = deferralRequest(board, {
    id: event.id,
    review: event.review,
    finding: event.finding,
  });
  const { allowedDecisions: _unused, ...pinned } = expected;
  const submitted = {
    op: event.op,
    environment: event.environment,
    project: event.project,
    lead: event.lead,
    session: event.session,
    rev: event.rev,
    id: event.id,
    attempt: event.attempt,
    commit: event.commit,
    resultRev: event.resultRev ?? null,
    review: event.review,
    finding: event.finding,
    evidenceDigest: event.evidenceDigest,
    executionDigest: event.executionDigest,
    reviewWorkflow: event.reviewWorkflow,
    deferralDigest: event.deferralDigest,
  };
  check(same(submitted, pinned), "Stale or mismatched deferral decision context.");
  const existing = resolvedDeferral(board, task, event.review, event.finding);
  check(
    !existing || existing.decision !== event.decision,
    "Duplicate deferral decision for this exact finding and evidence.",
  );
  return { replay: false, record: recordFromEvent(event) };
}

// Records the owner's explicit decision without modifying reviewer verdicts, unresolved
// objections, or the approved reviewWorkflow.
export function applyDeferralDecision(board, event) {
  const { replay, record } = validateDeferralDecision(board, event);
  if (replay) return false;
  const task = find(board, event.id);
  (task.deferrals ??= []).push(record);
  return record;
}

// Returns a blocking reason whenever any DEFER lacks the owner's explicit decision, or
// when the owner explicitly decided stop on an active finding.
export function deferralGate(board, task) {
  const pending = pendingDeferrals(board, task);
  if (pending.length) {
    const ids = [...new Set(pending.map((p) => p.finding))];
    return (
      "Hold for the owner's explicit deferral decision on " +
      ids.join(", ") +
      ". Never silently defer."
    );
  }
  const entries = deferredEntries(board, task);
  const stopped = entries.filter((e) => e.decided?.decision === "stop");
  if (stopped.length) {
    return (
      "Owner stopped work on deferred finding(s): " +
      [...new Set(stopped.map((e) => e.finding))].join(", ") +
      "."
    );
  }
  return undefined;
}

const safeId = (id) => (/^\w[\w.:-]{0,79}$/.test(id) ? id : "unnamed");

// Safe summary for status/startup/handoff: identifiers and counts only, never raw prose.
export function deferralSummary(board) {
  const items = [];
  let pending = 0;
  let decided = 0;
  for (const t of board?.tasks ?? []) {
    for (const entry of deferredEntries(board, t)) {
      if (entry.decided) {
        decided++;
        items.push({
          taskId: safeId(t.id),
          finding: safeId(entry.finding),
          review: safeId(entry.review.key),
          status: "decided",
          decision: entry.decided.decision,
          reviewWorkflow: workflowOf(t.assignment),
        });
      } else {
        pending++;
        items.push({
          taskId: safeId(t.id),
          finding: safeId(entry.finding),
          review: safeId(entry.review.key),
          status: "pending-owner-decision",
          decision: null,
          reviewWorkflow: workflowOf(t.assignment),
        });
      }
    }
  }
  return { pending, decided, items };
}

// Capture the grant at settlement. Later amendments cannot authorize an earlier
// unanswered question or turn a saved preference into a decision.
export function recordUnattended(s, task, q, event) {
  if (!protocol(s) || !s.unattended || !verifySettings(s) || q.status !== "complete") return;
  for (const item of q.decisions.filter((d) => d.decision === "defer")) {
    const review = task.reviews.find((r) => r.key === q.review);
    if (!review || !stated(item.reason) || !review.findings.includes(item.id)) continue;
    const digest = deferralDigest(s, task, review, item.id, q);
    const key = event.key + "/" + digest;
    (task.unattendedGrants ??= []).push({ key, digest, decision: s.proposal.decisionKey,
      settingsDigest: s.settingsDigest });
    (task.deferrals ??= []).push(recordFromEvent({
      key, rev: event.rev, id: task.id, attempt: q.attempt, commit: q.commit, resultRev: q.resultRev,
      review: q.review, finding: item.id, evidenceDigest: q.evidenceDigest, executionDigest: q.executionDigest,
      reviewWorkflow: workflowOf(task.assignment), deferralDigest: digest, decision: "approve-defer",
      authority: "unattended", reason: item.reason,
    }));
  }
}

// A disposition leaves the original objection in the evidence ledger.
export function deferredReview(board, task, review) {
  if (!protocol(board) || !review?.reject || !review.findings?.length ||
      review.attempt !== last(task)?.key || review.rev <= last(task)?.resultRev ||
      task.resolved?.includes(review.key)) return false;
  const order = task.evaluations?.find((q) => q.review === review.key)?.continuation;
  if (["stop", "escalate"].includes(order?.decision) && !order.consumedBy) return false;
  return review.findings.every((id) =>
    resolvedDeferral(board, task, review.key, id)?.decision === "approve-defer");
}

export function deferralLedger(board) {
  return board.tasks.flatMap((task) => (task.evaluations ?? []).flatMap((q) =>
    q.decisions.filter((item) => item.decision === "defer").map((item) => {
      const actions = task.deferrals?.filter((d) => d.review === q.review && d.finding === item.id) ?? [];
      const last = actions.at(-1);
      return { task: task.id, attempt: q.attempt, commit: q.commit, review: q.review, finding: item.id,
        rationale: item.reason, disposition: last?.decision ?? (task.resolved?.includes(q.review)
          ? "withdrawn" : "pending-owner-decision"), authority: last?.authority ?? null,
        decisions: actions.map(({ decision, reason, revisitWhen, workaround }) =>
          ({ decision, reason, revisitWhen, workaround })) };
    })));
}
