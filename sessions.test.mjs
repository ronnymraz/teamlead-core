import { controlStatus, recoveryPlan } from "./teamlead-v2/controls.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hash } from "./teamlead-v2/files.mjs";
import { projectBoards } from "./teamlead-v2/sessions.mjs";

const alpha = { environment: "mac", project: "fixture", lead: "alpha" };
const beta = { ...alpha, lead: "beta" };
const target = { providerInstanceId: "codex", model: "sol", options: {} };
const catalog = {
  providers: [
    {
      providerInstanceId: "codex",
      driverKind: "codex",
      canRunChildTask: true,
      models: [{ id: "sol" }],
    },
  ],
};
const base = "a".repeat(40);
const task = {
  id: "work",
  title: "Inspect",
  role: "review",
  scope: "inspect",
  checks: "test",
  repository: "fixture",
  branch: "main",
  base,
  target,
  why: "fit",
};
const reserve = {
  id: "work",
  proposal: "k1",
  catalog,
  base,
  target,
  strategy: "first",
  why: "fit",
};

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "sessions-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  const path = (...parts) => join(root, ".teamlead/v2", ...parts);
  const read = (...parts) => fs.readFileSync(path(...parts), "utf8");
  function run(binding, args, input, file = "tl.mjs") {
    return execFileSync(
      process.execPath,
      [fileURLToPath(new URL("./teamlead-v2/" + file, import.meta.url)), ...args],
      {
        env: { PATH: process.env.PATH, T3CODE_THREAD_ID: binding?.lead },
        cwd: root,
        input,
        encoding: "utf8",
        stdio: "pipe",
      },
    );
  }
  const get = (binding, ...args) => JSON.parse(run(binding, args));
  const event = (binding, rev, op, extra) => ({
    ...binding,
    key: "k" + rev,
    rev,
    op,
    ...extra,
  });
  const send = (binding, ...fields) =>
    JSON.parse(run(binding, ["event"], JSON.stringify(event(binding, ...fields))));
  const init = (binding) => send(binding, 0, "init", { goal: "private " + binding.lead });
  const approve = (binding) => {
    send(binding, 1, "propose", { catalog, tasks: [task] });
    send(binding, 2, "approve", { proposal: "k1", reason: "owner" });
  };
  const recover = (binding) =>
    JSON.parse(
      run(
        binding,
        [],
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "teamlead_recover" },
        }),
        "stock.mjs",
      ),
    ).result;
  const hook = (binding, provider = "claude") =>
    JSON.parse(
      run(
        binding,
        [provider],
        JSON.stringify({ cwd: root, hook_event_name: "SessionStart" }),
        "hook.mjs",
      ),
    ).hookSpecificOutput?.additionalContext;
  return { root, path, read, run, get, event, send, init, approve, recover, hook };
}

