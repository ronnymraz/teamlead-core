import { capacityGate, startGate } from "./admission.mjs";
import { rotationContext, rotationGuidance, rotationRequest } from "./rotation.mjs";
import { protocol, retrySubject, seatsOf } from "./protocol.mjs";
import { isDeepStrictEqual as same } from "node:util";
import { assertLaunchBudget, budgetSummary } from "./budget.mjs";
import { hostEpoch, overlaps, writeClaim } from "./claims.mjs";
import { hash, requireThat as check } from "./files.mjs";
import { continuationGate, evaluationGate, evaluationReady, inspectionRecovery } from "./evaluation.mjs";
import { correctionScope } from "./review-policy.mjs";
import { checkStatus, remainingCorrections } from "./integration.mjs";
import { active, apply, current, occupancy, reservationRoute } from "./policy.mjs";
import { approvedAssignments, authorizeReservation } from "./proposal.mjs";
import { assertAvailable, assertCapacity } from "./selection.mjs";
import { bindingId, projectBoards } from "./sessions.mjs";

const projectLimit = (s) => protocol(s) ? Infinity : 10;
const FAILURE_RETRIES = 2;

// boards is the full set from this project lock. Replace the on-disk copy of the
// acting board with its in-batch state. Each untracked seat is budgeted by one lead.
function projectState(s, boards) {
  const teams = new Map();
  for (const board of [...boards, s]) {
    const key = bindingId(board);
    const prior = teams.get(key);
    if (prior && prior !== board) {
      check(
        prior.history[0].at === board.history[0].at &&
          ((board === s && board.revision > prior.revision) || same(prior, board)),
        "Stale or conflicting project board",
      );
    }
    teams.set(key, board);
  }
  let occupied = 0;
  const writers = [];
  const revisions = [];
  for (const board of teams.values()) {
    if (board.phase === "closed") continue;
    revisions.push([bindingId(board), board.history[0].at, board.revision]);
    check(Number.isSafeInteger(board.external) && board.external >= 0, "Invalid external count");
    const live = board.tasks.filter((t) => active(current(t)));
    // Dormant sessions have no lead seat until they schedule again.
    if (board !== s && !live.length && !board.external) continue;
    occupied += 1 + board.external + live.length;
    for (const t of live) {
      if (t.assignment?.role === "implementation" && t.assignment.writePaths !== undefined)
        writers.push({ board, assignment: t.assignment, saved: current(t).claim });
    }
  }
  const local = s.phase === "closed" ? 0 : occupancy(s);
  const free =
    s.phase === "open" ? Math.max(0, Math.min(projectLimit(s) - occupied, seatsOf(s) - local)) : 0;
  return {
    teams: [...teams.values()],
    seats: { occupied, limit: protocol(s) ? null : 10, local, cap: s.cap, free: Number.isFinite(free) ? free : null },
    writers,
    aliases: new Map(),
    stamp: hash(JSON.stringify(revisions.sort())),
  };
}

function route(assignment, catalog, capacity, remote) {
  const { host, target } = assignment;
  if (remote || catalog?.environmentId !== undefined)
    check(catalog?.environmentId === host, "Need the live provider catalog from the approved host");
  if (catalog === undefined) {
    assertCapacity(capacity, target.providerInstanceId);
    return;
  }
  assertAvailable(catalog, target, capacity);
  return reservationRoute(catalog, target).driverKind;
}

