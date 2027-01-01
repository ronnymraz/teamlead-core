import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { approval, begin, calls, change, commit, jobs, launchAll, pass, submit, until, world } from "./world.mjs";

const PR = "https://github.com/acme/app/pull/1";
// The check waits while the file "hold" exists next to the project, so a test decides what happens during it.
const HELD = { "check.sh": 'while test -e "$TEAMLEAD_MAIN/../hold"; do sleep 0.1; done\ntest ! -e broken\n' };
const hold = (w) => fs.writeFileSync(join(w.dir, "hold"), "");
const free = (w) => fs.rmSync(join(w.dir, "hold"), { force: true });
const checking = (w) => until("a check runs", () => jobs(w).some((job) => job.status === "running"));
const bare = (w) => join(w.env.FAKE_GITHUB, "acme/app.git");
const mergeAsOwner = (w, url, head) =>
  w.lead.exec("gh", ["pr", "merge", url, "--repo", "acme/app", "--merge", "--match-head-commit", head]);
/** Ends a command that hangs, so a loop shows as a failure and not as a test that never ends. */
const within = (ms, promise, what) =>
  Promise.race([promise, new Promise((_, no) => setTimeout(() => no(new Error(what)), ms).unref())]);

describe("hunt landing", { concurrency: 4 }, () => {
  test("a change that was still being checked is not recorded as landed when the owner merges the older pull request", async (t) => {
    const w = world(t, { github: true, files: HELD, settings: { land: "ask" } });
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.tl("go"), /Ready for the owner/);
    const { commit: head } = w.run().landings[0];
    await pass(workers.b, { "b.txt": "b\n" });
    hold(w);
    const waiting = await w.agent("lead-thread", w.root, { TEAMLEAD_WAIT: "1" }).tl("go");
    assert.match(waiting, /Checking a, b together/);
    mergeAsOwner(w, PR, head);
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

  test("a change built on a dropped one can land after it was moved off that change", async (t) => {
    const w = world(t, { github: true, settings: { land: "ask" } });
    const { workers } = await begin(w, [change("a"), change("b", { after: ["a"] })]);
    await pass(workers.a, { "a.txt": "a\n" });
    const { b } = await launchAll(w.lead, await w.lead.tl("go"));
    await w.lead.tl(["drop", "a", "the owner does not want it"]);
    await pass(b, { "b.txt": "b\n" });
    const out = await w.lead.tl("go");
    assert.match(out, /b: It was built on a version of a that will not land/);
    const version = w.change("b").built.a;
    await w.lead.send(calls(await w.lead.tl(["retry", "b", "Take out what a added."]), "t3_thread_send")[0]);
    w.gitIn(b.dir, "rebase", "-q", "--onto", "origin/main", version);
    const [recheck] = calls(await b.tl("finish"), "t3_thread_send");
    await submit(await b.send(recheck), approval());
    await b.tl("finish");
    const after = await w.lead.tl("go");
    assert.match(after, /Ready for the owner/);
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
    const w = world(t, { github: true, settings: { land: "ask" }, files: { ".gitattributes": "NOTES.md merge=union\n", "NOTES.md": "# Notes\n" } });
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
});
