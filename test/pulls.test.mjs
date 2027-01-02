import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { join } from "node:path";
import { describe, test } from "./suite.mjs";
import { spawn } from "./tools.mjs";
import {
  afterLandingJob,
  approval,
  basePassed,
  begin,
  calls,
  change,
  checking,
  commit,
  direct,
  free,
  HELD,
  hold,
  hurried,
  jobs,
  landingWait,
  launchAll,
  pass,
  submit,
  TL,
  until,
  waitForLandingJobs,
  word,
  world,
} from "./world.mjs";

const PR = "https://github.com/acme/app/pull/1";
/** Ends a command that hangs, so a loop shows as a failure and not as a test that never ends. */
const within = (ms, promise, what) =>
  Promise.race([promise, new Promise((_, no) => setTimeout(() => no(new Error(what)), ms).unref())]);
/** The GitHub repository of the stand-in. */
const bare = (w) => join(w.env.FAKE_GITHUB, "acme/app.git");
/** What GitHub has on the branch of a pull request. */
const published = (w, number) => w.gitIn(bare(w), "rev-parse", w.github().pulls[number - 1].head);
/** What GitHub says about the checks of every pull request from now on. */
const failing = (w) => w.github((state) => (state.checks = [{ name: "e2e", conclusion: "FAILURE" }]));
const passing = (w) => w.github((state) => (state.checks = []));

/** Lets a pre-push hook find out how it was called. Returns a condition for its script: the push uses force. */
function forced(w) {
  // Git notes the command of each process in a file, and tells a hook the name of the one for the push.
  w.env.GIT_TRACE2_EVENT = join(w.dir, "trace");
  fs.mkdirSync(w.env.GIT_TRACE2_EVENT);
  const command = '"$GIT_TRACE2_EVENT/${GIT_TRACE2_PARENT_SID##*/}"';
  return `! grep -q '"push"' ${command} || grep -qE 'force|"-f"|"[+]' ${command}`;
}

