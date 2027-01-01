import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  approval,
  begin,
  block,
  calls,
  change,
  commit,
  jobs,
  launchAll,
  pass,
  submit,
  until,
  world,
} from "./world.mjs";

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
    await w.lead.refuses("plan", /a is already in progress/, { changes: [change("a")] });
    const added = await w.lead.tl("plan", { changes: [change("b", { title: "Better b" }), change("c")] });
    assert.match(added, /\| b \| Better b/);
    assert.doesNotMatch(added, /\| a \|/);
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

  test("a launch is offered once, and again when no worker shows up", async (t) => {
    const w = world(t);
    const { out } = await begin(w, [change("a")]).catch(() => assert.fail());
    const run = w.run();
    assert.deepEqual(ids(out), ["a.build.1"]);
    edit(w, (fresh) =>
      Object.assign(fresh.changes[0], { state: "launched", thread: null, offeredAt: run.changes[0].offeredAt }),
    );
    assert.deepEqual(ids(await w.lead.tl("go")), []);
    edit(w, (fresh) => (fresh.changes[0].offeredAt = earlier(5)));
    const again = await w.lead.tl("go");
    assert.deepEqual(ids(again), ["a.build.1"], "the same request id, so T3 does not start a second one");
    assert.match(again, /no worker has started/);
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
    assert.match(out, /b waited for it and can now start without it/);
    await workers.a
      .refuses(["finish", w.run().id + "/a"], /lead has a now|nothing to do|Dropped/i)
      .catch(async () =>
        assert.match(await workers.a.tl(["finish", w.run().id + "/a"]), /The lead has a now \(not needed\)/),
      );
    assert.deepEqual(ids(await w.lead.tl("go")), ["b.build.1"]);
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
    assert.match(await w.lead.tl("go"), /LANDED {2}a/);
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
    const more = await w.lead.tl(["approve", "go on"]);
    assert.match(more, /LANDED {2}b/);
    await w.lead.send(calls(more, "t3_thread_send")[0]);
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.tl("go"), /FINISHED/);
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
    assert.match(await next.tl("go"), /FINISHED/);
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
    assert.match(await w.lead.tl("go"), /FINISHED/);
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
    assert.match(await w.lead.tl("go"), /FINISHED/);
  });

  test("a run can include a change in another repository", async (t) => {
    const w = world(t);
    const other = join(w.dir, "site");
    fs.mkdirSync(other);
    w.gitIn(other, "init", "-q", "-b", "main");
    w.write({ "index.txt": "hello\n", "check.sh": "test -e index.txt\n" }, other);
    w.gitIn(other, "add", "-A");
    w.gitIn(other, "commit", "-qm", "Start");
    w.gitIn(other, "config", "teamlead.check", "sh check.sh");
    for (const name of ["builder", "reviewer", "judge"])
      w.gitIn(other, "config", `teamlead.${name}`, w.git("config", `teamlead.${name}`));
    const { workers } = await begin(w, [change("a"), change("b", { repo: other, after: ["a"] })]);
    await pass(workers.a, { "a.txt": "a\n" });
    const { b } = await launchAll(w.lead, await w.lead.tl("go"));
    commit(b, { "b.txt": "b\n" });
    assert.match(b.brief, /finish \S+\/b/);
    const finish = b.brief
      .match(/(-C '[^']+' finish \S+)/)[1]
      .replaceAll("'", "")
      .split(" ");
    const [call] = calls(await b.tl(finish), "delegate_task");
    const reviewer = await b.launch(call);
    w.write({ "probe.txt": "x\n" }, b.dir);
    await submit(reviewer, approval());
    assert.equal(w.gitIn(b.dir, "status", "--porcelain"), "", "what the reviewer left behind is removed");
    await b.tl(finish);
    assert.match(await w.lead.tl("go"), /FINISHED/);
    assert.equal(w.gitIn(other, "show", "main:b.txt"), "b");
    assert.equal(w.git("status", "--porcelain"), "");
  });

  test("settings are checked before they are kept", async (t) => {
    const w = world(t);
    assert.match(await w.lead.tl("config"), /check +sh check\.sh\n/);
    await w.lead.refuses("config nonsense 1", /There is no setting/);
    await w.lead.refuses("config land sideways", /must be one of/);
    await w.lead.refuses("config land pr", /needs a GitHub remote/);
    assert.match(await w.lead.tl("config land"), /not set/);
    await w.lead.tl("config parallel 3");
    assert.match(await w.lead.tl("config parallel"), /^3$/);
    await w.lead.tl("config parallel default");
    await w.lead.tl("config parallel 5 --global");
    assert.match(await w.lead.tl("config"), /parallel +5\n/);
  });
});