test("legacy and new leads with identical keys and task IDs recover independently", (t) => {
  const { root, path, read, run, get, send, init, approve, recover, hook } = fixture(t);
  init(alpha);
  approve(alpha);
  send(alpha, 3, "pause", { reason: "owner" });
  fs.unlinkSync(path("sessions.json")); // A pre-index checkout.
  const legacy = ["board.json", "revision.txt", "BOARD.md"].map((name) => [name, read(name)]);
  assert.equal(get(null, "show").lead, alpha.lead);
  init(beta);
  approve(beta);
  const index = JSON.parse(read("sessions.json"));
  const id = hash(JSON.stringify([beta.environment, beta.project, beta.lead]));
  assert.deepEqual(index, {
    version: 2,
    sessions: [
      { id: "legacy", ...alpha, phase: "pause" },
      { id, ...beta, phase: "open" },
    ],
  });
  assert.deepEqual(
    get(beta, "show").tasks.map((task) => task.id),
    ["work"],
  );
  assert.throws(() => get(null, "show"), /Ambiguous/);
  assert.equal(get(null, "show", "--session", id).lead, beta.lead);
  assert.throws(() => get(alpha, "show", "--session", id), /No matching/);
  const worker = { lead: "worker" };
  assert.equal(get(worker, "show").revision, 0);
  assert.equal(get(worker, "handoff").board, null);
  assert.equal(run(worker, ["recover"]), "");
  assert.equal(hook(worker), undefined);
  assert.match(recover(worker).content[0].text, /No active/);
  assert.throws(() => run(worker, ["handoff", "digest"]), /owning/);
  send(beta, 3, "halt", { reason: "owner" });
  for (const [binding, phase] of [
    [alpha, "pause"],
    [beta, "halt"],
  ]) {
    const shell = run(binding, ["recover"]).trim();
    assert.match(shell, new RegExp("Phase " + phase + ".*explicit owner resume"));
    assert.doesNotMatch(shell, /private (alpha|beta)/);
    assert.equal(hook(binding), shell);
    assert.equal(recover(binding).content[0].text, shell);
    assert.equal(get(binding, "handoff").proposal.status, "approved");
  }
  send(beta, 4, "close", { reason: "owner" });
  assert.equal(hook(beta), undefined);
  assert.match(hook(beta, "codex"), /teamlead_recover/);
  assert.match(recover(beta).content[0].text, /No active/);
  const closed = get(beta, "show");
  const next = { goal: "second", key: "new" };
  send(beta, 0, "init", next);
  assert.equal(send(beta, 0, "init", next).revision, 1);
  const archive = closed.history[0].at.replaceAll(":", "-") + ".json";
  assert.deepEqual(JSON.parse(read("sessions", id, "history", archive)), closed);
  const stale = { reason: "old decision", session: closed.history[0].at };
  assert.throws(() => send(beta, 1, "halt", stale), /Session changed/);
  assert.throws(() => send(beta, 1, "halt", { reason: "missing session" }), /Session changed/);
  send(beta, 1, "note", { reason: "current", session: get(beta, "show").history[0].at });
  assert.deepEqual(
    projectBoards(root).map((s) => s.phase),
    ["pause", "open"],
  );
  for (const [name, original] of legacy) assert.equal(read(name), original);
});

test("a lost write reply and stale metadata never duplicate a reservation", (t) => {
  const { path, read, get, send, init, approve, recover } = fixture(t);
  init(alpha);
  init(beta);
  approve(beta);
  const { id } = get(beta, "sessions").find((entry) => entry.lead === beta.lead);
  const dir = path("sessions", id);
  // Fail after committing board.json but before the caller receives the reply.
  const md = join(dir, "BOARD.md");
  fs.unlinkSync(md);
  fs.symlinkSync(path("BOARD.md"), md);
  assert.throws(() => send(beta, 3, "reserve", reserve), /symbolic link/);
  fs.unlinkSync(md);
  fs.writeFileSync(path("sessions.json"), "torn");
  fs.writeFileSync(join(dir, "revision.txt"), "stale");
  assert.match(recover(beta).content[0].text, /Reconcile saved reservations/);
  assert.equal(get(beta, "handoff").reconcile[0].recordedState, "reserved");
  assert.equal(send(beta, 3, "reserve", reserve).revision, 4);
  assert.equal(JSON.parse(read("sessions.json")).sessions.length, 2);
  assert.match(read("sessions", id, "revision.txt"), /\/4$/);
  send(beta, 4, "launch", {
    id: "work",
    attempt: "k3",
    proposal: "k1",
    catalog,
    session: get(beta, "show").history[0].at,
  });
  assert.throws(() => send(beta, 5, "reserve", { ...reserve, attempt: "k3" }), /attempt/);
  send(beta, 5, "halt", { reason: "owner" });
  assert.match(recover(beta).content[0].text, /Phase halt/);
  assert.equal(get(beta, "handoff").reconcile[0].recordedState, "unknown");
  assert.throws(() => send(beta, 6, "resume", { reason: "owner resumed" }), /Reconcile/);
  assert.throws(() => send(beta, 6, "reserve", { ...reserve, attempt: "k3" }), /suspended/);
  send(beta, 6, "observe", {
    id: "work",
    attempt: "k3",
    state: "running",
    clientRequestId: get(beta, "show").tasks[0].attempts[0].clientRequestId,
    taskId: "native",
    childThreadId: "child",
  });
  const attempts = get(beta, "show").tasks[0].attempts;
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].taskId, "native");
});

