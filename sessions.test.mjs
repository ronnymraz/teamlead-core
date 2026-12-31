import { controlStatus, recoveryPlan } from "./teamlead-v2/controls.mjs";
import { restore, restoreAt } from "./teamlead-v2/recovery.mjs";
import { recoveryOptions } from "./teamlead-v2/supervision.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { clearCapacity } from "./simulated-capacity.mjs";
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
    ...(["reserve", "launch"].includes(op) && { capacity: clearCapacity(catalog) }),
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

test("return after a lost wake keeps follow-ups, dependencies and suspended leads separate", (t) => {
  const { init, send, run, get, read, path, recover } = fixture(t);
  init(alpha);
  init(beta);
  send(beta, 1, "halt", { reason: "owner" });
  const peer = get(beta, "show");
  const tasks = [task, { ...task, id: "free" }, { ...task, id: "later", deps: ["work"] }];
  send(alpha, 1, "propose", { catalog, tasks });
  send(alpha, 2, "approve", { proposal: "k1", reason: "owner" });
  send(alpha, 3, "reserve", reserve);
  const { session } = get(alpha, "controls");
  const work = { session, id: "work", attempt: "k3" };
  const { clientRequestId } = send(alpha, 4, "launch", { ...work, proposal: "k1", catalog });
  const ids = { taskId: "first", runId: "r1", childThreadId: "child" };
  send(alpha, 5, "observe", {
    ...work, ...ids, clientRequestId, state: "waiting", question: "private question",
  });
  const followup = { taskId: "next", runId: "r2" };
  send(alpha, 6, "observe", { ...work, state: "running", followup });
  // Simulate a restart on an older, pre-index board without waiting on a clock.
  const saved = get(alpha, "show");
  delete saved.runProtocol;
  saved.cap = 10;
  const old = Date.now() - 24 * 60 * 60_000;
  const historical = new Date(old).toISOString();
  for (const [i, row] of saved.history.entries()) {
    row.at = new Date(old + i).toISOString();
    const event = JSON.parse(row.payload);
    if (event.session) event.session = historical;
    row.payload = JSON.stringify(event);
  }
  fs.writeFileSync(path("board.json"), JSON.stringify(saved));
  fs.unlinkSync(path("sessions.json"));
  const legacy = read("board.json");
  assert.equal(get(alpha, "handoff").recovery.counts.stalled, 1);
  assert.match(run(alpha, ["recover"]), /1 stalled/);
  assert.equal(read("board.json"), legacy);
  assert.equal(fs.existsSync(path("sessions.json")), false);
  send(alpha, 7, "note", { reason: "back at my desk" });
  const before = read("board.json");
  const summary = read("supervision.json");
  assert.equal(JSON.parse(summary).recovery.stalled, 1);
  assert.doesNotMatch(summary, /private|r1|child|back at my desk/);
  const report = get(alpha, "handoff");
  assert.deepEqual(report.recovery.eligible, ["free"]);
  assert.match(report.recovery.blockers.find((b) => b.id === "later").reason, /Dependency/);
  assert.equal(report.progress.total, 3);
  assert.deepEqual(report.recovery.runs.map((r) => r.classification), ["waiting", "stalled"]);
  assert.equal(report.recovery.runs[1].lastActivityAt, saved.history[6].at);
  assert.match(recover(alpha).content[0].text, /1 stalled, 1 waiting/);
  const native = {
    taskId: ids.taskId,
    childThreadId: ids.childThreadId,
    childRunId: ids.runId,
    status: "completed",
    workState: "result_available",
    hasPendingChildRuns: false,
  };
  const plan = (...signals) =>
    JSON.parse(run(alpha, ["reconcile"], JSON.stringify({ ...alpha, session: historical, signals })));
  assert.equal(plan().missed.length, 0);
  const result = plan(native, native);
  assert.equal(result.missed.length, 1);
  assert.equal(result.conflicts.length, 0);
  assert.deepEqual(result.recovery.runs.map((r) => r.classification), ["missed", "stalled"]);
  assert.equal(plan(native, { ...native, status: "failed" }).recovery.counts.unknown, 1);
  assert.equal(read("board.json"), before);
  assert.equal(read("supervision.json"), summary);
  const event = { ...work, session: historical, source: "wake", native };
  send(alpha, 8, "reconcile", event);
  send(alpha, 8, "reconcile", event);
  assert.equal(plan(native).missed.length, 0);
  assert.equal(get(alpha, "controls").recovery.counts.stalled, 1);
  send(alpha, 9, "pause", { session: historical, reason: "owner" });
  for (const lead of [alpha, beta]) {
    const handoff = get(lead, "handoff");
    assert.equal(handoff.recovery.eligible, null);
    assert.match(handoff.nextActions.join(" "), /suspended/);
  }
  assert.deepEqual(get(beta, "show"), peer);
  assert.equal(get(alpha, "show").tasks[0].state, "running");
});

