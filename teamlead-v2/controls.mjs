import { isDeepStrictEqual as same } from "node:util";
import { hash, requireThat as check } from "./files.mjs";

const text = (value) => typeof value === "string" && value.trim().length > 0;
const runs = (a) => [a, ...(a.followups ?? [])];
const terminal = ["cancelled", "interrupted", "completed", "failed"];
export const active = (a) =>
  ["reserved", "running", "waiting", "unknown", "stopping"].includes(a?.state);

export function requestId(s, key) {
  return hash(JSON.stringify([s.environment, s.project, s.lead, s.history[0].at, key]));
}

// A stop may overtake progress, but only for the exact displayed session.
export function checkRevision(s, e) {
  const stop = e.op === "pause" || e.op === "halt";
  if (
    (e.op !== "init" && e.session !== undefined) ||
    ["launch", "cancel", "reconcile"].includes(e.op)
  )
    check(e.session === s.history[0]?.at, "Session changed. Reconcile before continuing.");
  check(
    e.rev === s.revision ||
      (stop && e.session && Number.isSafeInteger(e.rev) && e.rev > 0 && e.rev < s.revision),
    "Board changed. Reconcile before continuing.",
  );
}

// An old reservation may already have reached T3. Only new, unused reservations
// carry a scoped request ID. Commit unknown before handing control to the caller.
export function claimLaunch(s, t, a, e, route, verifyBase) {
  check(s.phase === "open", "Cannot dispatch while suspended");
  check(
    a.state === "reserved" && !a.taskId && a.clientRequestId === requestId(s, a.key),
    "Uncertain or already claimed launch. Reconcile with T3.",
  );
  const p = s.proposal;
  const assignment = p?.tasks.find((item) => item.id === t.id);
  check(
    p?.status === "approved" &&
      p.key === e.proposal &&
      a.proposal === p.key &&
      (e.clientRequestId === undefined || e.clientRequestId === a.clientRequestId) &&
      (p.digest === undefined || p.digest === hash(JSON.stringify(p.tasks))) &&
      (e.target === undefined || same(e.target, a.target)) &&
      (e.host === undefined || e.host === a.host) &&
      (e.base === undefined || e.base === a.base) &&
      assignment &&
      same(assignment, t.assignment) &&
      !t.stale &&
      !t.hold &&
      same(assignment.target, a.target) &&
      assignment.base === a.base &&
      (assignment.host ?? s.environment) === a.host &&
      same(route.target, a.target) &&
      route.driverKind === a.driverKind,
    "Launch differs from approved reservation",
  );
  check(typeof verifyBase === "function", "Verify dispatch checkout");
  verifyBase(assignment);
  a.launch = e.key;
  t.state = a.state = "unknown";
}

// The phase records the local scheduling barrier. The outstanding native work
// is derived, including for boards halted before cancellation records existed.
export function controlStatus(s) {
  const pending = [];
  for (const t of s.tasks) {
    const a = t.attempts.at(-1);
    if (!active(a)) continue;
    for (const run of runs(a)) {
      if (run.outcome) continue;
      pending.push({
        id: t.id,
        attempt: a.key,
        host: a.host ?? s.environment,
        state: a.state,
        clientRequestId: a.clientRequestId,
        taskId: run.taskId,
        runId: run.runId,
        childThreadId: a.childThreadId,
        remoteChild: a.remoteChild,
        cancellation:
          s.phase === "halt"
            ? (run.cancellation ?? { status: run.taskId ? "needed" : "unidentified" })
            : undefined,
      });
    }
  }
  const status =
    s.phase === "halt"
      ? pending.length
        ? "stopping"
        : "stopped"
      : s.phase === "pause"
        ? "paused"
        : s.phase;
  const { environment, project, lead, phase, revision } = s;
  return { environment, project, lead, phase, status, revision, session: s.history[0].at, pending };
}

export function resume(s, e) {
  check(
    text(e.reason) && ["pause", "halt"].includes(s.phase),
    "Record explicit resume from suspension",
  );
  const unresolved = s.tasks.some((t) => {
    const a = t.attempts.at(-1);
    if (!active(a)) return false;
    if (s.phase === "halt") return true;
    if (
      a.state === "reserved" &&
      !a.taskId &&
      !a.launch &&
      a.clientRequestId === requestId(s, a.key)
    )
      return false;
    return !["running", "waiting"].includes(a.state);
  });
  check(!unresolved, "Reconcile outstanding attempts before resume");
  s.phase = "open";
}

