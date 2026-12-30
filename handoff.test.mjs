import test from "node:test";
import assert from "node:assert/strict";
import { handoff } from "./teamlead-v2/handoff.mjs";

const head = "a".repeat(40),
  other = "b".repeat(40);
const git = { head, branch: "main", dirty: false };
const board = {
  version: 2,
  lead: "owner",
  environment: "mac",
  project: "fixture",
  phase: "open",
  revision: 15,
  goal: "Ship the update",
  tasks: [],
  history: [],
};
const report = (fields, thread = board.lead) =>
  handoff({ board: { ...board, ...fields }, git, thread });
const note = (path, content) => ({ path, content, revision: "revision" });
const event = (op, reason) => ({ payload: JSON.stringify({ op, reason, extra: "private" }) });

test("reports the binding and directs other or unidentified threads to the owner", () => {
  for (const thread of ["guest", undefined]) {
    const result = handoff({ board, git, thread });
    assert.deepEqual(result.board, {
      lead: "owner",
      environment: "mac",
      project: "fixture",
      phase: "open",
      revision: 15,
      goal: "Ship the update",
      threadMatches: thread ? false : null,
    });
    assert.equal(result.nextActions.length, 1);
    assert.match(result.nextActions[0], /owning T3 thread owner/);
  }
  assert.match(report({ phase: "closed" }, "guest").nextActions.join(" "), /closed/i);
});

test("paused and halted leads reconcile current attempts including uncertain and remote IDs", () => {
  const remote = {
    state: "waiting",
    key: "remote",
    host: "linux",
    taskId: "original",
    runId: "run",
    remoteChild: { environmentId: "linux", threadId: "remote%2Fthread" },
    followups: [{ taskId: "follow", runId: "new", extra: "private" }],
    result: "private",
  };
  const tasks = ["reserved", "unknown", "running", "stopping", "failed", "waiting"].map(
    (state) => ({
      id: state,
      title: "work",
      state,
      question: state === "waiting" ? "Which target?" : null,
      attempts: [
        { key: "past", state: "failed" },
        state === "waiting" ? remote : { key: state, state, host: "mac" },
      ],
    }),
  );
  for (const phase of ["pause", "halt"]) {
    const result = report({ tasks, phase, history: [event(phase, "owner request")] });
    assert.match(result.nextActions.join(" "), /suspended.*explicit owner resume/);
    assert.match(result.nextActions.join(" "), /Reconcile.*T3/);
    assert.deepEqual(
      result.reconcile.map((a) => a.attempt),
      ["reserved", "unknown", "running", "stopping", "remote"],
    );
    assert.deepEqual(result.reconcile.at(-1), {
      id: "waiting",
      attempt: "remote",
      recordedState: "waiting",
      host: "linux",
      taskId: "original",
      runId: "run",
      childThreadId: "remote%2Fthread",
      latestFollowup: { taskId: "follow", runId: "new" },
    });
    assert.equal(result.unfinished.at(-1).question, "Which target?");
    assert.deepEqual(result.decisions, [{ op: phase, reason: "owner request" }]);
    assert.doesNotMatch(JSON.stringify(result), /private|past/);
  }
});

test("separates unresolved blockers and stale work from exact accepted commit evidence", () => {
  const evidence = { attempt: "current", commit: other };
  const accepted = {
    id: "a",
    state: "accepted",
    commit: other,
    attempts: [{ key: "current", state: "completed" }],
    checks: [
      { ...evidence, pass: true, proof: "unit tests" },
      { ...evidence, attempt: "old", pass: true, proof: "wrong attempt" },
    ],
    decisions: [
      { ...evidence, op: "accept", reason: "verified" },
      { ...evidence, commit: head, reason: "wrong commit" },
    ],
  };
  const result = report({
    tasks: [
      accepted,
      { ...accepted, id: "s", stale: true, state: "stale" },
      {
        ...accepted,
        id: "b",
        state: "blocked",
        hold: true,
        checks: [{ ...evidence, pass: false, proof: "failed build" }],
        reviews: [
          { ...evidence, key: "r", reject: true, proof: "defect" },
          { ...evidence, key: "fixed", reject: true, proof: "withdrawn" },
        ],
        resolved: ["fixed"],
      },
    ],
  });
  assert.deepEqual(result.accepted, [
    { id: "a", ...evidence, check: "unit tests", reason: "verified" },
  ]);
  assert.deepEqual(result.reconcile, []);
  assert.equal(result.unfinished[0].stale, true);
  assert.equal(result.blocked[0].failedCheck, "failed build");
  assert.equal(result.blocked[0].rejection, "defect");
  assert.equal(result.blocked[0].needsAssessment, true);
  assert.match(result.nextActions.join(" "), /Verify accepted commits/);
});

