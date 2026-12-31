import { recoveryPlan } from "./teamlead-v2/controls.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execFile } from "node:child_process";
import fs from "node:fs";
import { join, dirname } from "node:path";
import { hostname, tmpdir } from "node:os";
import { apply, occupancy, start, route } from "./teamlead-v2/policy.mjs";
const bind = { lead: "lead", environment: "mac", project: "fixture" };
const sha = "a".repeat(40),
  newSha = "b".repeat(40);
const target = { providerInstanceId: "codex", model: "sol", options: { effort: "high" } };
const reviewTarget = { ...target, providerInstanceId: "claude" };
const catalog = {
  providers: ["codex", "claude"].map((driverKind) => ({
    providerInstanceId: driverKind,
    driverKind,
    canRunChildTask: true,
    models: [{ id: "sol", options: [{ id: "effort", values: ["high"] }] }],
  })),
};
const blocker = (id) => ({
  id,
  disposition: "blocker",
  actor: "user",
  entryPoint: "export command",
  source: "saved report",
  steps: ["Export a report with two rows"],
  impact: "The second row is lost",
  expected: "two rows",
  observed: "one row",
  method: "deterministic",
  runs: 1,
  failures: 1,
  control: "A single row exports correctly",
  evidence: ["probe output"],
});
const verdict = (...findings) => ({
  reject: findings.length > 0,
  findings,
  reviewEvidence: {
    version: 1,
    verdict: findings.length ? "block" : "approve",
    items: findings.map(blocker),
    checksNotRun: [],
  },
});
const fix = (findings = [], baseline = sha) => ({
  baseline,
  findings,
  priorities: findings.map((id) => ({
    id, exposure: "routine", severity: "material", recovery: "none",
    benefit: "substantial", approach: "distinct", reason: "The export omits a selected row.",
  })),
  cause: "The loop stops early",
  remedy: "Read every row",
  reproduction: "The two row export fails on this commit",
  control: "The single row export still passes",
});
const assignment = {
  role: "implementation",
  scope: "test",
  checks: "node --test",
  base: sha,
  repository: "fixture",
  branch: "main",
  target,
  why: "fit",
};
// Each entry in reviewed adds a review task on another provider for that implementation.
function fixture(n = 1, remoteCount = 0, reviewed = []) {
  // Exercise legacy caps, two-provider reviews and owner extensions.
  const s = start({ ...bind, goal: "test", limit: 2 });
  delete s.evaluationPolicy;
  delete s.runProtocol;
  s.cap = 10;
  const event = (op, fields = {}) => ({
    ...bind,
    rev: s.revision,
    key: "e" + s.revision,
    op,
    ...fields,
  });
  const send = (...args) => apply(s, event(...args), { catalog, verifyBase: () => {} });
  send("init");
  send("propose", {
    tasks: [
      ...Array.from({ length: n }, (_, i) => ({
        ...assignment,
        id: "t" + i,
        title: "make " + i,
        scope: "part " + i,
        host: i < remoteCount ? "windows" : bind.environment,
      })),
      ...reviewed.map((id, i) => ({
        ...assignment,
        id: "r" + i,
        title: "review " + id,
        role: "review",
        deps: [id],
        target: reviewTarget,
      })),
    ],
  });
  send("approve", { proposal: s.proposal.key, reason: "owner" });
  const reserve = (id = "t0", extra = {}) => {
    const task = s.tasks.find((t) => t.id === id);
    const attempt = task.attempts.at(-1)?.key;
    send("reserve", {
      id,
      proposal: s.proposal.key,
      ...(attempt && { attempt }),
      target: task.assignment.target,
      base: sha,
      strategy: "first",
      why: "fit",
      ...extra,
    });
  };
  const launch = (id = "t0") => {
    const a = s.tasks.find((t) => t.id === id).attempts.at(-1);
    send("launch", { id, attempt: a.key, session: s.history[0].at, proposal: s.proposal.key });
    return a.clientRequestId;
  };
  const finish = (id = "t0") => {
    const attempt = s.tasks.find((t) => t.id === id).attempts.at(-1).key;
    const evidence = { id, attempt, commit: sha };
    send("reconcile", {
      ...evidence,
      source: "wake",
      session: s.history[0].at,
      clientRequestId: launch(id),
      native: {
        status: "completed",
        taskId: "task" + id,
        childThreadId: "child" + id,
        workState: "result_available",
        hasPendingChildRuns: false,
      },
      result: "done",
    });
    send("check", { ...evidence, proof: "node --test", pass: true });
    return evidence;
  };
  const inspect = (id) => {
    reserve(id);
    const { attempt } = finish(id);
    return { reviewer: "child" + id, reviewerAttempt: attempt };
  };
  return { s, send, event, reserve, launch, finish, inspect };
}
test("one-way link: reservations survive lost replies, late delivery, halt and duplicate wake", () => {
  const { s, send, reserve, event, launch } = fixture(11, 8);
  send("budget", { external: 1 });
  for (let i = 0; i < 8; i++) reserve("t" + i, { host: "windows" });
  const a = { id: "t0", attempt: s.tasks[0].attempts[0].key };
  const clientRequestId = launch();
  assert.equal(occupancy(s), 10);
  assert.throws(() => reserve("t8"), /Queue/);
  const reply = event("observe", {
    ...a,
    state: "running",
    clientRequestId,
    taskId: "remote",
    remoteChild: { environmentId: "windows", threadId: "worker" },
  });
  apply(s, reply);
  send("halt", { reason: "owner" });
  assert.equal(apply(s, reply), false);
  const native = {
    taskId: reply.taskId,
    remoteChild: reply.remoteChild,
    status: "cancelled",
    workState: "result_available",
    hasPendingChildRuns: false,
  };
  const outcome = { ...a, native, session: s.history[0].at, source: "wake" };
  const completed = { ...native, status: "completed" };
  assert.throws(
    () => send("reconcile", { ...outcome, native: completed, commit: sha, result: "done" }),
    /remote thread/,
  );
  assert.equal(
    recoveryPlan(s, { ...bind, session: outcome.session, signals: [completed] }).conflicts.length,
    1,
  );
  assert.throws(() => send("reconcile", outcome), /remote thread/);
  assert.equal(occupancy(s), 10);
  send("reconcile", {
    ...outcome,
    remoteStop: {
      ...reply.remoteChild,
      taskId: "remote",
      active: false,
      queued: false,
      evidence: "peer thread idle",
    },
  });
  assert.throws(() => reserve("t8"), /dispatch/);
  assert.throws(() => send("resume", { reason: "owner" }), /Reconcile/);
  for (const t of s.tasks.slice(1, 8))
    send("observe", {
      id: t.id,
      attempt: t.attempts[0].key,
      state: "cancelled",
      reason: "confirmed never sent",
    });
  send("resume", { reason: "owner" });
  reserve("t8");
  assert.equal(occupancy(s), 3);
  assert.throws(() => send("observe", { ...a, state: "running" }), /terminal/);
});
test("scope, grants, revocation and rejected retries", () => {
  const ids = ["t0", "t1", "t2", "t3", "t4", "t5"];
  const { s, send, reserve, finish, event, inspect } = fixture(6, 0, ids);
  const targets = ids.map((id, i) => {
    reserve(id);
    const ev = finish(id);
    send("accept", { ...ev, reason: "checked" });
    send("review", { ...ev, ...inspect("r" + i), proof: "bad", ...verdict("bug") });
    return { id, attempt: ev.attempt };
  });
  const grant = event("extend", { targets: targets.slice(0, 5), rounds: 2, reason: "all five" });
  apply(s, grant);
  assert.equal(apply(s, grant), false);
  assert.deepEqual(
    s.tasks.slice(0, 6).map((t) => t.allowance),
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
  send("propose", { tasks: [{ ...assignment, id: "t1", title: "second", deps: ["t0"] }] });
  send("approve", { proposal: s.proposal.key, reason: "owner" });
  reserve("t1");
  const second = finish("t1");
  send("change", { ...ev, commit: newSha });
  assert.equal(s.tasks[1].state, "stale");
  assert.throws(() => send("accept", { ...second, reason: "stale" }));
  assert.throws(() => send("accept", { ...ev, commit: newSha, reason: "old proof" }));
});
test("four distinct concerns or rejections, only fresh Gemini, failed checks still block", () => {
  for (const count of [1, 4]) {
    const { s, send, reserve, finish, inspect } = fixture(1, 0, Array(count).fill("t0"));
    reserve();
    const ev = finish();
    send("accept", { ...ev, reason: "checked" });
    const reviewers = Array.from({ length: count }, (_, i) => inspect("r" + i));
    for (const reviewer of reviewers) {
      assert.ok(!s.tasks[0].hold);
      send("review", {
        ...ev,
        ...reviewer,
        proof: "file",
        ...(count === 1 ? verdict("a", "b", "c", "d") : verdict("a")),
      });
    }
    assert.equal(s.tasks[0].rejections, count);
    assert.ok(s.tasks[0].hold);
    const assessment = {
      ...ev,
      reviewer: "childr0",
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
  const { s, send, reserve, launch } = fixture(2);
  s.cap = 2;
  reserve();
  assert.throws(() => reserve("t1"), /Queue/);
  assert.throws(() => send("pause", { lead: "other" }), /Different/);
  assert.throws(() => send("halt", { rev: 0 }), /changed/);
  const ev = {
    id: "t0",
    attempt: s.tasks[0].attempts[0].key,
    clientRequestId: launch(),
    taskId: "initial",
    childThreadId: "child",
  };
  send("observe", { ...ev, state: "waiting", question: "fruit?" });
  send("observe", { ...ev, state: "running", followup: { taskId: "answer", runId: "next" } });
  assert.equal(s.tasks[0].attempts[0].followups[0].taskId, "answer");
  assert.equal(s.tasks[0].attempts.length, 1);
});
test("a ceiling is not authority for unlisted tasks, halt forbids correction", () => {
  const { s, send, reserve, finish } = fixture(2);
  s.limit = 0;
  const targets = s.tasks.map(({ id }) => {
    reserve(id);
    const ev = finish(id);
    send("check", { ...ev, pass: false, proof: "broken" });
    return ev;
  });
  send("permission", { limit: 5, reason: "only first" });
  send("extend", { targets: [targets[0]], rounds: 2, reason: "first only" });
  assert.throws(() => reserve("t1", { strategy: "second" }), /limit/);
  send("halt", { reason: "stop" });
  const change = { ...targets[0], commit: newSha, correction: fix() };
  assert.throws(() => send("change", change));
  send("resume", { reason: "go" });
  send("change", change);
  assert.equal(s.tasks[0].corrections, 1);
});
test("independent objections survive a second opinion, no repeat escalation on clean revision", () => {
  const { s, send, reserve, finish, inspect } = fixture(1, 0, Array(5).fill("t0"));
  reserve();
  const ev = finish();
  send("accept", { ...ev, reason: "checked" });
  const reviewers = [0, 1, 2, 3, 4].map((i) => inspect("r" + i));
  const clean = reviewers.pop();
  for (const reviewer of reviewers)
    send("review", { ...ev, ...reviewer, proof: "bug", ...verdict("bug") });
  send("assess", {
    ...ev,
    reviewer: "triage",
    model: "gemini-4-neon",
    hold: false,
    proof: "low impact",
  });
  send("review", { ...ev, ...clean, proof: "ok", ...verdict() });
  assert.throws(() => send("accept", { ...ev, reason: "must not clear" }));
  const newer = { ...ev, commit: newSha };
  send("change", { ...newer, correction: fix(["bug"]) });
  assert.throws(
    () => send("review", { ...newer, ...clean, proof: "ok again", ...verdict() }),
    /exact result/,
  );
  assert.equal(s.tasks[0].hold, false);
  assert.equal(s.tasks[0].rejections, 4);
});
test("stock remote identity, no dispatch cancellation and release external seat", () => {
  const { s, send, reserve, launch } = fixture(2, 1);
  reserve("t0", { host: "windows" });
  send("observe", {
    id: "t0",
    attempt: s.tasks[0].attempts.at(-1).key,
    taskId: "task",
    childThreadId: null,
    clientRequestId: launch(),
    remoteChild: { environmentId: "windows", threadId: "remote" },
    state: "running",
  });
  const work = { id: "t0", attempt: s.tasks[0].attempts.at(-1).key };
  assert.throws(() => send("observe", { ...work, state: "cancelled" }), /Reconcile/);
  send("observe", { ...work, state: "running", followup: { taskId: "next", runId: "next-run" } });
  const remoteChild = { environmentId: "windows", threadId: "remote" };
  const native = {
    remoteChild,
    childRunId: null,
    workState: "result_available",
    hasPendingChildRuns: false,
    status: "completed",
  };
  const complete = { ...work, session: s.history[0].at, source: "wake", commit: sha, result: "ok" };
  send("reconcile", { ...complete, native: { ...native, taskId: "next" } });
  assert.equal(occupancy(s), 2);
  send("reconcile", { ...complete, native: { ...native, taskId: "task" } });
  assert.equal(occupancy(s), 1);
  reserve("t1");
  send("observe", {
    id: "t1",
    attempt: s.tasks[1].attempts.at(-1).key,
    state: "cancelled",
    reason: "confirmed never sent",
  });
  send("budget", { external: 1 });
  assert.throws(() => send("close", { reason: "premature" }));
  assert.equal(occupancy(s), 2);
});
test("recover a crashed writer, protect older notes, skip linked files", () => {
  const cwd = fs.mkdtempSync(join(tmpdir(), "tl-recovery-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd });
    const cli = join(process.cwd(), "teamlead-v2/tl.mjs");
    const run = (args, input) =>
      execFileSync("node", [cli, ...args], { cwd, input, encoding: "utf8", stdio: "pipe" });
    assert.match(run(["board"]), /No team/);
    const lock = join(cwd, ".git/teamlead-v2.lock");
    fs.mkdirSync(lock);
    fs.writeFileSync(join(lock, "9999999-interrupted"), hostname());
    run(["memory", "write", "MEMORY.md", "new"], "index");
    assert.throws(() => run(["memory", "digest", "sessions/2020-01-01-old.md", "new"], "bad"));
    fs.mkdirSync(join(cwd, ".teamlead/memory/topics"));
    fs.symlinkSync("../MEMORY.md", join(cwd, ".teamlead/memory/topics/link.md"));
    assert.deepEqual(JSON.parse(run(["memory", "list"])), ["MEMORY.md"]);
    fs.mkdirSync(join(cwd, ".teamlead/memory/sessions"));
    for (const date of ["20200101", "2020-01-01"]) {
      const path = "sessions/" + date + "-123608-e07c.md";
      const original = "<!-- tl:digest -->\nold\n<!-- /tl:digest -->\nhuman";
      fs.writeFileSync(join(cwd, ".teamlead/memory", path), original);
      const { revision } = JSON.parse(run(["memory", "read", path]));
      for (const action of ["digest", "preview"]) {
        assert.throws(() => run(["memory", action, path, revision], "new"), /Historical note/);
      }
      assert.equal(JSON.parse(run(["memory", "read", path])).content, original);
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
test("native ID mismatch fails closed and recovers without copying encoded identifiers", () => {
  const { s, send, reserve, launch } = fixture();
  reserve();
  const ids = { id: "t0", attempt: s.tasks[0].attempts.at(-1).key };
  send("observe", {
    ...ids,
    state: "running",
    clientRequestId: launch(),
    taskId: "node%3At",
    childThreadId: "thread%3Achild",
    runId: "r%253A1",
  });
  const native = {
    taskId: "node%3At",
    childThreadId: "thread%3Achild",
    childRunId: "r%253A1",
    status: "completed",
    workState: "result_available",
    hasPendingChildRuns: false,
  };
  const done = {
    ...ids,
    source: "wake",
    session: s.history[0].at,
    native,
    commit: sha,
    result: "verified",
  };
  assert.throws(
    () => send("reconcile", { ...done, native: { ...native, childRunId: "r%3A1" } }),
    /mismatch/,
  );
  send("reconcile", done);
  assert.equal(s.tasks[0].attempts.length, 1);
  assert.equal(s.tasks[0].state, "completed");
});
test("unassigned task stays on project limit when a temporary lower ceiling is lifted", () => {
  const { s, send, reserve, finish } = fixture();
  send("permission", { limit: 0, reason: "pause corrections" });
  send("permission", { limit: 6, reason: "raise ceiling" });
  reserve();
  const ev = finish();
  send("check", { ...ev, pass: false, proof: "broken" });
  assert.throws(() => reserve("t0", { strategy: "fix" }), /Reproduce the problem first/);
  assert.equal(s.tasks[0].corrections, 0);
  reserve("t0", { strategy: "fix", correction: fix() });
  assert.equal(s.tasks[0].corrections, 1);
});
test("a delayed pause never weakens halt, array options serialize as a portable record", () => {
  const { s, send, reserve } = fixture();
  reserve("t0", { target: { ...target, options: [{ id: "effort", value: "high" }] } });
  assert.deepEqual(s.tasks[0].attempts[0].target, target);
  send("halt", { reason: "stop" });
  send("pause", { reason: "late" });
  assert.equal(s.phase, "halt");
});

function globalTrial(t) {
  const home = fs.mkdtempSync(join(tmpdir(), "lead 'trial-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: process.env.PATH };
  const install = (...args) =>
    execFileSync(process.execPath, ["install.mjs", "--global", ...args], { env, stdio: "pipe" });
  const root = join(home, ".agents/skills/teamlead-v2");
  return { home, root, env, install };
}

test("one install registers three providers and keeps other hooks and later edits on removal", (t) => {
  const { home, root, install } = globalTrial(t);
  const config = join(home, ".claude/settings.json");
  fs.mkdirSync(dirname(config));
  const existing = {
    hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "my-hook" }] }] },
    theme: "dark",
  };
  fs.writeFileSync(config, JSON.stringify(existing));
  fs.chmodSync(config, 0o644);
  const request = install()
    .toString()
    .split("\n")
    .find((line) => line.includes("t3_mcp_server_update"));
  const registered = JSON.parse(request.slice(request.indexOf("{"), request.lastIndexOf("}") + 1));
  assert.deepEqual(registered, {
    name: "teamlead",
    server: {
      command: process.execPath,
      args: [join(root, "stock.mjs")],
      enabled: true,
      eager: true,
    },
  });
  assert.equal(fs.existsSync(registered.server.args[0]), true);
  install();
  install("update");
  install("status");
  for (const base of [".claude", ".gemini/config", ".agents"]) {
    const skill = fs.readFileSync(join(home, base, "skills/teamlead-v2/SKILL.md"), "utf8");
    assert.match(skill, /tl\.mjs/);
    assert.ok(!skill.includes("node .agents/skills/"));
  }
  const updated = JSON.parse(fs.readFileSync(config, "utf8"));
  assert.equal(updated.hooks.UserPromptSubmit.length, 2);
  assert.equal(fs.statSync(config).mode & 0o777, 0o644);
  updated.theme = "light";
  fs.writeFileSync(config, JSON.stringify(updated));
  const custom = join(root, "tl.mjs");
  const original = fs.readFileSync(custom);
  fs.appendFileSync(custom, "\n");
  assert.throws(() => install("remove"));
  assert.equal(fs.existsSync(join(root, "SKILL.md")), true);
  fs.writeFileSync(custom, original);
  install("remove");
  assert.deepEqual(JSON.parse(fs.readFileSync(config, "utf8")), { ...existing, theme: "light" });
  assert.ok(!fs.existsSync(join(home, ".codex/hooks.json")));
  assert.ok(!fs.existsSync(join(home, ".gemini/config/rules/teamlead-v2.md")));
  assert.ok(!fs.existsSync(root));
});

test("global hook checks an exact T3 identity across provider changes and leaves other chats alone", (t) => {
  const { home, root, install, env } = globalTrial(t);
  install();
  const cwd = join(home, "project");
  fs.mkdirSync(cwd);
  execFileSync("git", ["init", "-q"], { cwd });
  const call = (file, args, thread, input) =>
    execFileSync(process.execPath, [join(root, file), ...args], {
      env: { ...env, T3CODE_THREAD_ID: thread },
      input,
      cwd,
      encoding: "utf8",
      stdio: "pipe",
    });
  const cli = (thread, ...args) => call("tl.mjs", args, thread);
  const hook = (provider, thread, name = "UserPromptSubmit") =>
    JSON.parse(call("hook.mjs", [provider], thread, JSON.stringify({ cwd, hook_event_name: name })))
      .hookSpecificOutput?.additionalContext;
  assert.equal(hook("codex", "lead"), undefined);
  const send = (thread, op, rev) =>
    cli(
      thread,
      "event",
      JSON.stringify({
        ...bind,
        op,
        key: "fixture-" + rev,
        rev,
        goal: "private prose",
        reason: "fixture",
      }),
    );
  send("lead", "init", 0);
  send("lead", "halt", 1);
  assert.throws(() => send("other", "resume", 2));
  for (const name of ["UserPromptSubmit", "SessionStart"]) {
    assert.equal(hook("claude", "other", name), undefined);
    assert.match(hook("claude", "lead", name), /phase halt/i);
    assert.match(hook("codex", "wrong-process", name), /recover/);
    assert.doesNotMatch(
      hook("codex", "wrong-process", name),
      /private prose|existing integrating lead/,
    );
  }
  const nested = join(cwd, "apps", "web");
  fs.mkdirSync(nested, { recursive: true });
  const nestedHook = () =>
    JSON.parse(
      call(
        "hook.mjs",
        ["claude"],
        "lead",
        JSON.stringify({ cwd: nested, hook_event_name: "SessionStart" }),
      ),
    );
  assert.match(nestedHook().hookSpecificOutput.additionalContext, /phase halt/i);
  fs.mkdirSync(join(nested, ".git"));
  assert.deepEqual(nestedHook(), {});
  assert.equal(cli("other", "recover"), "");
  assert.match(cli("lead", "recover"), /explicit owner resume/);
  assert.equal(JSON.parse(cli("lead", "show")).revision, 2);
  send("lead", "close", 2);
  assert.equal(hook("claude", "lead"), undefined);
  assert.equal(hook("codex", "lead"), undefined);
  assert.equal(cli("lead", "recover"), "");
});

test("a conflicting global registration leaves all other providers untouched", (t) => {
  const { home, install, root } = globalTrial(t);
  const old = join(home, ".gemini/config/skills/teamlead-v2");
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(join(old, "SKILL.md"), "personal");
  assert.throws(() => install());
  assert.ok(!fs.existsSync(root));
  assert.equal(fs.readFileSync(join(old, "SKILL.md"), "utf8"), "personal");
});

test("stock stdio checks the live board even in a session started before initialization", async (t) => {
  const { home, root, env, install } = globalTrial(t);
  install();
  const cwd = join(home, "repo");
  fs.mkdirSync(cwd);
  execFileSync("git", ["init", "-q"], { cwd });
  const { spawn } = await import("node:child_process");
  const { createInterface } = await import("node:readline");
  const running = (thread) => {
    const child = spawn(process.execPath, [join(root, "stock.mjs")], {
      env: { ...env, T3CODE_THREAD_ID: thread },
      cwd,
    });
    t.after(() => child.stdin.end());
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let id = 0;
    return async (method, params = {}) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id: ++id }) + "\n");
      const response = JSON.parse((await lines.next()).value);
      assert.equal(response.id, id);
      assert.doesNotMatch(JSON.stringify(response), /private prose/);
      return response;
    };
  };
  const rpc = running("lead");
  const params = { name: "teamlead_recover", arguments: {} };
  const initial = (await rpc("initialize", { protocolVersion: "2025-06-18" })).result;
  assert.equal(initial.protocolVersion, "2025-06-18");
  assert.match(initial.instructions, /teamlead_recover/);
  assert.doesNotMatch(initial.instructions, /You are/);
  assert.equal((await rpc("tools/list")).result.tools[0].annotations.readOnlyHint, true);
  const text = async (send) => (await send("tools/call", params)).result.content[0].text;
  assert.match(await text(rpc), /No active/);
  const event = (op, rev) =>
    execFileSync(
      process.execPath,
      [
        join(root, "tl.mjs"),
        "event",
        JSON.stringify({
          ...bind,
          op,
          rev,
          key: "evt-" + rev,
          goal: "private prose",
          reason: "test",
        }),
      ],
      { cwd, env },
    );
  event("init", 0);
  assert.match(await text(rpc), /Phase open, revision 1/);
  const other = running("worker");
  assert.equal((await other("initialize")).result.instructions, initial.instructions);
  assert.equal(
    (await other("tools/call", { ...params, arguments: { thread: "lead" } })).error.code,
    -32602,
  );
  assert.match(await text(other), /No active/);
  event("halt", 1);
  const resumed = running("lead");
  assert.match((await resumed("initialize")).result.instructions, /existing TeamLead V2/);
  assert.match(await text(rpc), /Phase halt, revision 2/);
  event("close", 2);
  assert.match(await text(resumed), /No active/);
  assert.equal((await running("lead")("initialize")).result.instructions, undefined);
  const board = join(cwd, ".teamlead/v2/board.json");
  fs.writeFileSync(board, "private prose");
  assert.equal((await rpc("tools/call", params)).result.isError, true);
  fs.unlinkSync(board);
  fs.symlinkSync(join(cwd, "README.md"), board);
  assert.equal((await rpc("tools/call", params)).result.isError, true);
});

test("stock recovery uses the same checkout boundary as the shell and refuses missing identities", (t) => {
  const { home, env, root, install } = globalTrial(t);
  install();
  const primary = join(home, "primary");
  const alias = join(home, "alias");
  const sub = join(primary, "sub");
  const file = join(primary, ".teamlead/v2/board.json");
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.mkdirSync(join(primary, ".git"));
  fs.symlinkSync(primary, alias);
  const write = (project) => fs.writeFileSync(file, JSON.stringify({ ...fixture().s, project }));
  const run = (file, args, cwd, thread, input) =>
    execFileSync(process.execPath, [join(root, file), ...args], {
      env: { ...env, T3CODE_THREAD_ID: thread },
      cwd,
      input,
      encoding: "utf8",
    });
  const stock = (cwd, thread) => {
    const input = [
      "",
      "bad",
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "teamlead_recover" },
      }),
    ].join("\n");
    const responses = run("stock.mjs", [], cwd, thread, input)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(responses.length, 2);
    assert.equal(responses[0].error.code, -32700);
    assert.equal(responses[1].id, 3);
    return responses[1].result;
  };
  const check = (active) => {
    const shell = run("tl.mjs", ["recover"], sub, "lead");
    const result = stock(sub, "lead").content[0].text;
    if (active) {
      assert.match(shell, /existing integrating lead/);
      assert.equal(result, shell.trimEnd());
    } else {
      assert.equal(shell, "");
      assert.match(result, /No active/);
    }
  };
  write(alias);
  check(true);
  assert.equal(stock(sub, undefined).isError, true);
  write(home);
  check(false);
  write(primary);
  fs.writeFileSync(join(sub, ".git"), "gitdir: elsewhere");
  check(false);
  fs.unlinkSync(join(sub, ".git"));
  fs.mkdirSync(join(sub, ".git"));
  check(false);
});