test("a linked host disconnect makes outstanding work unknown without releasing it", (t) => {
  const f = fixture(t);
  const { init, send, get, run, read } = f;
  const host = "linked";
  const link = (connected, epoch) => JSON.parse(run(alpha, ["host", "update"], JSON.stringify({
    environment: alpha.environment, host, epoch, connected, attempts: [],
    link: { environmentId: host, status: "reachable", epoch },
  })));
  init(alpha);
  const { epoch } = link(true, null);
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid",
    "commit", "-qm", "base", "--allow-empty"], { cwd: f.root });
  const linkedBase = execFileSync("git", ["rev-parse", "HEAD"], { cwd: f.root, encoding: "utf8" }).trim();
  send(alpha, 1, "propose", { catalog, tasks: [{ ...task, host, repository: "/linked/project", base: linkedBase }] });
  send(alpha, 2, "approve", { proposal: "k1", reason: "owner" });
  const remote = { ...catalog, environmentId: host };
  const resources = { byHost: { [host]: { catalog: remote } } };
  const { tickets } = JSON.parse(run(alpha, ["ready", "--stdin"], JSON.stringify(resources)));
  send(alpha, 3, "reserve", { ...reserve, base: linkedBase, host, ticket: tickets.work, catalog: remote });
  const { session } = get(alpha, "controls");
  const work = { session, id: "work", attempt: "k3" };
  const { clientRequestId } = send(alpha, 4, "launch", { ...work, proposal: "k1", catalog: remote });
  const remoteChild = { environmentId: host, threadId: "remote-thread" };
  send(alpha, 5, "observe", {
    ...work, clientRequestId, remoteChild, taskId: "n", runId: "r", state: "running",
  });
  assert.equal(get(alpha, "handoff").recovery.counts.active, 1);
  const { root, hook } = f;
  const common = join(root, ".git");
  const registry = join(common, "teamlead-v2-hosts.json");
  const saved = read("board.json");
  const board = JSON.parse(saved);
  const signal = {
    taskId: "n", remoteChild, childRunId: "r", status: "running", workState: "working",
    updatedAt: new Date().toISOString(), hasPendingChildRuns: false, hasPendingQuestion: false,
  };
  const snapshot = { ...alpha, session, signals: [signal] };
  const options = recoveryOptions({ root, common }, board);
  const verify = (connected) => {
    const expected = connected ? "active" : "unknown";
    for (const result of [
      controlStatus(board, options), recoveryPlan(board, snapshot, options),
      recoveryPlan(board, { ...snapshot, signals: [] }, options),
    ]) {
      assert.equal(result.recovery.runs[0].classification, expected);
      assert.equal(result.pending.length, 1);
    }
    const context = restore(board, alpha.lead, undefined, options);
    assert.match(context, connected ? /0 unknown/ : /1 unknown/);
    assert.equal(restoreAt(common, alpha.lead, "legacy"), context);
    assert.equal(hook(alpha), context);
    assert.equal(read("board.json"), saved);
  };
  verify(true);
  assert.equal(restoreAt(root, "other"), "");
  assert.equal(restoreAt(root, undefined), "");
  assert.equal(recoveryPlan(board, snapshot).recovery.counts.unknown, 1);
  assert.match(restore(board, alpha.lead), /1 unknown/);
  const backup = registry + ".saved";
  fs.renameSync(registry, backup);
  verify(false);
  fs.symlinkSync(backup, registry);
  verify(false);
  fs.unlinkSync(registry);
  fs.writeFileSync(registry, "{");
  verify(false);
  fs.renameSync(backup, registry);
  verify(true);
  link(false, epoch);
  verify(false);
  const before = read("board.json");
  const { recovery } = get(alpha, "handoff");
  assert.equal(recovery.counts.unknown, 1);
  assert.match(recovery.runs[0].reason, /disconnected/);
  assert.equal(get(alpha, "ready").seats.local, 2);
  assert.equal(read("board.json"), before);
  send(alpha, 6, "halt", { session, reason: "owner" });
  assert.equal(JSON.parse(read("supervision.json")).recovery.unknown, 1);
  assert.equal(get(alpha, "controls").status, "stopping");
});

test("v1 supervision drops only optional recovery counts at the UTF-8 byte cap", (t) => {
  const { init, read, send } = fixture(t);
  const binding = { ...alpha, project: "🚀".repeat(953) };
  init(binding);
  const before = JSON.parse(read("supervision.json"));
  assert.equal(before.version, 1);
  assert.equal(before.project, binding.project);
  assert.equal(before.recovery, undefined);
  assert.equal(before.incidents.total, 0);
  send(binding, 1, "halt", { reason: "owner" });
  assert.equal(JSON.parse(read("supervision.json")).revision, 2);
  assert.ok(Buffer.byteLength(read("supervision.json")) <= 4096);
});

test("delayed wakes preserve saved questions and handoff until newer evidence or settlement", (t) => {
  const { init, approve, send, get, path, read, run } = fixture(t);
  init(alpha);
  approve(alpha);
  send(alpha, 3, "reserve", reserve);
  const { session } = get(alpha, "controls");
  const work = { session, id: "work", attempt: "k3" };
  const { clientRequestId } = send(alpha, 4, "launch", { ...work, proposal: "k1", catalog });
  const ids = { taskId: "native", runId: "run", childThreadId: "child" };
  send(alpha, 5, "observe", {
    ...work, taskId: ids.taskId, childThreadId: ids.childThreadId, clientRequestId, state: "running",
  });
  const board = get(alpha, "show");
  const now = Date.now();
  const ago = (minutes) => new Date(now - minutes * 60000).toISOString();
  work.session = ago(600);
  for (const [i, row] of board.history.entries()) {
    row.at = ago(600 - i);
    const payload = JSON.parse(row.payload);
    if (payload.session) row.payload = JSON.stringify({ ...payload, session: work.session });
  }
  fs.writeFileSync(path("board.json"), JSON.stringify(board));
  const running = {
    taskId: ids.taskId, childRunId: ids.runId, childThreadId: ids.childThreadId,
    status: "running", workState: "working", hasPendingChildRuns: false,
  };
  const stale = { ...running, updatedAt: ago(200) };
  const wake = (rev, native, extra) =>
    send(alpha, rev, "reconcile", { ...work, source: "wake", native, ...extra });
  const verify = (state, classification, minutes, question) => {
    const [saved] = get(alpha, "show").tasks;
    assert.equal(saved.state, state);
    assert.equal(saved.attempts[0].state, state);
    assert.equal(saved.question, question);
    const handoff = get(alpha, "handoff");
    assert.equal(handoff.unfinished[0].question, question ?? undefined);
    assert.equal(handoff.nextActions.some((text) => text.includes("questions")), !!question);
    for (const report of [get(alpha, "controls"), handoff]) {
      assert.equal(report.recovery.runs[0].classification, classification);
      assert.equal(report.recovery.runs[0].lastActivityAt, ago(minutes));
    }
    assert.equal(JSON.parse(read("supervision.json")).recovery[classification], 1);
  };
  wake(6, running);
  verify("running", "stalled", 595, null);
  assert.equal(get(alpha, "controls").pending[0].runId, ids.runId);
  const question = "Which target?";
  wake(7, { ...running, updatedAt: ago(5), hasPendingQuestion: true }, { question });
  for (const [i, signal] of [stale, running].entries()) {
    const plan = JSON.parse(run(alpha, ["reconcile"], JSON.stringify({
      ...alpha, session: work.session, signals: [signal],
    })));
    assert.equal(plan.recovery.counts.waiting, 1);
    wake(8 + i, signal);
    verify("waiting", "waiting", 5, question);
  }
  wake(10, { ...running, updatedAt: ago(2) });
  wake(11, { ...stale, status: "waiting" }, { question });
  verify("running", "active", 2, null);
  wake(12, { ...stale, status: "completed", workState: "result_available" },
    { result: "verified", commit: base });
  assert.equal(get(alpha, "show").tasks[0].state, "completed");
  assert.deepEqual(get(alpha, "controls").pending, []);
});

