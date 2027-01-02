// A run that is operated by an agent outside T3 Code. It can only launch a chat, write in it and read it.
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { describe, test } from "./suite.mjs";
import { calls, change, commit, free, HELD, hold, hurried, launchAll, pass, world } from "./world.mjs";

const builds = (out) => calls(out, "delegate_task").map((call) => call.input.clientRequestId.split(".")[1]);
const codeOf = (out) => out.match(/\(plan ([0-9a-f]{4}-\d+)\)/)?.[1] ?? assert.fail(`no plan code in: ${out}`);
const runFiles = (w) => {
  const dir = join(w.root, ".teamlead/runs");
  return fs.readdirSync(dir).map((name) => [name, fs.readFileSync(join(dir, name), "utf8")]);
};

/** T3 as the bot sees it. One request id starts one chat, also when it is sent again. */
function outside(w) {
  const chats = new Map();
  return {
    launch({ clientRequestId, message }) {
      if (!chats.has(clientRequestId))
        chats.set(clientRequestId, { lead: w.agent(`mcp:launch:${clientRequestId}`, w.root), messages: [message] });
      return chats.get(clientRequestId);
    },
    chats,
  };
}
const start = { clientRequestId: "grok-1", message: '$teamlead-v2\nThe owner wants: "Improve the app"' };
const VIA = ["--via", "Grok Bot"];
const BY = ["--by", "Grok Bot"];
const plan = (...changes) => ({ goal: "Improve the app", changes });
const risky = (id) => change(id, { title: `Delete old ${id}`, risk: "high" });

