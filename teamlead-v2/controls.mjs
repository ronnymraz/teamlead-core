import { approvedAssignments } from "./proposal.mjs";
import { matchesModel } from "./model-identity.mjs";
import { isDeepStrictEqual as same } from "node:util";
import { hash, requireThat as check } from "./files.mjs";

const text = (value) => typeof value === "string" && value.trim().length > 0;
const runs = (a) => [a, ...(a.followups ?? [])];
const terminal = ["cancelled", "interrupted", "completed", "failed"];
const progress = ["queued", "starting", "running", "waiting"];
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
  const assignment = approvedAssignments(s).find((item) => item.id === t.id);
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
function pendingStatus(s) {
  const records = new Map();
  for (const t of s.tasks) {
    const a = t.attempts?.at(-1);
    if (!active(a)) continue;
    for (const run of runs(a)) {
      if (run.outcome) continue;
      const item = {
        id: t.id,
        attempt: a.key,
        host: a.host ?? a.remoteChild?.environmentId ?? s.environment,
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
      };
      records.set(item, { run, attempt: a });
    }
  }
  const pending = [...records.keys()];
  const status =
    s.phase === "halt"
      ? pending.length
        ? "stopping"
        : "stopped"
      : s.phase === "pause"
        ? "paused"
        : s.phase;
  const { environment, project, lead, phase, revision } = s;
  const session = s.history[0]?.at;
  return { environment, project, lead, phase, status, revision, session, pending, records };
}

