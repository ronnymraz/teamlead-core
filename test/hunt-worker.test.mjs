import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";
import { approval, begin, block, calls, change, commit, finding, launchAll, pass, submit, until, world } from "./world.mjs";

const fixAll = (...ids) => ({
  rulings: ids.map((id) => ({ id, decision: "fix", reason: "seen", outcome: "it works" })),
});
async function hand(worker, args = "finish") {
  const agents = [];
  for (const call of calls(await worker.tl(args)))
    agents.push(call.tool === "delegate_task" ? await worker.launch(call) : await worker.send(call));
  return agents;
}

describe("the steps of worker, reviewer and judge", { concurrency: 4 }, () => {
  test("a verdict on an older commit is not counted for the version that replaced it", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    const [reviewer] = await hand(worker); // Reads the first version for a while.
    const [message] = calls(await w.lead.tl(["retry", "a", "Also write c.txt."]), "t3_thread_send");
    await w.lead.send(message);
    const second = commit(worker, { "c.txt": "never reviewed\n" });
    const [again] = calls(await worker.tl("finish")); // The reviewer is about to answer and has not read it.
    assert.equal(again.tool, "t3_thread_send");
    const answer = await reviewer.try(["verdict", reviewer.first[1]], approval());
    assert.notEqual(w.change("a").state, "passed", `${second} passed on a review of the version before it`);
    assert.ok(!answer.ok);
    await worker.send(again);
    await submit(reviewer, approval());
    assert.match(await worker.tl("finish"), /is done/);
  });

  test("a submission that was still checking does not take a change back from its new worker", async (t) => {
    const w = world(t, { files: { "check.sh": "test ! -e a.txt || sleep 4\n" } });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    const late = worker.try("finish");
    await new Promise((done) => setTimeout(done, 1500));
    const launched = await w.lead.tl(["retry", "a", "--fresh", "Start with the tests."]);
    const old = await late;
    assert.equal(w.change("a").state, "launched", `the old worker moved it on and was told:\n${old.out}`);
    const { a: next } = await launchAll(w.lead, launched);
    await pass(next, { "a.txt": "b\n" });
  });

  test("new direction that arrives while the checks run is not skipped", async (t) => {
    const w = world(t, { files: { "check.sh": "test ! -e a.txt || sleep 4\n" } });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    const late = worker.try("finish");
    await new Promise((done) => setTimeout(done, 1500));
    const [message] = calls(await w.lead.tl(["retry", "a", "Write b instead."]), "t3_thread_send");
    const old = await late;
    assert.equal(w.change("a").state, "building", `it was submitted anyway:\n${old.out}`);
    await w.lead.send(message);
    await pass(worker, { "a.txt": "b\n" });
  });

  test("a commit made while the findings wait for a judge does not lead to endless judges", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    await submit((await hand(worker))[0], block());
    const [judge] = await hand(worker);
    commit(worker, { "a.txt": "good\n" }, "Late");
    await judge.refuses(["ruling", judge.first[1]], /branch moved/, fixAll("F1"));
    const next = calls(await worker.tl("finish --new-reviewer"));
    assert.equal(next.length, 1);
    const agent = next[0].tool === "delegate_task" ? await worker.launch(next[0]) : await worker.send(next[0]);
    await submit(agent, approval());
    assert.match(await worker.tl("finish"), /is done/);
  });

  test("new direction while a judge works does not leave the next judgment with the old judge", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    const [reviewer] = await hand(worker);
    await submit(reviewer, block());
    const [judge] = await hand(worker);
    await w.lead.send(calls(await w.lead.tl(["retry", "a", "Use capitals."]), "t3_thread_send")[0]);
    await judge.refuses(["ruling", judge.first[1]], /not yours/, fixAll("F1")); // It ends here.
    commit(worker, { "a.txt": "A\n" });
    await hand(worker);
    await submit(reviewer, block({ id: "F1", observed: "still bad" }));
    const out = await worker.tl("finish");
    assert.equal(calls(out, "delegate_task").length, 1, `nobody is launched:\n${out}`);
  });

  test("a replacement reviewer or judge does not inherit what a dead one broke", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "good\n" });
    await hand(worker);
    w.write({ "a.txt": "sabotaged by a probe\n", "probe.txt": "x\n" }, worker.dir);
    w.gitIn(worker.dir, "checkout", "-q", "--detach"); // To compare with the base. Then its session dies.
    const [next] = await hand(worker, "finish --new-reviewer");
    assert.equal(w.gitIn(worker.dir, "status", "--porcelain"), "", "it is told that this folder is at the commit");
    await submit(next, block());
    await hand(worker);
    w.write({ "a.txt": "sabotaged\n" }, worker.dir);
    await hand(worker, "finish --new-reviewer");
    assert.equal(w.gitIn(worker.dir, "status", "--porcelain"), "");
  });

  test("after a stop and a continue the reviewer and the judge are really asked again", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    const used = new Set();
    // T3 ignores a request id that it has seen, so a call only does something with a new one.
    const fresh = async (args) => {
      const [call] = calls(await worker.tl(args));
      assert.ok(!used.has(call.input.clientRequestId), `T3 ignores ${call.input.clientRequestId}, it was used before`);
      used.add(call.input.clientRequestId);
      return call.tool === "delegate_task" ? worker.launch(call) : worker.send(call);
    };
    const pause = async () => {
      await w.lead.tl(["stop", "lunch"]);
      await w.lead.send(calls(await w.lead.tl(["approve", "go on"]), "t3_thread_send")[0]);
    };
    commit(worker, { "a.txt": "a\n" });
    await submit(await fresh("finish"), block());
    await fresh("finish");
    await pause();
    await submit(await fresh("finish"), fixAll("F1"));
    commit(worker, { "a.txt": "b\n" });
    await fresh("finish");
    await pause();
    await submit(await fresh("finish"), approval());
    assert.match(await worker.tl("finish"), /is done/);
  });

  test("a reviewer that left because of a late commit is really launched again", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    const [first] = calls(await worker.tl("finish"));
    commit(worker, { "a.txt": "b\n" }, "Late");
    await assert.rejects(worker.launch(first), /branch moved/); // It ends, and that wakes the worker.
    const [second] = calls(await worker.tl("finish"));
    assert.notEqual(second.input.clientRequestId, first.input.clientRequestId, "T3 answers with the one that ended");
  });

  test("a new worker is told which findings are open", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    await submit((await hand(worker))[0], block());
    await submit((await hand(worker))[0], fixAll("F1"));
    const { a: next } = await launchAll(w.lead, await w.lead.tl(["retry", "a", "--fresh", "Try another way."]));
    assert.match(next.brief, /F1 {2}Wrong text/);
    assert.match(await next.tl("finish"), /F1 {2}Wrong text/, "the rejected version is not reviewed again");
  });

  test("checks of an older commit do not disturb those of the next one in the same folder", async (t) => {
    const w = world(t, {
      files: { "check.sh":
          'test -e a.txt || exit 0\nport="$TEAMLEAD_MAIN/../port"\nif test -e "$port" && kill -0 "$(cat "$port")"; then echo "port is in use"; exit 1; fi\necho $$ > "$port"\nsleep 3\n',
     },
    });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    worker.env = { ...worker.env, TEAMLEAD_WAIT: "1" };
    assert.match(await worker.tl("finish"), /still running/);
    commit(worker, { "a.txt": "b\n" });
    worker.env = { ...worker.env, TEAMLEAD_WAIT: "20" };
    assert.match(await worker.tl("finish"), /ready for review/);
  });

  test("two reviewers of a change in another repository do not share a folder", async (t) => {
    const w = world(t);
    const other = `${w.dir}/other`;
    w.git("clone", "-q", w.root, other);
    w.gitIn(other, "remote", "remove", "origin");
    for (const name of ["check", "builder", "reviewer", "judge"])
      w.gitIn(other, "config", `teamlead.${name}`, w.git("config", `teamlead.${name}`));
    const { a: worker } = (await begin(w, [change("a", { risk: "high", repo: other })])).workers;
    commit(worker, { "a.txt": "good\n" });
    const [general, risk] = await hand(worker);
    const folder = (agent) => agent.brief.match(/WHAT TO REVIEW\n {2}(.*?) {3}commit/)[1];
    w.write({ "a.txt": "broken on purpose\n" }, folder(general));
    assert.equal(fs.readFileSync(`${folder(risk)}/a.txt`, "utf8"), "good\n", "one sees what the other breaks");
    w.write({ "probe.txt": "x\n" }, folder(risk));
    await submit(general, approval());
    await submit(risk, approval());
    assert.match(await worker.tl("finish"), /is done/);
    assert.match(await w.lead.tl("go"), /FINISHED/);
    assert.equal(fs.existsSync(folder(risk)), false);
  });

  test("a question about a change that landed does not reopen it", async (t) => {
    const w = world(t);
    const { a: worker, b } = (await begin(w, [change("a"), change("b")])).workers;
    await pass(worker, { "a.txt": "a\n" });
    await w.lead.tl("go");
    assert.equal(w.change("a").state, "landed");
    await worker.try(["ask", worker.first[1], "Should c.txt exist as well?"]);
    assert.equal(w.change("a").state, "landed");
    await pass(b, { "b.txt": "b\n" });
    assert.match(await w.lead.tl("go"), /FINISHED/);
  });

  test("a reviewer learns what the judge already decided", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "bad\n" });
    const [reviewer] = await hand(worker);
    await submit(reviewer, block(finding(), finding({ title: "Odd name" })));
    await submit((await hand(worker))[0], {
      rulings: [
        { id: "F1", decision: "fix", reason: "seen", outcome: "text is good" },
        { id: "F2", decision: "dismiss", reason: "nobody reaches it" },
      ],
    });
    commit(worker, { "a.txt": "good\n" });
    await hand(worker);
    assert.match(reviewer.brief, /F2[^\n]*Odd name/);
  });
});
