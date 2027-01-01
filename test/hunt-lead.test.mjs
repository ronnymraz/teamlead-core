import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { approval, begin, block, calls, change, commit, launchAll, pass, submit, world } from "./world.mjs";

const fixAll = (...ids) => ({
  rulings: ids.map((id) => ({ id, decision: "fix", reason: "seen", outcome: "it works" })),
});
/** Runs a command and launches or messages whoever it names. */
async function hand(worker, args = "finish") {
  const agents = [];
  for (const call of calls(await worker.tl(args)))
    agents.push(call.tool === "delegate_task" ? await worker.launch(call) : await worker.send(call));
  return agents;
}
const idOf = (call) => call.input.clientRequestId;
const launches = (out) => calls(out, "delegate_task");
const direct = async (w, ...args) => w.lead.send(calls(await w.lead.tl(["retry", ...args]), "t3_thread_send")[0]);
const mergePull = (w, number, sha) =>
  w.lead.exec("gh", [
    "pr",
    "merge",
    `https://github.com/acme/app/pull/${number}`,
    "--repo",
    "acme/app",
    "--merge",
    "--match-head-commit",
    sha,
  ]);
/** Takes a worker that was sent back through its next review. */
async function passAgain(worker, files) {
  if (files) commit(worker, files);
  for (const reviewer of await hand(worker)) await submit(reviewer, approval());
  assert.match(await worker.tl("finish"), /is done/);
}
/** A second repository with the same settings. */
function second(w) {
  const dir = join(w.dir, "site");
  fs.mkdirSync(dir);
  w.gitIn(dir, "init", "-q", "-b", "main");
  w.write({ "check.sh": "true\n" }, dir);
  w.gitIn(dir, "add", "-A");
  w.gitIn(dir, "commit", "-qm", "Start");
  for (const name of ["check", "builder", "reviewer", "judge"])
    w.gitIn(dir, "config", `teamlead.${name}`, w.git("config", `teamlead.${name}`));
  return dir;
}

