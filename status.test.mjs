// Tests and shared fixtures for the status contract.
//   node --test status.test.mjs        run the tests
//   node status.test.mjs --fixtures    print deterministic synthetic fixtures as JSON
// Fixture shape: { schema, version, fixtures: { name: { board, request, snapshot, summary,
// transitions } } }. snapshot equals statusSnapshot(board, request) exactly.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import * as controls from "./teamlead-v2/controls.mjs";
import { handoff } from "./teamlead-v2/handoff.mjs";
import { integrationStatus } from "./teamlead-v2/integration.mjs";
import { apply, start } from "./teamlead-v2/policy.mjs";
import { compactBoard } from "./teamlead-v2/retention.mjs";
import { readiness } from "./teamlead-v2/scheduling.mjs";
import {
  STATUS_SCHEMA,
  STATUS_VERSION,
  formatReport,
  formatStatus,
  formatTransitions,
  parseStatusRequest,
  statusSnapshot,
} from "./teamlead-v2/status.mjs";

const bind = { environment: "mac", project: "fixture", lead: "lead-thread" };
const base = "a".repeat(40);
const result = "b".repeat(40);
const fixed = "c".repeat(40);
const now = "2030-01-01T01:00:00.000Z";
// Newer cores record structured review evidence. The same tests run on both.
const structured = existsSync(new URL("./teamlead-v2/review-policy.mjs", import.meta.url));
// Newer cores keep the questions of a live attempt apart from its state.
const recovering = typeof controls.recoveryView === "function";
// Planted in every free-form field. None of it may reach a snapshot or its text.
const secret = "PRIVATE sk-abcdefghijklmnop /Users/someone/repo owner@example.com";
const targets = {
  codex: { providerInstanceId: "codex", model: "sol", options: { effort: "high" } },
  claude: { providerInstanceId: "claude", model: "opus", options: {} },
};
const catalog = {
  providers: [
    {
      providerInstanceId: "codex",
      driverKind: "codex",
      canRunChildTask: true,
      models: [{ id: "sol", options: [{ id: "effort", values: ["high"] }] }],
    },
    {
      providerInstanceId: "claude",
      driverKind: "claudeAgent",
      canRunChildTask: true,
      models: [{ id: "opus", options: [] }],
    },
  ],
};
const work = (id, extra = {}) => ({
  id,
  title: secret,
  role: "implementation",
  scope: secret,
  checks: secret,
  base,
  repository: "/Users/someone/repo",
  branch: "private/branch",
  target: targets.codex,
  why: secret,
  ...extra,
});
const review = (id, dep) => work(id, { role: "review", deps: [dep], target: targets.claude });

// Real policy events with a fixed clock, so fixtures are identical on every run.
function team({ minute = 0, ...options } = {}) {
  // Preserve the published historical status fixtures.
  const s = start({ ...bind, goal: secret, limit: 2, ...options });
  // Replay the original pre-upgrade policy contract.
  delete s.runProtocol;
  s.cap = options.cap ?? 10;
  delete s.evaluationPolicy;
  const send = (op, fields = {}, resources = {}) => {
    const rev = s.revision;
    apply(
      s,
      {
        ...bind,
        key: "e" + rev,
        rev,
        op,
        ...(rev && { session: s.history[0].at }),
        ...fields,
      },
      { catalog, verifyBase() {}, ...resources },
    );
    s.history.at(-1).at = new Date(Date.UTC(2030, 0, 1, 0, minute, rev)).toISOString();
  };
  const last = (id) => s.tasks.find((t) => t.id === id).attempts.at(-1);
  const plan = (...tasks) => {
    send("propose", { tasks });
    send("approve", { proposal: s.proposal.key, reason: secret });
  };
  const reserve = (id, strategy = secret + id) =>
    send("reserve", {
      id,
      proposal: s.proposal.key,
      ...(last(id) && { attempt: last(id).key }),
      target: s.tasks.find((t) => t.id === id).assignment.target,
      base,
      strategy,
      why: secret,
    });
  const launch = (id) =>
    send("launch", { id, attempt: last(id).key, proposal: s.proposal.key });
  const observe = (id, state, extra = {}) =>
    send("observe", {
      id,
      attempt: last(id).key,
      state,
      clientRequestId: last(id).clientRequestId,
      taskId: "native-task-" + id,
      childThreadId: "native-thread-" + id,
      ...extra,
    });
  const finish = (id, commit = result, status = "completed", suffix = "") =>
    send("reconcile", {
      id,
      attempt: last(id).key,
      source: "wake",
      clientRequestId: last(id).clientRequestId,
      executedModel: last(id).target.model,
      actualOptions: [{ id: "effort", value: "high" }],
      native: {
        taskId: "native-task-" + id + suffix,
        childThreadId: "native-thread-" + id + suffix,
        status,
        workState: "result_available",
        hasPendingChildRuns: false,
      },
      ...(status === "completed" && { commit, result: secret }),
    });
  const run = (id, commit) => {
    reserve(id);
    launch(id);
    finish(id, commit);
  };
  const on = (id, op, extra) =>
    send(op, { id, attempt: last(id).key, commit: last(id).commit, proof: secret, ...extra });
  send("init", { goal: secret });
  return { s, send, last, plan, reserve, launch, observe, finish, run, on };
}

function verdict(attempt, findings = [], observations = []) {
  const items = findings.map((id) => ({
    id, disposition: "blocker", actor: "lead", entryPoint: "cli", source: "board",
    impact: "A pending question disappears", control: "One run retains the question",
    expected: "question", observed: "empty", steps: ["Read a handoff with two open runs"],
    evidence: ["probe"], runs: 1, failures: 1, method: "controlled",
  }));
  for (const id of observations) items.push({ id, disposition: "observation", reason: secret });
  return {
    reviewer: attempt.childThreadId,
    reviewerAttempt: attempt.key,
    reject: findings.length !== 0,
    findings,
    reviewEvidence: { version: 1, verdict: findings.length ? "block" : "approve", items, checksNotRun: [] },
  };
}

const correction = (baseline, findings) => ({
  priorities: findings.map((id) => ({
    id, exposure: "conditional", severity: "material", recovery: "difficult",
    benefit: "substantial", approach: "distinct",
    reason: "A user can miss an open question if only the latest run is checked.",
  })),
  baseline, findings, cause: "Only the last run was examined", remedy: "Inspect each open run",
  reproduction: "The first question disappeared with two runs", control: "A single run retains it",
});

function inspected(t, id = "build", reviewer = "review") {
  t.on(id, "check", { pass: true });
  t.on(id, "accept", { reason: secret });
  t.run(reviewer, t.last(id).commit);
  return t.last(reviewer);
}

// A verdict of the independent reviewer in the form that this core takes.
function judgement(attempt, ...findings) {
  const items = findings.map((id) => ({
    id,
    disposition: "blocker",
    ...{ actor: "lead", entryPoint: "cli", source: "board", impact: secret, control: "other" },
    ...{ expected: "one", observed: "two", steps: ["run it"], evidence: ["probe"] },
    ...{ runs: 1, failures: 1, method: "controlled" },
  }));
  const verdict = findings.length ? "block" : "approve";
  return {
    reviewer: attempt.childThreadId,
    reviewerAttempt: attempt.key,
    reject: findings.length > 0,
    findings,
    ...(structured && { reviewEvidence: { version: 1, verdict, items, checksNotRun: [] } }),
  };
}

// Turns the last review into the record that a core without structured evidence wrote.
function unstructured(s, fields = {}) {
  const last = s.history.at(-1);
  const { reviewEvidence, ...event } = { ...JSON.parse(last.payload), ...fields };
  last.payload = JSON.stringify(event);
  s.tasks[0].reviews.splice(-1, 1, event);
  return s;
}

// Saves the last reply the way a core that ignored source dates did, which is as the answer to
// any open question. On such a core this changes nothing.
function answeredBefore(s) {
  const [t] = s.tasks;
  t.state = t.attempts.at(-1).state = "running";
  t.question = null;
  return s;
}

function scenarios() {
  const out = {};
  const add = (name, board, request = {}) => (out[name] = { board, request: { now, ...request } });

  const proposed = team();
  proposed.send("propose", { tasks: [work("build"), review("review", "build")] });
  add("proposed", proposed.s, { since: { session: proposed.s.history[0].at, revision: 1 } });

  add("unproposed", team().s);
  const rejected = team();
  rejected.send("propose", { tasks: [work("build")] });
  rejected.send("reject", { proposal: rejected.s.proposal.key, reason: secret });
  add("rejected", rejected.s, { since: { session: rejected.s.history[0].at, revision: 1 } });

  // The amendment replaces the approval that started "live" and queued "next".
  const amended = team();
  amended.plan(work("live"), work("next"));
  amended.reserve("live");
  amended.launch("live");
  amended.observe("live", "running");
  amended.send("propose", { tasks: [work("live"), work("next"), work("extra")] });
  add("amended", amended.s, { since: { session: amended.s.history[0].at, revision: 2 } });

  const working = team({ limit: 2, cap: 6 });
  working.plan(...["running", "question", "claimed", "reserved", "queued"].map((id) => work(id)));
  working.send("budget", { external: 1 });
  for (const id of ["running", "question", "claimed", "reserved"]) working.reserve(id);
  for (const id of ["running", "question", "claimed"]) working.launch(id);
  working.observe("running", "running", { executedModel: "terra" });
  working.observe("question", "waiting", { question: secret });
  add("working", working.s, { since: { session: working.s.history[0].at, revision: 8 } });

  const correcting = team({ limit: 1 });
  correcting.plan(work("build"), review("review", "build"));
  correcting.send("permission", { limit: 3, reason: secret });
  correcting.run("build");
  correcting.on("build", "review", verdict(inspected(correcting), ["missing-question"]));
  add("blocked", structuredClone(correcting.s));
  correcting.on("build", "change", { commit: fixed, correction: correction(result, ["missing-question"]) });
  correcting.on("build", "check", { pass: false });
  add("correction-limit", structuredClone(correcting.s));
  correcting.send("extend", {
    targets: [{ id: "build", attempt: correcting.last("build").key }],
    rounds: 2,
    reason: secret,
  });
  add("extended", correcting.s, {
    since: { session: correcting.s.history[0].at, revision: correcting.s.revision - 1 },
  });

  // More targets than one change lists, with one task still waiting for the owner.
  const many = team({ limit: 0, cap: 10 });
  const ids = Array.from({ length: 13 }, (_, i) => "t" + i);
  many.plan(...ids.map((id) => work(id)));
  many.send("permission", { limit: "unlimited", reason: secret });
  for (const id of ids) {
    many.run(id);
    many.on(id, "check", { pass: false });
  }
  many.send("extend", {
    targets: ids.slice(1).map((id) => ({ id, attempt: many.last(id).key })),
    rounds: "unlimited",
    reason: secret,
  });
  add("extended-many", many.s, {
    since: { session: many.s.history[0].at, revision: many.s.revision - 1 },
  });

  const delivered = team();
  delivered.plan(work("build"), review("review", "build"));
  delivered.run("build");
  delivered.on("build", "check", { pass: true });
  delivered.on("build", "accept", { reason: secret });
  delivered.run("review");
  delivered.on("build", "review", verdict(delivered.last("review")));
  add("landing", structuredClone(delivered.s));
  const git = { repo: "/Users/someone/repo", branch: "private/branch", head: fixed, clean: true };
  delivered.send(
    "delivery",
    { id: "build", attempt: delivered.last("build").key, commit: result },
    {
      captureDelivery: () => ({
        capturedAt: "2030-01-01T00:30:00.000Z",
        commit: result,
        worker: null,
        integration: { ...git, commit: fixed, filesChanged: 0, containsWorker: true },
        destination: null,
      }),
    },
  );
  add("delivered", delivered.s, {
    since: { session: delivered.s.history[0].at, revision: 3 },
    changeLimit: 4,
  });

  const paused = team();
  paused.plan(work("build"));
  paused.send("pause", { reason: secret });
  add("paused", paused.s);

  const halted = team();
  halted.plan(...["requested", "receipt", "failed", "needed", "unlaunched"].map((id) => work(id)));
  for (const id of ["requested", "receipt", "failed", "needed", "unlaunched"]) halted.reserve(id);
  for (const id of ["requested", "receipt", "failed", "needed"]) {
    halted.launch(id);
    halted.observe(id, "running");
  }
  halted.send("halt", { reason: secret });
  for (const [id, status] of [
    ["requested"],
    ["receipt", "acknowledged"],
    ["failed", "failed"],
  ]) {
    const cancel = { id, attempt: halted.last(id).key, taskId: "native-task-" + id };
    halted.send("cancel", { ...cancel, status: "requested" });
    if (status)
      halted.send("cancel", {
        ...cancel,
        status,
        request: "e" + (halted.s.revision - 1),
        reason: secret,
      });
  }
  add("halted", halted.s);

  // A failed task that the current approved proposal leaves out, beside one it keeps.
  const excluded = team();
  excluded.plan(work("dropped"), work("kept"));
  for (const id of ["dropped", "kept"]) {
    excluded.reserve(id);
    excluded.launch(id);
    excluded.finish(id, result, "failed");
  }
  excluded.plan(work("kept"));
  add("excluded", excluded.s);

  // Two failures still allow another attempt. A third in a row does not.
  const exhausted = team();
  exhausted.plan(work("build"));
  for (const n of [1, 2, 3]) {
    exhausted.reserve("build", "strategy " + n);
    exhausted.launch("build");
    exhausted.finish("build", result, "failed", n);
    if (n === 2) add("retryable", structuredClone(exhausted.s));
  }
  add("exhausted", exhausted.s);

  // Observations do not count toward a mandatory assessment. Four confirmed blockers do.
  const advised = team();
  advised.plan(work("build"), review("review", "build"));
  advised.run("build");
  const attempt = inspected(advised);
  const findings = ["one", "two", "three", "four"];
  advised.on("build", "review", { ...verdict(attempt, [], findings), proof: "observations" });
  advised.on("build", "review", { ...verdict(attempt, findings.slice(0, 3)), proof: "first probe" });
  advised.on("build", "review", { ...verdict(attempt, findings.slice(3)), proof: "second probe" });
  add("assessment", advised.s, {
    since: { session: advised.s.history[0].at, revision: advised.s.revision - 3 },
  });

  // The newer run completes first and the original run fails last.
  const reordered = team();
  reordered.plan(work("build"));
  reordered.reserve("build");
  reordered.launch("build");
  reordered.observe("build", "running");
  const next = { taskId: "native-next", childRunId: "native-run" };
  reordered.observe("build", "running", {
    followup: { taskId: next.taskId, runId: next.childRunId },
  });
  for (const [native, status] of [
    [next, "completed"],
    [{ taskId: "native-task-build" }, "failed"],
  ])
    reordered.send("reconcile", {
      id: "build",
      attempt: reordered.last("build").key,
      source: "wake",
      native: {
        childThreadId: "native-thread-build",
        workState: "result_available",
        hasPendingChildRuns: false,
        status,
        ...native,
      },
      commit: result,
      result: secret,
    });
  add("reordered", reordered.s, {
    since: { session: reordered.s.history[0].at, revision: reordered.s.revision - 2 },
  });

  // The follow-up asks after contact with the original run was lost.
  const pair = () => {
    const t = team();
    t.plan(work("build"));
    t.reserve("build");
    t.launch("build");
    t.observe("build", "running");
    t.observe("build", "running", { followup: { taskId: "native-next", runId: "native-run" } });
    const at = { id: "build", attempt: t.last("build").key };
    const local = (state, extra) => t.send("observe", { ...at, state, ...extra });
    const ask = (updatedAt, signal, question = { question: secret }) =>
      t.send("reconcile", {
        ...at,
        source: "reply",
        ...question,
        native: {
          taskId: "native-next",
          childRunId: "native-run",
          childThreadId: "native-thread-build",
          status: "running",
          hasPendingQuestion: true,
          hasPendingChildRuns: false,
          updatedAt,
          ...signal,
        },
      });
    return { ...t, local, ask };
  };
  const recent = (s, n) => ({ since: { session: s.history[0].at, revision: s.revision - n } });
  const uncertain = pair();
  uncertain.local("unknown");
  uncertain.ask();
  add("uncertain", uncertain.s, recent(uncertain.s, 1));

  // The same question arrives again after it was answered, dated before it was recorded.
  const answered = pair();
  const { at: early } = answered.s.history.at(-1);
  answered.local("waiting", { question: secret });
  answered.local("running");
  answered.ask(early);
  add("answered", answered.s, recent(answered.s, 1));

  // The follow-up waits for its child runs, first without a question and then with one.
  const children = pair();
  const busy = { status: "waiting", workState: "working", hasPendingChildRuns: true };
  children.ask(undefined, { ...busy, hasPendingQuestion: false }, {});
  add("child-wait", structuredClone(children.s), recent(children.s, 1));
  children.ask(undefined, busy);
  add("child-question", children.s, recent(children.s, 1));

  // An earlier core took undated progress as the answer. Then contact is lost and comes back.
  const resumed = team();
  resumed.plan(work("build"));
  resumed.reserve("build");
  resumed.launch("build");
  resumed.observe("build", "running", { runId: "native-run" });
  const report = (native, question) =>
    resumed.send("reconcile", {
      id: "build",
      attempt: resumed.last("build").key,
      source: "reply",
      ...(question && { question }),
      native: {
        taskId: "native-task-build",
        childThreadId: "native-thread-build",
        childRunId: "native-run",
        status: "running",
        hasPendingQuestion: false,
        hasPendingChildRuns: false,
        ...native,
      },
    });
  report({ hasPendingQuestion: true }, secret);
  report({});
  answeredBefore(resumed.s);
  add("answer-recorded", structuredClone(resumed.s), recent(resumed.s, 1));
  resumed.observe("build", "unknown");
  add("contact-lost", structuredClone(resumed.s), recent(resumed.s, 1));
  report({ updatedAt: resumed.s.history.at(-1).at });
  add("contact-restored", resumed.s, recent(resumed.s, 2));

  // The approval predates structured evidence. The fourth confirmed blocker follows it.
  const upgraded = team();
  upgraded.plan(work("build"), review("review", "build"));
  upgraded.run("build");
  upgraded.on("build", "check", { pass: true });
  upgraded.on("build", "accept", { reason: secret });
  upgraded.run("review");
  for (const findings of [[], ["one", "two", "three"], ["four"]]) {
    const verdict = judgement(upgraded.last("review"), ...findings);
    upgraded.on("build", "review", { ...verdict, proof: secret + findings.length });
    if (!findings.length) unstructured(upgraded.s);
  }
  add("upgraded", upgraded.s, recent(upgraded.s, 2));

  // Only the fields an early V2 board had. Evidence lists are absent, not empty.
  const session = "2029-12-31T00:00:00.000Z";
  add("legacy", {
    ...bind,
    version: 2,
    phase: "open",
    revision: 1,
    tasks: [
      { id: "old", title: secret, state: "completed", commit: result },
      { id: "next", title: secret, state: "planned", deps: ["old", "gone"], attempts: [] },
    ],
    history: [{ key: "init", at: session, payload: JSON.stringify({ key: "init", op: "init" }) }],
  });
  const trimmed = structuredClone(working.s);
  trimmed.history = trimmed.history.slice(0, 1).concat(trimmed.history.slice(4));
  add("resync", trimmed, { since: { session: trimmed.history[0].at, revision: 2 } });
  return out;
}