test("handoff and health inspect the project without writing or resuming it", (t) => {
  const cwd = fs.mkdtempSync(join(tmpdir(), "tl-handoff-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  const cli = join(process.cwd(), "teamlead-v2/tl.mjs");
  const run = (args, input, thread = bind.lead) =>
    execFileSync(process.execPath, [cli, ...args], {
      cwd,
      input,
      stdio: "pipe",
      encoding: "utf8",
      env: { ...process.env, T3CODE_THREAD_ID: thread },
    });
  const get = (...args) => JSON.parse(run(args));
  assert.ok(get("memory", "health").findings.length);
  assert.ok(get("handoff").memoryHealth.counts.findings);
  assert.equal(fs.existsSync(join(cwd, ".teamlead")), false);
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit",
    "--allow-empty",
    "-qm",
    "fixture",
  );
  const head = git("rev-parse", "HEAD");
  const events = [
    { op: "init", goal: "private goal" },
    { op: "propose", catalog, tasks: [{ ...assignment, id: "work", title: "inspect" }] },
    { op: "approve", proposal: "k1", reason: "owner confirmed" },
    { op: "halt", reason: "owner" },
  ].map((e, rev) => ({ ...bind, key: "k" + rev, rev, ...e }));
  for (const e of events) run(["event"], JSON.stringify(e));
  const before = run(["show"]);
  const body = run(["handoff", "digest"]);
  assert.match(body, new RegExp("Git HEAD: " + head));
  assert.match(body, /Checkout: clean/);
  assert.match(body, /halt at revision 4/);
  assert.match(body, /work \(planned\)/);
  assert.doesNotMatch(body, /private goal/);
  assert.throws(() => run(["handoff", "digest"], "", "other"), /owning T3 thread/);
  const now = new Date();
  const date = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const path = "sessions/" + date + "-example.md";
  run(["memory", "digest", path, "new"], body);
  const revision = get("memory", "read", path).revision;
  fs.writeFileSync(join(cwd, "local.txt"), "uncommitted");
  assert.match(run(["handoff", "digest"]), /Checkout: local changes/);
  const report = get("handoff");
  assert.equal(report.latestDigest.path, path);
  assert.equal(report.latestDigest.headMatches, true);
  assert.equal(report.latestDigest.boardMatches, true);
  assert.equal(report.git.head, head);
  assert.equal(report.git.dirty, true);
  assert.equal(report.board.phase, "halt");
  assert.equal(report.board.threadMatches, true);
  assert.equal(report.board.revision, 4);
  assert.deepEqual(report.memoryHealth, get("memory", "health"));
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit",
    "--allow-empty",
    "-qm",
    "advance",
  );
  assert.equal(get("handoff").latestDigest.headMatches, false);
  git("checkout", "--detach", "-q", head);
  assert.equal(get("handoff").git.branch, null);
  assert.equal(run(["show"]), before);
  run(["event"], JSON.stringify({ ...bind, op: "note", reason: "follow up", rev: 4, key: "k4" }));
  assert.equal(get("handoff").latestDigest.boardMatches, false);
  assert.equal(get("memory", "read", path).revision, revision);
});

