import test from "node:test";
import assert from "node:assert/strict";
import {
  controlStatus, preserveRecordedAnswer, recoveryPlan, recoveryView, syncObservedAttempt,
} from "./teamlead-v2/controls.mjs";
import { restore } from "./teamlead-v2/recovery.mjs";

const binding = { lead: "owner", environment: "mac", project: "fixture" };
const now = Date.parse("2026-12-29T10:00:00.000Z");
const ago = (age) => new Date(now - age).toISOString();
const session = ago(86400000);
const ids = { taskId: "native", runId: "run", childThreadId: "child" };
const options = { now, overdueMs: 1000, stalledMs: 2000 };
const native = {
  taskId: ids.taskId,
  childThreadId: ids.childThreadId,
  childRunId: ids.runId,
  status: "completed",
  workState: "result_available",
  hasPendingChildRuns: false,
};
const event = (at, fields) => ({
  at,
  payload: JSON.stringify({ ...binding, session, id: "work", attempt: "a", ...fields }),
});
function fixture(at, state = "running") {
  const a = { ...ids, key: "a", state };
  return {
    ...binding, version: 2, phase: "open", revision: 3,
    tasks: [{ id: "work", state, attempts: [a] }],
    history: [
      event(session, { op: "init" }),
      event(at, { op: "observe", ...ids, state }),
      event(ago(1), { op: "note", reason: "private board note" }),
    ],
  };
}

test("time thresholds are inclusive, derived on return, and never transition a board", () => {
  for (const [age, classification] of [
    [999, "active"], [1000, "overdue"], [1999, "overdue"], [2000, "stalled"],
  ]) {
    const board = fixture(ago(age));
    const before = structuredClone(board);
    const { recovery, pending } = controlStatus(board, options);
    assert.equal(pending.length, 1);
    assert.equal(recovery.runs[0].classification, classification);
    assert.equal(recovery.runs[0].ageMs, age);
    assert.equal(recovery.counts[classification], 1);
    assert.equal(recoveryPlan(board, { ...binding, session }, options).missed.length, 0);
    assert.deepEqual(board, before);
  }
  const board = fixture(ago(5000), "waiting");
  assert.equal(controlStatus(board, options).recovery.counts.waiting, 1);
  assert.throws(() => controlStatus(board, { ...options, stalledMs: 1 }), /thresholds/);
  assert.throws(() => controlStatus(board, { now: NaN }), /time/);
});

test("bad clocks, unrelated history and ambiguous launches yield unknown, never fresh activity", () => {
  for (const at of [undefined, null, "yesterday", ago(-1), ago(86400001)]) {
    const { recovery } = controlStatus(fixture(at), options);
    assert.equal(recovery.counts.unknown, 1);
    assert.equal(recovery.runs[0].lastActivityAt, null);
    assert.equal(recovery.runs[0].ageMs, null);
  }
  const board = fixture(ago(3000));
  for (const patch of [
    { lead: "peer" }, { session: "previous" }, { attempt: "other" }, { runId: "different" },
    { taskId: "different" }, { childThreadId: "different" }, { op: "cancel" },
  ]) {
    board.history.push(event(ago(2), { op: "observe", ...ids, state: "running", ...patch }));
  }
  assert.equal(controlStatus(board, options).recovery.counts.stalled, 1);
  board.tasks[0].attempts = [{ key: "a", state: "unknown", launch: "claim" }];
  board.history.push(event(ago(2500), { op: "launch" }));
  const { recovery } = controlStatus(board, options);
  assert.equal(recovery.counts.unknown, 1);
  assert.equal(recovery.runs[0].ageMs, 2500);
  assert.equal(restore(board, "peer"), "");
  const recoveryText = restore(board, binding.lead, "/private/tmp/fixture/core");
  assert.match(recoveryText, /fixture/);
  assert.doesNotMatch(recoveryText, /private board note|different|claim/);
});

