import { seatsOf } from "./protocol.mjs";
import { isDeepStrictEqual as same } from "node:util";
import { active } from "./controls.mjs";
import { hash, requireThat as check } from "./files.mjs";

const count = (n) => Number.isSafeInteger(n) && n >= 0;

function timestamp(value) {
  check(
    typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value),
    "Supply a UTC deadline with seconds and optional milliseconds",
  );
  const ms = Date.parse(value);
  const expected = value.length === 20 ? value.slice(0, -1) + ".000Z" : value;
  check(Number.isFinite(ms) && new Date(ms).toISOString() === expected, "Invalid UTC deadline");
  return ms;
}

export function validateLimits(input) {
  check(
    input &&
      typeof input === "object" &&
      !Array.isArray(input) &&
      Object.keys(input).length > 0 &&
      Object.keys(input).every((k) => k === "deadline" || k === "maxLaunches"),
    "Supply limits with a deadline or maxLaunches",
  );
  const limits = {};
  if (Object.hasOwn(input, "deadline"))
    limits.deadline = new Date(timestamp(input.deadline)).toISOString();
  if (Object.hasOwn(input, "maxLaunches")) {
    check(count(input.maxLaunches), "Invalid maxLaunches");
    limits.maxLaunches = input.maxLaunches;
  }
  return limits;
}

// Keep the assignment digest compatible with existing launch and landing checks.
// The second digest binds that exact assignment set to one proposal and session.
export function limitsDigest(s, { key, digest, limits }) {
  const session = s.history?.[0]?.at;
  check(session && s.environment && s.project && s.lead, "Missing limits session");
  return hash(
    JSON.stringify([s.environment, s.project, s.lead, session, key, digest, validateLimits(limits)]),
  );
}

export function occupancy(s) {
  if (s.phase === "closed") return 0;
  return 1 + s.external + s.tasks.filter((t) => active(t.attempts.at(-1))).length;
}

function snapshot(s, now) {
  const p = s.proposal;
  const approved = p?.status === "approved";
  const b = s.budget;
  const decisionKey = approved ? p.decisionKey : b?.decisionKey;
  const entry = decisionKey && s.history.findLast((h) => h.key === decisionKey);
  const decision = entry?.payload && JSON.parse(entry.payload);
  if (b === undefined) {
    check(
      !approved || (p.limits === undefined && p.limitsDigest === undefined && !decision?.limitsDigest),
      "Missing approved limits",
    );
    return;
  }
  check(
    b &&
      b.limitsDigest === limitsDigest(s, b) &&
      decision?.op === "approve" &&
      decision.key === b.decisionKey &&
      decision.proposal === b.key &&
      decision.session === s.history[0].at &&
      decision.proposalDigest === b.digest &&
      decision.limitsDigest === b.limitsDigest,
    "Missing or changed limits approval",
  );
  if (approved)
    check(
      p.key === b.key &&
        p.digest === b.digest &&
        p.digest === hash(JSON.stringify(p.tasks)) &&
        p.limitsDigest === b.limitsDigest &&
        same(p.limits, b.limits),
      "Approved limits changed",
    );
  const { deadline = null, maxLaunches = null } = b.limits;
  check(
    count(now) && count(s.external) && (s.cap === "unlimited" || (count(s.cap) && s.cap > 0)),
    "Invalid budget time or capacity",
  );
  // Use the committed claims for the whole session, even across amendments.
  // Reconcile both representations so a partial rollback cannot refund a start.
  const claims = new Map();
  for (const entry of s.history) {
    if (deadline) check(Date.parse(entry.at) <= now, "Clock moved backwards. Recheck deadline.");
    const event = JSON.parse(entry.payload);
    if (event.op === "launch") claims.set(entry.key, event.attempt);
  }
  let launchesUsed = claims.size;
  let launchesReserved = 0;
  for (const task of s.tasks) {
    for (const a of task.attempts) {
      if (task.assignment?.leadIntegration && a.lead === s.lead && !a.launch) continue;
      if (a.launch) {
        check(claims.get(a.launch) === a.key, "Missing launch claim");
        claims.delete(a.launch);
      } else if (!a.clientRequestId) {
        // Pre-fence attempts cannot prove non-submission. Charge conservatively.
        launchesUsed++;
      } else if (a.state === "reserved") launchesReserved++;
      else check(a.state === "cancelled", "Missing launch claim");
    }
  }
  check(claims.size === 0, "Missing claimed attempt");
  const seatsOccupied = s.phase === "closed" ? 0 : occupancy(s);
  const remainingMs = deadline === null ? null : Math.max(0, Date.parse(deadline) - now);
  return {
    deadline,
    remainingMs,
    expired: remainingMs === 0,
    maxLaunches,
    launchesUsed,
    launchesReserved,
    launchesRemaining:
      maxLaunches === null ? null : Math.max(0, maxLaunches - launchesUsed - launchesReserved),
    seatsOccupied,
    seatCap: s.cap,
    seatsFree: s.phase === "open" ? s.cap === "unlimited" ? null : Math.max(0, s.cap - seatsOccupied) : 0,
    providerCapacity: null,
    cost: null,
  };
}

// A dashboard must never treat an unverifiable budget as an authorization.
export function budgetSummary(s, now) {
  try {
    return snapshot(s, now);
  } catch {
    return undefined;
  }
}

// Distinguish a team without limits from one whose approval cannot be verified.
export function budgetFields(state, now) {
  const budget = budgetSummary(state, now);
  if (budget) return { budget };
  const proposal = state.proposal;
  return state.budget !== undefined ||
    (proposal?.status === "approved" && (proposal.limits || proposal.limitsDigest))
    ? { budgetUnavailable: true }
    : {};
}

export function assertLaunchBudget(s, attempt) {
  const budget = snapshot(s, Date.now());
  if (!budget) return;
  if (attempt) {
    check(
      attempt.proposal === s.budget.key &&
        attempt.limitsDigest === s.budget.limitsDigest &&
        attempt.state === "reserved" &&
        !attempt.launch &&
        attempt.clientRequestId,
      "Stale reservation or changed limits",
    );
    check(budget.seatsOccupied <= seatsOf(s), "Team seat limit exceeded");
  }
  // The launching attempt owns one of the held starts.
  const needed = budget.launchesUsed + budget.launchesReserved + (attempt ? 0 : 1);
  check(
    budget.maxLaunches === null || needed <= budget.maxLaunches,
    "Approved launch allowance exhausted",
  );
  check(
    !budget.expired && (!budget.deadline || Date.now() < Date.parse(budget.deadline)),
    "Approved deadline reached",
  );
  return budget;
}