test("a session requires a separate decision and fresh catalog, then reports only captured Git evidence", (t) => {
  const cwd = fs.mkdtempSync(join(tmpdir(), "tl-proposal-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit",
    "--allow-empty",
    "-qm",
    "base",
  );
  const base = git("rev-parse", "HEAD");
  const cli = join(process.cwd(), "teamlead-v2/tl.mjs");
  const run = (op, input) =>
    JSON.parse(
      execFileSync(process.execPath, [cli, op], {
        cwd,
        encoding: "utf8",
        stdio: "pipe",
        input: JSON.stringify(input),
        env: { ...process.env, T3CODE_THREAD_ID: bind.lead },
      }),
    );
  let rev = 0;
  const event = (op, fields = {}) => ({ ...bind, op, key: "r" + rev, rev, ...fields });
  const send = (op, fields = {}) => {
    rev = run("event", event(op, fields)).revision;
  };
  const tasks = [
    {
      ...assignment,
      id: "build",
      title: "Build",
      repository: cwd,
      branch: git("branch", "--show-current"),
      base,
    },
  ];
  const reserve = {
    proposal: "r1",
    id: "build",
    base,
    target,
    why: "owner",
    strategy: "first",
    catalog,
  };
  const approval = { proposal: "r1", reason: "owner confirmed" };
  send("init", { goal: "trial" });
  assert.throws(() => send("plan", { tasks }), /propose/);
  assert.throws(
    () => run("event", [event("propose", { tasks, catalog }), event("approve", approval)]),
    /separately/,
  );
  send("propose", { tasks, catalog });
  assert.throws(() => send("reserve", reserve), /approved/);
  assert.throws(() => send("approve", { ...approval, proposal: "wrong" }), /Stale/);
  assert.throws(
    () => send("approve", { ...approval, proposalDigest: "wrong" }),
    /contents changed/,
  );
  send("approve", { ...approval, proposalDigest: run("show").proposal.digest });
  assert.throws(() => send("reserve", { ...reserve, catalog: { providers: [] } }), /unavailable/);
  assert.throws(() => send("reserve", { ...reserve, base: newSha }), /differs/);
  git("branch", "-m", "moved-after-approval");
  assert.match(run("ready").blocked[0].reason, /checkout changed/);
  assert.throws(() => send("reserve", reserve), /checkout changed/);
  git("branch", "-m", tasks[0].branch);
  assert.deepEqual(run("ready").ready, ["build"]);
  assert.throws(
    () =>
      send("reserve", {
        ...reserve,
        catalog: { providers: [{ ...catalog.providers[0], driverKind: undefined }] },
      }),
    /driverKind/,
  );
  send("reserve", reserve);
  const result = { id: "build", attempt: "r3", commit: base };
  const session = run("show").history[0].at;
  send("launch", { id: result.id, attempt: result.attempt, proposal: "r1", session, catalog });
  send("reconcile", {
    ...result,
    session,
    source: "wake",
    clientRequestId: run("show").tasks[0].attempts[0].clientRequestId,
    native: {
      taskId: "worker",
      childThreadId: "child",
      status: "completed",
      workState: "result_available",
      hasPendingChildRuns: false,
    },
    result: "ready",
  });
  send("check", { ...result, proof: "verified", pass: true });
  send("accept", { ...result, reason: "local" });
  const capture = { ...result, integrationRepo: cwd, workerRepo: cwd };
  assert.throws(() => send("delivery", { ...capture, snapshot: {} }), /Capture/);
  const replay = event("delivery", capture);
  send("delivery", capture);
  assert.equal(run("event", replay).revision, rev);
  const delivery = run("delivery").tasks[0];
  assert.equal(delivery.integrated, true);
  assert.equal(delivery.snapshot.integration.clean, true);
  assert.equal(delivery.snapshot.worker.commit, base);
  assert.equal(delivery.pushed, null);
  assert.equal(delivery.installed, null);
  assert.equal(run("handoff").deliveries[0].integration.commit, base);
  assert.equal(run("handoff").proposal.status, "approved");
  const board = run("show");
  assert.ok(!JSON.stringify(board).includes("canRunChildTask"));
  assert.equal(
    fs.readFileSync(join(cwd, ".teamlead/v2/revision.txt"), "utf8"),
    board.history[0].at + "/" + rev,
  );
  send("change", { ...result, commit: newSha });
  assert.equal(run("delivery").tasks[0].snapshot, null);
  send("note", { reason: "🧩".repeat(270000) });
  const path = join(cwd, ".teamlead/v2");
  const bytes = fs.readFileSync(join(path, "board.json"));
  const prefix = new TextDecoder().decode(bytes.subarray(0, 1024 * 1024), { stream: true });
  assert.equal(prefix + fs.readFileSync(join(path, "board-1.txt"), "utf8"), bytes.toString());
  assert.match(
    JSON.parse(prefix + fs.readFileSync(join(path, "board-1.txt"), "utf8")).pageHash,
    /^[a-f0-9]{64}$/,
  );
});

test("legacy repeated task IDs require exact run evidence and isolate ambiguous wakes", () => {
  const { s, send, reserve } = fixture();
  reserve();
  const a = s.tasks[0].attempts[0];
  delete a.clientRequestId;
  const work = { id: "t0", attempt: a.key, session: s.history[0].at };
  const native = { taskId: "legacy", childThreadId: "child", childRunId: "one", status: "running" };
  assert.throws(() => send("reconcile", { ...work, native, source: "recovery" }), /legacy request/);
  send("reconcile", {
    ...work,
    native,
    source: "recovery",
    proof: "verified original request and task",
  });
  a.followups = [{ taskId: "legacy", runId: "two" }];
  send("halt", { reason: "owner" });
  const cancel = { ...work, taskId: "legacy", status: "requested" };
  assert.throws(() => send("cancel", cancel), /Ambiguous/);
  send("cancel", { ...cancel, runId: "one" });
  const terminal = {
    ...native,
    status: "cancelled",
    workState: "result_available",
    hasPendingChildRuns: false,
  };
  const result = { ...terminal, latestTerminalRunId: "two", latestTerminalStatus: "completed" };
  const original = { threadId: "child", runId: "one", status: "cancelled" };
  const followup = { threadId: "child", runId: "two", status: "completed" };
  const event = {
    ...work,
    source: "recovery",
    native: result,
    result: "verified followup",
    commit: sha,
  };
  for (const legacyRun of [
    undefined,
    { ...original, threadId: "other" },
    { ...followup, status: "failed" },
    { ...original, status: "running" },
    { ...original, runId: "absent" },
  ]) {
    assert.throws(() => send("reconcile", { ...event, legacyRun }));
  }
  const plan = recoveryPlan(s, {
    ...bind,
    session: work.session,
    signals: [
      { ...result, legacyRun: original, childThreadId: "wrong" },
      { ...result, legacyRun: followup },
    ],
  });
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.missed[0].runId, "two");
  assert.equal(plan.missed[0].status, "completed");
  send("reconcile", { ...event, legacyRun: followup });
  assert.equal(occupancy(s), 2);
  assert.equal(a.followups[0].runId, "two");
  assert.equal(a.followups[0].outcome.status, "completed");
  assert.throws(() => send("reconcile", { ...event, legacyRun: followup }), /already terminal/);
  send("reconcile", { ...event, legacyRun: original });
  assert.equal(a.outcome.status, "cancelled");
  assert.equal(s.tasks[0].state, "completed");
  assert.equal(occupancy(s), 1);
});