test("controls and handoff attribute run-only progress without guessing from the latest follow-up", (t) => {
  const { init, approve, send, get, run } = fixture(t);
  init(alpha);
  approve(alpha);
  send(alpha, 3, "reserve", reserve);
  const { session } = get(alpha, "controls");
  const work = { session, id: "work", attempt: "k3" };
  const { clientRequestId } = send(alpha, 4, "launch", { ...work, proposal: "k1", catalog });
  const ids = { taskId: "original", runId: "r1", childThreadId: "child" };
  send(alpha, 5, "observe", { ...work, ...ids, clientRequestId, state: "running" });
  send(alpha, 6, "observe", {
    ...work, state: "running", followup: { taskId: "follow", runId: "r2" },
  });
  send(alpha, 7, "observe", { ...work, runId: "r1", state: "running" });
  send(alpha, 8, "observe", { ...work, state: "waiting", question: "Unattributed question" });
  const { history } = get(alpha, "show");
  const latest = {
    taskId: "follow", childRunId: "r2", childThreadId: "child",
    status: "running", workState: "working", hasPendingChildRuns: false,
  };
  const stale = { ...latest, updatedAt: history[7].at };
  const checkWait = () => {
    const [task] = get(alpha, "show").tasks;
    assert.equal(task.state, "waiting");
    assert.equal(task.question, "Unattributed question");
    assert.equal(task.attempts[0].executedModel, undefined);
    const handoff = get(alpha, "handoff");
    assert.equal(handoff.unfinished[0].question, task.question);
    assert.match(handoff.nextActions.join(" "), /Verify pending questions/);
    const recovery = run(alpha, ["recover"]);
    assert.match(recovery, /1 waiting at attempt level/);
    assert.doesNotMatch(recovery, /Unattributed/);
    const controls = get(alpha, "controls");
    assert.equal(controls.pending.length, 2);
    const plan = JSON.parse(run(alpha, ["reconcile"], JSON.stringify({
      ...alpha, session, signals: [stale, latest, stale],
    })));
    for (const { recovery } of [controls, handoff, plan]) {
      assert.deepEqual(recovery.waitingAttempts, [{ id: "work", attempt: "k3" }]);
      const rows = recovery.runs;
      assert.deepEqual(rows.map((row) => [row.runId, row.classification, row.lastActivityAt]), [
        ["r1", "active", history[7].at],
        ["r2", "active", history[6].at],
      ]);
    }
  };
  checkWait();
  for (const [i, native] of [stale, latest].entries())
    send(alpha, 9 + i, "reconcile", { ...work, source: "wake", native, executedModel: "stale" });
  checkWait();
  send(alpha, 11, "reconcile", {
    ...work, source: "wake", native: { ...latest, updatedAt: new Date().toISOString() },
  });
  assert.equal(get(alpha, "show").tasks[0].question, "Unattributed question");
  assert.equal(get(alpha, "controls").recovery.waitingAttempts.length, 1);
  const activity = get(alpha, "controls").recovery.runs[1].lastActivityAt;
  send(alpha, 12, "observe", { ...work, state: "waiting", question: "Unattributed again" });
  send(alpha, 13, "reconcile", {
    ...work, source: "wake",
    native: {
      taskId: ids.taskId, childRunId: ids.runId, childThreadId: ids.childThreadId,
      status: "completed", workState: "result_available", hasPendingChildRuns: false,
    },
  });
  assert.equal(get(alpha, "controls").recovery.runs[0].lastActivityAt, activity);
  assert.equal(get(alpha, "controls").recovery.waitingAttempts.length, 1);
  send(alpha, 14, "observe", { ...work, state: "waiting", question: "Which branch?" });
  const [remaining] = get(alpha, "controls").recovery.runs;
  assert.equal(remaining.runId, "r2");
  assert.equal(remaining.classification, "waiting");
});

