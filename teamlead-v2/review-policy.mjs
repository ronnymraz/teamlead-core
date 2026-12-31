import { protocol, unusedReservation } from "./protocol.mjs";
import { isDeepStrictEqual as same } from "node:util";
import { isDeferralProtocolActive, resolvedDeferral } from "./deferral.mjs";
import { hash } from "./files.mjs";

export const CONTINUATION_PROTOCOL_VERSION = 1;
export const OWNER_CONTINUATION_DECISIONS = ["continue", "redirect", "stop"];

export function isContinuationProtocolActive(board, options = {}) {
  if (!board?.evaluationPolicy) return false;
  if (protocol(board)) return true;
  if (typeof options?.continuationProtocol === "boolean") return options.continuationProtocol;
  return false;
}

export function continuationResolutionIntegrity(rec) {
  return hash(
    JSON.stringify([
      rec.key,
      rec.rev,
      rec.taskId,
      rec.attempt,
      rec.commit ?? null,
      rec.evidenceDigest,
      rec.source,
      rec.review ?? null,
      rec.evaluatorDecision,
      rec.executionDigest,
      rec.resolutionDigest,
      rec.decision,
      rec.authority,
      rec.reason,
      rec.direction ?? null,
    ]),
  );
}

const text = (v) => typeof v === "string" && v.trim().length > 0;
const texts = (v) => Array.isArray(v) && v.length > 0 && [...v].every(text);
const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const line = (v) => v.trim().replace(/\s+/g, " ");
// Compare wording without case, spacing or punctuation. A word that looks like a file name keeps
// its punctuation, because src/order-items.js and src/order/items.js are different files. Case is
// ignored there too, as it is for write claims. Meaning stays with the lead.
const FILE = /[\\/_]|^\.[\p{L}\p{N}]|[^.]\.[^.]/u;
export const plain = (v) =>
  v
    .normalize("NFKC")
    .toLowerCase()
    .split(/\s+/)
    .map((word) => {
      const name = word
        .replace(/^["'`(]+|["'`),.;:!?]+$/g, "")
        .replace(/^(?:\.\/)+|\/+$/g, "");
      return FILE.test(name) ? name : word.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    })
    .filter(Boolean)
    .join(" ") || v.trim();
const PLACEHOLDER =
  /^(?:n\/?a|none|unknown|tbd|todo|not (?:run|tested|checked|available)|[^\p{L}\p{N}]+)\.?$/iu;
export const stated = (v) => text(v) && !PLACEHOLDER.test(v.trim());

const OUTER = [
  "attempt",
  "commit",
  "environment",
  "findings",
  "key",
  "lead",
  "project",
  "proof",
  "reject",
  "rev",
  "reviewer",
  "reviewerAttempt",
  "session",
];

function check(ok, problem) {
  if (!ok) throw Error("Review evidence needs clarification: " + problem);
}

function checkCounts({ id, runs, failures }) {
  for (const n of [runs, failures])
    check(n === undefined || count(n), id + " has an invalid run count");
  check(
    runs === undefined || failures === undefined || failures <= runs,
    id + " reports more failures than runs",
  );
}

function checkBlocker(item) {
  const { id, runs, failures, method } = item;
  for (const key of ["actor", "entryPoint", "source", "impact", "control"])
    check(stated(item[key]), id + " needs " + key);
  for (const key of ["expected", "observed"]) check(text(item[key]), id + " needs " + key);
  check(texts(item.steps) && item.steps.every(stated), id + " needs specific steps");
  check(texts(item.evidence), id + " needs evidence references");
  check(
    !item.evidence.some((ref) => /^(?!file:)[a-z][a-z\d+.-]*:\/\//i.test(ref.trim())),
    id + " needs local evidence references",
  );
  check(
    line(item.expected) !== line(item.observed),
    id + " observed what it expected, so it shows no defect",
  );
  check(runs > 0 && failures > 0, id + " needs positive runs and failures");
  check(
    ["deterministic", "controlled", "repeated"].includes(method),
    id + " needs method deterministic, controlled or repeated",
  );
  check(method !== "repeated" || failures > 1, id + " needs at least two repeated failures");
  check(
    method !== "deterministic" || failures === runs,
    id + " passed on some runs, so it is not deterministic",
  );
  check(failures > 1 || runs === 1, id + " failed once and passed on every other run");
}

// Checks the shape and internal consistency of a reviewer's report. It cannot establish
// that a workflow is reachable or that a run happened. The lead verifies those.
export function validateReviewEvidence(reviewEvidence) {
  check(record(reviewEvidence), "supply a version 1 reviewEvidence object");
  const { version, verdict, items, checksNotRun } = reviewEvidence;
  check(version === 1, "unsupported reviewEvidence version");
  check(["approve", "block", "clarify"].includes(verdict), "use approve, block or clarify");
  check(Array.isArray(items), "items must be an array");
  check(
    Array.isArray(checksNotRun) && [...checksNotRun].every(text),
    "checksNotRun must be an array of descriptions",
  );
  const ids = new Set();
  for (const item of items) {
    check(record(item) && text(item.id) && item.id === item.id.trim(), "every item needs an id");
    check(!ids.has(item.id), "duplicate item " + item.id);
    ids.add(item.id);
    checkCounts(item);
    if (item.disposition === "blocker") checkBlocker(item);
    else {
      check(
        ["observation", "needs-evidence"].includes(item.disposition),
        item.id + " needs disposition blocker, observation or needs-evidence",
      );
      check(text(item.reason), item.id + " needs a reason");
    }
  }
  for (const value of [reviewEvidence, ...items])
    for (const key of OUTER)
      check(!Object.hasOwn(value, key), "keep " + key + " on the event, outside the evidence");
  const found = (disposition) => items.some((item) => item.disposition === disposition);
  const implied = found("blocker") ? "block" : found("needs-evidence") ? "clarify" : "approve";
  check(verdict === implied, "verdict " + verdict + " contradicts items that imply " + implied);
  return reviewEvidence;
}

const ids = (e, ...dispositions) =>
  (e.reviewEvidence?.items ?? [])
    .filter((item) => dispositions.includes(item.disposition))
    .map((item) => item.id);

// These are lead judgments about the supported workflow. Probe counts establish
// reproducibility but cannot estimate how frequently users encounter the inputs.
const dimensions = {
  exposure: ["routine", "conditional", "exceptional", "unknown"],
  severity: ["severe", "material", "minor", "unknown"],
  recovery: ["automatic", "practical", "difficult", "none", "unknown"],
  benefit: ["substantial", "modest", "unknown"],
  approach: ["distinct", "repeat", "uncertain"],
};

function priorityDecision({ exposure, severity, recovery, benefit, approach }) {
  if (approach !== "distinct")
    return ["investigate", "Identify a different remedy or new evidence before another attempt."];
  if (severity === "severe")
    return ["fix-now", "Prevent serious harm even if the triggering conditions are rare."];
  if (severity === "unknown" || benefit === "unknown")
    return ["investigate", "Establish the impact and what another correction would improve."];
  if (severity === "minor" || recovery === "automatic")
    return ["defer", "Revisit if the remaining impact becomes material."];
  if (exposure === "unknown" || recovery === "unknown")
    return ["investigate", "Check the real entry path and whether users can recover."];
  if (benefit === "modest" || (exposure === "exceptional" && recovery === "practical"))
    return ["defer", "Record the workaround and the conditions for reconsidering the fix."];
  return ["fix-now", "The change materially improves a supported workflow."];
}

function evaluatePriorities(findings, priorities) {
  check(
    Array.isArray(priorities) && priorities.length === findings.length,
    "supply one priority for each confirmed finding",
  );
  const pending = new Set(findings);
  return [...priorities].map((p) => {
    check(record(p) && pending.delete(p.id), "unknown or duplicate priority ID");
    for (const [field, values] of Object.entries(dimensions))
      check(values.includes(p[field]), p.id + " needs " + field + " from " + values.join(", "));
    check(stated(p.reason), p.id + " needs an evidence-based priority reason");
    const [decision, next] = priorityDecision(p);
    return { id: p.id, decision, next };
  });
}

// Read-only advice. A decision cannot resolve a review or authorize a start.
export function triageReview({ reviewEvidence, priorities = [] }) {
  const { items } = validateReviewEvidence(reviewEvidence);
  const blockers = items.filter((i) => i.disposition === "blocker").map((i) => i.id);
  const decisions = evaluatePriorities(blockers, priorities);
  for (const { id, disposition } of items) {
    if (disposition === "needs-evidence")
      decisions.push({ id, decision: "investigate", next: "Obtain the missing evidence." });
    if (disposition === "observation")
      decisions.push({
        id,
        decision: "dismiss",
        next: "Keep the observation without starting work.",
      });
  }
  return { decisions };
}

// The outer event repeats the decision for older readers. It must agree with the evidence.
export function validateVerdict(e) {
  const { verdict } = validateReviewEvidence(e.reviewEvidence);
  const blockers = ids(e, "blocker");
  check(e.reject === (verdict === "block"), "reject contradicts verdict " + verdict);
  check(
    Array.isArray(e.findings) &&
      e.findings.length === blockers.length &&
      blockers.every((id) => e.findings.includes(id)),
    "findings must list each confirmed blocker once and nothing else",
  );
  return verdict;
}

// Records written before structured evidence keep the meaning they had when Core accepted them.
export function approves(e) {
  if (e.reject !== false || !Array.isArray(e.findings) || e.findings.length) return false;
  if (e.reviewEvidence === undefined) return true;
  try {
    return validateVerdict(e) === "approve";
  } catch {
    return false;
  }
}

const onResult = (t) => (e) => e.commit === t.commit;
const verdicts = (t) =>
  [...t.reviews, ...(t.clarifications ?? [])]
    .filter((e) => e.reviewEvidence && onResult(t)(e))
    .sort((a, b) => a.rev - b.rev);

// An evidence request stays open until the reviewer who raised it approves or answers it, or a
// later verdict lists the same item as a blocker or an observation. A withdrawn verdict settles
// nothing. When one review asks again under the same ID, its latest request is the open one.
export function openQuestions(t) {
  const all = verdicts(t);
  const open = new Map();
  all.forEach((asked, i) => {
    const { key: review, reviewer, reviewerAttempt } = asked;
    const later = all.slice(i + 1).filter((e) => !t.resolved?.includes(e.key));
    for (const id of ids(asked, "needs-evidence")) {
      const settled =
        later.some(
          (e) =>
            (e.reviewer === reviewer && e.reviewEvidence.verdict === "approve") ||
            ids(e, "blocker", "observation").includes(id),
        ) ||
        t.answers?.some(
          (a) =>
            onResult(t)(a) &&
            a.question === id &&
            a.reviewerAttempt === reviewerAttempt &&
            a.rev > asked.rev,
        );
      if (!settled)
        open.set(JSON.stringify([reviewerAttempt, id]), { id, review, reviewer, reviewerAttempt });
    }
  });
  return [...open.values()];
}

// Closes one evidence request on the commit its reviewer inspected, also after a later attempt
// returned that commit unchanged. It is not a verdict, so it approves and withdraws nothing.
export function validateAnswer(t, e) {
  const { key, rev, attempt, commit, review, question, proof, reason } = e;
  const asked = openQuestions(t).find((q) => q.review === review && q.id === question);
  if (!asked) throw Error("Name an outstanding evidence request and the review that recorded it");
  const { reviewer, reviewerAttempt } = asked;
  if (e.reviewer !== reviewer || e.reviewerAttempt !== reviewerAttempt)
    throw Error("Only the original reviewer and review attempt can answer this evidence request");
  if (!stated(proof) || !stated(reason))
    throw Error("Supply the evidence that answers the request and the reason it settles it");
  return { key, rev, attempt, commit, review, question, reviewer, reviewerAttempt, proof, reason };
}

const unresolved = (t) =>
  t.reviews.filter((r) => r.reject && onResult(t)(r) && !t.resolved?.includes(r.key));
// Older rejections can lack finding names. Null stands for the rejection as a whole.
const named = (r) => (r.findings?.length ? [...new Set(r.findings)] : [null]);
const repeats = (t, reviewer, id, after) =>
  unresolved(t).findLast((r) => r.reviewer === reviewer && r.rev > after && named(r).includes(id));

function disputed(t, r, id) {
  return !!t.disputes?.some(
    (d) =>
      onResult(t)(d) &&
      d.reviewer === r.reviewer &&
      (id === null ? d.review === r.key : d.findings.includes(id)) &&
      !repeats(t, r.reviewer, id, d.rev),
  );
}

// Separates findings that can be corrected from findings that failed to reproduce and
// are waiting for their original reviewer. Neither group is waived.
export function correctionNeeds(t, checkFailed) {
  const findings = new Set();
  const contested = new Set();
  let unnamed = false;
  for (const r of unresolved(t))
    for (const id of named(r)) {
      if (disputed(t, r, id)) contested.add(id ?? r.key);
      else if (id === null) unnamed = true;
      else findings.add(id);
    }
  for (const id of findings) contested.delete(id);
  const held = t.assessment?.hold === true && t.assessment.commit === t.commit;
  return {
    needed: findings.size > 0 || unnamed || checkFailed || held,
    findings: [...findings],
    disputed: [...contested],
  };
}

function embeddedOwnerAllows(board, t, review, evaluation) {
  const cont = evaluation?.continuation;
  const res = cont?.ownerResolution;
  const a = t.attempts.at(-1);
  if (!res || typeof res !== "object" || cont.consumedBy) return false;
  if (res.authority !== "owner" || !["continue", "redirect"].includes(res.decision)) return false;
  if (!stated(res.reason) || !stated(res.direction)) return false;
  if (
    !text(res.key) ||
    !Number.isSafeInteger(res.rev) ||
    res.rev < 0 ||
    res.taskId !== t.id ||
    res.attempt !== a?.key ||
    res.commit !== t.commit ||
    res.source !== "review-evaluation" ||
    res.review !== review.key ||
    res.evaluatorDecision !== cont.decision ||
    res.executionDigest !== evaluation.executionDigest ||
    !text(res.evidenceDigest) ||
    !text(res.resolutionDigest)
  )
    return false;
  const expectedResolution = hash(
    JSON.stringify([
      board.environment,
      board.project,
      board.lead,
      board.history?.[0]?.at ?? null,
      t.id,
      a?.key ?? null,
      t.commit ?? null,
      res.evidenceDigest,
      "review-evaluation",
      review.key,
      cont.decision,
      evaluation.executionDigest,
    ]),
  );
  return (
    res.resolutionDigest === expectedResolution &&
    res.integrityDigest === continuationResolutionIntegrity(res)
  );
}

// A priority cannot withdraw a verdict. Pre-activation keeps the base carry
// behavior on mixed reports while preserving all unresolved objections. When
// activated by the approved run protocol, every
// evaluated defer holds for the owner's explicit decision and is never silently
// deferred. When continuation protocol is activated, embedded stop/escalate
// directives also block until explicitly resolved by the owner.
export function correctionScope(board, t, checkFailed, options = {}) {
  const needs = correctionNeeds(t, checkFailed);
  if (!board.evaluationPolicy || t.assignment?.role !== "implementation") return needs;
  const deferralActive = isDeferralProtocolActive(board, options);
  const continuationActive = isContinuationProtocolActive(board, options);
  const held = new Set();
  const unapprovedDeferrals = new Set();
  const approvedDeferrals = new Set();
  const ownerFixNow = new Set();
  const embeddedDirectives = [];
  let ownerStopped = false;
  let embeddedStopped = false;
  for (const r of unresolved(t)) {
    const evaluation = t.evaluations?.find((q) => q.review === r.key);
    if (continuationActive && evaluation?.continuation) {
      const d = evaluation.continuation.decision;
      if ((d === "stop" || d === "escalate") && !embeddedOwnerAllows(board, t, r, evaluation)) {
        embeddedStopped = true;
        embeddedDirectives.push({
          review: r.key,
          decision: d,
          reason: evaluation.continuation.reason,
        });
      }
    }
    for (const id of r.findings) {
      const decision = evaluation?.decisions.find((item) => item.id === id)?.decision;
      if (decision === "fix-now") continue;
      if (decision === "defer" && deferralActive) {
        const owner = resolvedDeferral(board, t, r.key, id);
        if (!owner) {
          unapprovedDeferrals.add(id);
          held.add(id);
        } else if (owner.decision === "fix-now") {
          ownerFixNow.add(id);
        } else if (owner.decision === "approve-defer") {
          approvedDeferrals.add(id);
          if (!protocol(board)) held.add(id);
        } else {
          if (owner.decision === "stop") ownerStopped = true;
          held.add(id);
        }
        continue;
      }
      held.add(id);
    }
  }
  const accepted = (id) => protocol(board) && approvedDeferrals.has(id) &&
    unresolved(t).filter((r) => r.findings.includes(id)).every((r) =>
      resolvedDeferral(board, t, r.key, id)?.decision === "approve-defer");
  const findings = needs.findings.filter((id) => !held.has(id) && !accepted(id));
  const pending = [...held, ...openQuestions(t).map((q) => q.id)];
  const blocked =
    needs.disputed.length ||
    unapprovedDeferrals.size ||
    ownerStopped ||
    embeddedStopped ||
    (held.size && !findings.length && !checkFailed);
  return {
    ...needs,
    needed: needs.needed && (findings.length > 0 || !protocol(board) || !approvedDeferrals.size ||
      !!checkFailed || !!held.size || (t.assessment?.hold === true && t.assessment.commit === t.commit)),
    findings,
    pending,
    blocked: !!blocked,
    ...(unapprovedDeferrals.size && { unapprovedDeferrals: [...unapprovedDeferrals] }),
    ...(approvedDeferrals.size && { approvedDeferrals: [...approvedDeferrals] }),
    ...(ownerFixNow.size && { ownerFixNow: [...ownerFixNow] }),
    ...(embeddedDirectives.length && { embeddedDirectives }),
  };
}

// Items deliberately left out of a correction must be addressed explicitly
// on the new result. A generic clean report cannot erase them.
export function outstandingCarry(t) {
  if (!t.carry?.length) return [];
  const a = t.attempts.at(-1);
  const addressed = new Set();
  for (const e of t.answers ?? [])
    if (e.commit === t.commit && e.rev > a.resultRev) addressed.add(e.question);
  for (const e of verdicts(t)) {
    if (e.attempt !== a.key || e.rev <= a.resultRev) continue;
    for (const item of e.reviewEvidence.items)
      if (item.disposition !== "needs-evidence") addressed.add(item.id);
  }
  return t.carry.filter((id) => !addressed.has(id));
}

// Returns whether the event repeats a disputed finding with new evidence. That answers an
// evidence question, so it is not another rejection.
export function checkRepeat(t, e) {
  const prior = verdicts(t).findLast((r) => r.reviewerAttempt === e.reviewerAttempt);
  if (
    t.reviews.some(
      (r) => r.reviewer === e.reviewer && r.commit === e.commit && r.proof === e.proof,
    ) ||
    (prior && same(prior.reviewEvidence, e.reviewEvidence))
  )
    throw Error("Duplicate review");
  if (!e.reject) return false;
  const own = unresolved(t).filter((r) => r.reviewer === e.reviewer);
  const contested = e.findings.filter((id) => own.some((r) => disputed(t, r, id)));
  const item = (r, id) => r.reviewEvidence?.items.find((x) => x.id === id);
  for (const id of contested)
    check(
      !own.some((r) => same(item(r, id), item(e, id))),
      id + " did not reproduce. Supply new evidence or withdraw it",
    );
  if (!e.findings.every((id) => own.some((r) => named(r).includes(id)))) return false;
  if (!contested.length) throw Error("Duplicate review. These findings are already recorded.");
  return true;
}

export function validateDispute(t, e) {
  const r = unresolved(t).find((r) => r.key === e.review);
  if (
    !r ||
    !text(e.proof) ||
    !text(e.reason) ||
    !Array.isArray(e.findings) ||
    !(r.findings?.length ? e.findings.length : !e.findings.length) ||
    !e.findings.every((id) => r.findings.includes(id))
  )
    throw Error(
      "Name an outstanding rejection, its findings that did not reproduce, the probe result and reason",
    );
  const { key, rev, commit, review, findings } = e;
  return { key, rev, commit, review, reviewer: r.reviewer, findings };
}

const failure = (t, match) =>
  t.checks.findLast(match)?.pass === false ||
  t.reviews.some((r) => r.reject && match(r) && !t.resolved?.includes(r.key)) ||
  (t.assessment?.hold === true && match(t.assessment));

// Finished attempts of a task whose last result is still rejected or failing. A new reservation,
// a failed launch or a worker that made no edit moves the task out of blocked, but settles
// nothing. A withdrawal, a passing check or a different commit does.
function failedAttempts(t) {
  const done = t.attempts.filter((a) => a.state === "completed");
  if (t.state === "blocked") return done;
  const commit = t.commit ?? done.at(-1)?.commit;
  if (!commit || !failure(t, (e) => e.commit === commit)) return [];
  // Returning the rejected commit unchanged did not try the new approach.
  return done.filter((a, i) => i < done.length - 1 || failure(t, (e) => e.attempt === a.key));
}

// A remedy failed when its attempt finished and the task needed another one.
function failedRemedies(board, t) {
  return board.tasks.flatMap((task) => {
    const failed = failedAttempts(task);
    return (task.remedies ?? [])
      .filter(
        (r, i, all) =>
          task.attempts.find((a) => a.key === r.attempt)?.state === "completed" &&
          (i < all.length - 1 || failed.some((a) => a.key === r.attempt)),
      )
      .map((r) => ({ ...r, local: task === t }));
  });
}

export function validateCorrection(board, t, correction, checkFailed, options = {}) {
  const need = (ok, reason) => {
    if (!ok) throw Error(reason);
  };
  const {
    needed,
    findings,
    disputed: contested,
    pending,
    blocked,
    unapprovedDeferrals,
    ownerFixNow,
    embeddedDirectives,
  } = correctionScope(board, t, checkFailed, options);
  need(
    !embeddedDirectives?.length,
    "Evaluator directed " +
      embeddedDirectives?.[0]?.decision +
      " for " +
      t.id +
      " (" +
      embeddedDirectives?.[0]?.reason +
      "). Obtain explicit owner resolution before correcting.",
  );
  need(
    !unapprovedDeferrals?.length,
    "Hold for the owner's explicit deferral decision before correcting: " +
      unapprovedDeferrals?.join(", ") +
      " (never silently defer; obtain explicit owner approval or fix-now direction).",
  );
  need(!blocked, "Resolve disputed findings or obtain evidence supporting a fix-now correction first.");
  need(
    needed,
    contested.length
      ? "The findings did not reproduce. Obtain the original reviewer's clarification before any correction."
      : "No outstanding finding or failed check supports a correction. Recheck the result.",
  );
  need(
    record(correction) &&
      ["cause", "remedy", "reproduction", "control"].every((k) => stated(correction[k])),
    "Reproduce the problem first. Supply correction with baseline, findings, cause, remedy, reproduction and control.",
  );
  need(
    correction.baseline === t.commit,
    "Reproduce on the blocked result. Set correction.baseline to its exact commit.",
  );
  need(
    Array.isArray(correction.findings) &&
      correction.findings.length === findings.length &&
      findings.every((id) => correction.findings.includes(id)),
    "correction.findings must list every outstanding reproduced finding: " +
      (findings.join(", ") || "none"),
  );
  const { priorities = [] } = correction;
  for (const { id, decision, next } of evaluatePriorities(findings, priorities)) {
    const ownerDirected = decision === "defer" && ownerFixNow?.includes(id);
    need(decision === "fix-now" || ownerDirected, id + ": " + decision + ". " + next);
  }
  const failed = failedRemedies(board, t);
  const repeat = failed.find(
    (r) =>
      plain(r.remedy) === plain(correction.remedy) &&
      (r.local || plain(r.cause) === plain(correction.cause)),
  );
  const { newEvidence } = correction;
  need(
    !repeat ||
      (stated(newEvidence) &&
        !failed.some((r) =>
          [r.reproduction, r.newEvidence].some((v) => text(v) && plain(v) === plain(newEvidence)),
        )),
    "This remedy already failed in " +
      repeat?.attempt +
      ". Change it, or supply newEvidence that was not available then.",
  );
  const { baseline, cause, remedy, reproduction, control } = correction;
  return {
    baseline,
    findings: [...findings],
    ...(pending?.length && { pending }),
    ...(priorities.length && { priorities: structuredClone(priorities) }),
    cause,
    remedy,
    reproduction,
    control,
    ...(newEvidence !== undefined && { newEvidence }),
  };
}

// A new task ID does not make a rejected approach new.
export function repeatsFailedStrategy(board, t, { base, strategy }) {
  const scope = (task) => plain([task.assignment?.scope ?? []].flat().join(" "));
  const tried = (other) => {
    if (other === t) return other.attempts.filter((a) => !protocol(board) || !unusedReservation(a));
    const replaces =
      other.assignment?.role === "implementation" &&
      t.assignment?.role === "implementation" &&
      scope(other) === scope(t);
    return replaces ? failedAttempts(other) : [];
  };
  return board.tasks
    .flatMap(tried)
    .some((a) => a.base === base && text(a.strategy) && plain(a.strategy) === plain(strategy));
}

// Older findings can be prose. Only short identifiers leave the board through status.
export const label = (id) => (/^\w[\w.:-]{0,79}$/.test(id) ? id : "unnamed");

export function reviewDisposition(t, { approved, checkStatus }) {
  const { findings, disputed: contested } = correctionNeeds(t, checkStatus === "failed");
  const all = verdicts(t);
  const questions = [...new Set(openQuestions(t).map(({ id }) => id))];
  const observations = new Set(all.flatMap((e) => ids(e, "observation")));
  return {
    status: unresolved(t).length
      ? "rejected"
      : questions.length
        ? "needs-evidence"
        : approved
          ? "approved"
          : "none",
    blockers: findings.map(label),
    disputed: contested.map(label),
    needsEvidence: questions.map(label),
    observations: [...observations].map(label),
    check: checkStatus,
    checksNotRun: new Set(all.flatMap((e) => e.reviewEvidence.checksNotRun)).size,
  };
}
