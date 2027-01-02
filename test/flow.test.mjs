import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { basename, join, resolve } from "node:path";
import { describe, test } from "./suite.mjs";
import { locked } from "../teamlead-v2/store.mjs";
import { shell, WINDOWS } from "./tools.mjs";
import {
  approval,
  begin,
  block,
  calls,
  change,
  checking,
  commit,
  direct,
  finding,
  fixAll,
  free,
  hand,
  HELD,
  hold,
  hurried,
  jobs,
  launchAll,
  pass,
  submit,
  TL,
  until,
  world,
} from "./world.mjs";

describe("the way of one change", { concurrency: 6 }, () => {
  test("two independent changes are built, reviewed and landed with one approval", async (t) => {
    const w = world(t);
    const { proposal, out, workers } = await begin(w, [change("a"), change("b")]);
    assert.match(proposal, /\| a \| Change a \|.*gpt-6\.3-astra high \| claude-opus-5-6 high \| now \|/);
    assert.equal(calls(out, "delegate_task").length, 2);
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.goThroughChecks(), /LANDED {2}a/);
    assert.equal(w.landed("a.txt"), "a");
    await pass(workers.b, { "b.txt": "b\n" });
    const last = await w.lead.goThroughChecks();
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
    const last = await w.lead.goThroughChecks();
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
    commit(worker, { "billing/größe.js": "1\n" });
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
    assert.match(await w.lead.goThroughChecks(), /failed once and then passed on the same code\n- while checking a/);
  });

  test("nobody can take over, review or judge a change they should not", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    const other = w.agent("thread:other", w.root, { CODEX_THREAD_ID: "x" });
    await other.refuses(worker.first, /duplicate/);
    await other.refuses(["finish", w.run().id + "/a"], /Another worker has a/);
    await worker.refuses(["take", w.run().id], /You work on one change[\s\S]*Only its lead/);
    commit(worker, { "a.txt": "a\n" });
    const [reviewer] = await hand(worker);
    await worker.refuses(reviewer.first, /cannot review or judge it/);
    await other.refuses(reviewer.first, /same provider as the worker/);
    await w.agent("thread:claude", w.root, { CLAUDECODE: "1" }).refuses(reviewer.first, /duplicate/);
    await submit(reviewer, block());
    await reviewer.refuses(reviewer.first, /not waiting for a review/);
    await reviewer.refuses(["judge", reviewer.first[1]], /cannot judge its own findings/);
    await reviewer.refuses("go", /Only its lead runs this command/);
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

  test("the first review says what was tried for every line of done when", async (t) => {
    const w = world(t);
    const accept = ["a.txt exists", "it has one line", "b.txt is unchanged"];
    const { a: worker } = (await begin(w, [change("a", { accept })])).workers;
    commit(worker, { "a.txt": "bad\n" });
    const [reviewer] = await hand(worker);
    const verdict = ["verdict", reviewer.first[1]];
    const tried = ["ls: a.txt", "wc: 1", "git diff: nothing", "twice: the same"];
    await reviewer.refuses(verdict, /tried needs at least 4 entries: one for each "done when" line/, block());
    await reviewer.tl(verdict, { ...block(), tried });
    await submit((await hand(worker))[0], fixAll("F1"));
    commit(worker, { "a.txt": "good\n" });
    await hand(worker);
    await submit(reviewer, approval()); // Only the fix, so two are enough.
    assert.match(await worker.tl("finish"), /is done/);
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
      await submit((await hand(worker))[0], fixAll("F1"));
    }
    assert.match(await worker.tl("finish"), /The lead has a now/);
    const out = await w.lead.tl("go");
    assert.match(out, /a: After 2 rounds of fixes this is open: F1 \(Wrong text\)\. The approach may be wrong/);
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
    assert.match(await w.lead.goThroughChecks(), /FINISHED/);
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
    assert.match(await w.lead.goThroughChecks(), /FINISHED/);
  });

  test("workers and reviewers are told which rules the project has", async (t) => {
    const w = world(t);
    w.write({ ".teamlead/rules.md": "Be kind.\n" });
    const { a } = (await begin(w, [change("a")])).workers;
    commit(a, { "a.txt": "a\n" });
    const [reviewer] = await hand(a);
    for (const { brief } of [a, reviewer]) {
      const rules = brief.match(/PROJECT RULES\n(.*)/)[1];
      for (const file of ["AGENTS.md", "CLAUDE.md", join(w.root, ".teamlead/rules.md")])
        assert.ok(rules.includes(file), `${file} is missing in: ${rules}`);
    }
  });

  test("an agent that ended is not replaced after its setting became none", async (t) => {
    const w = world(t);
    const { a, b } = (await begin(w, [change("a"), change("b")])).workers;
    commit(a, { "a.txt": "a\n" });
    commit(b, { "b.txt": "b\n" });
    await hand(a); // This reviewer never answers.
    await submit((await hand(b))[0], block());
    await hand(b); // Neither does this judge.
    await w.lead.tl("config reviewer none");
    await w.lead.tl("config judge none");
    assert.match(await a.tl("finish --new-reviewer"), /is done/);
    assert.match(await b.tl("finish --new-reviewer"), /FIX THESE FINDINGS/);
    assert.match(
      await w.lead.tl("report"),
      /a: claude-opus-5-6 high gave no answer, and TeamLead's review was turned off/,
    );
  });

  test("the plan can give a change to another builder, and then its reviewer comes from another maker", async (t) => {
    const w = world(t, {
      settings: {
        builder: "codex gpt-6.3-astra high, claudeAgent claude-opus-5-6 high fastMode=false",
        reviewer: "claudeAgent claude-opus-5-6 high, codex gpt-6.3-astra high",
      },
    });
    const builders = (await w.lead.tl("status"))
      .match(/^Builders: (.+) \(choose one for each change\)$/m)[1]
      .split(", ");
    const { proposal, out, workers } = await begin(w, [change("a"), change("b", { build: builders[1] })]);
    assert.match(proposal, /^\| a \|.*\| gpt-6\.3-astra high \| claude-opus-5-6 high \| now \|$/m);
    assert.match(proposal, /^\| b \|.*\| claude-opus-5-6 high \| gpt-6\.3-astra high \| now \|$/m);
    assert.deepEqual(
      calls(out, "delegate_task").map(({ input }) => input.target),
      [
        { providerInstanceId: "codex", model: "gpt-6.3-astra", options: { reasoningEffort: "high" } },
        { providerInstanceId: "claudeAgent", model: "claude-opus-5-6", options: { effort: "high", fastMode: false } },
      ],
    );
    await pass(workers.a, { "a.txt": "a\n" });
    await pass(workers.b, { "b.txt": "b\n" });
    assert.match(
      await w.lead.goThroughChecks(),
      /2 of 2 changes landed[\s\S]*Change b: .* Built by claude-opus-5-6, reviewed by gpt-6\.3-astra\./,
    );
  });

  test("the lead can build a small change itself", async (t) => {
    const w = world(t);
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a", { build: "lead" })] });
    const out = await w.lead.tl(["approve", "ok"]);
    assert.deepEqual(calls(out), []);
    const args = out.match(/Build a yourself: node ['"].*tl\.mjs['"] (start \S+)/)[1];
    w.lead.brief = await w.lead.tl(args);
    commit(w.lead, { "a.txt": "a\n" });
    assert.notEqual(w.lead.dir, w.root);
    await submit((await hand(w.lead, args.replace("start", "finish")))[0], approval());
    const last = await w.lead.tl(args.replace("start", "finish"));
    assert.match(last, /a is done\. Now run node .* go$/);
    assert.doesNotMatch(last, /end your turn/, "nothing would wake the lead again");
    assert.match(await w.lead.goThroughChecks(), /FINISHED/);
    assert.equal(w.landed("a.txt"), "a");
    assert.equal(fs.existsSync(w.lead.dir), false, "its checkout is removed");
  });

  test("slow checks keep running between calls and are not started twice", async (t) => {
    const check = `echo run >> "$TEAMLEAD_MAIN/../runs"\n${HELD["check.sh"]}`;
    const w = world(t, { files: { "check.sh": check } });
    hold(w);
    const runs = () => (fs.existsSync(`${w.dir}/runs`) ? fs.readFileSync(`${w.dir}/runs`, "utf8").length / 4 : 0);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    assert.match(await hurried(worker).tl("finish"), /not done yet/);
    await until("the base and the change are checked", () => runs() === 2);
    assert.match(await hurried(worker).tl("finish"), /not done yet: .*running since/);
    free(w);
    assert.match(await worker.tl("finish"), /ready for review/);
    assert.equal(runs(), 2);
  });

  test("a verdict on an older commit is not counted for the version that replaced it", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    const [reviewer] = await hand(worker);
    await submit(reviewer, approval());
    await direct(w, "a", "Also write c.txt.");
    commit(worker, { "c.txt": "never reviewed\n" });
    const [again] = calls(await worker.tl("finish"), "t3_thread_send");
    await reviewer.refuses(["verdict", reviewer.first[1]], /newer version than the one you looked at/, approval());
    await worker.send(again);
    await submit(reviewer, approval());
    assert.match(await worker.tl("finish"), /is done/);
  });

  test("a submission that was still checking does not take a change back from its new worker", async (t) => {
    const w = world(t, { files: HELD });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    hold(w);
    const late = worker.try("finish");
    await checking(w, worker.dir);
    const launched = await w.lead.tl(["retry", "a", "--fresh", "Start with the tests."]);
    free(w);
    const old = await late;
    assert.equal(w.change("a").state, "launched", `the old worker moved it on and was told:\n${old.out}`);
    const { a: next } = await launchAll(w.lead, launched);
    await pass(next, { "a.txt": "b\n" });
  });

  test("new direction that arrives while the checks run is not skipped", async (t) => {
    const w = world(t, { files: HELD });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    hold(w);
    const late = worker.try("finish");
    await checking(w, worker.dir);
    const [message] = calls(await w.lead.tl(["retry", "a", "Write b instead."]), "t3_thread_send");
    free(w);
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

  test("new direction while a judge works waits for the ruling, and the next judgment goes to a new judge", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    const [reviewer] = await hand(worker);
    await submit(reviewer, block());
    const [judge] = await hand(worker);
    w.write({ "a.txt": "a probe of the judge\n" }, worker.dir);
    const told = await w.lead.tl(["retry", "a", "Use capitals."]);
    assert.match(told, /^The worker of a gets this when the review that is under way has ended\./);
    assert.deepEqual(calls(told), [], "two agents in one checkout undo each other's edits");
    await submit(judge, fixAll("F1"));
    assert.match(await worker.tl("finish"), /FIX {2}Direction from the lead: Use capitals\.[\s\S]*FIX THESE FINDINGS/);
    assert.equal(w.gitIn(worker.dir, "status", "--porcelain"), "");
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
      await w.lead.send(calls(await w.lead.tl(["continue", "go on"]), "t3_thread_send")[0]);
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
    assert.match(next.brief, /FIX THESE FINDINGS\n\nF1 {2}Wrong text/);
  });

  test("two reviewers of a change in another repository do not share a folder", async (t) => {
    const w = world(t);
    const other = join(w.dir, "other");
    w.git("clone", "-q", w.root, other);
    w.gitIn(other, "remote", "remove", "origin");
    w.configure(other);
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
    assert.match(await w.lead.goThroughChecks(), /FINISHED/);
    assert.equal(fs.existsSync(folder(risk)), false);
  });

  for (const maker of ["T3", "TeamLead"])
    test(`a second reviewer that asks again gets the checkout that is being prepared for it (made by ${maker})`, async (t) => {
      const setup = `mkdir building && touch building/part && ${HELD["check.sh"].split("\n")[0]} && mv building tool`;
      const w = world(t);
      const repo = maker === "T3" ? w.root : w.secondRepository("site");
      w.gitIn(repo, "config", "teamlead.setup", setup);
      w.write({ ".git/info/exclude": "tool\n" }, repo);
      const { a: worker } = (await begin(w, [change("a", { risk: "high", repo })])).workers;
      commit(worker, { "a.txt": "a\n" });
      const call = calls(await worker.tl("finish"), "delegate_task")[1];
      w.env.TEAMLEAD_WAIT = "1";
      hold(w);
      await assert.rejects(worker.launch(call), /still being prepared/);
      const reviewer = worker.children[`thread:delegated-task:${call.input.clientRequestId}`];
      await reviewer.refuses(reviewer.first, /still being prepared/);
      free(w);
      delete w.env.TEAMLEAD_WAIT;
      const brief = await reviewer.tl(reviewer.first);
      const dir = resolve(brief.match(/WHAT TO REVIEW\n {2}(.*?) {3}commit/)[1]);
      assert.equal(dir.startsWith(reviewer.cwd), maker === "T3");
      assert.ok(fs.existsSync(join(dir, "tool/part")), "setup lost what it had begun");
      const preparing = jobs(w).filter((job) => job.kind === "setup" && ![worker.dir, repo].includes(job.dir));
      assert.deepEqual(
        preparing.filter((job) => !/[\\/]landing[\\/]/.test(job.dir)).map((job) => [job.dir, job.number]),
        [[dir, 1]],
      );
    });

  const place = (agent) => agent.brief.match(/(?:WHAT TO REVIEW|WHAT IS NEW)\n {2}(.*?) {3}/)[1];

  test("a second reviewer that looks at the same commit again sees what was submitted, not what it tried out", async (t) => {
    const w = world(t, { settings: { judge: "none" } });
    const { a: worker } = (await begin(w, [change("a", { risk: "high" })])).workers;
    commit(worker, { "a.txt": "bad\n" });
    const [general, risk] = await hand(worker);
    await submit(general, approval());
    w.write({ "a.txt": "good\n" }, place(risk)); // To prove the cause.
    await submit(risk, block());
    await worker.tl("finish");
    await direct(w, "a", "F1 may not be real. If you do not see it, change nothing.");
    assert.deepEqual(await hand(worker), [risk]);
    assert.equal(fs.readFileSync(join(place(risk), "a.txt"), "utf8"), "bad\n");
    w.write({ "probe.txt": "x\n" }, place(risk));
    await risk.tl(risk.first);
    assert.ok(fs.existsSync(join(place(risk), "probe.txt")), "asking again during one look removes what it began");
  });

  test("a checkout that has lost its link to Git is not taken for a repository around it", async (t) => {
    const w = world(t);
    w.gitIn(w.dir, "init", "-q"); // Some people keep their home folder in Git.
    w.write({ "notes.txt": "old\n" }, w.dir);
    w.gitIn(w.dir, "add", "notes.txt");
    w.gitIn(w.dir, "commit", "-qm", "Notes");
    w.write({ "notes.txt": "not committed yet\n" }, w.dir);
    const { a: worker } = (await begin(w, [change("a", { risk: "high" })])).workers;
    commit(worker, { "a.txt": "a\n" });
    const [general, risk] = await hand(worker);
    await submit(general, approval());
    await submit(risk, block());
    await submit((await hand(worker))[0], fixAll("F1"));
    fs.rmSync(join(place(risk), ".git"));
    commit(worker, { "a.txt": "b\n" });
    await worker.tl("finish");
    const elsewhere = w.agent(risk.thread, w.root, risk.env);
    await elsewhere.refuses(risk.first, /has lost its \.git file, so it is no checkout any more\. Remove the folder/);
    assert.equal(fs.readFileSync(join(w.dir, "notes.txt"), "utf8"), "not committed yet\n");
  });

  test("agents for another repository of the project use the checkouts that T3 made for them", async (t) => {
    const w = world(t);
    const site = w.secondRepository("site", { tracked: true });
    const { workers } = await begin(w, [change("a", { repo: site, risk: "high" }), change("b")]);
    const work = (agent) => resolve(agent.brief.match(/WHERE YOU WORK\n {2}(.*)\n/)[1]);
    assert.equal(work(workers.a), join(workers.a.cwd, "..", "site"));
    assert.equal(work(workers.b), resolve(workers.b.cwd));
    commit(workers.a, { "a.txt": "a\n" });
    const [, risk] = await hand(workers.a, ["-C", w.root, "finish", `${w.run().id}/a`]);
    assert.equal(resolve(place(risk)), join(risk.cwd, "..", "site"));
  });

  test("a question about a change that landed does not reopen it", async (t) => {
    const w = world(t);
    const { a: worker, b } = (await begin(w, [change("a"), change("b")])).workers;
    await pass(worker, { "a.txt": "a\n" });
    await w.lead.goThroughChecks();
    assert.equal(w.change("a").state, "landed");
    worker.wake();
    await worker.try(["ask", worker.first[1], "Should c.txt exist as well?"]);
    assert.equal(w.change("a").state, "landed");
    await pass(b, { "b.txt": "b\n" });
    assert.match(await w.lead.goThroughChecks(), /FINISHED/);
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
    await submit(reviewer, block(finding({ title: "Missing dot" })));
    assert.equal(w.change("a").next, "A judge decides whether 1 finding must be fixed", "the other two are decided");
  });

  test("what a fix left of a finding is fixed only if the judge wants another round for it", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "bad\n" });
    const [reviewer] = await hand(worker);
    await submit(reviewer, block());
    await submit((await hand(worker))[0], fixAll("F1"));
    commit(worker, { "a.txt": "good\n" });
    await hand(worker);
    await submit(reviewer, block({ id: "F1", observed: "bad when the clock shows 13" }));
    const [judge] = await hand(worker);
    assert.match(judge.brief, /F1 {2}Wrong text[\s\S]*still open after the last fix: bad when the clock shows 13/);
    await submit(judge, { rulings: [{ id: "F1", decision: "defer", reason: "no clock shows that" }] });
    assert.match(await worker.tl("finish"), /is done/);
    assert.match(
      await w.lead.goThroughChecks(),
      /Left for later by the judge\n- a F1: Wrong text .*no clock shows that/,
    );
  });

  test("a fix made on a side branch is shown to the reviewer, and other people's commits are not", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "bad\n" });
    const [reviewer] = await hand(worker);
    await submit(reviewer, block());
    await submit((await hand(worker))[0], fixAll("F1"));
    const git = (...args) => w.gitIn(worker.dir, ...args);
    git("switch", "-q", "-c", "side");
    commit(worker, { "a.txt": "good\n" }, "Fix on the side");
    git("switch", "-q", w.change("a").branch);
    git("merge", "-q", "--no-ff", "-m", "Take the fix", "side");
    w.write({ "owner.txt": "mine\n" });
    w.git("add", "owner.txt");
    w.git("commit", "-qm", "Owner's own commit");
    git("merge", "-q", "-m", "Take main", "main");
    await hand(worker);
    const log = git(...reviewer.brief.match(/^ {2}git (log .*)$/m)[1].split(" "));
    assert.match(log, /\+good/);
    assert.doesNotMatch(log, /owner\.txt/);
  });

  test("answers are read in the shapes that models send, and a finding is never lost", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "bad\n" });
    const [reviewer] = await hand(worker);
    const verdict = ["verdict", reviewer.first[1]];
    await reviewer.refuses(verdict, /findings must be a list/, approval({ findings: finding() }));
    await reviewer.refuses(verdict, /findings must be a list/, block(null));
    await submit(reviewer, block(finding({ steps: ["open a.txt", "read it"] })));
    assert.equal(w.change("a").findings[0].steps, "open a.txt\nread it");
    const [judge] = await hand(worker);
    await submit(judge, fixAll("F1").rulings);
    assert.match(await worker.tl("finish"), /FIX THESE FINDINGS/);
  });

  test("a change cannot be started before the lead launches it", async (t) => {
    const w = world(t);
    await begin(w, [change("a"), change("b", { after: ["a"] })]);
    await w.agent("early", w.root).refuses(["start", `${w.run().id}/b`], /b has not been launched yet/);
  });

  test("no agent gets the folder or branch of a change with a similar name", async (t) => {
    const w = world(t);
    const repo = w.secondRepository("other");
    const names = ["a", "a-risk", "a-2"];
    const plan = names.map((name) => change(name, { repo, risk: name === "a" ? "high" : "normal" }));
    const { workers } = await begin(w, plan);
    w.write({ "pending.txt": "not committed yet\n" }, w.change("a-risk").dir);
    commit(workers.a, { "a.txt": "a\n" });
    await hand(workers.a, ["-C", w.root, "finish", `${w.run().id}/a`]);
    const { dir, branch } = w.change("a-risk");
    assert.equal(fs.readFileSync(join(dir, "pending.txt"), "utf8"), "not committed yet\n");
    assert.equal(w.gitIn(dir, "branch", "--show-current"), branch);
    await launchAll(w.lead, await w.lead.tl(["retry", "a", "--fresh", "Try another way."]));
    for (const key of ["dir", "branch"]) assert.equal(new Set(names.map((name) => w.change(name)[key])).size, 3, key);
  });

  test("a fix that reaches into a risky area adds the second reviewer", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "bad\n" });
    await submit((await hand(worker))[0], block());
    await submit((await hand(worker))[0], fixAll("F1"));
    commit(worker, { "src/billing/total.js": "1\n" });
    const agents = await hand(worker);
    assert.equal(agents.length, 2);
    assert.match(agents[1].brief, /YOUR FOCUS/);
    for (const agent of agents) await submit(agent, approval());
    assert.match(await worker.tl("finish"), /is done/);
  });

  test("both reviewers of a risky change look at every version of it", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a", { risk: "high" })])).workers;
    commit(worker, { "a.txt": "a\n" });
    for (const agent of await hand(worker)) await submit(agent, approval());
    await w.lead.send(calls(await w.lead.tl(["retry", "a", "Also write b.txt."]), "t3_thread_send")[0]);
    const second = commit(worker, { "b.txt": "b\n" });
    const agents = await hand(worker);
    assert.equal(agents.length, 2);
    for (const agent of agents) {
      assert.match(agent.brief, /Check only what is new/);
      await submit(agent, approval());
    }
    assert.match(await worker.tl("finish"), /is done/);
    assert.deepEqual(
      w.change("a").reviewers.map((reviewer) => reviewer.head),
      [second, second],
    );
  });

  test("a worker that takes over during a judgment waits for the ruling", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "bad\n" });
    await submit((await hand(worker))[0], block());
    await hand(worker); // The judge is at work when the worker's session is lost.
    const { a: next } = await launchAll(w.lead, await w.lead.tl("retry a --fresh"));
    assert.doesNotMatch(next.brief, /FIX THESE FINDINGS/);
    const [call] = calls(next.brief, "delegate_task");
    await submit(await next.launch(call), fixAll("F1"));
    assert.match(await next.tl("finish"), /FIX THESE FINDINGS/);
  });

  test("a worker that takes over during a review asks for it again and builds nothing", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    await hand(worker);
    const { a: next } = await launchAll(w.lead, await w.lead.tl("retry a --fresh"));
    assert.match(next.brief, /WHERE IT STANDS\n[0-9a-f]{8} is ready for review/);
    await submit(await next.launch(calls(next.brief, "delegate_task")[0]), approval());
    assert.match(await next.tl("finish"), /is done/);
  });

  test("new direction during a judgment does not hand out findings that nobody ruled on", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "bad\n" });
    const [reviewer] = await hand(worker);
    await submit(reviewer, block());
    await worker.tl("finish"); // Names the judge, who has not begun yet.
    await direct(w, "a", "Use capitals.");
    assert.match(worker.brief, /FIX {2}Direction from the lead: Use capitals\./);
    assert.doesNotMatch(worker.brief, /FIX THESE FINDINGS/);
    assert.match(worker.brief, /F1 {2}Wrong text/, "it knows what may come back");
    // The worker sees that the text already is as the lead wants it.
    const [judge] = await hand(worker);
    await submit(judge, fixAll("F1"));
    assert.match(await worker.tl("finish"), /FIX THESE FINDINGS/);
  });

  test("the judge comes from another maker than the reviewer that blocked", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "src/billing/total.js": "1\n" });
    const [general, risk] = await hand(worker);
    await submit(general, approval());
    await submit(risk, block());
    assert.equal(risk.target.model, "gemini-4-neon");
    const [judge] = await hand(worker);
    assert.equal(judge.target.model, "grok-4.7");
    const [other] = await hand(worker, "finish --new-reviewer");
    assert.equal(other.target.model, "gemini-4-neon", "it is the only other one, and grok gave no answer");
  });

  test("two finish commands at once ask for one review", async (t) => {
    const w = world(t, { files: HELD });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    hold(w);
    const both = [worker.tl("finish"), worker.tl("finish")];
    await checking(w, worker.dir);
    await new Promise((done) => setTimeout(done, 1500)); // Until both wait for the same check.
    free(w);
    const [one, two] = await Promise.all(both);
    assert.equal(calls(one).length, 1);
    assert.deepEqual(calls(one), calls(two));
    assert.equal(w.change("a").submitted, 1);
  });

  test("a change that was dropped while its finish was still at work stays dropped", async (t) => {
    const w = world(t, { files: HELD });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    hold(w);
    const late = worker.try("finish");
    await checking(w, worker.dir);
    // The lead's drop gets hold of the run first, right after the check has passed.
    await locked(join(w.root, ".teamlead/runs/.lock"), async () => {
      free(w);
      await until("the check passed", () => jobs(w).some((job) => job.dir === worker.dir && job.status === "passed"));
      const run = w.run();
      Object.assign(run.changes[0], { state: "dropped", why: "the owner does not want it" });
      fs.writeFileSync(join(w.root, ".teamlead/runs", `${run.id}.json`), JSON.stringify(run));
    });
    const { out } = await late;
    assert.equal(w.change("a").state, "dropped", out);
    assert.match(out, /The lead has a now \(the owner does not want it\)/);
  });

  test("a second reviewer's folder belongs to one agent, and all of them are removed in the end", async (t) => {
    const w = world(t);
    const repo = w.secondRepository("other");
    const { workers } = await begin(w, [change("a", { repo, risk: "high" })]);
    const finish = ["-C", w.root, "finish", `${w.run().id}/a`];
    commit(workers.a, { "a.txt": "a\n" });
    await hand(workers.a, finish);
    const before = w.change("a").reviewers[1].dir;
    w.write({ "probe.txt": "still testing\n" }, before);
    const { a: next } = await launchAll(w.lead, await w.lead.tl("retry a --fresh"));
    const [general] = await hand(next, finish);
    const silent = w.change("a").reviewers[1].dir;
    w.write({ "probe.txt": "still testing\n" }, silent);
    const [risk] = await hand(next, [...finish, "risk", "--new-reviewer"]);
    assert.equal(new Set([before, silent, w.change("a").reviewers[1].dir]).size, 3);
    for (const dir of [before, silent])
      assert.equal(fs.readFileSync(join(dir, "probe.txt"), "utf8"), "still testing\n", "nobody disturbs who was there");
    for (const reviewer of [general, risk]) await submit(reviewer, approval());
    await next.tl(finish);
    const work = join(w.env.TEAMLEAD_CACHE, "work");
    w.gitIn(repo, "worktree", "add", "-q", join(work, "0101-another-run_a"));
    assert.match(await w.lead.goThroughChecks(), /FINISHED/);
    await until("the folders of its agents are deleted", () => !fs.readdirSync(join(w.dir, "t3")).length);
    await until("and only those", () => fs.readdirSync(work).join() === "0101-another-run_a");
  });

  test("the worktrees of a change are removed when it lands, and the others go on", async (t) => {
    const readOnly = "mkdir -p modules && touch modules/x && chmod 500 modules"; // Go leaves its modules like this.
    const w = world(t, { files: { ".gitignore": "modules/\n" }, settings: { setup: readOnly } });
    const site = w.secondRepository("site", { tracked: true });
    w.prefix = "our-company/agents";
    const grok = "cursor grok-4.7 high";
    const plan = [change("a", { risk: "high" }), change("b", { repo: site, build: grok }), change("c")];
    const { a, b, c } = (await begin(w, plan)).workers;
    commit(a, { "a.txt": "a\n" });
    const [general, risk] = await hand(a);
    w.write({ "probe.txt": "a probe of the reviewer\n" }, risk.cwd);
    for (const reviewer of [general, risk]) await submit(reviewer, approval());
    await a.tl("finish");
    await pass(b, { "b.txt": "b\n" });
    await w.lead.goThroughChecks();
    const folders = (agent) => [agent.cwd, join(agent.cwd, "../site")];
    for (const dir of [...folders(c), w.root, site]) assert.ok(fs.existsSync(dir), `${dir} is gone`);
    for (const repo of [w.root, site]) {
      const known = w.gitIn(repo, "worktree", "list").split("\n");
      assert.equal(known.length, 3, "the owner's, the one of c and the one for landing");
    }
    const leftovers = () => fs.readdirSync(join(w.dir, "t3")).filter((name) => name.includes(".teamlead-old-"));
    await until("their files are deleted", () => !leftovers().length);

    // Somebody writes to the workers again.
    for (const worker of [a, b]) worker.wake();
    assert.equal(fs.readFileSync(join(a.cwd, "a.txt"), "utf8"), "a\n");
    assert.equal(fs.readFileSync(join(b.cwd, "../site/b.txt"), "utf8"), "b\n");
    assert.match(await a.tl(["finish", a.first[1]]), /a is done/);
    await w.lead.tl("go");
    assert.ok(fs.existsSync(a.cwd), "nobody removes the folder in which an agent works again");
    await pass(c, { "c.txt": "c\n" });
    const end = await w.lead.goThroughChecks();
    assert.match(end, /FINISHED/);
    assert.doesNotMatch(end, /not removed/);
  });

  test("a worktree with work that is nowhere else stays when its change lands, and the report says so", async (t) => {
    const w = world(t);
    const names = ["a", "b", "c", "d", "e", "f"];
    const { workers } = await begin(
      w,
      names.map((name) => change(name)),
    );
    const { a, b, c, d, e, f } = workers;
    for (const name of names.slice(1)) await pass(workers[name], { [`${name}.txt`]: "x\n" });
    w.git("config", "status.showUntrackedFiles", "no");
    w.write({ "notes.txt": "not committed\n" }, b.cwd);
    w.gitIn(c.cwd, "checkout", "-q", "--detach");
    w.gitIn(c.cwd, "commit", "-q", "--allow-empty", "-m", "On no branch");
    const closed = { d: join(d.cwd, "private"), e: join(e.cwd, "node_modules") };
    for (const dir of Object.values(closed)) {
      w.write({ "notes.txt": "not committed\n" }, dir);
      w.forbid(dir, "everything");
    }
    w.gitIn(f.cwd, "switch", "-q", f.branch);
    w.gitIn(f.cwd, "commit", "-q", "--allow-empty", "-m", "On the branch of T3");
    await w.lead.goThroughChecks();
    w.git("worktree", "lock", a.cwd);
    await pass(a, { "a.txt": "x\n" });
    const out = await w.lead.goThroughChecks();
    assert.match(out, /FINISHED[^]*Worktrees that were not removed/);
    for (const [name, why] of Object.entries({
      a: "it is locked\n",
      b: "it has files that were not committed\n",
      c: "it has commits that are on no branch\n",
      d: `it cannot be read completely (${WINDOWS ? "EPERM: operation not permitted" : "EACCES: permission denied"}, scandir '${closed.d}')\n`,
      e: "it cannot be read completely (warning: could not open directory 'node_modules/'",
    }))
      assert.ok(out.includes(`\n- ${name}: ${workers[name].cwd}, because ${why}`), out);
    assert.equal(out.split(", because it ").length, 6, "each of them is named once");
    for (const name of names) assert.equal(fs.existsSync(workers[name].cwd), name !== "f", name);
    assert.equal(fs.readFileSync(join(b.cwd, "notes.txt"), "utf8"), "not committed\n");
    assert.equal(w.git("log", "-1", "--format=%s", f.branch), "On the branch of T3");
  });

  test("a worktree stays when another one in it has work that is nowhere else", async (t) => {
    const w = world(t, { files: { ".gitignore": "inner/\ndata/\n" } });
    const inner = w.secondRepository("app/inner", { tracked: true });
    const bare = join(w.dir, "bare.git");
    w.gitIn(w.dir, "clone", "-q", "--bare", inner, bare);
    const names = ["a", "b", "c", "d", "e"];
    const { workers } = await begin(
      w,
      names.map((name) => change(name)),
    );
    const { a, b, c, d, e } = workers;
    w.gitIn(bare, "worktree", "add", "-qb", "d", join(d.cwd, "data/other"));
    w.write({ "notes.txt": "not committed\n" }, join(d.cwd, "data/other"));
    w.gitIn(e.cwd, "clone", "-q", "--separate-git-dir", join(w.dir, "separate"), inner, "data/clone");
    w.write({ "notes.txt": "not committed\n" }, join(e.cwd, "data/clone"));
    w.write({ "notes.txt": "not committed\n" }, join(a.cwd, "inner"));
    for (const [name, { cwd }] of Object.entries({ b, c }))
      w.gitIn(cwd, "worktree", "add", "-qb", name, "data/compare");
    w.write({ "notes.txt": "not committed\n" }, join(b.cwd, "data/compare"));
    w.gitIn(c.cwd, "init", "-q", "data/repository"); // Test data, for example.
    w.gitIn(join(c.cwd, "data/repository"), "commit", "-q", "--allow-empty", "-m", "Data");
    w.write({ "notes.txt": "not committed\n" }, join(c.cwd, "data/repository"));
    w.gitIn(join(c.cwd, "data/repository"), "worktree", "add", "-qb", "test", "../test");
    for (const name of names) await pass(workers[name], { [`${name}.txt`]: "x\n" });
    const out = await w.lead.goThroughChecks();
    assert.match(out, /FINISHED/);
    for (const [name, { cwd }, place] of [
      ["a", a, "inner"],
      ["b", b, join("data", "compare")],
      ["d", d, join("data", "other")],
      ["e", e, join("data", "clone")],
    ]) {
      assert.ok(out.includes(`\n- ${name}: ${cwd}, because ${place} has files that were not committed\n`), out);
      assert.equal(fs.readFileSync(join(cwd, place, "notes.txt"), "utf8"), "not committed\n");
      assert.ok(fs.existsSync(join(cwd, `${name}.txt`)), "a folder stays as a whole");
    }
    assert.equal(fs.existsSync(c.cwd), false);
    assert.equal(w.gitIn(inner, "worktree", "list").split("\n").length, 5, "the owner's and the four that stay");
    w.git("switch", "-q", "c"); // Git does not take the branch for one that is still in use.
  });

  test("a worktree with another repository in it stays", async (t) => {
    const w = world(t);
    w.gitIn(w.home, "config", "--global", "protocol.file.allow", "always");
    w.git("submodule", "--quiet", "add", w.secondRepository("library"), "lib");
    w.git("commit", "-qm", "Use the library");
    const names = ["a", "b", "c", "d", "e"];
    const { workers } = await begin(
      w,
      names.map((name) => change(name)),
    );
    const { a, b, c, d, e } = workers;
    for (const { cwd } of [a, b]) w.gitIn(cwd, "submodule", "--quiet", "update", "--init");
    w.gitIn(b.cwd, "submodule", "--quiet", "deinit", "lib"); // Git still has its branches then.
    w.write({ "notes.txt": "not committed\n" }, join(c.cwd, "lib")); // Git does not show this.
    w.gitIn(d.cwd, "init", "-q", "web"); // Git adds only its commit to the change.
    w.gitIn(join(d.cwd, "web"), "commit", "-q", "--allow-empty", "-m", "Start");
    for (const name of names) await pass(workers[name], { [`${name}.txt`]: "x\n" });
    const out = await w.lead.goThroughChecks();
    assert.match(out, /FINISHED/);
    for (const [name, { cwd }] of Object.entries({ a, b, c, d })) {
      assert.ok(out.includes(`\n- ${name}: ${cwd}, because it has another repository in it, such as a submodule`), out);
      assert.ok(fs.existsSync(join(cwd, `${name}.txt`)));
    }
    assert.equal(fs.existsSync(e.cwd), false, "nobody set the submodule up there");
  });

  test("a chat that was not started for a change keeps its folder", async (t) => {
    const w = world(t, { files: { ".gitignore": ".env\n" } });
    const chat = (number) => {
      const dir = join(w.dir, "t3", `t3-0000000${number}-0123456789abcdef`);
      w.git("worktree", "add", "-q", "-b", `t3/0000000${number}`, dir);
      return dir;
    };
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a", { build: "lead", risk: "high" })] });
    // The lead moves to a folder of its own after the plan, and builds a change there.
    w.lead = w.agent("lead-thread", chat(1));
    w.write({ ".env": "KEY=1\n" }, w.lead.cwd);
    await w.lead.tl(["approve", "yes, go"]);
    const start = `start ${w.run().id}/a 1`;
    w.lead.brief = await w.lead.tl(start);
    const stranger = w.agent("stranger", chat(2));
    await stranger.refuses(start, /Another worker has a/);
    commit(w.lead, { "a.txt": "a\n" });
    const [first, second] = calls(await w.lead.tl(`finish ${w.run().id}/a`), "delegate_task");
    // The owner asks another chat for the second review.
    const other = w.agent("other-chat", chat(3), { ANTIGRAVITY_AGENT: "1" });
    other.first = ["review", `${w.run().id}/a`, "risk"];
    assert.match(second.input.task, /review '?\S+\/a'? risk/);
    await other.tl(other.first);
    for (const reviewer of [await w.lead.launch(first), other]) await submit(reviewer, approval());
    await w.lead.tl(`finish ${w.run().id}/a`);
    const work = join(w.env.TEAMLEAD_CACHE, "work");
    assert.deepEqual(fs.readdirSync(work).sort(), [`${w.run().id}_a`, `${w.run().id}_a.risk`]);
    const out = await w.agent("lead-thread", w.change("a").dir).goThroughChecks(); // From the folder that it removes.
    assert.match(out, /FINISHED/);
    assert.doesNotMatch(out, /not removed/);
    await until("the checkouts of TeamLead are deleted", () => !fs.readdirSync(work).length);
    for (const { cwd } of [w.lead, stranger, other]) assert.equal(w.gitIn(cwd, "status", "--porcelain"), "", cwd);
    assert.ok(fs.existsSync(join(w.lead.cwd, ".env")));
  });

  test("the folder of a worker that was replaced stays when a chat in it leads a run now", async (t) => {
    const w = world(t);
    const { a: first, b: second } = (await begin(w, [change("a"), change("b")])).workers;
    commit(first, { "a.txt": "a\n" });
    const [reviewer] = await hand(first); // It works in the folder of the worker.
    for (const id of ["a", "b"]) await w.lead.tl(`retry ${id} --fresh`);
    const { id } = w.run();
    await w.agent(second.thread, w.root).tl("plan", { goal: "Something else", changes: [change("x")] });
    const { a, b } = await launchAll(reviewer, await reviewer.tl(["-C", w.root, "take", id]));
    for (const [name, worker] of Object.entries({ a, b })) await pass(worker, { [`${name}.txt`]: "x\n" });
    const out = await reviewer.goThroughChecks();
    assert.match(out, /FINISHED/);
    for (const [name, { cwd }] of Object.entries({ a: first, b: second }))
      assert.ok(out.includes(`\n- ${name}: ${cwd}, because a chat in it leads a run\n`), out);
    for (const { cwd } of [a, b]) assert.equal(fs.existsSync(cwd), false);
  });

  test("the agents of a landed change find what has landed when somebody writes to them again", async (t) => {
    const w = world(t);
    const site = w.secondRepository("site", { tracked: true });
    w.gitIn(site, "config", "teamlead.base", "main");
    w.gitIn(site, "switch", "-qc", "topic"); // T3 starts its branches from what is checked out.
    w.gitIn(site, "commit", "-q", "--allow-empty", "-m", "Not for main");
    const { a: first } = (await begin(w, [change("a", { repo: site, risk: "high" })])).workers;
    const { a: next } = await launchAll(w.lead, await w.lead.tl("retry a --fresh"));
    commit(next, { "a.txt": "a\n" });
    const reviewers = await hand(next);
    for (const reviewer of reviewers) await submit(reviewer, approval());
    await next.tl("finish");
    assert.match(await w.lead.goThroughChecks(), /FINISHED/);
    for (const agent of [first, next, reviewers[1]]) {
      assert.equal(fs.existsSync(agent.cwd), false);
      agent.wake();
      assert.equal(fs.readFileSync(join(agent.cwd, "../site/a.txt"), "utf8"), "a\n");
    }
    assert.equal(w.gitIn(site, "log", "-1", "--format=%s", "topic"), "Not for main");
  });

  test("a worker leaves the worktrees and branches of others alone, wherever it was put", async (t) => {
    const w = world(t);
    const site = w.secondRepository("site");
    // T3 made the first for the worker and the last for the lead. The owner made the other one.
    const names = ["t3/t3-00000001-0123456789abcdef", "hotfix", "t3/t3-00000002-0123456789abcdef"];
    const trees = names.map((name) => join(w.dir, name));
    for (const tree of trees) w.git("worktree", "add", "-q", tree); // On a branch of the same name.
    const [own, ...others] = trees;
    w.lead = w.agent("lead-thread", others[1]);
    const start = w.git("rev-parse", "HEAD");
    const plan = [change("a", { repo: site }), change("b"), change("c")];
    await w.lead.tl(["-C", w.root, "plan"], { goal: "Improve the site", changes: plan });
    const launches = calls(await w.lead.tl(["approve", "yes, go"]), "delegate_task");
    for (const [index, { tool, input }] of launches.entries()) {
      const there = w.agent("lead-thread", trees[index]);
      const worker = await there.launch({ tool, input: { ...input, isolation: undefined } });
      await pass(worker, { [`${index}.txt`]: "x\n" });
    }
    for (const { id } of plan)
      assert.equal(w.change(id).dir, join(w.env.TEAMLEAD_CACHE, "work", `${w.run().id}_${id}`));
    assert.match(await w.lead.goThroughChecks(), /FINISHED/);
    assert.equal(fs.existsSync(own), false);
    for (const tree of others) {
      assert.equal(w.gitIn(tree, "branch", "--show-current"), basename(tree));
      assert.equal(w.git("rev-parse", basename(tree)), start);
    }
    assert.equal(w.gitIn(site, "branch", "--show-current"), "main");
  });

  test("a dropped change keeps its worktrees, also when its id is used again", async (t) => {
    const w = world(t);
    const site = w.secondRepository("site");
    const plan = [change("a", { repo: site }), change("b"), change("c")];
    const { a: first, b, c } = (await begin(w, plan)).workers;
    const { dir } = w.change("a");
    await w.lead.tl(["drop", "a", "not there"]);
    await w.lead.tl(["drop", "c", "not at all"]);
    const out = await w.lead.tl("plan", { changes: [change("a")] });
    assert.match(out, /approve/);
    const { a } = await launchAll(w.lead, await w.lead.tl(["approve", "yes"]));
    for (const [name, worker] of Object.entries({ a, b })) await pass(worker, { [`${name}.txt`]: "x\n" });
    assert.match(await w.lead.goThroughChecks(), /FINISHED/);
    for (const path of [dir, first.cwd, c.cwd]) assert.ok(fs.existsSync(join(path, ".git")), path);
    for (const { cwd } of [a, b]) assert.equal(fs.existsSync(cwd), false);
  });

  test("a go that was cut off after the landing leaves the worktree to the next one", async (t) => {
    const w = world(t);
    const { a, b } = (await begin(w, [change("a"), change("b")])).workers;
    await pass(a, { "a.txt": "a\n" });
    await w.lead.goThroughChecks();
    a.wake();
    const run = w.run();
    delete run.changes[0].stays;
    fs.writeFileSync(join(w.root, ".teamlead/runs", `${run.id}.json`), JSON.stringify(run));
    await w.lead.tl("go");
    assert.equal(fs.existsSync(a.cwd), false);
    await pass(b, { "b.txt": "b\n" });
    assert.match(await w.lead.goThroughChecks(), /FINISHED/);
  });

  test("a command in a worktree that was removed says so", async (t) => {
    const w = world(t);
    const { a, b } = (await begin(w, [change("a"), change("b")])).workers;
    await pass(a, { "a.txt": "a\n" });
    // A shell that is in the folder before and after the landing.
    const script = 'echo ready; read go; "$0" "$1" finish "$2"; "$0" "$1" recover; "$0" "$1" -C "$3" status';
    const words = [process.execPath, TL, `${w.run().id}/a`, w.root];
    const session = w.start(shell(), ["-c", script, ...words], { cwd: a.cwd, env: a.shell });
    await once(session.stdout, "data");
    let said = "";
    for (const stream of [session.stdout, session.stderr]) stream.on("data", (part) => (said += part));
    await w.lead.goThroughChecks();
    session.stdin.end("go\n");
    await once(session, "close");
    if (WINDOWS) {
      // Git Bash holds its current directory open. The checkout must remain usable.
      assert.match(
        said,
        /^a is done\. .*\r?\nNo TeamLead role in this thread\. Continue normally\.\r?\nImprove the app /,
      );
      const { stays, head } = w.change("a");
      assert.equal(stays.length, 1);
      assert.ok(stays[0].startsWith(a.cwd + ", because it could not be moved (EBUSY:"), stays[0]);
      assert.match(stays[0], /, rename /);
      assert.equal(w.gitIn(a.cwd, "rev-parse", "HEAD"), head);
      assert.equal(fs.readFileSync(join(a.cwd, "a.txt"), "utf8"), "a\n");
    } else assert.match(said, /^(This folder was removed, .* end your turn\.\n){2}Improve the app /);
    assert.doesNotMatch(said, /at .*\.mjs/);
    // A worker that reads a log of TeamLead is in no folder that was removed.
    fs.mkdirSync(join(w.env.TEAMLEAD_CACHE, "jobs"), { recursive: true });
    await w.agent(b.thread, join(w.env.TEAMLEAD_CACHE, "jobs")).refuses("finish", /^This is not a Git repository/);
    if (WINDOWS) {
      // Close the second shell before landing. Only its checkout should be removed.
      w.write({ notes: "keep" }, a.cwd);
      await pass(b, { "b.txt": "b\n" });
      const other = w.start(shell(), ["-c", "echo ready; read go"], { cwd: b.cwd, env: b.shell });
      await once(other.stdout, "data");
      other.stdin.end("go\n");
      await once(other, "close");
      const out = await w.lead.goThroughChecks();
      assert.match(out, /FINISHED/);
      assert.ok(out.includes(w.change("a").stays[0]), out);
      assert.equal(fs.readFileSync(join(a.cwd, "notes"), "utf8"), "keep");
      assert.deepEqual(w.change("b").stays, []);
      assert.equal(fs.existsSync(b.cwd), false);
      assert.equal(w.landed("b.txt"), "b");
    }
  });

  test("risky files count in every version, unless the plan named them and called them harmless", async (t) => {
    const w = world(t);
    const { workers } = await begin(w, [
      change("a", { risk: "normal" }),
      change("b", { risk: "normal", files: ["src/auth"] }),
    ]);
    commit(workers.a, { "a.txt": "bad\n" });
    await submit((await hand(workers.a))[0], block());
    await submit((await hand(workers.a))[0], fixAll("F1"));
    commit(workers.a, { "src/billing/total.js": "1\n" });
    assert.equal((await hand(workers.a)).length, 2, "nobody expected billing when the plan was approved");
    commit(workers.b, { "src/auth/logo.css": "x\n" });
    assert.equal((await hand(workers.b)).length, 1, "the plan said that this is harmless");
  });

  test("a file that leaves a risky area counts like one that enters it", async (t) => {
    const w = world(t, { files: { "src/auth/verify.js": "export const verify = () => check();\n" } });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    w.gitIn(worker.cwd, "mv", "src/auth/verify.js", "src/verify.js");
    commit(worker, {});
    assert.equal((await hand(worker)).length, 2);
  });

  test("a new reviewer does not settle a finding on the code that it was found in", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "bad\n" });
    await submit((await hand(worker))[0], block());
    await hand(worker); // The judge is at work when the owner wants another model.
    const other = async (agent) => launchAll(w.lead, await w.lead.tl(["retry", "a", "--with", agent]));
    const { a: second } = await other("claudeAgent claude-opus-5-6 high");
    const [reviewer] = await hand(second);
    assert.match(reviewer.brief, /REPORTED ON THIS COMMIT[\s\S]*F1 {2}Wrong text/);
    await submit(reviewer, approval());
    const [judge] = await hand(second);
    assert.match(judge.brief, /You decide which findings are worth fixing[\s\S]*F1 {2}Wrong text/);
    await submit(judge, fixAll("F1"));
    assert.match(await second.tl("finish"), /FIX THESE FINDINGS/);
    const { a: third } = await other("codex gpt-6.3-astra high");
    assert.match(await third.tl("finish"), /FIX THESE FINDINGS/, "nothing was done about it yet");
    commit(third, { "a.txt": "good\n" });
    const [last] = await hand(third);
    assert.match(last.brief, /STILL OPEN FROM AN EARLIER REVIEW[\s\S]*F1 {2}Wrong text/);
    await submit(last, approval());
    assert.equal(w.change("a").findings[0].status, "fixed");
  });

  test("direction that arrives after the approval is carried out before the change lands", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    await submit((await hand(worker))[0], approval());
    await w.lead.tl(["retry", "a", "Also write b.txt."]);
    // T3 wakes the worker because its reviewer has ended, before the message reaches it.
    assert.match(await worker.tl("finish"), /FIX {2}Direction from the lead: Also write b\.txt\./);
    await pass(worker, { "b.txt": "b\n" });
    assert.match(await w.lead.goThroughChecks(), /FINISHED/);
    assert.equal(w.landed("b.txt"), "b");
  });

  test("what a reviewer set back before it ended is there again when new direction comes", async (t) => {
    const w = world(t);
    const { a } = (await begin(w, [change("a")])).workers;
    const before = w.gitIn(a.cwd, "rev-parse", "HEAD");
    const submitted = commit(a, { "a.txt": "a\n" });
    await hand(a);
    w.gitIn(a.dir, "reset", "-q", "--hard", before); // To see how it was. Then the reviewer ends.
    await w.lead.tl(["retry", "a", "Add a second line."]);
    assert.match(await a.tl("finish --new-reviewer"), /Add a second line\./);
    assert.equal(w.gitIn(a.dir, "rev-parse", "HEAD"), submitted);
  });

  test("direction during a review waits until it has ended, and then it is what the worker does", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    const [reviewer] = await hand(worker);
    w.write({ "a.txt": "a probe of the reviewer\n" }, worker.dir);
    const told = await w.lead.tl(["retry", "a", "Also write b.txt."]);
    assert.match(told, /^The worker of a gets this when the review that is under way has ended\./);
    assert.deepEqual(calls(told), [], "two agents in one checkout undo each other's edits");
    assert.match(await worker.tl("finish"), /The review began/);
    await submit(reviewer, approval());
    assert.match(await worker.tl("finish"), /FIX {2}Direction from the lead: Also write b\.txt\./);
    assert.equal(w.gitIn(worker.dir, "status", "--porcelain"), "", "nothing of the reviewer is left");
    await pass(worker, { "b.txt": "b\n" });
    assert.match(await w.lead.goThroughChecks(), /FINISHED/);
    assert.equal(w.landed("b.txt"), "b");
  });

  test("what the lead asked for during a review is shown to whoever reviews the next worker's version", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    await hand(worker);
    await w.lead.tl(["retry", "a", "Also write b.txt."]); // It waits for the review.
    const { a: next } = await launchAll(w.lead, await w.lead.tl("retry a --fresh"));
    assert.match(next.brief, /FIX {2}Direction from the lead: Also write b\.txt\./);
    commit(next, { "b.txt": "b\n" });
    const [reviewer] = await hand(next);
    assert.match(reviewer.brief, /- Also write b\.txt\./);
  });

  test("direction that waited for a reviewer or judge who never answered comes before a replacement", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    const ends = async (words) => {
      await w.lead.tl(["retry", "a", words]);
      const out = await worker.tl("finish --new-reviewer");
      assert.match(out, new RegExp(`FIX {2}Direction from the lead: ${words}`));
      assert.deepEqual(calls(out), [], "nobody looks at a version that changes anyway");
    };
    await hand(worker);
    await ends("Also write b");
    commit(worker, { "b.txt": "b\n" });
    await submit((await hand(worker))[0], block());
    await hand(worker);
    await ends("Also write c");
  });

  test("a branch that a dead reviewer set back is not taken for a new version", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    const first = commit(worker, { "a.txt": "a\n" });
    await submit((await hand(worker))[0], approval());
    await direct(w, "a", "Also write b.txt.");
    const second = commit(worker, { "b.txt": "b\n" });
    await hand(worker);
    w.gitIn(worker.dir, "reset", "-q", "--hard", first); // To compare the two. Then its session dies.
    const [next] = await hand(worker, "finish --new-reviewer");
    assert.equal(w.change("a").head, second);
    assert.equal(w.gitIn(worker.dir, "rev-parse", "HEAD"), second, "it looks at what was submitted");
    await submit(next, approval());
    assert.match(await worker.tl("finish"), /is done/);
    assert.match(await w.lead.goThroughChecks(), /FINISHED/);
    assert.equal(w.landed("b.txt"), "b");
  });

  test("whoever reviews a new version sees the request and everything the lead asked for since", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    await submit((await hand(worker))[0], approval());
    await direct(w, "a", "Also write b.txt.");
    await direct(w, "a", "And write c.txt.");
    commit(worker, { "c.txt": "c\n" });
    const asked =
      /WHAT WAS ASKED\nCreate the file a\.txt[\s\S]*DONE WHEN\n- a\.txt exists[\s\S]*- Also write b\.txt\.\n- And write c\.txt\./;
    const [same] = await hand(worker);
    assert.match(same.brief, asked);
    const [other] = await hand(worker, "finish --new-reviewer");
    assert.match(other.brief, asked);
  });

  for (const judge of [true, false])
    test(`a confirmed finding that is not real ends without a made-up change${judge ? "" : ", also in a project without a judge"}`, async (t) => {
      const w = world(t, { settings: judge ? {} : { judge: "none" } });
      const { a: worker } = (await begin(w, [change("a")])).workers;
      commit(worker, { "a.txt": "a\n" });
      await submit((await hand(worker))[0], block());
      if (judge) await submit((await hand(worker))[0], fixAll("F1"));
      assert.match(
        await worker.tl("finish"),
        /FIX THESE FINDINGS[\s\S]*If you cannot, change nothing for it and use "ask"/,
      );
      await worker.tl(["ask", worker.first[1], "F1 does not happen. What now?"]);
      await direct(w, "a", "I do not see F1 either.");
      const [again] = await hand(worker);
      assert.match(again.brief, /F1 {2}Wrong text/);
      assert.match(again.brief, /- I do not see F1 either\./);
      if (judge) await submit(again, { rulings: [{ id: "F1", decision: "dismiss", reason: "it does not happen" }] });
      else {
        assert.match(
          again.brief,
          /no new commit\nWhy it comes back: Direction from the lead: I do not see F1 either\./,
        );
        await submit(again, approval());
      }
      assert.equal(w.change("a").findings[0].status, "dismissed");
      assert.match(await worker.tl("finish"), /is done/);
      assert.match(await w.lead.goThroughChecks(), /FINISHED/);
    });
});
