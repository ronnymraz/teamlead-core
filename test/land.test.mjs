import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { describe, test } from "./suite.mjs";
import { pathToFileURL } from "node:url";
import { spawn } from "./tools.mjs";
import {
  approval,
  basePassed,
  begin,
  calls,
  change,
  checking,
  commit,
  direct,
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
  until,
  world,
} from "./world.mjs";

const TOGETHER = 'while test -e "$TEAMLEAD_MAIN/../hold"; do sleep 0.1; done\ntest ! -e a.txt || test ! -e other.txt\n';

describe("landing", { concurrency: 6 }, () => {
  test("a conflicting change goes back to its worker and only the merge is reviewed again", async (t) => {
    const w = world(t, { files: HELD });
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "base.txt": "ONE from a\ntwo\nthree\nfour\nfive\n" });
    await pass(workers.b, { "base.txt": "ONE from b\ntwo\nthree\nfour\nfive\n" });
    hold(w);
    const pending = await hurried(w.lead).tl("go");
    assert.equal(landingWait(pending), "Checking a together with the current main", pending);
    free(w);
    const out = await w.lead.goToResult({ out: pending, sendTo: workers.b });
    assert.match(out, /LANDED {2}a/);
    assert.equal(calls(out, "t3_thread_send").length, 1);
    const order = workers.b.brief.match(/Run "git merge (\w+)"/);
    assert.match(workers.b.brief, /It conflicts with .* in base\.txt/);
    assert.throws(() => w.gitIn(workers.b.dir, "merge", order[1]));
    commit(workers.b, { "base.txt": "ONE from a and b\ntwo\nthree\nfour\nfive\n" }, "Merge");
    const [recheck] = calls(await workers.b.tl("finish"), "t3_thread_send");
    const reviewer = await workers.b.send(recheck);
    assert.match(reviewer.brief, /Why it comes back: It conflicts with/);
    await submit(reviewer, approval());
    await workers.b.tl("finish");
    assert.match(await w.lead.goToResult(), /FINISHED/);
    assert.match(w.landed("base.txt"), /ONE from a and b/);
  });

  test("direction for a change that came back does not replace why it did and what to take in", async (t) => {
    const w = world(t);
    const { a, b } = (await begin(w, [change("a"), change("b")])).workers;
    await pass(a, { "base.txt": "A\ntwo\nthree\nfour\nfive\n" });
    await pass(b, { "base.txt": "B\ntwo\nthree\nfour\nfive\n" });
    await w.lead.goToResult({ sendTo: b });
    const asked =
      /conflicts with .* in base\.txt\..*Run "(git merge [0-9a-f]{40})"[\s\S]*Direction from the lead: Put A first\./;
    await direct(w, "b", "Put A first.");
    assert.match(b.brief, asked);
    assert.doesNotMatch(b.brief, /included in your checkout/, "a is not there yet");
    assert.match(await b.tl("finish"), asked, "the same commit again");
    await direct(w, "b", "And keep B below it.");
    assert.match(b.brief, /git merge [0-9a-f]{40}[\s\S]*Put A first\.[\s\S]*And keep B below it\./);

    // A new worker reads the same.
    const [launch] = calls(await w.lead.tl(["retry", "b", "Start over.", "--fresh"]), "delegate_task");
    const next = await w.lead.launch(launch);
    const [, merge] = next.brief.match(asked);
    assert.throws(() => w.gitIn(next.cwd, ...merge.split(" ").slice(1)));
    commit(next, { "base.txt": "A\nB\ntwo\nthree\nfour\nfive\n" });
    const [reviewer] = await hand(next);
    await submit(reviewer, approval());
    assert.match(await next.tl("finish"), /is done/);
    assert.equal(w.change("b").task, null);
    assert.match(await w.lead.goToResult(), /FINISHED/);
    assert.equal(w.landed("base.txt"), "A\nB\ntwo\nthree\nfour\nfive");
  });

  test("a post-checkout hook that fails without a branch does not hold up a review or a landing", async (t) => {
    const w = world(t);
    w.write({ "post-checkout": "#!/bin/sh\ngit symbolic-ref HEAD\n" }, join(w.root, ".git/hooks"));
    fs.chmodSync(join(w.root, ".git/hooks/post-checkout"), 0o755);
    const { a } = (await begin(w, [change("a", { risk: "high" })])).workers;
    await pass(a, { "a.txt": "a\n" }); // Its second reviewer works without a branch, and so does the landing.
    assert.match(await w.lead.goToResult(), /FINISHED/);
    assert.equal(w.landed("a.txt"), "a");
  });

  test("two changes that only fail together are told apart and the second one goes back", async (t) => {
    const w = world(t, { files: { "check.sh": "test ! -e a.txt || test ! -e b.txt || test -e both.txt\n" } });
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await pass(workers.b, { "b.txt": "b\n" });
    const out = await w.lead.goToResult({ fails: "check", sendTo: workers.b });
    assert.match(out, /LANDED {2}a/);
    assert.match(workers.b.brief, /pass on your branch but fail together with a/);
    w.gitIn(workers.b.dir, "merge", "-q", workers.b.brief.match(/git merge (\w+)/)[1]);
    commit(workers.b, { "both.txt": "ok\n" });
    await submit(await workers.b.send(calls(await workers.b.tl("finish"), "t3_thread_send")[0]), approval());
    await workers.b.tl("finish");
    assert.match(await w.lead.goToResult(), /FINISHED/);
    assert.equal(w.landed("both.txt"), "ok");
  });

  test("landing locally keeps the owner's uncommitted edits and refuses to overwrite them", async (t) => {
    const w = world(t);
    w.git("config", "merge.autoStash", "true"); // Without more, Git would put edits aside and back with conflicts.
    w.write({ "base.txt": "my own edit\n" });
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "a.txt": "a\n" });
    assert.match(await w.lead.goToResult(), /LANDED {2}a/);
    assert.equal(w.git("status", "--porcelain", "base.txt"), "M base.txt");
    await pass(workers.b, { "base.txt": "changed\n" });
    const out = await w.lead.goToResult();
    assert.match(out, /would overwrite files there that are not committed[\s\S]*base\.txt[\s\S]*run node .* go again/);
    assert.doesNotMatch(out, /pull request|end your turn/, "nothing would wake the lead");
    w.git("checkout", "-q", "base.txt");
    assert.match(await w.lead.goToResult(), /FINISHED/);
    assert.equal(w.landed("base.txt"), "changed");
  });

  test("a change that came back has to contain what it lands with", async (t) => {
    const w = world(t);
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "base.txt": "from a\n" });
    await pass(workers.b, { "base.txt": "from b\n" });
    await w.lead.goToResult({ sendTo: workers.b });
    assert.match(await workers.b.tl("finish"), /FIX {2}It conflicts with/, "nothing was done yet");
    commit(workers.b, { "base.txt": "from b again\n" });
    await workers.b.refuses("finish", /has to build on what it lands with\. Run "git merge \w+"/);
  });

  test("a change that builds on another starts from it and lands after it", async (t) => {
    const w = world(t);
    const { workers, out } = await begin(w, [change("a"), change("b", { after: ["a"] })]);
    assert.equal(calls(out).length, 1);
    await pass(workers.a, { "a.txt": "a\n" });
    w.git("config", "teamlead.check", "test ! -e b.txt || test -e a.txt");
    const { b } = await w.lead.goAndLaunch();
    assert.equal(w.gitIn(b.cwd, "show", "HEAD:a.txt"), "a");
    await pass(b, { "b.txt": "b\n" });
    assert.match(await w.lead.goToResult(), /FINISHED/);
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
    const dropped = await w.lead.tl(["drop", "a", "the owner does not want it"]);
    assert.match(dropped, /^Dropped a\.\nThen:/, "nothing is on its way yet");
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
    const workersStarted = {};
    const out = await w.lead.goToResult({ workers: workersStarted });
    assert.match(out, /overwritten|edits in the same files|refused/);
    await pass(workersStarted.page, { "page.txt": "page\n" });
    fs.rmSync(join(site, "api.txt"));
    const last = await w.lead.tl("go");
    assert.match(last, /LANDED {2}api|api: /);
    assert.ok(/FINISHED/.test(last) || /go again to continue/.test(last), `nothing wakes the lead again:\n${last}`);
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
    const go = spawn(process.execPath, ["--import", pathToFileURL(join(w.dir, "office.mjs")).href, TL, "go"], {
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

  test("a landing checkout that was left damaged is put right", async (t) => {
    const w = world(t);
    w.git("config", "log.showSignature", "true"); // Adds lines to what Git prints about a commit.
    const { workers } = await begin(w, [change("a"), change("b"), change("c")]);
    /** Each is on top of the one before, so the combination is checked in the landing checkout. */
    const landing = async (name, last) => {
      await pass(workers[name], { [`${name}.txt`]: "x\n" });
      assert.match(await w.lead.goToResult(), last ? /FINISHED/ : new RegExp(`LANDED {2}${name}`));
      const folder = join(w.env.TEAMLEAD_CACHE, "landing");
      const dir = fs.readdirSync(folder).find((entry) => /^[0-9a-f]+$/.test(entry));
      return last || w.gitIn(join(folder, dir), "rev-parse", "--absolute-git-dir");
    };
    const first = await landing("a");
    for (const name of ["locked", "index.lock"]) fs.writeFileSync(join(first, name), ""); // Git was killed while it made it.
    fs.rmSync(await landing("b"), { recursive: true }); // The project was cloned again at the same place.
    await landing("c", true);
  });

  test("a worktree of the owner on a drive that is not connected still works afterwards", async (t) => {
    const w = world(t);
    const drive = join(w.dir, "drive");
    w.git("worktree", "add", "-q", "-b", "mine", drive);
    fs.renameSync(drive, drive + "-away");
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n" });
    assert.match(await w.lead.goToResult(), /FINISHED/);
    fs.renameSync(drive + "-away", drive);
    assert.equal(w.gitIn(drive, "branch", "--show-current"), "mine");
  });

  test("a file that the owner keeps outside Git is not overwritten by a landing", async (t) => {
    const w = world(t, { files: { ".gitignore": "/cache/\n" } });
    w.write({ "cache/owner.txt": "private\n" });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { ".gitignore": "\n", "cache/owner.txt": "sample\n" });
    const out = await w.lead.goToResult();
    assert.equal(fs.readFileSync(join(w.root, "cache/owner.txt"), "utf8"), "private\n", out);
    assert.match(out, /NEEDS YOU[\s\S]*cache\/owner\.txt/);
    fs.rmSync(join(w.root, "cache"), { recursive: true });
    assert.match(await w.lead.goToResult(), /FINISHED/);
  });

  test("a failure that was seen in a worker's checkout is repeated on the commit that would land", async (t) => {
    const w = world(t, { files: { "check.sh": TOGETHER } });
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "a.txt": "a\n" });
    w.commitAsOwner({ "other.txt": "x\n" });
    // The files of b are now exactly those of a together with main.
    commit(workers.b, { "a.txt": "a\n", "other.txt": "x\n" });
    hold(w);
    const checks = workers.b.try("finish");
    await checking(w, workers.b.dir);
    const going = w.lead.tl("go");
    const landing = join(w.env.TEAMLEAD_CACHE, "landing");
    await until("go waits for the same check", () =>
      fs.readdirSync(landing).some((name) => name.endsWith(".lock") && fs.readdirSync(join(landing, name)).length),
    );
    await new Promise((done) => setTimeout(done, 500));
    free(w);
    await checks;
    await going;
    assert.throws(() => w.landed("a.txt"), "the two fail together");
  });

  test("a change that is dropped while its combination fails stays dropped", async (t) => {
    const w = world(t, { files: { "check.sh": TOGETHER } });
    const { workers } = await begin(w, [change("a"), change("other")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await pass(workers.other, { "other.txt": "b\n" });
    hold(w);
    const going = w.lead.tl("go");
    await checking(w);
    await w.lead.tl(["drop", "other", "the owner does not want it"]);
    free(w);
    const out = await w.lead.goToResult({ out: await going, fails: "check" });
    assert.equal(w.change("other").state, "dropped");
    assert.deepEqual(calls(out), []);
    assert.equal(w.landed("a.txt"), "a");
  });

  test("a go that was still checking when the run was stopped launches nothing", async (t) => {
    const w = world(t, { files: HELD });
    const { workers } = await begin(w, [change("a"), change("b", { after: ["a"] })]);
    await pass(workers.a, { "a.txt": "a\n" });
    w.commitAsOwner({ "other.txt": "x\n" }); // So landing has to check again.
    hold(w);
    const going = w.lead.tl("go");
    await checking(w);
    await w.lead.tl(["stop", "wait"]);
    free(w);
    const out = await going;
    assert.deepEqual(calls(out), []);
    assert.equal(w.change("b").state, "planned");
    assert.match(out, /The run is stopped/);
  });

  for (const ignored of [false, true])
    test(`a check that is repeated does not use ${ignored ? "an ignored file" : "a file"} that the failed one left`, async (t) => {
      const check = "if test -e a.txt && test -e b.txt; then test -e made || { echo x > made; exit 1; }; fi\n";
      const w = world(t, { files: { "check.sh": check, ".gitignore": ignored ? "made\n" : "\n" } });
      const { workers } = await begin(w, [change("a"), change("b")]);
      await pass(workers.a, { "a.txt": "a\n" });
      await pass(workers.b, { "b.txt": "b\n" });
      const out = await w.lead.goToResult({ fails: "check", sendTo: workers.b });
      assert.match(out, /LANDED {2}a\n/);
      assert.throws(() => w.landed("b.txt"), "the two fail together in a clean checkout");
      assert.equal(calls(out, "t3_thread_send").length, 1);
    });

  const ELSEWHERE = /FIX {2}The checks pass in your checkout but fail in a fresh one .*Correct that and commit/;
  for (const next of [null, { "a.txt": "another version\n" }])
    test(`${next ? "a later version" : "a version"} that passes in the worker's checkout only after a failure is checked in a clean one`, async (t) => {
      const check = "test ! -e a.txt || test -e made || { echo x > made; exit 1; }\n";
      const w = world(t, { files: { "check.sh": check, ".gitignore": "made\n" } });
      const { workers } = await begin(w, [change("a")]);
      commit(workers.a, { "a.txt": "a\n" });
      await workers.a.refuses("finish", /The checks failed/);
      await pass(workers.a, next);
      const out = await w.lead.goToResult({ fails: "check" });
      assert.throws(() => w.landed("a.txt"), "a fresh checkout fails");
      await w.lead.send(calls(out, "t3_thread_send")[0]);
      assert.match(workers.a.brief, ELSEWHERE);
    });

  /** Two changes, of which a passes only where its worker made an ignored file by hand. */
  async function lacking(t) {
    const w = world(t, { files: { "check.sh": "test ! -e a.txt || test -e made\n", ".gitignore": "made\n" } });
    const { workers } = await begin(w, [change("a"), change("b")]);
    commit(workers.a, { "a.txt": "a\n" });
    w.write({ made: "by hand\n" }, workers.a.dir);
    await pass(workers.a);
    return { w, workers };
  }

  test("a change that needs what earlier checks built does not land", async (t) => {
    const check = "if test -e src.txt; then cp src.txt built.txt; fi\ntest -e built.txt\n";
    const w = world(t, { files: { ".gitignore": "built.txt\n", "src.txt": "x\n", "check.sh": check } });
    const { a } = (await begin(w, [change("a")])).workers;
    commit(a, { "a.txt": "a\n" });
    await a.tl("finish");
    w.gitIn(a.dir, "rm", "-q", "src.txt");
    w.gitIn(a.dir, "commit", "-qm", "Remove the source");
    await pass(a); // With the file that its first check built.
    await w.lead.goToResult({ fails: "check" });
    assert.match(w.change("a").next, /checks pass in your checkout but fail in a fresh one/);
  });

  test("nothing that a check leaves is there for the next one", async (t) => {
    const leave = "echo x > node_modules/made; echo two > tools/data; echo x > lib/built.txt";
    const found = "test -e node_modules/made || grep -q two tools/data || test -e lib/built.txt";
    const check = `if test -e b.txt; then ${found} || exit 1; fi\nif test -e a.txt; then ${leave}; fi\n`;
    const w = world(t, {
      files: { ".gitignore": "node_modules/\ntools/\n", "check.sh": check },
      settings: { setup: "git submodule update --init; mkdir -p node_modules tools; echo one > tools/data" },
    });
    w.git("config", "--global", "protocol.file.allow", "always");
    const library = w.secondRepository("library");
    w.write({ ".gitignore": "built.txt\n" }, library);
    w.gitIn(library, "add", "-A");
    w.gitIn(library, "commit", "-qm", "Ignore what is built");
    w.git("submodule", "add", "-q", library, "lib");
    w.git("commit", "-qm", "Add the library");
    const { a, b } = (await begin(w, [change("a"), change("b")])).workers;
    await pass(a, { "a.txt": "a\n" });
    assert.match(await w.lead.goToResult(), /LANDED {2}a/);
    w.gitIn(b.cwd, "submodule", "-q", "update", "--init");
    b.exec("sh", ["-c", leave]);
    await pass(b, { "b.txt": "b\n" });
    await w.lead.goToResult({ fails: "check" });
    assert.match(w.change("b").next, /checks pass on your branch but fail together with the current main/);
  });

  test("a change lands with what setup makes from its files, and replaced checkouts are removed", async (t) => {
    const readOnly = "mkdir -p modules && touch modules/x && chmod 500 modules"; // Go leaves its modules like this.
    const w = world(t, {
      files: {
        ".gitignore": "client.txt\nmodules/\n",
        "schema.txt": "one\n",
        "check.sh": "cmp schema.txt client.txt\n",
      },
      settings: { setup: `cp schema.txt client.txt && ${readOnly}` },
    });
    const { a } = (await begin(w, [change("a")])).workers;
    w.write({ "client.txt": "two\n" }, a.cwd); // The worker has run its generator again.
    await pass(a, { "schema.txt": "two\n" });
    assert.match(await w.lead.goToResult(), /FINISHED/);
    const landing = join(w.env.TEAMLEAD_CACHE, "landing");
    await until("only one checkout is left", () => fs.readdirSync(landing).length === 1);
  });

  test("a change that only passes in its own checkout is told apart from those that it was combined with", async (t) => {
    const { w, workers } = await lacking(t);
    await pass(workers.b, { "b.txt": "b\n" });
    const out = await w.lead.goToResult({ fails: "check", sendTo: workers.a });
    assert.match(out, /LANDED {2}b\n/);
    assert.match(workers.a.brief, ELSEWHERE);
  });

  test("a change that only passes in its own checkout does not land alone either", async (t) => {
    const { w, workers } = await lacking(t);
    const out = await w.lead.goToResult({ fails: "check" });
    assert.throws(() => w.landed("a.txt"), "main would fail everywhere else");
    await w.lead.send(calls(out, "t3_thread_send")[0]);
    assert.match(workers.a.brief, ELSEWHERE);
    commit(workers.a, { ".gitignore": "\n" }); // This brings the file into Git.
    for (const call of calls(await workers.a.tl("finish"))) await submit(await workers.a.send(call), approval());
    await workers.a.tl("finish");
    assert.match(await w.lead.goToResult(), /LANDED {2}a\n/);
    assert.equal(w.landed("made"), "by hand");
  });

  test("a base branch that the owner broke is not blamed on a change", async (t) => {
    const w = world(t, { files: HELD });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await basePassed(w);
    w.commitAsOwner({ broken: "x\n" });
    hold(w);
    const pending = await hurried(w.lead).tl("go");
    assert.equal(landingWait(pending), "Checking a together with the current main", pending);
    free(w);
    await assert.rejects(w.lead.goToResult({ out: pending }), /\.log\n.*sh check\.sh/);
    const out = await w.lead.goToResult({ out: pending, fails: "check" });
    assert.match(out, /NEEDS YOU\n- The checks fail on main itself/);
    assert.deepEqual(calls(out), []);
  });

  test("a check that changes files returns the change that causes it, but not for what it always changes", async (t) => {
    const check = `date > stamp.txt; echo "$$" >> stamp.txt\nif test -e a.txt && test -e b.txt; then ls ?.txt > list.txt; fi\n`;
    const w = world(t, { files: { "check.sh": check, "stamp.txt": "never\n", "list.txt": "a.txt\n" } });
    const { workers } = await begin(w, [change("a"), change("b")]);
    /** Commits, and puts back the file that every check changes. */
    const built = async (worker, files) => {
      commit(worker, files);
      assert.match(await worker.refuses("finish", /The checks changed or created these files/), /stamp\.txt/);
      w.gitIn(worker.dir, "checkout", "-q", "stamp.txt");
    };
    for (const name of ["a", "b"]) {
      await built(workers[name], { [`${name}.txt`]: "x\n" });
      await pass(workers[name]);
    }
    const out = await w.lead.goToResult({ sendTo: workers.b });
    assert.match(out, /LANDED {2}a\n/);
    assert.throws(() => w.landed("b.txt"), "list.txt would be outdated");
    assert.match(workers.b.brief, /FIX {2}The checks pass together with .* but change list\.txt/);
    assert.doesNotMatch(workers.b.brief, /stamp\.txt/);
    w.gitIn(workers.b.dir, "merge", "-q", "--no-commit", workers.b.brief.match(/git merge (\w+)/)[1]);
    await built(workers.b, {});
    await built(workers.b, { "list.txt": "a.txt\nb.txt\n" });
    await pass(workers.b);
    assert.match(await w.lead.goToResult(), /FINISHED/);
    assert.equal(w.landed("list.txt"), "a.txt\nb.txt");
  });

  test("a go that was still checking when the plan changed does only what the owner has agreed to", async (t) => {
    const w = world(t, { files: HELD });
    const site = w.secondRepository("site");
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    hold(w);
    const going = w.lead.tl("go");
    await checking(w);
    await w.lead.tl("plan", { changes: [change("b", { repo: site })] });
    free(w);
    const out = await going;
    assert.match(out, /LANDED {2}a\n/);
    assert.deepEqual(calls(out), [], "nobody agreed to the other repository");
    assert.match(out, /NEEDS YOU\n- b \(Change b\) needs the owner's OK: the way or place of landing/);
    assert.deepEqual(calls(await w.lead.tl(["approve", "yes"])).length, 1);
  });

  test("a go that was still checking when the way of landing changed lands nothing before the owner agrees", async (t) => {
    const w = world(t, { files: HELD });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    w.git("branch", "release");
    hold(w);
    const going = w.lead.tl("go");
    await checking(w);
    await w.lead.tl("config base release");
    await w.lead.tl("plan", { land: "local" });
    free(w);
    const out = await going;
    for (const branch of ["main", "release"]) assert.throws(() => w.landed("a.txt", branch), branch);
    assert.match(out, /NEEDS YOU\n- a \(Change a\) needs the owner's OK: the way or place of landing/);
    const approved = await w.lead.tl(["approve", "yes, into release"]);
    assert.match(await w.lead.goToResult({ out: approved }), /FINISHED/);
    assert.equal(w.landed("a.txt", "release"), "a");
  });

  for (const end of ["abort", "continue"])
    test(`a landing waits while the owner rebases the base branch, until they ${end} that`, async (t) => {
      const w = world(t);
      const { workers } = await begin(w, [change("a")]);
      await pass(workers.a, { "a.txt": "a\n" });
      w.commitAsOwner({ "owner.txt": "mine\n" });
      w.git("-c", "sequence.editor=sed -i.bak s/^pick/edit/", "rebase", "-q", "-i", "HEAD~1");
      assert.match(await w.lead.goToResult(), /NEEDS YOU\n- Git does not move main now\. A rebase .* has to end first/);
      assert.throws(() => w.landed("a.txt"));
      w.git("-c", "core.editor=true", "rebase", `--${end}`);
      assert.match(await w.lead.goToResult(), /FINISHED/);
      assert.deepEqual([w.landed("a.txt"), w.landed("owner.txt")], ["a", "mine"]);
    });

  test("a commit that the owner took back does not return with a change that started from it", async (t) => {
    const w = world(t);
    w.commitAsOwner({ ".env": "KEY=secret\n", "feature.txt": "f\n" });
    const { a } = (await begin(w, [change("a")])).workers;
    w.git("rm", "-q", "--cached", ".env");
    w.git("commit", "-q", "--amend", "-m", "Without the secret");
    await pass(a, { "a.txt": "a\n" });
    await w.lead.send(calls(await w.lead.tl("go"), "t3_thread_send")[0]);
    const [, rebase] = a.brief.match(
      /contains commits that are not on main any more\. Run "git (rebase --onto \w+ \w+)"/,
    );
    w.gitIn(a.dir, ...rebase.split(" "));
    await pass(a);
    assert.match(await w.lead.goToResult(), /FINISHED/);
    assert.equal(w.git("log", "--oneline", "--full-history", "main", "--", ".env"), "", "also not in its history");
    assert.equal(w.landed("a.txt"), "a");
  });

  for (const land of ["local", "push"])
    test(`a commit that a worker takes in for the landing does not return when the owner takes it back before finish (${land})`, async (t) => {
      const w = world(t, { github: land === "push", settings: { land } });
      const { a } = (await begin(w, [change("a")])).workers;
      await pass(a, { "base.txt": "a\n" });
      const before = w.git("rev-parse", "main");
      const theirs = { "base.txt": "the owner's\n", "secret.txt": "x\n" };
      if (land === "push") w.pushAsSomeoneElse(theirs);
      else w.commitAsOwner(theirs);
      await w.lead.send(calls(await w.lead.tl("go"), "t3_thread_send")[0]);
      const [, merge] = a.brief.match(
        /conflicts with what is now on the base branch in base\.txt\. Run "git (merge \w+)"/,
      );
      assert.throws(() => w.gitIn(a.dir, ...merge.split(" ")));
      commit(a, { "base.txt": "both\n" });
      if (land === "local") w.git("reset", "-q", "--hard", before);
      else {
        w.gitIn(join(w.env.FAKE_GITHUB, "acme/app.git"), "update-ref", "refs/heads/main", before);
        w.git("fetch", "-q");
      }
      await pass(a);
      await w.lead.send(calls(await w.lead.tl("go"), "t3_thread_send")[0]);
      const [, rebase] = a.brief.match(/commits that are not on main any more\. Run "git (rebase --onto \w+ \w+)"/);
      w.gitIn(a.dir, ...rebase.split(" "));
      await pass(a);
      assert.match(await w.lead.goToResult(), /FINISHED/);
      if (land === "push") w.git("fetch", "-q");
      const main = land === "push" ? "origin/main" : "main";
      assert.equal(w.landed("base.txt", main), "a");
      assert.equal(w.git("log", "--oneline", "--full-history", main, "--", "secret.txt"), "");
    });

  for (const [land, early] of [
    ["local", true],
    ["push", true],
    ["push", false],
  ])
    test(`commits that the owner takes back during a check do not return with it (${land}${early ? ", after go has answered" : ""})`, async (t) => {
      const w = world(t, { github: land === "push", files: HELD, settings: { land } });
      const { a } = (await begin(w, [change("a")])).workers;
      await pass(a, { "a.txt": "a\n" });
      const before = w.git("rev-parse", "main");
      if (land === "push") w.pushAsSomeoneElse({ "temp.txt": "x\n" });
      else w.commitAsOwner({ "temp.txt": "x\n" });
      hold(w);
      const going = (early ? hurried(w.lead) : w.lead).tl("go");
      if (early) assert.match(await going, /Checking a together/);
      else await checking(w);
      if (land === "push") w.gitIn(join(w.env.FAKE_GITHUB, "acme/app.git"), "update-ref", "refs/heads/main", before);
      else w.git("reset", "-q", "--hard", before);
      free(w);
      const out = early ? await w.lead.tl("go") : await going;
      assert.match(await w.lead.goToResult({ out }), /FINISHED/);
      if (land === "push") w.git("fetch", "-q");
      const main = land === "push" ? "origin/main" : "main";
      assert.equal(w.landed("a.txt", main), "a");
      assert.throws(() => w.landed("temp.txt", main), "the owner had taken it back");
    });

  test("checks use the version of a submodule that a change brings, and other changes are not sent back for it", async (t) => {
    const w = world(t, {
      files: { "check.sh": 'git -C lib rev-parse HEAD >> "$TEAMLEAD_MAIN/../checked"\n' },
      settings: { setup: "git submodule update --init" },
    });
    w.git("config", "--global", "protocol.file.allow", "always");
    const library = w.secondRepository("library");
    w.git("submodule", "add", "-q", library, "lib");
    w.git("commit", "-qm", "Add the library");
    w.write({ "new.txt": "x\n" }, library);
    w.gitIn(library, "add", "-A");
    w.gitIn(library, "commit", "-qm", "Newer");
    const { bump, c } = (await begin(w, [change("bump"), change("c")])).workers;
    w.gitIn(join(bump.cwd, "lib"), "pull", "-q", "origin", "main");
    await pass(bump, { "uses-new.txt": "x\n" });
    assert.match(await w.lead.goToResult(), /LANDED {2}bump/);
    await pass(c, { "c.txt": "c\n" });
    assert.match(await w.lead.goToResult(), /FINISHED/);
    const newest = w.gitIn(library, "rev-parse", "HEAD");
    assert.equal(w.git("rev-parse", "main:lib"), newest);
    assert.equal(fs.readFileSync(join(w.dir, "checked"), "utf8").trim().split("\n").at(-1), newest);
  });

  for (const [what, work, more, told] of [
    ["fails with it", { "a.use": "v1\n" }, {}, /pass on your branch but fail together with the current main\./],
    [
      "conflicts with it",
      { "base.txt": "a\n" },
      { "base.txt": "fix\n" },
      /conflicts with what is now on the base branch/,
    ],
  ])
    test(`a repair of the base branch lands with what it builds on, although another change ${what}`, async (t) => {
      const check = `! grep -q syntax-error *.txt || exit 1
for file in *.use; do test ! -e $file || cmp -s $file api.txt || exit 1; done\n`;
      const w = world(t, { files: { "api.txt": "v1\n", "check.sh": check } });
      const { a, b } = (await begin(w, [change("a"), change("b")])).workers;
      await pass(a, work);
      await pass(b, { "b.txt": "b\n" });
      w.commitAsOwner({ "api.txt": "v2\n", "main.txt": "syntax-error\n" });
      assert.match(await w.lead.goToResult({ fails: "check" }), /The checks fail on main itself/);
      await w.lead.tl("plan", { changes: [change("fix", { after: ["b"] })] });
      const { fix } = await launchAll(w.lead, await w.lead.tl("go --anyway"));
      await pass(fix, { "main.txt": "fine\n", ...more });
      const out = await w.lead.goToResult({ fails: "check", sendTo: a });
      assert.match(out, /LANDED {2}b, fix\n/);
      const [first] = w.run().landings.map((landing) => landing.members.map((member) => member.id));
      assert.deepEqual(first, ["b", "fix"], "everything that lands is named");
      assert.match(a.brief, told);
    });

  for (const [what, more, meanwhile, happened, expected] of [
    [
      "another change repairs it",
      {},
      (w, { fix }) => pass(fix, { fixed: "x\n" }),
      (w) => w.change("fix").state === "passed",
      ["fix", "a"],
    ],
    ["the owner repairs it", { "base.txt": "owner\n" }, (w) => w.git("revert", "--no-edit", "HEAD"), () => true, ["a"]],
    [
      "one of them is dropped",
      {},
      (w) => w.lead.tl(["drop", "a", "not now"]),
      (w) => w.change("a").state === "dropped",
      [],
    ],
  ])
    test(`changes that conflict are looked at again when ${what} while the base branch is checked`, async (t) => {
      const check = `test -e broken && test ! -e fixed || exit 0
while test -e "$TEAMLEAD_MAIN/../hold"; do sleep 0.1; done\nexit 1\n`;
      const w = world(t, { files: { "check.sh": check } });
      const { workers } = await begin(w, [change("a"), change("b"), change("fix")]);
      for (const id of ["a", "b"]) await pass(workers[id], { "base.txt": `${id}\n` });
      w.commitAsOwner({ broken: "x\n", ...more });
      hold(w);
      const going = w.lead.tl("go --anyway");
      await checking(w);
      const done = meanwhile(w, workers); // It can wait for the landing.
      await until(what, () => happened(w));
      free(w);
      let [out] = await Promise.all([going, done]);
      const landed = [];
      const conflicts = [];
      const waits = ["Finding out whether a change repairs main"];
      if (expected.length) waits.push("Checking a together with the current main");
      else
        waits.push(
          "Checking b together with the current main",
          "b did not pass the checks together. Finding out which change causes it",
        );
      // A slow check can separate the two landings. Deliver each message before continuing.
      for (let step = 0; ; step++) {
        landed.push(...landedIds(out));
        for (const message of calls(out)) {
          assert.equal(message.tool, "t3_thread_send");
          conflicts.push(message.input.threadId);
          const [, commit] = (await w.lead.send(message)).brief.match(/Run "git merge (\w+)"/);
          const files = w.git("ls-tree", "--name-only", commit).split("\n");
          assert.ok(!files.includes("broken") || files.includes("fixed"), "a worker has to build on what is broken");
        }
        const pending = landingWait(out);
        if (!pending) break;
        // Two tries each for broken main, a and b, then the repair and the final landing.
        assert.ok(step < 8 && waits.includes(pending), out);
        await until("the check ends", () => jobs(w).every((job) => job.status !== "running"));
        out = await w.lead.tl("go");
      }
      assert.deepEqual(landed, expected, out);
      assert.deepEqual(conflicts, expected.length ? [workers.b.thread] : [], out);
      if (!expected.length) assert.match(out, /The checks fail on main itself[\s\S]*- b: Ready\./);
      else assert.doesNotMatch(out, /NEEDS YOU/);
    });

  test("a change is not sent back for another one that is dropped while the cause of a failure is searched", async (t) => {
    const check = `case "$PWD" in */landing/*) test -e b.txt || : > "$TEAMLEAD_MAIN/../alone" ;; esac
while test -e "$TEAMLEAD_MAIN/../hold" -a ! -e b.txt; do sleep 0.1; done\ntest ! -e a.txt || test ! -e b.txt\n`;
    const w = world(t, { files: { "check.sh": check } });
    const { a, b } = (await begin(w, [change("a"), change("b")])).workers;
    await pass(a, { "a.txt": "a\n" });
    await pass(b, { "b.txt": "b\n" });
    fs.rmSync(join(w.dir, "alone"), { force: true });
    hold(w);
    const going = w.lead.goToResult({ fails: "check" });
    await until("a is checked without b", () => fs.existsSync(join(w.dir, "alone")));
    const dropping = w.lead.tl(["drop", "a", "not now"]);
    await until("a is dropped", () => w.change("a").state === "dropped");
    free(w);
    await Promise.all([going, dropping]);
    assert.match(await going, /FINISHED[^]*- Change b: landed/);
  });

  test("changes that pass while others are checked for landing do not make those wait", async (t) => {
    const check = `case "$PWD" in */landing/*) while test -e "$TEAMLEAD_MAIN/../hold"; do sleep 0.1; done ;; esac\n`;
    const w = world(t, { files: { "check.sh": check } });
    const { a, b } = (await begin(w, [change("a"), change("b")])).workers;
    await pass(a, { "a.txt": "a\n" });
    hold(w);
    assert.match(await hurried(w.lead).tl("go"), /Checking a together/);
    await pass(b, { "b.txt": "b\n" });
    assert.match(await hurried(w.lead).tl("go"), /Checking a together/, "its check is not wasted");
    free(w);
    assert.match(await w.lead.goToResult(), /FINISHED/);
    const batches = w.run().landings.map((landing) => landing.members.map((member) => member.id));
    assert.deepEqual(batches, [["a"], ["b"]]);
  });
});