function eligible(s, t, event, project, { catalog, capacity }, p) {
  check(s.phase === "open", "Cannot dispatch while suspended or closed");
  const last = current(t);
  check(!active(last), "Unresolved attempt: " + last?.state);
  check(!t.hold, "Fresh Gemini assessment required");
  check(!["accepted", "completed"].includes(t.state), "Already " + t.state);
  const recovery = inspectionRecovery(s, t);
  check(!recovery, recovery?.next);
  if (last?.interruption && !last.reassigned) {
    const context = rotationContext(s, t);
    if (context) {
      const reason = continuationGate(s, t);
      check(!reason, "Before reassign-review: " + reason);
      if (catalog) rotationRequest(s, { id: t.id, catalog, capacity });
    }
    throw Error(rotationGuidance(context));
  }
  authorizeReservation(s, event);
  const subject = retrySubject(t);
  const gate = evaluationGate(s, subject);
  check(!gate, gate);
  check(!t.evaluation || t.evaluation.status === "complete", "Finish the queued evaluation first.");
  if (t.assignment.role === "evaluation") evaluationReady(s, t);
  else {
    for (const id of t.deps)
      check(s.tasks.find((other) => other.id === id)?.state === "accepted", "Dependency pending: " + id);
  }
  if (subject.state === "blocked") {
    check(remainingCorrections(s, t) !== 0, "Correction limit reached");
    check(!correctionScope(s, subject, checkStatus(subject) === "failed").blocked,
      "Resolve disputed or deferred objections before another correction.");
  }
  if (protocol(s) && t.assignment.role !== "evaluation") {
    const reason = continuationGate(s, t);
    check(!reason, reason);
  }
  const recent = t.attempts.slice(-1 - FAILURE_RETRIES);
  check(
    protocol(s) || recent.length <= FAILURE_RETRIES ||
      !recent.every((a) => a.state === "failed" || a.state === "cancelled"),
    "Failure retry limit reached. Propose a new assignment.",
  );
  const epoch = hostEpoch(p, s.environment, t.assignment.host);
  const driver = route(t.assignment, catalog, capacity, epoch !== null);
  if (driver && t.assignment.driverKind)
    check(driver === t.assignment.driverKind, "Provider driver changed. Request approval.");
  if (last && driver)
    check(driver === last.driverKind, "Provider driver changed. Request approval.");
  check(project.seats.local < seatsOf(s), "Queue until a slot frees on this team");
  check(project.seats.occupied < Math.min(projectLimit(s), capacity?.projectLimit ?? Infinity), "Queue until a project slot frees");
  const claim = writeClaim(s, t.assignment, p, project.aliases);
  if (claim) {
    for (const writer of project.writers) {
      const live = (writer.live ??= writeClaim(
        writer.board,
        writer.assignment,
        p,
        project.aliases,
      ));
      check(
        !overlaps(claim, live) && !(writer.saved && overlaps(claim, writer.saved)),
        "Overlapping write paths",
      );
    }
  }
  assertLaunchBudget(s);
  startGate(s, { ...event, op: "reserve" });
  capacityGate(s, t, project, { catalog, capacity }, "reserve", p, !!event.key);
  const ticket = hash(
    JSON.stringify([
      project.stamp,
      bindingId(s),
      s.proposal.key,
      ...(s.budget ? [s.budget.limitsDigest] : []),
      t.assignment,
      last?.key,
      driver,
      epoch,
      claim,
    ]),
  );
  return { ticket, epoch, claim };
}

// Each candidate is evaluated independently. Recheck under the writer lock after each reserve.
export function readiness(s, boards, { catalog, capacity, byHost = {} } = {}, verifyBase, p) {
  const project = projectState(s, boards);
  if (capacity?.projectLimit != null) {
    project.seats.limit = capacity.projectLimit;
    project.seats.free = Math.max(0, Math.min(project.seats.free ?? Infinity,
      capacity.projectLimit - project.seats.occupied));
  }
  const tickets = new Map();
  const ready = [],
    blocked = [];
  for (const t of s.tasks) {
    const assignment = t.assignment;
    const host = assignment?.host;
    const resources = Object.hasOwn(byHost, host)
      ? byHost[host]
      : host === s.environment
        ? { catalog, capacity }
        : {};
    const event = {
      id: t.id,
      session: s.history[0].at,
      proposal: s.proposal?.key,
      base: assignment?.base,
      target: assignment?.target,
      host,
      attempt: current(t)?.key,
    };
    try {
      const { ticket } = eligible(s, t, event, project, resources, p);
      verifyBase?.(assignment);
      ready.push(t.id);
      if (resources.catalog !== undefined) tickets.set(t.id, ticket);
    } catch (error) {
      blocked.push({ id: t.id, reason: error.message });
    }
  }
  // Sample once for the whole queue, after potentially slow checkout checks.
  let budget;
  try {
    budget = assertLaunchBudget(s);
  } catch (error) {
    budget = budgetSummary(s, Date.now());
    for (const id of ready) blocked.push({ id, reason: error.message });
    ready.length = 0;
    tickets.clear();
  }
  return {
    seats: project.seats,
    ...(budget && { budget }),
    ready,
    blocked,
    tickets: Object.fromEntries(tickets),
  };
}