test("bind discovery to all three opaque IDs, reject ambiguous recovery and unsafe paths", (t) => {
  const { get, init, path, run, event, recover } = fixture(t);
  const a = { ...alpha, lead: "../alpha%2Fb" };
  const b = { ...a, environment: "other" };
  const c = { ...a, project: "other" };
  for (const binding of [a, b, c]) init(binding);
  assert.throws(() => get(a, "show"), /Ambiguous/);
  assert.throws(() => run(a, ["recover"]), /Ambiguous/);
  assert.equal(recover(a).isError, true);
  const entries = get(a, "sessions");
  assert.equal(entries.length, 3);
  for (const { id, environment, project } of entries) {
    const state = get(a, "show", "--session", id);
    assert.equal(state.environment, environment);
    assert.equal(state.project, project);
  }
  assert.throws(() => get(a, "show", "--session", "../alpha"), /No matching/);
  const batch = [event(a, 1, "note", { reason: "a" }), event(b, 2, "note", { reason: "b" })];
  assert.throws(() => run(a, ["event"], JSON.stringify(batch)), /single session/);
  assert.throws(() => init({ ...a, project: "bad\nID" }), /Invalid/);
  fs.symlinkSync(path(), path("sessions", "a".repeat(64)));
  assert.throws(() => get(a, "sessions"), /symbolic link/);
});

test("paged boards have separate UTF-8 continuations and only matching digests are linked", (t) => {
  const { read, run, get, send, init } = fixture(t);
  const now = new Date();
  const date = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const digests = [];
  for (const binding of [alpha, beta]) {
    init(binding);
    const digest = run(binding, ["handoff", "digest"]);
    const name = "sessions/" + date + "-" + binding.lead + ".md";
    run(binding, ["memory", "digest", name, "new"], digest);
    digests.push({ name, digest });
    send(binding, 1, "note", { reason: (binding === alpha ? "🧩" : "🚀").repeat(270000) });
  }
  const index = JSON.parse(read("sessions.json"));
  for (const [i, { id }] of index.sessions.entries()) {
    const dir = id === "legacy" ? [] : ["sessions", id];
    const text = read(...dir, "board.json");
    const prefix = new TextDecoder().decode(Buffer.from(text).subarray(0, 1024 * 1024), {
      stream: true,
    });
    assert.equal(prefix + read(...dir, "board-1.txt"), text);
    const { pageHash, ...state } = JSON.parse(text);
    assert.equal(pageHash, hash(JSON.stringify(state, null, 2) + "\n"));
    const report = get(state, "handoff");
    assert.equal(report.latestDigest.path, digests[i].name);
    assert.equal(report.latestDigest.boardMatches, false);
  }
  const revision = get(beta, "memory", "read", digests[0].name).revision;
  assert.throws(
    () => run(beta, ["memory", "digest", digests[0].name, revision], digests[1].digest),
    /Different session/,
  );
});

test("a closed binding stays inspectable without blocking the new lead", (t) => {
  const { init, send, get, hook, recover } = fixture(t);
  init(alpha);
  send(alpha, 1, "close", { reason: "correct binding" });
  const replacement = { ...alpha, environment: "new" };
  init(replacement);
  assert.equal(get(alpha, "show").environment, "new");
  assert.equal(get(alpha, "show", "--session", "legacy").phase, "closed");
  assert.match(hook(alpha), /Phase open/);
  assert.match(recover(alpha).content[0].text, /Phase open/);
  send(replacement, 1, "close", { reason: "done" });
  assert.throws(() => get(alpha, "show"), /Ambiguous/);
  assert.match(recover(alpha).content[0].text, /No active/);
  assert.equal(hook(alpha), undefined);
});