test("exact scoped T3 evidence distinguishes questions, unresolved outcomes and conflicting wakes", () => {
  const board = fixture(ago(5000));
  const before = structuredClone(board);
  const plan = (...signals) => recoveryPlan(board, { ...binding, session, signals }, options);
  const waiting = plan({ ...native, hasPendingQuestion: true });
  assert.equal(waiting.recovery.counts.waiting, 1);
  assert.deepEqual(waiting.missed, []);
  assert.equal(plan({ ...native, hasPendingChildRuns: true }).recovery.counts.waiting, 1);
  assert.equal(plan({ ...native, workState: "working" }).recovery.counts.unknown, 1);
  const current = { ...native, status: "running", workState: "working", updatedAt: ago(500) };
  assert.equal(plan(current).recovery.counts.active, 1);
  assert.equal(plan({ ...current, updatedAt: ago(-1) }).recovery.counts.unknown, 1);
  assert.equal(plan({ ...native, taskId: "unrelated" }).recovery.counts.stalled, 1);
  for (const patch of [{ childRunId: "other" }, { childThreadId: "other" }, { status: "invalid" }]) {
    const result = plan({ ...native, ...patch });
    assert.equal(result.conflicts.length, 1);
    assert.equal(result.recovery.counts.unknown, 1);
    assert.deepEqual(result.missed, []);
  }
  assert.equal(plan(native, { ...native, status: "failed" }).missed.length, 0);
  assert.equal(plan(native, { ...native }).recovery.counts.missed, 1);
  assert.throws(() => recoveryPlan(board, { ...binding, session: "old", signals: [native] }), /mismatch/);
  assert.deepEqual(board, before);
});

const running = { ...native, status: "running", workState: "working" };
const followup = { taskId: "next", runId: "second" };

test("only a unique outstanding run at observation time can receive activity", () => {
  const board = fixture(ago(8000));
  const attempt = board.tasks[0].attempts[0];
  const observe = (age, fields) =>
    board.history.push(event(ago(age), { op: "observe", state: "running", ...fields }));
  const rows = () => controlStatus(board, options).recovery.runs.map(
    ({ runId, classification, ageMs }) => [runId, classification, ageMs],
  );
  observe(6000, {});
  attempt.followups = [followup];
  observe(4000, { followup });
  const initial = [[ids.runId, "stalled", 6000], [followup.runId, "stalled", 4000]];
  assert.deepEqual(rows(), initial);
  for (const fields of [
    {}, { state: "waiting" }, { childThreadId: ids.childThreadId },
    { runId: "absent" }, { taskId: ids.taskId, runId: followup.runId },
  ]) {
    observe(900, fields);
    assert.deepEqual(rows(), initial);
  }
  for (const fields of [{ runId: ids.runId }, { taskId: ids.taskId }, ids]) {
    observe(800, fields);
    assert.deepEqual(rows(), [[ids.runId, "active", 800], initial[1]]);
    board.history.pop();
  }
  observe(700, { runId: followup.runId, state: "waiting" });
  assert.deepEqual(rows(), [initial[0], [followup.runId, "waiting", 700]]);
  board.history.pop();

  // Settling the first run must not retroactively disambiguate earlier events.
  attempt.outcome = { status: "completed", source: "wake", key: "done" };
  board.history.push({ ...event(ago(600), { op: "reconcile", native }), key: "done" });
  assert.deepEqual(rows(), [initial[1]]);
  observe(500, { runId: ids.runId });
  assert.deepEqual(rows(), [initial[1]]);
  observe(400, {});
  assert.deepEqual(rows(), [[followup.runId, "active", 400]]);
});

