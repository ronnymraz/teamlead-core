import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  approval,
  begin,
  calls,
  change,
  commit,
  hand,
  hurried,
  jobs,
  launchAll,
  pass,
  submit,
  TL,
  until,
  world,
} from "./world.mjs";

const PR = "https://github.com/acme/app/pull/1";
// The check waits while the file "hold" exists next to the project, so a test decides what happens during it.
const HELD = { "check.sh": 'while test -e "$TEAMLEAD_MAIN/../hold"; do sleep 0.1; done\ntest ! -e broken\n' };
const hold = (w) => fs.writeFileSync(join(w.dir, "hold"), "");
const free = (w) => fs.rmSync(join(w.dir, "hold"), { force: true });
const checking = (w) => until("a check runs", () => jobs(w).some((job) => job.status === "running"));
/** Ends a command that hangs, so a loop shows as a failure and not as a test that never ends. */
const within = (ms, promise, what) =>
  Promise.race([promise, new Promise((_, no) => setTimeout(() => no(new Error(what)), ms).unref())]);

describe("landing", { concurrency: 6 }, () => {
  test("passed changes land together through one pull request", async (t) => {
    const w = world(t, { github: true });
    const { workers } = await begin(w, [change("a"), change("b")]);
    await Promise.all([pass(workers.a, { "a.txt": "a\n" }), pass(workers.b, { "b.txt": "b\n" })]);
    const out = await w.lead.tl("go");
    assert.match(out, /FINISHED/);
    assert.deepEqual(
      calls(out).map((call) => [call.tool, call.input.url]),
      [["link_pull_request", PR]],
    );
    const [pull] = w.github().pulls;
    assert.equal(pull.state, "MERGED");
    assert.equal(pull.title, "Improve the app");
    assert.match(pull.body, /\*\*Change a\.\*\* Built by gpt-6\.3-astra, reviewed by claude-opus-5-6\./);
    w.git("fetch", "-q");
    assert.equal(w.landed("a.txt", "origin/main"), "a");
    assert.equal(w.landed("b.txt", "origin/main"), "b");
    assert.match(out, /commits behind origin\/main/);
  });

  test("a repository that only allows squash merges still counts as landed", async (t) => {
    const w = world(t, { github: true });
    w.github((state) => (state.squash = true));
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.tl("go"), /1 of 1 changes landed/);
    assert.equal(w.change("a").landed, w.github().pulls[0].merged);
  });

  test("a conflicting change goes back to its worker and only the merge is reviewed again", async (t) => {
    const w = world(t);
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "base.txt": "ONE from a\ntwo\nthree\nfour\nfive\n" });
    await pass(workers.b, { "base.txt": "ONE from b\ntwo\nthree\nfour\nfive\n" });
    const out = await w.lead.tl("go");
    assert.match(out, /LANDED {2}a/);
    const [message] = calls(out, "t3_thread_send");
    assert.equal(message.input.threadId, workers.b.thread);
    await w.lead.send(message);
    const order = workers.b.brief.match(/Run "git merge (\w+)"/);
    assert.match(workers.b.brief, /It conflicts with .* in base\.txt/);
    assert.throws(() => w.gitIn(workers.b.dir, "merge", order[1]));
    commit(workers.b, { "base.txt": "ONE from a and b\ntwo\nthree\nfour\nfive\n" }, "Merge");
    const [recheck] = calls(await workers.b.tl("finish"), "t3_thread_send");
    const reviewer = await workers.b.send(recheck);
    assert.match(reviewer.brief, /It conflicts with/);
    await submit(reviewer, approval());
    await workers.b.tl("finish");
    assert.match(await w.lead.tl("go"), /FINISHED/);
    assert.match(w.landed("base.txt"), /ONE from a and b/);
  });

  test("two changes that only fail together are told apart and the second one goes back", async (t) => {
    const w = world(t, { files: { "check.sh": "test ! -e a.txt || test ! -e b.txt || test -e both.txt\n" } });
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await pass(workers.b, { "b.txt": "b\n" });
    const out = await w.lead.tl("go");
    assert.match(out, /LANDED {2}a/);
    await w.lead.send(calls(out, "t3_thread_send")[0]);
    assert.match(workers.b.brief, /pass on your branch but fail together with a/);
    w.gitIn(workers.b.dir, "merge", "-q", workers.b.brief.match(/git merge (\w+)/)[1]);
    commit(workers.b, { "both.txt": "ok\n" });
    await submit(await workers.b.send(calls(await workers.b.tl("finish"), "t3_thread_send")[0]), approval());
    await workers.b.tl("finish");
    assert.match(await w.lead.tl("go"), /FINISHED/);
    assert.equal(w.landed("both.txt"), "ok");
  });

  test("landing locally keeps the owner's uncommitted edits and refuses to overwrite them", async (t) => {
    const w = world(t);
    w.write({ "base.txt": "my own edit\n" });
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.tl("go"), /LANDED {2}a/);
    assert.equal(w.git("status", "--porcelain", "base.txt"), "M base.txt");
    await pass(workers.b, { "base.txt": "changed\n" });
    assert.match(await w.lead.tl("go"), /with edits in the same files/);
    w.git("checkout", "-q", "base.txt");
    assert.match(await w.lead.tl("go"), /FINISHED/);
    assert.equal(w.landed("base.txt"), "changed");
  });

  test("ask mode prepares the pull request and waits for the owner to merge it", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    const out = await w.lead.tl("go");
    assert.match(out, /Ready for the owner: .*pull\/1/);
    assert.deepEqual(
      calls(out).map((call) => call.tool),
      ["link_pull_request", "watch_pull_request"],
    );
    const [merge] = calls(out.replace(/.*After their yes: (.*) and then run go\./, "$1"), "pull_request_merge");
    const [pull] = w.github().pulls;
    assert.equal(merge.input.expectedHeadSha, w.gitIn(`${w.env.FAKE_GITHUB}/acme/app.git`, "rev-parse", pull.head));
    assert.equal(pull.state, "OPEN");
    const again = await w.lead.tl("go");
    assert.deepEqual(calls(again), [], "linking and watching happen once");
    assert.match(again, /Then end your turn\. T3 wakes you/);
    w.mergePull(1, merge.input.expectedHeadSha);
    assert.match(await w.lead.tl("go"), /FINISHED/);
  });

  test("a base branch that moves under an open pull request is merged in and checked again", async (t) => {
    const w = world(t, { github: true });
    w.github((state) => (state.strict = true));
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    w.github((state) => (state.checks = [{ name: "ci", status: "IN_PROGRESS" }]));
    const waiting = await w.lead.tl("go");
    assert.match(waiting, /The checks are running on/);
    w.pushAsSomeoneElse({ "other.txt": "other\n" });
    w.github((state) => (state.checks = [{ name: "ci", conclusion: "SUCCESS" }]));
    assert.match(await w.lead.tl("go"), /FINISHED/);
    w.git("fetch", "-q");
    assert.equal(w.landed("other.txt", "origin/main"), "other");
    assert.equal(w.landed("a.txt", "origin/main"), "a");
    assert.equal(w.github().pulls.length, 1);
  });

  test("failed checks on the pull request stop the landing until the change is fixed", async (t) => {
    const w = world(t, { github: true });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    w.github((state) => (state.checks = [{ name: "windows", conclusion: "FAILURE" }]));
    assert.match(await w.lead.tl("go"), /Checks failed on .*pull\/1: windows/);
    const [message] = calls(await w.lead.tl(["retry", "a", "The windows check needs CRLF."]), "t3_thread_send");
    await w.lead.send(message);
    assert.match(workers.a.brief, /The windows check needs CRLF/);
    commit(workers.a, { "a.txt": "a\r\n" });
    w.github((state) => (state.checks = []));
    await submit(await workers.a.send(calls(await workers.a.tl("finish"), "t3_thread_send")[0]), approval());
    await workers.a.tl("finish");
    assert.match(await w.lead.tl("go"), /FINISHED/);
    assert.equal(w.github().pulls.length, 1, "the same pull request is used");
  });

  test("a merge whose reply is lost is recognized", async (t) => {
    const w = world(t, { github: true });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    w.github((state) => (state.loseReply = true));
    assert.match(await w.lead.tl("go"), /FINISHED/);
  });

  test("a closed pull request hands its changes to the lead", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await w.lead.tl("go");
    w.github((state) => Object.assign(state.pulls[0], { state: "CLOSED" }));
    assert.match(await w.lead.tl("go"), /a: Its pull request was closed without merging/);
    const out = await w.lead.tl(["drop", "a", "the owner does not want it"]);
    assert.match(out, /Dropped a/);
    assert.match(await w.lead.tl("go"), /FINISHED/);
  });

  test("dropping the only change of an open pull request closes it and ends the run", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await w.lead.tl("go");
    await w.lead.tl(["drop", "a", "changed my mind"]);
    assert.match(await w.lead.tl("go"), /FINISHED[\s\S]*Closed .*pull\/1/);
    assert.equal(w.github().pulls[0].state, "CLOSED");
  });

  test("a version merged while it is being changed again does not swallow the newer work", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "first\n" });
    await w.lead.tl("go");
    const head = w.change("a").head;
    await w.lead.send(calls(await w.lead.tl(["retry", "a", "Say second."]), "t3_thread_send")[0]);
    w.mergePull(1, head);
    assert.match(await w.lead.tl("go"), /a: Fixing/);
    commit(workers.a, { "a.txt": "second\n" });
    await submit(await workers.a.send(calls(await workers.a.tl("finish"), "t3_thread_send")[0]), approval());
    await workers.a.tl("finish");
    assert.match(await w.lead.tl("go"), /pull\/2/);
    w.mergePull(2);
    assert.match(await w.lead.tl("go"), /FINISHED/);
    w.git("fetch", "-q");
    assert.equal(w.landed("a.txt", "origin/main"), "second");
  });

  test("a change that came back has to contain what it lands with", async (t) => {
    const w = world(t);
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "base.txt": "from a\n" });
    await pass(workers.b, { "base.txt": "from b\n" });
    await w.lead.send(calls(await w.lead.tl("go"), "t3_thread_send")[0]);
    assert.match(await workers.b.tl("finish"), /FIX {2}It conflicts with/, "nothing was done yet");
    commit(workers.b, { "base.txt": "from b again\n" });
    await workers.b.refuses("finish", /has to build on what it lands with\. Run "git merge \w+"/);
  });

  test("commits that someone else pushed to the landing branch are never overwritten", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await w.lead.tl("go");
    const { head } = w.github().pulls[0];
    const extra = w.git("commit-tree", `origin/${"main"}^{tree}`, "-p", "origin/main", "-m", "theirs");
    w.git("push", "-q", "-f", "origin", `${extra}:refs/heads/${head}`);
    await pass(workers.b, { "b.txt": "b\n" });
    assert.match(await w.lead.tl("go"), /has commits that TeamLead did not push/);
    assert.equal(w.gitIn(`${w.env.FAKE_GITHUB}/acme/app.git`, "rev-parse", head), extra);
  });

  test("a change that builds on another starts from it and lands after it", async (t) => {
    const w = world(t);
    const { workers, out } = await begin(w, [change("a"), change("b", { after: ["a"] })]);
    assert.equal(calls(out).length, 1);
    await pass(workers.a, { "a.txt": "a\n" });
    w.git("config", "teamlead.check", "test ! -e b.txt || test -e a.txt");
    const next = await w.lead.tl("go");
    const { b } = await launchAll(w.lead, next);
    assert.equal(w.gitIn(b.cwd, "show", "HEAD:a.txt"), "a");
    await pass(b, { "b.txt": "b\n" });
    assert.match(await w.lead.tl("go"), /FINISHED/);
  });

  test("a change that was still being checked is not recorded as landed when the owner merges the older pull request", async (t) => {
    const w = world(t, { github: true, files: HELD, settings: { land: "ask" } });
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.tl("go"), /Ready for the owner/);
    const { commit: head } = w.run().landings[0];
    await pass(workers.b, { "b.txt": "b\n" });
    hold(w);
    const waiting = await hurried(w.lead).tl("go");
    assert.match(waiting, /Checking a, b together/);
    w.mergePull(1, head);
    free(w);
    const out = await w.lead.tl("go");
    w.git("fetch", "-q");
    assert.throws(() => w.landed("b.txt", "origin/main"), "b is not on the base branch yet");
    assert.equal(w.change("a").state, "landed");
    assert.equal(w.change("b").state, "passed", out);
    assert.match(out, /Ready for the owner: .*pull\/2/);
  });

  test("a base branch that moves during the check does not make go loop forever", async (t) => {
    const w = world(t, { github: true, files: HELD });
    w.github((state) => (state.strict = true));
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    w.pushAsSomeoneElse({ "first.txt": "1\n" });
    hold(w);
    const going = w.lead.try("go");
    await checking(w);
    w.pushAsSomeoneElse({ "second.txt": "2\n" });
    free(w);
    try {
      assert.match((await within(40_000, going, "go never ends")).out, /FINISHED/);
    } finally {
      w.github((state) => (state.pulls[0].state = "CLOSED")); // Ends the loop.
      await going;
    }
  });

  test("a commit made on an unattended local base branch during the check is not overwritten", async (t) => {
    const w = world(t, { files: HELD });
    w.git("switch", "-q", "-c", "mine");
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await pass(workers.b, { "b.txt": "b\n" });
    hold(w);
    const going = w.lead.tl("go");
    await checking(w);
    w.git("switch", "-q", "main");
    w.write({ "owner.txt": "mine\n" });
    w.git("add", "-A");
    w.git("commit", "-qm", "Owner");
    w.git("switch", "-q", "mine");
    free(w);
    await going;
    assert.equal(w.landed("owner.txt"), "mine");
    assert.equal(w.landed("a.txt"), "a");
  });

  test("a change that is dropped while go checks it does not land", async (t) => {
    const w = world(t, { files: HELD });
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await pass(workers.b, { "b.txt": "b\n" });
    hold(w);
    const going = w.lead.try("go");
    await checking(w);
    assert.match(await w.lead.tl(["drop", "a", "the owner does not want it"]), /Dropped a/);
    free(w);
    await going;
    assert.throws(() => w.landed("a.txt"), "a was dropped before it landed");
  });

  test("nothing lands after stop, even when go was checking", async (t) => {
    const w = world(t, { files: HELD });
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await pass(workers.b, { "b.txt": "b\n" });
    hold(w);
    const going = w.lead.try("go");
    await checking(w);
    assert.match(await w.lead.tl(["stop", "wait"]), /Nothing starts or lands/);
    free(w);
    await going;
    assert.throws(() => w.landed("a.txt"), "the run was stopped");
  });

  test("a base branch that requires a linear history gets the change by squash", async (t) => {
    const w = world(t, { github: true });
    w.github((state) => (state.linear = true));
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.tl("go"), /FINISHED/);
  });

  test("a conflict that only GitHub sees is solved by the merge that was already checked", async (t) => {
    const w = world(t, {
      github: true,
      settings: { land: "ask" },
      files: { ".gitattributes": "NOTES.md merge=union\n", "NOTES.md": "# Notes\n" },
    });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "NOTES.md": "# Notes\n- a\n" });
    assert.match(await w.lead.tl("go"), /Ready for the owner/);
    w.pushAsSomeoneElse({ "NOTES.md": "# Notes\n- other\n" });
    w.github((state) => (state.plainMerge = true));
    const out = await w.lead.tl("go");
    assert.doesNotMatch(out, /keeps moving/);
    assert.match(out, /Ready for the owner/);
  });

  test("after a squash merge a dependent change that edits the same lines lands without a false conflict", async (t) => {
    const w = world(t, { github: true });
    w.github((state) => (state.squash = true));
    const { workers } = await begin(w, [change("a"), change("b", { after: ["a"] })]);
    await pass(workers.a, { "a.txt": "one\ntwo\n" });
    w.github((state) => (state.checks = [{ name: "ci", status: "IN_PROGRESS" }]));
    const { b } = await launchAll(w.lead, await w.lead.tl("go"));
    w.github((state) => (state.checks = []));
    assert.match(await w.lead.tl("go"), /LANDED {2}a/);
    await pass(b, { "a.txt": "one\nTWO\n" });
    const out = await w.lead.tl("go");
    assert.doesNotMatch(out, /conflicts/);
    assert.match(out, /FINISHED/);
    w.git("fetch", "-q");
    assert.equal(w.landed("a.txt", "origin/main"), "one\nTWO");
  });

  test("a pre-push hook sees the commit that lands and not the owner's unfinished edits", async (t) => {
    const w = world(t, { github: true });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    fs.mkdirSync(join(w.root, ".git/hooks"), { recursive: true });
    fs.writeFileSync(join(w.root, ".git/hooks/pre-push"), "#!/bin/sh\nexec sh check.sh\n", { mode: 0o755 });
    w.write({ broken: "the owner is in the middle of something\n" });
    assert.match(await w.lead.tl("go"), /FINISHED/);
  });

  test("a change built on a dropped one can still land, without what was dropped", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { workers } = await begin(w, [change("a"), change("b", { after: ["a"] })]);
    await pass(workers.a, { "a.txt": "a\n" });
    const { b } = await launchAll(w.lead, await w.lead.tl("go"));
    await w.lead.tl(["drop", "a", "the owner does not want it"]);
    await pass(b, { "b.txt": "b\n" });
    let out = await w.lead.tl("go");
    for (let tries = 0; w.change("b").state !== "passed"; tries++) {
      assert.ok(tries < 2, `b comes back every time: ${w.change("b").why}`);
      await w.lead.send(calls(out, "t3_thread_send")[0]);
      const rebase = b.brief.match(/"git (rebase --onto \w+ \w+)"/)?.[1];
      if (rebase) w.gitIn(b.dir, ...rebase.split(" "));
      await pass(b, rebase ? null : { "b.txt": `b${tries}\n` });
      out = await w.lead.tl("go");
    }
    assert.equal(w.gitIn(b.dir, "diff", "--name-only", w.change("b").reviewBase, w.change("b").head), "b.txt");
    w.mergePull(w.github().pulls.length, out.match(/expectedHeadSha":"(\w+)/)[1]);
    assert.match(await w.lead.tl("go"), /FINISHED/);
    w.git("fetch", "-q");
    assert.equal(w.landed("b.txt", "origin/main").slice(0, 1), "b");
    assert.throws(() => w.landed("a.txt", "origin/main"));
  });

  test("a chain across two repositories lands in one go, or go says to run it again", async (t) => {
    const w = world(t);
    const site = w.secondRepository("site");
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

  test("waking up while a pull request waits for the owner does not take 20 seconds each time", async (t) => {
    const workflow = "on:\n  push:\n    branches: [main]\n    paths: [STACK.md]\n";
    const w = world(t, { github: true, settings: { land: "ask" }, files: { ".github/workflows/wiki.yml": workflow } });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.tl("go"), /Ready for the owner/);
    const started = Date.now();
    assert.match(await w.lead.tl("go"), /Ready for the owner/);
    assert.ok(Date.now() - started < 12_000, `took ${Date.now() - started} ms`);
  });

  test("a check that failed once is reported once", async (t) => {
    const w = world(t, {
      github: true,
      settings: {
        land: "ask",
        check: 'test ! -e a.txt || test -e "$TEAMLEAD_MAIN/../ran" || { touch "$TEAMLEAD_MAIN/../ran"; exit 1; }',
      },
    });
    const { workers } = await begin(w, [change("a")]);
    commit(workers.a, { "a.txt": "a\n" });
    await workers.a.refuses("finish", /The checks failed/);
    const [call] = calls(await workers.a.tl("finish"), "delegate_task");
    await submit(await workers.a.launch(call), approval());
    for (let wake = 0; wake < 3; wake++) await w.lead.tl("go");
    const report = await w.lead.tl("report");
    assert.equal(report.match(/while checking a/g)?.length, 1, report);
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
    w.commitAsOwner({ "other.txt": "x\n" }); // So landing has to check again.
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
      return (
        lock &&
        names.some((name) => fs.existsSync(join(landing, name, "other.txt"))) &&
        fs.readdirSync(join(landing, lock)).length
      );
    });
    go.kill("SIGKILL"); // The agent's tool timed out, or the Mac restarted.
    await ended;
    const out = await w.lead.tl("go");
    await w.lead.try(["stop", "end the test"]); // Ends the check that sleeps.
    assert.doesNotMatch(out, /Another landing is running/);
  });

  test("a change that repairs failed checks joins the pull request that waits for it", async (t) => {
    const w = world(t, { github: true });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    w.github((state) => (state.checks = [{ name: "e2e", conclusion: "FAILURE" }]));
    assert.match(await w.lead.tl("go"), /Checks failed on .*pull\/1: e2e/);
    await w.lead.tl("plan", { changes: [change("repair")] });
    const { repair } = await launchAll(w.lead, await w.lead.tl("go"));
    await pass(repair, { "repair.txt": "ok\n" });
    w.github((state) => (state.checks = []));
    assert.match(await w.lead.tl("go"), /FINISHED/);
    assert.equal(w.github().pulls.length, 1);
    w.git("fetch", "-q");
    assert.equal(w.landed("a.txt", "origin/main") + w.landed("repair.txt", "origin/main"), "aok");
  });

  test("a landing checkout that was left damaged is put right", async (t) => {
    const w = world(t);
    w.git("config", "log.showSignature", "true"); // Adds lines to what Git prints about a commit.
    const { workers } = await begin(w, [change("a"), change("b"), change("c")]);
    const landing = async (name, last) => {
      await pass(workers[name], { [`${name}.txt`]: "x\n" });
      assert.match(await w.lead.tl("go"), last ? /FINISHED/ : new RegExp(`LANDED {2}${name}`));
    };
    await landing("a");
    await landing("b"); // On top of a, so the combination is checked in the landing checkout.
    const folder = join(w.env.TEAMLEAD_CACHE, "landing");
    const dir = join(
      folder,
      fs.readdirSync(folder).find((name) => !name.endsWith(".lock")),
    );
    const lock = w.gitIn(dir, "rev-parse", "--path-format=absolute", "--git-path", "index.lock");
    fs.writeFileSync(lock, ""); // Git was killed here.
    w.write({ "owner.txt": "mine\n" });
    w.git("add", "owner.txt");
    w.git("commit", "-qm", "Owner's own commit");
    await until("nothing uses the landing checkout", () => jobs(w).every((job) => job.status !== "running"));
    fs.rmSync(join(lock, ".."), { recursive: true }); // The project was cloned again at the same place.
    await landing("c", true);
  });
});
