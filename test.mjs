import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execFile } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { apply, occupancy, start, route } from "./teamlead-v2/policy.mjs";
const bind = { lead: "lead", environment: "mac", project: "fixture" };
const sha = "a".repeat(40),
  newSha = "b".repeat(40);
const target = { providerInstanceId: "codex", model: "sol", options: { effort: "high" } };
function fixture(n = 1) {
  const s = start({ ...bind, goal: "test" });
  const event = (op, fields = {}) => ({
    ...bind,
    rev: s.revision,
    key: "e" + s.revision,
    op,
    ...fields,
  });
  const send = (...args) => apply(s, event(...args));
  send("init");
  send("plan", {
    tasks: Array.from({ length: n }, (_, i) => ({ id: "t" + i, title: "make " + i })),
  });
  const reserve = (id = "t0", extra = {}) =>
    send("reserve", { id, target, base: sha, strategy: "first", why: "fit", ...extra });
  const finish = (id = "t0") => {
    const attempt = s.tasks.find((t) => t.id === id).attempts.at(-1).key;
    const evidence = { id, attempt, commit: sha };
    send("observe", {
      ...evidence,
      state: "completed",
      taskId: "task" + id,
      childThreadId: "child" + id,
      result: "done",
    });
    send("check", { ...evidence, proof: "node --test", pass: true });
    return evidence;
  };
  return { s, send, event, reserve, finish };
}
test("one-way link: reservations survive lost replies, late delivery, halt and duplicate wake", () => {
  const { s, send, reserve, event } = fixture(11);
  send("budget", { external: 1 });
  for (let i = 0; i < 8; i++) reserve("t" + i, { host: "windows" });
  const a = { id: "t0", attempt: s.tasks[0].attempts[0].key };
  send("observe", { ...a, state: "unknown" });
  assert.equal(occupancy(s), 10);
  assert.throws(() => reserve("t8"), /Queue/);
  const reply = event("observe", {
    ...a,
    state: "running",
    taskId: "remote",
    childThreadId: "worker",
  });
  apply(s, reply);
  send("halt", { reason: "owner" });
  assert.equal(apply(s, reply), false);
  send("observe", { ...a, state: "cancelled" });
  assert.throws(() => reserve("t8"), /dispatch/);
  send("resume", { reason: "owner" });
  reserve("t8");
  assert.equal(occupancy(s), 10);
  assert.throws(() => send("observe", { ...a, state: "running" }), /terminal/);
});
test("scope, grants, revocation and rejected retries", () => {
  const { s, send, reserve, finish, event } = fixture(6);
  const targets = s.tasks.map(({ id }) => {
    reserve(id);
    const ev = finish(id);
    send("review", { ...ev, reviewer: "other", reject: true, proof: "bad", findings: ["bug"] });
    return { id, attempt: ev.attempt };
  });
  const grant = event("extend", { targets: targets.slice(0, 5), rounds: 2, reason: "all five" });
  apply(s, grant);
  assert.equal(apply(s, grant), false);
  assert.deepEqual(
    s.tasks.map((t) => t.allowance),
    [2, 2, 2, 2, 2, undefined],
  );
  assert.throws(() => send("extend", { targets, rounds: 5, reason: "more" }), /team-only/);
  for (const limit of [0, 6, 25, "unlimited", null]) send("permission", { limit, reason: "owner" });
  assert.equal(s.limit, 2);
  send("extend", { targets: [targets[1]], rounds: 0, reason: "exclude" });
  assert.throws(() => reserve("t1", { strategy: "other" }), /limit/);
  assert.throws(() => reserve("t0"), /strategy/);
});
test("commit change invalidates follow-on work, checks and acceptance", () => {
  const { s, send, reserve, finish } = fixture();
  reserve();
  const ev = finish();
  send("accept", { ...ev, reason: "checked" });
  send("plan", { tasks: [{ id: "t1", title: "second", deps: ["t0"] }] });
  reserve("t1");
  const second = finish("t1");
  send("change", { ...ev, commit: newSha });
  assert.equal(s.tasks[1].state, "stale");
  assert.throws(() => send("accept", { ...second, reason: "stale" }));
  assert.throws(() => send("accept", { ...ev, commit: newSha, reason: "old proof" }));
});
test("four distinct concerns or rejections, only fresh Gemini, failed checks still block", () => {
  for (const count of [1, 4]) {
    const { s, send, reserve, finish } = fixture();
    reserve();
    const ev = finish();
    for (let i = 0; i < count; i++)
      send("review", {
        ...ev,
        reviewer: "rev" + i,
        proof: "file",
        reject: true,
        findings: count === 1 ? ["a", "b", "c", "d"] : ["a"],
      });
    assert.ok(s.tasks[0].hold);
    const assessment = {
      ...ev,
      reviewer: "rev0",
      model: "gemini-4-neon",
      proof: "realistic",
      hold: false,
    };
    assert.throws(() => send("assess", assessment));
    send("assess", { ...assessment, reviewer: "fresh" });
    send("check", { ...ev, pass: false, proof: "broken" });
    assert.throws(() => send("accept", { ...ev, reason: "failed" }));
  }
});
test("only enabled catalog models and advertised settings", () => {
  const p = {
    canRunChildTask: true,
    providerInstanceId: "codex",
    models: [{ id: "sol", options: [{ id: "effort", values: ["high"] }] }],
  };
  const catalog = { providers: [p] };
  assert.deepEqual(route(catalog, target), target);
  assert.throws(() => route(catalog, { ...target, model: "missing" }));
  assert.throws(() => route(catalog, { ...target, options: { effort: "fake" } }));
  p.canRunChildTask = false;
  assert.throws(() => route(catalog, target));
});
test("CLI adoption, conflict, digest preservation and clean removal", async (t) => {
  const cwd = fs.mkdtempSync(join(tmpdir(), "tlv2-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  const install = (mode) => execFileSync("node", ["install.mjs", cwd, ...mode], { stdio: "pipe" });
  install([]);
  assert.throws(() => install([]));
  const cli = ".agents/skills/teamlead-v2/tl.mjs";
  const mem = (args, input) =>
    JSON.parse(
      execFileSync("node", [cli, "memory", ...args], {
        cwd,
        input,
        encoding: "utf8",
        stdio: "pipe",
      }),
    );
  const path = "MEMORY.md";
  const old = mem(["write", path, "new"], "V1\n");
  const attempt = (text) => {
    let child;
    const p = new Promise((resolve, reject) => {
      child = execFile("node", [cli, "memory", "write", path, old.revision], { cwd }, (e, x) =>
        e ? reject(e) : resolve(x),
      );
    });
    child.stdin.end(text);
    return p;
  };
  const race = await Promise.allSettled([attempt("A"), attempt("B")]);
  assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(
    fs.readFileSync(join(cwd, ".git/teamlead-v2-backups", old.revision + ".md"), "utf8"),
    "V1\n",
  );
  const file = "sessions/current.md";
  const record = mem(
    ["write", file, "new"],
    "start\n<!-- tl:digest -->\nold\n<!-- /tl:digest -->\nhuman",
  );
  mem(["digest", file, record.revision], "updated");
  assert.match(mem(["read", file]).content, /updated[\s\S]*human$/);
  fs.writeFileSync(join(cwd, ".teamlead/memory/.layout"), "2");
  assert.throws(() => mem(["write", path, mem(["read", path]).revision], "x".repeat(6145)));
  install(["remove"]);
  assert.ok(fs.existsSync(join(cwd, ".teamlead/memory", file)));
});

test("team ceiling, identity, stale revision and separate follow-up run", () => {
  const { s, send, reserve } = fixture(2);
  s.cap = 2;
  reserve();
  assert.throws(() => reserve("t1"), /Queue/);
  assert.throws(() => send("pause", { lead: "other" }), /Different/);
  assert.throws(() => send("halt", { rev: 0 }), /changed/);
  const ev = {
    id: "t0",
    attempt: s.tasks[0].attempts[0].key,
    taskId: "initial",
    childThreadId: "child",
  };
  send("observe", { ...ev, state: "waiting", question: "fruit?" });
  send("observe", { ...ev, state: "running", followup: { taskId: "answer", runId: "next" } });
  assert.equal(s.tasks[0].attempts[0].followups[0].taskId, "answer");
  assert.equal(s.tasks[0].attempts.length, 1);
});
