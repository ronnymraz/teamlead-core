import test from "node:test";
import { statusSnapshot } from "./teamlead-v2/status.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

function fixture(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "review workflow ")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(cwd, "user.config"), T3CODE_THREAD_ID: "lead" };
  const run = (program, args, input) => execFileSync(program, args, {
    cwd, env, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  }).trim();
  const git = (...args) => run("git", args);
  git("init", "--template=", "-qb", "main");
  writeFileSync(join(cwd, "file"), "original");
  git("add", "--", "file");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
  const base = git("rev-parse", "HEAD");
  const cli = (cmd, arg) => JSON.parse(run(process.execPath, [
    fileURLToPath(new URL("./teamlead-v2/tl.mjs", import.meta.url)), cmd, ...(arg ? [arg] : []),
  ]));
  let rev = 0;
  const send = (op, data) => {
    const event = { environment: "local", project: "app", lead: "lead", op, rev, key: op + rev, ...data };
    rev = cli("event", JSON.stringify(event)).revision;
    return event;
  };
  send("init", { goal: "Ship using our project process" });
  const target = { providerInstanceId: "codex", model: "test", options: {} };
  const catalog = { providers: [{ providerInstanceId: "codex", driverKind: "codex",
    canRunChildTask: true, models: [{ id: "test", options: [] }] }] };
  const propose = (reviewWorkflow) => send("propose", { catalog, tasks: [{
    id: "W", role: "implementation", title: "Change file", scope: "file", checks: "tests",
    repository: cwd, base, branch: "main", why: "owner request", target, writePaths: ["file"], reviewWorkflow,
  }] });
  return { git, cli, send, propose, base, target, catalog };
}

test("an existing PR reviewer can review after opening the PR without a TeamLead duplicate", (t) => {
  const { git, cli, propose, send, base, target, catalog } = fixture(t);
  git("config", "--global", "teamlead.reviewWorkflow", "teamlead");
  git("config", "--local", "teamlead.reviewWorkflow", "pull-request");
  const event = propose();
  const plan = cli("show").proposal;
  assert.equal(plan.tasks[0].reviewWorkflow, "pull-request");
  assert.equal(plan.tasks[0].reviewSource, "local");
  git("config", "--local", "teamlead.reviewWorkflow", "teamlead");
  cli("event", JSON.stringify(event));
  const session = cli("show").history[0].at;
  const proposal = plan.key;
  send("approve", { proposal, proposalDigest: plan.digest, reason: "approved PR workflow" });
  const attempt = send("reserve", { proposal, id: "W", base, target, catalog, why: "test", strategy: "test" }).key;
  const input = { id: "W", attempt, session };
  send("launch", { ...input, proposal, catalog });
  const clientRequestId = cli("show").tasks[0].attempts[0].clientRequestId;
  const result = { ...input, commit: "b".repeat(40) };
  send("reconcile", { ...result, source: "wake", result: "implemented", clientRequestId,
    native: { taskId: "task", childThreadId: "child", status: "completed", workState: "result_available", hasPendingChildRuns: false } });
  assert.equal(cli("integration", "W").ready, false);
  send("check", { ...result, pass: true, proof: "tests passed" });
  send("accept", { ...result, reason: "ready to propose" });
  const status = cli("integration", "W");
  assert.equal(status.ready, true);
  assert.equal(status.review, null);
  assert.match(status.next, /pull request/i);
  const board = cli("show");
  assert.equal(board.tasks.length, 1);
  const snapshot = statusSnapshot(board);
  assert.equal(snapshot.tasks.items[0].reviewWorkflow, "pull-request");
  assert.equal(snapshot.tasks.items[0].reviews.verdict, "none");
  assert.equal(snapshot.decisions.items.some((d) => d.kind === "landing"), false);
  assert.throws(() => propose("project"), /Cannot replace started task/);
  propose();
  assert.equal(cli("show").proposal.tasks[0].reviewWorkflow, "pull-request");
  assert.equal(cli("show").proposal.tasks[0].reviewSource, "local");
});

test("project process is the default, user and project choices can be overridden for one proposal", (t) => {
  const { cli, git, propose } = fixture(t);
  assert.equal(cli("startup").correctionLimit, "unlimited");
  assert.equal(cli("workflow").reviewWorkflow, "project");
  git("config", "--global", "teamlead.reviewWorkflow", "pull-request");
  assert.equal(cli("workflow").source, "global");
  propose();
  assert.equal(cli("show").proposal.tasks[0].reviewWorkflow, "pull-request");
  assert.equal(cli("show").proposal.tasks[0].reviewSource, "global");
  git("config", "--local", "teamlead.reviewWorkflow", "teamlead");
  assert.throws(() => propose(), /independent review/);
  propose("project");
  assert.equal(cli("show").proposal.tasks[0].reviewSource, "owner");
  assert.equal(cli("show").proposal.tasks[0].reviewWorkflow, "project");
  assert.throws(() => propose("mistyped"), /reviewWorkflow/);
  git("config", "--local", "teamlead.reviewWorkflow", "invalid");
  assert.throws(() => propose(), /reviewWorkflow/);
});


test("TeamLead cannot dispatch without a planned independent reviewer", (t) => {
  const { git, propose } = fixture(t);
  git("config", "--local", "teamlead.reviewWorkflow", "teamlead");
  assert.throws(() => propose(), /independent review/);
});