for (const linked of [true, false]) {
  test(
    linked
      ? "legacy linked runs settle separately from peer stop evidence"
      : "legacy local runs survive an unrelated later turn on the same thread",
    () => {
      const { s, send, reserve } = fixture(1, linked ? 1 : 0);
      reserve("t0", linked ? { host: "windows" } : {});
      const a = s.tasks[0].attempts[0];
      const taskId = "old";
      const remoteChild = { environmentId: "windows", threadId: "child" };
      delete a.clientRequestId;
      Object.assign(a, {
        taskId,
        runId: "one",
        state: "running",
        followups: [{ taskId, runId: "two" }],
        ...(linked ? { remoteChild } : { childThreadId: "child" }),
      });
      send("halt", { reason: "owner" });
      const session = s.history[0].at;
      const native = {
        taskId,
        status: "cancelled",
        workState: "result_available",
        hasPendingChildRuns: false,
        ...(linked
          ? {
              remoteChild,
              childThreadId: null,
              childRunId: null,
              latestTerminalRunId: null,
              latestTerminalStatus: null,
            }
          : {
              childThreadId: "child",
              childRunId: "one",
              latestTerminalRunId: "unrelated",
              latestTerminalStatus: "completed",
            }),
      };
      const proof = (runId) =>
        linked
          ? {
              remoteStop: {
                ...remoteChild,
                taskId,
                runId,
                active: false,
                queued: false,
                evidence: "peer idle",
              },
            }
          : { legacyRun: { threadId: "child", runId, status: "cancelled" } };
      const plan = (...ids) =>
        recoveryPlan(s, {
          ...bind,
          session,
          signals: ids.map((id) => ({ ...native, ...proof(id) })),
        });
      const settle = (fields) =>
        send("reconcile", {
          id: "t0",
          attempt: a.key,
          session,
          source: "recovery",
          native,
          ...fields,
        });
      assert.throws(() => settle({}));
      assert.throws(() => settle(proof("unrelated")));
      if (linked)
        assert.throws(
          () => settle({ remoteStop: { ...proof("one").remoteStop, queued: true } }),
          /remote thread/,
        );
      assert.deepEqual(plan("two").conflicts, []);
      assert.deepEqual(
        plan("two", "one").missed.map((item) => item.runId),
        ["one", "two"],
      );
      settle(proof("two"));
      assert.throws(() => send("resume", { reason: "owner" }), /Reconcile/);
      settle(proof("one"));
      assert.equal(occupancy(s), 1);
      send("resume", { reason: "owner" });
    },
  );
}

test("progress may omit a bound launch request but cannot replace it", () => {
  const { s, reserve, launch, send } = fixture();
  reserve();
  const clientRequestId = launch();
  const work = { id: "t0", attempt: s.tasks[0].attempts[0].key };
  send("observe", {
    ...work, clientRequestId, state: "unknown", taskId: "task", childThreadId: "child", runId: "run",
  });
  const before = structuredClone(s);
  assert.throws(
    () => send("observe", { ...work, state: "running", clientRequestId: "other" }),
    /Verify original launch request/,
  );
  assert.deepEqual(s, before);
  send("observe", { ...work, state: "waiting", question: "Which file?", clientRequestId });
  assert.equal(s.tasks[0].state, "waiting");
  send("observe", { ...work, state: "running" });
  assert.equal(s.tasks[0].state, "running");
});
