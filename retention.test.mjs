import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hash, project } from "./teamlead-v2/files.mjs";
import { retention, retainedBoard } from "./teamlead-v2/retention.mjs";
import { apply } from "./teamlead-v2/policy.mjs";
import { bindingId, selectBoard } from "./teamlead-v2/sessions.mjs";

const command = fileURLToPath(new URL("./teamlead-v2/tl.mjs", import.meta.url));
const binding = { project: "fixture", environment: "local", lead: "owner" };
const target = { providerInstanceId: "dev", model: "test", options: {} };
const catalog = {
  providers: [
    { providerInstanceId: "evaluator", driverKind: "third", canRunChildTask: true, models: [{ id: "test" }] },
    {
      providerInstanceId: "dev",
      driverKind: "test",
      canRunChildTask: true,
      models: [{ id: "test" }],
    },
    {
      providerInstanceId: "reader",
      driverKind: "reader",
      canRunChildTask: true,
      models: [{ id: "test" }],
    },
  ],
};
const base = "a".repeat(40);
const exact = { id: "review", attempt: "reservation", commit: "b".repeat(40) };

function fixture(t, peer = false) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "retention-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  const p = project(root);
  function send(events, lead = binding.lead) {
    return JSON.parse(
      execFileSync(process.execPath, [command, "event"], {
        cwd: root,
        input: JSON.stringify(events),
        encoding: "utf8",
        env: { PATH: process.env.PATH, T3CODE_THREAD_ID: lead },
        stdio: "pipe",
      }),
    );
  }
  if (peer)
    send({ ...binding, lead: "peer", op: "init", rev: 0, key: "init", goal: "peer" }, "peer");
  const id = peer ? bindingId(binding) : "legacy";
  const dir = join(root, ".teamlead/v2", peer ? "sessions/" + id : "");
  const path = (name) => join(dir, name);
  const read = (name = "board.json") => fs.readFileSync(path(name), "utf8");
  const board = () => selectBoard(root, binding.lead, id);
  const options = () => ({ id, session: board().history[0].at, revision: board().revision });
  const run = (action, ref = options()) => retention(p, action, ref, binding.lead);
  let rev = 0;
  const batch = (...events) =>
    send(events.map((event) => ({ ...binding, key: "k" + rev, rev: rev++, ...event })));
  return { p, path, read, board, options, run, send, batch };
}

const init = { op: "init", goal: "preserve" };
const grant = { op: "permission", limit: "unlimited", reason: "historical permission" };
const revoke = { op: "permission", limit: null, reason: "owner revoked" };
const hold = { op: "halt", reason: "stop now" };

