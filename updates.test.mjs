import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { handoff } from "./teamlead-v2/handoff.mjs";
import { restore } from "./teamlead-v2/recovery.mjs";

test("the chat handoff and local MCP give the same short update without board prose", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "lead-update-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  const lead = "lead";
  const run = (script, args, input) => JSON.parse(execFileSync(process.execPath,
    [fileURLToPath(new URL("./teamlead-v2/" + script, import.meta.url)), ...args],
    { cwd, input: JSON.stringify(input) + "\n", encoding: "utf8",
      env: { HOME: cwd, PATH: process.env.PATH, T3CODE_THREAD_ID: lead } },
  ));
  const cli = (...args) => run("tl.mjs", args, {});
  const event = (op, rev, session) => run("tl.mjs", ["event"], {
    op, rev, session, key: "e" + rev, environment: "local", project: "p", lead,
    goal: "PRIVATE project", reason: "PRIVATE reason",
  });
  event("init", 0);
  const { session } = cli("controls");
  for (const [op, rev, expected] of [["pause", 1, /paused/i], ["halt", 2, /stopped/i]]) {
    event(op, rev, session);
    const report = cli("handoff");
    assert.match(report.update, expected);
    assert.ok(report.update.endsWith("Revision " + (rev + 1) + "."));
    const request = { jsonrpc: "2.0", method: "tools/call", id: 1,
      params: { name: "teamlead_recover", arguments: {} } };
    const text = run("stock.mjs", [], request).result.content[0].text;
    assert.ok(text.includes(report.update));
    assert.doesNotMatch(text, /PRIVATE/);
    assert.equal(cli("show").revision, rev + 1);
  }
});

const now = Date.parse("2030-01-01T00:00:00Z");
function summary(state, changes = {}, overrides = {}) {
  const task = { id: "PRIVATE-id", state, title: "PRIVATE title", attempts: [], ...changes };
  if (["waiting", "running", "unknown"].includes(state)) {
    task.attempts.push({ key: "PRIVATE-key", state, taskId: "native", childThreadId: "worker" });
  }
  const board = {
    environment: "mac", project: "fixture", lead: "lead", version: 2, phase: "open", revision: 2,
    proposal: { status: "approved" }, tasks: [task],
    history: [{ at: new Date(now).toISOString(), payload: '{"op":"init"}' },
      { at: new Date(now).toISOString(), payload: JSON.stringify({
        op: "observe", id: task.id, attempt: "PRIVATE-key", taskId: "native",
        childThreadId: "worker", state, question: changes.question,
      }) }],
    ...overrides,
  };
  const options = { now };
  const { update } = handoff({ board, thread: "lead", git: {}, options });
  const recovery = restore(board, "lead", undefined, options);
  if (Number.isSafeInteger(board.revision)) assert.ok(recovery.includes(update));
  else assert.match(recovery, /cannot be verified/);
  assert.doesNotMatch(update, /PRIVATE|native|reconcile|SHA|\bIDs?\b/);
  assert.ok(update.length < 300);
  return update;
}

test("a wait or failed review alone never asks the owner for help", () => {
  const waiting = summary("waiting");
  assert.match(waiting, /waiting/i);
  assert.doesNotMatch(waiting, /question|your|you need/i);
  assert.match(summary("waiting", { question: "PRIVATE question" }), /question/i);
  assert.match(summary("unknown"), /confirm/i);
  const blocked = summary("blocked", { reviews: [{ reject: true, commit: "a".repeat(40),
    proof: "PRIVATE" }], commit: "a".repeat(40) });
  assert.match(blocked, /review/i);
  assert.doesNotMatch(blocked, /your|you need/i);
});

test("chat and recovery distinguish a question without text from a child wait", () => {
  const history = [{ at: new Date(now - 10000).toISOString(), payload: '{"op":"init"}' }];
  const add = (age, hasPendingQuestion, hasPendingChildRuns) => {
    const at = new Date(now - age).toISOString();
    history.push({ at, key: "event" + history.length, payload: JSON.stringify({
      environment: "mac", project: "fixture", lead: "lead", session: history[0].at,
      op: "reconcile", id: "PRIVATE-id", attempt: "PRIVATE-key",
      native: { taskId: "native", childThreadId: "worker", status: "waiting",
        workState: "working", updatedAt: at, hasPendingQuestion, hasPendingChildRuns },
    }) });
    return summary("waiting", {}, { history, revision: history.length });
  };
  assert.doesNotMatch(add(5000, false, true), /question/);
  assert.match(add(4000, true, false), /worker has a question/);
  assert.match(add(3000, true, true), /worker has a question/);
  assert.match(add(4500, false, true), /worker has a question/);
  assert.doesNotMatch(add(1000, false, true), /question/);
});

test("pending approval, uncertainty and a stop request keep their distinct meanings", () => {
  const pending = summary("planned", {}, { proposal: { status: "pending" } });
  assert.match(pending, /owner to review the plan/);
  const stopping = summary("running", {}, { phase: "halt" });
  assert.match(stopping, /stop was requested/i);
  assert.doesNotMatch(stopping, /^Work has stopped/);
  assert.match(summary("running", {}, { phase: "pause" }), /may still be running/);
  const unknown = summary("unknown", {}, { revision: "PRIVATE" });
  assert.match(unknown, /could not be verified/);
  assert.doesNotMatch(unknown, /failed|completed|stopped/);
});
