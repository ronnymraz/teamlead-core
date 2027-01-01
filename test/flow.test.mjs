import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";
import { approval, begin, block, calls, change, commit, finding, launchAll, pass, submit, world } from "./world.mjs";

const fixAll = (...ids) => ({
  rulings: ids.map((id) => ({ id, decision: "fix", reason: "seen", outcome: "it works" })),
});
/** Runs finish and launches or messages whoever it names. */
async function hand(worker, args = "finish") {
  const agents = [];
  for (const call of calls(await worker.tl(args)))
    agents.push(call.tool === "delegate_task" ? await worker.launch(call) : await worker.send(call));
  return agents;
}

describe("the way of one change", { concurrency: 6 }, () => {
  test("two independent changes are built, reviewed and landed with one approval", async (t) => {
    const w = world(t);
    const { proposal, out, workers } = await begin(w, [change("a"), change("b")]);
    assert.match(proposal, /\| a \| Change a \|.*gpt-6\.3-astra high \| claude-opus-5-6 high \| now \|/);
    assert.equal(calls(out, "delegate_task").length, 2);
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.tl("go"), /LANDED {2}a/);
    assert.equal(w.landed("a.txt"), "a");
    await pass(workers.b, { "b.txt": "b\n" });
    const last = await w.lead.tl("go");
    assert.match(last, /FINISHED/);
    assert.match(last, /2 of 2 changes landed/);
    assert.equal(w.landed("b.txt"), "b");
    assert.equal(w.run().phase, "done");
  });

  test("a blocked change goes to a judge, back to its worker, and the same reviewer checks the fix", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "bad\n" });
    const [reviewer] = await hand(worker);
    assert.equal(reviewer.target.model, "claude-opus-5-6");
    assert.doesNotMatch(await submit(reviewer, block(finding(), finding({ title: "Odd name" }))), /Wrong text/);

    const [judge] = await hand(worker);
    assert.equal(judge.target.model, "gemini-4-neon");
    assert.match(judge.brief, /F1 {2}Wrong text/);
    await submit(judge, {
      rulings: [
        { id: "F1", decision: "fix", reason: "seen", outcome: "text is good" },
        { id: "F2", decision: "defer", reason: "rare" },
      ],
    });

    const fix = await worker.tl("finish");
    assert.match(fix, /F1 {2}Wrong text/);
    assert.match(fix, /required outcome: text is good/);
    assert.doesNotMatch(fix, /Odd name/);
    assert.equal(await worker.tl("finish"), fix, "asking again without a new commit repeats the findings");
    commit(worker, { "a.txt": "good\n" }, "Fix text");
    const [again] = await hand(worker);
    assert.equal(again, reviewer);
    assert.match(reviewer.brief, /Check only what is new/);
    assert.match(reviewer.brief, /F1 {2}Wrong text/);
    await submit(reviewer, approval());
    assert.match(await worker.tl("finish"), /is done/);
    const last = await w.lead.tl("go");
    assert.equal(w.landed("a.txt"), "good");
    assert.match(last, /Left for later by the judge\n- a F2: Odd name/);
  });

  test("a dismissed block passes without another review", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    await submit((await hand(worker))[0], block());
    await submit((await hand(worker))[0], { rulings: [{ id: "F1", decision: "dismiss", reason: "does not happen" }] });
    assert.match(await worker.tl("finish"), /is done/);
  });

  test("a risky change gets a second reviewer with its own checkout, and both answer before the judge", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a", { risk: "high" })])).workers;
    commit(worker, { "a.txt": "a\n" });
    const [general, risk] = await hand(worker);
    assert.deepEqual([general.target.model, risk.target.model], ["claude-opus-5-6", "gemini-4-neon"]);
    assert.match(risk.brief, /YOUR FOCUS/);
    assert.notEqual(risk.cwd, general.cwd);
    assert.equal(w.gitIn(risk.cwd, "rev-parse", "HEAD"), w.change("a").head);
    await submit(risk, block(finding({ title: "Open door" })));
    assert.match(await worker.tl("finish"), /ready for review/, "still waits for the other one");
    await submit(general, block());
    const [judge] = await hand(worker);
    assert.equal(judge.target.model, "grok-4.7", "a third maker judges");
    assert.match(judge.brief, /Open door[\s\S]*Wrong text/);
    await submit(judge, fixAll("F1", "F2"));
    commit(worker, { "a.txt": "better\n" });
    const again = await hand(worker);
    assert.equal(again.length, 2, "both reported something, so both confirm");
    for (const reviewer of again) await submit(reviewer, approval());
    assert.match(await worker.tl("finish"), /is done/);
  });

  test("files in a risky area add the second reviewer even when the plan did not expect it", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "src/billing/total.js": "1\n" });
    assert.equal(calls(await worker.tl("finish"), "delegate_task").length, 2);
  });

  test("failing checks show their output, and a repeat that passes is reported as unstable", async (t) => {
    const w = world(t, {
      files: { "check.sh": 'test -e "$TEAMLEAD_MAIN/../ok" || { echo "lamp is off"; exit 3; }\n' },
    });
    fs.writeFileSync(`${w.dir}/ok`, "");
    const { a: worker } = (await begin(w, [change("a")])).workers;
    await new Promise((done) => setTimeout(done, 1500)); // The base branch is checked in the background.
    fs.rmSync(`${w.dir}/ok`);
    commit(worker, { "a.txt": "a\n" });
    await worker.refuses("finish", /exit 3[\s\S]*lamp is off/);
    await worker.refuses("finish", /exit 3/);
    fs.writeFileSync(`${w.dir}/ok`, "");
    await submit((await hand(worker))[0], approval());
    await worker.tl("finish");
    assert.match(await w.lead.tl("go"), /failed once and then passed on the same code\n- while checking a/);
  });

  test("nobody can take over, review or judge a change they should not", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    const other = w.agent("thread:other", w.root, { CODEX_THREAD_ID: "x" });
    await other.refuses(worker.first, /duplicate/);
    await other.refuses(["finish", w.run().id + "/a"], /Another worker has a/);
    commit(worker, { "a.txt": "a\n" });
    const [reviewer] = await hand(worker);
    await worker.refuses(reviewer.first, /cannot review or judge it/);
    await other.refuses(reviewer.first, /same provider as the worker/);
    await w.agent("thread:claude", w.root, { CLAUDECODE: "1" }).refuses(reviewer.first, /duplicate/);
    await submit(reviewer, block());
    await reviewer.refuses(reviewer.first, /not waiting for a review/);
    await reviewer.refuses(["judge", reviewer.first[1]], /cannot judge its own findings/);
  });

  test("an incomplete verdict or ruling names everything that is missing and changes nothing", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    const [reviewer] = await hand(worker);
    const verdict = ["verdict", reviewer.first[1]];
    await reviewer.refuses(verdict, /not valid JSON/, "{");
    await reviewer.refuses(verdict, /needs at least one finding[\s\S]*at least two entries/, {
      verdict: "block",
      summary: "x",
      tried: [],
    });
    await reviewer.refuses(verdict, /Finding 1 needs: impact, rule/, block(finding({ impact: "", rule: undefined })));
    await reviewer.refuses(verdict, /uses id F9/, block(finding({ id: "F9" })));
    await reviewer.tl(verdict, "```json\n" + JSON.stringify(block()) + "\n```");
    const [judge] = await hand(worker);
    await judge.refuses(["ruling", judge.first[1]], /F1 has no ruling/, { rulings: [] });
    await judge.refuses(["ruling", judge.first[1]], /F1: fix needs the outcome/, {
      rulings: [{ id: "F1", decision: "fix", reason: "x" }],
    });
    assert.equal(w.change("a").state, "judge");
  });

  test("a reviewer may break things in the worker's checkout but not commit there", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    const head = commit(worker, { "a.txt": "a\n" });
    const [reviewer] = await hand(worker);
    w.write({ "a.txt": "probe\n", "probe.txt": "x\n" }, worker.dir);
    w.gitIn(worker.dir, "commit", "-qam", "Oops");
    const refused = await reviewer.refuses(["verdict", reviewer.first[1]], /If you committed there/, approval());
    reviewer.exec("sh", ["-c", refused.match(/git -C .* reset --hard \w+/)[0]]);
    await submit(reviewer, approval());
    assert.equal(w.gitIn(worker.dir, "rev-parse", "HEAD"), head);
    assert.equal(w.gitIn(worker.dir, "status", "--porcelain"), "");
    assert.match(await worker.tl("finish"), /is done/);
  });

  test("a worker that commits during its review gets the new version reviewed, and nothing is lost", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    const [reviewer] = await hand(worker);
    const late = commit(worker, { "a.txt": "a2\n" }, "Late");
    await reviewer.refuses(["verdict", reviewer.first[1]], /reply "branch moved"/, approval());
    assert.match(await worker.tl("finish"), /The review began/);
    const [next] = await hand(worker, "finish --new-reviewer");
    assert.equal(w.change("a").head, late);
    await submit(next, approval());
    assert.match(await worker.tl("finish"), /is done/);
  });

  test("after two rounds of fixes the lead decides, and the owner can accept what is left", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "0\n" });
    const [reviewer] = await hand(worker);
    await submit(reviewer, block());
    await submit((await hand(worker))[0], fixAll("F1"));
    for (const round of [1, 2]) {
      commit(worker, { "a.txt": `${round}\n` });
      await hand(worker);
      await submit(reviewer, block({ id: "F1", observed: `still bad ${round}` }));
    }
    assert.match(await worker.tl("finish"), /The lead has a now/);
    const out = await w.lead.tl("go");
    assert.match(out, /a: 2 rounds of fixes did not close F1 \(Wrong text\)/);
    assert.match(out, /waive a/);
    const last = await w.lead.tl(["waive", "a", "ship it"]);
    assert.match(last, /FINISHED[\s\S]*Shipped with the owner's OK\n- a F1: Wrong text .*ship it/);
  });

  test("new direction resets the rounds and reaches the same worker", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    assert.match(await worker.tl(["ask", worker.first[1], "Which colour?"]), /The lead has your question/);
    assert.match(await w.lead.tl("go"), /a: Which colour\?/);
    const [message] = calls(await w.lead.tl(["retry", "a", "Green."]), "t3_thread_send");
    assert.deepEqual(calls(await w.lead.tl("go")), [message], "the same request id, so T3 delivers it once");
    await w.lead.send(message);
    assert.match(worker.brief, /DIRECTION FROM THE LEAD \(newest last\)\n- Green\./);
    await pass(worker, { "a.txt": "green\n" });
    assert.match(await w.lead.tl("go"), /FINISHED/);
  });

  test("an answer that needs no new commit lets the reviewed version through", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    await submit((await hand(worker))[0], approval());
    await worker.tl(["ask", worker.first[1], "Is one line enough?"]);
    await w.lead.send(calls(await w.lead.tl(["retry", "a", "Yes, leave it."]), "t3_thread_send")[0]);
    assert.match(worker.brief, /WHERE IT STANDS\nFIX {2}Direction from the lead: Yes, leave it\./);
    assert.match(await worker.tl("finish"), /is done/);
  });

  test("a worker that ended too early is woken where it stopped", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    assert.match(await w.lead.tl("go"), /wake it: .* retry a/);
    const [message] = calls(await w.lead.tl("retry a"), "t3_thread_send");
    assert.match(message.input.message, /Your change is not done yet/);
    await w.lead.send(message);
    assert.equal(w.change("a").state, "building");
    assert.deepEqual(w.change("a").directions, []);
    await pass(worker, { "a.txt": "a\n" });
  });

  test("one silent reviewer of two is replaced without disturbing the other", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a", { risk: "high" })])).workers;
    commit(worker, { "a.txt": "a\n" });
    const [general, silent] = await hand(worker);
    const [other] = await hand(worker, "finish " + worker.first[1] + " risk --new-reviewer");
    assert.notEqual(other.thread, silent.thread);
    await submit(general, approval());
    await silent.refuses(["verdict", silent.first[1], "risk"], /not yours/, approval());
    await submit(other, approval());
    assert.match(await worker.tl("finish"), /is done/);
  });

  test("a silent reviewer is replaced by another one", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    const [silent] = await hand(worker);
    const [next] = await hand(worker, "finish --new-reviewer");
    assert.equal(next.target.model, "gemini-4-neon");
    await silent.refuses(["verdict", silent.first[1]], /not yours/, approval());
    await submit(next, block());
    const [judge] = await hand(worker);
    const [other] = await hand(worker, "finish --new-reviewer");
    assert.notEqual(judge.target.model, other.target.model);
    await submit(other, fixAll("F1"));
    assert.match(await worker.tl("finish"), /FIX THESE/);
  });

  test("agents whose shell does not name their thread get a fresh session for each step", async (t) => {
    const w = world(t, {
      settings: { reviewer: "cursor grok-4.7 high", builder: "cursor grok-4.7 high", judge: "none" },
    });
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
    const [launch] = calls(await w.lead.tl(["approve", "ok"]), "delegate_task");
    const cursor = (id, cwd) => w.agent(null, cwd, { CURSOR_AGENT: "1", CURSOR_CONVERSATION_ID: id });
    const ref = launch.input.task.match(/start (\S+)/)[1];
    const worker = cursor("one", w.root);
    worker.brief = await worker.tl(["start", ref]);
    commit(worker, { "a.txt": "bad\n" });
    await worker.tl(["finish", ref]);
    const reviewer = cursor("two", worker.dir);
    await reviewer.tl(["review", ref]);
    await reviewer.tl(["verdict", ref], block());
    assert.match(await worker.tl(["finish", ref]), /FIX THESE FINDINGS/, "without a judge every finding is fixed");
    commit(worker, { "a.txt": "good\n" });
    const again = calls(await worker.tl(["finish", ref]));
    assert.deepEqual(
      again.map((call) => [call.tool, call.input.clientRequestId]),
      [["delegate_task", `${ref.replace("/", ".")}.reviewer.1.2.1`]],
    );
    const fresh = cursor("three", worker.dir);
    assert.match(await fresh.tl(["review", ref]), /Check only what is new[\s\S]*F1 {2}Wrong text/);
    await fresh.tl(["verdict", ref], approval());
    assert.match(await worker.tl(["finish", ref]), /is done/);
  });

  test("a project that reviews its own pull requests needs no TeamLead reviewer", async (t) => {
    const w = world(t, { settings: { reviewer: "none" } });
    const { proposal, workers } = await begin(w, [change("a", { risk: "high" })]);
    assert.match(proposal, /\| on the pull request \|/);
    commit(workers.a, { "a.txt": "a\n" });
    assert.match(await workers.a.tl("finish"), /is done/);
    assert.match(await w.lead.tl("go"), /FINISHED/);
  });

  test("the lead can build a small change itself", async (t) => {
    const w = world(t);
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a", { build: "lead" })] });
    const out = await w.lead.tl(["approve", "ok"]);
    assert.deepEqual(calls(out), []);
    const args = out.match(/Build a yourself: node '[^']+' (start \S+)/)[1];
    w.lead.brief = await w.lead.tl(args);
    commit(w.lead, { "a.txt": "a\n" });
    assert.notEqual(w.lead.dir, w.root);
    await submit((await hand(w.lead, args.replace("start", "finish")))[0], approval());
    assert.match(await w.lead.tl("go"), /FINISHED/);
    assert.equal(w.landed("a.txt"), "a");
    assert.equal(fs.existsSync(w.lead.dir), false, "its checkout is removed");
  });

  test("slow checks keep running between calls and are not started twice", async (t) => {
    const w = world(t, { files: { "check.sh": 'echo run >> "$TEAMLEAD_MAIN/../runs"; sleep 3\n' } });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    worker.env = { ...worker.env, TEAMLEAD_WAIT: "1" };
    assert.match(await worker.tl("finish"), /still running/);
    assert.match(await worker.tl("finish"), /still running/);
    worker.env = { ...worker.env, TEAMLEAD_WAIT: "20" };
    assert.match(await worker.tl("finish"), /ready for review/);
    const runs = fs.readFileSync(`${w.dir}/runs`, "utf8").trim().split("\n").length;
    assert.ok(runs <= 2, `the base and the change were checked once each, not ${runs} times`);
  });
});