test("CLI orders worker questions independently from local receipts across resume and follow-up", (t) => {
  const { init, approve, send, get, path, read, run } = fixture(t);
  init(alpha);
  approve(alpha);
  send(alpha, 3, "reserve", reserve);
  const work = { session: get(alpha, "controls").session, id: "work", attempt: "k3" };
  const { clientRequestId } = send(alpha, 4, "launch", { ...work, proposal: "k1", catalog });
  // Put launch in the past, leaving room for worker updates before first observe.
  const board = get(alpha, "show");
  const now = Math.floor(Date.now() / 1000) * 1000;
  const ago = (seconds) => new Date(now - seconds * 1000).toISOString();
  work.session = ago(600);
  for (const [i, row] of board.history.entries()) {
    row.at = ago(600 - i);
    const payload = JSON.parse(row.payload);
    if (payload.session) row.payload = JSON.stringify({ ...payload, session: work.session });
  }
  fs.writeFileSync(path("board.json"), JSON.stringify(board));
  let rev = 5;
  const record = (op, fields) => send(alpha, rev++, op, { ...work, ...fields });
  const ids = { taskId: "worker", runId: "first", childThreadId: "thread" };
  record("observe", { ...ids, state: "running", clientRequestId });
  const running = {
    taskId: ids.taskId, childRunId: ids.runId, childThreadId: ids.childThreadId,
    status: "running", workState: "working", hasPendingChildRuns: false,
  };
  const wake = (updatedAt, question, native = running) => record("reconcile", {
    source: "wake", question, native: { ...native, updatedAt, hasPendingQuestion: !!question },
  });
  // Give the synthetic worker room to make progress after a persisted undated question.
  const backdateReceipts = (start, seconds) => {
    const saved = get(alpha, "show");
    for (const [i, row] of saved.history.slice(start).entries()) row.at = ago(seconds - i);
    fs.writeFileSync(path("board.json"), JSON.stringify(saved));
  };
  const verify = (question, time) => {
    const [saved] = get(alpha, "show").tasks;
    const state = question ? "waiting" : "running";
    assert.equal(saved.state, state);
    assert.equal(saved.attempts[0].state, state);
    assert.equal(saved.question, question ?? null);
    const handoff = get(alpha, "handoff");
    assert.equal(handoff.unfinished[0].question, question);
    assert.equal(handoff.nextActions.some((a) => a.includes("pending questions")), !!question);
    for (const report of [handoff, get(alpha, "controls")]) {
      const row = report.recovery.runs.at(-1);
      assert.equal(row.classification, question ? "waiting" : "active");
      assert.equal(row.lastActivityAt, time);
    }
    assert.equal(JSON.parse(read("supervision.json")).recovery.waiting, Number(!!question));
    const recovery = run(alpha, ["recover"]);
    assert.match(recovery, new RegExp(Number(!!question) + " waiting"));
    assert.doesNotMatch(recovery + read("supervision.json"), /private question/);
  };
  wake(ago(120).replace(".000Z", "Z"), "private question 1");
  verify("private question 1", ago(120));
  wake(ago(120), "private question 2");
  wake(ago(120));
  verify("private question 2", ago(120));
  wake(undefined, "private question 2b");
  backdateReceipts(5, 119);
  // Replaying the same event key cannot give this question a new receipt.
  const persisted = get(alpha, "show").history.at(-1);
  send(alpha, rev - 1, "reconcile", JSON.parse(persisted.payload));
  assert.deepEqual(get(alpha, "show").history.at(-1), persisted);
  const next = rev;
  wake(ago(116));
  verify("private question 2b", ago(120));
  wake(ago(100));
  verify(undefined, ago(100));
  wake(undefined, "private question 3");
  wake(ago(99));
  verify("private question 3", ago(100));
  wake(undefined);
  wake(undefined, "private question 4");
  backdateReceipts(next, 101);
  wake(ago(110));
  wake(ago(97));
  verify("private question 4", ago(100));
  const future = ago(-3600);
  wake(future);
  verify("private question 4", ago(100));
  wake(ago(90));
  verify(undefined, ago(90));
  wake(future, "private question 5");
  verify("private question 5", ago(90));
  wake(undefined, "private question 5b");
  wake(ago(80));
  verify("private question 5b", ago(90));
  const saved = get(alpha, "show");
  const later = { now: now + 7200000 };
  const replay = controlStatus(saved, later);
  assert.equal(replay.recovery.runs[0].lastActivityAt, ago(90));
  assert.equal(replay.recovery.counts.waiting, 1);
  for (const delta of [-0.5, 0, 0.5]) {
    const updatedAt = ago(-3600 - delta);
    const { recovery } = recoveryPlan(saved, {
      ...alpha, session: work.session, signals: [{ ...running, updatedAt }],
    }, later);
    assert.equal(recovery.counts.waiting, Number(delta <= 0));
    assert.equal(recovery.runs[0].lastActivityAt, delta <= 0 ? ago(90) : updatedAt);
  }
  record("observe", { state: "unknown" });
  record("pause", { reason: "owner" });
  wake(ago(70));
  assert.equal(get(alpha, "show").tasks[0].question, "private question 5b");
  assert.throws(() => send(alpha, rev, "resume", { ...work, reason: "owner" }), /Reconcile/);
  wake(undefined);
  verify("private question 5b", ago(90));
  record("observe", { state: "running" });
  assert.equal(get(alpha, "show").tasks[0].question, null);
  assert.equal(record("resume", { reason: "owner" }).phase, "open");
  const followup = { taskId: "next", runId: "second" };
  record("observe", { state: "running", followup });
  wake(ago(75), "private question 6", {
    ...running, taskId: followup.taskId, childRunId: followup.runId,
  });
  wake(ago(60));
  verify("private question 6", ago(75));
  record("halt", { reason: "owner" });
  assert.throws(() => send(alpha, rev, "resume", { ...work, reason: "owner" }), /Reconcile/);
});