test("opt-in compaction preserves native identities, duplicate guards, holds, evidence and revocation", (t) => {
  const { batch, board, read, run, p, options, path } = fixture(t, true);
  const git = (...args) => execFileSync("git", args, { cwd: p.root, encoding: "utf8" }).trim();
  git("-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "--allow-empty", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const common = {
    scope: "review",
    checks: "inspect",
    base,
    repository: p.root,
    branch: git("branch", "--show-current"),
    why: "fit",
  };
  const reader = { ...target, providerInstanceId: "reader" };
  batch(init, grant, {
    op: "propose",
    catalog,
    tasks: [
      { ...common, id: exact.id, title: "Work", role: "implementation", target },
      { ...common, id: "R", title: "Review", role: "review", target: reader, deps: [exact.id] },
      { ...common, id: "E", title: "Evaluate", role: "evaluation",
        target: { ...target, providerInstanceId: "evaluator" }, deps: ["R"] },
    ],
  });
  // Replay a pre-upgrade board to verify that a historical assessment hold survives compaction.
  const historical = board();
  delete historical.runProtocol;
  fs.writeFileSync(path("board.json"), JSON.stringify(historical, null, 2) + "\n");
  batch({ op: "approve", proposal: "k2", reason: "approved review" });
  const session = board().history[0].at;
  const work = (id, key, target, native) => {
    batch({ op: "reserve", key, id, base, catalog, target, proposal: "k2", why: "fit", strategy: "one" });
    batch({ op: "launch", id, attempt: key, proposal: "k2", catalog, session });
    batch({
      op: "reconcile",
      session,
      source: "wake",
      clientRequestId: board().tasks.find((t) => t.id === id).attempts[0].clientRequestId,
      id,
      attempt: key,
      commit: exact.commit,
      result: "reviewed",
      native: {
        status: "completed",
        workState: "result_available",
        hasPendingChildRuns: false,
        childRunId: "native-run",
        ...native,
      },
    });
  };
  work(exact.id, exact.attempt, target, { taskId: "native%2Ftask", childThreadId: "child" });
  batch(
    { op: "check", ...exact, pass: true, proof: "inspected" },
    { op: "accept", ...exact, reason: "checked" },
  );
  work("R", "reader-run", reader, { taskId: "reader-task", childThreadId: "independent" });
  const findings = ["a", "b", "c", "d"];
  batch(
    {
      op: "review",
      ...exact,
      reject: true,
      findings,
      proof: "unchanged objection",
      reviewer: "independent",
      reviewerAttempt: "reader-run",
      reviewEvidence: {
        version: 1,
        verdict: "block",
        checksNotRun: [],
        items: findings.map((id) => ({
          id,
          disposition: "blocker",
          actor: "user",
          entryPoint: "command",
          source: "input file",
          steps: ["Run the command"],
          impact: "Data is lost",
          expected: "two rows",
          observed: "one row",
          method: "deterministic",
          runs: 1,
          failures: 1,
          control: "One row passes",
          evidence: ["probe"],
        })),
      },
    },
    {
      op: "extend",
      targets: [{ id: exact.id, attempt: exact.attempt }],
      rounds: 7,
      reason: "team extension",
    },
    revoke,
    hold,
  );
  const old = read();
  const state = board();
  const peer = selectBoard(p.root, "peer", "legacy");
  const ref = options();
  assert.throws(() => retention(p, "compact", ref, "peer"), /matching board/);
  assert.throws(() => run("archive"), /closed/);
  const result = run("compact");
  assert.ok(result.outputBytes < result.bytes);
  assert.deepEqual(board(), state);
  assert.deepEqual(selectBoard(p.root, "peer", "legacy"), peer);
  assert.equal(board().phase, "halt");
  assert.equal(board().tasks[0].hold, true);
  assert.equal(board().tasks[0].reviews[0].proof, "unchanged objection");
  assert.equal(board().tasks[0].attempts[0].taskId, "native%2Ftask");
  assert.equal(board().tasks[0].allowance, undefined);
  assert.equal(board().teamLimit, null);
  const event = JSON.parse(state.history[1].payload);
  for (const action of ["compact", "restore", "restore"]) {
    run(action);
    const current = board();
    assert.equal(apply(current, event), false);
    assert.throws(() => apply(current, { ...event, limit: 1 }), /already used/);
    assert.deepEqual(current, state);
  }
  assert.equal(read(), old);
});

test("closed history remains inspectable after restart without transferring authority or overwriting the active board", (t) => {
  const { batch, run, send, board, options, read, path } = fixture(t);
  batch(init, grant, { op: "close", reason: "owner closed" });
  const old = read();
  const ref = options();
  const digest = path("../memory/sessions/20010102-digest.md");
  fs.mkdirSync(join(digest, ".."), { recursive: true });
  fs.writeFileSync(digest, "historical");
  assert.equal(run("archive").sha256, hash(old));
  assert.equal(run("archive").sha256, hash(old));
  send({ ...binding, ...init, rev: 0, session: ref.session, key: "fresh" });
  const fresh = read();
  assert.equal(board().teamLimit, null);
  assert.equal(board().revision, 1);
  const archive = run("inspect", ref);
  assert.equal(archive.historical, true);
  assert.equal(archive.state.teamLimit, "unlimited");
  assert.equal(archive.sha256, hash(old));
  assert.throws(() => run("restore", ref), /Board changed/);
  assert.equal(read(), fresh);
  assert.equal(fs.readFileSync(digest, "utf8"), "historical");
});