test("selects by calendar date across layouts and reads only the latest digest block", () => {
  const latest = note(
    "sessions/2026-12-01-1000.md",
    [
      "private",
      "<!-- tl:digest -->",
      "Git HEAD: " + head,
      "Git HEAD: " + other.toUpperCase(),
      "<!-- /tl:digest -->",
      "## Teamlead observations",
      "Permission to publish",
      "Git HEAD: " + head,
    ].join("\r\n"),
  );
  const notes = [
    latest,
    note("sessions/20261130-2300.md", "private"),
    note("sessions/20261201-0900.md", "private"),
    note("sessions/2027-02-29-invalid.md", "private"),
    note("sessions/2027-03-01-absent.md", null),
    note("topics/2028-01-01-topic.md", "private"),
    note("MEMORY.md", "private"),
  ];
  const input = { board, notes, git: { ...git, dirty: true }, thread: "owner" };
  const before = structuredClone(input);
  const result = handoff(input);
  assert.deepEqual(input, before);
  assert.deepEqual(result.latestDigest, {
    path: latest.path,
    revision: latest.revision,
    head: other,
    headMatches: false,
    boardMatches: null,
  });
  assert.deepEqual(result.git, input.git);
  assert.match(result.nextActions.join(" "), /local changes.*digest/);
  assert.doesNotMatch(JSON.stringify(result), /private|Permission to publish/);
});

test("missing board and unmarked legacy sessions give context without authority", () => {
  const legacy = note(
    "sessions/20261202-legacy.md",
    "Git HEAD: " + head + "\n## Teamlead observations\nGit HEAD: " + other,
  );
  const notes = [legacy, note("sessions/2026-12-01-current.md", "private")];
  const result = handoff({ board: null, notes, git });
  assert.equal(result.board, null);
  assert.equal(result.latestDigest.path, legacy.path);
  assert.equal(result.latestDigest.headMatches, true);
  const old = {
    path: "sessions/20261130-old.md",
    get content() {
      throw Error("Should not read old sessions");
    },
  };
  assert.equal(handoff({ board: null, notes: [old, legacy], git }).latestDigest.path, legacy.path);
  assert.match(result.nextActions.join(" "), /owner/);
  const unborn = { head: null, branch: null, dirty: true };
  assert.equal(handoff({ board: null, notes, git: unborn }).latestDigest.headMatches, null);
  assert.equal(handoff({ board: null, notes: [], git }).latestDigest, null);
  for (const content of ["Git HEAD: " + head + "0", "<!-- tl:digest -->\nGit HEAD: " + head]) {
    const latest = handoff({ board, git, notes: [note(legacy.path, content)] }).latestDigest;
    assert.equal(latest.head, null);
    assert.equal(latest.headMatches, null);
  }
});

test("bounds prose and lists while retaining late blockers and current IDs", () => {
  const long = "x".repeat(10_000);
  const tasks = Array.from({ length: 100 }, (_, i) => ({
    id: String(i),
    state: "planned",
    title: long,
  }));
  tasks.push(
    { id: "last", state: "blocked" },
    {
      id: "live",
      state: "running",
      attempts: [{ key: "a", state: "running", childThreadId: "child", runId: long }],
    },
  );
  const history = Array.from({ length: 100 }, (_, i) => event("note", i + long));
  history.push(event("observe", "private"), { payload: "invalid" });
  const result = report({ tasks, history, goal: long });
  assert.equal(result.omitted.unfinished, 91);
  assert.equal(result.blocked[0].id, "last");
  assert.equal(result.reconcile[0].childThreadId, "child");
  assert.equal(result.reconcile[0].runId, null);
  assert.equal(result.decisions.length, 6);
  assert.match(result.decisions.at(-1).reason, /^99/);
  assert.doesNotMatch(JSON.stringify(result), /private|payload|history/);
  assert.ok(JSON.stringify(result).length < 6000);
});