test("CLI preserves undated and local questions until newer progress or exact settlement", (t) => {
  const { init, approve, send, get, run, read } = fixture(t);
  init(alpha);
  approve(alpha);
  send(alpha, 3, "reserve", reserve);
  const session = get(alpha, "controls").session;
  const work = { session, id: "work", attempt: "k3" };
  const { clientRequestId } = send(alpha, 4, "launch", { ...work, proposal: "k1", catalog });
  const ids = { taskId: "native", runId: "run", childThreadId: "child" };
  send(alpha, 5, "observe", { ...work, ...ids, clientRequestId, state: "running" });
  const initial = get(alpha, "show").history.at(-1).at;
  const running = {
    taskId: ids.taskId, childThreadId: ids.childThreadId, childRunId: ids.runId,
    status: "running", workState: "working", hasPendingChildRuns: false, hasPendingQuestion: false,
  };
  const wake = (rev, native, extra) =>
    send(alpha, rev, "reconcile", { ...work, source: "wake", native, ...extra });
  const outstanding = (question, activity) => {
    const [task] = get(alpha, "show").tasks;
    assert.equal(task.state, "waiting");
    assert.equal(task.attempts[0].state, "waiting");
    assert.equal(task.attempts[0].executedModel, undefined);
    assert.equal(task.question, question);
    const handoff = get(alpha, "handoff");
    assert.equal(handoff.unfinished[0].question, question);
    assert.match(handoff.nextActions.join(" "), /Verify pending questions/);
    for (const report of [get(alpha, "controls"), handoff]) {
      assert.equal(report.recovery.counts.waiting, 1);
      assert.equal(report.recovery.runs[0].lastActivityAt, activity);
    }
    assert.equal(JSON.parse(read("supervision.json")).recovery.waiting, 1);
    assert.match(run(alpha, ["recover"]), /1 waiting/);
  };
  wake(6, { ...running, hasPendingQuestion: true }, { question: "Which DB?" });
  const stale = { ...running, updatedAt: initial };
  for (const rev of [7, 7, 8]) wake(rev, stale, { executedModel: "stale" });
  outstanding("Which DB?", initial);
  const newer = { ...running, updatedAt: new Date().toISOString() };
  assert.throws(() => wake(9, { ...newer, childRunId: "wrong" }), /run ID mismatch/);
  wake(9, newer);
  assert.equal(get(alpha, "show").tasks[0].question, null);
  assert.equal(get(alpha, "controls").recovery.counts.active, 1);

  send(alpha, 10, "observe", { ...work, state: "waiting", question: "Which branch?" });
  const receipt = get(alpha, "show").history.at(-1).at;
  // Later than the previous native clock, but earlier than the local question.
  const delayed = { ...running, updatedAt: new Date(Date.parse(receipt) - 1).toISOString() };
  const plan = JSON.parse(run(alpha, ["reconcile"], JSON.stringify({
    ...alpha, session, signals: [delayed, delayed],
  })));
  assert.equal(plan.recovery.counts.waiting, 1);
  wake(11, delayed, { executedModel: "stale" });
  wake(12, { ...running, updatedAt: receipt });
  outstanding("Which branch?", receipt);
  wake(13, { ...stale, status: "completed", workState: "result_available" },
    { result: "verified", commit: base });
  const [done] = get(alpha, "show").tasks;
  assert.equal(done.state, "completed");
  assert.equal(done.question, null);
  assert.deepEqual(get(alpha, "controls").pending, []);
  assert.equal(get(alpha, "handoff").recovery.counts.waiting, 0);
});

test("delayed question text fills a local or child wait without replacing newer evidence", (t) => {
  const { init, approve, send, get, read } = fixture(t);
  init(alpha);
  approve(alpha);
  send(alpha, 3, "reserve", reserve);
  const { session } = get(alpha, "controls");
  const work = { session, id: "work", attempt: "k3" };
  const { clientRequestId } = send(alpha, 4, "launch", { ...work, proposal: "k1", catalog });
  const ids = { taskId: "task", runId: "run", childThreadId: "child" };
  send(alpha, 5, "observe", { ...work, ...ids, state: "running", clientRequestId });
  const running = {
    taskId: ids.taskId, childRunId: ids.runId, childThreadId: ids.childThreadId,
    status: "running", workState: "working", hasPendingChildRuns: false,
  };
  let rev = 6;
  const wake = (native, fields) =>
    send(alpha, rev++, "reconcile", { ...work, source: "wake", native, ...fields });
  const saved = () => JSON.parse(read("board.json")).tasks[0];
  const activity = () => get(alpha, "controls").recovery.runs[0].lastActivityAt;
  const metadata = { executedModel: "current", branch: "current", metrics: { steps: 5 } };
  for (const wait of ["local", "child", "offset", "overflow"]) {
    const updatedAt = new Date().toISOString();
    wake({ ...running, updatedAt });
    const stale = { ...running, updatedAt: new Date().toISOString() };
    if (wait === "local") send(alpha, rev++, "observe", { ...work, state: "waiting", ...metadata });
    else if (wait === "child") wake({ ...running, hasPendingChildRuns: true }, metadata);
    else {
      const bad = wait === "offset" ? updatedAt.replace("Z", "+00:00") : "2026-02-30T00:00:00Z";
      wake({ ...running, updatedAt: bad, hasPendingQuestion: true }, { ...metadata, question: wait });
    }
    const before = saved();
    const clock = activity();
    assert.equal(before.state, "waiting");
    if (wait !== "local") assert.equal(clock, updatedAt);
    const question = before.question ?? "Which branch?";
    for (const text of ["Which branch?", "Different question?"]) {
      wake({ ...stale, hasPendingQuestion: true }, {
        question: text, executedModel: "old", branch: "other", metrics: { steps: 1 },
      });
      wake(stale);
      assert.deepEqual(saved(), { ...before, question });
      assert.equal(activity(), clock);
    }
    assert.equal(get(alpha, "handoff").unfinished[0].question, question);
    wake({ ...running, updatedAt: new Date().toISOString() });
    assert.equal(saved().state, "running");
    assert.equal(saved().question, null);
  }
});