test("local confirmation applies only to the matching run and retains another run's question", () => {
  const board = fixture(ago(9000));
  const [task] = board.tasks;
  const [a] = task.attempts;
  a.followups = [followup];
  a.clientRequestId = "launch";
  const question = "Which path?";
  const observe = (fields) => board.history.push(event(ago(100), { op: "observe", ...fields }));
  observe({ followup, state: "waiting", question });
  observe({ state: "unknown" });
  const check = (expected, state) => {
    const before = structuredClone(board);
    const { report, attempts } = recoveryView(board, undefined, options);
    assert.deepEqual(report.recovery.runs.map((r) => r.classification), expected);
    assert.equal(attempts.get(a.key).state, state);
    assert.equal(attempts.get(a.key).question, question);
    assert.deepEqual(board, before);
  };
  observe({ state: "running" });
  observe({ ...ids, runId: followup.runId, state: "running" });
  observe({ ...ids, state: "running", clientRequestId: "different" });
  check(["unknown", "unknown"], "unknown");
  observe({ ...ids, state: "running", clientRequestId: a.clientRequestId });
  check(["active", "unknown"], "unknown");
  const signal = { ...running, taskId: followup.taskId, childRunId: followup.runId };
  board.history.push(event(ago(50), { op: "reconcile", native: signal }));
  check(["active", "waiting"], "waiting");
});

test("native activity keeps the newest state and clock across snapshots and replay", () => {
  const old = { ...running, updatedAt: ago(7000) };
  const fresh = { ...running, updatedAt: ago(500) };
  const question = { ...fresh, hasPendingQuestion: true };
  const staleQuestion = { ...old, status: "waiting" };
  for (const [first, second, classification] of [
    [old, question, "waiting"], [question, old, "waiting"],
    [fresh, old, "active"], [old, fresh, "active"],
    [staleQuestion, fresh, "active"], [fresh, staleQuestion, "active"],
    [question, running, "waiting"], [question, fresh, "waiting"],
  ]) {
    const board = fixture(ago(9000));
    const record = (signal) => board.history.push(event(ago(1), { op: "reconcile", native: signal }));
    const plan = (signal) => recoveryPlan(board, { ...binding, session, signals: [signal] }, options);
    const check = (report) => {
      const [row] = report.recovery.runs;
      assert.equal(row.classification, classification);
      assert.equal(row.lastActivityAt, fresh.updatedAt);
      assert.equal(row.ageMs, 500);
    };
    if (first.updatedAt && second.updatedAt && first.updatedAt !== second.updatedAt)
      check(recoveryPlan(board, { ...binding, session, signals: [first, second] }, options));
    record(first);
    check(plan(second));
    record(second);
    check(controlStatus(board, options));
    assert.equal(plan({ ...native, updatedAt: old.updatedAt }).recovery.counts.missed, 1);
  }
  const board = fixture(ago(8000));
  board.history.push(event(ago(1), { op: "reconcile", native: running }));
  assert.equal(controlStatus(board, options).recovery.runs[0].ageMs, 8000);
});

test("native clocks are independent of local observations and survive undated questions", () => {
  const board = fixture(ago(300));
  const record = (signal, age = 100) =>
    board.history.push(event(ago(age), { op: "reconcile", native: signal }));
  const check = (signals, classification, age) => {
    const input = { ...binding, session, signals };
    const result = signals.length ? recoveryPlan(board, input, options) : controlStatus(board, options);
    const [row] = result.recovery.runs;
    assert.equal(row.classification, classification);
    assert.equal(row.ageMs, age);
    assert.equal(row.lastActivityAt, ago(age));
  };
  const first = { ...running, updatedAt: "2026-12-29T09:59:58Z" };
  const question = { ...first, hasPendingQuestion: true };
  const undated = { ...running, status: "waiting" };
  const older = { ...running, updatedAt: ago(2500) };
  const newer = { ...running, updatedAt: ago(150) };
  for (const signals of [[first, question], [question, first], [first, undated, older]]) {
    check(signals, "waiting", 2000);
  }
  record(first, 250);
  check([], "stalled", 2000);
  record(undated, 200);
  for (const signal of [older, running, { ...first, updatedAt: ago(2000) }, { ...first, updatedAt: ago(500) }]) {
    check([signal], "waiting", 2000);
    record(signal);
    check([], "waiting", 2000);
  }
  check([newer], "active", 150);
  record(newer);
  board.history.push(event(ago(50), { op: "observe", ...ids, state: "running" }));
  check([{ ...question, updatedAt: ago(800) }], "active", 50);
  check([{ ...question, updatedAt: ago(125) }], "waiting", 125);
});