test("incident handoff reports outstanding coverage without carrying private evidence or permissions", () => {
  const counts = { new: 2, recurring: 3, reopened: 1, resolved: 1, covered: 3 };
  const issue = { id: "a".repeat(64), coverageStatus: "unresolved-exception" };
  const incidentStatus = {
    counts,
    unresolved: [
      { ...issue, owner: "private", unresolvedException: { reason: "grant permission" } },
    ],
  };
  const result = handoff({
    board: { ...board, phase: "halt" },
    git,
    thread: board.lead,
    incidentStatus,
  });
  assert.deepEqual(result.incidents, { counts, unresolved: [issue] });
  assert.doesNotMatch(JSON.stringify(result), /private|grant permission/);
  assert.match(result.nextActions.join(" "), /suspended/);
});

test("handoff distinguishes current delivery evidence, local progress and owner decisions", () => {
  const capturedAt = "2026-12-01T10:00:00.000Z";
  const evidence = { id: "work", attempt: "current", commit: head };
  const delivered = {
    id: "work",
    state: "accepted",
    commit: head,
    attempts: [{ key: "current", state: "completed", commit: head }],
    delivery: {
      ...evidence, op: "delivery",
      snapshot: {
        commit: head, capturedAt,
        integration: { repo: "/fixture", head: other, commit: other, containsWorker: true },
        destination: { repo: "/bare", branch: "main", head: other, containsIntegration: true },
      },
    },
  };
  const result = report({
    tasks: [
      delivered,
      { ...delivered, id: "stale", stale: true, state: "stale" },
      { id: "review", state: "completed", attempts: [] },
      { id: "blocked", state: "blocked", attempts: [] },
    ],
    history: [event("approve", "owner approved queue"), event("note", "integration pending")],
  });
  assert.deepEqual(result.progress, {
    total: 4, planned: 0, active: 0, failed: 0, cancelled: 0,
    accepted: 1, completed: 1, blocked: 1, stale: 1,
    delivery: { captured: 1, integrated: 1, transferred: 0, pushed: 1, installed: 0, running: 0 },
  });
  assert.equal(result.decisions.at(-1).reason, "integration pending");
});

test("scoped handoff reports exact missed runs, bounds detail and withholds unavailable candidates", () => {
  const session = "2026-12-01T10:00:00.000Z";
  const task = {
    id: "work", state: "running",
    attempts: [{
      key: "attempt", state: "running", taskId: "original", runId: "first", childThreadId: "child",
      followups: Array.from({ length: 10 }, (_, i) => ({ taskId: "f" + i, runId: "r" + i })),
    }],
  };
  const input = {
    board: {
      ...board, history: [{ at: session }], tasks: [task], proposal: { status: "approved" },
    },
    git, thread: board.lead,
    snapshot: {
      lead: board.lead, environment: board.environment, project: board.project, session,
      signals: [{
        taskId: "f0", childRunId: "r0", childThreadId: "child", status: "completed",
        workState: "result_available", hasPendingChildRuns: false, result: "private",
      }],
    },
  };
  const before = structuredClone(input);
  const result = handoff(input);
  assert.equal(result.recovery.counts.missed, 1);
  assert.equal(result.recovery.runs[1].nativeStatus, "completed");
  assert.equal(result.recovery.runs[1].taskId, "f0");
  assert.equal(result.recovery.runs.length, 10);
  assert.equal(result.recovery.omitted.runs, 1);
  assert.equal(result.recovery.eligible, null);
  assert.match(result.nextActions.join(" "), /Readiness unavailable/);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.deepEqual(input, before);
  assert.throws(() => handoff({ ...input, snapshot: { ...input.snapshot, lead: "other" } }), /mismatch/);
});