describe("a run that Grok Bot operates", { concurrency: 6 }, () => {
  test("it starts, follows, stops and continues one run in one chat", async (t) => {
    const w = world(t, { github: true });
    const t3 = outside(w);
    const { lead } = t3.launch(start);
    const shown = await lead.tl("plan", plan(change("a"), change("b", { after: ["a"] })));
    assert.equal(t3.launch(start).lead, lead, "a launch that is repeated finds the same chat");
    assert.equal(t3.chats.size, 1);
    const code = codeOf(shown);
    assert.ok(shown.includes(`approve --plan ${code} --via "its name" "their words"`));
    assert.match(await lead.tl("progress"), new RegExp(`Plan ${code} waits for the owner's OK: a, b\\.`));
    await lead.refuses("go", /waiting for the owner's OK/);

    const { a } = await launchAll(lead, await lead.tl(["approve", "--plan", code, ...VIA, "yes, build it"]));
    const [approved] = w.run().approvals;
    assert.deepEqual(
      [approved.words, approved.via, approved.plan, approved.by],
      ["yes, build it", "Grok Bot", code, undefined],
    );
    commit(a, { "a.txt": "a\n" });
    const during = await lead.tl("progress");
    assert.match(during, /- a: Building\..*\(last active just now\)/);
    assert.match(during, /0 of 2 changes landed\. Last TeamLead command in this run: just now\./);
    assert.match(during, /Last OK to a plan by the owner, passed on by Grok Bot: "yes, build it"/);

    await lead.tl(["stop", "the owner wants to look first"]);
    assert.match(
      await lead.tl("progress"),
      /: stopped\n[\s\S]*Stopped: the owner wants to look first\. TeamLead starts and lands nothing/,
    );
    await lead.refuses(["approve", "--plan", code, ...VIA, "yes"], /The run is stopped/);
    await lead.tl(["continue", 'Through Grok Bot: "go on"']);
    await pass(a);
    const { b } = await lead.goAndLaunch();
    assert.match(
      await lead.tl("progress"),
      /- a: Landed\. https:\/\/github\.com\/acme\/app\/pull\/1\n[\s\S]*1 of 2 changes landed/,
    );
    await pass(b, { "b.txt": "b\n" });
    assert.match(await lead.goToResult(), /FINISHED/);
    const end = await lead.tl("progress");
    assert.match(end, /2 of 2 changes landed/);
    assert.match(end, /Change b: landed https:\/\/github\.com\/acme\/app\/pull\/2/, "the links stay after the end");
  });

  test("asking how it stands changes nothing and starts nothing", async (t) => {
    const w = world(t);
    const { lead } = outside(w).launch(start);
    await lead.refuses("progress", /There are no runs here/);
    assert.match(await lead.tl("recover"), /No TeamLead role/);
    await lead.tl("plan", plan(change("a")));
    await lead.tl(["approve", "yes"]); // Its worker is not launched yet, so go would offer that call again.
    const before = runFiles(w);
    const out = await lead.tl("progress");
    assert.deepEqual(calls(out), []);
    assert.match(out, /- a: Starting/);
    assert.match(await w.agent("another-chat", w.root).tl(["progress", w.run().id]), /- a: Starting/);
    assert.deepEqual(runFiles(w), before);
    assert.match(
      await lead.tl("recover"),
      /asks how the run stands, answer with what node ['"].*?tl\.mjs['"] progress prints/,
    );
  });

  test("progress names who has to act", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { lead } = outside(w).launch(start);
    const { a, b } = await launchAll(
      lead,
      (await lead.tl("plan", plan(change("a"), change("b"))), await lead.tl(["approve", "yes"])),
    );
    await pass(a, { "a.txt": "a\n" });
    await lead.goToResult();
    await b.tl(["ask", b.first[1], "Which color?"]);
    const out = await lead.tl("progress");
    assert.match(out, /- b: Needs the lead\. .*Which color\?/);
    assert.match(out, /Waiting for the owner: a\.\nWaiting for the lead: b\.\nOpen pull requests: https:\S+\/pull\/1/);
  });

  test("an OK that is late, sent twice or names no plan approves nothing", async (t) => {
    const w = world(t);
    const { lead } = outside(w).launch(start);
    const pass = (code, ...words) => ["approve", "--plan", code, ...VIA, ...words];
    const first = codeOf(await lead.tl("plan", plan(change("a"))));
    const second = codeOf(await lead.tl("plan", plan(change("a"), change("b"))));
    assert.notEqual(first, second);
    await lead.refuses(pass(first, "yes"), new RegExp(`about plan ${first}, and plan ${second} waits now`));
    await lead.refuses(["approve", ...VIA, "yes"], /Name the plan that this is about/);
    await lead.refuses(["approve", "yes", "--plan", second, "--via"], /Name the agent after --via/);
    await lead.refuses(pass(second), /Quote what the owner said/);
    await lead.refuses(["approve", "--plan", second, ...VIA, ...BY, "yes"], /Use --via when .* or --by when/);
    assert.deepEqual([w.run().phase, w.run().approvals], ["draft", []]);

    const answers = await Promise.all([1, 2].map(() => lead.try(pass(second, "yes"))));
    assert.equal(answers.filter((answer) => answer.ok).length, 1);
    assert.match(answers.find((answer) => !answer.ok).out, /was approved already, so this changes nothing/);
    assert.equal(w.run().approvals.length, 1);

    // The same risky change, planned again after the owner's OK to it, is a new question.
    const third = codeOf(await lead.tl("plan", { changes: [risky("users")] }));
    await lead.refuses(pass(second, "yes"), /was approved already/);
    await lead.tl(pass(third, "yes, delete them"));
    await lead.tl(["drop", "users", "the owner said no after all"]);
    const fourth = codeOf(await lead.tl("plan", { changes: [risky("users")] }));
    await lead.refuses(pass(third, "yes, delete them"), /was approved already/);
    assert.equal(w.change("users").state, "planned");
    assert.match(
      await lead.tl("status"),
      new RegExp(`\\(plan ${fourth}\\)`),
      "a lead that lost its place finds the code",
    );
  });

  test("another place of landing needs its own OK, also when it was offered before", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { lead } = outside(w).launch(start);
    await lead.tl("plan", plan(change("a")));
    await lead.tl(["approve", "yes"]);
    const offered = codeOf(await lead.tl("plan", { land: "push" }));
    await lead.tl("plan", { land: "ask" });
    await lead.refuses(["approve", "--plan", offered, ...VIA, "yes"], /No plan waits for an OK/);
    const again = codeOf(await lead.tl("plan", { land: "push" }));
    await lead.refuses(["approve", "--plan", offered, ...VIA, "yes"], new RegExp(`plan ${again} waits now`));
    assert.equal(w.run().agreed[w.root].land, "ask");
  });

  test("the bot decides only on the plan that the owner left to it", async (t) => {
    const w = world(t);
    const { lead } = outside(w).launch(start);
    const first = codeOf(await lead.tl("plan", plan(change("a"))));
    const own = (code) => ["approve", "--plan", code, ...BY, "I approve it"];
    await lead.refuses(own(first), /did not let Grok Bot decide .* its own yes does not count/);
    await lead.refuses(["allow", "Grok Bot", "--plan", first], /Quote what the owner said/);
    await lead.refuses(
      ["allow", "Grok Bot", "--plan", first, ...BY, "I may"],
      /Only the owner can let an agent decide/,
    );
    assert.match(
      await lead.tl(["allow", "Grok Bot", "--plan", first, ...VIA, "let Grok decide on this"]),
      /Nothing is approved yet/,
    );
    assert.equal(w.run().phase, "draft");
    await lead.refuses(["approve", "--plan", first, "--by", "Other Bot", "yes"], /did not let Other Bot decide/);

    const second = codeOf(await lead.tl("plan", plan(change("a"), change("b"))));
    await lead.refuses(own(first), new RegExp(`plan ${second} waits now`));
    await lead.refuses(own(second), /did not let Grok Bot decide/);
    await lead.refuses(["allow", "Grok Bot", "--plan", first, "yes"], new RegExp(`plan ${second} waits now`));
    await lead.tl(["allow", "Grok Bot", "--plan", second, ...VIA, "this one too"]);
    assert.deepEqual(builds(await lead.tl(own(second))), ["a", "b"]);
    const [{ by, via, words, allowed }] = w.run().approvals;
    assert.deepEqual([by, via, words], ["Grok Bot", undefined, "I approve it"]);
    assert.deepEqual([allowed.words, allowed.via], ["this one too", "Grok Bot"]);
    assert.match(
      await lead.tl("progress"),
      /Last OK to a plan by Grok Bot, which the owner let decide.*\("this one too"\): "I approve it"/,
    );

    const third = codeOf(await lead.tl("plan", { changes: [risky("users")] }));
    await lead.refuses(own(third), /did not let Grok Bot decide/);
    await lead.refuses(["continue", ...BY, "go on"], /continue takes no --plan, --via or --by/);
  });

  test("changing what still waits leaves the work that goes on alone", async (t) => {
    const w = world(t, { files: HELD });
    const { lead } = outside(w).launch(start);
    await lead.tl("plan", plan(change("a")));
    const { a } = await launchAll(lead, await lead.tl(["approve", "yes"]));
    const before = w.change("a");
    const first = codeOf(await lead.tl("plan", { changes: [risky("users")] }));
    const edited = { ...risky("users"), title: "Delete only test users" };
    const second = codeOf(await lead.tl("plan", { changes: [edited] }));
    assert.notEqual(first, second);
    assert.equal(
      codeOf(await lead.tl("plan", { changes: [change("b")] })),
      second,
      "work that needs no OK does not make the owner's answer stale",
    );
    assert.deepEqual(w.change("a"), before);
    assert.equal(w.run().phase, "active");
    await pass(a, { "a.txt": "a\n" });
    hold(w);
    const pending = await hurried(lead).tl("go");
    free(w);
    assert.match(pending, /Checking a together with the current main .*go again to continue/);
    assert.deepEqual(builds(pending), ["b"]);
    await assert.rejects(lead.goToResult({ out: pending }), /NEEDS YOU/);
    const out = await lead.goToResult({ out: pending, workers: {}, waitingForOK: "users" });
    assert.match(out, /LANDED {2}a/);
    assert.deepEqual(builds(out), ["b"]);
    assert.equal(w.change("b").state, "building");
    assert.deepEqual(builds(await lead.tl(["approve", "--plan", second, ...VIA, "only those"])), ["users"]);
  });

  test("a plan that waits gets a new code when something else than tl plan changes it", async (t) => {
    const w = world(t);
    const { lead } = outside(w).launch(start);
    const purge = change("purge", { risk: "high", after: ["backup"] });
    const first = codeOf(await lead.tl("plan", plan(change("backup"), purge)));
    await lead.tl(["allow", "Grok Bot", "--plan", first, "Grok Bot can decide on this exact plan"]);
    await lead.tl(["drop", "backup", "later"]);
    const second = codeOf(await lead.tl("status"));
    for (const how of [VIA, BY])
      await lead.refuses(["approve", "--plan", first, ...how, "yes"], new RegExp(`plan ${second} waits now`));
    await lead.refuses(["approve", "--plan", second, ...BY, "yes"], /did not let Grok Bot decide/);
    assert.equal(w.run().phase, "draft");
    assert.deepEqual(builds(await lead.tl(["approve", "--plan", second, ...VIA, "yes, without it"])), ["purge"]);
  });

  test("what an addition builds on belongs to its code, also when that part needs no OK", async (t) => {
    const w = world(t, { settings: { parallel: "1" } });
    const { lead } = outside(w).launch(start);
    await lead.tl("plan", plan(change("a"), change("backup")));
    await lead.tl(["approve", "yes"]);
    const first = codeOf(await lead.tl("plan", { changes: [change("purge", { risk: "high", after: ["backup"] })] }));
    await lead.tl("plan", { changes: [change("backup", { title: "Back up only the newest" })] });
    const second = codeOf(await lead.tl("status"));
    await lead.refuses(["approve", "--plan", first, ...VIA, "yes"], new RegExp(`plan ${second} waits now`));
    await lead.tl(["drop", "backup", "later"]);
    const third = codeOf(await lead.tl("status"));
    await lead.refuses(["approve", "--plan", second, ...VIA, "yes"], new RegExp(`plan ${third} waits now`));
  });

  test("a pending move that turns out to be high risk needs a new answer", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { lead } = outside(w).launch(start);
    await lead.tl("plan", plan(change("a")));
    const { a } = await launchAll(lead, await lead.tl(["approve", "yes"]));
    const first = codeOf(await lead.tl("plan", { land: "push" }));
    await lead.tl(["allow", "Grok Bot", "--plan", first, "Grok Bot can decide on this exact plan"]);
    commit(a, { "a.txt": "a\n" });
    await a.tl("finish");
    assert.equal(codeOf(await lead.tl("status")), first, "ordinary progress leaves the question as it was");
    await pass(a, { "src/auth/login.ts": "// theme\n" });
    const shown = await lead.tl("status");
    assert.match(shown, /Higher risk/);
    for (const how of [VIA, BY])
      await lead.refuses(["approve", "--plan", first, ...how, "yes"], new RegExp(`plan ${codeOf(shown)} waits now`));
    assert.throws(() => w.landed("a.txt", "origin/main"));
  });

  test("new direction for what waits needs a new answer, and waking its worker does not", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { lead } = outside(w).launch(start);
    await lead.tl("plan", plan(change("a")));
    await launchAll(lead, await lead.tl(["approve", "yes"]));
    const first = codeOf(await lead.tl("plan", { land: "push" }));
    await lead.tl(["allow", "Grok Bot", "--plan", first, "Grok Bot can decide on this exact plan"]);
    await lead.tl(["retry", "a"]);
    assert.equal(codeOf(await lead.tl("status")), first);
    await lead.tl(["retry", "a", "Put all records into it, not only the newest."]);
    const second = codeOf(await lead.tl("status"));
    for (const how of [VIA, BY])
      await lead.refuses(["approve", "--plan", first, ...how, "yes"], new RegExp(`plan ${second} waits now`));
    assert.equal(w.run().agreed[w.root].land, "ask");
  });

  test("whatever changes in the work that an addition builds on, its code changes as well", async (t) => {
    const w = world(t);
    const { lead } = outside(w).launch(start);
    await lead.tl("plan", plan(change("export"), change("backup", { after: ["export"] })));
    const first = await launchAll(lead, await lead.tl(["approve", "yes"]));
    let code = codeOf(await lead.tl("plan", { changes: [change("purge", { risk: "high", after: ["backup"] })] }));
    const same = async () => assert.equal(codeOf(await lead.tl("status")), code);
    const renewed = async () => {
      const old = code;
      code = codeOf(await lead.tl("status"));
      await lead.refuses(["approve", "--plan", old, ...VIA, "yes"], new RegExp(`plan ${code} waits now`));
    };
    await lead.tl(["retry", "export"]);
    await same();
    await lead.tl(["retry", "export", "Leave out the invoices."]); // Two steps before the purge.
    await renewed();
    await first.export.tl(first.export.first); // It reads the new direction.
    await pass(first.export, { "export.txt": "x\n" });
    const started = await lead.goAndLaunch({ waitingForOK: "purge" });
    assert.deepEqual(Object.keys(started), ["backup"]);
    const { backup } = started;
    await same(); // It landed, as it was planned.
    await lead.tl(["retry", "backup", "Keep only the newest one."]);
    await renewed();
    await backup.tl(backup.first);
    await pass(backup, { "src/auth/backup.txt": "b\n" }); // Its files turn out to be risky.
    await renewed();
    assert.equal(w.change("purge").state, "planned");
  });

  test("an answer from before a stop starts nothing after it", async (t) => {
    const w = world(t);
    const { lead } = outside(w).launch(start);
    const first = codeOf(await lead.tl("plan", plan(change("a"))));
    await lead.tl(["allow", "Grok Bot", "--plan", first, "Grok Bot can decide on this exact plan"]);
    assert.match(await lead.tl(["stop", "the owner says stop"]), /Nothing has started yet/);
    const late = async (code) => {
      for (const how of [VIA, BY]) await lead.refuses(["approve", "--plan", code, ...how, "yes"], /waits now/);
    };
    await late(first);
    const second = codeOf(await lead.tl("status"));
    await launchAll(lead, await lead.tl(["approve", "--plan", second, ...VIA, "yes, start after all"]));

    const third = codeOf(await lead.tl("plan", { changes: [risky("users")] }));
    await lead.tl(["allow", "Grok Bot", "--plan", third, "this one too"]);
    await lead.tl(["stop", "the owner says stop"]);
    await lead.refuses(["allow", "Grok Bot", "--plan", codeOf(await lead.tl("status")), "yes"], /The run is stopped/);
    await lead.tl(["continue", "go on"]);
    await late(third);
    assert.equal(w.change("users").state, "planned");
  });

  test("a lead that finds its role again does what the message asks before it goes on", async (t) => {
    const w = world(t);
    const { lead } = outside(w).launch(start);
    await lead.tl("plan", plan(change("a")));
    const { a } = await launchAll(lead, await lead.tl(["approve", "yes"]));
    await pass(a, { "a.txt": "a\n" }); // It is ready, so go would land it.
    const told = await lead.tl("recover");
    const at = (pattern) => (assert.match(told, pattern), told.search(pattern));
    const go = at(/woke you, run node ['"].*?tl\.mjs['"] go now/);
    for (const first of [
      /says to stop the run, run node ['"].*?tl\.mjs['"] stop "their words" and not go/,
      /asks how the run stands/,
      /only about a draft or a text, leave the run alone/,
    ])
      assert.ok(at(first) < go, `${first} comes after go`);
    await lead.tl(["stop", "the owner says stop"]);
    assert.throws(() => w.landed("a.txt"));
    await lead.tl(["continue", "go on"]);
    assert.equal(w.landed("a.txt"), "a");
  });

  test("progress of a stopped run tells an OK from going on, and what GitHub can still do", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { lead } = outside(w).launch(start);
    const code = codeOf(await lead.tl("plan", plan(change("a"), change("b"))));
    const { a } = await launchAll(lead, await lead.tl(["approve", "--plan", code, ...VIA, "yes, build it"]));
    await pass(a, { "a.txt": "a\n" });
    await lead.goToResult();
    await lead.tl(["stop", "lunch"]);
    const stopped = await lead.tl("progress");
    assert.match(stopped, /Open pull requests: \S+\/pull\/1\. GitHub can still merge one/);
    assert.doesNotMatch(stopped, /Waiting for the owner/);
    await lead.tl(["continue", "go on"]);
    assert.match(await lead.tl("progress"), /Last OK to a plan by the owner, passed on by Grok Bot: "yes, build it"/);
  });

  test("a plan that an earlier version saved can be approved both ways", async (t) => {
    const w = world(t);
    const { lead } = outside(w).launch(start);
    await lead.tl("plan", plan(change("a")));
    const run = w.run();
    delete run.revision;
    fs.writeFileSync(join(w.root, ".teamlead/runs", `${run.id}.json`), JSON.stringify(run));
    const code = codeOf(await lead.tl("status"));
    await lead.refuses(["approve", ...VIA, "yes"], /Name the plan that this is about/);
    assert.deepEqual(builds(await lead.tl(["approve", "--plan", code, ...VIA, "yes"])), ["a"]);
  });

  test("the owner can still answer in the chat, and a project can still approve by itself", async (t) => {
    const w = world(t);
    const { lead } = outside(w).launch(start);
    const code = codeOf(await lead.tl("plan", plan(change("a"))));
    await lead.tl(["approve", "yes, go"]);
    const [{ words, phase, plan: about, via, by }] = w.run().approvals;
    assert.deepEqual([words, phase, about, via, by], ["yes, go", "draft", code, undefined, undefined]);
    assert.match(await lead.tl("progress"), /Last OK to a plan by the owner: "yes, go"/);

    const auto = world(t, { settings: { approve: "auto" } });
    await auto.lead.tl("plan", plan(change("a")));
    assert.match(await auto.lead.tl("progress"), /Last OK to a plan by the project's settings/);
  });
});