test("an undated wait advances the question bound without advancing native activity", () => {
  const first = { ...running, updatedAt: ago(8000) };
  const delayed = { ...running, updatedAt: ago(6000) };
  const receipt = ago(5000);
  const newer = { ...running, updatedAt: ago(4999) };
  for (const prior of [first, { ...first, hasPendingQuestion: true }]) {
    for (const updatedAt of [
      undefined, null, "2026-12-29T09:59:54.9Z", "2026-12-29T09:59:54.999999Z",
      "2026-12-29T09:59:54.000+00:00", "2026-12-29T09:59:54.000-05:00",
      "2026-02-30T00:00:00Z", "2026-12-29T09:59:54", "invalid",
    ]) {
      const wait = { ...running, hasPendingQuestion: true, updatedAt };
      const board = fixture(ago(9000));
      const plan = (...signals) => recoveryPlan(board, { ...binding, session, signals }, options);
      const record = (at, native) => board.history.push(event(at, { op: "reconcile", native }));
      const waiting = ({ recovery }, activity = first.updatedAt) => {
        assert.equal(recovery.counts.waiting, 1);
        assert.equal(recovery.runs[0].lastActivityAt, activity);
      };
      // A live undated question is received now, even with newer native dates in the batch.
      waiting(plan(prior, wait, delayed, delayed));
      waiting(plan(prior, delayed, wait, delayed), delayed.updatedAt);
      waiting(plan(prior, wait, newer, { ...running, updatedAt: ago(0) }));
      record(ago(7000), prior);
      record(receipt, wait);
      for (const stale of [
        delayed, { ...running, updatedAt: receipt }, running,
        { ...running, updatedAt: "invalid" }, { ...running, updatedAt: ago(1).replace("Z", "123Z") },
      ]) {
        waiting(plan(stale, stale));
        record(ago(100), stale);
        waiting(controlStatus(board, { ...options, now: now + 60000 }));
      }
      assert.equal(plan(native).recovery.counts.missed, 1);
      for (const signals of [[delayed, newer], [newer, delayed]]) {
        const [row] = plan(...signals).recovery.runs;
        assert.equal(row.classification, "stalled");
        assert.equal(row.lastActivityAt, newer.updatedAt);
      }
      record(ago(1), newer);
      assert.equal(controlStatus(board, options).recovery.runs[0].lastActivityAt, newer.updatedAt);
    }
  }
});

test("future or malformed UTC updates never acquire an activity clock during replay", () => {
  const dated = { ...running, updatedAt: ago(3000) };
  const question = { ...dated, hasPendingQuestion: true };
  for (const updatedAt of [
    ago(-1000), ago(86400001), "2026-12-29", "2026-12-29T09:59:59",
    "2026-12-29T09:59:59.999Zjunk", "yesterday", 123, {},
  ]) {
    const bad = { ...running, updatedAt };
    const badQuestion = { ...bad, hasPendingQuestion: true };
    for (const [signals, state, age = 3000] of [
      [[question, bad], "waiting"],
      [[bad, question], "waiting"],
      // An unusable date loses its clock, never the pending question.
      // The dated running signal predates receipt and cannot clear the wait.
      [[badQuestion, dated], "waiting", 4000],
      [[dated, badQuestion], "waiting"],
    ]) {
      const board = fixture(ago(4000));
      const verify = ({ recovery }, elapsed) => {
        const [row] = recovery.runs;
        assert.equal(row.classification, state);
        assert.equal(row.lastActivityAt, ago(age));
        assert.equal(row.ageMs, age + elapsed);
      };
      verify(recoveryPlan(board, { ...binding, session, signals }, options), 0);
      for (const signal of signals)
        board.history.push(event(ago(100), { op: "reconcile", native: signal }));
      for (const elapsed of [0, 5000])
        verify(controlStatus(board, { ...options, now: now + elapsed }), elapsed);
    }
  }
  const board = fixture(ago(5000));
  const start = "2026-01-01T00:00:00Z";
  board.history[0].at = start;
  board.history[1] = event(ago(5000), { op: "observe", ...ids, state: "running", session: start });
  const signal = { ...running, updatedAt: "2026-02-30T00:00:00Z" };
  const plan = recoveryPlan(board, { ...binding, session: start, signals: [signal] }, options);
  assert.equal(plan.recovery.runs[0].classification, "unknown");
  assert.equal(plan.recovery.runs[0].lastActivityAt, ago(5000));
});