export function resume(s, e) {
  check(
    text(e.reason) && ["pause", "halt"].includes(s.phase),
    "Record explicit resume from suspension",
  );
  const models = activity(s);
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
    return !["running", "waiting"].includes(a.state) ||
      attemptState(models.get(a.key)).state === "unknown";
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

// Date.parse also accepts local dates and normalizes invalid calendar days.
// Require an explicit UTC instant at second or millisecond precision.
const utcInstant = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/;

function utcTime(at) {
  if (typeof at !== "string" || ![20, 24].includes(at.length) || !utcInstant.test(at)) return null;
  const time = Date.parse(at);
  const canonical = at.length === 20 ? at.slice(0, -1) + ".000Z" : at;
  return Number.isFinite(time) && new Date(time).toISOString() === canonical ? time : null;
}

function sessionTime(s, at) {
  const time = utcTime(at);
  const start = utcTime(s.history[0]?.at);
  return time !== null && start !== null && time >= start ? time : null;
}

function nativeState(n) {
  return n.hasPendingQuestion || n.hasPendingChildRuns ? "waiting" : n.status;
}

// Replay and live projections use the same per-attempt model. Run objects are
// identity keys only. Projections never modify the supplied board.
const latestTime = (...times) => {
  const valid = times.filter(Number.isFinite);
  return valid.length ? Math.max(...valid) : null;
};

function waitBound(previous, receipt, wait) {
  return latestTime(
    receipt, previous.questionTime, previous.nativeTime, previous.answeredThrough, wait?.questionTime,
  );
}

// A question observed without IDs can belong to any run then open. Later
// follow-ups cannot answer it. Retire each possible owner independently.
function pendingWait(model, run) {
  return model.wait?.candidates.has(run) ? model.wait : undefined;
}

function resolveCandidate(model, run) {
  const wait = model.wait;
  if (wait?.candidates.delete(run) && !wait.candidates.size) model.wait = null;
}

function finishRun(model, run) {
  model.open.delete(run);
  model.unverified.delete(run);
  resolveCandidate(model, run);
}

// Source dates order native activity. A receipt can protect a pending question
// but cannot freshen a native timestamp. Keep answered bounds through later
// waits, including across local answers to questions from fast peers.
function updateNative(s, model, run, signal, receipt, question) {
  const previous = model.open.get(run);
  const wait = pendingWait(model, run);
  const state = nativeState(signal);
  // Settled results go through finishRun. An incomplete terminal snapshot
  // can expose a wait, but cannot answer one.
  const live = progress.includes(signal.status);
  if (!live && state !== "waiting") return false;
  const asking =
    signal.hasPendingQuestion === true ||
    (signal.status === "waiting" && signal.hasPendingQuestion !== false);
  const source = sessionTime(s, signal.updatedAt);
  const time = receipt != null && source !== null && source <= receipt ? source : null;
  const prior = previous.nativeTime;
  const pending = latestTime(previous.questionTime, wait?.questionTime);
  const waiting = !!wait || previous.state === "waiting";
  const bound = latestTime(prior, pending);
  if (asking && source !== null && previous.answeredThrough != null && source <= previous.answeredThrough)
    return false;
  const answered = previous.answeredWait;
  if (asking && source !== null && answered?.questionTime != null &&
      source <= answered.questionTime && text(question) && question === answered.question)
    return false;
  if (source !== null && bound != null && source < bound) {
    // An undated child wait cannot prove that an earlier question was answered.
    // A late payload cannot change activity, metadata or a populated question.
    const target = wait ?? previous;
    if (asking && waiting && !text(target.question)) {
      target.asking = true;
      if (text(question)) {
        target.question = question;
        target.order = ++model.order;
      }
    }
    return false;
  }
  // A fast clock, like an absent clock, need not invalidate an exact live
  // identity. Only a reliable timestamp can advance activity or clear a wait.
  const unverified = model.unverified.has(run);
  const exact = text(run.runId) && signalRunId(signal) === run.runId;
  if (live && (time !== null || signal.updatedAt == null || (source !== null && exact)))
    model.unverified.delete(run);
  const newer = time !== null && (bound == null || time > bound);
  if (state !== "waiting") {
    if (waiting && !newer) return false;
    if (time === null && prior != null && previous.state !== "unknown" && !unverified) return false;
  }
  const cleared = state !== "waiting" || (live && signal.hasPendingQuestion === false && newer);
  const sole = wait?.candidates.size === 1;
  const old = sole ? wait : previous;
  // Child-only waits exclude older questions, but a question can share the
  // same millisecond. Preserve the inclusive bound for any earlier answer.
  const through = state === "waiting" && newer ? time - 1 : time;
  const next = {
    state,
    questionTime: state === "waiting" ? source ?? waitBound(previous, receipt, wait) : null,
    answeredThrough: cleared && (waiting || state === "waiting")
      ? latestTime(previous.answeredThrough, pending, through) : previous.answeredThrough,
    // A historical wait can be textless. Distinguish it from an explicit answer.
    question: cleared ? null : asking && text(question) ? question : old.question ?? undefined,
    // Keep the signal on this run even if the provider withheld the words.
    asking: !cleared && (asking || old.asking === true),
    order: asking && text(question) ? ++model.order : old.order,
    answeredWait: previous.answeredWait,
    nativeTime: time ?? prior,
    time: time ?? previous.time,
    invalid: time === null && signal.updatedAt != null,
    status: signal.status,
  };
  model.open.set(run, next);
  if (cleared || sole) resolveCandidate(model, run);
  return true;
}

function observe(model, run, state, receipt, question) {
  if (!run) {
    if (state === "waiting") {
      model.wait = {
        candidates: new Set(model.open.keys()),
        asking: true,
        questionTime: latestTime(receipt, model.wait?.questionTime),
        question: question ?? model.wait?.question,
        order: ++model.order,
      };
    } else if (state === "unknown") {
      model.unverified = new Set(model.open.keys());
    } else if (state === "running" && model.wait) {
      // An explicit local answer covers this shared question only.
      for (const candidate of model.wait.candidates)
        model.open.get(candidate).answeredWait = model.wait;
      model.wait = null;
    }
    return;
  }
  const previous = model.open.get(run) ?? { time: null };
  const wait = pendingWait(model, run);
  // Losing contact says nothing about an outstanding question or its age.
  if (state === "unknown" && run.taskId) {
    model.unverified.add(run);
    model.open.set(run, previous);
    return;
  }
  const waiting = state === "waiting";
  // Local progress confirms the uniquely matched run. Question ownership
  // still depends on which runs were open when the question arrived.
  if (state === "running" || waiting) model.unverified.delete(run);
  const sole = wait?.candidates.size === 1;
  if (state === "running" || (waiting && sole)) resolveCandidate(model, run);
  model.open.set(run, {
    state,
    question: waiting ? question ?? (sole ? wait.question : previous.question) : null,
    asking: waiting,
    order: ++model.order,
    questionTime: waiting ? waitBound(previous, receipt, wait) : null,
    // A local answer covers the question we saw. Its receipt can postdate
    // the next question on the worker's clock.
    answeredThrough: state === "running" && (wait || previous.state === "waiting")
      ? waitBound(previous, null, wait) : previous.answeredThrough,
    answeredWait: previous.answeredWait,
    nativeTime: previous.nativeTime,
    time: receipt,
  });
}

function attemptState(model) {
  const waits = [];
  let unknown = model.unverified.size > 0;
  for (const [run, row] of model.open) {
    if (row.state === "unknown") unknown = true;
    if (row.state === "waiting") waits.push({ run, ...row });
  }
  if (model.wait) waits.push(model.wait);
  const questions = waits.filter((w) => text(w.question))
    .sort((a, b) => b.order - a.order)
    .map(({ run, question }) => ({ taskId: run?.taskId, runId: run?.runId, question }));
  let state = unknown ? "unknown" : waits.length ? "waiting" : "running";
  if (model.a.state === "stopping" || (model.a.state === "reserved" && !model.a.taskId))
    state = model.a.state;
  if (!model.open.size) state = null;
  return {
    state,
    question: questions[0]?.question ?? null,
    hasPendingQuestion: questions.length > 0 || waits.some((w) => w.asking),
    questions,
  };
}

// Older writers cleared a question on a stock running reply. Only replay
// that decision when both the saved task and its latest matching event say
// it was cleared. A live undated reply alone never makes this decision.
function restoreRecordedAnswer(model, event) {
  const { a, task, events, open } = model;
  const { run, native, key } = event;
  const row = open.get(run);
  if (row.state !== "waiting" || !text(key) || native.status !== "running" ||
      native.updatedAt != null || native.hasPendingQuestion !== false ||
      native.hasPendingChildRuns !== false || signalRunId(native) !== run.runId)
    return;
  if (key !== a.legacyAnswerKey) {
    if (event !== events.at(-1) || run !== runs(a).at(-1) ||
        a.state !== "running" || task.state !== "running" || task.question !== null)
      return;
    model.legacyAnswerKey = key;
  }
  row.answeredThrough = waitBound(row, null);
  row.state = "running";
  row.asking = false;
  row.question = row.questionTime = null;
}

// Walk backwards to identify the open runs at each observation, including
// runs which have since settled. Then replay in receipt order.
function activity(s, tasks = s.tasks) {
  const attempts = new Map();
  for (const task of tasks) {
    const a = task.attempts?.at(-1);
    if (!active(a)) continue;
    const all = runs(a);
    const open = new Map();
    const ended = new Map();
    for (const run of all) {
      if (!run.outcome) open.set(run, { time: null });
      else if (run.outcome.key) ended.set(run.outcome.key, run);
    }
    attempts.set(a.key, {
      task, a, open, ended, events: [], unverified: new Set(), order: 0,
    });
  }
  if (!attempts.size) return attempts;
  for (let i = s.history.length - 1; i >= 0; i--) {
    const { payload, at, key } = s.history[i];
    let e;
    try {
      e = JSON.parse(payload);
    } catch {
      continue;
    }
    if (!e) continue;
    const model = attempts.get(e.op === "reserve" ? key : e.attempt);
    if (
      !model ||
      model.task.id !== e.id ||
      e.lead !== s.lead ||
      e.project !== s.project ||
      e.environment !== s.environment ||
      (e.session !== undefined && e.session !== s.history[0].at)
    )
      continue;
    const { a, open, ended, events } = model;
    if (e.op === "reserve" || e.op === "launch") {
      if (!a.taskId) events.push({ run: a, at, state: a.state });
      continue;
    }
    const native = e.op === "reconcile" && e.native;
    if (native && ended.has(key)) {
      const run = ended.get(key);
      open.set(run, { time: null });
      events.push({ run, done: true });
      continue;
    }
    if (!native && e.op !== "observe") continue;
    // Older writers checked the launch request only when attaching IDs.
    // A conflicting request on later progress cannot confirm this attempt.
    if (!native && (e.state === "running" || e.state === "waiting") &&
        a.clientRequestId && e.clientRequestId !== undefined && e.clientRequestId !== a.clientRequestId)
      continue;
    const source = native || e;
    if (
      (source.childThreadId != null && source.childThreadId !== a.childThreadId) ||
      (source.remoteChild &&
        (source.remoteChild.threadId !== a.remoteChild?.threadId ||
          source.remoteChild.environmentId !== (a.host ?? s.environment)))
    )
      continue;
    const identity = native || e.followup || e;
    const taskId = identity.taskId;
    const runId = native ? signalRunId(native, e) : identity.runId ?? identity.remoteChild?.runId;
    if (native && !text(taskId)) continue;
    const matches = [...open.keys()].filter(
      (r) => (taskId == null || r.taskId === taskId) && (runId == null || r.runId === runId),
    );
    if (matches.length !== 1) {
      if (!native && matches.length > 1 && taskId == null && runId == null)
        events.push({ at, state: e.state, question: e.question });
      continue;
    }
    const [run] = matches;
    if (native) {
      try {
        checkChildIdentity(s.environment, a, run.runId, native);
      } catch {
        // Incomplete historical evidence cannot confirm a run's identity.
        continue;
      }
    }
    if (!native && e.followup) open.delete(run);
    events.push({ key, run, at, state: e.state, native, question: e.question });
  }
  for (const model of attempts.values()) {
    const { a, task, open, events } = model;
    // Boards without an initial observation can have only the saved state.
    // Never seed a final wait into a complete history before its actual event.
    if (!events.some((e) => e.state || (e.native && nativeState(e.native) === "waiting"))) {
      if (a.state === "waiting") {
        const saved = { question: task.question, order: 0, questionTime: null };
        if (open.size === 1) Object.assign(open.values().next().value, saved, { state: "waiting" });
        else if (open.size) model.wait = { ...saved, candidates: new Set(open.keys()) };
      } else if (a.state === "unknown") model.unverified = new Set(open.keys());
    }
    for (const event of events.reverse()) {
      const { run, at, state, native, question, done } = event;
      const receipt = sessionTime(s, at);
      if (done) finishRun(model, run);
      else if (native) {
        updateNative(s, model, run, native, receipt, question);
        restoreRecordedAnswer(model, event);
      } else observe(model, run, state, receipt, question);
    }
    // Some historical payloads recorded the wait but kept its words only on
    // the task. Restore them when there is a unique pending wait.
    if (text(task.question) && !events.some((e) => text(e.question))) {
      const waits = [...open.values()].filter((r) => r.state === "waiting");
      if (model.wait) waits.push(model.wait);
      if (waits.length === 1 && waits[0].question !== null) waits[0].question = task.question;
    }
  }
  return attempts;
}

function saveAttempt(model) {
  const { a, task } = model;
  const { state, question } = attemptState(model);
  if (!state) return;
  if (model.legacyAnswerKey) a.legacyAnswerKey = model.legacyAnswerKey;
  task.state = a.state = state;
  task.question = question;
  if (Object.hasOwn(a, "question")) a.question = question;
}

// Capture the old writer's decision before observe replaces the saved state.
// Store only its existing event key, on a write, never on recovery reads.
export function preserveRecordedAnswer(s, task) {
  const a = task.attempts?.at(-1);
  if (a?.state !== "running" || task.question !== null || a.legacyAnswerKey) return;
  const { legacyAnswerKey } = activity(s, [task]).get(a.key);
  if (legacyAnswerKey) a.legacyAnswerKey = legacyAnswerKey;
}

// Writer integration point for local observations. Call after appending the
// accepted observe event so replay sees the same receipt and open run set.
export function syncObservedAttempt(s, task) {
  const a = task.attempts?.at(-1);
  if (active(a)) saveAttempt(activity(s, [task]).get(a.key));
}

// These are attention thresholds only. No duration implies a terminal outcome,
// changes occupancy, or permits another launch.
function classify(s, records, evidence, signals, options = {}) {
  const { now = Date.now(), overdueMs = 30 * 60_000, stalledMs = 120 * 60_000, connected } = options;
  check(
    Number.isSafeInteger(now) && Number.isFinite(new Date(now).getTime()),
    "Invalid recovery time",
  );
  check(
    Number.isSafeInteger(overdueMs) &&
      overdueMs > 0 &&
      Number.isSafeInteger(stalledMs) &&
      stalledMs >= overdueMs,
    "Invalid recovery thresholds",
  );
  const counts = { active: 0, overdue: 0, stalled: 0, waiting: 0, unknown: 0, missed: 0 };
  const models = activity(s);
  // Validate a whole snapshot before folding it in input order, including
  // partial settlement followed by progress from the surviving run.
  const links = new Map([[s.environment, true]]);
  const accepted = new Map();
  for (const [item, record] of records) {
    const { host, remoteChild, attempt } = item;
    if (!links.has(host)) links.set(host, connected?.(host) === true);
    record.verified = links.get(host) && (!remoteChild || remoteChild.environmentId === host);
    record.model = models.get(attempt);
    record.observed = record.model.open.get(record.run);
    const signal = evidence.get(item);
    if (signal?.missed) accepted.set(signal.terminal, record);
    else if (record.verified)
      for (const n of signal?.updates ?? []) accepted.set(n, record);
  }
  for (const n of signals) {
    const record = accepted.get(n);
    if (!record) continue;
    const { model, run } = record;
    if (settled(n)) finishRun(model, run);
    else updateNative(s, model, run, n, now, n.question);
  }
  const rows = Array.from(records, ([item, { run, model, observed, verified }]) => {
    const { id, attempt, taskId, runId, host, childThreadId, remoteChild } = item;
    const signal = evidence.get(item);
    const current = model.open.get(run) ?? observed;
    const ageMs = current.time === null || current.time > now ? null : now - current.time;
    const { state } = current;
    let classification, reason;
    if (signal?.conflict) reason = signal.conflict;
    else if (signal?.missed) classification = "missed";
    else if (!verified) reason = "Linked host disconnected or unverified";
    else if (
      !taskId ||
      (!childThreadId && !remoteChild?.threadId) ||
      model.unverified.has(run)
    )
      reason = "Unconfirmed native identity";
    else if (state === "waiting") classification = "waiting";
    else if (current.invalid) reason = "No reliable activity timestamp";
    else if (
      terminal.includes(signal?.status) ||
      !["queued", "starting", "running", "stopping"].includes(state)
    )
      reason = "Unconfirmed native state";
    else if (ageMs === null) reason = "No reliable activity timestamp";
    else if (ageMs >= stalledMs) classification = "stalled";
    else if (ageMs >= overdueMs) classification = "overdue";
    else classification = "active";
    classification ??= "unknown";
    counts[classification]++;
    return {
      id,
      attempt,
      host,
      taskId,
      runId,
      childThreadId: childThreadId ?? remoteChild?.threadId,
      classification,
      lastActivityAt: ageMs === null ? null : new Date(current.time).toISOString(),
      ageMs,
      ...(item.cancellation && { cancellation: item.cancellation.status }),
      ...(signal?.missed && { nativeStatus: signal.status }),
      ...(current !== observed && { nativeStatus: current.status }),
      ...(reason && { reason }),
    };
  });
  // Keep run counts one-to-one with occupied native IDs. An attempt wait
  // remains actionable until newer evidence or settlement of all its runs.
  const waitingAttempts = [];
  const attempts = new Map();
  for (const [attempt, model] of models) {
    if (model.wait) waitingAttempts.push({ id: model.task.id, attempt });
    attempts.set(attempt, attemptState(model));
  }
  const recovery = {
    asOf: new Date(now).toISOString(), overdueMs, stalledMs, counts, runs: rows, waitingAttempts,
  };
  return { recovery, attempts };
}

export function controlStatus(s, options) {
  return recoveryView(s, undefined, options).report;
}

export function recoveryPlan(s, snapshot, options) {
  check(snapshot, "Supply a native snapshot");
  return recoveryView(s, snapshot, options).report;
}

// Fold live snapshots in receipt order just like successive reconcile events.
// Distinct terminal proofs or mixed identities still need manual verification.
function verifiedSignals(s, item, candidates) {
  const [first] = candidates;
  check(first, "Ambiguous native signals");
  if (candidates.every((n) => same(n, first))) return [first];
  for (const n of candidates) {
    checkChildIdentity(s.environment, item, item.runId, n);
    check(
      progress.includes(n.status) && signalRunId(n) === signalRunId(first),
      "Ambiguous native signals",
    );
  }
  return candidates;
}

// A delayed wake and a lost wake look alike. Compare a scoped native snapshot
// with outstanding IDs only, without acknowledging delivery or mutating state.
// Private question text stays separate from serializable controls and counts.
// Handoff and other local readers can look up the projection by attempt key.
export function recoveryView(s, snapshot, options) {
  const { records, ...report } = pendingStatus(s);
  const evidence = new Map();
  if (!snapshot) {
    const { recovery, attempts } = classify(s, records, evidence, [], options);
    return { report: { ...report, recovery }, attempts };
  }
  const { environment, project, lead, session, signals = [] } = snapshot;
  check(Array.isArray(signals), "Supply a native signal list");
  check(
    environment === s.environment &&
      project === s.project &&
      lead === s.lead &&
      text(session) &&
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
    const attemptRecord = records.get(item).attempt;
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
      const updates = verifiedSignals(s, item, candidates);
      const [n] = updates;
      const legacy = legacyOutcome(attemptRecord, n, n.legacyRun);
      checkChildIdentity(environment, item, legacy ? n.childRunId : runId, n);
      if (settled(n)) {
        checkRemoteStop(
          n,
          runId ?? n.childRunId,
          n.remoteStop,
          s.phase === "halt" || item.cancellation || repeated,
        );
        const status = legacy?.status ?? n.status;
        missed.push({ ...key, status });
        evidence.set(item, { missed: true, status, terminal: n });
      } else {
        check(terminal.includes(n.status) || progress.includes(n.status), "Unknown native status");
        evidence.set(item, { updates, status: n.status });
      }
    } catch (error) {
      evidence.set(item, { conflict: error.message });
      conflicts.push({ ...key, reason: error.message });
    }
  }
  const { recovery, attempts } = classify(s, records, evidence, signals, options);
  return { report: { ...report, missed, conflicts, recovery }, attempts };
}