function fixtures() {
  return Object.fromEntries(
    Object.entries(scenarios()).map(([name, { board, request }]) => {
      const snapshot = statusSnapshot(board, request);
      return [
        name,
        {
          board,
          request,
          snapshot,
          summary: formatStatus(snapshot),
          transitions: formatTransitions(snapshot),
        },
      ];
    }),
  );
}

if (process.argv.includes("--fixtures")) {
  console.log(
    JSON.stringify(
      { schema: STATUS_SCHEMA + ".fixtures", version: STATUS_VERSION, fixtures: fixtures() },
      null,
      2,
    ),
  );
} else tests();

function tests() {
  const all = fixtures();
  const task = (s, id) => s.tasks.items.find((t) => t.id === id);
  const cursor = (s, revision) => ({ session: s.history[0].at, revision });
  // Applies a real event to a copy, so boards change only in ways the core allows.
  const act = (board, op, fields = {}) => {
    const s = structuredClone(board);
    const rev = s.revision;
    const event = { ...bind, key: "x" + rev, rev, session: s.history[0].at, op, reason: secret };
    apply(s, { ...event, ...fields }, { catalog, verifyBase() {} });
    return s;
  };
  function prepareReviewer(s) {
    const id = "review";
    const prior = s.tasks[1].attempts.at(-1);
    const proposal = s.proposal.key;
    const attempt = "x" + s.revision;
    s = act(s, "reserve", { id, attempt: prior?.key, proposal, base, target: targets.claude,
      why: secret, strategy: "review " + s.revision });
    s = act(s, "launch", { id, attempt, proposal });
    return act(s, "reconcile", {
      id, attempt, source: "wake", clientRequestId: s.tasks[1].attempts.at(-1).clientRequestId,
      native: { taskId: attempt + "-task", childThreadId: attempt + "-thread", status: "completed",
        workState: "result_available", hasPendingChildRuns: false },
      commit: s.tasks[0].commit, result: secret,
    });
  }
  const settle = (board, id, status = "cancelled", extra = {}) => {
    const a = board.tasks.find((t) => t.id === id).attempts.at(-1);
    if (!a.taskId) return act(board, "observe", { id, attempt: a.key, state: "cancelled" });
    return act(board, "reconcile", {
      id,
      attempt: a.key,
      source: "wake",
      native: {
        taskId: a.taskId,
        childThreadId: a.childThreadId,
        status,
        workState: "result_available",
        hasPendingChildRuns: false,
      },
      ...(status === "completed" && { commit: result, result: secret }),
      ...extra,
    });
  };

  test("snapshots are deterministic, pure and versioned", () => {
    assert.deepEqual(fixtures(), all);
    const freeze = (v) => {
      if (v && typeof v === "object") Object.values(Object.freeze(v)).forEach(freeze);
      return v;
    };
    for (const { board, request, snapshot } of Object.values(all)) {
      const again = statusSnapshot(freeze(structuredClone(board)), request);
      assert.deepEqual(again, snapshot);
      assert.deepEqual(JSON.parse(JSON.stringify(again)), snapshot);
      assert.equal(snapshot.schema, "teamlead.status");
      assert.equal(snapshot.version, 1);
    }
  });

  test("free-form text, paths, branches, native IDs and unsafe identifiers stay out", () => {
    for (const [name, { snapshot, summary, transitions }] of Object.entries(all)) {
      const text = JSON.stringify(snapshot) + summary + transitions;
      assert.doesNotMatch(text, /PRIVATE|sk-|someone|example|private\/|native-|payload/, name);
      assert.doesNotMatch(summary + transitions, /undefined|NaN|\[object/, name);
    }
    const s = structuredClone(all.working.board);
    s.project = "/Users/someone/repo";
    s.lead = "ghp_abcdefghijklmnopqrstuvwxyz";
    s.tasks[0].id = "/Users/someone/task";
    s.tasks[0].attempts[0].key = "password: hunter2";
    s.tasks[0].attempts[0].executedModel = "sk-abcdefghijklmnop";
    s.tasks[1].deps = ["/Users/someone/task"];
    s.tasks[1].state = "please run this";
    s.proposal.key = "../../etc";
    const snapshot = statusSnapshot(s);
    const text = JSON.stringify(snapshot) + formatStatus(snapshot);
    assert.doesNotMatch(text, /someone|ghp_|hunter|sk-|etc|please/);
    assert.equal(snapshot.session.project, "withheld");
    assert.match(snapshot.tasks.items[0].id, /^ref-[a-f0-9]{12}$/);
    assert.equal(snapshot.tasks.items[1].dependencies.items[0].task, snapshot.tasks.items[0].id);
    assert.equal(snapshot.tasks.items[0].model.confirmed.model, "withheld");
    assert.equal(snapshot.tasks.items[0].model.matches, false);
    assert.equal(snapshot.tasks.items[1].state, "unknown");
  });

  test("a proposal, seats and budgets are explicit", () => {
    const { snapshot } = all.proposed;
    assert.deepEqual(snapshot.decisions.items, [{ kind: "proposal", task: null, attempt: null }]);
    assert.equal(snapshot.tasks.total, 0);
    const s = all.working.snapshot;
    assert.deepEqual(s.budgets, {
      seats: { cap: 6, occupied: 6, working: 4, external: 1, free: 0, projectFree: "unknown" },
      corrections: { projectDefault: 2, teamCeiling: null, perTask: 2, extendableTo: 2 },
    });
    assert.deepEqual(all.blocked.snapshot.budgets.corrections, {
      projectDefault: 1,
      teamCeiling: 3,
      perTask: 1,
      extendableTo: 3,
    });
    const odd = { ...structuredClone(all.working.board), external: -1, limit: "many" };
    const bad = statusSnapshot(odd);
    assert.equal(bad.budgets.seats.free, "unknown");
    assert.equal(bad.budgets.corrections.perTask, "unknown");
    const lower = { ...odd, limit: "unlimited", teamLimit: 1 };
    assert.equal(statusSnapshot(lower).budgets.corrections.perTask, 1);
    assert.equal(bad.tasks.items[0].corrections.remaining, "unknown");
  });

  test("scheduling needs an open phase and an approved proposal", () => {
    const expected = {
      unproposed: "approval-required",
      proposed: "approval-required",
      rejected: "approval-required",
      amended: "approval-required",
      legacy: "approval-required",
      working: "allowed",
      paused: "suspended",
      halted: "suspended",
    };
    for (const [name, scheduling] of Object.entries(expected)) {
      const { snapshot, summary } = all[name];
      assert.equal(snapshot.scheduling, scheduling, name);
      const blocked = /Scheduling blocked until the owner approves a proposal\./;
      (scheduling === "approval-required" ? assert.match : assert.doesNotMatch)(summary, blocked);
      const allowed = /Scheduling allowed by phase and approval\. Task readiness not checked\./;
      (scheduling === "allowed" ? assert.match : assert.doesNotMatch)(summary, allowed);
    }
    assert.match(all.unproposed.summary, /No proposal recorded\./);
    assert.match(all.rejected.summary, /Proposal e1 rejected\./);

    // The amendment does not affect running work, but nothing queued may start.
    const { snapshot } = all.amended;
    assert.equal(task(snapshot, "live").state, "running");
    assert.equal(task(snapshot, "live").next, "reconcile");
    assert.equal(task(snapshot, "next").next, "approval");
    assert.equal(task(all.working.snapshot, "queued").next, "dispatch");
    assert.deepEqual(snapshot.decisions.items.map((d) => d.kind), ["proposal"]);

    // The phase wins over any proposal, and approval never outlives a changed proposal.
    const phase = (value, status) => {
      const s = structuredClone(all.working.board);
      s.phase = value;
      s.proposal.status = status;
      return statusSnapshot(s).scheduling;
    };
    for (const status of ["pending", "approved", "rejected", "maybe"]) {
      assert.equal(phase("pause", status), "suspended");
      assert.equal(phase("halt", status), "suspended");
      assert.equal(phase("closed", status), "closed");
    }
    assert.equal(phase("open", "approved"), "allowed");
    assert.equal(phase("open", "maybe"), "unknown");
    for (const change of [(p) => (p.tasks[0].title = "changed"), (p) => delete p.tasks]) {
      const s = structuredClone(all.working.board);
      change(s.proposal);
      const changed = statusSnapshot(s);
      assert.equal(changed.scheduling, "unknown");
      assert.equal(changed.proposal.status, "unknown");
      assert.match(formatStatus(changed), /Scheduling unknown\./);
    }
    const older = structuredClone(all.working.board);
    delete older.proposal.digest;
    assert.equal(statusSnapshot(older).scheduling, "allowed");
  });

  test("proposal transitions separate a pending request from an owner decision", () => {
    assert.equal(
      all.proposed.transitions,
      "r2 proposal pending owner approval\n" +
        "At revision 2: scheduling approval-required; pending decisions: proposal.",
    );
    assert.equal(
      all.rejected.transitions,
      "r2 proposal pending owner approval\nr3 proposal rejected by owner\n" +
        "At revision 3: scheduling approval-required.",
    );
    assert.match(all.amended.transitions, /^r3 proposal approved by owner$/m);
    assert.match(all.amended.transitions, /^r7 proposal pending owner approval$/m);
    assert.match(all.amended.transitions, /^At revision 7: scheduling approval-required; /m);
    assert.deepEqual(
      all.amended.snapshot.changes.items.map((c) => [c.op, c.outcome, c.targets]),
      [
        ["approve", "approved", null],
        ["reserve", null, null],
        ["launch", null, null],
        ["observe", "running", null],
        ["propose", "pending", null],
      ],
    );
    // An approval followed by a pause does not read as schedulable.
    const { board } = all.paused;
    const text = formatTransitions(statusSnapshot(board, { since: cursor(board, 2) }));
    assert.match(text, /r3 proposal approved by owner\nr4 pause\nAt revision 4: scheduling suspen/);
  });

  test("an extension names its targets and the rounds they have left", () => {
    const { snapshot, transitions } = all.extended;
    const { key } = task(snapshot, "build").attempt;
    const [item] = snapshot.changes.items;
    assert.equal(item.outcome, "applied");
    assert.equal(item.value, 2);
    assert.deepEqual(item.targets, {
      total: 1,
      items: [{ task: "build", attempt: key }],
      omitted: 0,
    });
    assert.equal(task(snapshot, "build").corrections.remaining, 2);
    assert.equal(
      transitions,
      "r" + item.revision + " extend applied, remaining rounds set to 2 for build (" + key + ")",
    );

    const many = all["extended-many"];
    const [wide] = many.snapshot.changes.items;
    assert.equal(wide.value, "unlimited");
    const { total, items, omitted } = wide.targets;
    assert.deepEqual([total, items.length, omitted], [12, 10, 2]);
    assert.deepEqual(items[0], {
      task: "t1",
      attempt: task(many.snapshot, "t1").attempt.key,
    });
    assert.match(many.transitions, /set to unlimited each for t1 \(e\d+\), .* and 2 more$/m);
    assert.match(many.transitions, /pending decisions: correction-limit t0\.$/);

    const { board } = all.extended;
    const extend = (fields) => {
      const s = structuredClone(board);
      const last = s.history.at(-1);
      last.payload = JSON.stringify({ ...JSON.parse(last.payload), ...fields });
      const result = statusSnapshot(s, { since: cursor(s, s.revision - 1) });
      return { item: result.changes.items[0], text: formatTransitions(result) };
    };
    // Repeating an extension replaces the rounds. Zero is a value, not a missing one.
    const zero = extend({ rounds: 0 });
    assert.equal(zero.item.value, 0);
    assert.match(zero.text, /remaining rounds set to 0 for build/);
    const pair = extend({ targets: [{ id: "a", attempt: "e1" }, { id: "b", attempt: "e2" }] });
    assert.match(pair.text, /set to 2 each for a \(e1\), b \(e2\)$/m);
    const unsafe = extend({ targets: [{ id: "/Users/someone/task", attempt: "../../etc" }] });
    assert.match(unsafe.text, /for ref-[a-f0-9]{12} \(ref-[a-f0-9]{12}\)$/m);
    assert.doesNotMatch(JSON.stringify(unsafe), /someone|etc/);
    for (const targets of [undefined, [], "build", {}])
      assert.equal(extend({ targets }).item.targets, "unknown");
    assert.match(extend({ targets: "build" }).text, /for unknown tasks/);
    assert.deepEqual(extend({ targets: [null, { id: {}, attempt: 3 }] }).item.targets.items, [
      { task: "unknown", attempt: "unknown" },
      { task: "unknown", attempt: "unknown" },
    ]);
    assert.equal(extend({ rounds: "many" }).item.value, "unknown");
  });

  // Both routes, all three kinds of value, JSON and chat.
  const routed = (value) => {
    const s = structuredClone(all.working.board);
    Object.assign(s.tasks[0].attempts[0], {
      target: { providerInstanceId: value, model: value, options: { effort: value } },
      executedModel: value,
      actualOptions: [{ id: "effort", value }],
    });
    const snapshot = statusSnapshot(s);
    return { model: snapshot.tasks.items[0].model, summary: formatStatus(snapshot) };
  };
  const route = (value) => ({
    requested: { provider: value, model: value, options: { effort: value }, optionsOmitted: 0 },
    confirmed: { model: value, options: { effort: value }, optionsOmitted: 0 },
    matches: true,
  });

  test("path and URI shapes stay out of every route value", () => {
    for (const value of [
      "C:/Users/Synthetic/work",
      "C:\\Users\\Synthetic",
      "C:synthetic",
      "org/C:/synthetic",
      "/synthetic/work",
      "~/synthetic",
      "Users/Synthetic/work",
      "mnt/c/Users/Synthetic/work",
      "home/synthetic",
      "file:///synthetic",
      "file:/synthetic/work",
      "file:synthetic",
      "https://synthetic.test/work",
      "localhost:8080/synthetic",
      "synthetic//work",
      "./synthetic",
      "synthetic/./work",
      "synthetic/.",
      "synthetic/.hidden",
      "../synthetic",
      "synthetic/../work",
      "synthetic/..",
      "synthetic/",
      "synthetic/work/",
      "config/synthetic/acme.json",
      "org/synthetic/config.yaml",
      "synthetic/README.MD",
      "synthetic/server.log.1",
      "synthetic/backup.tar.gz",
      "synthetic/main.rs:12",
      "synthetic/client.pem@main",
      "synthetic/prod.env",
      ".",
      "..",
      "s".repeat(129),
    ]) {
      const { model, summary } = routed(value);
      assert.deepEqual(model, route("withheld"), value);
      assert.match(summary, /requested withheld\/withheld effort=withheld, confirmed withheld eff/);
      assert.doesNotMatch(summary, /synthetic|Synthetic/);
    }
  });

  test("valid route values are kept unchanged", () => {
    for (const value of [
      "sol",
      "claude-opus-5-6",
      "claude-opus-5-6[1m]",
      "org/model",
      "org/model:free",
      "llama3:8b",
      "openrouter/org/model:free",
      "vertex/gemini-2.5-pro@001",
      "accounts/org/models/model-v3p1",
      "us.vendor.model-20300101-v1:0",
      "bedrock/us.vendor.model-20300101-v1:0",
      "bedrock/vendor.model",
      "org/model-3.1-8B-Instruct",
      "org/model2.5",
      "org/model.v2",
      "org/model.r1",
      "z.ai/model-4.5-air:free",
    ]) {
      const { model, summary } = routed(value);
      assert.deepEqual(model, route(value));
      assert.ok(
        summary.includes(
          `requested ${value}/${value} effort=${value}, confirmed ${value} effort=${value};`,
        ),
      );
    }
  });

  test("malformed routes, options and review verdicts stay unknown", () => {
    const attempt = (fields) => {
      const s = structuredClone(all.working.board);
      Object.assign(s.tasks[0].attempts[0], fields);
      return statusSnapshot(s).tasks.items[0].model;
    };
    for (const value of [{}, [], 7, true, "", " "]) {
      const { confirmed, matches } = attempt({ executedModel: value });
      assert.deepEqual([confirmed.model, matches], ["unknown", "unknown"]);
    }
    assert.equal(attempt({ target: "sol" }).requested, "unknown");
    const duplicate = [{ id: "effort", value: "low" }, { id: "effort", value: "high" }];
    for (const value of ["high", 7, true, [null], ["high"], [{ value: "high" }], duplicate])
      assert.equal(attempt({ actualOptions: value }).confirmed.options, "unknown");
    const options = (value) => attempt({ actualOptions: value }).confirmed.options;
    assert.deepEqual(options([]), {});
    assert.deepEqual(options({ fast: false, effort: 7 }), { fast: false, effort: "unknown" });
    assert.match(Object.keys(options({ "/Users/someone": "high" }))[0], /^ref-[a-f0-9]{12}$/);

    const verdict = (fields, extra = []) => {
      const s = structuredClone(all.landing.board);
      Object.assign(s.tasks[0].reviews[0], fields);
      s.tasks[0].reviews.push(...extra);
      const last = s.history.at(-1);
      last.payload = JSON.stringify({ ...JSON.parse(last.payload), ...fields });
      const result = statusSnapshot(s, { since: cursor(s, s.revision - 1) });
      return [task(result, "build").reviews, result.changes.items[0].outcome];
    };
    assert.deepEqual([verdict({})[0].verdict, verdict({})[1]], ["verified", "verified"]);
    for (const reject of [undefined, null, "false", "yes", 0]) {
      const [reviews, outcome] = verdict({ reject });
      assert.deepEqual(
        [reviews.verdict, reviews.openObjections, outcome],
        ["unknown", "unknown", "unknown"],
      );
    }
    assert.equal(verdict({}, [null])[0].verdict, "unknown");
    // A clear rejection still blocks when another record is unreadable.
    const reject = { id: "build", key: "x", commit: result, reject: true, findings: [] };
    assert.equal(verdict({}, [null, reject])[0].verdict, "rejected");
  });

  test("requested and confirmed models and launches are separate", () => {
    const s = all.working.snapshot;
    assert.deepEqual(task(s, "running").model, {
      requested: {
        provider: "codex",
        model: "sol",
        options: { effort: "high" },
        optionsOmitted: 0,
      },
      confirmed: { model: "terra", options: "unknown", optionsOmitted: "unknown" },
      matches: false,
    });
    assert.equal(task(s, "claimed").model.confirmed.model, "unknown");
    assert.equal(task(s, "claimed").model.matches, "unknown");
    assert.equal(task(s, "queued").model.confirmed, null);
    assert.deepEqual(task(s, "claimed").attempt.launch, { sent: "recorded", confirmed: false });
    assert.deepEqual(task(s, "running").attempt.launch, { sent: "recorded", confirmed: true });
    assert.deepEqual(task(s, "reserved").attempt.launch, { sent: "not-sent", confirmed: false });
    assert.deepEqual(task(s, "claimed").blockers, ["attempt-uncertain"]);
    assert.deepEqual(
      s.controls.items.map((i) => [i.task, i.kind, i.receipt, i.confirmed]),
      [["claimed", "launch", "unknown", false]],
    );
    assert.deepEqual(s.decisions.items, [
      { kind: "question", task: "question", attempt: task(s, "question").attempt.key },
    ]);
  });

  test("rejections, used and remaining corrections and the limit", () => {
    const blocked = task(all.blocked.snapshot, "build");
    // The team ceiling is not itself authority to exceed the project default per task.
    assert.deepEqual(blocked.corrections, {
      used: 0,
      remaining: 1,
      allowance: null,
      rejections: 1,
    });
    assert.equal(blocked.reviews.verdict, "rejected");
    assert.equal(blocked.reviews.openObjections, 1);
    assert.deepEqual(blocked.blockers, ["review-rejected"]);
    assert.deepEqual(task(all.blocked.snapshot, "review").blockers, ["upstream-changed", "dependency"]);
    assert.equal(task(all.blocked.snapshot, "review").dependencies.items[0].satisfied, false);
    const limited = task(all["correction-limit"].snapshot, "build");
    assert.equal(limited.corrections.used, 1);
    assert.equal(limited.corrections.remaining, 0);
    assert.deepEqual(limited.blockers, ["check-failed", "correction-limit"]);
    assert.equal(limited.reviews.priorObjections, 1);
    assert.equal(limited.next, "limit");
    assert.equal(all["correction-limit"].snapshot.decisions.items[0].kind, "correction-limit");
  });

  test("review, evidence and delivery only claim what was verified", () => {
    const landing = all.landing.snapshot;
    assert.equal(task(landing, "build").reviews.verdict, "verified");
    assert.deepEqual(task(landing, "build").evidence, {
      commit: result,
      checks: "passed",
      accepted: true,
    });
    assert.equal(task(landing, "build").delivery.integrated, "unknown");
    assert.deepEqual(landing.decisions.items.map((d) => d.kind), ["landing"]);
    const { delivery } = task(all.delivered.snapshot, "build");
    assert.equal(delivery.integrated, "verified");
    assert.equal(delivery.integrationCommit, fixed);
    for (const k of ["pushed", "installed", "running"]) assert.equal(delivery[k], "unknown");
    assert.equal(all.delivered.snapshot.decisions.total, 0);
  });

  test("pause and halt keep requests, receipts and confirmed stops apart", () => {
    const { paused, halted } = all;
    assert.equal(paused.snapshot.scheduling, "suspended");
    assert.deepEqual(paused.snapshot.controls.suspension, { kind: "pause", stopped: null });
    assert.equal(paused.snapshot.decisions.items[0].kind, "resume");
    const s = halted.snapshot;
    assert.equal(s.status, "stopping");
    assert.deepEqual(s.controls.suspension, { kind: "halt", stopped: false });
    assert.deepEqual(
      s.controls.items.map((i) => [i.task, i.status, i.sent, i.receipt, i.confirmed]),
      [
        ["requested", "requested", "recorded", "unknown", false],
        ["receipt", "acknowledged", "recorded", "received", false],
        ["failed", "failed", "recorded", "failed", false],
        ["needed", "needed", "not-sent", null, false],
        ["unlaunched", "unidentified", "not-sent", null, false],
      ],
    );
    assert.match(halted.summary, /Stop not confirmed for 5 runs/);
    const after = statusSnapshot(settle(halted.board, "requested"));
    assert.equal(after.controls.unconfirmed, 4);
    assert.deepEqual(
      after.controls.items.filter((i) => i.confirmed).map((i) => i.task),
      ["requested"],
    );
  });

  const halt = (board, edit = () => {}) => {
    const s = structuredClone(board);
    edit(s.tasks[0].attempts?.at(-1), s.tasks[0], s);
    const snapshot = statusSnapshot(s);
    return { snapshot, text: formatStatus(snapshot) };
  };
  const unresolved = (board, edit, name) => {
    const { snapshot, text } = halt(board, edit);
    assert.equal(snapshot.status, "stopping", name);
    assert.deepEqual(snapshot.controls.suspension, { kind: "halt", stopped: false }, name);
    assert.ok(snapshot.counts.unresolved > 0, name);
    assert.match(text, /^TeamLead stopping, /);
    assert.match(text, /Stop not confirmed for \d+ run/);
    assert.doesNotMatch(text, /No outstanding work/);
    assert.ok(task(snapshot, "requested").blockers.includes("attempt-uncertain"), name);
    return snapshot;
  };
  const others = ["receipt", "failed", "needed", "unlaunched"];

  test("only a valid terminal outcome confirms a stop or cancellation", () => {
    // Everything except "requested" has really settled.
    const board = others.reduce((s, id) => settle(s, id), all.halted.board);
    assert.equal(halt(board).snapshot.status, "stopping");
    assert.equal(halt(board).snapshot.controls.unconfirmed, 1);
    for (const outcome of [
      {},
      [],
      true,
      "cancelled",
      { status: "running" },
      { status: "requested" },
      { status: "waiting", source: "wake", key: "x" },
      { status: ["cancelled"] },
      { status: "cancelled", source: "cancel", key: "x" },
      { status: "cancelled", source: "wake", key: "" },
      { status: "cancelled", source: "wake", key: " " },
      { status: "cancelled", source: "wake", key: "\t\n" },
      // The outcome of the only run would have settled the attempt too.
      { status: "cancelled", source: "wake", key: "x" },
    ]) {
      const name = JSON.stringify(outcome);
      const s = unresolved(board, (a) => (a.outcome = outcome), name);
      const item = s.controls.items.find((i) => i.task === "requested");
      assert.deepEqual([item.status, item.confirmed], ["requested", false], name);
      assert.equal(s.controls.unconfirmed, 1);
      assert.equal(s.budgets.seats.working, 1);
      const cancelled = (a, t) => {
        a.outcome = outcome;
        a.state = t.state = "completed";
      };
      const seats = unresolved(board, cancelled, name).budgets.seats;
      assert.deepEqual([seats.occupied, seats.free], ["unknown", "unknown"]);
    }
    // A blank key identifies no event, even when the recorded states agree with it.
    for (const key of ["", " ", "\t\n"])
      unresolved(board, (a, t) => {
        a.outcome = { status: "cancelled", source: "wake", key };
        a.state = t.state = "cancelled";
      });
    // Every real terminal result still confirms the stop.
    for (const status of ["cancelled", "interrupted", "completed", "failed"]) {
      const { snapshot, text } = halt(settle(board, "requested", status));
      assert.equal(snapshot.status, "stopped", status);
      assert.equal(snapshot.controls.suspension.stopped, true);
      assert.equal(snapshot.controls.unconfirmed, 0);
      assert.equal(snapshot.controls.items.find((i) => i.task === "requested").confirmed, true);
      assert.equal(snapshot.budgets.seats.occupied, 1);
      assert.match(text, /No outstanding work/);
      assert.ok(!task(snapshot, "requested").blockers.includes("attempt-uncertain"));
    }
  });

  test("missing or contradictory attempts never read as stopped", () => {
    const board = ["requested", ...others].reduce((s, id) => settle(s, id), all.halted.board);
    assert.equal(halt(board).snapshot.status, "stopped");
    const running = (t) => (t.state = "running");
    for (const [name, edit] of Object.entries({
      "no list": (a, t) => running(t) && delete t.attempts,
      "empty list": (a, t) => running(t) && (t.attempts = []),
      "unknown task state": (a, t) => {
        t.attempts = [];
        t.state = "odd";
      },
      "malformed list": (a, t) => (t.attempts = { 0: a }),
      "unreadable last attempt": (a, t) => t.attempts.push(null),
      "unreadable follow-up": (a) => (a.followups = [null]),
      "malformed follow-ups": (a) => (a.followups = "none"),
      "task still running": (a, t) => running(t),
      "earlier attempt active": (a, t) => t.attempts.unshift({ key: "old", state: "running" }),
      "unknown attempt state": (a) => (a.state = "done"),
      "missing attempt state": (a) => delete a.state,
      "different result": (a) => (a.state = "completed"),
      "missing outcome": (a) => delete a.outcome,
      "missing outcome and cancellation": (a) => {
        delete a.outcome;
        delete a.cancellation;
      },
    })) {
      const { budgets, controls } = unresolved(board, edit, name);
      assert.equal(budgets.seats.free, "unknown", name);
      assert.ok(controls.unconfirmed > 0, name);
    }
    // A lost attempt shows neither that a request was sent nor that it was not.
    const lost = unresolved(board, (a, t) => running(t) && delete t.attempts);
    assert.deepEqual(lost.controls.items[0], {
      task: "requested",
      attempt: null,
      run: 1,
      kind: "cancel",
      status: "unidentified",
      sent: "unknown",
      receipt: "unknown",
      confirmed: false,
    });
    const odd = unresolved(all.halted.board, (a) => {
      a.cancellation = {};
      a.outcome = {};
    });
    const { status, sent, receipt } = odd.controls.items[0];
    assert.deepEqual([status, sent, receipt], ["unknown", "unknown", "unknown"]);
    // While open, damaged work must be reconciled and not dispatched again.
    const open = structuredClone(all.working.board);
    delete open.tasks[0].attempts;
    const { tasks, budgets } = statusSnapshot(open);
    assert.deepEqual([tasks.items[0].next, budgets.seats.free], ["reconcile", "unknown"]);
  });

  test("follow-ups are confirmed one by one", () => {
    const t = team();
    t.plan(work("build"));
    t.reserve("build");
    t.launch("build");
    t.observe("build", "running");
    t.observe("build", "running", { followup: { taskId: "native-next", runId: "native-run" } });
    t.send("halt", { reason: secret });
    const { key: attempt } = t.last("build");
    for (const taskId of ["native-task-build", "native-next"])
      t.send("cancel", { id: "build", attempt, taskId, status: "requested" });
    const confirmed = (board) => {
      const { status, controls } = statusSnapshot(board);
      const items = controls.items.toSorted((a, b) => a.run - b.run);
      return [status, ...items.map((i) => i.confirmed)];
    };
    const first = settle(t.s, "build");
    const native = {
      taskId: "native-next",
      childThreadId: "native-thread-build",
      childRunId: "native-run",
      status: "cancelled",
      workState: "result_available",
      hasPendingChildRuns: false,
    };
    const both = settle(first, "build", "cancelled", { native });
    assert.deepEqual(confirmed(t.s), ["stopping", false, false]);
    assert.deepEqual(confirmed(first), ["stopping", true, false]);
    assert.deepEqual(confirmed(both), ["stopped", true, true]);
    for (const outcome of [{}, { status: "running" }]) {
      const s = structuredClone(first);
      s.tasks[0].attempts[0].followups[0].outcome = outcome;
      assert.deepEqual(confirmed(s), ["stopping", true, false]);
      const damaged = structuredClone(both);
      damaged.tasks[0].attempts[0].followups[0].outcome = outcome;
      assert.deepEqual(confirmed(damaged), ["stopping", true, false]);
    }
    // A bad outcome of an earlier run counts, whether or not the last run has settled.
    for (const outcome of [{}, { status: "running" }, { status: "cancelled", source: "cancel" }]) {
      const s = structuredClone(first);
      s.tasks[0].attempts[0].outcome = outcome;
      assert.deepEqual(confirmed(s), ["stopping", false, false]);
      const damaged = structuredClone(both);
      const { followups } = damaged.tasks[0].attempts[0];
      followups.unshift({ ...followups[0], outcome });
      assert.deepEqual(confirmed(damaged), ["stopping", true, false, true]);
    }
  });

  test("an early board that settled work without outcomes still reads as stopped", () => {
    const s = structuredClone(all.legacy.board);
    s.phase = "halt";
    const attempt = { key: "a", state: "completed", commit: result, taskId: "native-old" };
    s.tasks[0].attempts = [{ ...attempt, followups: [{ taskId: "native-b", runId: "native-c" }] }];
    const { status, tasks } = statusSnapshot(s);
    assert.equal(status, "stopped");
    assert.deepEqual(tasks.items[0].blockers, []);
    assert.equal(statusSnapshot({ ...all.legacy.board, phase: "halt" }).status, "stopped");
  });

  test("an old board reports missing evidence as unknown", () => {
    const s = all.legacy.snapshot;
    const old = task(s, "old");
    assert.equal(old.evidence.checks, "unknown");
    assert.equal(old.reviews.verdict, "unknown");
    assert.equal(old.reviews.total, "unknown");
    assert.equal(old.corrections.used, "unknown");
    assert.equal(old.model.requested, "unknown");
    assert.equal(old.role, "unknown");
    assert.equal(s.budgets.seats.occupied, "unknown");
    assert.deepEqual(
      task(s, "next").dependencies.items.map((d) => [d.task, d.state, d.satisfied]),
      [
        ["old", "completed", false],
        ["gone", "unknown", "unknown"],
      ],
    );
    const bare = structuredClone(all.legacy.board);
    delete bare.history;
    const unknown = statusSnapshot(bare, { now });
    assert.equal(unknown.session.startedAt, "unknown");
    assert.equal(unknown.cursor, null);
    assert.equal(unknown.freshness.ageSeconds, "unknown");
    formatStatus(unknown);
    for (const board of [null, {}, { ...bare, version: 1 }, { ...bare, tasks: undefined }])
      assert.throws(() => statusSnapshot(board), /Cannot verify TeamLead board/);
  });

  test("freshness uses the supplied clock and refuses a clock behind the board", () => {
    const { board } = all.paused;
    const at = board.history.at(-1).at;
    assert.equal(statusSnapshot(board, { now: at }).freshness.ageSeconds, 0);
    assert.equal(statusSnapshot(board).freshness.ageSeconds, "unknown");
    const early = statusSnapshot(board, { now: "2029-01-01T00:00:00.000Z" });
    assert.equal(early.freshness.ageSeconds, "unknown");
    assert.throws(() => statusSnapshot(board, { now: "yesterday" }), /ISO/);
  });

  test("changes page through every missed revision once", () => {
    const { board } = all.delivered;
    const seen = [];
    let since = cursor(board, 0);
    for (let i = 0; i < 20; i++) {
      const { changes } = statusSnapshot(board, { since, changeLimit: 4 });
      assert.ok(changes.items.length <= 4);
      // A duplicate request returns the same page and cannot advance twice.
      assert.deepEqual(statusSnapshot(board, { since, changeLimit: 4 }).changes, changes);
      seen.push(...changes.items.map((c) => c.revision));
      since = changes.next;
      if (!changes.more) break;
    }
    assert.deepEqual(
      seen,
      board.history.map((_, i) => i + 1),
    );
    const { changes } = statusSnapshot(board, { since });
    assert.deepEqual([changes.status, changes.items, changes.more], ["current", [], false]);
    assert.deepEqual(changes.next, all.delivered.snapshot.cursor);
  });

  test("changes resync when continuity cannot be proven", () => {
    const { board } = all.working;
    const reason = (s, since) => {
      const snapshot = statusSnapshot(s, { since });
      const { changes } = snapshot;
      assert.equal(changes.status, "resync");
      assert.deepEqual(changes.items, []);
      assert.deepEqual(changes.next, snapshot.cursor);
      assert.match(formatTransitions(snapshot), /Changes unavailable/);
      return changes.reason;
    };
    assert.equal(all.resync.snapshot.changes.reason, "history-unavailable");
    assert.equal(
      reason(board, { session: "2020-01-01T00:00:00.000Z", revision: 1 }),
      "session-changed",
    );
    assert.equal(reason(board, cursor(board, board.revision + 1)), "revision-ahead");
    assert.equal(
      reason(board, { ...cursor(board, 3), mark: "0".repeat(16) }),
      "history-diverged",
    );
    const damage = (edit) => {
      const s = structuredClone(board);
      edit(s.history);
      return reason(s, cursor(s, 3));
    };
    assert.equal(damage((h) => (h[5].payload = "{")), "history-unavailable");
    assert.equal(damage((h) => (h[5] = structuredClone(h[4]))), "history-unavailable");
    const long = structuredClone(all.paused.board);
    while (long.history.length < 600) {
      const rev = long.history.length;
      const event = { ...bind, key: "n" + rev, rev, op: "note" };
      long.history.push({ key: event.key, at: now, payload: JSON.stringify(event) });
    }
    long.revision = long.history.length;
    assert.equal(reason(long, cursor(long, 1)), "too-far-behind");
    assert.equal(statusSnapshot(long, { since: cursor(long, 550) }).changes.items.length, 20);
  });

  test("changes need unique keys, this binding and the applied revisions", () => {
    const { board } = all.working;
    const at = (s, revision) =>
      statusSnapshot({ ...s, revision, history: s.history.slice(0, revision) }).cursor;
    const patch = (h, i, fields) =>
      (h[i].payload = JSON.stringify({ ...JSON.parse(h[i].payload), ...fields }));
    const since = at(board, 8);
    assert.match(since.mark, /^[a-f0-9]{16}$/);
    const read = (edit, from = since) => {
      const s = structuredClone(board);
      edit(s.history);
      const snapshot = statusSnapshot(s, { since: from, changeLimit: 1 });
      assert.deepEqual(statusSnapshot(s, { since: from, changeLimit: 1 }), snapshot);
      return snapshot.changes;
    };
    const clean = read(() => {});
    assert.deepEqual([clean.status, clean.items[0].revision, clean.more], ["changes", 9, true]);
    for (const [name, edit] of Object.entries({
      "copy of the marked record": (h) => (h[8] = structuredClone(h[7])),
      "copy of an older record": (h) => (h[9] = structuredClone(h[2])),
      "copy with a corrected revision": (h) => {
        h[8] = structuredClone(h[7]);
        patch(h, 8, { rev: 8 });
      },
      "swapped records": (h) => ([h[8], h[9]] = [h[9], h[8]]),
      "swapped records after this page": (h) => ([h[11], h[12]] = [h[12], h[11]]),
      "later revision": (h) => patch(h, 8, { rev: 29 }),
      "earlier revision": (h) => patch(h, 8, { rev: 7 }),
      "missing revision": (h) => patch(h, 8, { rev: undefined }),
      "text revision": (h) => patch(h, 8, { rev: "8" }),
      "changed marked record": (h) => patch(h, 7, { rev: 3 }),
      "other lead": (h) => patch(h, 8, { lead: "other" }),
      "other project": (h) => patch(h, 8, { project: "other" }),
      "missing environment": (h) => patch(h, 8, { environment: undefined }),
      "other session": (h) => patch(h, 8, { session: now }),
    })) {
      const { status, reason, items } = read(edit);
      assert.deepEqual([status, reason, items], ["resync", "history-unavailable", []], name);
    }
    // A pause or halt may overtake progress, but only with its session and a real revision.
    const later = act(board, "halt", { rev: 2 });
    const { changes } = statusSnapshot(later, { since: at(board, 13) });
    assert.deepEqual([changes.status, changes.items[0].op], ["changes", "halt"]);
    for (const fields of [{ rev: 0 }, { rev: 14 }, { session: undefined }, { op: "note" }]) {
      const s = structuredClone(later);
      patch(s.history, 13, fields);
      assert.equal(statusSnapshot(s, { since: at(board, 13) }).changes.status, "resync");
    }
    // Compaction keeps every record, so a cursor from before it still works.
    const text = compactBoard(act(later, "note", { reason: "q".repeat(1100000) }));
    const compact = JSON.parse(text);
    assert.ok(compact.pageHash);
    const kept = statusSnapshot(compact, { since: at(board, 13) }).changes;
    assert.deepEqual(kept.items.map((i) => i.op), ["halt", "note"]);
    // A board from before stamped events has only its keys to compare.
    const old = all.legacy.board;
    assert.equal(statusSnapshot(old, { since: cursor(old, 0) }).changes.status, "changes");
  });

  test("a native question is a transition while the run is still going", () => {
    const { board } = all.working;
    const a = board.tasks[0].attempts[0];
    const ask = (s, native, extra) =>
      act(s, "reconcile", {
        id: "running",
        attempt: a.key,
        source: "reply",
        native: { taskId: a.taskId, childThreadId: a.childThreadId, ...native },
        ...extra,
      });
    const read = (s) => {
      const snapshot = statusSnapshot(s, { since: cursor(s, s.revision - 1) });
      const [{ outcome, notable, run }] = snapshot.changes.items;
      const { state, blockers } = task(snapshot, "running");
      // The outcome is always the state the board recorded. The native status is separate.
      assert.equal(outcome, state);
      return { outcome, notable, run, state, blockers, text: formatTransitions(snapshot) };
    };
    for (const status of ["queued", "starting", "running"]) {
      const asked = read(ask(board, { status, hasPendingQuestion: true }, { question: secret }));
      assert.deepEqual([asked.outcome, asked.notable, asked.state], ["waiting", true, "waiting"]);
      assert.deepEqual(asked.blockers, ["question"]);
      assert.match(asked.text, /^r14 running reconcile waiting\nAt revision 14: /);
      assert.match(asked.text, /pending decisions: question running, /);
      assert.doesNotMatch(asked.text, /PRIVATE/);
      for (const hasPendingQuestion of [false, undefined]) {
        const quiet = read(ask(board, { status, hasPendingQuestion }));
        assert.deepEqual([quiet.outcome, quiet.notable, quiet.text], ["running", false, ""]);
        assert.deepEqual(quiet.run, { number: 1, total: 1, status });
      }
      // The core ignores a legacy result until the native task itself has ended.
      const legacyRun = { threadId: a.childThreadId, runId: "native-run", status: "completed" };
      const early = read(ask(board, { status, hasPendingQuestion: false }, { legacyRun }));
      assert.deepEqual([early.outcome, early.run.status], ["running", status]);
    }
    assert.equal(read(ask(board, { status: "waiting" })).outcome, "waiting");
    const done = {
      status: "failed",
      workState: "result_available",
      hasPendingChildRuns: false,
      hasPendingQuestion: false,
    };
    assert.equal(read(ask(board, done)).outcome, "failed");

    // Whether an earlier run can still ask a question is for the core to decide. The state it
    // recorded is the reference, and the snapshot has to agree with it in every detail.
    const native = { status: "running", hasPendingQuestion: true };
    const observe = (s, state, extra) =>
      act(s, "observe", { id: "running", attempt: a.key, state, ...extra });
    const followup = { taskId: "native-next", runId: "native-run" };
    const followed = observe(board, "running", { followup });
    const earlier = ask(followed, native).tasks[0].state;
    assert.ok(["running", "waiting"].includes(earlier));
    const counts = earlier === "waiting";
    const stale = read(ask(followed, native));
    assert.deepEqual([stale.outcome, stale.notable, stale.state], [earlier, counts, earlier]);
    assert.equal(stale.blockers.includes("question"), counts);
    assert.equal(/pending decisions: question running, /.test(stale.text), counts);
    const fresh = { ...native, taskId: "native-next", childRunId: "native-run" };
    assert.deepEqual(read(ask(followed, fresh)).state, "waiting");
    assert.deepEqual(read(ask(followed, fresh)).outcome, "waiting");
    // A follow-up recorded later does not rewrite an earlier question.
    const question = ask(board, native);
    const asked = observe(question, "running", { followup });
    const { items } = statusSnapshot(asked, { since: cursor(asked, 13) }).changes;
    assert.equal(question.tasks[0].state, "waiting");
    assert.deepEqual(
      items.map((i) => [i.outcome, i.notable]),
      [
        ["waiting", true],
        [asked.tasks[0].state, false],
      ],
    );
    const stopping = read(ask(observe(board, "stopping"), native));
    assert.deepEqual([stopping.outcome, stopping.notable], ["stopping", false]);
    // An explicit wait follows the same rules as a pending question.
    const waits = { status: "waiting" };
    for (const [s, taken] of [
      [followed, counts],
      [observe(board, "stopping"), false],
    ]) {
      const other = read(ask(s, waits));
      assert.deepEqual([other.notable, other.text !== ""], [taken, taken]);
      assert.equal(other.run.status, "waiting");
      assert.equal(other.blockers.includes("question"), taken);
    }
    const real = read(ask(followed, { ...fresh, status: "waiting" }));
    assert.deepEqual([real.outcome, real.notable], ["waiting", true]);
    assert.deepEqual(real.run, { number: 2, total: 2, status: "waiting" });
    // A repeated question is announced again. Evidence for the older run is announced only
    // when the core lets that run ask.
    const waiting = ask(followed, { ...fresh, status: "waiting" });
    assert.equal(read(ask(waiting, { ...fresh, status: "waiting" })).notable, true);
    assert.deepEqual([read(ask(waiting, waits)).outcome, read(ask(waiting, waits)).notable], [
      "waiting",
      counts,
    ]);
  });

  test("a quiet signal closes a question only when the board recorded that", () => {
    const { board } = all.working;
    const { key: attempt, taskId, childThreadId } = board.tasks[0].attempts[0];
    const signal = (s, native, extra) =>
      act(s, "reconcile", {
        id: "running",
        attempt,
        source: "reply",
        native: { taskId, childThreadId, status: "running", ...native },
        ...extra,
      });
    const observe = (s, state) => act(s, "observe", { id: "running", attempt, state });
    const boards = [signal(board, { hasPendingQuestion: true }, { question: secret })];
    const next = (s) => boards.push(s);
    // Undated progress, an explicit "no question", a local answer, then a new question.
    next(signal(boards.at(-1), {}));
    next(signal(boards.at(-1), { hasPendingQuestion: false }));
    next(observe(boards.at(-1), "running"));
    next(signal(boards.at(-1), {}));
    next(signal(boards.at(-1), { status: "waiting" }));
    next(signal(boards.at(-1), { status: "queued", hasPendingQuestion: false }));
    next(settle(boards.at(-1), "running", "failed"));
    assert.deepEqual([boards[0], boards[3], boards[5], boards[7]].map((s) => s.tasks[0].state), [
      "waiting",
      "running",
      "waiting",
      "failed",
    ]);
    for (const [i, s] of boards.entries()) {
      const { state } = s.tasks[0];
      const snapshot = statusSnapshot(s);
      const asks = snapshot.decisions.items.some((d) => d.task === "running");
      assert.equal(asks, state === "waiting");
      assert.equal(/question running/.test(formatStatus(snapshot)), asks);
      // Reading the change at that revision or after any later one gives the same answer.
      const since = cursor(s, s.revision - 1);
      for (const later of boards.slice(i)) {
        const [item] = statusSnapshot(later, { since, changeLimit: 1 }).changes.items;
        assert.equal(item.outcome, state, "revision " + s.revision + " from " + later.revision);
      }
    }
  });

  const native = { hasPendingQuestion: true, hasPendingChildRuns: false };
  const reply = (s, signal, extra) => {
    const [{ id, attempts }] = s.tasks;
    const { key: attempt, childThreadId, taskId } = attempts.at(-1);
    return act(s, "reconcile", {
      id,
      attempt,
      source: "reply",
      native: { taskId, childThreadId, status: "running", ...native, ...signal },
      ...extra,
    });
  };
  const other = { taskId: "native-next", childRunId: "native-run" };
  const local = (s, state, extra) => {
    const [{ id, attempts }] = s.tasks;
    return act(s, "observe", { id, attempt: attempts.at(-1).key, state, ...extra });
  };
  // One change, read at its own revision, from a later board and from a compacted one.
  const reread = (s, later = s) => {
    const request = { since: cursor(s, s.revision - 1), changeLimit: 1 };
    const { changes } = statusSnapshot(s, request);
    assert.equal(changes.status, "changes");
    for (const board of [later, JSON.parse(compactBoard(later))])
      assert.deepEqual(statusSnapshot(board, request).changes.items, changes.items);
    return changes.items[0];
  };
  const large = (s) => {
    const packed = JSON.parse(compactBoard(act(s, "note", { reason: "x".repeat(1100000) })));
    assert.ok(packed.pageHash);
    return packed;
  };

  test("a pending question stays visible while another run is uncertain", () => {
    const { board, snapshot, summary, transitions } = all.uncertain;
    const { state } = board.tasks[0];
    assert.equal(state, recovering ? "unknown" : "waiting");
    const see = (s, { asks = true, notable = true } = {}) => {
      const after = statusSnapshot(s, { since: cursor(s, s.revision - 1) });
      const [item] = after.changes.items;
      const build = task(after, "build");
      assert.equal(item.outcome, s.tasks[0].state);
      assert.deepEqual([item.question, item.notable], [asks, notable]);
      assert.equal(build.blockers.includes("question"), asks);
      assert.equal(build.blockers.includes("attempt-uncertain"), item.outcome === "unknown");
      assert.equal(after.decisions.items.some((d) => d.kind === "question"), asks);
      const text = formatTransitions(after);
      assert.equal(text !== "", notable);
      assert.equal(/pending decisions: question build/.test(text), asks && notable);
      assert.equal(/Pending decisions: question build/.test(formatStatus(after)), asks);
      assert.doesNotMatch(JSON.stringify(after) + text + formatStatus(after), /PRIVATE|native-/);
      assert.deepEqual(reread(s), item);
      return item;
    };
    see(board);
    assert.deepEqual(snapshot.decisions.items.map((d) => d.kind), ["question"]);
    assert.match(summary, /blocked by question/);
    const line = recovering ? "unknown; question pending" : "waiting";
    assert.equal(transitions.split("\n")[0], "r9 build reconcile " + line);
    // The next step is still to establish what the uncertain run does.
    assert.equal(task(snapshot, "build").next, "reconcile");
    const packed = large(board);
    assert.ok(statusSnapshot(packed).decisions.items.some((d) => d.kind === "question"));
    assert.deepEqual(reread(board, packed), snapshot.changes.items[0]);

    // Without the lost contact the same question makes the attempt wait.
    const before = structuredClone(board);
    before.history.splice(-2);
    before.revision -= 2;
    Object.assign(before.tasks[0], { state: "running", question: null });
    before.tasks[0].attempts[0].state = "running";
    const known = reply(before, other, { question: secret });
    assert.equal(known.tasks[0].state, "waiting");
    see(known);
    // Losing contact without a question asks for nothing.
    const lost = local(before, "unknown");
    see(lost, { asks: false });
    // A question without words, and one that the lead records, are pending as well.
    see(reply(lost, other));
    see(local(lost, "waiting", { question: secret }));
    see(local(lost, "waiting"));
    // Contact can be lost while a question is open. The core decides whether it still counts.
    const kept = local(known, "unknown");
    see(kept, { asks: recovering });
    // A local update can leave it open. The change that asked still reads the same.
    const updated = local(board, "running");
    const { state: next, question: saved } = updated.tasks[0];
    const moved = next !== "running" && next !== state;
    see(updated, { asks: next === "waiting" || Boolean(saved), notable: moved });
    assert.deepEqual(reread(board, updated), snapshot.changes.items[0]);
    const ended = { hasPendingQuestion: false, workState: "result_available" };
    const settled = reply(reply(board, { ...ended, status: "failed" }), {
      ...ended,
      ...other,
      status: "failed",
    });
    see(settled, { asks: false });
  });

  test("a late copy of an answered question is not announced", (t) => {
    const { timers } = t.mock;
    timers.enable({ apis: ["Date"], now: Date.parse(now) });
    const stamp = (offset = 0) => new Date(Date.now() + offset).toISOString();
    const step = (f) => {
      timers.tick(1000);
      return f();
    };
    const live = step(() => follow(all.working.board));
    const see = (s, repeats) => {
      const item = reread(s);
      const { state } = s.tasks[0];
      const text = formatTransitions(statusSnapshot(s, { since: cursor(s, s.revision - 1) }));
      // A core that does not compare questions records another wait, which is reported.
      const asks = !repeats || !recovering;
      assert.equal(state, asks ? "waiting" : "running");
      assert.deepEqual([item.outcome, item.question, item.notable], [state, asks, asks]);
      assert.equal(text !== "", asks);
      assert.equal(/question running/.test(text), asks);
      return item;
    };
    // The reads must not depend on what is recorded later or on when they happen.
    const settle = (s, item) => {
      const quiet = { ...other, hasPendingQuestion: false };
      const later = step(() => reply(s, { ...quiet, updatedAt: stamp() }));
      assert.equal(later.tasks[0].state, "running");
      assert.deepEqual(reread(s, later), item);
      assert.deepEqual(reread(s, large(later)), item);
      timers.tick(3600000);
      assert.deepEqual(reread(s, later), item);
    };
    for (const repeats of [true, false]) {
      const updatedAt = step(stamp);
      let s = step(() => local(live, "waiting", { question: secret }));
      s = step(() => local(s, "running"));
      const question = repeats ? secret : secret + " again";
      const late = step(() => reply(s, { ...other, updatedAt }, { question }));
      settle(late, see(late, repeats));
    }
    // The worker's clock can run ahead of this one. The copy still has the date of the original.
    for (const repeats of [true, false]) {
      const updatedAt = step(() => stamp(60000));
      // One run, so that an answer without IDs belongs to it.
      const ask = (s, date) =>
        step(() => reply(s, { updatedAt: date }, { question: secret }));
      const s = step(() => local(ask(all.working.board, updatedAt), "running"));
      assert.equal(s.tasks[0].state, "running");
      see(ask(s, repeats ? updatedAt : step(() => stamp(120000))), repeats);
    }
    // A copy next to a different open question does not announce that one again.
    const updatedAt = step(stamp);
    let s = step(() => local(live, "waiting", { question: secret }));
    s = step(() => local(s, "running"));
    s = step(() => reply(s, { ...other, updatedAt: stamp() }, { question: secret + " new" }));
    assert.deepEqual([reread(s).question, reread(s).notable], [true, true]);
    s = step(() => reply(s, { ...other, updatedAt }, { question: secret }));
    assert.deepEqual([s.tasks[0].state, reread(s).question], ["waiting", true]);
    assert.equal(reread(s).notable, !recovering);
    assert.ok(statusSnapshot(s).decisions.items.some((d) => d.task === "running"));
  });

  test("question changes follow the board through every later event", (t) => {
    const { timers } = t.mock;
    timers.enable({ apis: ["Date"], now: Date.parse(now) });
    const seen = {};
    const tally = (name) => (seen[name] = (seen[name] ?? 0) + 1);
    for (let seed = 1; seed <= 40; seed++) {
      let n = seed;
      const random = (size) => {
        n = (Math.imul(n, 1103515245) + 12345) & 0x7fffffff;
        return (n >>> 12) % size;
      };
      const pick = (items) => items[random(items.length)];
      // Half of the walks also leave out the words of some questions.
      const texts = [secret + 1, secret + 2, ...(seed % 2 ? [] : [undefined])];
      const boards = [follow(all.working.board)];
      const dates = [];
      for (let i = 0; i < 24; i++) {
        const s = boards.at(-1);
        const run = pick([{}, other]);
        const hasPendingQuestion = !random(2);
        timers.tick(1000);
        dates.push(new Date(Date.now() + pick([0, 0, -1500, 2500])).toISOString());
        const updatedAt = pick([undefined, dates.at(-1), pick(dates), pick(dates)]);
        const question = pick(texts);
        const steps = [
          () => reply(s, { ...run, hasPendingQuestion, updatedAt }, hasPendingQuestion && { question }),
          () => reply(s, { ...run, updatedAt }, { question }),
          () => local(s, "waiting", { question }),
          () => local(s, pick(["running", "running", "unknown"])),
          // Either run reports that nothing is open, or an earlier question arrives again.
          () => reply(s, { ...run, hasPendingQuestion: false, updatedAt: dates.at(-1) }),
          () => reply(s, { ...run, hasPendingQuestion: false, updatedAt: dates.at(-1) }),
          () => act(s, "reconcile", pick(asked)),
          () => act(s, "reconcile", pick(asked)),
        ];
        const asked = boards
          .map((b) => JSON.parse(b.history.at(-1).payload))
          .filter((e) => e.native?.hasPendingQuestion)
          .map(({ key, rev, session, ...e }) => e);
        try {
          boards.push(pick(steps)());
        } catch {
          // Not a valid step here.
        }
      }
      const final = boards.at(-1);
      const request = { since: cursor(final, boards[0].revision), changeLimit: 50 };
      const { items } = statusSnapshot(final, request).changes;
      timers.tick(3600000);
      const packed = JSON.parse(compactBoard(final));
      assert.deepEqual(statusSnapshot(packed, request).changes.items, items);
      for (const [i, s] of boards.entries()) {
        if (!i) continue;
        const name = "seed " + seed + " revision " + s.revision;
        const [{ state, question }] = s.tasks;
        const item = items[i - 1];
        const snapshot = statusSnapshot(s, { since: cursor(s, s.revision - 1) });
        assert.deepEqual(snapshot.changes.items, [item], name);
        assert.equal(item.outcome, state, name);
        const saved = state === "waiting" || Boolean(question);
        // The board alone does not show a question without words.
        if (seed % 2 || saved) assert.equal(item.question, saved, name);
        const asks = snapshot.decisions.items.some((d) => d.task === "running");
        assert.equal(asks, item.question, name);
        if (item.question && !items[i - 2]?.question) assert.ok(item.notable, name);
        const event = JSON.parse(s.history.at(-1).payload);
        const copy = event.native?.hasPendingQuestion && !item.question;
        if (copy) assert.equal(item.notable, false, name);
        tally(copy ? "copy" : item.question ? state : "quiet");
        assert.doesNotMatch(JSON.stringify([item, snapshot]), /PRIVATE/, name);
      }
    }
    const reached = recovering ? ["copy", "unknown", "waiting", "quiet"] : ["waiting", "quiet"];
    for (const name of reached) assert.ok(seen[name] >= 10, name + " " + seen[name]);
  });

  const childWait = { hasPendingQuestion: false, hasPendingChildRuns: true };
  const worded = { question: secret };
  // One task with one live run, so that no other task can account for a question.
  const solo = team();
  solo.plan(work("build"));
  solo.reserve("build");
  solo.launch("build");
  solo.observe("build", "running");
  // Every reader of one saved board. The core's own handoff keeps only questions with words.
  const surfaces = (s) => {
    const after = statusSnapshot(s, { since: cursor(s, s.revision - 1) });
    const [item] = after.changes.items;
    assert.deepEqual(reread(s), item);
    const [{ id }] = s.tasks;
    const { blockers } = task(after, id);
    const asks = blockers.includes("question");
    const [text, report, alert] = [formatStatus, formatReport, formatTransitions].map((f) => f(after));
    assert.equal(after.decisions.items.some((d) => d.kind === "question"), asks);
    assert.equal(new RegExp("Pending decisions: question " + id).test(text), asks);
    assert.equal(new RegExp("Pending decisions: question " + id).test(report), asks);
    assert.equal(/blocked by question/.test(text), asks);
    assert.doesNotMatch(JSON.stringify(after) + report + alert, /PRIVATE|native-/);
    const { unfinished, update } = handoff({ board: s, thread: s.lead, git: { head: base } });
    const saved = Boolean(unfinished.find((t) => t.id === id)?.question);
    // A core with a plain summary for chat takes it from the same evidence.
    if (update) assert.equal(/worker has a question/.test(update), asks);
    if (saved) assert.ok(asks);
    return { asks, saved, alert, item, blockers };
  };

  test("a wait for child runs is not a question", () => {
    for (const [run, live] of [[{}, solo.s], [other, follow(solo.s)]])
      for (const [status, signal, words, asks] of [
        ["running", childWait, {}, false],
        ["waiting", childWait, {}, false],
        ["running", { hasPendingQuestion: false }, {}, false],
        ["waiting", { hasPendingQuestion: false }, {}, false],
        ["running", { hasPendingQuestion: true }, worded, true],
        ["running", { hasPendingQuestion: true }, {}, true],
        ["running", { ...childWait, hasPendingQuestion: true }, worded, true],
        ["waiting", { ...childWait, hasPendingQuestion: true }, {}, true],
        // A wait that does not rule a question out could be one.
        ["waiting", { hasPendingQuestion: undefined }, {}, true],
      ]) {
        const name = JSON.stringify([run, status, signal, words]);
        const s = reply(live, { ...run, status, ...signal }, words);
        const { item, blockers, alert, saved, ...read } = surfaces(s);
        assert.equal(item.outcome, s.tasks[0].state, name);
        if (status === "waiting") assert.equal(item.outcome, "waiting", name);
        assert.deepEqual([read.asks, item.question, item.notable], [asks, asks, asks], name);
        assert.deepEqual(blockers, asks ? ["question"] : [], name);
        assert.equal(alert !== "", asks, name);
        assert.equal(saved, asks && Boolean(words.question), name);
      }

    // A result is still announced, and says that the rest of the attempt asks nothing.
    const wait = reply(follow(solo.s), { ...other, status: "waiting", ...childWait });
    const failed = { status: "failed", workState: "result_available", hasPendingQuestion: false };
    const { asks, item, alert } = surfaces(reply(wait, failed));
    assert.deepEqual([asks, item.question, item.notable], [false, false, true]);
    assert.equal(alert, "r9 build reconcile waiting; run 1 of 2 failed; no question pending");
  });

  test("a wait for child runs hides no question and announces none", (t) => {
    const { timers } = t.mock;
    timers.enable({ apis: ["Date"], now: Date.parse(now) });
    const stamp = () => new Date(Date.now()).toISOString();
    const step = (f) => {
      timers.tick(1000);
      return f();
    };
    const waits = (s, signal) => step(() => reply(s, { status: "waiting", ...childWait, ...signal }));
    const live = step(() => follow(solo.s));

    // Contact with one run is lost, the other asks, and then the first waits for its children.
    for (const words of [worded, {}]) {
      const lost = step(() => local(live, "unknown"));
      const quiet = surfaces(waits(lost, { ...other, updatedAt: stamp() }));
      assert.deepEqual([quiet.asks, quiet.item.notable, quiet.alert], [false, false, ""]);
      const asked = step(() => reply(lost, { ...other, updatedAt: stamp() }, words));
      const first = surfaces(asked);
      assert.deepEqual([first.asks, first.item.notable], [true, true]);
      assert.equal(first.blockers.includes("attempt-uncertain"), recovering);
      assert.equal(surfaces(waits(asked, { updatedAt: step(stamp) })).asks, true);
      // The other way around, the question is still announced when it arrives.
      const later = surfaces(
        step(() => reply(waits(live, {}), { ...other, updatedAt: stamp() }, words)),
      );
      assert.deepEqual([later.asks, later.item.notable], [true, true]);
      assert.match(later.alert, /pending decisions: question build/);
    }

    // An older wait that arrives late does not close a question, with or without words.
    for (const words of [worded, {}]) {
      const updatedAt = step(stamp);
      const asked = step(() => reply(live, { ...other, updatedAt: stamp() }, words));
      const late = surfaces(waits(asked, { ...other, updatedAt }));
      assert.deepEqual([late.asks, late.item.notable, late.alert], [true, false, ""]);
      // A newer one closes it on a core that compares dates. Another core keeps it open.
      const newer = surfaces(waits(asked, { ...other, updatedAt: step(stamp) }));
      assert.deepEqual([newer.asks, newer.alert], [!recovering, ""]);
    }

    // An answered question stays answered through later waits and a late copy.
    const updatedAt = step(stamp);
    const asked = step(() => local(live, "waiting", worded));
    const answered = step(() => local(asked, "running"));
    const after = surfaces(waits(answered, { ...other, updatedAt: stamp() }));
    assert.deepEqual([after.asks, after.item.notable, after.alert], [false, false, ""]);
    const copy = surfaces(step(() => reply(answered, { ...other, updatedAt }, worded)));
    assert.deepEqual([copy.asks, copy.item.notable], [!recovering, !recovering]);

    // Without evidence of its cause, a saved wait on an older board can still be a question.
    const saved = structuredClone(live);
    saved.tasks[0].state = saved.tasks[0].attempts[0].state = "waiting";
    const pending = (s) => statusSnapshot(s).decisions.items.some((d) => d.kind === "question");
    assert.equal(pending(saved), true);
    delete saved.history;
    assert.equal(pending(saved), true);
    const child = waits(live, other);
    assert.equal(pending(child), false);
    const last = child.history.at(-1);
    const { native: lost, ...damaged } = JSON.parse(last.payload);
    last.payload = JSON.stringify(damaged);
    assert.equal(pending(child), true);
    delete child.tasks[0].attempts[0].followups[0].taskId;
    assert.equal(pending(child), true);
    last.payload = "{";
    assert.equal(pending(child), true);
  });

  test("waits for child runs follow the question that the board saved", (t) => {
    const { timers } = t.mock;
    timers.enable({ apis: ["Date"], now: Date.parse(now) });
    const seen = { asks: 0, waits: 0, quiet: 0 };
    for (let seed = 1; seed <= 40; seed++) {
      let n = seed;
      const random = (size) => {
        n = (Math.imul(n, 1103515245) + 12345) & 0x7fffffff;
        return (n >>> 12) % size;
      };
      const pick = (items) => items[random(items.length)];
      const boards = [follow(solo.s)];
      const dates = [undefined];
      for (let i = 0; i < 24; i++) {
        timers.tick(1000);
        dates.push(new Date(Date.now()).toISOString());
        const s = boards.at(-1);
        const signal = {
          ...pick([{}, other]),
          status: pick(["running", "waiting"]),
          hasPendingQuestion: !random(3),
          hasPendingChildRuns: !random(2),
          updatedAt: pick([dates.at(-1), pick(dates)]),
        };
        // Every question has words here, so the board alone shows whether one is open.
        const words = signal.hasPendingQuestion && { question: secret + i };
        boards.push(
          random(4)
            ? reply(s, signal, words)
            : local(s, ...pick([["running"], ["unknown"], ["waiting", { question: secret + i }]])),
        );
      }
      for (const s of boards.slice(1)) {
        const name = "seed " + seed + " revision " + s.revision;
        const { asks, saved, item } = surfaces(s);
        const [{ state, question }] = s.tasks;
        assert.deepEqual([asks, saved, item.question], Array(3).fill(Boolean(question)), name);
        assert.equal(item.outcome, state, name);
        if (!asks && state !== "unknown") assert.equal(item.notable, false, name);
        seen[asks ? "asks" : state === "waiting" ? "waits" : "quiet"]++;
      }
    }
    for (const [name, total] of Object.entries(seen)) assert.ok(total >= 50, name + " " + total);
  });

  test("an answer that an earlier version recorded stays answered in every change", (t) => {
    const { timers } = t.mock;
    timers.enable({ apis: ["Date"], now: Date.parse(now) });
    const step = (f) => {
      timers.tick(1000);
      return f(new Date(Date.now()).toISOString());
    };
    const quiet = { childRunId: "native-run", hasPendingQuestion: false };
    const live = step(() => local(solo.s, "running", { runId: "native-run" }));
    const asked = step(() => reply(live, { ...quiet, hasPendingQuestion: true }, worded));
    const answers = {
      undated: (s) => answeredBefore(reply(s, quiet)),
      dated: (s, updatedAt) => reply(s, { ...quiet, updatedAt }),
      local: (s) => local(s, "running"),
    };
    const lose = (s) => local(s, "unknown");
    const resume = (s, updatedAt) => reply(s, { ...quiet, updatedAt });
    const wait = (s) => reply(s, { ...quiet, ...childWait, status: "waiting" });
    const ask = (s, updatedAt) =>
      reply(s, { ...quiet, hasPendingQuestion: true, updatedAt }, { question: secret + " new" });
    // Each step with the state, question and notice that its change must always have.
    const answered = ["running", false, false];
    const lost = [lose, "unknown", false, true];
    const back = [resume, "running", false, false];
    const again = [ask, "waiting", true, true];
    const paths = [
      [lost, back, again, back],
      [lost, again, back, lost],
      [[wait, "waiting", false, false], lost, back],
      [back, lost, back],
      // Updates that do not concern the task come first.
      [[(s) => act(s, "note"), null, null, false], lost, back],
    ];
    for (const [name, answer] of Object.entries(answers))
      for (const [i, path] of paths.entries()) {
        const boards = [step((at) => answer(asked, at))];
        const expected = [answered];
        for (const [move, ...change] of path) {
          boards.push(step((at) => move(boards.at(-1), at)));
          expected.push(change);
        }
        for (const [n, s] of boards.entries())
          for (const from of [asked.revision, boards[0].revision]) {
            const at = [name, "path " + i, "revision " + s.revision, "since " + from].join(", ");
            const want = expected.slice(from - asked.revision, n + 1);
            const before = structuredClone(s);
            const since = cursor(s, from);
            const { changes, decisions } = statusSnapshot(s, { since });
            const seen = changes.items.map((c) => [c.outcome, c.question, c.notable]);
            assert.deepEqual(seen, want, at);
            const packed = statusSnapshot(large(s), { since }).changes.items;
            assert.deepEqual(packed.slice(0, -1), changes.items, at);
            // A client that reads one change at a time gets the same ones, and no other alert.
            for (const [j, item] of changes.items.entries()) {
              const page = statusSnapshot(s, { since: cursor(s, from + j), changeLimit: 1 });
              assert.deepEqual(page.changes.items, [item], at);
              const [line] = formatTransitions(page).split("\n").filter((l) => /^r\d/.test(l));
              const alert = `r${item.revision} build ${item.op} ${item.outcome}`;
              assert.equal(line, item.notable ? alert : undefined, at);
            }
            const pending = decisions.items.some((d) => d.kind === "question");
            assert.equal(pending, expected[n][1] === true, at);
            assert.deepEqual(s, before, at);
          }
        surfaces(boards.at(-1));
      }

    // Without that decision on the board, the same reply is no answer to a core that wants a date.
    const open = step(() => reply(asked, quiet));
    const later = step(() => lose(open));
    const { item, asks } = surfaces(later);
    assert.deepEqual([asks, item.question], [recovering, recovering]);
    assert.deepEqual(reread(later, step((at) => resume(later, at))), item);
  });

  // Tries the reservation that the next step would need.
  const reserves = (board, id) => {
    const t = board.tasks.find((item) => item.id === id);
    try {
      act(board, "reserve", {
        id,
        proposal: board.proposal.key,
        ...(t.attempts.length && { attempt: t.attempts.at(-1).key }),
        target: t.assignment.target,
        base,
        strategy: "another",
        why: "fit",
      });
      return true;
    } catch (error) {
      return error.message;
    }
  };
  const amend = (board, tasks) => {
    const s = act(board, "propose", { tasks });
    return act(s, "approve", { proposal: s.proposal.key });
  };

  test("a new attempt is suggested only when the approved proposal covers it", () => {
    const { board, snapshot, summary } = all.excluded;
    const dropped = task(snapshot, "dropped");
    assert.equal(snapshot.scheduling, "allowed");
    assert.deepEqual(dropped.blockers, ["attempt-failed", "outside-proposal"]);
    assert.equal(dropped.next, "approval");
    assert.match(summary, /^- dropped .*; blocked by attempt-failed, outside-proposal$/m);
    assert.equal(reserves(board, "dropped"), "Task outside approved proposal");
    const kept = task(snapshot, "kept");
    assert.deepEqual([kept.blockers, kept.next], [["attempt-failed"], "retry"]);
    assert.equal(reserves(board, "kept"), true);
    // Including the task again clears the block. A pause hides the step but not the reason.
    const again = amend(board, [work("dropped"), work("kept")]);
    assert.equal(task(statusSnapshot(again), "dropped").next, "retry");
    assert.equal(reserves(again, "dropped"), true);
    const paused = task(statusSnapshot(act(board, "pause")), "dropped");
    assert.deepEqual([paused.next, paused.blockers], ["stop", dropped.blockers]);
    // Until an amendment is approved, the approval itself is what is missing.
    const pending = act(board, "propose", { tasks: [work("kept")] });
    for (const id of ["dropped", "kept"]) {
      const { next, blockers } = task(statusSnapshot(pending), id);
      assert.deepEqual([next, blockers], ["approval", ["attempt-failed"]]);
    }

    // A changed dependency needs a new attempt as well.
    const t = team();
    t.plan(work("up"), work("down", { deps: ["up"] }), review("review", "up"));
    t.run("up");
    t.on("up", "check", { pass: true });
    t.on("up", "accept", { reason: secret });
    t.run("down");
    t.on("up", "change", { commit: fixed });
    t.on("up", "check", { pass: true });
    t.on("up", "accept", { reason: secret });
    const down = (s) => task(statusSnapshot(s), "down");
    assert.deepEqual([down(t.s).next, reserves(t.s, "down")], ["revalidate", true]);
    const without = amend(t.s, [work("other")]);
    assert.equal(down(without).next, "approval");
    assert.deepEqual(down(without).blockers, ["upstream-changed", "outside-proposal"]);
    assert.equal(reserves(without, "down"), "Task outside approved proposal");
    // A held dependency asks for revalidation before the board marks the result stale.
    t.run("review", fixed);
    const four = verdict(t.last("review"), ["1", "2", "3", "4"]);
    const { key, commit } = t.last("up");
    const current = structuredClone(t.s);
    Object.assign(current.tasks[1], { state: "completed", stale: false, pins: { up: commit } });
    const held = act(current, "review", { id: "up", attempt: key, commit, proof: secret, ...four });
    assert.deepEqual([down(held).next, down(held).blockers], ["revalidate", ["upstream-changed", "dependency"]]);
    // An accepted result needs no reservation, so leaving it out blocks nothing.
    assert.deepEqual(task(statusSnapshot(without), "up").blockers, []);

    // A correction can use change, which the proposal does not restrict.
    const blocked = amend(all.blocked.board, [work("other")]);
    const build = task(statusSnapshot(blocked), "build");
    assert.deepEqual([build.next, build.blockers], ["correct", ["review-rejected"]]);
    const { key: attempt } = blocked.tasks[0].attempts[0];
    const changed = act(blocked, "change", { id: "build", attempt, commit: fixed, correction: correction(result, ["missing-question"]) });
    assert.equal(changed.tasks[0].commit, fixed);
    // Work that is still running is reconciled, whatever the proposal says.
    const live = amend(all.amended.board, [work("next")]);
    assert.deepEqual(task(statusSnapshot(live), "live").blockers, []);
    assert.equal(task(statusSnapshot(live), "live").next, "reconcile");
  });

  test("another attempt is suggested only while the scheduler would allow it", () => {
    const limited = "Failure retry limit reached. Propose a new assignment.";
    const read = (s, id = "build") => {
      const snapshot = statusSnapshot(s);
      const { next, blockers } = task(snapshot, id);
      const refused = readiness(s, [], { catalog }).blocked.find((t) => t.id === id)?.reason;
      // Checked against the scheduler itself in every case below.
      assert.equal(["dispatch", "retry", "revalidate"].includes(next), !refused, refused ?? next);
      const line = formatStatus(snapshot).split("\n").find((row) => row.startsWith("- " + id));
      assert.equal(line.includes("retry-limit"), blockers.includes("retry-limit"));
      return [next, blockers, refused];
    };
    let n = 0;
    const attempt = (s, status, id = "build") => {
      const t = s.tasks.find((item) => item.id === id);
      const reserved = act(s, "reserve", {
        id,
        proposal: s.proposal.key,
        ...(t.attempts.length && { attempt: t.attempts.at(-1).key }),
        target: t.assignment.target,
        base,
        strategy: "attempt " + ++n,
        ...(t.state === "blocked" && { correction: correction(t.commit, []) }),
        why: "fit",
      });
      const at = { id, attempt: "x" + s.revision };
      if (status === "unused") return act(reserved, "observe", { ...at, state: "cancelled" });
      const launched = act(reserved, "launch", { ...at, proposal: s.proposal.key });
      const native = { taskId: "native-" + n, childThreadId: "thread-" + n };
      const running = act(launched, "observe", {
        ...at,
        ...native,
        state: "running",
        clientRequestId: launched.tasks.find((item) => item.id === id).attempts.at(-1)
          .clientRequestId,
      });
      return settle(running, id, status);
    };
    const start = act(act(team().s, "propose", { tasks: [work("build")] }), "approve", {
      proposal: "x1",
    });
    assert.deepEqual(read(start), ["dispatch", [], undefined]);
    // A cancelled, interrupted or never launched attempt counts like a failed one.
    for (const [statuses, last] of [
      [["failed", "failed", "failed"], "attempt-failed"],
      [["cancelled", "failed", "interrupted"], "attempt-cancelled"],
      [["unused", "unused", "unused"], "attempt-cancelled"],
      [["failed", "cancelled", "failed"], "attempt-failed"],
    ]) {
      let s = start;
      for (const status of statuses.slice(0, 2)) {
        s = attempt(s, status);
        const [next, blockers] = read(s);
        assert.deepEqual([next, blockers.length], ["retry", 1]);
      }
      s = attempt(s, statuses[2]);
      assert.deepEqual(read(s), ["propose", [last, "retry-limit"], limited]);
    }
    assert.deepEqual(read(all.retryable.board), ["retry", ["attempt-failed"], undefined]);
    const { board } = all.exhausted;
    assert.deepEqual(read(board), ["propose", ["attempt-failed", "retry-limit"], limited]);

    // A pause hides the step but not the reason.
    const paused = task(statusSnapshot(act(board, "pause")), "build");
    assert.deepEqual([paused.next, paused.blockers], ["stop", ["attempt-failed", "retry-limit"]]);
    // Approving the same assignment again changes nothing. A new task ID can start.
    assert.equal(read(amend(board, [work("build")]))[0], "propose");
    const pending = act(board, "propose", { tasks: [work("again")] });
    assert.equal(read(pending)[0], "approval");
    const replaced = act(pending, "approve", { proposal: pending.proposal.key });
    assert.deepEqual(read(replaced, "again"), ["dispatch", [], undefined]);
    assert.deepEqual(read(replaced).slice(0, 2), [
      "propose",
      ["attempt-failed", "outside-proposal", "retry-limit"],
    ]);
    // Facts that a snapshot cannot check never look like a retry limit, nor hide one.
    for (const [source, next] of [
      [all.retryable.board, "retry"],
      [board, "propose"],
    ])
      for (const edit of [
        (s) => (s.cap = 1),
        (s) => (s.external = 9),
        (s) => {
          for (const item of [s.tasks[0].assignment, s.tasks[0].attempts.at(-1)])
            item.host = "windows";
          s.proposal.tasks[0].host = "windows";
          delete s.proposal.digest;
        },
      ]) {
        const s = structuredClone(source);
        edit(s);
        assert.equal(task(statusSnapshot(s), "build").next, next, String(edit));
      }

    // A completed attempt in between starts the count again.
    let s = attempt(attempt(start, "failed"), "completed");
    const on = (op, fields) => {
      const { key, commit } = s.tasks[0].attempts.at(-1);
      s = act(s, op, { id: "build", attempt: key, commit, proof: secret, ...fields });
    };
    on("check", { pass: false });
    s = attempt(attempt(s, "failed"), "failed");
    assert.equal(s.tasks[0].attempts.length, 4);
    assert.deepEqual(read(s), ["retry", ["attempt-failed"], undefined]);
    assert.equal(read(attempt(s, "failed"))[0], "propose");

    // The limit holds as well when a changed dependency is what asks for the attempt.
    s = act(start, "propose", { tasks: [work("build"), work("down", { deps: ["build"] })] });
    s = attempt(act(s, "approve", { proposal: s.proposal.key }), "completed");
    on("check", { pass: true });
    on("accept");
    for (const next of ["retry", "retry", "propose"]) {
      s = attempt(s, "failed", "down");
      assert.equal(read(s, "down")[0], next);
      // The upstream result changes and is accepted again.
      const changed = s;
      on("change", { commit: s.tasks[0].commit === fixed ? result : fixed });
      on("check", { pass: true });
      on("accept");
      assert.equal(read(s, "down")[0], next === "retry" ? "revalidate" : next);
      s = changed;
    }
  });

  test("an assignment that differs from the approved proposal is blocked", () => {
    // Early proposals had no digest, so only the assignment itself shows the difference.
    const older = (source, id, edit) => {
      const s = structuredClone(source);
      delete s.proposal.digest;
      edit(
        s.proposal.tasks.find((item) => item.id === id),
        s.tasks.find((item) => item.id === id),
        s.proposal,
      );
      const { next, blockers } = task(statusSnapshot(s), id);
      return [next, blockers.at(-1), reserves(s, id) === true];
    };
    // A free seat, so that only the assignment can refuse the reservation.
    const queued = { ...all.working.board, cap: 10 };
    const { board } = all.excluded;
    assert.deepEqual(older(queued, "queued", () => {}), ["dispatch", undefined, true]);
    assert.deepEqual(older(board, "kept", () => {}), ["retry", "attempt-failed", true]);
    const mismatch = ["approval", "proposal-mismatch", false];
    for (const edit of [
      (p) => (p.scope = "other"),
      (p) => (p.base = fixed),
      (p) => (p.target = targets.claude),
      (p) => (p.host = "windows"),
      (p, t) => (t.title = "other"),
      (p, t) => (t.assignment = undefined),
    ]) {
      assert.deepEqual(older(queued, "queued", edit), mismatch, String(edit));
      assert.deepEqual(older(board, "kept", edit), mismatch, String(edit));
    }
    for (const edit of [
      (p, t) => (t.attempts[0].target = targets.claude),
      (p, t) => (t.attempts[0].base = fixed),
    ])
      assert.deepEqual(older(board, "kept", edit), mismatch, String(edit));
    const missing = (p, t, proposal) => proposal.tasks.splice(proposal.tasks.indexOf(p), 1);
    assert.deepEqual(older(queued, "queued", missing), ["approval", "outside-proposal", false]);
  });

  // The change item of the last event, checked against the board it produced.
  const latest = (s) => {
    const snapshot = statusSnapshot(s, { since: cursor(s, s.revision - 1) });
    const [item] = snapshot.changes.items;
    return { item, text: formatTransitions(snapshot), snapshot };
  };

  test("the review that makes an assessment mandatory is announced once", () => {
    const { snapshot, transitions } = all.assessment;
    assert.deepEqual(
      snapshot.changes.items.map((c) => [c.outcome, c.requires, c.notable]),
      [
        ["verified", null, true],
        ["rejected", null, true],
        ["rejected", "assessment", true],
      ],
    );
    assert.match(transitions, /build review rejected; assessment required/m);
    assert.equal((transitions.match(/assessment required/g) ?? []).length, 1);
    assert.deepEqual(task(snapshot, "build").blockers, ["assessment-required", "review-rejected"]);
    assert.equal(task(snapshot, "build").next, "assess");

    const on = (s, op, fields) => {
      const { key: attempt, commit } = s.tasks[0].attempts.at(-1);
      return act(s, op, { id: "build", attempt, commit, proof: secret + s.revision, ...fields });
    };
    const reject = (s, ...findings) =>
      on(s, "review", verdict(s.tasks[1].attempts.at(-1), findings));
    const requires = (s) => {
      const { item, text, snapshot: after } = latest(s);
      assert.equal(/assessment required/.test(text), item.requires === "assessment");
      return [item.requires, task(after, "build").blockers.includes("assessment-required")];
    };
    const { board } = all.assessment;
    const { board: landing } = all.landing;
    assert.equal(latest(landing).item.requires, null);
    assert.equal(latest(landing).text.split("\n")[0], "r" + landing.revision + " build review verified");
    const three = reject(landing, "one", "two", "three");
    assert.deepEqual(requires(three), [null, false]);
    assert.deepEqual(requires(reject(three, "four")), ["assessment", true]);
    assert.deepEqual(requires(reject(board, "five")), [null, true]);
    const assessed = on(board, "assess", { model: "gemini-4", reviewer: "fresh", hold: false });
    assert.deepEqual(requires(reject(assessed, "five", "six")), [null, false]);

    // A new commit needs its own check and review. Previous blockers cannot count again.
    let changed = on(assessed, "change", {
      commit: fixed, correction: correction(result, ["one", "two", "three", "four"]),
    });
    changed = prepareReviewer(on(on(changed, "check", { pass: true }), "accept"));
    assert.deepEqual(requires(reject(changed, "one", "two", "three")), [null, false]);
    const once = reject(changed, "one", "two", "three", "four");
    assert.deepEqual(requires(once), ["assessment", true]);
    assert.match(latest(once).text, /^r\d+ build review rejected; assessment required$/m);
    const odd = reject(changed, "one");
    odd.tasks[0].hold = true;
    assert.deepEqual([latest(odd).item.requires, latest(odd).item.notable], ["unknown", true]);

    // Older review records and counts may survive without their event payloads.
    const older = structuredClone(changed);
    older.tasks[0].reviews.push({ key: "old", commit: fixed, reject: true, findings: ["one", "two", "three"] });
    assert.deepEqual(requires(reject(older, "four")), ["assessment", true]);
    older.tasks[0].assessed.push(fixed);
    assert.deepEqual(requires(reject(older, "four")), [null, false]);
    // Four genuinely distinct rejections of different revisions need an assessment,
    // even when each has only one blocker.
    let repeated = act(landing, "permission", { limit: "unlimited" });
    const subject = (s, op, fields = {}) => {
      const { key: attempt, commit } = s.tasks[0].attempts.at(-1);
      return act(s, op, { id: "build", attempt, commit, proof: "check " + s.revision, ...fields });
    };
    for (let index = 1; index <= 4; index++) {
      repeated = reject(repeated, "same");
      assert.deepEqual(requires(repeated), index === 4 ? ["assessment", true] : [null, false]);
      if (index === 3) {
        repeated = act(repeated, "extend", {
          targets: [{ id: "build", attempt: repeated.tasks[0].attempts.at(-1).key }],
          rounds: 1,
        });
      }
      if (index < 4) {
        repeated = subject(repeated, "change", {
          commit: String(index).repeat(40),
          correction: {
            ...correction(repeated.tasks[0].commit, ["same"]),
            remedy: ["Track each run", "Track pending owners", "Check native settlement"][index - 1],
          },
        });
        repeated = prepareReviewer(subject(subject(repeated, "check", { pass: true }), "accept"));
      }
    }
    const counted = structuredClone(changed);
    counted.tasks[0].rejections = 3;
    assert.deepEqual(requires(reject(counted, "one")), ["assessment", true]);
  });

  const ended = { workState: "result_available", hasPendingChildRuns: false };
  const evidence = (s, native, extra) => {
    const t = s.tasks[0];
    const a = t.attempts.at(-1);
    return act(s, "reconcile", {
      id: t.id,
      attempt: a.key,
      source: "reply",
      native: { taskId: a.taskId, childThreadId: a.childThreadId, ...ended, ...native },
      commit: result,
      result: secret,
      ...extra,
    });
  };
  const followup = { taskId: "native-next", runId: "native-run" };
  const second = { taskId: "native-next", childRunId: "native-run" };
  const follow = (s, next = followup) => {
    const { key: attempt } = s.tasks[0].attempts.at(-1);
    return act(s, "observe", { id: s.tasks[0].id, attempt, state: "running", followup: next });
  };

  test("an evidence request or a missing check never reads as an approval or a pass", () => {
    // The last event of each board, rewritten as a core with structured evidence records it.
    const read = (name, fields) => {
      const s = structuredClone(all[name].board);
      const last = s.history.at(-1);
      last.payload = JSON.stringify({ ...JSON.parse(last.payload), ...fields });
      const { item, text } = latest(s);
      assert.doesNotMatch(JSON.stringify(item) + text, /PRIVATE/);
      return [item.op, item.outcome, item.notable, text.split("\n")[0]];
    };
    const clear = { reject: false, findings: [] };
    const evidence = (verdict) => ({ version: 1, verdict, items: [], checksNotRun: [secret] });
    for (const [verdict, outcome] of [
      ["clarify", "needs-evidence"],
      ["approve", "verified"],
      [undefined, "verified"],
    ]) {
      const [, shown, notable, text] = read("landing", {
        ...clear,
        ...(verdict && { reviewEvidence: evidence(verdict) }),
      });
      assert.deepEqual([shown, notable], [outcome, true]);
      assert.ok(text.includes(" build review " + outcome));
    }
    const { revision } = all["correction-limit"].board;
    for (const [fields, outcome] of [
      [{ pass: undefined, unavailable: true }, "unavailable"],
      [{ pass: undefined }, "unknown"],
      [{ pass: false }, "failed"],
    ])
      assert.deepEqual(read("correction-limit", fields), [
        "check",
        outcome,
        true,
        "r" + revision + " build check " + outcome,
      ]);
    for (const op of ["answer", "dispute"])
      assert.deepEqual(read("correction-limit", { op, question: secret, findings: [secret] }), [
        op,
        null,
        true,
        "r" + revision + " build " + op,
      ]);
    // This core has nothing structured to report unless its gate supplies a disposition.
    for (const { board, snapshot } of Object.values(all))
      for (const item of snapshot.tasks.items) {
        const known = board.tasks.every((t) => Array.isArray(t.reviews));
        if (known) assert.equal(item.reviews.evidence !== null, structured, item.id);
      }
  });

  test("structured review evidence is reported as counts that match the gate", {
    skip: !structured && "this core records no structured review evidence",
  }, () => {
    const start = (limits) => {
      const t = team({ limit: 5 });
      const tasks = [work("build"), review("review", "build")];
      t.send("propose", { tasks, ...(limits && { limits }) });
      const { key, digest, limitsDigest } = t.s.proposal;
      t.send("approve", {
        proposal: key,
        reason: secret,
        ...(limits && { proposalDigest: digest, limitsDigest }),
      });
      return t;
    };
    const ready = () => {
      const t = start();
      t.run("build");
      t.on("build", "check", { pass: true });
      t.on("build", "accept", { reason: secret });
      t.run("review");
      return t;
    };
    let proofs = 0;
    const judge = (t, verdict, ...items) =>
      t.on("build", "review", {
        reviewer: "native-thread-review",
        reviewerAttempt: t.last("review").key,
        reject: verdict === "block",
        findings: items.filter((i) => i.disposition === "blocker").map((i) => i.id),
        proof: secret + ++proofs,
        reviewEvidence: { version: 1, verdict, items, checksNotRun: [secret] },
      });
    const blocker = (id, probe = 1) => ({
      id,
      disposition: "blocker",
      ...{ actor: "lead", entryPoint: "cli", source: "board", impact: secret, control: "other" },
      ...{ expected: "one", observed: "two " + probe, steps: ["run it"], evidence: ["probe"] },
      ...{ runs: 1, failures: 1, method: "controlled" },
    });
    const read = (t) => {
      const { item, text, snapshot } = latest(t.s);
      const build = task(snapshot, "build");
      const { disposition: d, action } = integrationStatus(t.s, "build");
      const { evidence, verdict } = build.reviews;
      assert.deepEqual(evidence, {
        requested: d.needsEvidence.length,
        disputed: d.disputed.length,
        observations: d.observations.length,
        checksNotRun: d.checksNotRun,
      });
      const { checks } = build.evidence;
      assert.equal(checks, d.check === "missing" ? "none" : d.check);
      assert.equal(verdict, d.status === "approved" ? "verified" : d.status);
      assert.equal(build.next, action);
      const shown = JSON.stringify(snapshot) + formatStatus(snapshot) + text;
      assert.doesNotMatch(shown, /PRIVATE|sk-|someone|clock-skew/);
      assert.ok(formatStatus(snapshot).includes("checks " + checks + ", review " + verdict));
      return [item.outcome, item.requires, verdict, build.blockers];
    };
    const ask = { id: "clock-skew", disposition: "needs-evidence", reason: secret };
    let t = ready();
    judge(t, "clarify", ask, { id: "naming", disposition: "observation", reason: secret });
    const asked = ["needs-evidence", null, "needs-evidence", ["evidence-requested"]];
    assert.deepEqual(read(t), asked);
    const { key, reviewer, reviewerAttempt } = t.s.tasks[0].clarifications[0];
    const by = { reviewer, reviewerAttempt, reason: secret };
    t.on("build", "answer", { ...by, review: key, question: "clock-skew" });
    assert.deepEqual(read(t), [null, null, "none", []]);
    t = ready();
    judge(t, "approve");
    assert.deepEqual(read(t), ["verified", null, "verified", []]);

    t = start();
    t.run("build");
    t.on("build", "check", { pass: true });
    t.on("build", "check", { unavailable: true });
    assert.deepEqual(read(t), ["unavailable", null, "none", ["check-unavailable"]]);
    t.on("build", "check", { pass: true });
    assert.deepEqual(read(t), ["passed", null, "none", []]);

    // A dispute leaves the rejection in place. New evidence for it is not another finding.
    t = ready();
    judge(t, "block", blocker("one"), blocker("two"), blocker("three"));
    assert.deepEqual(read(t), ["rejected", null, "rejected", ["review-rejected"]]);
    const [first] = t.s.tasks[0].reviews;
    const contested = { review: first.key, findings: ["one", "two", "three"], reason: secret };
    t.on("build", "dispute", contested);
    const disputed = ["review-rejected", "finding-disputed"];
    assert.deepEqual(read(t), [null, null, "rejected", disputed]);
    judge(t, "block", blocker("one", 2));
    assert.deepEqual(read(t).slice(0, 2), ["rejected", null]);
    judge(t, "block", blocker("four"));
    assert.deepEqual(read(t).slice(0, 2), ["rejected", "assessment"]);
    // Withdrawn findings do not count towards an assessment.
    t = ready();
    judge(t, "block", blocker("one"), blocker("two"), blocker("three"));
    const { key: withdrawn } = t.s.tasks[0].reviews[0];
    t.on("build", "resolve", { review: withdrawn, reviewer, reason: secret });
    judge(t, "block", blocker("four"), blocker("five"));
    assert.deepEqual(read(t).slice(0, 2), ["rejected", null]);

    // Approved launch limits are part of the approval that a new attempt relies on.
    t = start({ maxLaunches: 9 });
    t.reserve("build");
    t.launch("build");
    t.finish("build", result, "failed");
    assert.deepEqual(read(t).at(-1), ["attempt-failed"]);
  });

  test("a review from before structured evidence does not hide a new assessment", () => {
    const { board, snapshot, transitions } = all.upgraded;
    const lines = (s, from) => {
      const { changes } = statusSnapshot(s, { since: cursor(s, from) });
      assert.deepEqual(
        statusSnapshot(JSON.parse(compactBoard(s)), { since: cursor(s, from) }).changes,
        changes,
      );
      return changes.items.map((c) => [c.outcome, c.requires]);
    };
    const start = board.revision - 3;
    const verdicts = [["rejected", null], ["rejected", "assessment"]];
    assert.deepEqual(lines(board, start + 1), verdicts);
    // The approval itself reads the same, whether or not the cursor includes it.
    assert.deepEqual(lines(board, start), [["verified", null], ...verdicts]);
    assert.equal(
      transitions,
      [1, 0]
        .map((n) => "r" + (board.revision - n) + " build review rejected")
        .join("\n") + "; assessment required",
    );
    assert.equal(integrationStatus(board, "build").action, "assess");
    assert.deepEqual(task(snapshot, "build").next, "assess");
    // The control has no earlier review at all.
    const { key: attempt, commit } = board.tasks[0].attempts[0];
    const judge = (s, ...findings) =>
      act(s, "review", {
        ...{ id: "build", attempt, commit, proof: secret + s.revision },
        ...judgement(s.tasks[1].attempts[0], ...findings),
      });
    const bare = structuredClone(board);
    bare.history.splice(-3);
    bare.revision -= 3;
    Object.assign(bare.tasks[0], { state: "accepted", reviews: [], rejections: 0, hold: false });
    Object.assign(bare.tasks[1], { state: "completed", stale: false });
    const control = judge(judge(bare, "one", "two", "three"), "four");
    assert.deepEqual(lines(control, start), verdicts);

    // An old rejection still counts, and so does its place among four rejections.
    const old = unstructured(judge(bare, "one", "two", "three"));
    assert.deepEqual(lines(judge(old, "four"), start), verdicts);
    assert.deepEqual(lines(judge(old, "four", "five"), start), verdicts);
    // Four findings of old advice already required an assessment, and it was given.
    const four = { reject: false, reviewerAttempt: undefined, findings: ["1", "2", "3", "4"] };
    const advised = unstructured(judge(bare), four);
    advised.tasks[0].hold = true;
    assert.deepEqual(lines(advised, start), [["advisory", "assessment"]]);
    assert.deepEqual(lines(judge(advised, "new"), start), [
      ["advisory", "assessment"],
      ["rejected", null],
    ]);
    const model = { model: "gemini-4", reviewer: "fresh", hold: false, proof: secret };
    const assessed = act(advised, "assess", { id: "build", attempt, commit, ...model });
    assert.deepEqual(lines(judge(assessed, "new"), start), [
      ["advisory", "assessment"],
      ["cleared", null],
      ["rejected", null],
    ]);
    // A verdict that the board does not have, or that claims evidence it lacks, proves nothing.
    const absent = structuredClone(board);
    absent.tasks[0].reviews.shift();
    const invalid = structuredClone(board);
    const record = invalid.history.at(-3);
    record.payload = JSON.stringify({ ...JSON.parse(record.payload), reviewEvidence: {} });
    for (const s of structured ? [absent, invalid] : [])
      assert.deepEqual(lines(s, start + 1), Array(2).fill(["rejected", "unknown"]));
  });

  test("a run result is separate from the result of the attempt, in both orders", () => {
    const start = follow(all.working.board);
    const read = (s) => {
      const { item, text } = latest(s);
      assert.equal(item.outcome, s.tasks[0].state);
      return [item.outcome, item.run.number, item.run.status, text.split("\n")[0]];
    };
    const early = evidence(start, { status: "failed" });
    assert.deepEqual(read(early), [
      "running",
      1,
      "failed",
      "r15 running reconcile running; run 1 of 2 failed",
    ]);
    assert.deepEqual(read(evidence(early, { ...second, status: "completed" })).slice(0, 3), [
      "completed",
      2,
      "completed",
    ]);
    const newest = evidence(start, { ...second, status: "completed" });
    assert.deepEqual(read(newest), [
      "running",
      2,
      "completed",
      "r15 running reconcile running; run 2 of 2 completed",
    ]);
    assert.deepEqual(read(evidence(newest, { status: "failed" })), [
      "completed",
      1,
      "failed",
      "r16 running reconcile completed; run 1 of 2 failed",
    ]);
    // The newest run decides, so its failure stands after an older completion.
    const lost = evidence(evidence(start, { ...second, status: "failed" }), {
      status: "completed",
    });
    assert.deepEqual(read(lost).slice(0, 3), ["failed", 1, "completed"]);
    // An attempt with one run needs no extra detail unless the names differ.
    const { board } = all.working;
    assert.equal(read(evidence(board, { status: "failed" }))[3], "r14 running reconcile failed");
    assert.equal(
      read(evidence(board, { status: "interrupted" }))[3],
      "r14 running reconcile cancelled; run 1 of 1 interrupted",
    );
  });

  test("remote runs and halted work follow the board as well", () => {
    const read = (s) => {
      const { item } = latest(s);
      assert.equal(item.outcome, s.tasks[0].attempts[0].state);
      return [item.outcome, item.run.number, item.run.status, item.notable];
    };
    const t = team();
    t.plan(work("build", { host: "windows" }));
    t.send("reserve", {
      id: "build",
      proposal: t.s.proposal.key,
      host: "windows",
      target: targets.codex,
      base,
      strategy: secret,
      why: secret,
    });
    t.launch("build");
    const remoteChild = { environmentId: "windows", threadId: "native-remote" };
    t.observe("build", "running", { childThreadId: undefined, remoteChild });
    const remote = (s, taskId, runId, status) =>
      evidence(
        s,
        { taskId, childThreadId: undefined, childRunId: null, remoteChild, status },
        {
          remoteStop: {
            ...remoteChild,
            taskId,
            runId,
            active: false,
            queued: false,
            evidence: secret,
          },
        },
      );
    const next = follow(t.s);
    const done = remote(next, "native-next", "native-run", "completed");
    assert.deepEqual(read(done), ["running", 2, "completed", true]);
    const last = remote(done, "native-task-build", "native-first", "failed");
    assert.deepEqual(read(last), ["completed", 1, "failed", true]);

    // A halt and its cancellation receipts leave the attempt running until evidence arrives.
    const { taskId, key: attempt } = all.working.board.tasks[0].attempts[0];
    const halted = act(follow(all.working.board), "halt");
    const asked = act(halted, "cancel", { id: "running", attempt, taskId, status: "requested" });
    const first = evidence(asked, { status: "cancelled" });
    assert.deepEqual(read(first), ["running", 1, "cancelled", true]);
    const both = evidence(first, { ...second, status: "interrupted" });
    assert.deepEqual(read(both), ["cancelled", 2, "interrupted", true]);
  });

  test("a legacy run result counts only for a repeated task ID", () => {
    const { board } = all.working;
    const thread = board.tasks[0].attempts[0].childThreadId;
    for (const legacyRun of [
      { status: "completed", threadId: thread, runId: "different" },
      { status: "running" },
      { status: "completed" },
    ]) {
      const { item } = latest(evidence(board, { status: "failed" }, { legacyRun }));
      assert.deepEqual([item.outcome, item.run.status], ["failed", "failed"]);
    }
    // Older boards could reuse a task ID and hold runs that no event describes.
    const old = structuredClone(board);
    const a = old.tasks[0].attempts[0];
    a.runId = "one";
    a.followups = [{ taskId: a.taskId, runId: "two" }];
    const run = (s, runId, status) =>
      evidence(
        s,
        {
          childRunId: "one",
          status: "cancelled",
          latestTerminalRunId: "two",
          latestTerminalStatus: "completed",
        },
        { legacyRun: { threadId: thread, runId, status } },
      );
    for (const order of [
      [["one", "cancelled"], ["two", "completed"]],
      [["two", "completed"], ["one", "cancelled"]],
    ]) {
      const first = run(old, ...order[0]);
      const last = run(first, ...order[1]);
      for (const [s, [id, status], state] of [
        [first, order[0], "running"],
        [last, order[1], "completed"],
      ]) {
        const { item } = latest(s);
        assert.equal(s.tasks[0].state, state);
        const number = id === "one" ? 1 : 2;
        assert.deepEqual([item.outcome, item.run], [state, { number, total: 2, status }]);
      }
    }
    // The same holds for an outcome without an event, but not for an unreadable one.
    const newest = (outcome) => {
      const s = follow(board);
      s.tasks[0].attempts[0].outcome = outcome;
      return latest(evidence(s, { ...second, status: "completed" })).item;
    };
    const { outcome, run: about } = newest({ status: "failed", source: "wake", key: "gone" });
    assert.deepEqual([outcome, about.number, about.status], ["completed", 2, "completed"]);
    assert.equal(newest(undefined).outcome, "running");
    assert.equal(newest({ status: "failed", source: "wake", key: " " }).outcome, "unknown");
  });

  test("a history that does not lead to the recorded state proves no outcome", () => {
    const { board, request } = all.reordered;
    const read = (edit) => {
      const s = structuredClone(board);
      edit(s.tasks[0].attempts[0], s);
      const { changes } = statusSnapshot(s, request);
      return changes.items?.map((c) => [c.outcome, c.run.status ?? c.run, c.notable]) ?? changes;
    };
    assert.deepEqual(read(() => {}), [
      ["running", "completed", true],
      ["completed", "failed", true],
    ]);
    const patch = (s, fields) => {
      const last = s.history.at(-1);
      last.payload = JSON.stringify({ ...JSON.parse(last.payload), ...fields });
    };
    const unknown = Array(2).fill(["unknown", "unknown", true]);
    for (const edit of [
      (a) => (a.state = "failed"),
      (a) => (a.outcome = {}),
      (a) => (a.outcome.status = "completed"),
      (a) => (a.outcome.key = " "),
      (a) => (a.followups = []),
      (a, s) => (s.tasks[0].attempts = []),
      (a, s) => patch(s, { native: undefined }),
      (a, s) => patch(s, { native: { taskId: "other", status: "failed" } }),
    ])
      assert.deepEqual(read(edit), unknown, String(edit));
    // Outcomes depend on every earlier record, so an unreadable one needs a full resync.
    for (const edit of [
      (a, s) => (s.history[2].payload = "{"),
      (a, s) => ([s.history[5], s.history[6]] = [s.history[6], s.history[5]]),
    ])
      assert.deepEqual(read(edit), []);
  });

  test("every change matches what the board recorded at that revision", (t) => {
    // The core reads the clock when evidence arrives, so the test controls it.
    const { timers } = t.mock;
    timers.enable({ apis: ["Date"], now: Date.parse(now) });
    // Random real events. The policy decides which ones are valid.
    const walk = (seed) => {
      let n = seed;
      const random = (size) => {
        n = (n + 0x6d2b79f5) | 0;
        let x = Math.imul(n ^ (n >>> 15), 1 | n);
        x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
        return Math.floor((((x ^ (x >>> 14)) >>> 0) / 2 ** 32) * size);
      };
      const pick = (items) => items[random(items.length)];
      const dated = (offset) => ({ updatedAt: new Date(Date.now() + offset).toISOString() });
      const boards = [team({ limit: "unlimited" }).s];
      boards.push(act(boards[0], "propose", { tasks: [work("build")] }));
      boards.push(act(boards[1], "approve", { proposal: boards[1].proposal.key }));
      for (let i = 0; i < 150; i++) {
        const s = boards.at(-1);
        const [t] = s.tasks;
        const a = t.attempts.at(-1);
        const at = { id: "build", attempt: a?.key };
        const on = { ...at, commit: t.commit, proof: "p" + i };
        const run = a && pick([a, ...(a.followups ?? [])]);
        const steps = {
          reserve: () => ({
            ...at,
            proposal: s.proposal.key,
            target: targets.codex,
            base,
            strategy: "s" + i,
            why: "fit",
          }),
          launch: () => ({ ...at, proposal: s.proposal.key }),
          observe: () => ({
            ...at,
            state: pick(["running", "running", "waiting", "stopping"]),
            clientRequestId: a.clientRequestId,
            taskId: a.taskId ?? "native-" + i,
            childThreadId: "native-thread",
            ...(a.taskId && !random(3) && { followup: { taskId: "f" + i, runId: "r" + i } }),
          }),
          reconcile: () => ({
            ...at,
            source: "wake",
            commit: i.toString(16).padStart(40, "0"),
            result: secret,
            native: {
              taskId: run.taskId,
              childRunId: run.runId,
              childThreadId: a.childThreadId,
              status: pick([
                ...["running", "queued", "waiting"],
                ...["completed", "failed", "cancelled", "interrupted"],
              ]),
              hasPendingQuestion: pick([true, false, false, undefined]),
              // Undated, from before this evidence arrived, or from a clock that runs ahead.
              ...pick([{}, dated(-1500), dated(0), dated(1500)]),
              ...ended,
            },
            ...(!random(3) && { legacyRun: { status: pick(["completed", "running"]) } }),
          }),
          change: () => ({ ...at, commit: i.toString(16).padStart(40, "f") }),
          note: () => ({}),
        };
        const op = pick(Object.keys(steps));
        timers.tick(1000);
        try {
          boards.push(act(s, op, steps[op]()));
        } catch {
          // Not a valid step here.
        }
      }
      return boards;
    };
    const seen = {};
    const tally = (name) => (seen[name] = (seen[name] ?? 0) + 1);
    for (let seed = 1; seed <= 40; seed++) {
      // Exercise review sequences on their own approved, completed reviewer.
      const reviews = [structuredClone(all.landing.board)];
      const ids = Array.from({ length: 4 }, (_, i) => "case-" + seed + "-" + i);
      while (ids.length) {
        const board = reviews.at(-1);
        const { key: attempt, commit } = board.tasks[0].attempts.at(-1);
        const reviewer = board.tasks[1].attempts.at(-1);
        reviews.push(act(board, "review", {
          id: "build", attempt, commit, proof: "case " + ids.length,
          ...verdict(reviewer, ids.splice(0, 1 + seed % 3)),
        }));
      }
      for (const boards of [walk(seed), reviews]) {
        const final = boards.at(-1);
        const items = [];
        for (let since = cursor(final, 0), more = true; more; ) {
          const { changes } = statusSnapshot(final, { since, changeLimit: 7 });
          assert.equal(changes.status, "changes");
          items.push(...changes.items);
          ({ next: since, more } = changes);
        }
        const compact = JSON.parse(compactBoard(final));
        // By now every clock that ran ahead has been overtaken.
        timers.tick(3600000);
        for (const [i, s] of boards.entries()) {
          const { item } = latest(s);
          const name = "seed " + seed + " revision " + s.revision + " " + item.op;
          // Reading it later, from the final or compacted board, changes nothing.
          assert.deepEqual(items[s.revision - 1], item, name);
          const since = cursor(final, s.revision - 1);
          assert.deepEqual(
            statusSnapshot(compact, { since, changeLimit: 1 }).changes.items[0],
            item,
            name,
          );
          const t = s.tasks[0];
          const { key } = s.history.at(-1);
          if (item.op === "reconcile") {
            const a = t.attempts.at(-1);
            const all = [a, ...(a.followups ?? [])];
            const settled = all.findIndex((run) => run.outcome?.key === key);
            assert.equal(item.outcome, a.state, name);
            assert.equal(item.run.total, all.length, name);
            if (settled >= 0) {
              assert.equal(item.run.number, settled + 1, name);
              assert.equal(item.run.status, all[settled].outcome.status, name);
              tally(a.state === "running" ? "partial" : "settled");
            } else if (item.notable) {
              assert.equal(a.state, "waiting", name);
              tally("question");
            } else tally("quiet");
            const before = boards[i - 1].tasks[0].state;
            if (before !== a.state && a.state === "waiting")
              assert.equal(item.notable, item.question || settled >= 0, name);
          } else assert.equal(item.run, null, name);
          if (item.op === "observe") {
            assert.equal(item.outcome, t.state, name);
            tally("observed");
          }
          if (item.op === "review") {
            const raised = Boolean(t.hold) && !boards[i - 1]?.tasks[0].hold;
            assert.equal(item.requires, raised ? "assessment" : null, name);
            assert.equal(item.notable, raised || ["verified", "rejected"].includes(item.outcome), name);
            tally(raised ? "raised" : "review");
          } else assert.equal(item.requires, null, name);
        }
      }
    }
    // The walks have to reach each case for the comparison to mean anything.
    for (const name of [
      ...["partial", "settled", "question", "quiet", "observed", "raised", "review"],
    ])
      assert.ok(seen[name] >= 10, name + " " + seen[name]);
  });

  test("a resolved block no longer asks for a correction-limit decision", () => {
    const { board } = all["correction-limit"];
    const { key: attempt, commit } = board.tasks[0].attempts[0];
    const on = (s, op, fields) =>
      act(s, op, { id: "build", attempt, commit, proof: secret, ...fields });
    const read = (s) => {
      const snapshot = statusSnapshot(s);
      const build = task(snapshot, "build");
      const kinds = snapshot.decisions.items.map((d) => d.kind);
      const limited = build.blockers.includes("correction-limit");
      assert.equal(kinds.includes("correction-limit"), limited);
      assert.equal(/correction-limit/.test(formatStatus(snapshot)), limited);
      return { kinds, blockers: build.blockers, next: build.next };
    };
    const checked = on(board, "check", { pass: true });
    assert.deepEqual(read(checked), { kinds: [], blockers: [], next: "accept" });
    assert.equal(on(checked, "accept").tasks[0].state, "accepted");
    assert.deepEqual(read(act(checked, "pause")).kinds, ["resume"]);

    // The first objection was on the previous commit. A new one blocks this result.
    const accepted = on(checked, "accept");
    const next = prepareReviewer(accepted);
    const reject = verdict(next.tasks[1].attempts.at(-1), ["other-question"]);
    const rejected = on(next, "review", reject);
    assert.deepEqual(read(rejected), {
      kinds: ["correction-limit"],
      blockers: ["review-rejected", "correction-limit"],
      next: "limit",
    });
    const review = rejected.tasks[0].reviews.at(-1).key;
    const withdrawn = on(rejected, "resolve", { review, reviewer: reject.reviewer });
    assert.deepEqual(read(withdrawn), { kinds: [], blockers: [], next: "accept" });
    // A withdrawal does not excuse a failed check, nor a passing check an objection.
    const failed = on(rejected, "check", { pass: false });
    const half = on(failed, "resolve", { review, reviewer: reject.reviewer });
    assert.deepEqual(read(half).blockers, ["check-failed", "correction-limit"]);
    const passed = on(failed, "check", { pass: true });
    assert.deepEqual(read(passed).blockers, ["review-rejected", "correction-limit"]);

    // A suspension hides the gate's reason but not a block that still applies.
    for (const op of ["pause", "halt"]) {
      const { kinds, next } = read(act(board, op));
      assert.deepEqual([kinds, next], [["resume", "correction-limit"], "stop"]);
    }
    // Missing evidence cannot show that the block was resolved.
    for (const list of ["checks", "reviews"]) {
      const s = structuredClone(checked);
      delete s.tasks[0][list];
      assert.deepEqual(read(s).kinds, ["correction-limit"]);
    }
  });

  test("options beyond the shown ones are counted", () => {
    const read = (n, shape) => {
      const s = structuredClone(all.working.board);
      const pairs = Array.from({ length: n }, (_, i) => ["option" + i, true]);
      const value = shape(pairs);
      s.tasks[0].attempts[0].target.options = value;
      s.tasks[0].attempts[0].actualOptions = value;
      const snapshot = statusSnapshot(s);
      const line = formatStatus(snapshot).split("\n").find((l) => l.startsWith("- running"));
      return { ...task(snapshot, "running").model, line };
    };
    const rows = (pairs) => pairs.map(([id, value]) => ({ id, value }));
    for (const shape of [rows, Object.fromEntries])
      for (const [n, omitted, text] of [
        [0, 0, ""],
        [10, 0, ""],
        [11, 1, " and 1 more option"],
        [13, 3, " and 3 more options"],
      ]) {
        const { requested, confirmed, line } = read(n, shape);
        for (const side of [requested, confirmed]) {
          assert.equal(Object.keys(side.options).length, Math.min(n, 10));
          assert.equal(side.optionsOmitted, omitted);
        }
        assert.equal(line.split(" more option").length - 1, omitted ? 2 : 0);
        if (text) assert.ok(line.includes("option9=true" + text + ", confirmed "), line);
      }
  });

  test("confirmed options are shown without a confirmed model", () => {
    const read = (fields) => {
      const s = structuredClone(all.working.board);
      Object.assign(s.tasks[1].attempts[0], fields);
      const line = formatStatus(statusSnapshot(s)).split("\n").find((l) => /^- question/.test(l));
      return /, confirmed (.*?);/.exec(line)[1];
    };
    const actualOptions = Array.from({ length: 12 }, (_, i) => ({ id: "o" + i, value: true }));
    const shown = actualOptions.slice(0, 10).map((o) => " " + o.id + "=true").join("");
    assert.equal(read({ actualOptions }), "unknown" + shown + " and 2 more options");
    assert.equal(read({ actualOptions: { effort: "low" } }), "unknown effort=low");
    assert.equal(
      read({ actualOptions: { effort: "low" }, executedModel: "/Users/someone" }),
      "withheld effort=low",
    );
    assert.equal(
      read({ actualOptions: { effort: "low" }, executedModel: "sol" }),
      "sol effort=low",
    );
    for (const value of [undefined, [], "high", [null]])
      assert.equal(read({ actualOptions: value }), "unknown");
  });

  test("a combined report states the current situation once", () => {
    for (const [name, { snapshot, summary, transitions }] of Object.entries(all)) {
      const text = formatReport(snapshot);
      assert.ok(text.startsWith(summary), name);
      assert.equal(text.match(/pending decisions/gi)?.length ?? 0, +!!snapshot.decisions.total);
      assert.doesNotMatch(text, /^At revision/m);
      // Nothing else is lost, and the separate transitions keep their context.
      const events = transitions.split("\n").filter((l) => l && !l.startsWith("At revision"));
      assert.equal(text, [summary, events.join("\n")].filter(Boolean).join("\n\n"), name);
    }
    assert.match(all.proposed.transitions, /pending decisions: proposal\.$/);
    assert.match(formatReport(all.proposed.snapshot), /\n\nr2 proposal pending owner approval$/);
  });

  test("task pages stay bounded and restart when the board moves", () => {
    const t = team();
    t.plan(...Array.from({ length: 60 }, (_, i) => work("t" + i)));
    const ids = [];
    let after;
    do {
      const { tasks } = statusSnapshot(t.s, { after });
      assert.ok(tasks.items.length <= 25);
      ids.push(...tasks.items.map((item) => item.id));
      after = tasks.next;
    } while (after);
    assert.equal(new Set(ids).size, 60);
    assert.equal(ids.length, 60);
    const { next } = statusSnapshot(t.s).tasks;
    t.send("note", { reason: secret });
    const { tasks } = statusSnapshot(t.s, { after: next });
    assert.deepEqual([tasks.offset, tasks.resync, tasks.items[0].id], [0, true, "t0"]);
    const full = statusSnapshot(t.s, { taskLimit: 50, since: cursor(t.s, 0), changeLimit: 50 });
    assert.ok(Buffer.byteLength(JSON.stringify(full)) < 64 * 1024);
  });

  test("chat transitions skip routine progress", () => {
    assert.equal(formatTransitions(all.paused.snapshot), "");
    const { changes } = all.working.snapshot;
    assert.equal(changes.items.find((c) => c.outcome === "running").notable, false);
    assert.match(all.working.transitions, /question observe waiting/);
    assert.doesNotMatch(all.working.transitions, /observe running/);
    const { board } = all.blocked;
    const text = formatTransitions(statusSnapshot(board, { since: cursor(board, 0) }));
    assert.match(text, /permission granted 3/);
    assert.match(text, /build review rejected/);
    assert.doesNotMatch(text, /check passed|reserve/);
  });

  test("request parsing is strict and never echoes input", () => {
    const at = now;
    for (const bad of [
      null,
      [],
      { path: "/tmp/other" },
      { since: 3 },
      { since: { session: at } },
      { since: { session: at, revision: -1 } },
      { since: { session: at, revision: 1.5 } },
      { since: { session: "/tmp/other", revision: 1 } },
      { since: { session: at, revision: 1, mark: "zz" } },
      { since: { session: at, revision: 1, lead: "other" } },
      { after: { session: at, revision: 1 } },
      { changeLimit: 0 },
      { taskLimit: 51 },
      { taskLimit: "9" },
    ])
      assert.throws(() => parseStatusRequest(bad), { message: "Invalid status request" });
    assert.deepEqual(parseStatusRequest(), {
      since: undefined,
      after: undefined,
      changeLimit: 20,
      taskLimit: 25,
    });
  });
}