function liveRuns(t, count = 2, initialState = "running") {
  const { init, approve, send, get, read, run } = fixture(t);
  init(alpha);
  approve(alpha);
  send(alpha, 3, "reserve", reserve);
  const { session } = get(alpha, "controls");
  const work = { session, id: "work", attempt: "k3" };
  let revision = 4;
  function record(op, fields) {
    const reply = send(alpha, revision, op, { ...work, ...fields });
    revision++;
    return reply;
  }
  const { clientRequestId } = record("launch", { proposal: "k1", catalog });
  const ids = (i) => ({ taskId: "task" + i, runId: "run" + i });
  record("observe", { ...ids(1), childThreadId: "child", clientRequestId, state: initialState });
  if (count === 2) record("observe", { state: "running", followup: ids(2) });
  const signal = (i, fields) => ({
    taskId: ids(i).taskId, childRunId: ids(i).runId, childThreadId: "child",
    status: "running", workState: "working", updatedAt: new Date().toISOString(),
    hasPendingQuestion: false, hasPendingChildRuns: false, ...fields,
  });
  const reply = (native, question) =>
    record("reconcile", { source: "reply", native, question, commit: base, result: "verified" });
  const show = () => JSON.parse(read("board.json"));
  const plan = (...signals) => JSON.parse(run(alpha, ["reconcile"],
    JSON.stringify({ ...alpha, session, signals })));
  function verify(state, question, waiting) {
    const before = read("board.json");
    const [task] = get(alpha, "show").tasks;
    assert.equal(task.state, state);
    assert.equal(task.attempts[0].state, state);
    assert.equal(task.question ?? null, question);
    const handoff = get(alpha, "handoff");
    assert.equal(handoff.unfinished[0].question ?? null, question);
    const saved = controlStatus(show()).recovery;
    assert.equal(saved.counts.waiting, waiting);
    assert.deepEqual(handoff.recovery.counts, saved.counts);
    assert.deepEqual(get(alpha, "controls").recovery.counts, saved.counts);
    const summary = read("supervision.json");
    assert.ok(Buffer.byteLength(summary) <= 4096);
    assert.doesNotMatch(summary, /private question/);
    assert.deepEqual(JSON.parse(summary).recovery, {
      ...saved.counts, waitingAttempts: saved.waitingAttempts.length,
    });
    assert.equal(read("board.json"), before);
    return handoff;
  }
  return { record, signal, reply, show, plan, verify, recover: () => run(alpha, ["recover"]) };
}

for (const state of ["running", "waiting"]) {
  test("CLI confirms a starting run after a local " + state + " observation", (t) => {
    const { record, verify, show, recover } = liveRuns(t, 1, "unknown");
    const resume = () => record("resume", { reason: "owner" });
    record("pause", { reason: "owner" });
    assert.throws(resume, /Reconcile/);
    const before = show();
    for (const field of ["taskId", "runId", "childThreadId"])
      assert.throws(() => record("observe", { state, [field]: "other" }), /mismatch/);
    assert.deepEqual(show(), before);
    assert.equal(verify("unknown", null, 0).recovery.counts.unknown, 1);

    const waiting = state === "waiting";
    const question = waiting ? "private question" : null;
    record("observe", waiting ? { state, question } : { state });
    const report = verify(state, question, Number(waiting));
    assert.equal(report.recovery.runs[0].classification, waiting ? "waiting" : "active");
    assert.match(recover(), waiting ? /1 waiting, 0 unknown/ : /0 waiting, 0 unknown/);
    assert.equal(resume().phase, "open");

    record("observe", { state: "unknown" });
    record("observe", { state: "running", taskId: "task1", runId: "run1", childThreadId: "child" });
    assert.equal(verify("running", null, 0).recovery.counts.active, 1);
  });
}

for (const first of [1, 2]) {
  const second = 3 - first;
  test("CLI retains concurrent questions and resolves the survivor after run " + first + " settles", (t) => {
    const { record, signal, reply, show, plan, verify } = liveRuns(t);
    const ask = (i) => reply(signal(i, { hasPendingQuestion: true }), "private question " + i);
    const delayed = signal(second);
    ask(first);
    reply(delayed);
    reply(signal(second, { status: "queued" }));
    verify("waiting", "private question " + first, 1);
    ask(second);
    const report = verify("waiting", "private question " + second, 2);
    assert.deepEqual(report.unfinished[0].questions.map((q) => q.runId),
      ["run" + second, "run" + first]);
    const before = show();
    assert.equal(plan(signal(first)).recovery.counts.waiting, 1);
    assert.deepEqual(show(), before);
    reply(signal(second));
    verify("waiting", "private question " + first, 1);
    reply(signal(first));
    verify("running", null, 0);

    record("observe", { state: "waiting", question: "private question shared" });
    const stale = signal(second, { updatedAt: show().history.at(-1).at });
    const done = signal(first, { status: "completed", workState: "result_available" });
    assert.equal(plan(done, stale).recovery.waitingAttempts.length, 1);
    assert.equal(plan(done, signal(second)).recovery.waitingAttempts.length, 0);
    reply(done);
    reply(stale);
    const partial = verify("waiting", "private question shared", 0);
    assert.equal(partial.recovery.waitingAttempts.length, 1);
    if (first === 1) {
      reply(signal(second));
      verify("running", null, 0);
    }
    ask(second);
    verify("waiting", "private question " + second, 1);
    reply(signal(second));
    verify("running", null, 0);
    reply(signal(second, { status: "completed", workState: "result_available" }));
    assert.equal(show().tasks[0].state, "completed");
  });

  test("CLI needs both exact live runs after an ID-less unknown, starting with run " + first, (t) => {
    const { record, signal, reply, show, plan, verify } = liveRuns(t);
    reply(signal(first));
    reply(signal(second));
    const clocks = () => controlStatus(show()).recovery.runs.map((r) => r.lastActivityAt);
    const prior = clocks();
    record("observe", { state: "unknown" });
    record("pause", { reason: "owner" });
    const resume = () => record("resume", { reason: "owner" });
    const one = signal(first, { updatedAt: undefined });
    const two = signal(second, { updatedAt: undefined });
    assert.equal(plan(one, one).recovery.counts.unknown, 1);
    assert.equal(plan(one, two).recovery.counts.active, 2);
    assert.throws(resume, /Reconcile/);
    reply(one);
    reply(one);
    assert.equal(verify("unknown", null, 0).recovery.counts.unknown, 1);
    assert.throws(resume, /Reconcile/);
    assert.throws(() => reply({ ...two, childRunId: one.childRunId }), /mismatch/);
    assert.throws(resume, /Reconcile/);
    reply(two);
    assert.equal(verify("running", null, 0).recovery.counts.active, 2);
    assert.deepEqual(clocks(), prior);
    assert.equal(resume().phase, "open");
    record("halt", { reason: "owner" });
    assert.throws(resume, /Reconcile/);
  });
}

