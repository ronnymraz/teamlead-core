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
  checking,
  commit,
  free,
  HELD,
  hold,
  jobs,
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
    const out = await w.lead.tl("go");
    assert.match(out, /would overwrite files there that are not committed[\s\S]*base\.txt[\s\S]*run node .* go again/);
    assert.doesNotMatch(out, /pull request|end your turn/, "nothing would wake the lead");
    w.git("checkout", "-q", "base.txt");
    assert.match(await w.lead.tl("go"), /FINISHED/);
    assert.equal(w.landed("base.txt"), "changed");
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

  test("a file that the owner keeps outside Git is not overwritten by a landing", async (t) => {
    const w = world(t, { files: { ".gitignore": "/cache/\n" } });
    w.write({ "cache/owner.txt": "private\n" });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { ".gitignore": "\n", "cache/owner.txt": "sample\n" });
    const out = await w.lead.tl("go");
    assert.equal(fs.readFileSync(join(w.root, "cache/owner.txt"), "utf8"), "private\n", out);
    assert.match(out, /NEEDS YOU[\s\S]*cache\/owner\.txt/);
    fs.rmSync(join(w.root, "cache"), { recursive: true });
    assert.match(await w.lead.tl("go"), /FINISHED/);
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
    const out = await going;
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
      const out = await w.lead.tl("go");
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
      const out = await w.lead.tl("go");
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

  test("a change that only passes in its own checkout is told apart from those that it was combined with", async (t) => {
    const { w, workers } = await lacking(t);
    await pass(workers.b, { "b.txt": "b\n" });
    const out = await w.lead.tl("go");
    assert.match(out, /LANDED {2}b\n/);
    await w.lead.send(calls(out, "t3_thread_send")[0]);
    assert.match(workers.a.brief, ELSEWHERE);
  });

  test("a base branch that only passed in a worker's checkout is not blamed on the next change", async (t) => {
    const { w, workers } = await lacking(t);
    assert.match(await w.lead.tl("go"), /LANDED {2}a\n/);
    await pass(workers.b, { "b.txt": "b\n" });
    const out = await w.lead.tl("go");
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
    const out = await w.lead.tl("go");
    assert.match(out, /LANDED {2}a\n/);
    assert.throws(() => w.landed("b.txt"), "list.txt would be outdated");
    await w.lead.send(calls(out, "t3_thread_send")[0]);
    assert.match(workers.b.brief, /FIX {2}The checks pass together with .* but change list\.txt/);
    assert.doesNotMatch(workers.b.brief, /stamp\.txt/);
    w.gitIn(workers.b.dir, "merge", "-q", "--no-commit", workers.b.brief.match(/git merge (\w+)/)[1]);
    await built(workers.b, {});
    await built(workers.b, { "list.txt": "a.txt\nb.txt\n" });
    await pass(workers.b);
    assert.match(await w.lead.tl("go"), /FINISHED/);
    assert.equal(w.landed("list.txt"), "a.txt\nb.txt");
  });

  test("a go that was still checking when the plan changed lands and launches nothing before the owner agrees", async (t) => {
    const w = world(t, { files: HELD });
    const site = w.secondRepository("site");
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    w.commitAsOwner({ "other.txt": "x\n" }); // So landing has to check again.
    hold(w);
    const going = w.lead.tl("go");
    await checking(w);
    await w.lead.tl("plan", { changes: [change("b", { repo: site })] });
    free(w);
    const out = await going;
    assert.throws(() => w.landed("a.txt"), "the owner was told that nothing lands");
    assert.deepEqual(calls(out), []);
    assert.match(out, /waiting for the owner's OK/);
    assert.match(await w.lead.tl(["approve", "yes"]), /LANDED {2}a/);
  });
});