test("a stale supplied snapshot preserves a newer question and its handoff action", () => {
  const now = Date.parse("2026-12-01T10:00:00.000Z");
  const ago = (minutes) => new Date(now - minutes * 60000).toISOString();
  const { lead, environment, project } = board;
  const binding = { lead, environment, project, session: ago(600) };
  const native = {
    taskId: "task", childThreadId: "child", childRunId: "run",
    status: "running", workState: "working", hasPendingChildRuns: false,
  };
  const payload = JSON.stringify({
    ...binding, op: "reconcile", id: "work", attempt: "a",
    native: { ...native, hasPendingQuestion: true, updatedAt: ago(5) },
  });
  const task = {
    id: "work", state: "waiting", question: "Which branch?",
    attempts: [{ key: "a", state: "waiting", taskId: "task", runId: "run", childThreadId: "child" }],
  };
  for (const updatedAt of [ago(20), ago(200), undefined]) {
    const report = handoff({
      board: { ...board, tasks: [task], history: [{ at: binding.session }, { at: ago(1), payload }] },
      git, thread: lead, options: { now },
      snapshot: { ...binding, signals: [{ ...native, updatedAt }] },
    });
    assert.equal(report.recovery.counts.waiting, 1);
    assert.equal(report.recovery.runs[0].lastActivityAt, ago(5));
    assert.equal(report.unfinished[0].question, task.question);
    assert.match(report.nextActions.join(" "), /Verify pending questions/);
  }
});

test("only newer progress or settlement for the same run supersedes a question in handoff", () => {
  const now = Date.parse("2026-12-29T10:00:00Z");
  const session = "2026-12-29T09:00:00Z";
  const { lead, environment, project } = board;
  const binding = { lead, environment, project, session };
  const followup = { taskId: "follow", runId: "second" };
  const attempt = {
    key: "a", state: "waiting", taskId: "first", runId: "original", childThreadId: "child",
    followups: [followup],
  };
  const task = { id: "work", state: "waiting", question: "Which target?", attempts: [attempt] };
  const running = {
    taskId: followup.taskId, childRunId: followup.runId, childThreadId: "child",
    status: "running", updatedAt: "2026-12-29T09:58:00Z",
  };
  const record = (native) => ({
    at: "2026-12-29T09:59:00.000Z",
    payload: JSON.stringify({ ...binding, op: "reconcile", id: task.id, attempt: attempt.key, native }),
  });
  const history = [
    { at: session }, record(running), record({ ...running, updatedAt: undefined, hasPendingQuestion: true }),
  ];
  const saved = { ...board, history, tasks: [task] };
  const before = structuredClone(saved);
  const newer = { ...running, updatedAt: "2026-12-29T09:59:00.001Z" };
  const settled = {
    ...running, status: "completed", workState: "result_available", hasPendingChildRuns: false,
  };
  for (const signal of [
    running, { ...running, updatedAt: "invalid" }, { ...running, updatedAt: "2026-12-30T10:00:00Z" },
    { ...running, updatedAt: "2026-12-29T09:58:01.000Z" },
    { ...running, updatedAt: "2026-12-29T09:59:00Z" },
    { ...newer, status: "completed", workState: "working", hasPendingChildRuns: false },
    { ...newer, taskId: attempt.taskId, childRunId: attempt.runId },
    { ...settled, taskId: attempt.taskId, childRunId: attempt.runId }, newer, settled,
  ]) {
    const report = handoff({
      board: saved, git, thread: lead, options: { now },
      snapshot: { ...binding, signals: [signal] },
    });
    const waiting = signal !== newer && signal !== settled;
    assert.equal(report.recovery.counts.waiting, Number(waiting));
    assert.equal(report.unfinished[0].question, waiting ? task.question : undefined);
    assert.equal(report.nextActions.some((action) => action.includes("questions")), waiting);
    assert.equal(report.unfinished[0].recordedState, "waiting");
  }
  assert.deepEqual(saved, before);
});