test("a broken peer cannot prevent a targeted halt or permit a new reservation", (t) => {
  const { path, init, get, approve, send, read, hook, recover } = fixture(t);
  init(alpha);
  init(beta);
  approve(beta);
  const { id } = get(beta, "sessions").find((item) => item.lead === beta.lead);
  const before = read("sessions.json");
  fs.writeFileSync(path("board.json"), "torn");
  assert.throws(() => send(beta, 3, "reserve", reserve), /board\.json/);
  assert.equal(send(beta, 3, "halt", { reason: "owner" }).phase, "halt");
  assert.equal(get(beta, "show", "--session", id).phase, "halt");
  assert.match(hook(beta), /Phase halt/);
  assert.match(recover(beta).content[0].text, /Phase halt/);
  assert.match(recover(alpha).content[0].text, /Cannot verify/);
  assert.equal(send(beta, 4, "close", { reason: "owner" }).phase, "closed");
  const listing = get(beta, "sessions");
  assert.equal(listing.find((entry) => entry.id === id).phase, "closed");
  assert.match(listing.find((entry) => entry.id === "legacy").error, /board.json/);
  assert.equal(read("board.json"), "torn");
  const expected = JSON.parse(before);
  expected.sessions.find((entry) => entry.id === id).phase = "closed";
  assert.deepEqual(JSON.parse(read("sessions.json")), expected);
});

test("a local owner can stop a reserved launch while the lead is offline", (t) => {
  const { init, approve, send, run, event, get, recover } = fixture(t);
  for (const lead of [alpha, beta]) {
    init(lead);
    approve(lead);
    send(lead, 3, "reserve", reserve);
  }
  const before = get(alpha, "show");
  const peer = get(beta, "show");
  const session = before.history[0].at;
  const launch = { session, proposal: "k1", id: "work", attempt: "k3", catalog };
  const stop = event(alpha, 3, "pause", { session, key: "owner-stop", reason: "owner" });
  assert.throws(() => run(beta, ["event"], JSON.stringify(stop)), /owning/);
  assert.throws(() => send(alpha, 3, "pause", { ...stop, session: "old" }), /Session changed/);
  assert.throws(() => send(alpha, 3, "pause", { ...stop, session: undefined }), /changed/);
  assert.equal(JSON.parse(run(null, ["event"], JSON.stringify(stop))).phase, "pause");
  assert.throws(() => send(alpha, 4, "launch", launch), /changed/);
  assert.throws(() => send(alpha, 5, "launch", launch), /suspended/);
  assert.equal(controlStatus(get(alpha, "show")).pending[0].cancellation, undefined);
  assert.equal(get(alpha, "show").tasks[0].state, "reserved");
  assert.match(recover(alpha).content[0].text, /Phase pause/);
  assert.equal(run({ lead: "chat" }, ["recover"]), "");
  assert.deepEqual(get(beta, "show"), peer);
  const peerSession = peer.history[0].at;
  assert.throws(
    () => send(beta, 4, "launch", { ...launch, session: peerSession, catalog: { providers: [] } }),
    /unavailable/,
  );
  assert.equal(send(beta, 4, "launch", { ...launch, session: peerSession }).occupied, 2);
  const peerAttempt = get(beta, "show").tasks[0].attempts[0];
  assert.notEqual(peerAttempt.clientRequestId, before.tasks[0].attempts[0].clientRequestId);
  assert.equal(peerAttempt.state, "unknown");
  const work = { id: "work", attempt: "k3", session: peerSession };
  send(beta, 5, "reconcile", {
    ...work,
    source: "reply",
    clientRequestId: peerAttempt.clientRequestId,
    native: { taskId: "n", childThreadId: "child", status: "running" },
  });
  send(beta, 6, "halt", { session: peerSession, reason: "owner" });
  send(beta, 7, "cancel", { ...work, taskId: "n", status: "requested" });
  const receipt = { ...work, source: "cancel", native: { taskId: "n", status: "cancelled" } };
  assert.throws(() => send(beta, 8, "reconcile", { ...receipt, request: "wrong" }), /receipt/);
  assert.throws(() => send(beta, 8, "reconcile", { ...receipt, request: "k7" }), /receipt/);
  assert.equal(
    send(beta, 8, "cancel", { ...work, taskId: "n", request: "k7", status: "cancel_requested" })
      .occupied,
    2,
  );
  assert.equal(
    send(beta, 9, "reconcile", {
      ...work,
      source: "recovery",
      native: {
        ...receipt.native,
        childThreadId: "child",
        workState: "result_available",
        hasPendingChildRuns: false,
      },
    }).occupied,
    1,
  );
  assert.equal(get(alpha, "show").phase, "pause");
});

