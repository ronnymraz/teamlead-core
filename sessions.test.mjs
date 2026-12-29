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
  send(beta, 4, "observe", { id: "work", attempt: "k3", state: "unknown" });
  assert.throws(() => send(beta, 5, "reserve", { ...reserve, attempt: "k3" }), /attempt/);
  send(beta, 5, "halt", { reason: "owner" });
  assert.match(recover(beta).content[0].text, /Phase halt/);
  assert.equal(get(beta, "handoff").reconcile[0].recordedState, "unknown");
  send(beta, 6, "resume", { reason: "owner resumed" });
  assert.throws(() => send(beta, 7, "reserve", { ...reserve, attempt: "k3" }), /attempt/);
  send(beta, 7, "observe", {
    id: "work",
    attempt: "k3",
    state: "running",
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