// Preserve real native outcomes even on a mismatch. The recorded attempt
// cannot later be used as evidence for a different approved route.
export function recordRouteMismatch(a, ...observations) {
  if (observations.some((v) => v && (
    (v.providerInstanceId != null && v.providerInstanceId !== a.target.providerInstanceId) ||
    (v.driverKind != null && v.driverKind !== a.driverKind) ||
    (v.executedModel != null && !matchesModel(a, v.executedModel, v.actualOptions)) ||
    (v.model != null && v.model !== a.target.model)
  ))) a.identityMismatch = true;
}

// Consume a stock task snapshot supplied on a native signal or during recovery.
// Receipt time only bounds source dates. It never proves progress or completion.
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
  check(done || progress.includes(n.status), "Unknown native status");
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
  const model = activity(s, [t]).get(a.key);
  const accepted = done || updateNative(s, model, run, n, Date.now(), e.question);
  if (done) finishRun(model, run);
  if (accepted && s.evaluationPolicy) recordRouteMismatch(a, n, n.target, e);
  if (accepted && run === latest)
    for (const key of ["executedModel", "actualOptions", "branch", "metrics"])
      if (e[key] != null) a[key] = e[key];
  if (model.open.size) saveAttempt(model);
  if (!done) return;
  run.outcome = { status: statusForRun, source: e.source, key: e.key };
  if (run === latest && statusForRun === "completed") {
    a.commit = e.commit;
    a.result = e.result;
  }
  if (runs(a).some((item) => !item.outcome)) return;
  const status = latest.outcome.status;
  t.state = a.state = status === "interrupted" ? "cancelled" : status;
  t.question = null;
  if (Object.hasOwn(a, "question")) a.question = null;
  if (status === "completed") {
    t.commit = a.commit;
    a.resultRev = e.rev;
  }
}
