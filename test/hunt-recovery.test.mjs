import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { approval, begin, calls, change, commit, pass, submit, TL, until, world } from "./world.mjs";

const program = (name) => join(dirname(TL), name);
/** Asks the MCP server for this thread's role, and for its instructions. */
async function ask(w, thread, cwd = w.root) {
  const server = spawn(process.execPath, [program("stock.mjs")], { cwd, env: { ...w.env, T3CODE_THREAD_ID: thread } });
  server.stdin.end(
    ["initialize", "tools/call"]
      .map((method, id) => JSON.stringify({ jsonrpc: "2.0", id, method, params: { name: "teamlead_recover" } }))
      .join("\n") + "\n",
  );
  const answers = [];
  for await (const line of createInterface({ input: server.stdout })) answers.push(JSON.parse(line).result);
  return { instructions: answers[0].instructions, role: answers[1].content[0].text };
}

test("a launch whose printed call was lost in a restart is offered again at the next go", async (t) => {
  const w = world(t);
  await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
  const [lost] = calls(await w.lead.tl(["approve", "ok"]), "delegate_task"); // T3 stops before the lead makes this call.
  assert.match((await ask(w, "lead-thread")).role, /Run .* go now and follow it/);
  const [again] = calls(await w.lead.tl("go"), "delegate_task");
  assert.deepEqual(again, lost);
  const worker = await w.lead.launch(again);
  assert.deepEqual(calls(await w.lead.tl("go")), [], "not once its worker has started");
  await w.lead.tl(["retry", "a", "Use two lines."]); // And the same for a message that was never sent.
  const [message] = calls(await w.lead.tl("go"), "t3_thread_send");
  assert.equal(message?.input.threadId, worker.thread);
  await w.lead.send(message);
  assert.deepEqual(calls(await w.lead.tl("go")), []);
});