test("a lost launch reply cannot dispatch twice, even after a delayed halt and restart", (t) => {
  const { init, approve, send, get, path, recover } = fixture(t);
  init(alpha);
  approve(alpha);
  send(alpha, 3, "reserve", reserve);
  const { session, pending } = controlStatus(get(alpha, "show"));
  const work = { session, id: "work", attempt: "k3" };
  const launch = { ...work, proposal: "k1", catalog };
  const md = path("BOARD.md");
  fs.unlinkSync(md);
  fs.symlinkSync(path("missing"), md);
  assert.throws(() => send(alpha, 4, "launch", launch), /symbolic link/);
  fs.unlinkSync(md);
  assert.equal(get(alpha, "show").tasks[0].state, "unknown");
  assert.throws(() => send(alpha, 4, "launch", launch), /already claimed/);
  assert.throws(() => send(alpha, 5, "launch", launch), /already claimed/);
  assert.throws(() => send(alpha, 5, "observe", { ...work, state: "failed" }), /Reconcile/);
  assert.throws(
    () => send(alpha, 5, "observe", { ...work, state: "cancelled", reason: "silence" }),
    /Reconcile/,
  );
  const stop = { session, key: "stop", reason: "owner" };
  assert.equal(send(alpha, 4, "halt", stop).phase, "halt");
  assert.equal(send(alpha, 4, "halt", stop).revision, 6);
  assert.equal(send(alpha, 4, "pause", { ...stop, key: "late" }).phase, "halt");
  assert.match(recover(alpha).content[0].text, /1 without task IDs.*still stopping/);
  assert.throws(() => send(alpha, 7, "resume", stop), /already used/);
  assert.throws(() => send(alpha, 7, "resume", { session, reason: "owner" }), /Reconcile/);
  assert.throws(
    () => send(alpha, 7, "cancel", { ...work, taskId: "invented", status: "requested" }),
    /mismatch/,
  );
  const native = { taskId: "n", childThreadId: "child", childRunId: "run", status: "running" };
  const reply = { ...work, source: "reply", native };
  assert.throws(() => send(alpha, 7, "reconcile", reply), /original launch/);
  send(alpha, 7, "reconcile", { ...reply, clientRequestId: pending[0].clientRequestId });
  assert.equal(controlStatus(get(alpha, "show")).pending[0].cancellation.status, "needed");
  const cancel = { ...work, taskId: "n", status: "requested" };
  send(alpha, 8, "cancel", cancel);
  assert.throws(() => send(alpha, 8, "cancel", cancel), /already claimed/);
  assert.throws(() => send(alpha, 9, "cancel", cancel), /already requested/);
  send(alpha, 9, "cancel", { ...cancel, status: "failed", request: "k8", reason: "offline" });
  assert.match(recover(alpha).content[0].text, /1 cancellation failures/);
  assert.throws(() => send(alpha, 10, "cancel", cancel), /already requested/);
  send(alpha, 10, "cancel", { ...cancel, request: "k8", reason: "link restored" });
  send(alpha, 11, "cancel", { ...cancel, request: "k10", status: "cancel_requested" });
  assert.throws(() => send(alpha, 12, "observe", { ...work, state: "cancelled" }), /Reconcile/);
  assert.equal(controlStatus(get(alpha, "show")).status, "stopping");
  const terminal = {
    ...native,
    status: "interrupted",
    workState: "result_available",
    hasPendingChildRuns: false,
  };
  const missed = { ...work, source: "recovery", native: terminal };
  const snapshot = get(alpha, "show");
  const plan = (signals) => recoveryPlan(snapshot, { ...alpha, session, signals });
  assert.deepEqual(plan([]).missed, []);
  assert.deepEqual(plan([native]).missed, []);
  assert.deepEqual(plan([{ ...terminal, taskId: "other" }]).missed, []);
  assert.match(plan([{ ...terminal, childRunId: "other" }]).conflicts[0].reason, /mismatch/);
  assert.throws(
    () => recoveryPlan(snapshot, { ...beta, session, signals: [terminal] }),
    /mismatch/,
  );
  assert.deepEqual(plan([terminal]).missed, [
    { id: "work", attempt: "k3", taskId: "n", status: "interrupted" },
  ]);
  assert.deepEqual(get(alpha, "show"), snapshot);
  for (const wrong of [
    { taskId: "other" },
    { childThreadId: "other" },
    { childRunId: "other" },
    { workState: "waiting_for_children" },
    { hasPendingChildRuns: true },
    { status: "cancel_requested" },
  ])
    assert.throws(() =>
      send(alpha, 12, "reconcile", { ...missed, native: { ...terminal, ...wrong } }),
    );
  assert.equal(send(alpha, 12, "reconcile", missed).occupied, 1);
  assert.equal(send(alpha, 12, "reconcile", missed).revision, 13);
  const stopped = get(alpha, "show");
  assert.equal(controlStatus(stopped).status, "stopped");
  assert.deepEqual(recoveryPlan(stopped, { ...alpha, session, signals: [terminal] }).missed, []);
  assert.equal(stopped.tasks[0].attempts[0].outcome.status, "interrupted");
  assert.throws(() => send(alpha, 13, "reconcile", { ...missed, source: "wake" }), /live attempt/);
  assert.throws(
    () => send(alpha, 12, "resume", { session, key: "stale", reason: "owner" }),
    /changed/,
  );
  assert.equal(send(alpha, 13, "resume", { session, reason: "owner" }).phase, "open");
  assert.throws(() => send(alpha, 14, "launch", launch), /already claimed/);
  assert.equal(get(alpha, "show").tasks[0].attempts.length, 1);
});