test("CLI child waits drop answered text and reject duplicates after native or local progress", (t) => {
  const { record, signal, reply, verify } = liveRuns(t, 1);
  for (const answer of ["children", "running", "local"]) {
    const question = signal(1, { hasPendingQuestion: true });
    reply(question, "private question " + answer);
    if (answer === "local") record("observe", { state: "running" });
    if (answer === "running") reply(signal(1));
    reply(signal(1, { hasPendingChildRuns: true }));
    verify("waiting", null, 1);
    reply(question, "private question " + answer);
    verify("waiting", null, 1);
    reply(signal(1, { hasPendingQuestion: true }), "private question new");
    verify("waiting", "private question new", 1);
    reply(signal(1));
  }
});

test("CLI accepts a delayed second question before the local answer receipt and rejects Q1 replay", (t) => {
  const { record, signal, reply, plan, verify, show } = liveRuns(t, 1);
  const first = signal(1, { hasPendingQuestion: true });
  reply(first, "private question one");
  const second = signal(1, { hasPendingQuestion: true });
  record("observe", { state: "running" });
  assert.ok(first.updatedAt < second.updatedAt && second.updatedAt < show().history.at(-1).at);
  reply(first, "private question one");
  verify("running", null, 0);
  assert.equal(plan(second).recovery.counts.waiting, 1);
  reply(second, "private question two");
  reply(first, "private question one");
  const report = verify("waiting", "private question two", 1);
  assert.equal(report.recovery.runs[0].lastActivityAt, second.updatedAt);
});

test("CLI accepts question text at a child wait's timestamp in either delivery order", (t) => {
  const { signal, reply, verify } = liveRuns(t, 1);
  for (const childFirst of [true, false]) {
    const child = signal(1, { hasPendingChildRuns: true });
    const ask = { ...child, hasPendingChildRuns: false, hasPendingQuestion: true };
    if (childFirst) reply(child);
    reply(ask, "private question");
    reply(child);
    verify("waiting", "private question", 1);
    reply(signal(1));
    reply(ask, "private question");
    verify("running", null, 0);
  }
});

test("CLI verifies fast launch and follow-up identities without trusting future activity", (t) => {
  const { init, approve, send, get } = fixture(t);
  init(alpha);
  approve(alpha);
  send(alpha, 3, "reserve", reserve);
  const work = { session: get(alpha, "controls").session, id: "work", attempt: "k3" };
  const { clientRequestId } = send(alpha, 4, "launch", { ...work, proposal: "k1", catalog });
  const fast = (i) => ({
    taskId: "task" + i, childRunId: "run" + i, childThreadId: "child",
    status: "running", workState: "working", hasPendingQuestion: false, hasPendingChildRuns: false,
    updatedAt: new Date(Date.now() + 60000).toISOString(),
  });
  const wake = (rev, native) =>
    send(alpha, rev, "reconcile", { ...work, source: "wake", clientRequestId, native });
  const resume = (rev) => send(alpha, rev, "resume", { ...work, reason: "owner" });
  send(alpha, 5, "pause", { ...work, reason: "owner" });
  assert.throws(() => resume(6), /Reconcile/);
  wake(6, fast(1));
  const [row] = get(alpha, "controls").recovery.runs;
  assert.equal(row.lastActivityAt, null);
  assert.equal(row.reason, "No reliable activity timestamp");
  assert.equal(resume(7).phase, "open");
  send(alpha, 8, "observe", { ...work, state: "running", followup: { taskId: "task2", runId: "run2" } });
  send(alpha, 9, "observe", { ...work, state: "unknown" });
  send(alpha, 10, "pause", { ...work, reason: "owner" });
  wake(11, fast(2));
  assert.throws(() => resume(12), /Reconcile/);
  assert.throws(() => wake(12, { ...fast(1), childRunId: "wrong" }), /mismatch/);
  wake(12, fast(1));
  assert.equal(get(alpha, "controls").recovery.counts.unknown, 2);
  assert.equal(resume(13).phase, "open");
});