describe("hunt: leading", { concurrency: 4 }, () => {
  // Problem A
  test("A1: go whose output was lost says how to launch the worker that is still missing", async (t) => {
    const w = world(t);
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
    const lost = launches(await w.lead.tl(["approve", "ok"])); // Killed after saving, so nobody read this.
    const out = await w.lead.tl("go");
    const retry = out.match(/a was launched .*no worker has started.* (retry a)$/m)?.[1];
    assert.ok(retry || launches(out).length, `go names no way to start a:\n${out}`);
    const [call] = launches(await w.lead.tl(retry));
    assert.notEqual(idOf(call), idOf(lost[0]), "T3 only repeats its old answer for a used request id");
    await pass(await w.lead.launch(call), { "a.txt": "a\n" });
    assert.match(await w.lead.tl("go"), /FINISHED/);
  });
  test("A2: go whose output was lost says that a message was not delivered", async (t) => {
    const w = world(t);
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n" });
    await a.tl(["ask", a.first[1], "Blue?"]);
    await w.lead.tl(["retry", "a", "Green."]); // Lost.
    assert.match(await w.lead.tl("go"), /a has not (run|answered).*retry a$/m);
  });
  test("A3: go tells a lead that builds a change itself how to continue it", async (t) => {
    const w = world(t);
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a", { build: "lead" })] });
    const args = (await w.lead.tl(["approve", "ok"])).match(/Build a yourself: node '[^']+' (start \S+ \d)/)[1];
    assert.match(await w.lead.tl("go"), /start \S+\/a/, "before it started");
    await w.lead.tl(args);
    // After a restart the recovery hook says: run go and follow it.
    assert.match(await w.lead.tl("recover"), /Run .* go now and follow it/);
    assert.match(await w.lead.tl("go"), /start \S+\/a/, "while it builds");
  });

  // Problem B
  test("B1: a review that was cut off by stop can be launched again after the run continues", async (t) => {
    const w = world(t);
    const { a } = (await begin(w, [change("a")])).workers;
    commit(a, { "a.txt": "a\n" });
    const [first] = launches(await a.tl("finish"));
    await w.lead.tl(["stop", "lunch"]); // T3 ends the worker and the reviewer, which had not run a command yet.
    await w.lead.send(calls(await w.lead.tl(["approve", "go on"]), "t3_thread_send")[0]);
    const [next] = calls(await a.tl("finish"));
    assert.notEqual(idOf(next), idOf(first), "T3 answers a used request id with the reviewer that it ended");
  });
  test("B2: a judge that was cut off by stop can be launched again after the run continues", async (t) => {
    const w = world(t);
    const { a } = (await begin(w, [change("a")])).workers;
    commit(a, { "a.txt": "a\n" });
    await submit((await hand(a))[0], block());
    const [first] = launches(await a.tl("finish"));
    await a.launch(first);
    await w.lead.tl(["stop", "lunch"]);
    await w.lead.send(calls(await w.lead.tl(["approve", "go on"]), "t3_thread_send")[0]);
    const [next] = calls(await a.tl("finish"));
    assert.notEqual(idOf(next), idOf(first));
    await submit(await a.launch(next), fixAll("F1"));
  });
  test("B3: a worker that met a stopped run is launched again after the run continues", async (t) => {
    const w = world(t);
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
    const [first] = launches(await w.lead.tl(["approve", "ok"]));
    await w.lead.tl(["stop", "wait"]);
    await assert.rejects(w.lead.launch(first), /stopped this run/);
    const [next] = launches(await w.lead.tl(["approve", "go on"]));
    assert.ok(next, "nothing is launched");
    assert.notEqual(idOf(next), idOf(first));
  });
  test("B4: new direction while a judge works does not leave the next judgment with the old judge", async (t) => {
    const w = world(t);
    const { a } = (await begin(w, [change("a")])).workers;
    commit(a, { "a.txt": "a\n" });
    const [reviewer] = await hand(a);
    await submit(reviewer, block());
    const [old] = await hand(a);
    await direct(w, "a", "Use one line.");
    await old.refuses(["ruling", old.first[1]], /not yours/, fixAll("F1"));
    commit(a, { "a.txt": "b\n" });
    await hand(a);
    await submit(reviewer, block({ id: "F1", observed: "still bad" }));
    const out = await a.tl("finish");
    const [judging] = launches(out);
    assert.ok(judging, `the worker is told to wait for a judge that is gone:\n${out}`);
    await submit(await a.launch(judging), fixAll("F1"));
  });
  test("B5: new direction before the reviewer began gets the next version a reviewer", async (t) => {
    const w = world(t);
    const { a } = (await begin(w, [change("a")])).workers;
    commit(a, { "a.txt": "a\n" });
    const [first] = launches(await a.tl("finish"));
    await direct(w, "a", "Use one line.");
    await assert.rejects(a.launch(first), /not waiting for a review/); // It ended without an answer.
    commit(a, { "a.txt": "b\n" });
    const [next] = calls(await a.tl("finish"));
    assert.notEqual(idOf(next), idOf(first), "T3 answers a used request id with the reviewer that ended");
  });

  // Problem C
  test("C1: a change built on a dropped one can still land, without what was dropped", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { workers } = await begin(w, [change("a"), change("b", { after: ["a"] })]);
    await pass(workers.a, { "a.txt": "a\n" });
    const { b } = await launchAll(w.lead, await w.lead.tl("go"));
    await w.lead.tl(["drop", "a", "the owner does not want it"]);
    await pass(b, { "b.txt": "b\n" });
    let out = await w.lead.tl("go");
    for (let tries = 0; w.change("b").state !== "passed"; tries++) {
      assert.ok(tries < 2, `b comes back every time: ${w.change("b").why}`);
      const [message] = calls(out, "t3_thread_send");
      if (message) await w.lead.send(message);
      else await direct(w, "b", "Make it work without a.");
      const rebase = b.brief.match(/"git (rebase --onto \w+ \w+)"/)?.[1];
      if (rebase) w.gitIn(b.dir, ...rebase.split(" "));
      await passAgain(b, rebase ? null : { "b.txt": `b${tries}\n` });
      out = await w.lead.tl("go");
    }
    assert.equal(w.gitIn(b.dir, "diff", "--name-only", w.change("b").reviewBase, w.change("b").head), "b.txt");
    mergePull(w, w.github().pulls.length, out.match(/expectedHeadSha":"(\w+)/)[1]);
    assert.match(await w.lead.tl("go"), /FINISHED/);
    w.git("fetch", "-q");
    assert.equal(w.landed("b.txt", "origin/main").slice(0, 1), "b");
    assert.throws(() => w.landed("a.txt", "origin/main"));
  });
  test("C2: dropping the middle of a chain keeps the order of the rest", async (t) => {
    const w = world(t);
    const { workers } = await begin(w, [
      change("a"),
      change("b", { after: ["a"] }),
      change("c", { after: ["b"] }),
    ]);
    await w.lead.tl(["drop", "b", "not needed"]);
    assert.deepEqual(launches(await w.lead.tl("go")), [], "c would start without the work of a");
    await pass(workers.a, { "a.txt": "a\n" });
    const { c } = await launchAll(w.lead, await w.lead.tl("go"));
    assert.equal(w.gitIn(c.cwd, "show", "HEAD:a.txt"), "a");
  });

  // Problem D
  test("D1: after take, a change that was stuck goes to a worker that wakes the new lead", async (t) => {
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
    assert.match(await next.tl("go"), /FINISHED/);
  });
  test("D2: after take, a passed change that comes back goes to a worker that wakes the new lead", async (t) => {
    const w = world(t);
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "base.txt": "from a\n" });
    await pass(workers.b, { "base.txt": "from b\n" });
    const next = w.agent("lead-two", w.root);
    const out = await next.tl("take");
    assert.match(out, /LANDED {2}a/);
    assert.deepEqual(calls(out, "t3_thread_send"), [], "the old worker's end wakes the old lead, not this one");
    const b = await next.launch(launches(out)[0]);
    assert.match(b.brief, /It conflicts with[\s\S]*git merge \w+/, "the new worker learns why it came back");
  });
  test("D3: a new worker for a change with findings to fix is told about them", async (t) => {
    const w = world(t);
    const { a } = (await begin(w, [change("a")])).workers;
    commit(a, { "a.txt": "bad\n" });
    await submit((await hand(a))[0], block());
    await submit((await hand(a))[0], fixAll("F1"));
    const next = w.agent("lead-two", w.root);
    const worker = await next.launch(launches(await next.tl("take"))[0]);
    assert.match(worker.brief, /F1 {2}Wrong text/);
  });

  // Problem E
  test("E: a dropped change that is planned twice again does not continue the rejected work", async (t) => {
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

  // Problem F
  test("F: accepting a finding does not land a newer version that nobody reviewed", async (t) => {
    const w = world(t);
    const { a } = (await begin(w, [change("a")])).workers;
    commit(a, { "a.txt": "bad\n" });
    const [reviewer] = await hand(a);
    await submit(reviewer, block());
    await submit((await hand(a))[0], fixAll("F1"));
    commit(a, { "a.txt": "not reviewed\n" });
    await a.tl("finish");
    await a.tl(["ask", a.first[1], "The reviewer does not answer. What now?"]);
    const before = await w.lead.tl("go");
    await w.lead.try(["waive", "a", "F1 is fine"]);
    assert.throws(() => w.landed("a.txt"), "the version without a review is on main");
    assert.doesNotMatch(before, /waive a/, "go offers what would be refused");
    await direct(w, "a", "Get the review that is missing.");
    const [again] = await hand(a);
    await submit(again, approval());
    assert.match(await a.tl("finish"), /is done/);
  });

  // Problem G
  test("G: a chain across two repositories lands in one go, or go says to run it again", async (t) => {
    const w = world(t);
    const site = second(w);
    // The project that uses the other one is listed first.
    const { workers } = await begin(w, [change("page", { after: ["api"] }), change("api", { repo: site })]);
    // The api waits for a landing that is refused, so the page can be built meanwhile.
    const api = ["-C", w.root, "finish", `${w.run().id}/api`];
    w.write({ "api.txt": "mine\n" }, site);
    commit(workers.api, { "api.txt": "api\n" });
    await submit(await workers.api.launch(calls(await workers.api.tl(api))[0]), approval());
    await workers.api.tl(api);
    const out = await w.lead.tl("go");
    assert.match(out, /overwritten|edits in the same files|refused/);
    await pass((await launchAll(w.lead, out)).page, { "page.txt": "page\n" });
    fs.rmSync(join(site, "api.txt"));
    const last = await w.lead.tl("go");
    assert.match(last, /LANDED {2}api|api: /);
    assert.ok(/FINISHED/.test(last) || /go again to continue/.test(last), `nothing wakes the lead again:\n${last}`);
  });

  // Problem H
  test("H: a thread that leads one run cannot take another one that it would never work on", async (t) => {
    const w = world(t);
    const other = w.agent("lead-two", w.root);
    await other.tl("plan", { goal: "Older goal", changes: [change("old")] });
    const old = w.run().id;
    await other.tl(["approve", "ok"]);
    await new Promise((done) => setTimeout(done, 20));
    await begin(w, [change("new")]);
    const result = await w.lead.try(["take", old]);
    if (result.ok) assert.deepEqual(launches(result.out).map((call) => idOf(call).split(".")[1]), ["old"], result.out);
    else assert.match(result.out, /already lead/);
  });
});
