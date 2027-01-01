import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { approval, begin, calls, change, commit, launchAll, pass, submit, world } from "./world.mjs";

const PR = "https://github.com/acme/app/pull/1";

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
    await w.lead.exec("gh", [
      "pr",
      "merge",
      PR,
      "--repo",
      "acme/app",
      "--merge",
      "--match-head-commit",
      merge.input.expectedHeadSha,
    ]);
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
    await w.lead.exec("gh", ["pr", "merge", PR, "--repo", "acme/app", "--merge", "--match-head-commit", head]);
    assert.match(await w.lead.tl("go"), /a: Fixing/);
    commit(workers.a, { "a.txt": "second\n" });
    await submit(await workers.a.send(calls(await workers.a.tl("finish"), "t3_thread_send")[0]), approval());
    await workers.a.tl("finish");
    assert.match(await w.lead.tl("go"), /pull\/2/);
    await w.lead.exec("gh", [
      "pr",
      "merge",
      PR.replace("1", "2"),
      "--repo",
      "acme/app",
      "--merge",
      "--match-head-commit",
      w.run().landings[1].commit,
    ]);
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
});
