import { independentReview, lastCheck, remainingCorrections } from "./integration.mjs";
import { propose, decideProposal, authorizeReservation } from "./proposal.mjs";
import { isDeepStrictEqual } from "node:util";
import { requireThat as check } from "./files.mjs";

export function route(catalog, request) {
  const options = Array.isArray(request.options)
    ? Object.fromEntries(request.options.map((o) => [o.id, o.value]))
    : (request.options ?? {});
  check(Array.isArray(catalog?.providers), "Include the live provider catalog");
  const p = catalog.providers.find((p) => p.providerInstanceId === request.providerInstanceId);
  check(p?.canRunChildTask, "Provider unavailable. Refresh the live catalog.");
  check(
    p.canRunCrossProviderChildTask !== false ||
      p.providerInstanceId === catalog.inheritedProviderInstanceId,
    "Cross-provider delegation unavailable",
  );
  const model = p.models.find((m) => m.id === request.model);
  check(model, "Model missing. Search the full live catalog.");
  for (const [key, value] of Object.entries(options)) {
    check(
      model.options?.some((o) => o.id === key && o.values.includes(value)),
      "Unsupported option: " + key,
    );
  }
  return {
    providerInstanceId: p.providerInstanceId,
    model: model.id,
    options,
  };
}

const limit = (n) => n === "unlimited" || (Number.isSafeInteger(n) && n >= 0);
export const active = (a) =>
  ["reserved", "running", "waiting", "unknown", "stopping"].includes(a?.state);