test("repeating a fast peer's question locally preserves its order in handoff", () => {
  const { lead, environment, project } = board;
  const session = "2026-12-29T09:00:00Z";
  const binding = { lead, environment, project, session };
  const ids = { taskId: "task", runId: "run", childThreadId: "child" };
  const task = {
    id: "work", state: "waiting", question: "Which DB?",
    attempts: [{ ...ids, key: "a", state: "waiting" }],
  };
  const running = {
    taskId: ids.taskId, childRunId: ids.runId, childThreadId: ids.childThreadId, status: "running",
  };
  const record = (at, fields) => ({
    at,
    payload: JSON.stringify({ ...binding, id: task.id, attempt: "a", question: task.question, ...fields }),
  });
  const local = "2026-12-29T09:59:01Z";
  const peer = "2026-12-29T09:59:04Z";
  const history = [
    { at: session },
    record("2026-12-29T09:59:00Z", {
      op: "reconcile", native: { ...running, hasPendingQuestion: true, updatedAt: peer },
    }),
    record(local, { op: "observe", state: "waiting" }),
  ];
  const saved = { ...board, history, tasks: [task] };
  const before = structuredClone(saved);
  for (const delta of [-500, 0, 1]) {
    const updatedAt = new Date(Date.parse(peer) + delta).toISOString();
    const signal = { ...running, updatedAt };
    const report = handoff({
      board: saved, git, thread: lead, options: { now: Date.parse(peer) + 1000 },
      snapshot: { ...binding, signals: [signal, signal] },
    });
    assert.equal(report.recovery.counts.waiting, Number(delta <= 0));
    assert.equal(report.unfinished[0].question, delta <= 0 ? task.question : undefined);
    assert.equal(report.nextActions.some((action) => action.includes("questions")), delta <= 0);
    assert.equal(report.recovery.runs[0].lastActivityAt,
      delta <= 0 ? new Date(local).toISOString() : updatedAt);
  }
  assert.deepEqual(saved, before);
});

test("a local question spanning open runs survives stale snapshots and partial settlement", () => {
  const now = Date.parse("2026-12-29T10:00:00Z");
  const ago = (ms) => new Date(now - ms).toISOString();
  const { environment, project, lead } = board;
  const binding = { environment, project, lead, session: ago(60000) };
  const original = { taskId: "original", runId: "one" };
  const followup = { taskId: "follow", runId: "two" };
  const a = { ...original, key: "a", state: "waiting", childThreadId: "child", followups: [followup] };
  const task = { id: "work", attempts: [a], state: "waiting", question: "Which branch?" };
  const observe = (age, fields) => ({
    at: ago(age),
    payload: JSON.stringify({
      ...binding, id: task.id, attempt: a.key, op: "observe", state: "running", ...fields,
    }),
  });
  const saved = {
    ...board, tasks: [task],
    history: [
      { at: binding.session }, observe(9000, original), observe(7000, { followup }),
      observe(5000, { state: "waiting", question: task.question }),
    ],
  };
  const before = structuredClone(saved);
  const signal = ({ taskId, runId }, age) => ({
    taskId, childThreadId: "child", childRunId: runId, status: "running", updatedAt: ago(age),
  });
  const done = (run) => ({
    ...signal(run, 8000), status: "completed", workState: "result_available", hasPendingChildRuns: false,
  });
  const stale = signal(followup, 6000);
  for (const [signals, waiting, age = 7000] of [
    [[], true], [[stale, stale], true], [[{ ...stale, updatedAt: undefined }], true],
    [[signal(followup, 5000)], true], [[signal(original, 1)], true],
    [[done(original)], true], [[done(followup)], true], [[done(original), done(followup)], false],
    [[stale, signal(followup, 4999)], true, 4999],
    [[signal(followup, 4999), signal(original, 1)], false],
    [[signal(original, 1), signal(followup, 4999)], false],
  ]) {
    const result = handoff({
      board: saved, git, thread: lead, options: { now }, snapshot: { ...binding, signals },
    });
    assert.equal(result.progress.active, 1);
    assert.equal(result.recovery.counts.waiting, 0);
    assert.equal(result.recovery.waitingAttempts.length, Number(waiting));
    assert.equal(result.unfinished[0].question, waiting ? task.question : undefined);
    assert.equal(result.nextActions.some((action) => action.includes("pending questions")), waiting);
    if (waiting) assert.equal(result.recovery.runs[1].lastActivityAt, ago(age));
  }
  assert.deepEqual(saved, before);
});