test("a watch whose printed call was lost in a restart is still asked for while the pull request waits", async (t) => {
  const w = world(t, { github: true });
  const { workers } = await begin(w, [change("a")]);
  await pass(workers.a, { "a.txt": "a\n" });
  w.github((state) => (state.checks = [{ name: "ci", status: "IN_PROGRESS" }]));
  assert.equal(calls(await w.lead.tl("go"), "watch_pull_request").length, 1); // T3 stops before this call is made.
  const again = await w.lead.tl("go");
  assert.match(again, /The checks are running on/);
  assert.match(again, /watch_pull_request \{/, "nothing else wakes the lead");
});

test("a lock left by a killed go is cleared after the Mac got another network name", async (t) => {
  const w = world(t, { files: { "check.sh": "test -e other.txt && sleep 15; exit 0\n" } });
  const { workers } = await begin(w, [change("a")]);
  await pass(workers.a, { "a.txt": "a\n" });
  w.write({ "other.txt": "x\n" });
  w.git("add", "-A");
  w.git("commit", "-qm", "The owner's own commit"); // So landing has to check again.
  w.write(
    {
      "office.mjs":
        'import os from "node:os";\nimport { syncBuiltinESMExports } from "node:module";\nos.hostname = () => "mac.office.lan";\nsyncBuiltinESMExports();\n',
    },
    w.dir,
  );
  const go = spawn(process.execPath, ["--import", join(w.dir, "office.mjs"), TL, "go"], {
    cwd: w.root,
    env: { ...w.env, T3CODE_THREAD_ID: "lead-thread" },
    stdio: "ignore",
  });
  const landing = join(w.env.TEAMLEAD_CACHE, "landing");
  const ended = new Promise((done) => go.on("exit", done));
  await until("landing holds its lock and checks", () => {
    const names = fs.existsSync(landing) ? fs.readdirSync(landing) : [];
    const lock = names.find((name) => name.endsWith(".lock"));
    return lock && names.some((name) => fs.existsSync(join(landing, name, "other.txt"))) && fs.readdirSync(join(landing, lock)).length;
  });
  go.kill("SIGKILL"); // The agent's tool timed out, or the Mac restarted.
  await ended;
  const out = await w.lead.tl("go");
  await w.lead.try(["stop", "end the test"]); // Ends the check that sleeps.
  assert.doesNotMatch(out, /Another landing is running/);
});

test("the tool tells a role to the thread's main agent and not to its subagents", async (t) => {
  // A provider's own subagent shares the thread's environment and MCP server, and nothing in the call tells them apart.
  const w = world(t);
  await begin(w, [change("a")]);
  const { instructions, role } = await ask(w, "lead-thread");
  assert.match(role, /You lead/);
  assert.match(role, /subagent/, "a helper that asks is told to run go");
  assert.match(instructions, /subagent/, "helpers are told to ask");
});

test("one unreadable or deleted run does not block the other runs of a project", async (t) => {
  const w = world(t);
  await begin(w, [change("a")]);
  const file = join(w.root, ".teamlead/runs", w.run().id + ".json");
  const other = w.agent("other-lead", w.root);
  await other.tl("plan", { goal: "Healthy", changes: [change("b")] });
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").slice(0, 900));
  assert.match(await other.tl(["approve", "ok"]), /delegate_task/);
  assert.match((await ask(w, "other-lead")).role, /You lead/);
  await w.lead.refuses("go", /cannot be read.*[\s\S]*delete/i); // Its own lead is told which file it is.
  fs.rmSync(file);
  assert.match(await other.tl("go"), /STATUS/);
  assert.match((await ask(w, "lead-thread")).role, /No TeamLead role/);
  await w.lead.tl("plan", { goal: "Start over", changes: [change("c")] });
});

test("a lead that lost its plan in a restart can show it again", async (t) => {
  const w = world(t);
  const proposal = await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
  const table = proposal.slice(0, proposal.indexOf("\n\nShow the owner"));
  assert.match((await ask(w, "lead-thread")).role, /Show the plan again .* status/);
  assert.ok((await w.lead.tl("status")).includes(table), "status shows what the owner has to approve");
});

test("a plan that the owner turned down, or a stopped run that they gave up, can be ended", async (t) => {
  const w = world(t);
  const active = join(w.root, ".teamlead/runs/active");
  await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
  assert.match(await w.lead.tl(["drop", "a", "the owner said no"]), /Then: .* go$/);
  assert.match(await w.lead.tl("go"), /FINISHED/);
  assert.deepEqual(w.run().approvals, [], "nobody approved anything");
  assert.equal(fs.existsSync(active), false, "the project is quiet again");
  await begin(w, [change("b")]);
  await w.lead.tl(["stop", "the owner wants something else"]);
  await w.lead.tl(["drop", "b", "not needed"]);
  assert.match(await w.lead.tl("go"), /FINISHED/);
  assert.equal(fs.existsSync(active), false);
});

test("a worker in a worktree of a submodule finds the run, and a bare repository is refused before planning", async (t) => {
  const w = world(t);
  const library = join(w.dir, "library");
  w.git("clone", "-q", w.root, library);
  w.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "lib");
  const sub = join(w.root, "lib");
  for (const name of ["check", "builder", "reviewer", "judge"])
    w.gitIn(sub, "config", `teamlead.${name}`, w.git("config", `teamlead.${name}`));
  const lead = w.agent("sub-lead", sub);
  await lead.tl("plan", { goal: "Improve the library", changes: [change("a")] });
  const [launch] = calls(await lead.tl(["approve", "ok"]), "delegate_task");
  const worker = await lead.launch(launch);
  await pass(worker, { "a.txt": "a\n" });
  assert.match(await lead.tl("go"), /FINISHED/);

  const project = join(w.dir, "project"); // A bare clone with one worktree per branch beside it.
  w.git("clone", "-q", "--bare", w.root, join(project, ".bare"));
  w.write({ ".git": "gitdir: ./.bare\n" }, project);
  for (const name of ["check", "builder", "reviewer", "judge"])
    w.gitIn(project, "config", `teamlead.${name}`, w.git("config", `teamlead.${name}`));
  const plan = { goal: "Improve the app", changes: [change("a")] };
  await w.agent("bare-lead", project).refuses("plan", /bare/i, plan);
});