// Call immediately before policy.apply in the same locked transaction. Always
// pass replays through apply so it can check exact payload equality.
export function assertReservation(s, event, boards, { catalog, capacity } = {}, p) {
  check(event.op === "reserve", "Expected reserve event");
  if (s.history.some((h) => h.key === event.key)) return;
  const t = s.tasks.find((t) => t.id === event.id);
  check(t, "Need an approved assignment for task " + event.id);
  check(catalog !== undefined, "Include the live provider catalog");
  check(
    event.rev === s.revision && (event.session === undefined || event.session === s.history[0].at),
    "Stale reservation revision or session",
  );
  const admission = eligible(s, t, event, projectState(s, boards), { catalog, capacity }, p);
  assertLaunchBudget(s);
  if (admission.epoch !== null || event.ticket !== undefined)
    check(admission.ticket === event.ticket, "Stale reservation ticket. Recheck readiness.");
  return admission;
}

// Use in place of assertReservation + apply in the locked event loop. Save
// the original path resolution in the same board commit as the attempt.
export function reserve(s, event, boards, resources, p) {
  const admission = assertReservation(s, event, boards, resources, p);
  if (!apply(s, event, resources)) return false;
  const a = current(s.tasks.find((t) => t.id === event.id));
  if (admission.claim) a.claim = admission.claim;
  if (admission.epoch) a.hostEpoch = admission.epoch;
  return true;
}

// Validate a fresh, committed reservation immediately before handing it to
// the native launcher. A successful check alone never authorizes a retry.
export function assertDispatch(
  s,
  { id, attempt, rev, session },
  { catalog, capacity, verifyBase },
  p,
) {
  const t = s.tasks.find((t) => t.id === id);
  const a = t && current(t);
  check(
    s.phase === "open" &&
      session === s.history[0].at &&
      rev === s.revision &&
      !a?.launch &&
      a?.key === attempt &&
      a.state === "reserved" &&
      !a.taskId &&
      !a.childThreadId &&
      !a.remoteChild,
    "Stale or unresolved dispatch. The launch may be already claimed.",
  );
  const { assignment } = t;
  check(a.clientRequestId && a.proposal, "Uncertain legacy launch. Reconcile the attempt.");
  check(
    s.proposal?.status === "approved" &&
      same(
        assignment,
        approvedAssignments(s).find((item) => item.id === id),
      ) &&
      same(assignment.target, a.target) &&
      assignment.base === a.base &&
      assignment.host === a.host,
    "Approved assignment changed",
  );
  const epoch = hostEpoch(p, s.environment, a.host);
  check(epoch === (a.hostEpoch ?? null), "Stale reservation epoch");
  const binding = bindingId(s);
  const boards = projectBoards(p.root);
  check(
    p?.root &&
      same(
        s,
        boards.find((board) => bindingId(board) === binding),
      ),
    "Stale dispatch board. Reload before dispatch.",
  );
  check(
    catalog && route(assignment, catalog, capacity, epoch !== null) === a.driverKind,
    "Provider driver changed",
  );
  const project = projectState(s, boards);
  check(project.seats.occupied <= Math.min(projectLimit(s), capacity?.projectLimit ?? Infinity), "Project seat limit exceeded");
  check(project.seats.local <= seatsOf(s), "Team seat limit exceeded");
  const claim = writeClaim(s, assignment, p, project.aliases);
  check(same(claim, a.claim), "Write path changed. Reconcile before dispatch.");
  if (claim)
    for (const peer of project.writers) {
      if (peer.assignment === assignment) continue;
      const live = writeClaim(peer.board, peer.assignment, p, project.aliases);
      check(
        !overlaps(claim, live) && (!peer.saved || !overlaps(claim, peer.saved)),
        "Overlapping write paths",
      );
    }
  verifyBase?.(assignment);
  assertLaunchBudget(s, a);
  startGate(s, { op: "launch", proposal: a.proposal, id, attempt, rev, session });
  capacityGate(s, t, project, { catalog, capacity }, "launch", p, true);
}

// Only increases need admission. A project already above its limit must be able to drain.
export function assertBudget(s, event, boards) {
  check(event.op === "budget", "Expected budget event");
  if (event.external <= s.external || s.history.some((h) => h.key === event.key)) return;
  const { seats } = projectState(s, boards);
  check(
    seats.occupied + event.external - s.external <= projectLimit(s),
    "External budget exceeds project limit",
  );
}