// T3 can report one task result and a different last run. Older boards
// that reused a task ID need the individual outcome from the child thread.
function legacyOutcome(a, n, proof) {
  const matching = runs(a).filter((r) => r.taskId === n.taskId);
  if (n.remoteChild || !settled(n) || matching.length < 2) return;
  check(
    text(n.childThreadId) &&
      n.childThreadId === a.childThreadId &&
      proof?.threadId === n.childThreadId &&
      text(proof.runId) &&
      terminal.includes(proof.status) &&
      text(n.childRunId) &&
      n.childRunId === matching[0].runId &&
      matching.some((r) => r.runId === proof.runId) &&
      text(n.latestTerminalRunId) &&
      terminal.includes(n.latestTerminalStatus) &&
      (proof.runId !== n.latestTerminalRunId || n.latestTerminalStatus === proof.status),
    "Verify each repeated task ID against the original thread's terminal runs",
  );
  return proof;
}

function signalRunId(n, evidence = n) {
  return n.remoteChild
    ? (n.childRunId ?? n.remoteChild.runId ?? evidence.remoteStop?.runId)
    : (evidence.legacyRun?.runId ?? n.childRunId);
}

function matchingRun(a, taskId, runId) {
  const matching = runs(a).filter((run) => run.taskId === taskId);
  if (matching.length > 1) {
    const exact = matching.filter((run) => text(runId) && run.runId === runId);
    check(exact.length === 1, "Ambiguous legacy task. Supply the exact run ID");
    return exact[0];
  }
  check(text(taskId) && matching.length === 1, "Native task ID mismatch");
  return matching[0];
}

// Record requested before task_cancel. A lost response, transport failure or
// cancel_requested reply cannot release the seat or authorize a second send.
export function cancel(s, a, e) {
  check(s.phase === "halt" && active(a), "Cancellation requires halt and a live attempt");
  const run = matchingRun(a, e.taskId, e.runId);
  check(!run.outcome, "Native task already terminal");
  checkNativeId(s, run, e.taskId, a);
  check(!e.runId || run.runId === e.runId, "Native cancellation run ID mismatch");
  const prior = run.cancellation;
  if (e.status === "requested") {
    check(
      !prior || (prior.status === "failed" && e.request === prior.key && text(e.reason)),
      "Cancellation already requested. Reconcile with T3.",
    );
    run.cancellation = { key: e.key, status: e.status, clientRequestId: requestId(s, e.key) };
  } else {
    check(prior?.status === "requested" && prior.key === e.request, "Stale cancellation");
    check(
      e.status === "cancel_requested" ||
        e.status === "acknowledged" ||
        (e.status === "failed" && text(e.reason)),
      "Record cancellation acknowledgement or failure",
    );
    prior.status = e.status;
    if (e.status === "failed") prior.reason = e.reason;
  }
}

export function checkNativeId(s, owner, taskId, existing) {
  check(text(taskId), "Need native task ID");
  for (const t of s.tasks)
    for (const a of t.attempts)
      check(
        a === existing || !runs(a).some((run) => run !== owner && run.taskId === taskId),
        "Native task ID already belongs to another run",
      );
}

function checkChildIdentity(environment, a, runId, n) {
  const remote = n.remoteChild;
  const child = remote?.threadId ?? n.childThreadId;
  const host = a.host ?? environment;
  check(
    text(child) &&
      (remote
        ? !n.childThreadId && remote.environmentId === host && !a.childThreadId
        : host === environment && !a.remoteChild) &&
      (!a.remoteChild || a.remoteChild.threadId === child) &&
      (!a.childThreadId || a.childThreadId === child) &&
      (!runId || runId === n.childRunId || (remote && n.childRunId === null)) &&
      (!remote?.runId || !runId || remote.runId === runId) &&
      (n.childRunId == null || text(n.childRunId)),
    "Native child or run ID mismatch",
  );
}

// The host can cancel its local record while the disconnected peer keeps working.
function checkRemoteStop(n, runId, proof, required) {
  const remote = n.remoteChild;
  if (!remote || (n.status === "completed" && !required) || !terminal.includes(n.status)) return;
  check(
    proof?.environmentId === remote.environmentId &&
      proof.threadId === remote.threadId &&
      proof.taskId === n.taskId &&
      (!runId || proof.runId === runId) &&
      proof.active === false &&
      proof.queued === false &&
      text(proof.evidence),
    "Verify remote thread stopped, including pending runs",
  );
}

// A provider can continue the same task in another run. Bind to the original
// childRunId and require all work to settle, not equality with the final ordinal.
function settled(n) {
  return (
    terminal.includes(n.status) &&
    n.workState === "result_available" &&
    n.hasPendingChildRuns === false &&
    n.hasPendingQuestion !== true
  );
}

