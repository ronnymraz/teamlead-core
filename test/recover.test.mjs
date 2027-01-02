import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { WINDOWS } from "./tools.mjs";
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
    assert.match(await role(w, "lead-thread"), /You lead the TeamLead run \S+ in this thread\. .* run node .* go now/);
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
    assert.match(await role(w, "lead-thread"), /The owner stopped it.* continue "their words"/);
  });

  test("Claude's hook gives the role, Codex's hook asks the agent to check, and quiet projects hear nothing", async (t) => {
    const w = world(t);
    const event = { hook_event_name: "SessionStart", cwd: w.root };
    assert.deepEqual(hook(w, "claude", event, { T3CODE_THREAD_ID: "lead-thread" }), {});
    assert.deepEqual(hook(w, "codex", event), {});
    const { workers } = await begin(w, [change("a")]);
    assert.match(text(hook(w, "claude", event, { T3CODE_THREAD_ID: "lead-thread" })), /You lead the TeamLead run/);
    assert.deepEqual(hook(w, "claude", event, { T3CODE_THREAD_ID: "other" }), {});
    w.git("worktree", "add", "-q", join(w.dir, "tree")); // Where T3 can put a thread. No run is stored there.
    for (const cwd of [w.root, join(w.dir, "tree")]) {
      const told = text(hook(w, "codex", { hook_event_name: "UserPromptSubmit", cwd }));
      assert.match(told, /because a TeamLead run is open in this project: .* call the teamlead_recover tool once/);
      assert.doesNotMatch(told, /only if/, "the hook has looked already");
    }
    assert.deepEqual(hook(w, "codex", { ...event, agent_id: "sub" }), {}, "a provider's own subagent has no role");
    assert.deepEqual(hook(w, "codex", { hook_event_name: "SessionStart", cwd: w.home }), {});
    await pass(workers.a, { "a.txt": "a\n" });
    await w.lead.tl("go");
    assert.deepEqual(hook(w, "codex", event), {}, "a finished run is quiet");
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
    assert.match(
      answers[0].result.instructions,
      /only if \.teamlead\/runs\/active exists in the main checkout of this repository .*teamlead_recover/,
    );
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

  test("the tool tells a role to the thread's main agent and not to its subagents", async (t) => {
    // A provider's own subagent shares the thread's environment and MCP server, and nothing in the call tells them apart.
    const w = world(t);
    await begin(w, [change("a")]);
    const told = await role(w, "lead-thread");
    const [{ result }] = await ask(w, null, w.root, { method: "initialize", params: {} });
    assert.match(told, /You lead/);
    assert.match(told, /subagent/, "a helper that asks is told to run go");
    assert.match(result.instructions, /subagent/, "helpers are told to ask");
  });

  test("everyone is recognized from the checkout of another repository that the run changes", async (t) => {
    const w = world(t);
    const api = w.secondRepository("api", { tracked: true });
    const { workers } = await begin(w, [change("a", { repo: api })]);
    const { dir } = w.change("a");
    assert.notEqual(dir, workers.a.cwd, "its work is not in the folder that its session started in");
    for (const cwd of [workers.a.cwd, dir]) {
      const told = await role(w, workers.a.thread, cwd);
      assert.match(told, /You are the worker of \S+\/a /);
      const [, command] = told.match(/Run (node .* start \S+\/a) to see/);
      assert.match(workers.a.exec("sh", ["-c", command], cwd), /WHERE YOU WORK/, `the command works in ${cwd}`);
    }
    const event = { hook_event_name: "SessionStart", cwd: dir };
    assert.match(text(hook(w, "claude", event, { T3CODE_THREAD_ID: workers.a.thread })), /You are the worker/);
    assert.match(text(hook(w, "codex", event)), /TeamLead check/);
    const [, go] = (await role(w, "lead-thread", api)).match(/run (node '[^']+'(?: -C '[^']+')? go) now/);
    assert.match(w.lead.exec("sh", ["-c", go], api), /STATUS/);
    await w.lead.tl(["drop", "a", "not needed"]);
    await w.lead.tl("go");
    assert.deepEqual(hook(w, "codex", event), {}, "nothing is left of a run that ended");
    assert.match(await role(w, "lead-thread", api), /No TeamLead role/);
  });

  test("one unreadable or deleted run does not block the other runs of a project", async (t) => {
    const w = world(t);
    await begin(w, [change("a")]);
    const file = join(w.root, ".teamlead/runs", w.run().id + ".json");
    const other = w.agent("other-lead", w.root);
    await other.tl("plan", { goal: "Healthy", changes: [change("b")] });
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").slice(0, 900));
    assert.match(await other.tl(["approve", "ok"]), /delegate_task/);
    assert.match(await role(w, "other-lead"), /You lead/);
    const event = { hook_event_name: "SessionStart", cwd: w.root };
    assert.match(hook(w, "claude", event, { T3CODE_THREAD_ID: "lead-thread" }).systemMessage, /could not read/);
    assert.match(await role(w, "lead-thread"), /cannot be read/);
    await w.lead.refuses("go", /cannot be read.*[\s\S]*delete/i); // Its own lead is told which file it is.
    fs.rmSync(file);
    assert.match(await other.tl("go"), /STATUS/);
    assert.match(await role(w, "lead-thread"), /No TeamLead role/);
    await w.lead.tl("plan", { goal: "Start over", changes: [change("c")] });
  });

  test("a lead that lost its plan in a restart can show it again", async (t) => {
    const w = world(t);
    const proposal = await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
    const table = proposal.slice(0, proposal.indexOf("\n\nShow the owner"));
    assert.match(await role(w, "lead-thread"), /Show the plan again .* status/);
    assert.ok((await w.lead.tl("status")).includes(table), "status shows what the owner has to approve");
  });

  test("a Cursor agent finds its role from its own shell, and the tool points it there", async (t) => {
    const w = world(t, { settings: { builder: "cursor grok-4.7 high" } });
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
    const ref = (await w.lead.tl(["approve", "ok"])).match(/start (\S+)/)[1];
    const worker = w.agent(null, w.root, { CURSOR_AGENT: "1", CURSOR_CONVERSATION_ID: "one" });
    await worker.tl(["start", ref]);
    assert.match(await worker.tl("recover"), /You are the worker of \S+\/a/);
    assert.match(
      await role(w, "thread:as-T3-knows-it"),
      /If a TeamLead run launched you, run the command in your task/,
    );
  });

  test("hooks say nothing where there is no run to read", async (t) => {
    const w = world(t);
    await begin(w, [change("a")]);
    const raw = (input) =>
      execFileSync(process.execPath, [program("hook.mjs"), "codex"], {
        cwd: w.dir,
        env: w.env,
        input,
        encoding: "utf8",
      });
    for (const input of ["", "{", "null"]) assert.equal(raw(input).trim(), "{}", `input: ${input}`);
    const linked = world(t);
    fs.symlinkSync(w.home, join(linked.root, ".teamlead"), "junction");
    const closed = join(w.dir, "closed");
    fs.mkdirSync(closed);
    w.forbid(closed, "everything");
    const answers = [closed, linked.root].flatMap((cwd) =>
      ["claude", "codex"].map((host) =>
        hook(w, host, { hook_event_name: "SessionStart", cwd }, { T3CODE_THREAD_ID: "lead-thread" }),
      ),
    );
    assert.deepEqual(answers, [{}, {}, {}, {}]);
  });

  test("a lead that moved into a nested repository keeps its role", async (t) => {
    const w = world(t);
    await begin(w, [change("a")]);
    const cwd = join(w.root, "nested");
    w.git("init", "-q", cwd);
    const event = { hook_event_name: "SessionStart", cwd };
    const env = { T3CODE_THREAD_ID: "lead-thread", CLAUDE_PROJECT_DIR: w.root };
    assert.match(text(hook(w, "claude", event, env)), /You lead the TeamLead run/);
  });

  test("a run that ended while its list was not written yet has ended", async (t) => {
    const w = world(t);
    const { workers } = await begin(w, [change("a")]);
    const list = join(w.root, ".teamlead/runs/index.json");
    const before = fs.readFileSync(list);
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.tl("go"), /FINISHED/);
    fs.writeFileSync(list, before); // The command was killed between its two writes.
    assert.match(await role(w, "lead-thread"), /No TeamLead role/);
    await w.lead.refuses("go", /There is no open run here\. Your last one, \S+, is finished\. What it did: .* report /);
    await w.lead.tl("plan", { goal: "Next", changes: [change("b")] });
  });

  test("a plan whose command was killed between its two files is found again", async (t) => {
    const w = world(t);
    await w.lead.tl("plan", { goal: "First", changes: [change("a")] });
    await w.lead.tl(["drop", "a", "not needed"]);
    assert.match(await w.lead.tl("go"), /FINISHED/); // So that a list exists.
    const die = `import fs from "node:fs";
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  rename(from, to);
  if (/runs[\\\\/]\\d{4}-[^/]+\\.json$/.test(to)) process.kill(process.pid, "SIGKILL");
};\n`;
    w.write({ "die.mjs": die }, w.dir);
    const planning = spawn(process.execPath, ["--import", pathToFileURL(join(w.dir, "die.mjs")).href, TL, "plan"], {
      cwd: w.root,
      env: { ...w.env, T3CODE_THREAD_ID: "lead-thread" },
      stdio: ["pipe", "ignore", "ignore"],
    });
    planning.stdin.end(JSON.stringify({ goal: "Second", changes: [change("b")] }));
    // Windows has no signals, so a process that ends itself this way has an exit code there.
    assert.deepEqual(await once(planning, "exit"), WINDOWS ? [1, null] : [null, "SIGKILL"]);
    assert.match(await role(w, "lead-thread"), /You lead .*-second-.* waiting for the owner's OK/);
    assert.match(text(hook(w, "codex", { hook_event_name: "SessionStart", cwd: w.root })), /TeamLead check/);
    assert.ok(fs.existsSync(join(w.root, ".teamlead/runs/active")), "agents that read a rule file look for this");
    assert.match(await w.lead.tl(["approve", "ok"]), /delegate_task/);
  });
});
