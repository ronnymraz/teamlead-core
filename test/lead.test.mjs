import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { describe, test } from "./suite.mjs";
import { WINDOWS } from "./tools.mjs";
import {
  afterLandingJob,
  approval,
  begin,
  block,
  calls,
  change,
  commit,
  direct,
  fixAll,
  free,
  hand,
  HELD,
  hold,
  hurried,
  jobs,
  landedIds,
  landingWait,
  launchAll,
  pass,
  submit,
  TL,
  word,
  until,
  words,
  world,
} from "./world.mjs";

const launches = (out) => calls(out, "delegate_task");
const idOf = (call) => call.input.clientRequestId;
const ids = (out) =>
  calls(out, "delegate_task").map((call) => call.input.clientRequestId.split(".").slice(1).join("."));
/** Edits the stored run the way passing time would. */
function edit(w, fn) {
  const run = w.run();
  fn(run);
  fs.writeFileSync(join(w.root, ".teamlead/runs", run.id + ".json"), JSON.stringify(run));
}
const earlier = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

describe("leading a run", { concurrency: 6 }, () => {
  test("a plan with mistakes lists all of them and saves nothing", async (t) => {
    const w = world(t);
    await w.lead.refuses("plan", /not valid JSON/, "{");
    const bad = {
      changes: [
        { ...change("A b"), colour: "red" },
        { ...change("b"), do: "short", accept: [], after: ["zzz"] },
        change("b"),
      ],
    };
    const out = await w.lead.refuses("plan", /goal is missing/, bad);
    for (const part of [
      /unknown fields colour/,
      /id needs lowercase/,
      /do needs 20/,
      /accept needs/,
      /after names "zzz"/,
      /id is used twice/,
    ])
      assert.match(out, part);
    await w.lead.refuses("plan", /wait for each other: a, b/, {
      goal: "x",
      changes: [change("a", { after: ["b"] }), change("b", { after: ["a"] })],
    });
    await w.lead.refuses("go", /no open run/);
    assert.match(await w.lead.tl("status"), /No open run/);
  });

  test("nothing starts before the owner's OK, and a plan can be sent again until then", async (t) => {
    const w = world(t);
    await w.lead.tl("plan", { goal: "First idea", changes: [change("a")] });
    await w.lead.refuses("go", /waiting for the owner's OK/);
    await w.lead.refuses("approve", /Quote what the owner said/);
    const again = await w.lead.tl("plan", {
      goal: "Better idea",
      changes: [change("b"), change("c", { files: ["src/x"] }), change("d", { files: ["src/x/y.js"] })],
    });
    assert.match(again, /Better idea/);
    assert.match(again, /For you: c and d both list/);
    assert.deepEqual(ids(await w.lead.tl(["approve", "ok"])), ["b.build.1", "c.build.1", "d.build.1"]);
    assert.equal(w.run().approvals[0].words, "ok");
  });

  test("changes can be added to a run, and ones that have not started can be replaced", async (t) => {
    const w = world(t, { settings: { parallel: "1" } });
    const { out, workers } = await begin(w, [change("a"), change("b")]);
    assert.deepEqual(ids(out), ["a.build.1"], "one at a time");
    await w.lead.refuses("plan", /a has already started/, { changes: [change("a")] });
    const added = await w.lead.tl("plan", { changes: [change("b", { title: "Better b" }), change("c")] });
    assert.match(added, /\| b \| Better b/);
    assert.doesNotMatch(added, /\| a \|/);
    assert.match(added, /goes beyond .* that the owner approved, drop it now, ask them, and plan it again/);
    await pass(workers.a, { "a.txt": "a\n" });
    assert.deepEqual(ids(await w.lead.tl("go")), ["b.build.1"]);
    assert.equal(w.change("b").title, "Better b");
  });

  test("a project can approve plans by itself", async (t) => {
    const w = world(t, { settings: { approve: "auto" } });
    assert.match(
      await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] }),
      /approves plans automatically/,
    );
    assert.deepEqual(ids(await w.lead.tl("go")), ["a.build.1"]);
  });

  test("a worker that went quiet is pointed out", async (t) => {
    const w = world(t);
    await begin(w, [change("a")]);
    edit(w, ({ changes: [only] }) => {
      only.seenAt = earlier(45);
      only.log = only.log.map(([, event]) => [earlier(45), event]);
    });
    assert.match(await w.lead.tl("go"), /Nothing was heard from a for a while/);
  });

  test("dropping a change ends its worker and frees what waited for it", async (t) => {
    const w = world(t);
    const { workers } = await begin(w, [change("a"), change("b", { after: ["a"] })]);
    const out = await w.lead.tl(["drop", "a", "not needed"]);
    assert.equal(
      calls(out.replace("Make this call: ", ""), "task_cancel")[0].input.taskId,
      workers.a.thread.replace("thread:", "node:"),
    );
    assert.match(out, /b was planned after it and will go on without it/);
    await workers.a
      .refuses(["finish", w.run().id + "/a"], /lead has a now|nothing to do|Dropped/i)
      .catch(async () =>
        assert.match(await workers.a.tl(["finish", w.run().id + "/a"]), /The lead has a now \(not needed\)/),
      );
    const { b } = await launchAll(w.lead, await w.lead.tl("go"));
    await pass(b, { "b.txt": "b\n" });
    assert.match(await w.lead.goToResult(), /FINISHED/);
    assert.deepEqual(
      [workers.a, b].map(({ cwd }) => fs.existsSync(cwd)),
      [true, false],
    );
  });

  test("a dropped change can be planned again and starts from nothing", async (t) => {
    const w = world(t);
    const { workers } = await begin(w, [change("a"), change("b")]);
    commit(workers.a, { "a.txt": "wrong\n" });
    await w.lead.tl(["drop", "a", "wrong idea"]);
    await w.lead.tl("plan", { changes: [change("a", { title: "Another a" })] });
    const out = await w.lead.tl("go");
    assert.deepEqual(ids(out), ["a.build.2"]);
    const { a } = await launchAll(w.lead, out);
    await workers.a.refuses(["finish", a.first[1]], /Another worker has a/);
    assert.equal(fs.existsSync(join(a.cwd, "a.txt")), false);
    await pass(a, { "a.txt": "right\n" });
    assert.match(await w.lead.goToResult(), /LANDED {2}a/);
    assert.equal(w.landed("a.txt"), "right");
  });

  test("a stopped run starts nothing until the owner continues it", async (t) => {
    const w = world(t);
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.b, { "b.txt": "b\n" });
    const out = await w.lead.tl(["stop", "lunch"]);
    assert.equal(calls(out, "task_cancel").length, 1);
    await w.lead.refuses("go", /The run is stopped/);
    await workers.a.refuses("finish", /The owner stopped this run/);
    const more = await w.lead.tl(["continue", "go on"]);
    assert.match(more, /LANDED {2}b/);
    await w.lead.send(calls(more, "t3_thread_send")[0]);
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.goToResult(), /FINISHED/);
  });

  test("another thread can take the run over and new workers continue from the commits", async (t) => {
    const w = world(t);
    const { workers } = await begin(w, [change("a"), change("b")]);
    const head = commit(workers.a, { "a.txt": "half\n" });
    commit(workers.b, { "b.txt": "b\n" });
    const [old] = await Promise.all(
      calls(await workers.b.tl("finish"), "delegate_task").map((call) => workers.b.launch(call)),
    );
    const next = w.agent("lead-two", w.root);
    await next.refuses("go", /led from another T3 thread[\s\S]*take/);
    const out = await next.tl("take");
    assert.deepEqual(ids(out), ["a.build.2", "b.build.2"]);
    await workers.a.refuses(["finish", w.run().id + "/a"], /Another worker has a/);
    await old.refuses(["verdict", w.run().id + "/b"], /not yours/, approval());
    const again = await launchAll(next, out);
    assert.match(again.a.brief, /An earlier attempt left commits here/);
    assert.equal(w.gitIn(again.a.cwd, "rev-parse", "HEAD"), head);
    await pass(again.a, { "a.txt": "whole\n" });
    await pass(again.b, { "b.txt": "b2\n" });
    await w.lead.refuses("go", /led from another T3 thread/);
    assert.match(await next.goToResult(), /FINISHED/);
  });

  test("taking a run over replaces launches that nobody had answered", async (t) => {
    const w = world(t);
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
    const [old] = calls(await w.lead.tl(["approve", "ok"]), "delegate_task");
    const next = w.agent("lead-two", w.root);
    const [fresh] = calls(await next.tl("take"), "delegate_task");
    await assert.rejects(w.lead.launch(old), /Another worker has a/);
    const worker = await next.launch(fresh);
    await pass(worker, { "a.txt": "a\n" });
    assert.match(await next.tl("take"), /You already lead/);
  });

  test("a new worker on another model continues, and its new reviewer confirms what was open", async (t) => {
    const w = world(t);
    const { workers } = await begin(w, [change("a")]);
    commit(workers.a, { "a.txt": "bad\n" });
    const [reviewer] = await Promise.all(
      calls(await workers.a.tl("finish"), "delegate_task").map((call) => workers.a.launch(call)),
    );
    await submit(reviewer, block());
    const [judging] = calls(await workers.a.tl("finish"), "delegate_task");
    await submit(await workers.a.launch(judging), {
      rulings: [{ id: "F1", decision: "fix", reason: "seen", outcome: "good" }],
    });
    const [launch] = calls(
      await w.lead.tl(["retry", "a", "Start from the text.", "--with", "claudeAgent claude-opus-5-6 high"]),
      "delegate_task",
    );
    assert.equal(launch.input.target.providerInstanceId, "claudeAgent");
    const worker = await w.lead.launch(launch);
    assert.match(worker.brief, /Start from the text/);
    commit(worker, { "a.txt": "good\n" });
    const [next] = calls(await worker.tl("finish"), "delegate_task");
    assert.equal(next.input.target.model, "gemini-4-neon", "another maker than the new builder");
    const fresh = await worker.launch(next);
    assert.match(fresh.brief, /STILL OPEN FROM AN EARLIER REVIEW\nF1 {2}Wrong text/);
    await submit(fresh, approval());
    await worker.tl("finish");
    assert.equal(w.change("a").findings[0].status, "fixed");
    assert.match(await w.lead.goToResult(), /FINISHED/);
  });

  test("nothing is built on a base branch that already fails its checks", async (t) => {
    const w = world(t, { files: { "check.sh": 'test -e "$TEAMLEAD_MAIN/../database"\n' } });
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
    await until("the base branch is checked", () => jobs(w).some((job) => job.failures === 2));
    const out = await w.lead.tl(["approve", "ok"]);
    assert.match(out, /checks already fail on main[\s\S]*repair this machine/);
    assert.deepEqual(ids(out), []);
    assert.match(await w.lead.tl("go"), /checks already fail on main/, "asking again checks again");
    fs.writeFileSync(join(w.dir, "database"), "");
    assert.deepEqual(ids(await w.lead.tl("go")), ["a.build.1"]);
  });

  test("a change that repairs the base branch can start on it", async (t) => {
    const w = world(t, { files: { broken: "" } });
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
    await until("the base branch is checked", () => jobs(w).some((job) => job.failures === 2));
    assert.deepEqual(ids(await w.lead.tl(["approve", "ok"])), []);
    const { a } = await launchAll(w.lead, await w.lead.tl("go --anyway"));
    w.gitIn(a.cwd, "rm", "-q", "broken");
    await pass(a, { "a.txt": "a\n" });
    assert.match(await w.lead.goToResult(), /FINISHED/);
  });

  test("a run can include a change in another repository", async (t) => {
    const w = world(t);
    const other = w.secondRepository("site");
    const { workers } = await begin(w, [change("a"), change("b", { repo: other, after: ["a"] })]);
    await pass(workers.a, { "a.txt": "a\n" });
    const { b } = await w.lead.goAndLaunch();
    commit(b, { "b.txt": "b\n" });
    assert.match(b.brief, /finish \S+\/b/);
    const finish = words(b.brief.match(/(-C ['"].*['"] finish \S+)/)[1]);
    const [call] = calls(await b.tl(finish), "delegate_task");
    const reviewer = await b.launch(call);
    w.write({ "probe.txt": "x\n" }, b.dir);
    await submit(reviewer, approval());
    assert.equal(w.gitIn(b.dir, "status", "--porcelain"), "", "what the reviewer left behind is removed");
    await b.tl(finish);
    assert.match(await w.lead.goToResult(), /FINISHED/);
    assert.equal(w.gitIn(other, "show", "main:b.txt"), "b");
    assert.equal(w.git("status", "--porcelain"), "");
  });

  test("a command that names its project works from a folder that T3 has removed", (t) => {
    const w = world(t);
    const leave = WINDOWS ? "true" : 'rmdir "$PWD"'; // Windows does not remove a folder that somebody is in.
    const status = `cd "$(mktemp -d)" && ${leave} && ${[process.execPath, TL, "-C", w.root, "status"].map(word).join(" ")}`;
    assert.match(w.lead.exec("sh", ["-c", status]), /No open run/);
  });

  test("settings are checked before they are kept", async (t) => {
    const w = world(t);
    assert.match(await w.lead.tl("config"), /check +sh check\.sh\n/);
    await w.lead.refuses("config nonsense 1", /There is no setting/);
    await w.lead.refuses("config land sideways", /must be one of/);
    await w.lead.refuses("config land pr", /land is pr, but this repository has no remote/);
    assert.match(await w.lead.tl("config land"), /not set/);
    await w.lead.tl("config parallel 3");
    assert.match(await w.lead.tl("config parallel"), /^3$/);
    await w.lead.tl("config parallel default");
    await w.lead.tl("config parallel 5 --global");
    assert.match(await w.lead.tl("config"), /parallel +5\n/);
  });

  for (const name of ["reviewer", "judge"])
    test(`a plan can be read and carried out after ${name} was set to none`, async (t) => {
      const w = world(t);
      await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
      const said = await w.lead.tl(`config ${name} none`);
      if (name === "reviewer") assert.match(said, /keeps the agents in its table\. Send it again/);
      assert.doesNotMatch(await w.lead.tl("status"), name === "reviewer" ? /is also reviewed by/ : /are judged by/);
      const { a } = await launchAll(w.lead, await w.lead.tl(["approve", "ok"]));
      commit(a, { "src/auth/login.txt": "a\n" }); // A risky file that the plan did not expect.
      const [first, second] = await hand(a);
      assert.equal(Boolean(second), name === "judge");
      await submit(first, block());
      if (second) await submit(second, approval());
      assert.match(await a.tl("finish"), second ? /FIX THESE FINDINGS/ : /judge first decides/);
    });

  test("a launch or message is offered until its agent has answered it", async (t) => {
    const w = world(t);
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
    const lost = calls(await w.lead.tl(["approve", "ok"])); // T3 stops before the lead makes this call.
    const again = await w.lead.tl("go");
    assert.deepEqual(calls(again), lost, "the same request id, so T3 does not start a second one");
    const retry = again.match(/a was launched .*no worker has started.* (retry a)$/m)[1];
    const [next] = launches(await w.lead.tl(retry));
    assert.notEqual(idOf(next), idOf(lost[0]), "T3 repeats its old answer for a used request id");
    const a = await w.lead.launch(next);
    assert.deepEqual(calls(await w.lead.tl("go")), [], "not once its worker has started");
    const message = calls(await w.lead.tl(["retry", "a", "Use two lines."]));
    const offer = await w.lead.tl("go");
    assert.deepEqual(calls(offer), message);
    assert.match(offer, /a has not (run|answered).*retry a$/m);
    await w.lead.send(message[0]);
    assert.deepEqual(calls(await w.lead.tl("go")), []);
    await pass(a, { "a.txt": "a\n" });
    assert.match(await w.lead.goToResult(), /FINISHED/);
  });

  test("go tells a lead that builds a change itself how to continue it", async (t) => {
    const w = world(t);
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a", { build: "lead" })] });
    const args = (await w.lead.tl(["approve", "ok"])).match(
      /Build a yourself: node ['"].*tl\.mjs['"] (start \S+ \d)/,
    )[1];
    assert.match(await w.lead.tl("go"), /start \S+\/a/, "before it started");
    await w.lead.tl(args);
    // After a restart the recovery hook says: run go and follow it.
    assert.match(await w.lead.tl("recover"), /run .* go now and follow it/);
    assert.match(await w.lead.tl("go"), /start \S+\/a/, "while it builds");
  });

  test("a worker that met a stopped run is launched again after the run continues", async (t) => {
    const w = world(t);
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
    const [first] = launches(await w.lead.tl(["approve", "ok"]));
    await w.lead.tl(["stop", "wait"]);
    await assert.rejects(w.lead.launch(first), /stopped this run/);
    const [next] = launches(await w.lead.tl(["continue", "go on"]));
    assert.ok(next, "nothing is launched");
    assert.notEqual(idOf(next), idOf(first));
  });

  test("dropping the middle of a chain keeps the order of the rest", async (t) => {
    const w = world(t);
    const { workers } = await begin(w, [change("a"), change("b", { after: ["a"] }), change("c", { after: ["b"] })]);
    await w.lead.tl(["drop", "b", "not needed"]);
    assert.deepEqual(launches(await w.lead.tl("go")), [], "c would start without the work of a");
    await pass(workers.a, { "a.txt": "a\n" });
    const { c } = await w.lead.goAndLaunch();
    assert.equal(w.gitIn(c.cwd, "show", "HEAD:a.txt"), "a");
  });

  test("after take, a change that was stuck goes to a worker that wakes the new lead", async (t) => {
    const w = world(t);
    const { a } = (await begin(w, [change("a")])).workers;
    commit(a, { "a.txt": "half\n" });
    await a.tl(["ask", a.first[1], "Which colour?"]);
    const next = w.agent("lead-two", w.root);
    assert.match(await next.tl("take"), /a: Which colour/);
    const out = await next.tl(["retry", "a", "Green."]);
    assert.deepEqual(calls(out, "t3_thread_send"), [], "the old worker's end wakes the old lead, not this one");
    const worker = await next.launch(launches(out)[0]);
    await pass(worker, { "a.txt": "green\n" });
    assert.match(await next.goToResult(), /FINISHED/);
  });

  test("after take, a passed change that comes back goes to a worker that wakes the new lead", async (t) => {
    const w = world(t);
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "base.txt": "from a\n" });
    await pass(workers.b, { "base.txt": "from b\n" });
    const next = w.agent("lead-two", w.root);
    const started = {};
    const out = await next.goToResult({ out: await next.tl("take"), workers: started });
    assert.match(out, /LANDED {2}a/);
    assert.deepEqual(calls(out, "t3_thread_send"), [], "the old worker's end wakes the old lead, not this one");
    assert.deepEqual(ids(out), ["b.build.2"]);
    const { b } = started;
    assert.match(b.brief, /It conflicts with[\s\S]*git merge \w+/, "the new worker learns why it came back");
  });

  test("after take, a passed change of the old lead that comes back is built by the new one", async (t) => {
    const w = world(t);
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a", { build: "lead" })] });
    const own = /Build a yourself: node ['"].*tl\.mjs['"] (start \S+ \d)/;
    const [, start] = (await w.lead.tl(["approve", "ok"])).match(own);
    w.lead.brief = await w.lead.tl(start);
    commit(w.lead, { "base.txt": "from a\n" });
    for (const reviewer of await hand(w.lead, start.replace("start", "finish").replace(/ \d$/, "")))
      await submit(reviewer, approval());
    w.commitAsOwner({ "base.txt": "from the owner\n" });
    const next = w.agent("lead-two", w.root);
    const out = await next.tl("take");
    assert.deepEqual(calls(out), [], "no agent is called lead");
    assert.match(await next.tl(out.match(own)[1]), /It conflicts with[\s\S]*git merge \w+/);
  });

  test("the owner's OK for a finding does not bring back a change that was dropped", async (t) => {
    const w = world(t);
    const { a } = (await begin(w, [change("a")])).workers;
    commit(a, { "a.txt": "bad\n" });
    await submit((await hand(a))[0], block());
    await w.lead.tl(["drop", "a", "not needed"]);
    await w.lead.refuses(["waive", "a", "F1 is fine"], /a is dropped/);
    assert.equal(w.change("a").state, "dropped");
  });

  for (const [when, before] of [
    ["while a judge is at work", (w) => w.lead.tl(["retry", "a", "Also write b.txt."])],
    [
      "before its worker has read the message",
      async (w, a) => {
        await a.tl(["ask", a.first[1], "Is F1 real?"]);
        await w.lead.tl(["retry", "a", "Also write b.txt."]);
      },
    ],
    [
      "after its worker has begun",
      async (w, a, judge) => {
        await submit(judge, fixAll("F1"));
        await direct(w, "a", "Also write b.txt.");
      },
    ],
  ])
    test(`what the lead asked for is still done when the owner accepts a finding ${when}`, async (t) => {
      const w = world(t);
      const { a } = (await begin(w, [change("a")])).workers;
      commit(a, { "a.txt": "a\n" });
      await submit((await hand(a))[0], block());
      await before(w, a, (await hand(a))[0]);
      const out = await w.lead.tl(["waive", "a", "F1 is fine"]);
      assert.match(out, /^The open findings of a are accepted\. It lands after its worker has done what you asked for/);
      assert.throws(() => w.landed("a.txt"), "it landed without what was asked for");
      for (const call of calls(out, "t3_thread_send")) {
        await w.lead.send(call);
        assert.match(a.brief, /FIX {2}Direction from the lead: Also write b\.txt\.(?![\s\S]*FIX THESE FINDINGS)/);
      }
      await pass(a, { "b.txt": "b\n" });
      assert.match(await w.lead.goToResult(), /FINISHED[\s\S]*Shipped with the owner's OK\n- a F1/);
      assert.equal(w.landed("b.txt"), "b");
    });

  for (const how of ["retry a --fresh", "take"])
    test(`a new worker continues from what was submitted, also when a reviewer has set the branch back (${how})`, async (t) => {
      const w = world(t);
      const { a } = (await begin(w, [change("a")])).workers;
      const start = w.gitIn(a.cwd, "rev-parse", "HEAD");
      const submitted = commit(a, { "a.txt": "a\n" });
      await hand(a);
      w.gitIn(a.dir, "reset", "-q", "--hard", start); // To see how it was. Then the reviewer ends.
      const lead = how === "take" ? w.agent("lead-two", w.root) : w.lead;
      const { a: next } = await launchAll(lead, await lead.tl(how));
      assert.equal(w.gitIn(w.change("a").dir, "rev-parse", "HEAD"), submitted);
      await pass(next);
      assert.match(await lead.goToResult(), /FINISHED/);
    });

  /** The process of a job has ended, whatever is recorded about it. */
  const ends = ({ pid }) =>
    until("the job ends", () => {
      try {
        return !process.kill(pid, 0);
      } catch {
        return true;
      }
    });

  test("stop also ends what runs in the checkout of a second reviewer", async (t) => {
    const w = world(t, { settings: { setup: HELD["check.sh"].split("\n")[0] } });
    const { a } = (await begin(w, [change("a", { risk: "high" })])).workers;
    commit(a, { "a.txt": "a\n" });
    const [, call] = calls(await a.tl("finish"), "delegate_task");
    w.env.TEAMLEAD_WAIT = "1";
    hold(w);
    await assert.rejects(a.launch(call), /still being prepared/);
    const job = jobs(w).find(({ kind, status }) => kind === "setup" && status === "running");
    await w.lead.tl(["stop", "enough"]);
    await ends(job);
  });

  test("what still runs in the folder of a second reviewer ends when the change lands", async (t) => {
    const w = world(t, { settings: { setup: 'test ! -e "$TEAMLEAD_MAIN/../hold" || sleep 600' } });
    const { a } = (await begin(w, [change("a", { risk: "high" })])).workers;
    commit(a, { "a.txt": "a\n" });
    const [general, risk] = calls(await a.tl("finish"), "delegate_task");
    await submit(await a.launch(general), approval());
    w.env.TEAMLEAD_WAIT = "1";
    hold(w);
    await assert.rejects(a.launch(risk), /still being prepared/); // It never answers.
    const job = jobs(w).find(({ kind, status }) => kind === "setup" && status === "running");
    free(w);
    w.env.TEAMLEAD_WAIT = "120";
    const [next] = await hand(a, "finish --new-reviewer");
    await submit(next, approval());
    await a.tl("finish");
    assert.match(await w.lead.goToResult(), /FINISHED/);
    await ends(job);
    assert.equal(fs.existsSync(job.dir), false);
  });

  for (const how of ["retry a --fresh", "take"])
    test(`replacing a worker ends the check in its checkout (${how})`, async (t) => {
      const w = world(t, { files: HELD });
      const { a } = (await begin(w, [change("a")])).workers;
      commit(a, { "a.txt": "a\n" });
      hold(w);
      assert.match(await hurried(a).tl("finish"), /The checks are not done yet/);
      const job = jobs(w).find(({ dir, status }) => dir === a.dir && status === "running");
      await (how === "take" ? w.agent("lead-two", w.root) : w.lead).tl(how);
      await ends(job);
    });

  test("a dropped change that is planned twice again does not continue the rejected work", async (t) => {
    const w = world(t);
    const { workers } = await begin(w, [change("a")]);
    commit(workers.a, { "secret.txt": "rejected\n" });
    await w.lead.tl(["drop", "a", "wrong idea"]);
    await w.lead.tl("plan", { changes: [change("a", { title: "Second idea" })] });
    await w.lead.tl("plan", { changes: [change("a", { title: "Second idea, better words" })] }); // The owner had a wish.
    const [call] = launches(await w.lead.tl("go"));
    assert.ok(!w.requests.has(idOf(call)), `${idOf(call)} belongs to the worker that was cancelled`);
    const a = await w.lead.launch(call);
    assert.equal(fs.existsSync(join(a.cwd, "secret.txt")), false, "the rejected commits are in the new branch");
  });

  test("accepting a finding does not land a newer version that nobody reviewed", async (t) => {
    const w = world(t);
    const { a } = (await begin(w, [change("a")])).workers;
    commit(a, { "a.txt": "bad\n" });
    const [reviewer] = await hand(a);
    await submit(reviewer, block());
    await submit((await hand(a))[0], fixAll("F1"));
    commit(a, { "a.txt": "not reviewed\n" });
    await a.tl("finish");
    await w.lead.refuses(["waive", "a", "F1 is fine"], / retry a$/); // That wakes the worker, which gets the review.
    await a.tl(["ask", a.first[1], "The reviewer does not answer. What now?"]);
    const before = await w.lead.tl("go");
    await w.lead.refuses(["waive", "a", "F1 is fine"], / retry a "Get the review that is missing\."$/);
    assert.throws(() => w.landed("a.txt"), "the version without a review is on main");
    assert.doesNotMatch(before, /waive a/, "go offers what would be refused");
    await direct(w, "a", "Get the review that is missing.");
    const [again] = await hand(a);
    await submit(again, approval());
    assert.match(await a.tl("finish"), /is done/);
  });

  test("a thread that leads one run cannot take another one that it would never work on", async (t) => {
    const w = world(t);
    const other = w.agent("lead-two", w.root);
    await other.tl("plan", { goal: "Older goal", changes: [change("old")] });
    const old = w.run().id;
    await other.tl(["approve", "ok"]);
    await new Promise((done) => setTimeout(done, 20));
    await begin(w, [change("new")]);
    const result = await w.lead.try(["take", old]);
    if (result.ok)
      assert.deepEqual(
        launches(result.out).map((call) => idOf(call).split(".")[1]),
        ["old"],
        result.out,
      );
    else assert.match(result.out, /already lead/);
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
    w.configure(sub);
    const lead = w.agent("sub-lead", sub);
    await lead.tl("plan", { goal: "Improve the library", changes: [change("a")] });
    const [launch] = calls(await lead.tl(["approve", "ok"]), "delegate_task");
    const worker = await lead.launch(launch);
    await pass(worker, { "a.txt": "a\n" });
    assert.match(await lead.goToResult(), /FINISHED/);

    const project = join(w.dir, "project"); // A bare clone with one worktree per branch beside it.
    w.git("clone", "-q", "--bare", w.root, join(project, ".bare"));
    w.write({ ".git": "gitdir: ./.bare\n" }, project);
    const plan = { goal: "Improve the app", changes: [change("a")] };
    await w.agent("bare-lead", project).refuses("plan", /bare/i, plan);
  });

  test("nobody is launched while setup is known to fail", async (t) => {
    const w = world(t, { settings: { setup: "echo needs Python 3.11; exit 1" } });
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a"), change("b")] });
    await until("the background check tried the setup", () =>
      jobs(w).some((job) => job.status === "failed" && job.reported),
    );
    const out = await w.lead.tl(["approve", "yes"]);
    assert.deepEqual(calls(out, "delegate_task"), []);
    assert.match(out, /NEEDS YOU[^]*needs Python 3\.11[^]*config setup/);
    await w.lead.tl(["config", "setup", "true"]);
    assert.equal(calls(await w.lead.tl("go"), "delegate_task").length, 2);
  });

  test("a base branch whose checks fail after the launch is reported to the lead and not blamed on the worker", async (t) => {
    const check = "sh check.sh || { echo the suite is broken; exit 1; }";
    const w = world(t, { files: { ...HELD, broken: "" }, settings: { check } });
    hold(w); // The checks need longer than the owner needs to approve.
    const { workers } = await begin(w, [change("a")]);
    free(w);
    await until("the background check failed", () =>
      jobs(w).some((job) => job.status === "failed" && job.failures > 1),
    );
    const out = await w.lead.tl("go");
    assert.match(out, /NEEDS YOU[^]*fail on main[^]*the suite is broken/);
    commit(workers.a, { "a.txt": "a\n" });
    await workers.a.refuses("finish", /also fails? on [0-9a-f]{8}, .*without your change[^]* ask /);
  });

  test("a run lands the way the owner approved until they approve something else", async (t) => {
    const w = world(t, { github: true });
    const { workers } = await begin(w, [change("a"), change("b")], { land: "ask" });
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.goToResult(), /Ready for the owner/);
    const other = { land: "pr", changes: [change("c", { after: ["b"] })] };
    const moved = await w.lead.tl("plan", other);
    assert.match(moved, /\| a \|[\s\S]*\| b \|[\s\S]*\| c \|/, "it is another way of landing for all of them");
    assert.match(moved, /need the owner's OK: the way or place of landing[\s\S]*approve "their words"/);
    assert.match(await w.lead.tl("go"), /NEEDS YOU\n- a .*, b .*, c .* need the owner's OK/);
    assert.equal(w.github().pulls[0].state, "OPEN");
    await pass(workers.b, { "b.txt": "b\n" }); // Work that is approved goes on meanwhile.
    const out = await w.lead.tl(["approve", "yes, merge them yourself"]);
    assert.doesNotMatch(out, /NEEDS YOU/);
    const url = "https://github.com/acme/app/pull/2";
    assert.deepEqual(
      calls(out).map((call) => call.tool),
      ["link_pull_request", "delegate_task"],
    );
    assert.equal(calls(out, "link_pull_request")[0].input.url, url);
    assert.deepEqual(ids(out), ["c.build.1"]);
    const landed = landedIds(out);
    const pending = landingWait(out);
    if (pending) {
      assert.equal(pending, `The merge of ${url} is under way`, out);
      assert.deepEqual(landed, ["a"]);
      await launchAll(w.lead, out);
      const next = await afterLandingJob(w.lead);
      assert.doesNotMatch(next, /NEEDS YOU|MAKE THESE CALLS|go again to continue/);
      landed.push(...landedIds(next));
    }
    assert.deepEqual(landed, ["a", "b"], out);
    assert.deepEqual(
      w.github().pulls.map((pull) => pull.state),
      ["MERGED", "MERGED"],
    );
    w.git("fetch", "-q");
    for (const id of landed) {
      assert.equal(w.change(id).state, "landed");
      assert.equal(w.landed(`${id}.txt`, "origin/main"), id);
    }
    assert.deepEqual(w.run().places[w.root], { remote: "origin", base: "main", land: "pr", to: "acme/app" });
  });

  test("a new repository or another way of landing can be refused, and then the run goes on as before", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const site = w.secondRepository("site");
    const { workers } = await begin(w, [change("a")]);
    assert.match(
      await w.lead.tl("plan", { changes: [change("page", { repo: site })] }),
      /page \(Change page\) needs the owner's OK: the way or place of landing/,
      "nobody approved landing there",
    );
    assert.deepEqual(ids(await w.lead.tl("go")), []);
    await w.lead.tl(["drop", "page", "the owner said no"]);
    await w.lead.tl("plan", { land: "pr" });
    assert.match(await w.lead.tl("plan", { land: "ask" }), /Added to the run/, "it is as the owner approved it again");
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.goToResult(), /Ready for the owner/);
  });

  test("changed settings move an open run only through a plan that the owner agrees to", async (t) => {
    const w = world(t, { github: true, settings: { land: "push" } });
    w.git("push", "-q", "origin", "main:release");
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(
      await w.lead.tl("config base release"),
      /open run still lands on origin\/main \(push\).*send \{"land": "\.\.\."\} with tl plan/,
    );
    await w.lead.tl(["stop", "lunch"]);
    const resumed = await w.lead.tl(["continue", "go on"]);
    assert.match(await w.lead.goToResult({ out: resumed }), /LANDED {2}a/);
    w.git("fetch", "-q");
    assert.equal(w.landed("a.txt", "origin/main"), "a");
    assert.throws(() => w.landed("a.txt", "origin/release"), "going on is not an answer to another question");
    await pass(workers.b, { "b.txt": "b\n" });
    const moved = await w.lead.tl("plan", { land: "push" });
    assert.match(moved, /Landing pushes to origin\/release[\s\S]*b \(Change b\) needs the owner's OK/);
    const approved = await w.lead.tl(["approve", "from now on into release"]);
    assert.match(await w.lead.goToResult({ out: approved }), /FINISHED[\s\S]*Change b: landed/);
    w.git("fetch", "-q");
    assert.equal(w.landed("b.txt", "origin/release"), "b");
    assert.throws(() => w.landed("b.txt", "origin/main"));
  });

  test("a remote that points to another place gets nothing before the owner agrees", async (t) => {
    const w = world(t, { github: true, settings: { land: "push" } });
    const other = join(w.env.FAKE_GITHUB, "acme/other.git");
    w.git("clone", "-q", "--bare", w.root, other);
    const { workers } = await begin(w, [change("a"), change("b", { after: ["a"] })]);
    w.git("remote", "set-url", "origin", "git@github.com:acme/other.git");
    await pass(workers.a, { "a.txt": "a\n" }); // Building and reviewing go on.
    assert.match(await w.lead.tl("go"), /NEEDS YOU\n- origin is acme\/other now, and the owner approved acme\/app/);
    assert.throws(() => w.gitIn(other, "show", "main:a.txt"));
    await w.lead.tl("plan", { land: "push" });
    const approved = await w.lead.tl(["approve", "yes, into other"]);
    const out = await w.lead.goToResult({ out: approved, workers: {} });
    assert.match(out, /LANDED {2}a/);
    assert.deepEqual(ids(out), ["b.build.1"]);
    assert.equal(w.gitIn(other, "show", "main:a.txt"), "a");
  });

  test("a high-risk change that is added to a run waits for the owner, and the rest goes on", async (t) => {
    const w = world(t);
    const { workers } = await begin(w, [change("a")]);
    await w.lead.refuses("plan", /Leave goal out/, { goal: "Delete old customers", changes: [change("b")] });
    const risky = { title: "Delete all customer data", risk: "high" };
    const added = await w.lead.tl("plan", { changes: [change("b"), change("purge", risky)] });
    assert.match(
      added,
      /purge \(Delete all customer data\) needs the owner's OK: high risk that was not in the approved/,
    );
    const out = await w.lead.tl("go");
    assert.deepEqual(ids(out), ["b.build.1"]);
    await launchAll(w.lead, out);
    assert.match(out, /NEEDS YOU\n- purge \(Delete all customer data\).*owner's OK.*approve "their words"/);
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.goToResult({ waitingForOK: "purge" }), /LANDED {2}a/);
    assert.match(
      await w.lead.tl("status"),
      /\| purge \| Delete all customer data \|/,
      "a lead that lost its place can ask",
    );
    assert.equal(w.change("purge").label, "Waiting for you");
    assert.deepEqual(ids(await w.lead.tl(["approve", "yes, those too"])), ["purge.build.1"]);
    await w.lead.tl(["drop", "purge", "another approach"]);
    await w.lead.tl("plan", { changes: [change("purge", risky)] });
    assert.deepEqual(ids(await w.lead.tl("go")), [], "the other approach was never agreed to");
    assert.deepEqual(ids(await w.lead.tl(["approve", "fine"])), ["purge.build.2"]);
  });

  test("a plan shows everything that the owner's answer would count for", async (t) => {
    const w = world(t);
    const site = w.secondRepository("site");
    await begin(w, [change("a")]);
    const add = (...changes) => w.lead.tl("plan", { changes });
    await add(change("purge", { title: "Delete old customers", risk: "high" }));
    const second = await add(change("wipe", { title: "Delete old invoices", risk: "high" }));
    assert.match(second, /\| purge \| Delete old customers \|[\s\S]*\| wipe \| Delete old invoices \|/);
    assert.match(second, /purge \(.*\), wipe \(.*\) need the owner's OK: high risk.*\nThe OK counts for all of them/);
    assert.doesNotMatch(second, /\| a \|/);
    await w.lead.tl(["drop", "purge", "the owner only wants the invoices gone"]);
    assert.deepEqual(ids(await w.lead.tl(["approve", "only the invoices"])), ["wipe.build.1"]);
    await add(change("page", { repo: site }));
    assert.match(await add(change("b")), /\| page \|[\s\S]*\| b \|/, "nobody agreed to the other repository yet");
  });

  test("the report names only who took part", async (t) => {
    const w = world(t);
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await w.lead.tl(["drop", "b", "not needed"]);
    const out = await w.lead.goToResult();
    assert.match(out, /Change a: landed\. Built by gpt-6\.3-astra, reviewed by claude-opus-5-6\./);
    assert.match(out, /Change b: dropped \(not needed\)\. Build/);
  });

  test("a plan that is sent twice at once leaves one draft", async (t) => {
    const w = world(t);
    const plan = { goal: "Improve the app", changes: [change("a")] };
    const answers = await Promise.all([1, 2, 3].map(() => w.lead.try("plan", plan)));
    assert.ok(answers.some(({ ok }) => ok));
    const runs = JSON.parse(fs.readFileSync(join(w.root, ".teamlead/runs/index.json"), "utf8"));
    assert.equal(runs.length, 1);
    assert.equal(launches(await w.lead.tl(["approve", "ok"])).length, 1);
  });

  test("a missing check is set in the repository that lacks it", async (t) => {
    const w = world(t);
    const web = w.secondRepository("web");
    w.gitIn(web, "config", "--unset", "teamlead.check");
    const plan = { goal: "Improve the site", changes: [change("page", { repo: web })] };
    const out = await w.lead.refuses("plan", /No check command was found in .*web/, plan);
    w.lead.exec("sh", ["-c", out.match(/^.*use: (node .* config check none)$/m)[1]]);
    assert.equal(w.gitIn(web, "config", "teamlead.check"), "none");
    assert.equal(w.git("config", "teamlead.check"), "sh check.sh");
    await w.lead.tl("plan", plan);
  });

  test("a lead in a worktree is told where the project's notes are", async (t) => {
    const w = world(t);
    w.write({ ".teamlead/memory/MEMORY.md": "The staging server is slow.\n", ".teamlead/rules.md": "Be kind.\n" });
    w.git("worktree", "add", "-q", join(w.dir, "tree"));
    const lead = w.agent("tree-lead", join(w.dir, "tree"));
    const out = await lead.tl("status");
    for (const file of ["memory/MEMORY.md", "rules.md"]) assert.ok(out.includes(join(w.root, ".teamlead", file)), file);
  });

  test("continuing a stopped run answers no other question, also when it is sent more than once", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.goToResult(), /Ready for the owner/);
    const risky = change("purge", { title: "Delete old customers", risk: "high" });
    await w.lead.tl("plan", { land: "pr", changes: [risky] });
    const OPEN = /does not answer what still waits for their OK: a, purge\./;
    assert.match(await w.lead.tl(["stop", "lunch"]), OPEN);
    assert.match(await w.lead.tl("go"), OPEN);
    await w.lead.refuses(["approve", "go on"], /The run is stopped\. When the owner wants .* continue "their words"/);
    const [out] = await Promise.all([1, 2].map(() => w.lead.tl(["continue", "go on"])));
    for (const said of [out, await w.lead.tl(["continue", "go on"])]) assert.deepEqual(ids(said), []);
    assert.equal(w.github().pulls[0].state, "OPEN");
    assert.match(out, /NEEDS YOU\n- a \(Change a\), purge \(Delete old customers\) need the owner's OK/);
    const approved = await w.lead.tl(["approve", "yes to both"]);
    const last = await w.lead.goToResult({ out: approved, workers: {} });
    assert.match(last, /LANDED {2}a/);
    assert.deepEqual(ids(last), ["purge.build.1"]);
  });

  test("a high-risk change that the owner refused asks again when it is planned again", async (t) => {
    const w = world(t);
    await begin(w, [change("a")]);
    const risky = (id) => change(id, { title: `Delete old ${id}`, risk: "high" });
    await w.lead.tl("plan", { changes: [risky("users"), risky("orders")] });
    await w.lead.tl(["drop", "users", "the owner said no"]);
    const out = await w.lead.tl(["approve", "only the orders"]);
    assert.deepEqual(ids(out), ["orders.build.1"]);
    await launchAll(w.lead, out);
    assert.match(
      await w.lead.tl("plan", { changes: [risky("users")] }),
      /users \(.*\) needs the owner's OK: high risk/,
    );
    assert.deepEqual(ids(await w.lead.tl("go")), []);
  });

  test("a plan that was never approved stays a plan after stop", async (t) => {
    const w = world(t);
    await w.lead.tl("plan", { goal: "First idea", changes: [change("a"), change("b")] });
    assert.match(await w.lead.tl(["stop", "not like this"]), /The plan still waits for the owner's OK/);
    assert.match(await w.lead.tl("status"), /\*\*First idea\*\*[\s\S]*\| a \|[\s\S]*show the owner the plan/);
    assert.match(await w.lead.tl("plan", { goal: "Better idea", changes: [change("b")] }), /\*\*Better idea\*\*/);
    assert.deepEqual(ids(await w.lead.tl(["approve", "yes, just b"])), ["b.build.1"]);
  });

  test("another way of landing is shown for every repository that it applies to", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const site = w.secondRepository("site");
    const { workers } = await begin(w, [change("a"), change("page", { repo: site })]);
    await pass(workers.a, { "a.txt": "a\n" });
    const out = await w.lead.tl("plan", { land: "local", changes: [change("c", { repo: site })] });
    const lines = out.split("\n");
    for (const repo of [w.root, site])
      assert.ok(
        lines.some(
          (line) => line.startsWith(`${repo}: `) && line.includes("Landing merges into the local branch main"),
        ),
        out,
      );
    assert.match(out, /a \(Change a\) needs the owner's OK: the way or place of landing/);
    assert.doesNotMatch(await w.lead.tl("go"), /LANDED/);
    const approved = await w.lead.tl(["approve", "yes, on this Mac"]);
    const result = await w.lead.goToResult({ out: approved, workers: {} });
    assert.match(result, /LANDED {2}a/);
    assert.deepEqual(ids(result), ["c.build.1"]);
  });

  test("a change that the lead builds gets an independent reviewer when its new lead has another provider", async (t) => {
    const w = world(t, { settings: { reviewer: "claudeAgent claude-opus-5-6 high, codex gpt-6.3-astra high" } });
    const old = w.agent("lead-thread", w.root, { CODEX_THREAD_ID: "c" });
    await old.tl("plan", { goal: "Improve the app", changes: [change("a", { build: "lead" })] });
    await old.tl(["approve", "ok"]);
    const lead = w.agent("lead-two", w.root, { CLAUDECODE: "1" });
    const [, start] = (await lead.tl("take")).match(/Build a yourself: node ['"].*tl\.mjs['"] (start \S+ \d)/);
    lead.brief = await lead.tl(start);
    commit(lead, { "a.txt": "a\n" });
    const [reviewer] = await hand(lead, start.replace("start", "finish").replace(/ \d$/, ""));
    assert.equal(reviewer.target.model, "gpt-6.3-astra");
    await submit(reviewer, approval());
    assert.equal(w.change("a").state, "passed");
  });

  test("a thread that could take one of several runs is shown all of them", async (t) => {
    const w = world(t);
    const runs = {};
    for (const [thread, goal] of Object.entries({ one: "Improve search", two: "Improve export" })) {
      await w.agent(thread, w.root).tl("plan", { goal, changes: [change("a")] });
      const rows = JSON.parse(fs.readFileSync(join(w.root, ".teamlead/runs/index.json"), "utf8"));
      runs[thread] = rows.find((row) => row.goal === goal).id;
    }
    const third = w.agent("three", w.root);
    for (const command of ["take", "go"]) {
      const out = await third.refuses(command, /take/);
      assert.match(out, new RegExp(` take ${runs.one} {3}Improve search$`, "m"));
      assert.match(out, new RegExp(` take ${runs.two} {3}Improve export$`, "m"));
    }
    assert.match(await third.tl(["take", runs.one]), /You lead \S+ now/);
    assert.deepEqual([w.run(runs.one).lead, w.run(runs.two).lead], ["three", "two"]);
  });

  test("a lead that asks about a change it builds itself is sent on to go", async (t) => {
    const w = world(t);
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a", { build: "lead" })] });
    const [, ref] = (await w.lead.tl(["approve", "ok"])).match(
      /Build a yourself: node ['"].*tl\.mjs['"] start (\S+) 1/,
    );
    await w.lead.tl(["start", ref, "1"]);
    const out = await w.lead.tl(["ask", ref, "It exists already. Leave it?"]);
    assert.match(out, /The lead has a now \(It exists already\. Leave it\?\)\. Now run node .* go$/);
    assert.match(await w.lead.tl("go"), /NEEDS YOU\n- a: It exists already\. Leave it\?/);
  });
});