describe("landing through GitHub", { concurrency: 6 }, () => {
  test("passed changes land together through one pull request", async (t) => {
    const w = world(t, { github: true });
    const { workers } = await begin(w, [change("a"), change("b")]);
    await Promise.all([pass(workers.a, { "a.txt": "a\n" }), pass(workers.b, { "b.txt": "b\n" })]);
    const out = await w.lead.goToResult();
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
    assert.match(await w.lead.goToResult(), /1 of 1 changes landed/);
    assert.equal(w.change("a").landed, w.github().pulls[0].merged);
  });

  test("ask mode prepares the pull request and waits for the owner to merge it", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    const out = await w.lead.goToResult();
    assert.match(out, /Ready for the owner: .*pull\/1/);
    assert.deepEqual(
      calls(out).map((call) => call.tool),
      ["link_pull_request", "watch_pull_request"],
    );
    const [merge] = calls(out.replace(/.*let you merge: (.*) and then run go\./, "$1"), "pull_request_merge");
    const [pull] = w.github().pulls;
    assert.equal(merge.input.expectedHeadSha, w.gitIn(`${w.env.FAKE_GITHUB}/acme/app.git`, "rev-parse", pull.head));
    assert.equal(pull.state, "OPEN");
    assert.match(out, /Send what a review finds to the change's worker: node .* retry ID "what it found"/);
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
    const waiting = await w.lead.goToResult();
    assert.match(waiting, /Waiting for checks on .*pull\/1: ci\./);
    w.pushAsSomeoneElse({ "other.txt": "other\n" });
    w.github((state) => (state.checks = [{ name: "ci", conclusion: "SUCCESS" }]));
    assert.match(await w.lead.goToResult(), /FINISHED/);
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
    assert.match(await w.lead.goToResult(), /Checks failed on .*pull\/1: windows/);
    const [message] = calls(await w.lead.tl(["retry", "a", "The windows check needs CRLF."]), "t3_thread_send");
    await w.lead.send(message);
    assert.match(workers.a.brief, /The windows check needs CRLF/);
    commit(workers.a, { "a.txt": "a\r\n" });
    const behind = { headRefOid: published(w, 1), statusCheckRollup: w.github().checks };
    w.github((state) => Object.assign(state, { checks: [], behind }));
    await submit(await workers.a.send(calls(await workers.a.tl("finish"), "t3_thread_send")[0]), approval());
    await workers.a.tl("finish");
    assert.match(await w.lead.goToResult(), /FINISHED/);
    assert.equal(w.github().pulls.length, 1, "the same pull request is used");
  });

  test("a merge whose reply is lost is recognized", async (t) => {
    const w = world(t, { github: true });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    w.github((state) => (state.loseReply = true));
    assert.match(await w.lead.goToResult({ fails: /connection reset/ }), /FINISHED/);
  });

  test("a closed pull request hands its changes to the lead", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await w.lead.goToResult();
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
    await w.lead.goToResult();
    await w.lead.tl(["drop", "a", "changed my mind"]);
    assert.match(await w.lead.goToResult(), /FINISHED[\s\S]*Closed .*pull\/1/);
    assert.equal(w.github().pulls[0].state, "CLOSED");
  });

  test("a version merged while it is being changed again does not swallow the newer work", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "first\n" });
    await w.lead.goToResult();
    const head = w.change("a").head;
    await w.lead.send(calls(await w.lead.tl(["retry", "a", "Say second."]), "t3_thread_send")[0]);
    w.mergePull(1, head);
    assert.match(await w.lead.tl("go"), /a: Fixing/);
    commit(workers.a, { "a.txt": "second\n" });
    await submit(await workers.a.send(calls(await workers.a.tl("finish"), "t3_thread_send")[0]), approval());
    await workers.a.tl("finish");
    assert.match(await w.lead.goToResult(), /pull\/2/);
    w.mergePull(2);
    assert.match(await w.lead.tl("go"), /FINISHED/);
    w.git("fetch", "-q");
    assert.equal(w.landed("a.txt", "origin/main"), "second");
  });

  test("commits that someone else pushed to the landing branch are never overwritten", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await w.lead.goToResult();
    const { head } = w.github().pulls[0];
    const extra = w.git("commit-tree", `origin/${"main"}^{tree}`, "-p", "origin/main", "-m", "theirs");
    w.git("push", "-q", "-f", "origin", `${extra}:refs/heads/${head}`);
    await pass(workers.b, { "b.txt": "b\n" });
    assert.match(await w.lead.tl("go"), /has commits that TeamLead did not push/);
    assert.equal(w.gitIn(`${w.env.FAKE_GITHUB}/acme/app.git`, "rev-parse", head), extra);
  });

  test("a change that was still being checked is not recorded as landed when the owner merges the older pull request", async (t) => {
    const w = world(t, { github: true, files: HELD });
    failing(w);
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.goToResult(), /Checks failed on .*pull\/1: e2e/);
    const { commit: head } = w.run().landings[0];
    await pass(workers.b, { "b.txt": "b\n" });
    hold(w);
    const waiting = await hurried(w.lead).tl("go");
    assert.match(waiting, /Checking a, b together/);
    w.mergePull(1, head);
    free(w);
    const out = await w.lead.goToResult();
    w.git("fetch", "-q");
    assert.equal(w.landed("a.txt", "origin/main"), "a");
    assert.throws(() => w.landed("b.txt", "origin/main"), "b is not on the base branch yet");
    assert.equal(w.change("a").state, "landed");
    assert.equal(w.change("b").state, "passed", out);
    assert.match(out, /Checks failed on .*pull\/2: e2e/);
    assert.equal(w.gitIn(bare(w), "show", `${published(w, 2)}:b.txt`), "b");
  });

  test("a base branch that moves during the check does not make go loop forever", async (t) => {
    const w = world(t, { github: true, files: HELD });
    w.github((state) => (state.strict = true));
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await basePassed(w);
    w.pushAsSomeoneElse({ "first.txt": "1\n" });
    hold(w);
    const move = async () => {
      await checking(w);
      w.pushAsSomeoneElse({ "second.txt": "2\n" });
      free(w);
    };
    // Allow one command deadline per step as well as limiting the number of continuations.
    const going = Promise.all([w.lead.goToResult({ limit: 6 }), move()]);
    try {
      const [out] = await within(6 * 120_000, going, "go never ends");
      assert.match(out, /FINISHED/);
      assert.doesNotMatch(out, /NEEDS YOU/);
      assert.deepEqual(calls(out), [{ tool: "link_pull_request", input: { url: PR } }]);
      assert.equal(w.github().pulls[0].state, "MERGED");
    } finally {
      free(w);
      w.github((state) => {
        if (state.pulls[0]) state.pulls[0].state = "CLOSED"; // Ends the loop, if it got that far.
      });
      await Promise.allSettled([going]);
    }
  });

  test("a base branch that requires a linear history gets the change by squash", async (t) => {
    const w = world(t, { github: true });
    w.github((state) => (state.linear = true));
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.goToResult({ fails: /Merge commits are not allowed/ }), /FINISHED/);
  });

  test("a conflict that only GitHub sees is solved by the merge that was already checked", async (t) => {
    const w = world(t, {
      github: true,
      settings: { land: "ask" },
      files: { ".gitattributes": "NOTES.md merge=union\n", "NOTES.md": "# Notes\n" },
    });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "NOTES.md": "# Notes\n- a\n" });
    assert.match(await w.lead.goToResult(), /Ready for the owner/);
    w.pushAsSomeoneElse({ "NOTES.md": "# Notes\n- other\n" });
    w.github((state) => (state.plainMerge = true));
    const out = await w.lead.goToResult();
    assert.doesNotMatch(out, /keeps moving/);
    assert.match(out, /Ready for the owner/);
  });

  test("after a squash merge a dependent change that edits the same lines lands without a false conflict", async (t) => {
    const w = world(t, { github: true });
    w.github((state) => (state.squash = true));
    const { workers } = await begin(w, [change("a"), change("b", { after: ["a"] })]);
    await pass(workers.a, { "a.txt": "one\ntwo\n" });
    w.github((state) => (state.checks = [{ name: "ci", status: "IN_PROGRESS" }]));
    const { b } = await w.lead.goAndLaunch();
    w.github((state) => (state.checks = []));
    assert.match(await w.lead.goToResult(), /LANDED {2}a/);
    await pass(b, { "a.txt": "one\nTWO\n" });
    const out = await w.lead.goToResult();
    assert.doesNotMatch(out, /conflicts/);
    assert.match(out, /FINISHED/);
    w.git("fetch", "-q");
    assert.equal(w.landed("a.txt", "origin/main"), "one\nTWO");
  });

  test("a pre-push hook sees the commit that lands and not the owner's unfinished edits", async (t) => {
    const w = world(t, { github: true });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    w.beforePush("exec sh check.sh");
    w.write({ broken: "the owner is in the middle of something\n" });
    assert.match(await w.lead.goToResult(), /FINISHED/);
  });

  test("a pre-push hook finds what the check built, and behaves as it does for the owner", async (t) => {
    const files = { ".gitignore": "built\n", "check.sh": "echo x > built\n" };
    const w = world(t, { github: true, files, settings: { land: "push" } });
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n" });
    w.beforePush('test -e built || echo "no build"\ntest -z "$CI" || echo "on a server"\ntest -e built -a -z "$CI"');
    assert.match(await w.lead.goToResult(), /FINISHED/);
  });

  test("setup installs the hooks that a push from the landing checkout needs, as it does for the owner", async (t) => {
    const hook = '#!/bin/sh\n. hooks/_/helper.sh\necho ran >> "$TEAMLEAD_MAIN/../pushes"\n';
    const setup = 'test -n "$CI" || { mkdir -p hooks/_ && touch hooks/_/helper.sh; }'; // Servers need no hooks.
    const files = { ".gitignore": "hooks/_/\n", "hooks/pre-push": hook };
    const w = world(t, { github: true, files, settings: { setup } });
    fs.chmodSync(join(w.root, "hooks/pre-push"), 0o755);
    w.git("add", "--chmod=+x", "hooks/pre-push");
    w.git("commit", "-qm", "Make the pre-push hook executable");
    w.git("push", "-q", "origin", "main");
    w.git("config", "core.hooksPath", "hooks");
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n" });
    const out = await w.lead.goToResult();
    assert.match(out, /FINISHED/);
    assert.equal(w.github().log.filter((entry) => entry === "pr create").length, 1);
    assert.ok(fs.existsSync(join(w.dir, "pushes")), "the hook did not run");
  });

  test("a hook that lacks something in a new checkout is explained", async (t) => {
    const w = world(t, { github: true, files: { ".gitignore": "tool\n" } });
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n" });
    w.beforePush("test -e tool || { echo 'no tool'; exit 1; }");
    assert.match(
      await w.lead.goToResult({ fails: "hook" }),
      /NEEDS YOU\n- Running the pre-push hook of .*app for origin\/teamlead\/.* failed:\nno tool[\s\S]*new checkout[\s\S]*add that to setup: .*config setup/,
    );
    await w.lead.tl(["config", "setup", "touch tool"]);
    assert.match(await w.lead.goToResult(), /FINISHED/);
  });

  test("a pre-push hook does not run while setup still prepares the checkout for it", async (t) => {
    const setup = 'while test -e "$TEAMLEAD_MAIN/../hold"; do sleep 0.1; done; touch tool';
    const settings = { land: "push", check: "none", setup };
    const w = world(t, { github: true, files: { ".gitignore": "tool\n" }, settings });
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n" });
    w.beforePush("test -e tool");
    hold(w);
    for (const look of ["first", "second"]) {
      const out = await hurried(w.lead).tl("go");
      assert.match(
        out,
        /Preparing the checkout for the pre-push hook of .* \((starting|running since).*go again/,
        `the ${look} look`,
      );
    }
    free(w);
    await until("setup ends", () => jobs(w).every((job) => job.status !== "running"));
    assert.match(await w.lead.goToResult(), /FINISHED/);
  });

  for (const land of ["push", "pr"])
    test(`a push that is tried again does not meet what its hook left, and finds what the check builds (${land})`, async (t) => {
      const files = { ".gitignore": "built\nlock/\n", "check.sh": "echo x > built\n" };
      const w = world(t, { github: true, files, settings: { land } });
      const { a } = (await begin(w, [change("a")])).workers;
      await pass(a, { "a.txt": "a\n" });
      w.beforePush(
        `test -e built || { echo 'no build'; exit 1; }\nmkdir lock && test -e ${word(join(w.dir, "repaired"))}`,
      );
      assert.match(await w.lead.goToResult({ fails: "hook" }), /NEEDS YOU\n- Running the pre-push hook .* failed/);
      fs.writeFileSync(join(w.dir, "repaired"), "");
      assert.match(await w.lead.goToResult(), /FINISHED/);
    });

  test("a push that is tried again waits when the checks fail this time", async (t) => {
    const files = { "check.sh": 'test ! -e "$TEAMLEAD_MAIN/../outage"\n' };
    const w = world(t, { github: true, files, settings: { land: "push" } });
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n" });
    w.beforePush("exit 1");
    assert.match(await w.lead.goToResult({ fails: "hook" }), /NEEDS YOU\n- Running the pre-push hook .* failed/);
    fs.writeFileSync(join(w.dir, "outage"), "");
    w.beforePush("exit 0");
    await within(180_000, w.lead.goToResult({ fails: "check" }), "go does not end");
    assert.match(w.change("a").next, /The checks pass in your checkout but fail in a fresh one/);
  });

  test("a hook that forbids force pushes does not stop a landing", async (t) => {
    const w = world(t, { github: true, settings: { land: "push" } });
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n" });
    w.beforePush(`if ${forced(w)}; then echo "never with force"; exit 1; fi`);
    assert.match(await w.lead.goToResult(), /FINISHED/);
  });

  test("a pull request does not bring back what the owner took off the base branch", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n" });
    const before = w.gitIn(bare(w), "rev-parse", "main");
    w.pushAsSomeoneElse({ "temp.txt": "x\n" });
    assert.match(await w.lead.goToResult(), /Ready for the owner: .*pull\/1/);
    w.gitIn(bare(w), "update-ref", "refs/heads/main", before);
    assert.match(await w.lead.goToResult(), /Ready for the owner: .*pull\/2/);
    assert.equal(w.github().pulls[0].state, "CLOSED");
    w.mergePull(2);
    assert.match(await w.lead.tl("go"), /FINISHED/);
    w.git("fetch", "-q");
    assert.throws(() => w.landed("temp.txt", "origin/main"));
  });

  test("a pull request is not offered with what the owner took off the base branch while it was checked", async (t) => {
    const w = world(t, { github: true, files: HELD, settings: { land: "ask" } });
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n" });
    const before = w.gitIn(bare(w), "rev-parse", "main");
    w.pushAsSomeoneElse({ "temp.txt": "x\n" });
    hold(w);
    const going = w.lead.tl("go");
    await checking(w);
    w.gitIn(bare(w), "update-ref", "refs/heads/main", before);
    free(w);
    const [, number] = (await w.lead.goToResult({ out: await going })).match(/Ready for the owner: .*pull\/(\d+)/);
    w.mergePull(number, published(w, number));
    assert.match(await w.lead.tl("go"), /FINISHED/);
    w.git("fetch", "-q");
    assert.throws(() => w.landed("temp.txt", "origin/main"));
  });

  test("a change built on a dropped one can still land, without what was dropped", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { workers } = await begin(w, [change("a"), change("b", { after: ["a"] })]);
    await pass(workers.a, { "a.txt": "a\n" });
    const { b } = await w.lead.goAndLaunch();
    await w.lead.tl(["drop", "a", "the owner does not want it"]);
    await pass(b, { "b.txt": "b\n" });
    let out = await w.lead.goToResult();
    for (let tries = 0; w.change("b").state !== "passed"; tries++) {
      assert.ok(tries < 2, `b comes back every time: ${w.change("b").why}`);
      await w.lead.send(calls(out, "t3_thread_send")[0]);
      const rebase = b.brief.match(/"git (rebase --onto \w+ \w+)"/)?.[1];
      if (rebase) w.gitIn(b.dir, ...rebase.split(" "));
      await pass(b, rebase ? null : { "b.txt": `b${tries}\n` });
      out = await w.lead.goToResult();
    }
    assert.equal(w.gitIn(b.dir, "diff", "--name-only", w.change("b").reviewBase, w.change("b").head), "b.txt");
    w.mergePull(w.github().pulls.length, out.match(/expectedHeadSha":"(\w+)/)[1]);
    assert.match(await w.lead.tl("go"), /FINISHED/);
    w.git("fetch", "-q");
    assert.equal(w.landed("b.txt", "origin/main").slice(0, 1), "b");
    assert.throws(() => w.landed("a.txt", "origin/main"));
  });

  for (const how of ["--merge", "--squash"])
    test(`a landed change that the owner takes back does not return with one that was built on it (${how})`, async (t) => {
      const w = world(t, { github: true, settings: { land: "ask" } });
      const { workers } = await begin(w, [change("a"), change("b", { after: ["a"] })]);
      const before = w.gitIn(bare(w), "rev-parse", "main");
      await pass(workers.a, { "a.txt": "a\n" });
      const { b } = await w.lead.goAndLaunch(); // While a waits for the owner.
      w.mergePull(1, undefined, how);
      assert.match(await w.lead.tl("go"), /LANDED {2}a/);
      w.gitIn(bare(w), "update-ref", "refs/heads/main", before);
      w.git("fetch", "-q");
      await pass(b, { "b.txt": "b\n" });
      await w.lead.send(calls(await w.lead.tl("go"), "t3_thread_send")[0]);
      const [, rebase] = b.brief.match(
        /contains commits of a that are not on main any more\. Run "git (rebase --onto \w+ \w+)"/,
      );
      w.gitIn(b.dir, ...rebase.split(" "));
      await pass(b);
      assert.match(await w.lead.goToResult(), /Ready for the owner: .*pull\/2/);
      const files = w.gitIn(bare(w), "ls-tree", "--name-only", published(w, 2)).split("\n");
      assert.deepEqual([files.includes("a.txt"), files.includes("b.txt")], [false, true]);
    });

  test("a change keeps what it was built on when that landed before the run moved to another branch", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    w.git("push", "-q", "origin", "main:release");
    const { workers } = await begin(w, [change("a"), change("b", { after: ["a"] })]);
    await pass(workers.a, { "a.txt": "a\n" });
    const { b } = await w.lead.goAndLaunch();
    w.mergePull(1);
    assert.match(await w.lead.tl("go"), /LANDED {2}a/);
    await w.lead.tl("config base release");
    await w.lead.tl("plan", { land: "ask" });
    await w.lead.tl(["approve", "into release"]);
    await pass(b, { "b.txt": "b\n" });
    assert.match(await w.lead.goToResult(), /Ready for the owner: .*pull\/2/);
    const files = w.gitIn(bare(w), "ls-tree", "--name-only", published(w, 2)).split("\n");
    assert.ok(files.includes("a.txt") && files.includes("b.txt"), "it needs a to work");
  });

  test("waking up while a pull request waits for the owner does not take 20 seconds each time", async (t) => {
    const workflow = "on:\n  push:\n    branches: [main]\n    paths: [STACK.md]\n";
    const w = world(t, { github: true, settings: { land: "ask" }, files: { ".github/workflows/wiki.yml": workflow } });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.goToResult(), /Ready for the owner/);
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
    assert.equal(calls(await w.lead.goToResult(), "watch_pull_request").length, 1); // T3 stops before this call is made.
    const again = await w.lead.tl("go");
    assert.match(again, /Waiting for checks on .*pull\/1: ci\./);
    assert.match(again, /watch_pull_request \{/, "nothing else wakes the lead");
  });

  test("a change that repairs failed checks joins the pull request that waits for it", async (t) => {
    const w = world(t, { github: true });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    failing(w);
    assert.match(await w.lead.goToResult(), /Checks failed on .*pull\/1: e2e/);
    await w.lead.tl("plan", { changes: [change("repair")] });
    const { repair } = await launchAll(w.lead, await w.lead.tl("go"));
    await pass(repair, { "repair.txt": "ok\n" });
    passing(w);
    assert.match(await w.lead.goToResult(), /FINISHED/);
    assert.equal(w.github().pulls.length, 1);
    w.git("fetch", "-q");
    assert.equal(w.landed("a.txt", "origin/main") + w.landed("repair.txt", "origin/main"), "aok");
  });

  test("a pull request that was pointed at another branch is neither merged nor counted as landed", async (t) => {
    const w = world(t, { github: true });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    w.git("push", "-q", "origin", "main:release");
    w.github((state) => (state.status = "BLOCKED"));
    await w.lead.goToResult();
    w.github((state) => {
      state.pulls[0].base = "release";
      state.status = "CLEAN";
    });
    assert.match(await w.lead.tl("go"), /NEEDS YOU[\s\S]*pull\/1 goes into release now, not into main/);
    assert.equal(w.github().pulls[0].state, "OPEN");
    w.mergePull(1); // Someone merges it there.
    assert.match(await w.lead.tl("go"), /a: .*merged into release, not into main/);
    const message = await w.lead.tl(["retry", "a", "Nothing to change. It only has to go into main."]);
    await w.lead.send(calls(message, "t3_thread_send")[0]);
    assert.match(await workers.a.tl("finish"), /is done/);
    assert.match(await w.lead.goToResult(), /FINISHED/);
    w.git("fetch", "-q");
    assert.equal(w.landed("a.txt", "origin/main"), "a");
  });

  test("dropping one of several changes replaces their open pull request and rewrites nothing", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await pass(workers.b, { "b.txt": "b\n" });
    assert.match(await w.lead.goToResult(), /Ready for the owner: .*pull\/1/);
    const before = published(w, 1);
    await w.lead.tl(["drop", "b", "not now"]);
    const out = await w.lead.goToResult();
    assert.equal(published(w, 1), before, "what was published stays as it was");
    assert.match(
      out,
      /Ready for the owner: .*pull\/2[\s\S]*Closed .*pull\/1|Closed .*pull\/1[\s\S]*Ready for the owner: .*pull\/2/,
    );
    assert.equal(w.github().pulls[0].state, "CLOSED");
    w.mergePull(2);
    assert.match(await w.lead.tl("go"), /FINISHED/);
    w.git("fetch", "-q");
    assert.equal(w.landed("a.txt", "origin/main"), "a");
    assert.throws(() => w.landed("b.txt", "origin/main"));
  });

  test("a change that joins a waiting pull request is added to what is published", async (t) => {
    const w = world(t, { github: true });
    const { workers } = await begin(w, [change("a"), change("b")]);
    w.pushAsSomeoneElse({ "one.txt": "1\n" }); // So that a merge is published, and not just the branch of a.
    w.github((state) => (state.strict = true));
    failing(w);
    await pass(workers.a, { "a.txt": "a\n" });
    await w.lead.goToResult();
    const before = published(w, 1);
    w.pushAsSomeoneElse({ "two.txt": "2\n" });
    await pass(workers.b, { "b.txt": "b\n" });
    assert.equal(w.change("b").next, "Lands next");
    assert.match(await w.lead.goToResult(), /Checks failed on .*pull\/1: e2e\. .* If one of a, b caused it/);
    assert.equal(w.github().pulls.length, 1);
    w.gitIn(bare(w), "merge-base", "--is-ancestor", before, published(w, 1)); // Fails when history was rewritten.
  });

  test("a finished change says which change it waits for", async (t) => {
    const w = world(t, { github: true });
    w.github((state) => (state.checks = [{ name: "ci", status: "IN_PROGRESS" }]));
    const { workers } = await begin(w, [change("a"), change("b", { after: ["a"] })]);
    await pass(workers.a, { "a.txt": "a\n" });
    const { b } = await w.lead.goAndLaunch();
    await direct(w, "a", "The review found a typo.");
    await pass(b, { "b.txt": "b\n" });
    assert.equal(w.change("b").next, "Lands after a");
  });

  test("with ask, a pull request keeps its changes and gets their fixes, and a later change goes into the next one", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { a, b, c } = (await begin(w, [change("a"), change("b"), change("c")])).workers;
    await pass(a, { "a.txt": "a\n" });
    await pass(b, { "b.txt": "b\n" });
    assert.match(await w.lead.goToResult(), /Ready for the owner: .*pull\/1 \(Change a; Change b\)/);
    const before = published(w, 1);
    await pass(c, { "c.txt": "c\n" });
    await w.lead.tl("go");
    assert.equal(w.change("c").next, `Lands after ${PR}`);
    failing(w);
    assert.match(await w.lead.tl("go"), /Checks failed on .*pull\/1: e2e\. .* no other change joins this pull request/);
    await direct(w, "a", "The test e2e needs another text.");
    assert.equal(w.change("b").next, "Its pull request waits for a new version of another change in it");
    assert.deepEqual([published(w, 1), w.github().pulls.map((pull) => pull.state)], [before, ["OPEN"]]);
    passing(w);
    await pass(a, { "a.txt": "better\n" });
    assert.match(await w.lead.goToResult(), /Ready for the owner: .*pull\/1 \(Change a; Change b\)/);
    w.gitIn(bare(w), "merge-base", "--is-ancestor", before, published(w, 1)); // Fails when history was rewritten.
    assert.equal(w.gitIn(bare(w), "show", `${published(w, 1)}:a.txt`), "better");
    w.mergePull(1);
    assert.match(await w.lead.goToResult(), /LANDED {2}a, b [\s\S]*Ready for the owner: .*pull\/2 \(Change c\)/);
  });

  /** A run whose change a has an open pull request when somebody breaks the base branch. Returns what repairs that. */
  async function broken(t, land) {
    const w = world(t, { github: true, settings: { land } });
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n" });
    w.github((state) => (state.checks = [{ name: "ci", status: "IN_PROGRESS" }]));
    await w.lead.goToResult();
    passing(w);
    w.pushAsSomeoneElse({ broken: "x\n" });
    assert.match(await w.lead.goToResult({ fails: "check" }), /The checks fail on main itself, so nothing can land/);
    const repair = async () => {
      await w.lead.tl("plan", { changes: [change("repair")] });
      const { repair } = await launchAll(w.lead, await w.lead.tl("go --anyway"));
      w.gitIn(repair.cwd, "rm", "-q", "broken");
      w.gitIn(repair.cwd, "commit", "-qm", "Repair");
      await pass(repair);
    };
    return { w, a, repair };
  }
  const titles = (w) => w.github().pulls.map(({ title, state }) => `${title}: ${state}`);

  test("a repair of the base branch joins a pull request that cannot merge without it", async (t) => {
    const { w, repair } = await broken(t, "pr");
    await repair();
    assert.match(await w.lead.goToResult({ fails: "check" }), /FINISHED/);
    assert.deepEqual(titles(w), ["Improve the app: MERGED"]);
  });

  test("a pull request stays open when the repair that should land before it is dropped", async (t) => {
    const w = world(t, { github: true, files: HELD });
    const { a, b } = (await begin(w, [change("a"), change("b")])).workers;
    await pass(a, { "base.txt": "a\n" });
    w.github((state) => (state.checks = [{ name: "ci", status: "IN_PROGRESS" }]));
    await w.lead.goToResult();
    await pass(b, { "b.txt": "b\n" });
    w.pushAsSomeoneElse({ broken: "x\n" });
    await w.lead.tl("plan", { changes: [change("fix", { after: ["b"] })] });
    const { fix } = await launchAll(w.lead, await w.lead.tl("go --anyway"));
    w.gitIn(fix.cwd, "rm", "-q", "broken");
    await pass(fix, { "base.txt": "fix\n" });
    hold(w);
    const going = w.lead.tl("go");
    await checking(w);
    const dropping = w.lead.tl(["drop", "fix", "not now"]);
    await until("fix is dropped", () => w.change("fix").state === "dropped");
    free(w);
    await Promise.all([going, dropping]);
    assert.deepEqual(titles(w), ["Change a: OPEN"]);
  });

  test("with ask, a new pull request with the repair takes the place of one that cannot merge without it", async (t) => {
    const { w, repair } = await broken(t, "ask");
    await repair();
    assert.match(
      await w.lead.goToResult({ fails: "check" }),
      /Ready for the owner: .*pull\/2 \(Change a; Change repair\)/,
    );
    assert.deepEqual(titles(w), ["Change a: CLOSED", "Improve the app: OPEN"]);
    w.mergePull(2);
    assert.match(await w.lead.tl("go"), /FINISHED/);
  });

  test("with ask, a repair of the base branch does not wait for a change that needs it to pass its checks", async (t) => {
    const { w, a, repair } = await broken(t, "ask");
    await direct(w, "a", "Use what is new on main.");
    w.gitIn(a.cwd, "merge", "-q", "origin/main");
    assert.match((await a.try("finish")).out, /The checks failed/);
    await repair();
    assert.match(await w.lead.goToResult({ fails: "check" }), /Ready for the owner: .*pull\/2 \(Change repair\)/);
    w.mergePull(2);
    assert.match(await w.lead.tl("go"), /LANDED {2}repair/);
    w.gitIn(a.cwd, "fetch", "-q");
    w.gitIn(a.cwd, "merge", "-q", "origin/main");
    await pass(a);
    assert.match(await w.lead.goToResult(), /Ready for the owner: .*pull\/3 \(Change a\)/);
  });

  /** Runs a shell script before Git's side on GitHub answers. It finds the command of that side in $*. */
  function whenConnecting(w, script) {
    const ssh = join(fs.mkdtempSync(join(w.dir, "ssh-")), "ssh");
    fs.writeFileSync(ssh, `#!/bin/sh\n${script}\nexec ${w.env.GIT_SSH_COMMAND} "$@"\n`, { mode: 0o755 });
    w.env.GIT_SSH_COMMAND = word(ssh);
  }

  /** Has GitHub refuse what is pushed there. Returns a function that ends this. */
  function refusing(w, why) {
    const hook = join(bare(w), "hooks/pre-receive");
    fs.writeFileSync(hook, `#!/bin/sh\necho '${why}'\nexit 1\n`, { mode: 0o755 });
    return () => fs.rmSync(hook);
  }

  /** What a command has to do to wait while "hold" exists, and to show that it got there. */
  const waiting = (w) =>
    `echo x >> ${word(join(w.dir, "sending"))}\nwhile test -e ${word(join(w.dir, "hold"))}; do sleep 0.1; done\n`;
  // These tests must stop or kill the same go that is publishing. Its ordinary deadline
  // spans several jobs. Give each step its own stall guard and notice any early return.
  const pausing = (w) => w.agent(w.lead.thread, w.root, { TEAMLEAD_WAIT: "600" });
  const pause = (w) => pausing(w).tl("go");
  async function reached(w, going) {
    const marker = join(w.dir, "sending");
    let failure;
    if (!(going instanceof Promise) && (going.exitCode !== null || going.signalCode !== null))
      assert.fail(`go ended before reaching the publication pause: ${going.exitCode ?? going.signalCode}`);
    const done = going instanceof Promise ? going : once(going, "exit");
    done.then(
      (out) => (failure = new Error(`go ended before reaching the publication pause: ${out}`)),
      (error) => (failure = error),
    );
    while (!fs.existsSync(marker)) {
      const before = starts(w);
      await until("go starts the next job or reaches the publication pause", () => {
        if (failure) throw failure;
        return fs.existsSync(marker) || starts(w) !== before;
      });
    }
  }
  /** How often a job has begun so far. */
  const starts = (w) => jobs(w).reduce((sum, job) => sum + job.number, 0);

  /**
   * A run with two changes whose go, as start runs it, waits at one point of publishing the first one: in the project's
   * pre-push hook ("hook"), where the push to the base branch ("push") or to the branch of a pull request ("branch")
   * connects, in a call of gh, or in the next fetch "after" one of them.
   */
  async function sending(t, start = pause, at = "push") {
    const w = world(t, { github: true, settings: { land: ["hook", "push"].includes(at) ? "push" : "pr" } });
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await basePassed(w);
    const point = at.replace("after ", "");
    const then = at === point ? waiting(w) : `touch ${word(join(w.dir, "called"))}\n`;
    if (point === "hook") w.beforePush(then);
    else if (["push", "branch"].includes(point)) whenConnecting(w, `case "$*" in *receive-pack*) ${then} ;; esac`);
    else w.github((state) => (state.during = { [point]: then }));
    if (at !== point)
      whenConnecting(
        w,
        `case "$*" in *upload-pack*) test ! -e ${word(join(w.dir, "called"))} || { ${waiting(w)}} ;; esac`,
      );
    hold(w);
    const going = start(w);
    await reached(w, going);
    return { w, going };
  }

  test("stop says when a push is already under way, and what it brought is recorded", async (t) => {
    const { w, going } = await sending(t);
    const stopped = await w.lead.tl(["stop", "wait"]);
    free(w);
    const out = await going;
    assert.match(stopped, /already under way in .*may still land/);
    assert.match(out, /LANDED {2}a[\s\S]*The run is stopped/);
    assert.deepEqual([w.change("a").state, w.run().phase], ["landed", "stopped"]);
  });

  test("what the owner takes off the base branch while a hook runs does not return with the push", async (t) => {
    let before;
    const { w, going } = await sending(
      t,
      (w) => {
        before = w.gitIn(bare(w), "rev-parse", "main");
        w.pushAsSomeoneElse({ "temp.txt": "x\n" });
        return pause(w);
      },
      "hook",
    );
    w.gitIn(bare(w), "update-ref", "refs/heads/main", before);
    free(w);
    assert.match(await w.lead.goToResult({ out: await going, fails: /stale info/ }), /LANDED {2}a/);
    w.git("fetch", "-q");
    assert.equal(w.landed("a.txt", "origin/main"), "a");
    assert.throws(() => w.landed("temp.txt", "origin/main"), "the owner had taken it back");
  });

  for (const hook of ["no hook", "a hook", "a hook that forbids force pushes"])
    test(`what the owner takes off the base branch while a push connects does not return with it (${hook})`, async (t) => {
      const w = world(t, { github: true, settings: { land: "push" } });
      const { a } = (await begin(w, [change("a")])).workers;
      await pass(a, { "a.txt": "a\n" });
      const before = w.gitIn(bare(w), "rev-parse", "main");
      w.pushAsSomeoneElse({ "temp.txt": "x\n" });
      whenConnecting(
        w,
        `case "$*" in *receive-pack*) git -C ${word(bare(w))} update-ref refs/heads/main ${before} ;; esac`,
      );
      const forbids = `if ${forced(w)}; then echo 'no force pushes'; exit 1; fi\n`;
      const ran = `echo ran >> ${word(join(w.dir, "hooks"))}\n`;
      if (hook !== "no hook") w.beforePush(ran + (hook === "a hook" ? "" : forbids));
      const out = await w.lead.goToResult({ fails: /stale info/ });
      assert.match(out, /FINISHED/);
      w.git("fetch", "-q");
      assert.equal(w.landed("a.txt", "origin/main"), "a");
      assert.throws(() => w.landed("temp.txt", "origin/main"), "the owner had taken it back");
      // Once for what the owner had changed meanwhile, and once for what landed.
      if (hook !== "no hook") assert.equal(fs.readFileSync(join(w.dir, "hooks"), "utf8"), "ran\nran\n");
    });

  for (const end of [
    ["stop", "wait"],
    ["drop", "a", "the owner does not want it"],
  ])
    for (const [at, { pulls = 1, merges = 0, late = merges > 0 }] of Object.entries({
      branch: { pulls: 0, late: true },
      "after branch": { pulls: 0 },
      "pr create": { late: true },
      "repo view": {},
      "after repo view": {},
      "pr merge": { merges: 1 },
      "after pr merge": { merges: 1 },
    }))
      test(`nothing more is sent when ${end[0]} comes while go waits for GitHub (${at})`, async (t) => {
        const start = (w) => {
          w.github((state) => (state.linear = true)); // The first way to merge is refused, and another one would work.
          return pause(w);
        };
        const { w, going } = await sending(t, start, at);
        const said = await w.lead.tl(end);
        free(w);
        const out = await going;
        assert.doesNotMatch(out, /LANDED/);
        if (end[0] === "drop") {
          const result = await w.lead.goToResult({ out, fails: /Merge commits are not allowed/ });
          assert.doesNotMatch(result, /LANDED|NEEDS YOU/);
        } else if (landingWait(out)) {
          await waitForLandingJobs(w, /Merge commits are not allowed/);
        }
        const github = w.github();
        assert.equal((github.log ?? []).filter((entry) => entry === "pr merge").length, merges);
        assert.deepEqual(
          github.pulls.map((pull) => pull.state),
          Array(pulls).fill(end[0] === "stop" ? "OPEN" : "CLOSED"),
        );
        assert.equal(/already under way/.test(said), late, said);
      });

  for (const land of ["push", "pr"])
    test(`stop ends a pre-push hook that is still at work, and nothing is sent until the run continues (${land})`, async (t) => {
      const files = { "check.sh": `test -e a.txt || {\n${HELD["check.sh"]}}\n` };
      const w = world(t, { github: true, files, settings: { land } });
      hold(w);
      const { a } = (await begin(w, [change("a")])).workers;
      await pass(a, { "a.txt": "a\n" });
      await checking(w);
      free(w);
      await basePassed(w);
      w.beforePush(waiting(w));
      hold(w);
      const going = pause(w);
      await reached(w, going);
      const said = await w.lead.tl(["stop", "wait"]);
      assert.doesNotMatch(said, /under way/);
      assert.match(await going, /The run is stopped/);
      assert.ok(
        jobs(w).every((job) => job.status !== "running"),
        "the hook still runs",
      );
      assert.equal(w.gitIn(bare(w), "for-each-ref", "--format=%(refname)"), "refs/heads/main");
      assert.throws(() => w.gitIn(bare(w), "show", "main:a.txt"));
      free(w);
      assert.match(await w.lead.tl(["continue", "go on"]), /1 of 1 changes landed/);
    });

  for (const end of ["stop", "drop"])
    test(`a change does not join an open pull request when ${end} comes while the hook looks at it`, async (t) => {
      const w = world(t, { github: true });
      failing(w);
      const { a, b } = (await begin(w, [change("a"), change("b")])).workers;
      await pass(a, { "a.txt": "a\n" });
      await w.lead.goToResult();
      const before = published(w, 1);
      await pass(b, { "b.txt": "b\n" });
      await basePassed(w);
      w.beforePush(waiting(w));
      hold(w);
      const going = pause(w);
      await reached(w, going);
      await w.lead.tl(end === "stop" ? ["stop", "wait"] : ["drop", "b", "the owner does not want it"]);
      free(w);
      await going;
      const [pull, ...more] = w.github().pulls;
      assert.deepEqual([pull.state, pull.title, published(w, 1), more], ["OPEN", "Change a", before, []]);
    });

  test("what was added to a pull request is named in it, also when GitHub did not take that at first", async (t) => {
    const w = world(t, { github: true });
    failing(w);
    const { a, b } = (await begin(w, [change("a"), change("b")])).workers;
    await pass(a, { "a.txt": "a\n" });
    await w.lead.goToResult();
    await pass(b, { "b.txt": "b\n" });
    w.github((state) => (state.failOnce = { "pr edit": "HTTP 502: Bad Gateway" }));
    assert.match(await w.lead.goToResult(), /Checks failed on .*pull\/1: e2e\. .* If one of a, b caused it/);
    assert.equal(w.github().pulls[0].title, "Change a");
    await w.lead.tl("go");
    const [pull] = w.github().pulls;
    assert.equal(pull.title, "Improve the app");
    assert.match(pull.body, /\*\*Change a\.\*\*[\s\S]*\*\*Change b\.\*\*/);
    w.github((state) => (state.log = []));
    await w.lead.tl("go");
    assert.ok(!w.github().log.includes("pr edit"), "it was written again although nothing had changed");
  });

  test("stop names a pull request that a merge queue still has, and continue tells that it landed", async (t) => {
    const w = world(t, { github: true });
    w.github((state) => (state.queue = true));
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n" });
    assert.match(await w.lead.goToResult(), /It can be in a merge queue/);
    assert.match(await w.lead.tl(["stop", "not now"]), /pull\/1 stays open\..*merge queue/);
    w.github((state) => delete state.queue);
    w.mergePull(1);
    assert.match(await w.lead.tl(["continue", "go on"]), /1 of 1 changes landed/);
  });

  for (const both of [false, true])
    test(`retry ${both ? "does not name a pull request that is replaced" : "names the pull request that has the version before"}`, async (t) => {
      const w = world(t, { github: true });
      w.github((state) => (state.queue = true));
      const { a, b } = (await begin(w, [change("a"), change("b")])).workers;
      await pass(a, { "a.txt": "a\n" });
      if (both) await pass(b, { "b.txt": "b\n" });
      await w.lead.goToResult();
      const out = await w.lead.tl(["retry", "a", "The owner does not want this text."]);
      assert.equal(/pull\/1 stays open\..*merge queue/.test(out), !both, out);
      assert.equal(w.github().pulls[0].state, both ? "CLOSED" : "OPEN");
    });

  test("drop names a finished change of another repository that was planned after it", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const plan = [change("a"), change("b", { repo: w.secondRepository("site"), after: ["a"] })];
    const { a } = (await begin(w, plan)).workers;
    await pass(a, { "a.txt": "a\n" });
    const { b } = await w.lead.goAndLaunch();
    await pass(b, { "b.txt": "b\n" });
    assert.match(await w.lead.tl(["drop", "a", "not now"]), /b was planned after it and will go on without it/);
  });

  test("a stop during the check after a landing says nothing about the base branch, which is checked later", async (t) => {
    const w = world(t, { github: true, files: HELD, settings: { land: "ask" } });
    const { a } = (await begin(w, [change("a"), change("b")])).workers;
    await pass(a, { "a.txt": "a\n" });
    await w.lead.goToResult();
    w.mergePull(1);
    w.pushAsSomeoneElse({ "other.txt": "x\n" });
    hold(w);
    const going = w.lead.tl("go");
    await checking(w);
    await w.lead.tl(["stop", "wait"]);
    free(w);
    assert.doesNotMatch(await going, /fails the checks/);
    assert.equal(w.run().verify.length, 1);
    await w.lead.tl(["continue", "go on"]);
    assert.deepEqual(w.run().verify, []);
  });

  for (const land of ["push", "pr"])
    test(`only the branch is pushed where Git is set to send tags along (${land})`, async (t) => {
      const w = world(t, { github: true, settings: { land } });
      w.gitIn(w.dir, "config", "--global", "push.followTags", "true");
      const { a } = (await begin(w, [change("a")])).workers;
      commit(a, { "a.txt": "a\n" });
      w.gitIn(a.dir, "tag", "-a", "v9", "-m", "made by the worker");
      await pass(a);
      assert.match(await w.lead.goToResult(), /1 of 1 changes landed/);
      assert.equal(w.gitIn(bare(w), "tag"), "");
    });

  test("a push that arrived is recorded at once, also when its answer was lost", async (t) => {
    const w = world(t, { github: true, settings: { land: "push" } });
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n" });
    // GitHub's side is killed as soon as the push has arrived, before it can say so.
    const [arrived, cut] = ["arrived", "cut"].map((name) => word(join(w.dir, name)));
    const hook = `#!/bin/sh\ntouch ${arrived}\nwhile test ! -e ${cut}; do sleep 0.1; done\n`;
    fs.writeFileSync(join(bare(w), "hooks/post-receive"), hook, { mode: 0o755 });
    const side = `exec 3<&0; ${w.env.GIT_SSH_COMMAND} "$@" <&3 3<&- & side=$!
while test ! -e ${arrived} && kill -0 $side 2>/dev/null; do sleep 0.1; done
test -e ${arrived} || { wait $side; exit; }
kill -9 $side; touch ${cut}; exit 1`;
    whenConnecting(w, `case "$*" in *receive-pack*) ${side} ;; esac`);
    assert.match(
      await w.lead.goToResult({ fails: /unexpected disconnect|remote end hung up/ }),
      /1 of 1 changes landed/,
    );
  });

  test("a landing that was stopped while its branch was being pushed goes on from there", async (t) => {
    const { w, going } = await sending(t, undefined, "branch");
    await w.lead.tl(["stop", "wait"]);
    free(w);
    await going;
    assert.deepEqual(w.github().pulls, []);
    assert.match(await w.lead.tl(["continue", "go on"]), /LANDED {2}a/);
    assert.equal(w.github().pulls.length, 1);
  });

  test("drop says when a push is already under way", async (t) => {
    const { w, going } = await sending(t);
    const dropped = await w.lead.tl(["drop", "a", "the owner does not want it"]);
    free(w);
    assert.match(dropped, /already under way in .*may still land/);
    assert.match(await w.lead.goToResult({ out: await going }), /LANDED {2}a/);
    assert.doesNotMatch(await w.lead.tl(["drop", "b", "not needed"]), /under way/);
  });

  /** A go that can be ended as an agent's tool does it when its time is over. */
  const begun = (w) => spawn(process.execPath, [TL, "go"], { cwd: w.root, env: pausing(w).shell, stdio: "ignore" });
  async function kill(going) {
    const ended = once(going, "exit");
    assert.ok(going.kill("SIGKILL"), "go ended before it could be interrupted");
    await ended;
  }

  /** A run as sending makes it, whose go was ended at that point. */
  async function cutOff(t, at) {
    const { w, going } = await sending(t, begun, at);
    await kill(going);
    return w;
  }

  for (const [at, dropped] of [
    ["hook", false],
    ["push", true],
    ["push", false],
    ["branch", false],
    ["pr merge", true],
    ["pr merge", false],
  ])
    test(`what outlives its go is waited for and not repeated (${at}${dropped ? ", dropped" : ""})`, async (t) => {
      const w = await cutOff(t, at);
      await w.lead.tl(["drop", "b", "not needed"]);
      if (dropped) await w.lead.tl(["drop", "a", "the owner does not want it"]);
      const out = await hurried(w.lead).tl("go");
      assert.match(
        out,
        /(The pre-push hook of .* is at work|A push from .* is under way|The merge of .*pull\/1 is under way) \(running since .*go again to continue/,
      );
      assert.doesNotMatch(out, /FINISHED|LANDED/);
      free(w);
      assert.match(await w.lead.goToResult(), /FINISHED[\s\S]*1 of 2 changes landed/);
      assert.equal(fs.readFileSync(join(w.dir, "sending"), "utf8"), "x\n", "it ran more than once");
    });

  for (const dropped of [true, false])
    test(`a pull request whose go was cut off while it opened it is ${dropped ? "closed when its change is dropped" : "used"}`, async (t) => {
      const w = await cutOff(t, "pr create");
      await w.lead.tl(["drop", "b", "not needed"]);
      if (dropped) await w.lead.tl(["drop", "a", "the owner does not want it"]);
      assert.match(
        await hurried(w.lead).tl("go"),
        /A new pull request in acme\/app is under way \(running since .*go again to continue/,
      );
      free(w);
      const out = await w.lead.goToResult();
      assert.equal(w.github().log.filter((entry) => entry === "pr create").length, 1);
      assert.match(
        out,
        dropped ? /FINISHED[\s\S]*Closed .*pull\/1\. Dropped: a\./ : /FINISHED[\s\S]*1 of 2 changes landed/,
      );
      assert.deepEqual(
        w.github().pulls.map((pull) => pull.state),
        [dropped ? "CLOSED" : "MERGED"],
      );
    });

  test("go names a pull request that opened after the run was stopped", async (t) => {
    const w = await cutOff(t, "pr create");
    assert.match(await w.lead.tl(["stop", "wait"]), /already under way in .*open its pull request/);
    free(w);
    const out = await w.lead.tl("go");
    assert.deepEqual(
      calls(out).map(({ tool, input }) => [tool, input.url]),
      [["link_pull_request", PR]],
    );
    assert.match(out, /The run is stopped/);
  });

  for (const [what, decide, says] of [
    ["merged", (w) => w.mergePull(1, undefined, "--squash"), /FINISHED[\s\S]*1 of 2 changes landed/],
    [
      "closed",
      (w) => w.github((state) => (state.pulls[0].state = "CLOSED")),
      /a: Its pull request was closed without merging: .*pull\/1/,
    ],
  ])
    test(`a pull request that the owner ${what} before the next go is found, also when its go was cut off`, async (t) => {
      const w = await cutOff(t, "pr create");
      await w.lead.tl(["drop", "b", "not needed"]);
      free(w);
      await until("it is open", () => w.github().pulls.length === 1);
      decide(w);
      assert.match(await w.lead.tl("go"), says);
      assert.equal(w.github().pulls.length, 1);
    });

  test("a pull request that TeamLead closes is closed once, also when its go is cut off, and not taken for the owner's decision", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { a, b } = (await begin(w, [change("a"), change("b")])).workers;
    await pass(a, { "a.txt": "a\n" });
    await pass(b, { "b.txt": "b\n" });
    await w.lead.goToResult();
    await w.lead.tl(["drop", "b", "not now"]);
    w.github((state) => (state.during = { "pr close": waiting(w) }));
    hold(w);
    const going = begun(w);
    await reached(w, going);
    await kill(going);
    const again = await within(120_000, hurried(w.lead).tl("go"), "go waits for a second request");
    assert.match(again, /The closing of .*pull\/1 is under way .* go again to continue/);
    assert.doesNotMatch(await w.lead.tl(["stop", "lunch"]), /already under way/);
    free(w);
    await until("it is closed", () => w.github().pulls[0].state === "CLOSED");
    assert.match(await w.lead.tl(["continue", "go on"]), /Ready for the owner: .*pull\/2 \(Change a\)/);
    assert.equal(w.github().log.filter((line) => line === "pr close").length, 1, "it was closed twice");
  });

  test("a push that failed after its go was cut off is tried again by the next one", async (t) => {
    const w = await cutOff(t);
    const accept = refusing(w, "too late in the day");
    free(w);
    await until("the push ends", () => jobs(w).every((job) => job.status !== "running"));
    assert.match(await w.lead.tl("go"), /NEEDS YOU\n- Pushing to origin\/main was refused:[\s\S]*too late in the day/);
    accept();
    assert.match(await w.lead.goToResult(), /LANDED {2}a/);
  });

  for (const land of ["push", "pr"])
    test(`a push that is tried again asks the hook again (${land})`, async (t) => {
      const w = world(t, { github: true, settings: { land } });
      const { a } = (await begin(w, [change("a")])).workers;
      await pass(a, { "a.txt": "a\n" });
      w.beforePush("exit 0");
      const accept = refusing(w, "not now");
      assert.match(await w.lead.goToResult({ fails: /not now/ }), /NEEDS YOU\n- Pushing .* was refused:[\s\S]*not now/);
      const checks = () => jobs(w).filter((job) => job.kind === "check");
      const before = checks();
      accept();
      w.beforePush("echo 'the release is frozen'\nexit 1");
      assert.match(
        await w.lead.goToResult({ fails: "hook" }),
        /NEEDS YOU\n- Running the pre-push hook .* failed:\nthe release is frozen/,
      );
      assert.deepEqual(checks(), before, "the checks were repeated");
      assert.equal(w.gitIn(bare(w), "for-each-ref", "--format=%(refname)"), "refs/heads/main");
      assert.throws(() => w.gitIn(bare(w), "show", "main:a.txt"));
    });

  test("a hook that failed after its go was cut off is reported before anything is tried again", async (t) => {
    const w = await cutOff(t, "hook");
    const hook = join(w.root, ".git/hooks/pre-push");
    fs.appendFileSync(hook, "echo 'too late in the day'\nexit 1\n"); // A shell reads a script as it goes.
    free(w);
    await until("the hook ends", () => jobs(w).every((job) => job.status !== "running"));
    const ran = starts(w);
    assert.match(await w.lead.tl("go"), /NEEDS YOU\n- Running the pre-push hook .* failed:\ntoo late in the day/);
    assert.equal(starts(w), ran, "the checks were repeated first");
    fs.writeFileSync(hook, "#!/bin/sh\n");
    assert.match(await w.lead.goToResult(), /LANDED {2}a/);
  });

  test("a push that outlives its go is mentioned when its change is dropped, and recorded", async (t) => {
    const w = await cutOff(t);
    assert.equal(w.change("a").next, "On its way to the base branch");
    const dropped = await w.lead.tl(["drop", "a", "the owner does not want it"]);
    assert.match(dropped, /already under way in .*may still land/);
    free(w);
    const arrived = () => w.gitIn(bare(w), "ls-tree", "--name-only", "main").includes("a.txt");
    await until("the push arrives", arrived);
    assert.match(await w.lead.tl("go"), /LANDED {2}a/);
  });

  for (const refused of [false, true])
    test(`after a stop, go tells how a push ended that ${refused ? "was refused" : "arrived"}, and starts nothing`, async (t) => {
      const w = await cutOff(t);
      await w.lead.tl(["stop", "wait"]);
      assert.match(await hurried(w.lead).tl("go"), /A push from .* is under way .* go again to see how it ends/);
      const accept = refused ? refusing(w, "no") : () => {};
      free(w);
      await until("the push ends", () => jobs(w).every((job) => job.status !== "running"));
      accept();
      w.pushAsSomeoneElse({ "other.txt": "x\n" }); // What is on the branch now was never checked.
      const ran = starts(w);
      const out = await w.lead.tl("go");
      assert.match(out, refused ? /^STATUS[\s\S]*The run is stopped/ : /^LANDED {2}a[\s\S]*The run is stopped/);
      assert.deepEqual([calls(out), w.run().phase], [[], "stopped"]);
      assert.equal(w.change("a").state, refused ? "passed" : "landed");
      assert.match((await w.lead.try("go")).out, /The run is stopped/);
      assert.equal(starts(w), ran, "something was started");
    });

  for (const moved of [false, true])
    test(`a stopped run that is given up closes its pull request and ends${moved ? ", also when its remote has another address now" : ""}`, async (t) => {
      const w = world(t, { github: true, settings: { land: "ask" } });
      const { workers } = await begin(w, [change("a")]);
      await pass(workers.a, { "a.txt": "a\n" });
      await w.lead.goToResult();
      await w.lead.tl(["stop", "wait"]);
      if (moved) {
        w.git("clone", "-q", "--bare", w.root, join(w.env.FAKE_GITHUB, "acme/next.git"));
        w.git("remote", "set-url", "origin", "git@github.com:acme/next.git");
      }
      await w.lead.tl(["drop", "a", "the owner changed their mind"]);
      assert.match(await w.lead.tl("go"), /FINISHED[\s\S]*Closed .*pull\/1\. Dropped: a\./);
      assert.equal(w.github().pulls[0].state, "CLOSED");
    });

  test("a remote that gets another address while go checks receives nothing", async (t) => {
    const w = world(t, { github: true, files: HELD, settings: { land: "push" } });
    const other = join(w.env.FAKE_GITHUB, "acme/other.git");
    w.git("clone", "-q", "--bare", w.root, other);
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    w.pushAsSomeoneElse({ "other.txt": "x\n" }); // So landing has to check again.
    hold(w);
    const going = w.lead.tl("go");
    await checking(w);
    w.git("remote", "set-url", "origin", "git@github.com:acme/other.git");
    free(w);
    assert.match(await going, /NEEDS YOU\n- origin is acme\/other now, and the owner approved acme\/app/);
    assert.throws(() => w.gitIn(other, "show", "main:a.txt"));
  });

  for (const [land, way, says] of [
    ["push", [], /NEEDS YOU\n- origin is acme\/other now, and the owner approved acme\/app/],
    ["pr", ["--push"], /NEEDS YOU\n- Remote origin fetches from .*acme\/app\.git and pushes to .*acme\/other\.git/],
  ])
    test(`a remote that gets another address while a hook runs receives nothing (${[land, ...way].join(" ")})`, async (t) => {
      const w = world(t, { github: true, settings: { land } });
      const other = join(w.env.FAKE_GITHUB, "acme/other.git");
      w.git("clone", "-q", "--bare", w.root, other);
      const { a } = (await begin(w, [change("a")])).workers;
      await pass(a, { "a.txt": "a\n" });
      const refs = () => [other, bare(w)].map((dir) => w.gitIn(dir, "for-each-ref"));
      const before = refs();
      await basePassed(w);
      w.beforePush(waiting(w));
      hold(w);
      const going = pause(w);
      await reached(w, going);
      w.git("remote", "set-url", ...way, "origin", "git@github.com:acme/other.git");
      free(w);
      assert.match(await going, says);
      assert.deepEqual(refs(), before);
    });

  test("a run ends with its report also when its remote leads somewhere else by then", async (t) => {
    const w = world(t, { github: true, settings: { land: "push" } });
    const { a } = (await begin(w, [change("a"), change("b")])).workers;
    await pass(a, { "a.txt": "a\n" });
    assert.match(await w.lead.goToResult(), /LANDED {2}a/);
    w.git("remote", "set-url", "--push", "origin", "git@github.com:acme/other.git");
    await w.lead.tl(["drop", "b", "not needed"]);
    assert.match(await w.lead.tl("go"), /^FINISHED[\s\S]*1 of 2 changes landed[\s\S]*behind origin\/main/);
  });

  test("a merged change that the base branch lost again is not counted as landed", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await w.lead.goToResult();
    const before = w.gitIn(bare(w), "rev-parse", "main");
    w.mergePull(1);
    w.gitIn(bare(w), "update-ref", "refs/heads/main", before);
    assert.match(await w.lead.tl("go"), /NEEDS YOU\n- a: Its pull request was merged, but main does not contain it/);
    assert.equal(w.change("a").state, "stuck");
  });

  test("a pull request that was merged before the run moved to another branch lands there as well", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    w.git("push", "-q", "origin", "main:release");
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await w.lead.goToResult();
    w.mergePull(1);
    await w.lead.tl("config base release");
    await w.lead.tl("plan", { land: "ask" });
    const approved = await w.lead.tl(["approve", "into release"]);
    assert.match(await w.lead.goToResult({ out: approved }), /Ready for the owner: .*pull\/2/);
    assert.equal(w.github().pulls[1].base, "release");
    w.mergePull(2);
    assert.match(await w.lead.goToResult(), /FINISHED/);
    w.git("fetch", "-q");
    assert.equal(w.landed("a.txt", "origin/release"), "a");
  });

  test("the pull request of a run that lands locally now is closed", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await w.lead.goToResult();
    await w.lead.tl("plan", { land: "local" });
    const approved = await w.lead.tl(["approve", "keep it on this Mac"]);
    assert.match(await w.lead.goToResult({ out: approved }), /FINISHED[\s\S]*Closed .*pull\/1/);
    assert.equal(w.github().pulls[0].state, "CLOSED");
    assert.equal(w.landed("a.txt"), "a");
  });

  test("a push that the base branch does not show afterwards is reported and not repeated", async (t) => {
    const w = world(t, { github: true, settings: { land: "push" } });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    const main = w.gitIn(bare(w), "rev-parse", "main");
    const hook = `#!/bin/sh\necho x >> ${word(join(w.dir, "pushes"))}\ngit update-ref refs/heads/main ${main}\n`;
    fs.writeFileSync(join(bare(w), "hooks/post-receive"), hook, { mode: 0o755 });
    assert.match(
      await w.lead.goToResult(),
      /NEEDS YOU\n- .*was pushed to origin\/main, but fetching main .* does not show it/,
    );
    assert.equal(fs.readFileSync(join(w.dir, "pushes"), "utf8"), "x\n");
    assert.equal(w.change("a").state, "passed");
  });

  test("a go that was still checking does not use a branch that the owner has replaced meanwhile", async (t) => {
    const w = world(t, { github: true, files: HELD, settings: { land: "push" } });
    w.git("push", "-q", "origin", "main:release");
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    w.pushAsSomeoneElse({ "other.txt": "x\n" }); // So landing has to check again.
    hold(w);
    const going = w.lead.tl("go");
    await checking(w);
    await w.lead.tl("config base release");
    await w.lead.tl("plan", { land: "push" });
    const moved = w.lead.try(["approve", "into release"]);
    await until("the owner's OK is recorded", () => w.run().approvals.length === 2);
    free(w);
    await Promise.all([going, moved]);
    await w.lead.try("go");
    w.git("fetch", "-q");
    assert.throws(() => w.landed("a.txt", "origin/main"), "the owner had moved the run");
    assert.equal(w.landed("a.txt", "origin/release"), "a");
  });

  test("a line that a newer version takes back stays back after the owner squashed the older one", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    w.github((state) => (state.squash = true));
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n", "base.txt": "one\ntwo\nTHREE\nfour\nfive\n" });
    await w.lead.goToResult();
    await direct(w, "a", "Leave three as it was.");
    w.mergePull(1, undefined, "--squash");
    await w.lead.tl("go");
    await pass(a, { "base.txt": "one\ntwo\nthree\nfour\nfive\n" });
    await w.lead.goToResult();
    w.mergePull(2, undefined, "--squash");
    assert.match(await w.lead.tl("go"), /FINISHED/);
    w.git("fetch", "-q");
    assert.equal(w.landed("base.txt", "origin/main"), "one\ntwo\nthree\nfour\nfive");
  });

  test("a conflict that was resolved with a change that was squashed lands as it was reviewed, without another round", async (t) => {
    const lines = (limit, name) => `limit=${limit}\n2\n3\n4\n5\n6\n7\nname=${name}\n`;
    const w = world(t, { github: true, files: { "base.txt": lines(10, "x") } });
    w.github((state) => (state.squash = true));
    const { a, b } = (await begin(w, [change("a"), change("b")])).workers;
    await pass(a, { "base.txt": lines(20, "a") });
    await pass(b, { "base.txt": lines(10, "b") });
    await w.lead.send(calls(await w.lead.tl("go"), "t3_thread_send")[0]);
    const merge = b.brief.match(/"git (merge \w+)"/)[1].split(" ");
    assert.throws(() => w.gitIn(b.dir, ...merge));
    await pass(b, { "base.txt": lines(10, "a") }); // It needs the limit that it started with.
    assert.match(await w.lead.goToResult(), /FINISHED/);
    w.git("fetch", "-q");
    assert.equal(w.landed("base.txt", "origin/main"), lines(10, "a").trim());
  });

  test("after a failure of GitHub or the network the lead is told to run go again, and then it lands", async (t) => {
    const w = world(t, { github: true });
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n" });
    const AGAIN = /NEEDS YOU\n- [\s\S]*Then run node .* go again, because nothing else may wake you/;
    fs.renameSync(bare(w), join(w.dir, "away"));
    assert.match(await w.lead.tl("go"), AGAIN);
    fs.renameSync(join(w.dir, "away"), bare(w));
    w.github((state) => (state.failOnce = { "pr view": "HTTP 502: Bad Gateway" }));
    assert.match(await w.lead.goToResult(), AGAIN);
    const moved = "GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)";
    w.github((state) => (state.failOnce = { "pr merge": moved }));
    assert.match(await w.lead.tl("go"), /FINISHED/, "this one is tried again at once");
  });

  test("a pull request that could not be closed is not offered for merging", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { a, b } = (await begin(w, [change("a"), change("b")])).workers;
    await pass(a, { "a.txt": "a\n" });
    await pass(b, { "b.txt": "b\n" });
    await w.lead.goToResult();
    await w.lead.tl(["drop", "b", "not now"]);
    w.github((state) => (state.failOnce = { "pr close": "HTTP 502: Bad Gateway" }));
    const out = await w.lead.goToResult({ fails: /HTTP 502: Bad Gateway/ });
    assert.match(out, /NEEDS YOU\n- Could not close .*pull\/1\. Dropped: b\.[\s\S]*go again/);
    assert.equal(w.change("a").next, "A new pull request takes the place of the open one");
    assert.match(await w.lead.goToResult(), /Ready for the owner: .*pull\/2/);
    assert.equal(w.github().pulls[0].state, "CLOSED");
  });

  test("an older version that the owner merged is named when its change is dropped, and in the report", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n" });
    await w.lead.goToResult();
    await direct(w, "a", "Say it nicer.");
    w.mergePull(1);
    assert.match(
      await w.lead.tl("go"),
      /An earlier version of a landed \(.*pull\/1\)\. Its newer work is still to come\./,
    );
    assert.match(
      await w.lead.tl(["drop", "a", "good enough"]),
      /An earlier version of it has landed \(.*pull\/1\) and stays/,
    );
    const out = await w.lead.tl("go");
    assert.match(out, /0 of 1 changes landed[\s\S]*dropped \(good enough\)\. An earlier version landed: .*pull\/1/);
  });

  test("the worktrees of a dropped change go as well when the owner merges it after all", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { a } = (await begin(w, [change("a"), change("b")])).workers;
    await pass(a, { "a.txt": "a\n" });
    await w.lead.goToResult();
    await w.lead.tl(["retry", "a", "Say it nicer.", "--fresh"]); // Its next worker never starts.
    await w.lead.tl(["drop", "a", "good enough"]);
    w.mergePull(1);
    assert.match(await w.lead.tl("go"), /LANDED {2}a/);
    assert.equal(fs.existsSync(a.cwd), false);
  });

  test("where GitHub only rebases, a conflict is resolved by a rebase and then the change merges", async (t) => {
    const w = world(t, { github: true });
    w.github((state) => (state.rebase = true));
    const { a, b } = (await begin(w, [change("a"), change("b")])).workers;
    await pass(a, { "base.txt": "from a\n" });
    await pass(b, { "base.txt": "from b\n" });
    await w.lead.send(calls(await w.lead.tl("go"), "t3_thread_send")[0]);
    const [, rebase] = b.brief.match(/"git (rebase --onto \w+ \w+)"/);
    assert.throws(() => w.gitIn(b.dir, ...rebase.split(" ")));
    w.write({ "base.txt": "from a and b\n" }, b.dir);
    w.gitIn(b.dir, "add", "base.txt");
    w.gitIn(b.dir, "-c", "core.editor=true", "rebase", "--continue");
    await pass(b);
    assert.match(await w.lead.goToResult(), /FINISHED/);
    w.git("fetch", "-q");
    assert.equal(w.landed("base.txt", "origin/main"), "from a and b");
  });

  test("a branch that GitHub cannot rebase is explained to the lead", async (t) => {
    const w = world(t, { github: true });
    w.github((state) => (state.rebase = true));
    const { a } = (await begin(w, [change("a")])).workers;
    commit(a, { "base.txt": "from a\n" });
    w.pushAsSomeoneElse({ "base.txt": "from someone\n" });
    w.gitIn(a.dir, "fetch", "-q", "origin");
    assert.throws(() => w.gitIn(a.dir, "merge", "origin/main"));
    await pass(a, { "base.txt": "from both\n" });
    assert.match(
      await w.lead.goToResult(),
      /NEEDS YOU\n- GitHub did not merge .*pull\/1: [\s\S]*only allows rebase merging, .*a merge resolved conflicts\. The owner can/,
    );
  });

  test("a project whose checks run somewhere else than on GitHub gets time for them to appear", async (t) => {
    const w = world(t, { github: true, files: { ".circleci/config.yml": "version: 2.1\n" } });
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n" });
    const checks = [{ context: "ci/circleci: test", state: "PENDING" }];
    w.github((state) => (state.late = { looks: 1, checks }));
    assert.match(await w.lead.goToResult(), /Waiting for checks on .*pull\/1: ci\/circleci: test\./);
    assert.equal(w.github().pulls[0].state, "OPEN");
  });

  for (const land of ["push", "pr"])
    test(`what a hook prints when it refuses a push is shown to the lead (${land})`, async (t) => {
      const w = world(t, { github: true, settings: { land } });
      const { a } = (await begin(w, [change("a")])).workers;
      await pass(a, { "a.txt": "a\n" });
      w.beforePush("echo 'lint: a.txt line 1 is bad'\nexit 1");
      const out = await w.lead.goToResult({ fails: "hook" });
      assert.match(out, /NEEDS YOU\n- Running the pre-push hook .* failed:\nlint: a\.txt line 1 is bad/);
      assert.match(out, /Then run .* go again/);
    });

  test("a dropped change waits for a refused merge and a slow close without another merge", async (t) => {
    const w = await cutOff(t, "pr merge");
    const close = word(join(w.dir, "close"));
    w.write({ close: "" }, w.dir);
    w.github((state) => {
      state.linear = true;
      state.during["pr close"] = `while test -e ${close}; do sleep 0.1; done`;
    });
    assert.match(await w.lead.tl(["drop", "a", "not wanted"]), /already under way/);
    const merging = await hurried(w.lead).tl("go");
    assert.equal(landingWait(merging), `The merge of ${PR} is under way`, merging);
    assert.doesNotMatch(merging, /LANDED|MAKE THESE CALLS/);
    free(w);
    const fails = /Merge commits are not allowed/;
    const closing = await afterLandingJob(hurried(w.lead), fails);
    assert.equal(landingWait(closing), `The closing of ${PR} is under way`, closing);
    assert.doesNotMatch(closing, /LANDED/);
    assert.equal(w.github().pulls[0].state, "OPEN");
    fs.unlinkSync(join(w.dir, "close"));
    const result = await w.lead.goToResult({ out: closing, fails });
    assert.doesNotMatch(result, /LANDED|NEEDS YOU/);
    const { log, pulls } = w.github();
    assert.deepEqual(
      log.filter((action) => ["pr merge", "pr close"].includes(action)),
      ["pr merge", "pr close"],
    );
    assert.deepEqual(
      pulls.map((pull) => pull.state),
      ["CLOSED"],
    );
  });

  test("waiting for a publication notices a go that already ended", async (t) => {
    const w = world(t);
    await begin(w, [change("a")]);
    const going = w.lead.tl("go");
    await going;
    await assert.rejects(within(5_000, reached(w, going), "missed the early exit"), /go ended before.*STATUS/s);
    const child = begun(w);
    await once(child, "exit");
    await assert.rejects(reached(w, child), /go ended before.*: 0/);
  });
});