// A delayed wake and a lost wake look alike. Compare a scoped native snapshot
// with outstanding IDs only, without acknowledging delivery or mutating state.
export function recoveryPlan(s, { environment, project, lead, session, signals = [] }) {
  const report = controlStatus(s);
  check(
    environment === s.environment &&
      project === s.project &&
      lead === s.lead &&
      session === report.session,
    "Recovery binding or session mismatch",
  );
  const missed = [];
  const conflicts = [];
  for (const item of report.pending) {
    const { id, attempt, taskId, runId } = item;
    if (!taskId) continue;
    const matches = signals.filter((n) => n?.taskId === taskId);
    if (!matches.length) continue;
    const attemptRecord = s.tasks.find((t) => t.id === id).attempts.at(-1);
    const repeated = runs(attemptRecord).filter((r) => r.taskId === taskId).length > 1;
    const key = { id, attempt, taskId, ...(repeated && { runId }) };
    try {
      const candidates = repeated ? matches.filter((n) => signalRunId(n) === runId) : matches;
      if (
        !candidates.length &&
        repeated &&
        matches.every((n) =>
          runs(attemptRecord).some((r) => r.taskId === taskId && r.runId === signalRunId(n)),
        )
      )
        continue;
      check(candidates.length === 1, "Ambiguous native signals");
      const [n] = candidates;
      const legacy = legacyOutcome(attemptRecord, n, n.legacyRun);
      checkChildIdentity(environment, item, legacy ? n.childRunId : runId, n);
      if (settled(n)) {
        checkRemoteStop(
          n,
          runId ?? n.childRunId,
          n.remoteStop,
          s.phase === "halt" || item.cancellation || repeated,
        );
        missed.push({ ...key, status: legacy?.status ?? n.status });
      }
    } catch (error) {
      conflicts.push({ ...key, reason: error.message });
    }
  }
  return { ...report, missed, conflicts };
}

// Consume a stock task snapshot supplied on a native signal or during recovery.
// No wall clock, inferred completion or transport action is involved.
export function reconcile(s, t, a, e) {
  const n = e.native;
  check(e.source !== "cancel", "Cancellation receipt alone cannot settle native work");
  check(
    active(a) && ["wake", "recovery", "reply"].includes(e.source),
    "Need live attempt and native source",
  );
  check(text(n?.taskId), "Need native task ID");
  const legacy = legacyOutcome(a, n, e.legacyRun);
  const statusForRun = legacy?.status ?? n.status;
  const run = a.taskId
    ? matchingRun(a, n.taskId, signalRunId(n, { legacyRun: legacy, remoteStop: e.remoteStop }))
    : a;
  check(!run.outcome, "Native task already terminal");
  if (a.clientRequestId) {
    check(
      a.launch &&
        ((a.taskId && e.clientRequestId === undefined) || e.clientRequestId === a.clientRequestId),
      "Verify original launch request",
    );
  } else if (!a.taskId) {
    check(e.source === "recovery" && text(e.proof), "Verify original legacy request");
  }
  checkNativeId(s, run, n.taskId, a.taskId ? a : undefined);
  checkChildIdentity(s.environment, a, legacy ? n.childRunId : run.runId, n);
  const latest = runs(a).at(-1);
  const done = terminal.includes(n.status);
  check(
    done || ["queued", "starting", "running", "waiting"].includes(n.status),
    "Unknown native status",
  );
  if (done) {
    check(settled(n), "Native child work remains unresolved");
    checkRemoteStop(
      n,
      run.runId ?? n.childRunId,
      e.remoteStop,
      s.phase === "halt" ||
        run.cancellation ||
        runs(a).filter((r) => r.taskId === n.taskId).length > 1,
    );
    if (statusForRun === "completed" && run === latest)
      check(
        typeof e.commit === "string" && /^[a-f0-9]{40}$/.test(e.commit) && text(e.result),
        "Need exact result and commit",
      );
  }
  run.taskId = n.taskId;
  if (n.childRunId) run.runId ??= n.childRunId;
  if (n.remoteChild) {
    const { environmentId, threadId } = n.remoteChild;
    a.remoteChild = { environmentId, threadId };
  } else if (n.childThreadId) a.childThreadId = n.childThreadId;
  if (run === latest)
    for (const key of ["executedModel", "actualOptions", "branch", "metrics"])
      if (e[key] != null) a[key] = e[key];
  if (!done) {
    if (run === latest && a.state !== "stopping") {
      t.state = a.state = n.status === "waiting" || n.hasPendingQuestion ? "waiting" : "running";
      t.question = a.state === "waiting" ? (e.question ?? t.question) : null;
    }
    return;
  }
  run.outcome = { status: statusForRun, source: e.source, key: e.key };
  if (run === latest && statusForRun === "completed") {
    a.commit = e.commit;
    a.result = e.result;
  }
  if (runs(a).some((item) => !item.outcome)) return;
  const status = latest.outcome.status;
  t.state = a.state = status === "interrupted" ? "cancelled" : status;
  t.question = null;
  if (status === "completed") {
    t.commit = a.commit;
    a.resultRev = e.rev;
  }
}
