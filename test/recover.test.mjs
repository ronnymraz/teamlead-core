import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { describe, test } from "node:test";
import { begin, block, calls, change, commit, pass, submit, TL, world } from "./world.mjs";

const program = (name) => join(dirname(TL), name);
/** Sends one hook event and returns what the agent would be told. */
function hook(w, host, event, env = {}) {
  const out = execFileSync(process.execPath, [program("hook.mjs"), host], {
    cwd: w.dir,
    env: { ...w.env, PATH: "/nowhere", ...env },
    input: JSON.stringify(event),
    encoding: "utf8",
  });
  return JSON.parse(out);
}
const text = (result) => result.hookSpecificOutput?.additionalContext ?? "";

/** Asks the MCP server several things in one session. */
async function ask(w, thread, cwd, ...requests) {
  const server = spawn(process.execPath, [program("stock.mjs")], {
    cwd,
    env: { ...w.env, ...(thread ? { T3CODE_THREAD_ID: thread } : {}) },
  });
  for (const [index, request] of requests.entries())
    server.stdin.write(
      typeof request === "string" ? request + "\n" : JSON.stringify({ jsonrpc: "2.0", id: index, ...request }) + "\n",
    );
  server.stdin.end();
  const answers = [];
  for await (const line of createInterface({ input: server.stdout })) answers.push(JSON.parse(line));
  return answers;
}
const role = async (w, thread, cwd = w.root) => {
  const [answer] = await ask(w, thread, cwd, {
    method: "tools/call",
    params: { name: "teamlead_recover", arguments: {} },
  });
  return answer.result.content[0].text;
};

describe("finding a role again", { concurrency: 6 }, () => {
  test("every agent of a run gets its own next command back", async (t) => {
    const w = world(t);
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
    assert.match(await role(w, "lead-thread"), /You lead .* waiting for the owner's OK/);
    const out = await w.lead.tl(["approve", "ok"]);
    const worker = await w.lead.launch(calls(out)[0]);
    assert.match(await role(w, "lead-thread"), /You lead the TeamLead run \S+ in this thread\. Run node .* go now/);
    assert.match(await role(w, worker.thread, worker.cwd), /You are the worker of \S+\/a .*start \S+\/a/);
    commit(worker, { "a.txt": "a\n" });
    const reviewer = await worker.launch(calls(await worker.tl("finish"))[0]);
    assert.match(await role(w, reviewer.thread, reviewer.cwd), /You review \S+\/a .*review \S+\/a/);
    await submit(reviewer, block());
    assert.match(await role(w, reviewer.thread, reviewer.cwd), /No TeamLead role/);
    const judge = await worker.launch(calls(await worker.tl("finish"))[0]);
    assert.match(await role(w, judge.thread, judge.cwd), /You judge the findings on \S+\/a/);
    assert.match(await role(w, "someone-else"), /No TeamLead role in this thread/);
    await w.lead.tl(["stop", "lunch"]);
    assert.match(await role(w, "lead-thread"), /The owner stopped it/);
  });

  test("Claude's hook gives the role, Codex's hook asks the agent to check, and quiet projects hear nothing", async (t) => {
    const w = world(t);
    const event = { hook_event_name: "SessionStart", cwd: w.root };
    assert.deepEqual(hook(w, "claude", event, { T3CODE_THREAD_ID: "lead-thread" }), {});
    assert.deepEqual(hook(w, "codex", event), {});
    const { workers } = await begin(w, [change("a")]);
    assert.match(text(hook(w, "claude", event, { T3CODE_THREAD_ID: "lead-thread" })), /You lead the TeamLead run/);
    assert.deepEqual(hook(w, "claude", event, { T3CODE_THREAD_ID: "other" }), {});
    assert.match(
      text(hook(w, "codex", { ...event, hook_event_name: "UserPromptSubmit" })),
      /call the teamlead_recover tool once/,
    );
    assert.deepEqual(hook(w, "codex", { ...event, agent_id: "sub" }), {}, "a provider's own subagent has no role");
    assert.deepEqual(hook(w, "codex", { hook_event_name: "SessionStart", cwd: w.home }), {});
    await pass(workers.a, { "a.txt": "a\n" });
    await w.lead.tl("go");
    assert.deepEqual(hook(w, "codex", event), {}, "a finished run is quiet");
  });

  test("unreadable state is reported without ending the session", async (t) => {
    const w = world(t);
    await begin(w, [change("a")]);
    fs.writeFileSync(join(w.root, ".teamlead/runs/index.json"), "{");
    assert.match(hook(w, "codex", { hook_event_name: "SessionStart", cwd: w.root }).systemMessage, /could not read/);
    assert.match(await role(w, "lead-thread"), /cannot be read/);
  });

  test("the tool speaks MCP and answers bad requests with errors", async (t) => {
    const w = world(t);
    const answers = await ask(
      w,
      null,
      w.root,
      { method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { method: "tools/list" },
      { method: "ping" },
      { method: "nope" },
      { method: "tools/call", params: { name: "x" } },
      "{",
      { method: "tools/call", params: { name: "teamlead_recover" } },
    );
    assert.equal(answers[0].result.protocolVersion, "2025-06-18");
    assert.match(answers[0].result.instructions, /teamlead_recover/);
    assert.deepEqual(
      answers[1].result.tools.map((tool) => tool.name),
      ["teamlead_recover"],
    );
    assert.deepEqual(answers[2].result, {});
    assert.deepEqual(
      answers.slice(3, 6).map((answer) => answer.error.code),
      [-32601, -32602, -32700],
    );
    assert.equal(answers[6].result.isError, true);
  });
});