test("an older terminal wake cannot settle a live follow-up or discard its result", (t) => {
  const { init, approve, send, get } = fixture(t);
  init(alpha);
  approve(alpha);
  send(alpha, 3, "reserve", reserve);
  const session = get(alpha, "show").history[0].at;
  const work = { session, id: "work", attempt: "k3" };
  const ids = { taskId: "original", childThreadId: "child", runId: "first" };
  send(alpha, 4, "launch", { ...work, proposal: "k1", catalog });
  ids.clientRequestId = get(alpha, "show").tasks[0].attempts[0].clientRequestId;
  send(alpha, 5, "observe", { ...work, ...ids, state: "waiting", question: "go?" });
  send(alpha, 6, "observe", {
    ...work,
    state: "running",
    followup: { taskId: "next", runId: "second" },
  });
  send(alpha, 7, "halt", { session, reason: "owner" });
  const pending = () => controlStatus(get(alpha, "show")).pending.map((r) => r.taskId);
  assert.deepEqual(pending(), ["original", "next"]);
  send(alpha, 8, "cancel", { ...work, taskId: "next", status: "requested" });
  const native = {
    taskId: "original",
    childRunId: "first",
    childThreadId: "child",
    status: "cancelled",
    workState: "result_available",
    hasPendingChildRuns: false,
  };
  assert.equal(send(alpha, 9, "reconcile", { ...work, source: "wake", native }).occupied, 2);
  assert.deepEqual(pending(), ["next"]);
  assert.throws(() => send(alpha, 10, "resume", { session, reason: "owner" }), /Reconcile/);
  const latest = { ...native, taskId: "next", childRunId: "second", status: "completed" };
  const event = { ...work, source: "recovery", native: latest };
  assert.throws(() => send(alpha, 10, "reconcile", event), /exact result/);
  send(alpha, 10, "reconcile", { ...event, result: "finished before cancellation", commit: base });
  assert.deepEqual(pending(), []);
  assert.equal(get(alpha, "show").tasks[0].state, "completed");
  assert.equal(get(alpha, "show").phase, "halt");
});

