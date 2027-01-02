import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { WINDOWS } from "./tools.mjs";
import { approval, block, calls, change, commit, hand, world } from "./world.mjs";

test("a plan, both reviews and a ruling can come from UTF-8 files outside the checkout", async (t) => {
  const w = world(t, { settings: { check: "none" } });
  const { lead } = w;
  function file(name, answer) {
    const path = `Owner's ${name}.json`;
    w.write({ [path]: "\uFEFF" + JSON.stringify(answer, null, 2).replaceAll("\n", "\r\n") + "\r\n" }, w.dir);
    return join(w.dir, path);
  }
  const plan = { goal: "Café", changes: [change("a", { risk: "high" })] };
  const help = await lead.tl("help");
  for (const command of ["plan", "verdict", "ruling"]) assert.match(help, new RegExp(`tl ${command} .*FILE`));
  const example = await lead.tl("plan");
  assert.match(example, WINDOWS ? /plan .*\.json/ : /plan <<'JSON'/);
  await lead.refuses(["plan", "not here.json"], /not here.json/, plan);
  await lead.refuses(["plan", "one", "two"], /one JSON file/);
  assert.match(await lead.tl(["plan", file("plan", plan)], "{"), /Café/);
  const code = w.run().id + "/a";
  const worker = await lead.launch(calls(await lead.tl(["approve", "ok"]))[0]);
  commit(worker, { "a.txt": "works\n" });
  const [reviewer, risk] = await hand(worker);
  assert.match(risk.brief, WINDOWS ? /verdict \S+ risk .*\.json/ : /verdict \S+ risk <<'JSON'/);
  await risk.refuses(["verdict", code, "risk", "missing.json"], /missing.json/, approval());
  await risk.tl(["verdict", code, "risk", file("risk", block())]);
  await reviewer.tl(["verdict", code, file("verdict", approval())]);
  const [judge] = await hand(worker);
  assert.match(judge.brief, WINDOWS ? /ruling \S+ .*\.json/ : /ruling \S+ <<'JSON'/);
  const ruling = [{ id: "F1", decision: "dismiss", reason: "verified" }];
  await judge.tl(["-C", w.root, "ruling", code, file("ruling", ruling)]);
  assert.match(await worker.tl("finish"), /is done/);
  assert.match(await lead.tl("go"), /FINISHED/);
  assert.equal(w.landed("a.txt"), "works");
});

for (const shell of WINDOWS ? ["powershell.exe", "sh"] : ["sh"]) {
  test(`${shell} runs the printed bot approval, handoffs and recovery commands across repositories`, async (t) => {
    const w = world(t, { settings: { check: "none" } });
    const project = w.secondRepository("Owner's Project");
    const lead = w.agent("lead", project);
    const worker = w.agent("worker", w.root, { CODEX_THREAD_ID: "codex" });
    const reviewer = w.agent("reviewer", w.root, { CLAUDECODE: "1" });
    const run = (agent, line) => {
      const flags = shell === "sh" ? ["-c"] : ["-NoProfile", "-NonInteractive", "-Command"];
      return agent.exec(shell, [...flags, line]).replaceAll("\r\n", "\n");
    };
    const start = (agent, output) => {
      const task = calls(output, "delegate_task")[0].input.task;
      const command = task.match(/First run (node .*?) and follow/)[1];
      assert.match(command, / -C /);
      return run(agent, command);
    };
    const cli = (await lead.tl("help")).match(/stands for: (node .*)/)[1];
    w.write({ "my plan.json": JSON.stringify({ goal: "A plan", changes: [change("a", { repo: w.root })] }) }, w.dir);
    const table = run(lead, cli + " plan '../my plan.json'");
    const code = table.match(/\(plan (\S+)\)/)[1];
    const allowed = await lead.tl(["allow", "Owner's Bot", "--plan", code, "Go ahead"]);
    const approve = allowed.match(/this plan: (node .*)/)[1];
    worker.brief = start(worker, run(lead, approve));
    commit(worker, { "a.txt": "works\n" });
    const finish = worker.brief.match(/WHEN IT IS COMPLETE AND COMMITTED\n  (node .*)/)[1];
    const review = start(reviewer, run(worker, finish));
    const verdict = review.match(/  (node .* verdict \S+) /)[1];
    w.write({ "review file.json": JSON.stringify(approval()) }, w.dir);
    assert.match(run(reviewer, verdict + " '../review file.json'"), /Review submitted/);
    assert.match(run(worker, finish), /is done/);
    const recovered = await w.agent(lead.thread, w.root).tl("recover");
    const go = recovered.match(/woke you, run (node .* -C .* go) now/)[1];
    assert.match(run(w.agent(lead.thread, w.root), go), /FINISHED/);
    assert.equal(w.landed("a.txt"), "works");
  });
}