test("local, undated and fast-clock questions resist stale runs across replay and snapshots", () => {
  const receipt = ago(5000);
  for (const [wait, bound, activity] of [
    [{ op: "observe", state: "waiting" }, 5000, receipt],
    [{ op: "reconcile", native: { ...running, hasPendingQuestion: true } }, 5000, ago(9000)],
    [{ op: "reconcile", native: { ...running, status: "waiting", updatedAt: null } }, 5000, ago(9000)],
    [{ op: "reconcile", native: { ...running, hasPendingQuestion: true, updatedAt: ago(1000) } },
      1000, ago(9000)],
  ]) {
    const board = fixture(ago(9000));
    const task = board.tasks[0];
    task.state = task.attempts[0].state = "waiting";
    task.question = "Which DB?";
    board.history.push(event(receipt, { ...wait, question: task.question }));
    const record = (signal) => board.history.push(event(ago(50), { op: "reconcile", native: signal }));
    const plan = (...signals) => recoveryPlan(board, { ...binding, session, signals }, options);
    const check = ({ recovery }) => {
      assert.equal(recovery.counts.waiting, 1);
      assert.equal(recovery.runs[0].lastActivityAt, activity);
    };
    const newer = { ...running, updatedAt: ago(bound - 1) };
    const wrong = { ...newer, childRunId: "other" };
    assert.equal(plan(wrong).conflicts.length, 1);
    record(wrong);
    for (const updatedAt of [ago(bound + 500), ago(bound), undefined, "invalid", ago(-500)]) {
      const stale = { ...running, updatedAt };
      check(plan(stale, stale));
      record(stale);
      check(controlStatus(board, { ...options, now: now + 5000 }));
    }
    assert.equal(plan(native, native).recovery.counts.missed, 1);
    check(controlStatus(board, options));
    assert.equal(plan(newer).recovery.counts.waiting, 0);
    record(newer);
    const [row] = controlStatus(board, options).recovery.runs;
    assert.equal(row.lastActivityAt, newer.updatedAt);
    assert.equal(row.classification, bound === 1000 ? "active" : "stalled");
  }
});

test("unknown and undated running receipts cannot refresh a stalled run", () => {
  const board = fixture(ago(5000));
  board.history.push(event(ago(500), { op: "observe", ...ids, state: "unknown" }));
  board.tasks[0].state = board.tasks[0].attempts[0].state = "unknown";
  const plan = recoveryPlan(board, { ...binding, session, signals: [running] }, options);
  assert.equal(plan.recovery.runs[0].ageMs, 5000);
  assert.equal(plan.recovery.counts.stalled, 1);
  board.history.push(event(ago(100), { op: "reconcile", native: running }));
  board.tasks[0].state = board.tasks[0].attempts[0].state = "running";
  assert.equal(controlStatus(board, options).recovery.counts.stalled, 1);
});

test("an old board without observation history keeps its waiting state through an undated wake", () => {
  const board = fixture(ago(3000), "waiting");
  board.history.length = 1;
  const plan = recoveryPlan(board, { ...binding, session, signals: [running] }, options);
  assert.equal(plan.recovery.counts.waiting, 1);
  board.history.push(event(ago(100), { op: "reconcile", native: running }));
  const [row] = controlStatus(board, options).recovery.runs;
  assert.equal(row.classification, "waiting");
  assert.equal(row.lastActivityAt, null);
});