test("pre-gate reservations require reconciliation, including evidence of a verified non-launch", (t) => {
  const { init, approve, send, get, path } = fixture(t);
  init(alpha);
  approve(alpha);
  send(alpha, 3, "reserve", reserve);
  const old = get(alpha, "show");
  delete old.tasks[0].attempts[0].clientRequestId;
  delete old.tasks[0].attempts[0].proposal;
  fs.writeFileSync(path("board.json"), JSON.stringify(old));
  const work = { session: old.history[0].at, id: "work", attempt: "k3" };
  assert.throws(() => send(alpha, 4, "launch", { ...work, proposal: "k1", catalog }), /Uncertain/);
  send(alpha, 4, "halt", { reason: "owner" });
  assert.throws(
    () =>
      send(alpha, 5, "observe", {
        ...work,
        taskId: "wrong",
        childThreadId: "wrong",
        state: "running",
      }),
    /legacy request/,
  );
  const absence = { ...work, state: "cancelled", reason: "unconfirmed" };
  assert.throws(() => send(alpha, 5, "observe", absence), /Reconcile/);
  send(alpha, 5, "observe", {
    ...absence,
    reason: "never sent",
    notLaunched: true,
    proof: "original request refused before submission",
  });
  assert.equal(send(alpha, 6, "resume", { session: work.session, reason: "owner" }).phase, "open");
});

test("an unused reservation can resume but cannot observe a launch that never happened", (t) => {
  const { init, approve, send, get } = fixture(t);
  init(alpha);
  approve(alpha);
  send(alpha, 3, "reserve", reserve);
  const session = get(alpha, "show").history[0].at;
  const work = { session, id: "work", attempt: "k3" };
  const ids = { taskId: "task", childThreadId: "thread", runId: "run" };
  for (const state of ["running", "completed"]) {
    assert.throws(
      () => send(alpha, 4, "observe", { ...work, ...ids, state, commit: base, result: "done" }),
      /launch/i,
    );
  }
  send(alpha, 4, "pause", { session, reason: "owner paused" });
  send(alpha, 5, "resume", { session, reason: "owner resumed" });
  send(alpha, 6, "launch", { ...work, proposal: "k1", catalog });
  assert.equal(get(alpha, "show").tasks[0].attempts[0].launch, "k6");
});

test("proposals and first dispatch bind the enabled provider driver", (t) => {
  const { init, send, approve } = fixture(t);
  init(alpha);
  const disabled = structuredClone(catalog);
  disabled.providers[0].models[0].enabled = false;
  assert.throws(
    () => send(alpha, 1, "propose", { catalog: disabled, tasks: [task] }),
    /unavailable/,
  );
  approve(alpha);
  const changed = structuredClone(catalog);
  changed.providers[0].driverKind = "replacement";
  assert.throws(
    () => send(alpha, 3, "reserve", { ...reserve, catalog: changed }),
    /driver changed/,
  );
});
