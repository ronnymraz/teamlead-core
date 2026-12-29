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