export const current = (t) => t.attempts.at(-1);
const str = (x) => typeof x === "string" && x.trim();
const sha = (x) => typeof x === "string" && /^[a-f0-9]{40}$/.test(x);
const full = (x) => (x === "unlimited" ? Infinity : x);
const task = (s, id) => {
  const t = s.tasks.find((t) => t.id === id);
  check(t, "Unknown task " + id);
  return t;
};
function fresh(s, t) {
  return t.deps.every(
    (id) => task(s, id).state === "accepted" && t.pins[id] === task(s, id).commit,
  );
}
function invalidate(s) {
  for (const t of s.tasks) {
    t.stale = Boolean(t.attempts.length && !fresh(s, t));
    if (t.stale && !active(current(t))) t.state = "stale";
  }
}
export function occupancy(s) {
  return 1 + s.external + s.tasks.filter((t) => active(current(t))).length;
}
export function start(e) {
  check(
    [e.environment, e.project, e.lead, e.goal].every(str),
    "Missing environment/project/lead/goal",
  );
  check(limit(e.limit ?? 2), "Invalid project limit");
  check(Number.isInteger(e.cap ?? 10) && (e.cap ?? 10) > 0 && (e.cap ?? 10) <= 10, "Invalid cap");
  return {
    version: 2,
    environment: e.environment,
    project: e.project,
    lead: e.lead,
    goal: e.goal,
    phase: "open",
    limit: e.limit ?? 2,
    teamLimit: null,
    external: 0,
    cap: e.cap ?? 10,
    revision: 0,
    tasks: [],
    history: [],
  };
}
function charge(s, t) {
  if (t.state !== "blocked") return;
  check(remainingCorrections(s, t) !== 0, "Correction limit reached");
  t.corrections++;
}
export function reservationRoute(catalog, request) {
  const target = route(catalog, request);
  const { driverKind } = catalog.providers.find(
    (p) => p.providerInstanceId === target.providerInstanceId,
  );
  check(str(driverKind), "Supply driverKind from the live provider catalog before reserving.");
  return { target, driverKind };
}
export function apply(s, e, { catalog, captureDelivery, verifyBase } = {}) {
  check(str(e.key), "Supply a stable unique event key");
  const seen = s.history.find((h) => h.key === e.key);
  if (seen) {
    check(isDeepStrictEqual(JSON.parse(seen.payload), e), "Event key already used");
    return false;
  }
  check(
    s.lead === e.lead && s.environment === e.environment && s.project === e.project,
    "Different lead or project",
  );
  check(e.rev === s.revision, "Board changed. Reconcile before continuing.");
  check(s.phase !== "closed", "Session closed");
  if (e.op === "reserve") authorizeReservation(s, e);
  const t = e.id ? task(s, e.id) : null,
    a = t && current(t);
  const matches = () => check(a && a.key === e.attempt, "Stale attempt");
  const evidence = () => {
    matches();
    check(sha(t.commit) && t.commit === e.commit && fresh(s, t) && !active(a), "Stale result");
  };
  switch (e.op) {
    case "init":
      check(!s.revision, "Already initialized");
      break;
    case "plan":
      throw Error("Use propose and record explicit owner approval before dispatch");
    case "propose":
      for (const item of e.tasks) route(catalog, item.target);
      propose(s, e);
      break;
    case "approve":
    case "reject":
      decideProposal(s, e);
      break;
    case "budget":
      check(
        Number.isInteger(e.external) && e.external >= 0 && e.external < s.cap,
        "Invalid external count",
      );
      check(occupancy(s) - s.external + e.external <= s.cap, "Existing reservations exceed budget");
      s.external = e.external;
      break;
    case "permission":
      check(e.limit === null || limit(e.limit), "Invalid team limit");
      check(str(e.reason), "Record owner direction");
      s.teamLimit = e.limit;
      for (const t of s.tasks) {
        if (e.limit === null) delete t.allowance;
        else if (t.allowance !== undefined && full(t.allowance) > full(e.limit))
          t.allowance = e.limit;
      }
      break;
    case "extend":
      check(
        limit(e.rounds) && e.targets.length && str(e.reason),
        "Missing scope, count or decision",
      );
      for (const { id, attempt } of e.targets) {
        const t = task(s, id);
        check(t.state === "blocked" && current(t)?.key === attempt, "Task changed: " + id);
        const n = full(e.rounds) + t.corrections;
        check(n <= full(s.teamLimit ?? s.limit), "Need one explicit team-only permission decision");
        t.allowance = n === Infinity ? "unlimited" : n;
      }
      break;
    case "reserve": {
      const { target, driverKind } = reservationRoute(catalog, e.target);
      verifyBase?.(t.assignment);
      check(
        s.phase === "open" &&
          !active(a) &&
          ["planned", "blocked", "stale", "failed", "cancelled"].includes(t.state),
        "Cannot dispatch",
      );
      check(occupancy(s) < s.cap, "Queue until a slot frees");
      check(
        t.deps.every((id) => task(s, id).state === "accepted"),
        "Dependency pending",
      );
      check(
        sha(e.base) &&
          str(e.strategy) &&
          str(e.why) &&
          str(e.target?.model) &&
          str(e.target?.providerInstanceId),
        "Missing base, strategy or routing",
      );
      check(!t.hold, "Fresh Gemini assessment required");
      if (a)
        check(
          !t.attempts.some((old) => old.strategy === e.strategy && old.base === e.base),
          "Change the failed strategy or document a changed condition",
        );
      charge(s, t);
      t.pins = Object.fromEntries(t.deps.map((id) => [id, task(s, id).commit]));
      t.attempts.push({
        key: e.key,
        base: e.base,
        target,
        driverKind,
        strategy: e.strategy,
        why: e.why,
        state: "reserved",
        host: e.host ?? s.environment,
      });
      t.state = "reserved";
      delete t.commit;
      delete t.delivery;
      delete t.question;
      break;
    }
    case "observe":
      matches();
      check(
        active(a) &&
          [
            "running",
            "waiting",
            "stopping",
            "unknown",
            "failed",
            "cancelled",
            "completed",
          ].includes(e.state),
        "Attempt is terminal or bad state",
      );
      if (e.remoteChild) {
        const { environmentId, threadId } = e.remoteChild;
        check(
          environmentId === a.host &&
            str(threadId) &&
            (!a.remoteChild || a.remoteChild.threadId === threadId) &&
            !a.childThreadId &&
            !e.childThreadId,
          "Remote child mismatch",
        );
        a.remoteChild = { environmentId, threadId };
      }
      if (e.followup) {
        check(
          a.taskId && str(e.followup.taskId) && str(e.followup.runId),
          "Missing follow-up identity",
        );
        (a.followups ??= []).push({ taskId: e.followup.taskId, runId: e.followup.runId });
      }
      check(!a.remoteChild || !e.childThreadId, "Remote child mismatch");
      for (const k of ["taskId", "childThreadId", "runId"]) {
        if (e[k]) {
          check(
            !a[k] || a[k] === e[k],
            "Native ID mismatch for " +
              k +
              ". Reconcile against T3. Omit already recorded IDs after confirming the same attempt.",
          );
          a[k] = e[k];
        }
      }
      check(
        e.state === "unknown" ||
          e.state === "failed" ||
          (e.state === "cancelled" && str(e.reason) && (!a.taskId || a.state === "unknown")) ||
          (a.taskId && (a.childThreadId || a.remoteChild)),
        "Need native identifiers",
      );
      for (const k of ["executedModel", "actualOptions", "branch", "result", "metrics", "question"])
        if (e[k] != null) a[k] = e[k];
      if (e.state === "completed") {
        check(sha(e.commit) && str(e.result), "Need exact result and commit");
        t.commit = e.commit;
        a.commit = e.commit;
        a.resultRev = e.rev;
      }
      a.state = e.state;
      t.state = e.state;
      t.question = e.state === "waiting" ? (e.question ?? t.question) : null;
      break;
    case "change":
      matches();
      check(
        s.phase === "open" &&
          !t.hold &&
          !active(a) &&
          t.commit &&
          sha(e.commit) &&
          e.commit !== t.commit,
        "Need changed result",
      );
      charge(s, t);
      delete t.delivery;
      a.commit = t.commit = e.commit;
      a.resultRev = e.rev;
      t.state = "completed";
      break;
    case "delivery": {
      evidence();
      check(
        !("snapshot" in e) && typeof captureDelivery === "function",
        "Capture delivery from Git",
      );
      const snapshot = captureDelivery({
        commit: e.commit,
        integrationRepo: e.integrationRepo,
        integrationCommit: e.integrationCommit,
        workerRepo: e.workerRepo,
        destinationRepo: e.destinationRepo,
        destinationBranch: e.destinationBranch,
      });
      check(snapshot.commit === e.commit, "Worker commit mismatch");
      t.delivery = { ...e, snapshot };
      break;
    }
    case "check":
      evidence();
      check(typeof e.pass === "boolean" && str(e.proof), "Missing check evidence");
      t.checks.push(e);
      if (!e.pass) t.state = "blocked";
      break;
    case "review": {
      evidence();
      check(
        str(e.reviewer) &&
          e.reviewer !== a.childThreadId &&
          e.reviewer !== a.remoteChild?.threadId &&
          e.reviewer !== s.lead &&
          str(e.proof) &&
          Array.isArray(e.findings) &&
          typeof e.reject === "boolean",
        "Need independent review evidence",
      );
      check(
        !t.reviews.some(
          (r) => r.reviewer === e.reviewer && r.commit === e.commit && r.proof === e.proof,
        ),
        "Duplicate review",
      );
      if (!e.reject && e.reviewerAttempt !== undefined)
        check(
          independentReview(s, e),
          "Need a fresh independent review of the exact result from another provider",
        );
      t.reviews.push(e);
      if (e.reject) {
        t.rejections++;
        t.state = "blocked";
      }
      const distinct = new Set(
        t.reviews.filter((r) => r.commit === e.commit).flatMap((r) => r.findings),
      );
      if (
        (distinct.size > 3 || (e.reject && t.rejections === 4)) &&
        !t.assessed?.includes(e.commit)
      )
        t.hold = true;
      break;
    }
    case "assess":
      evidence();
      check(
        t.hold &&
          /^gemini-/.test(e.model) &&
          str(e.reviewer) &&
          e.reviewer !== a.childThreadId &&
          e.reviewer !== a.remoteChild?.threadId &&
          !t.reviews.some((r) => r.reviewer === e.reviewer) &&
          e.reviewer !== s.lead &&
          str(e.proof) &&
          typeof e.hold === "boolean",
        "Need fresh Gemini evidence",
      );
      (t.assessed ??= []).push(e.commit);
      t.hold = false;
      t.assessment = e;
      if (e.hold) t.state = "blocked";
      break;
    case "resolve": {
      evidence();
      const r = t.reviews.find((r) => r.key === e.review && r.commit === e.commit && r.reject);
      check(
        s.phase === "open" && r && str(e.reason) && str(e.proof) && e.reviewer === r.reviewer,
        "Require original reviewer withdrawal with evidence",
      );
      (t.resolved ??= []).push(r.key);
      break;
    }
    case "accept":
      evidence();
      check(s.phase === "open", "Resume first");
      check(
        !t.hold &&
          !(t.assessment?.commit === e.commit && t.assessment.hold) &&
          lastCheck(t)?.pass &&
          str(e.reason),
        "Missing checks, assessment or reason",
      );
      check(
        !t.reviews.some((r) => r.commit === e.commit && r.reject && !t.resolved?.includes(r.key)),
        "Outstanding rejection",
      );
      delete t.allowance;
      t.decisions.push(e);
      t.state = "accepted";
      break;
    case "pause":
    case "halt":
      check(str(e.reason), "Record owner direction");
      if (s.phase !== "halt") s.phase = e.op;
      break;
    case "resume":
      check(str(e.reason), "Record explicit resume");
      s.phase = "open";
      break;
    case "close":
      check(occupancy(s) === 1 && str(e.reason), "Reconcile live attempts and record handoff");
      s.phase = "closed";
      break;
    case "note":
      check(str(e.reason), "Missing note");
      break;
    default:
      throw Error("Unknown event");
  }
  invalidate(s);
  s.history.push({ key: e.key, at: new Date().toISOString(), payload: JSON.stringify(e) });
  s.revision++;
  return true;
}