for (const count of [1, 2]) {
  test("CLI keeps a question through unknown and undated verification with " + count + " open", (t) => {
    const { record, reply, signal, verify, plan } = liveRuns(t, count);
    const question = "private question";
    record("observe", { state: "waiting", question });
    record("observe", { state: "unknown" });
    record("pause", { reason: "owner" });
    const unknown = verify("unknown", question, 0);
    assert.match(unknown.nextActions.join(" "), /Verify pending questions/);
    assert.equal(unknown.recovery.counts.unknown, count);
    assert.equal(unknown.recovery.waitingAttempts.length, count - 1);
    const resume = () => record("resume", { reason: "owner" });
    assert.throws(resume, /Reconcile/);
    const latest = signal(count, { updatedAt: undefined });
    reply(latest);
    reply(latest);
    if (count === 2) {
      assert.throws(resume, /Reconcile/);
      verify("unknown", question, 0);
      reply(signal(1, { updatedAt: undefined }));
    }
    verify("waiting", question, count === 1 ? 1 : 0);
    assert.equal(resume().phase, "open");
    if (count === 2) {
      const progress = signal(2);
      assert.equal(plan(progress, progress).recovery.waitingAttempts.length, 1);
      reply(progress);
      reply(progress);
      verify("waiting", question, 0);
    }
    reply(signal(1));
    verify("running", null, 0);
  });
}

test("CLI distinguishes an answered shared question from delayed unrelated text", (t) => {
  const { record, reply, signal, verify } = liveRuns(t);
  const pending = signal(2, { hasPendingQuestion: true });
  record("observe", { state: "waiting", question: "private question one" });
  record("observe", { state: "running" });
  reply(pending, "private question one");
  verify("running", null, 0);
  reply(pending, "private question two");
  verify("waiting", "private question two", 1);
});

function legacyQuestion(t, answered) {
  const { init, approve, send, get, read, path, run } = fixture(t);
  init(alpha);
  approve(alpha);
  send(alpha, 3, "reserve", reserve);
  const work = { session: get(alpha, "controls").session, id: "work", attempt: "k3" };
  const { clientRequestId } = send(alpha, 4, "launch", { ...work, proposal: "k1", catalog });
  send(alpha, 5, "observe", {
    ...work, state: "running", taskId: "task", runId: "run", childThreadId: "child", clientRequestId,
  });
  const stock = {
    taskId: "task", childRunId: "run", childThreadId: "child", status: "running",
    workState: "working", hasPendingQuestion: false, hasPendingChildRuns: false,
  };
  const wake = (rev, question) => send(alpha, rev, "reconcile", {
    ...work, source: "wake", native: { ...stock, hasPendingQuestion: !!question }, question,
  });
  wake(6, "private question one");
  const context = { send, get, read, run, work, stock, wake };
  if (!answered) return context;
  wake(7);
  assert.equal(get(alpha, "handoff").unfinished[0].question, "private question one");
  // This is the persisted aggregate produced by the previous stock writer
  // for exactly the same event history.
  const board = get(alpha, "show");
  const [saved] = board.tasks;
  saved.state = saved.attempts[0].state = "running";
  saved.question = null;
  fs.writeFileSync(path("board.json"), JSON.stringify(board));
  return context;
}

for (const answered of [true, false]) {
  for (const followup of [true, false]) {
    const status = answered ? "answered" : "pending";
    const event = followup ? "a follow-up" : "lost contact";
    test(`first update after upgrade preserves a ${status} question on ${event}`, (t) => {
      const { get, send, work } = legacyQuestion(t, answered);
      const progress = followup
        ? { state: "running", followup: { taskId: "reply", runId: "new" } }
        : { state: "unknown" };
      send(alpha, get(alpha, "show").revision, "observe", { ...work, ...progress });
      const expected = answered ? null : "private question one";
      assert.equal(get(alpha, "show").tasks[0].question ?? null, expected);
      assert.equal(get(alpha, "handoff").unfinished[0].question ?? null, expected);
    });
  }
}

test("CLI upgrade respects the old writer's cleared question without clearing a new wait", (t) => {
  const { send, get, read, run, work, stock, wake } = legacyQuestion(t, true);
  const board = get(alpha, "show");
  const before = read("board.json");
  const plan = JSON.parse(run(alpha, ["reconcile"], JSON.stringify({
    ...alpha, session: work.session, signals: [stock, stock],
  })));
  for (const report of [plan, get(alpha, "controls"), get(alpha, "handoff")]) {
    assert.equal(report.recovery.counts.waiting, 0);
    assert.equal(report.recovery.runs[0].lastActivityAt, board.history[5].at);
  }
  assert.equal(get(alpha, "handoff").unfinished[0].question, undefined);
  assert.equal(read("board.json"), before);
  wake(8);
  assert.equal(get(alpha, "show").tasks[0].question, null);
  send(alpha, 9, "observe", { ...work, state: "unknown" });
  assert.equal(get(alpha, "handoff").unfinished[0].question, undefined);
  wake(10, "private question two");
  wake(11);
  assert.equal(get(alpha, "handoff").unfinished[0].question, "private question two");
  assert.equal(get(alpha, "controls").recovery.counts.waiting, 1);
});

test("startup flags unresolved claims without loading native IDs or other sessions", (t) => {
  const { init, approve, send, get } = fixture(t);
  init(alpha);
  init(beta);
  approve(alpha);
  send(alpha, 3, "reserve", reserve);
  const { clientRequestId } = send(alpha, 4, "launch", {
    session: get(alpha, "startup").board.session, id: "work", attempt: "k3", proposal: "k1", catalog,
  });
  const before = get(alpha, "show");
  const snapshot = get(alpha, "startup");
  assert.equal(snapshot.unresolved, 1);
  assert.equal(snapshot.recovery.unknown, 1);
  assert.equal(snapshot.occupied, 2);
  assert.equal(snapshot.proposal.status, "approved");
  assert.match(snapshot.inspect, /controls/);
  assert.ok(!JSON.stringify(snapshot).includes(clientRequestId));
  assert.equal(get(beta, "startup").unresolved, 0);
  assert.deepEqual(get(alpha, "show", "proposal").proposal, before.proposal);
  assert.deepEqual(get(alpha, "show", "task", "work").task, before.tasks[0]);
  assert.deepEqual(get(alpha, "show"), before);
});