function interrupt(p, ref, action, step) {
  const code = `
    import fs from "node:fs";
    import { retention } from "./teamlead-v2/retention.mjs";
    const rename = fs.renameSync;
    let n = 0;
    fs.renameSync = (a,b) => {
      rename(a,b);
      if (!b.endsWith(".lock") && ++n === ${step}) process.exit(77);
    };
    retention(${JSON.stringify(p)}, "${action}", ${JSON.stringify(ref)}, "owner");
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    cwd: new URL(".", import.meta.url),
    encoding: "utf8",
  });
  assert.equal(child.status, 77, child.stderr);
}

test("a lost process after every snapshot, UTF-8 continuation or board rename can retry both directions", (t) => {
  for (const action of ["compact", "restore"]) {
    for (let step = 1; step <= (action === "compact" ? 3 : 2); step++) {
      const { p, batch, options, run, board, read } = fixture(t);
      batch(init, { op: "note", reason: "🧩".repeat(270000) }, grant, revoke, hold);
      const original = read();
      const ref = options();
      if (action === "restore") run("compact");
      interrupt(p, ref, action, step);
      assert.deepEqual(board(), JSON.parse(original));
      run(action, ref);
      const text = read();
      const prefix = new TextDecoder().decode(Buffer.from(text).subarray(0, 1024 * 1024), {
        stream: true,
      });
      assert.equal(prefix + read("board-1.txt"), text);
      assert.equal(board().history.length, ref.revision);
      run("restore");
      assert.equal(read(), original);
    }
  }
});

test("refuse corrupt backups, altered board contents, stale restores and unsafe paths", (t) => {
  const { batch, run, options, path, read, send } = fixture(t);
  batch(init, grant, revoke);
  const ref = options();
  assert.throws(() => run("restore"), /Different archive/);
  run("compact");
  const old = read();
  const file = path("retention/" + fs.readdirSync(path("retention"))[0]);
  const data = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, data.replace(/"sha256":"[^"]+"/, '"sha256":"wrong"'));
  assert.throws(() => run("restore"), /Damaged archive/);
  assert.equal(read(), old);
  fs.writeFileSync(file, data);
  fs.writeFileSync(path("board.json"), old.replace('"teamLimit":null', '"teamLimit":5'));
  assert.throws(() => run("restore"), /Different archive state/);
  fs.writeFileSync(path("board.json"), old);
  send({ ...binding, ...hold, rev: ref.revision, key: "hold" });
  assert.throws(() => run("restore", ref), /Board changed/);
  assert.throws(() => run("compact", { ...ref, id: "../project" }), /storage ID/);
});

test("a compact session fits an additional event beyond the pretty-printed ceiling with exact history", (t) => {
  const { batch, read, board, run } = fixture(t);
  batch(init, ...Array.from({ length: 300 }, () => ({ op: "note", reason: "closed detail" })));
  const before = board();
  assert.equal(retainedBoard(before, { state: before, text: read() }), undefined);
  run("compact");
  const state = board();
  const existing = { state, text: read() };
  const remaining = 8 * 1024 * 1024 - Buffer.byteLength(read()) - 1024;
  apply(state, {
    ...binding,
    key: "near-limit",
    rev: state.revision,
    op: "note",
    reason: "x".repeat(remaining),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(state, null, 2)) > 8 * 1024 * 1024);
  const output = retainedBoard(state, existing);
  assert.ok(Buffer.byteLength(output) <= 8 * 1024 * 1024);
  assert.deepEqual(JSON.parse(output).history, state.history);
  assert.equal(retainedBoard(before, existing), undefined);
});

test("a delayed owner halt survives compaction and restoration at its applied revision", (t) => {
  const { batch, board, run } = fixture(t, false);
  batch(init);
  const session = board().history[0].at;
  batch({ op: "note", reason: "progress" });
  batch({ ...hold, session, rev: 1 });
  const halted = board();
  assert.equal(halted.phase, "halt");
  assert.equal(halted.revision, 3);
  run("compact");
  assert.deepEqual(board(), halted);
  run("restore");
  assert.deepEqual(board(), halted);
});