test("legacy waits with two open runs stay unattributed through undated replay", () => {
  const board = fixture(ago(5000), "waiting");
  board.history.length = 1;
  board.tasks[0].attempts[0].followups = [followup];
  board.tasks[0].question = "Which target?";
  const latest = { ...running, taskId: followup.taskId, childRunId: followup.runId };
  const plan = (...signals) => recoveryPlan(board, { ...binding, session, signals }, options);
  const verify = ({ recovery }) => {
    assert.deepEqual(recovery.waitingAttempts, [{ id: "work", attempt: "a" }]);
    assert.equal(recovery.counts.waiting, 0);
    assert.deepEqual(recovery.runs.map((row) => row.lastActivityAt), [null, null]);
  };
  verify(plan(latest));
  board.history.push(event(ago(1000), { op: "reconcile", native: latest }));
  verify(controlStatus(board, options));
  const newer = { ...latest, updatedAt: ago(50) };
  assert.equal(plan(newer).recovery.waitingAttempts.length, 1);
  const other = { ...running, updatedAt: ago(10) };
  assert.deepEqual(plan(newer, other).recovery.waitingAttempts, []);
  assert.equal(plan(newer).recovery.counts.active, 1);
});

test("cached linked progress needs verified connectivity but exact results remain recoverable", () => {
  const board = fixture(ago(5000));
  const remoteChild = { environmentId: "linked", threadId: "peer" };
  const attempt = board.tasks[0].attempts[0];
  delete attempt.childThreadId;
  Object.assign(attempt, { host: "linked", remoteChild });
  const { taskId, runId } = ids;
  board.history[1] = event(ago(5000), { op: "observe", state: "running", taskId, runId, remoteChild });
  const signal = { ...running, remoteChild, childThreadId: null, updatedAt: ago(10) };
  const result = { ...native, remoteChild, childThreadId: null };
  const before = structuredClone(board);
  for (const connected of [undefined, () => false, () => "yes", () => true]) {
    const verified = connected?.() === true;
    const plan = (n) => recoveryPlan(board, { ...binding, session, signals: [n] }, { ...options, connected });
    for (const hasPendingQuestion of [false, true]) {
      const [row] = plan({ ...signal, hasPendingQuestion }).recovery.runs;
      const expected = hasPendingQuestion ? "waiting" : "active";
      assert.equal(row.classification, verified ? expected : "unknown");
      assert.equal(row.lastActivityAt, verified ? ago(10) : ago(5000));
      assert.equal(row.nativeStatus, verified ? "running" : undefined);
    }
    assert.equal(plan(result).recovery.counts.missed, 1);
    assert.equal(plan({ ...result, childRunId: "wrong" }).conflicts.length, 1);
  }
  assert.deepEqual(board, before);
});

test("a fast peer's clock protects an undated question across local progress and replay", () => {
  const board = fixture(ago(9000));
  const record = (age, fields) => board.history.push(event(ago(age), fields));
  const peer = { ...running, hasPendingQuestion: true, updatedAt: ago(1000) };
  record(7000, { op: "reconcile", native: peer, question: "Old?" });
  record(6000, { op: "observe", state: "running" });
  record(5500, { op: "reconcile", native: peer, question: "Old?" });
  assert.equal(controlStatus(board, options).recovery.counts.waiting, 0);
  record(5000, { op: "reconcile", native: { ...peer, updatedAt: undefined }, question: "New?" });
  for (const age of [3000, 1001, 1000, 999]) {
    const signal = { ...running, updatedAt: ago(age) };
    const before = structuredClone(board);
    const plan = recoveryPlan(board, { ...binding, session, signals: [signal] }, options);
    assert.deepEqual(board, before);
    record(100, { op: "reconcile", native: signal });
    for (const { recovery } of [plan, controlStatus(board, options)]) {
      const [row] = recovery.runs;
      assert.equal(row.classification, age >= 1000 ? "waiting" : "active");
      assert.equal(row.lastActivityAt, ago(age >= 1000 ? 6000 : age));
    }
  }
});