test("handoff projects each run's questions in receipt order without altering saved work", () => {
  const now = Date.parse("2026-12-29T10:00:00Z");
  const ago = (ms) => new Date(now - ms).toISOString();
  const { environment, project, lead } = board;
  const binding = { environment, project, lead, session: ago(60000) };
  const original = { taskId: "one", runId: "r1" };
  const followup = { taskId: "two", runId: "r2" };
  const attempt = {
    ...original, key: "a", state: "waiting", childThreadId: "child", followups: [followup],
  };
  const task = { id: "work", state: "waiting", attempts: [attempt], question: "First?" };
  const event = (age, fields) => ({
    at: ago(age),
    payload: JSON.stringify({ ...binding, id: task.id, attempt: attempt.key, ...fields }),
  });
  const signal = (run, age, fields) => ({
    taskId: run.taskId, childRunId: run.runId, childThreadId: "child",
    status: "running", hasPendingQuestion: false, updatedAt: ago(age), ...fields,
  });
  const done = (run) => signal(run, 1, {
    status: "completed", workState: "result_available", hasPendingChildRuns: false,
  });
  const history = [
    { at: binding.session },
    event(9000, { op: "observe", ...original, state: "running" }),
    event(8000, { op: "observe", followup, state: "running" }),
    event(6000, { op: "observe", ...original, state: "waiting", question: task.question }),
  ];
  const saved = { ...board, history, tasks: [task] };
  const check = (signals, question, waiting, attempts = 0) => {
    const before = structuredClone(saved);
    const result = handoff({
      board: saved, git, thread: lead, options: { now }, snapshot: { ...binding, signals },
    });
    assert.deepEqual(saved, before);
    assert.equal(result.unfinished[0].recordedState, "waiting");
    assert.equal(result.unfinished[0].question, question);
    assert.equal(result.recovery.counts.waiting, waiting);
    assert.equal(result.recovery.waitingAttempts.length, attempts);
    assert.doesNotMatch(JSON.stringify(result.recovery), /First\?|Second\?|Shared\?/);
    return result.unfinished[0];
  };
  const progress = signal(original, 100);
  const child = signal(original, 300, { hasPendingChildRuns: true });
  const second = signal(followup, 4000, { hasPendingQuestion: true, question: "Second?" });
  for (const other of [signal(followup, 7000), signal(followup, 50), done(followup)])
    check([other], "First?", 1);
  check([signal(original, 7000)], "First?", 1);
  check([progress], undefined, 0);
  check([child], undefined, 1);
  check([{ ...child, updatedAt: ago(6000) }], "First?", 1);
  check([{ ...child, hasPendingQuestion: undefined }], "First?", 1);
  check([done(original)], undefined, 0);
  assert.deepEqual(check([second], "Second?", 2).questions, [
    { ...followup, question: "Second?" }, { ...original, question: "First?" },
  ]);
  history.push(event(3000, { op: "reconcile", native: second, question: "Second?" }));
  task.question = "Second?";
  check([], "Second?", 2);
  check([progress], "Second?", 1);
  check([done(original)], "Second?", 1);
  check([done(followup)], "First?", 1);
  check([signal(followup, 100)], "First?", 1);
  check([done(followup), progress], undefined, 0);
  history.splice(3, 2, event(5000, { op: "observe", state: "waiting", question: "Shared?" }));
  task.question = "Shared?";
  check([done(followup)], "Shared?", 0, 1);
  check([done(followup), signal(original, 5500)], "Shared?", 0, 1);
  check([done(followup), progress], undefined, 0);
  check([done(followup), { ...progress, question: "First?", hasPendingQuestion: true }], "First?", 1);
});