test("local follow-up recording and status reuse the same projection as reconciliation", () => {
  const board = fixture(ago(9000));
  const [task] = board.tasks;
  const [a] = task.attempts;
  const question = "Original run?";
  board.history.push(event(ago(8000), { op: "observe", ...ids, state: "waiting", question }));
  a.followups = [followup];
  board.history.push(event(ago(7000), { op: "observe", followup, state: "running" }));
  const before = structuredClone(board);
  const view = recoveryView(board, undefined, options);
  assert.deepEqual(board, before);
  assert.equal(view.attempts.get(a.key).question, question);
  assert.doesNotMatch(JSON.stringify(view.report), /Original run/);
  syncObservedAttempt(board, task);
  assert.equal(task.state, "waiting");
  assert.equal(task.question, question);
  assert.equal(a.state, "waiting");
  assert.deepEqual(board.history, before.history);

  board.history.push(event(ago(6000), { op: "observe", state: "unknown" }));
  syncObservedAttempt(board, task);
  assert.equal(a.state, "unknown");
  const second = { ...running, taskId: followup.taskId, childRunId: followup.runId };
  const plan = (...signals) => recoveryView(board, { ...binding, session, signals }, options);
  assert.equal(plan({ ...second, updatedAt: ago(10) }).attempts.get(a.key).state, "unknown");
  assert.equal(plan(second, { ...running, childThreadId: "wrong" }).report.conflicts.length, 1);
  const both = plan(second, running);
  assert.equal(both.attempts.get(a.key).state, "waiting");
  assert.equal(both.attempts.get(a.key).question, question);
  assert.deepEqual(both.report.recovery.runs.map((r) => r.ageMs), [8000, 7000]);
  assert.equal(a.state, "unknown");
});

test("fast linked evidence confirms an exact run without establishing activity", () => {
  const board = fixture(ago(5000), "unknown");
  const [a] = board.tasks[0].attempts;
  const remoteChild = { environmentId: "peer", threadId: "remote" };
  delete a.childThreadId;
  Object.assign(a, { host: "peer", remoteChild });
  board.history.length = 1;
  const fast = { ...running, childThreadId: null, remoteChild, updatedAt: ago(-200) };
  for (const [signal, connected, expected] of [
    [fast, true, "running"], [fast, false, "unknown"],
    [{ ...fast, childRunId: null }, true, "unknown"],
    [{ ...fast, childRunId: "other" }, true, "unknown"],
  ]) {
    const { attempts, report } = recoveryView(board, { ...binding, session, signals: [signal] },
      { ...options, connected: () => connected });
    assert.equal(attempts.get(a.key).state, expected);
    assert.equal(report.recovery.counts.unknown, 1);
    assert.equal(report.recovery.runs[0].lastActivityAt, null);
  }
});

test("a saved stock answer survives the first local observation without rewriting history", () => {
  const stock = { ...running, hasPendingQuestion: false };
  for (const cleared of [true, false]) {
    const board = fixture(ago(9000), "running");
    const [task] = board.tasks;
    const [attempt] = task.attempts;
    const question = "Old question?";
    board.history.push(
      event(ago(7000), { op: "reconcile", native: { ...stock, hasPendingQuestion: true }, question }),
      { ...event(ago(5000), { op: "reconcile", native: stock }), key: "reply" },
    );
    task.question = cleared ? null : question;
    task.state = attempt.state = cleared ? "running" : "waiting";
    const before = structuredClone(board);
    const view = recoveryView(board, undefined, options);
    assert.equal(view.attempts.get("a").question, task.question);
    assert.equal(view.report.recovery.runs[0].ageMs, 9000);
    assert.deepEqual(board, before);
    preserveRecordedAnswer(board, task);
    assert.equal(attempt.legacyAnswerKey, cleared ? "reply" : undefined);
    assert.deepEqual(board.history, before.history);
    // Simulate the observe writer replacing the aggregate fields.
    task.state = attempt.state = "unknown";
    task.question = null;
    board.history.push(event(ago(1000), { op: "observe", state: "unknown" }));
    syncObservedAttempt(board, task);
    assert.equal(task.state, "unknown");
    assert.equal(task.question, before.tasks[0].question);
    const result = recoveryView(board, { ...binding, session, signals: [stock] }, options);
    assert.equal(result.attempts.get("a").state, before.tasks[0].state);
    assert.equal(result.attempts.get("a").question, before.tasks[0].question);
    assert.equal(result.report.recovery.runs[0].ageMs, 9000);
  }
});
