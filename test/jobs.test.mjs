import assert from "node:assert/strict";
import fs from "node:fs";
import { delimiter, join } from "node:path";
import { describe, test } from "./suite.mjs";
import { tail } from "../teamlead-v2/jobs.mjs";
import { execFileSync, WINDOWS } from "./tools.mjs";
import {
  begin,
  calls,
  change,
  checking,
  commit,
  free,
  HELD,
  hold,
  hurried,
  jobs,
  landingWait,
  linkFolder,
  pass,
  until,
  word,
  world,
} from "./world.mjs";

const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : []);
const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const idle = (w) => until("all jobs end", () => jobs(w).every((job) => job.status !== "running"));
const passedCheck = ({ kind, status }) => kind === "check" && status === "passed";
/** A job that was stopped keeps its last status until somebody asks for it, so its process decides. */
const busy = (w) => jobs(w).filter((job) => job.status === "running" && alive(job.pid));
/** The owner keeps installed packages in an ignored folder, and setup links it into fresh checkouts. */
function linked(t) {
  const w = world(t, {
    files: { ".gitignore": "deps/\n" },
    settings: { setup: linkFolder("deps"), check: "sh deps/check.sh" },
  });
  w.write({ "deps/check.sh": "true\n", "deps/big": "took ten minutes to install\n" });
  return w;
}

/** A server that the checks start. It tells its process id itself, because shells on Windows count in their own way. */
const SERVER = {
  "server.cjs":
    'require("fs").writeFileSync(process.env.TEAMLEAD_MAIN + "/../pid", String(process.pid)); setTimeout(() => {}, 60_000);\n',
};

describe("checks and setup", { concurrency: 6 }, () => {
  test("only as many checks run at once as the machine is allowed", async (t) => {
    const w = world(t, {
      settings: { slots: "1" },
      files: { "check.sh": 'echo start >> "$TEAMLEAD_MAIN/../log"; sleep 0.7; echo end >> "$TEAMLEAD_MAIN/../log"\n' },
    });
    const { workers } = await begin(w, [change("a"), change("b"), change("c")]);
    for (const [name, worker] of Object.entries(workers)) commit(worker, { [`${name}.txt`]: "x\n" });
    await Promise.all(Object.values(workers).map((worker) => worker.tl("finish")));
    await idle(w); // A queued check can outlive its finish command.
    const log = lines(join(w.dir, "log"));
    assert.ok(log.length >= 6);
    log.forEach((line, index) => assert.equal(line, index % 2 ? "end" : "start", `overlapping: ${log}`));
  });

  test("a check waits for one that is running already, also when that one read the clock later", async (t) => {
    const w = world(t, { settings: { slots: "1" } });
    const queue = join(w.env.TEAMLEAD_CACHE, "queue");
    const running = join(queue, `${Date.now() + 600_000}-${process.pid}`);
    fs.mkdirSync(queue, { recursive: true });
    fs.writeFileSync(running, "");
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    assert.match(await hurried(worker).tl("finish"), /waiting for its turn/);
    fs.rmSync(running);
    assert.match(await worker.tl("finish"), /ready for review/);
  });

  test("a check that is killed while someone waits is reported, and asking again runs it again", async (t) => {
    const w = world(t, { files: HELD });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    hold(w);
    const waiting = worker.refuses("finish", /the process was stopped/);
    const current = () => jobs(w).find((job) => job.status === "running" && job.dir === worker.dir);
    await until("the check starts", current);
    process.kill(current().pid, "SIGKILL");
    await waiting;
    free(w);
    assert.match(await worker.tl("finish"), /ready for review/);
  });

  test("a check that hangs is stopped with everything it started", async (t) => {
    const w = world(t, {
      settings: { minutes: "0.1" },
      files: { ...SERVER, "check.sh": "test -e a.txt || exit 0; node server.cjs & wait\n" },
    });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    await worker.refuses("finish", /stopped after 0\.1 minutes/);
    const pid = Number(lines(join(w.dir, "pid"))[0]);
    await until("the child process ends", () => !alive(pid));
  });

  test("a server the checks leave running is ended", async (t) => {
    const w = world(t, {
      files: {
        ...SERVER,
        "check.sh":
          'test -e a.txt || exit 0; node server.cjs & while test ! -s "$TEAMLEAD_MAIN/../pid"; do sleep 0.1; done\n',
      },
    });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    await worker.tl("finish");
    const pid = Number(lines(join(w.dir, "pid"))[0]);
    await until("the server ends", () => !alive(pid));
  });

  test("setup runs once per checkout, and again when a manifest changes", async (t) => {
    // Concurrent base and worker setup must not append to a shared file.
    const w = world(t, { files: { ".gitignore": "setups\n" }, settings: { setup: "echo ran >> setups" } });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    const count = () => lines(join(worker.dir, "setups")).length;
    commit(worker, { "a.txt": "a\n" });
    assert.equal(count(), 1);
    await worker.throughChecks("finish");
    assert.equal(count(), 1);
    assert.match(await worker.throughChecks("finish"), /ready for review/);
    commit(worker, { "package-lock.json": "{}\n" });
    await worker.throughChecks("finish");
    assert.equal(count(), 2);
    commit(worker, { "web app/package.json": "{}\n" });
    await worker.throughChecks("finish");
    assert.equal(count(), 3);
    commit(worker, { "b.txt": "b\n" });
    await worker.throughChecks("finish");
    assert.equal(count(), 3);
  });

  test("after a setup that failed, the packages from before are installed again", async (t) => {
    const files = {
      ".gitignore": "installed\n",
      "package.json": '{"uses":"1"}\n',
      "setup.sh": "rm -f installed\ngrep -q missing package.json && exit 1\ncp package.json installed\n",
      "check.sh": "cmp package.json installed\n",
    };
    const w = world(t, { files, settings: { setup: "sh setup.sh" } });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "package.json": '{"uses":"missing"}\n' });
    await worker.refuses("finish", /Preparing the checkout failed/);
    await pass(worker, { "package.json": '{"uses":"1"}\n', "a.txt": "a\n" });
  });

  test("what a failed setup left behind is gone when it runs again for a landing", async (t) => {
    const setup =
      'case "$PWD" in */landing/*) test ! -e half && touch half && test -e "$TEAMLEAD_MAIN/../online" ;; esac';
    const w = world(t, { files: { ".gitignore": "half\n" }, settings: { setup } });
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
    await until("it fails", () => jobs(w).some((job) => job.status === "failed" && job.reported));
    fs.writeFileSync(join(w.dir, "online"), "");
    assert.match(await w.lead.tl(["approve", "ok"]), /delegate_task/);
  });

  test("a check of what lands does not see files of the project that setup changed", async (t) => {
    const check = `if test ! -e a.txt; then
${HELD["check.sh"]}
else
  case "$PWD" in */landing/*) cp base.txt "$TEAMLEAD_MAIN/../checked" ;; esac
fi
! grep -q changed base.txt\n`;
    const files = { "check.sh": check };
    const w = world(t, { files, settings: { setup: "echo changed >> base.txt" } });
    const original = w.landed("base.txt");
    hold(w); // The background check of main still occupies the landing checkout when the worker finishes.
    const { a: worker } = (await begin(w, [change("a")])).workers;
    await checking(w);
    w.gitIn(worker.cwd, "checkout", "-q", "base.txt");
    await pass(worker, { "a.txt": "a\n" });
    const pending = await w.lead.tl("go");
    assert.equal(landingWait(pending), "Checking a together with the current main", pending);
    free(w);
    assert.match(await w.lead.goToResult({ out: pending }), /FINISHED/);
    assert.equal(fs.readFileSync(join(w.dir, "checked"), "utf8").trim(), original);
    assert.equal(w.landed("base.txt"), original);
    assert.equal(w.landed("a.txt"), "a");
  });

  test("a check that was corrected does not see what the one before it left", async (t) => {
    const w = world(t, { files: { ".gitignore": "made\n" }, settings: { check: "touch made" } });
    const plan = () => w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
    await plan();
    await until("the base branch is checked", () => jobs(w).some(passedCheck));
    w.git("config", "teamlead.check", "test ! -e made");
    await plan(); // It shows the new check and has the base branch checked with it.
    await until("it is checked again", () => jobs(w).filter(({ status }) => status !== "running").length === 2);
    assert.ok(jobs(w).every(passedCheck), "it failed on a file from the other check");
  });

  test("a change to the script that prepares checkouts is checked with what the new one makes", async (t) => {
    const w = world(t, {
      files: {
        ".gitignore": "tool\n",
        "scripts/setup.sh": "echo 1 > tool\n",
        "check.sh": "test ! -e a.txt || grep -q 2 tool\n",
      },
      settings: { setup: "sh ./scripts/setup.sh" },
    });
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n", "scripts/setup.sh": "echo 2 > tool\n" });
    assert.match(await w.lead.goToResult(), /FINISHED/);
  });

  test("a file from setup that a change lets Git ignore is there when it lands", async (t) => {
    const w = world(t, {
      settings: { setup: "touch tool" },
      files: { "check.sh": "test ! -e a.txt || test -e tool\n" },
    });
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n", ".gitignore": "tool\n" });
    assert.match(await w.lead.goToResult(), /FINISHED/);
  });

  test("what setup installs while nobody waits for it is there for the checks", async (t) => {
    // The background looks for one second and then again two seconds later.
    const settings = { setup: "sleep 2; touch tool", check: "test -e tool" };
    const w = world(t, { files: { ".gitignore": "tool\n" }, settings });
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
    await until("the base branch is checked", () => jobs(w).some(passedCheck));
    assert.deepEqual(
      jobs(w).map((job) => job.number),
      [1, 1],
      "something ran twice",
    );
  });

  test("work starts while Git is still making the landing checkout", async (t) => {
    const w = world(t, { settings: { setup: "true" } });
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
    const landing = join(w.env.TEAMLEAD_CACHE, "landing");
    await until("the base branch is checked", () => jobs(w).some(passedCheck));
    await until("the landing checkout is free", () => fs.readdirSync(landing).length === 1);
    w.git("config", "teamlead.check", "true"); // Nothing is known about this one yet.
    const pointer = join(landing, fs.readdirSync(landing)[0], ".git");
    // Git hides this file on Windows. Replace the disposable pointer without opening it for writing.
    fs.unlinkSync(pointer);
    fs.writeFileSync(pointer, "gitdir: ./not/there/yet\n", { flag: "wx" });
    assert.match(await w.lead.tl(["approve", "ok"]), /delegate_task/);
  });

  test("a failing setup names its log and can be repaired", async (t) => {
    const setup =
      'case "$PWD" in */landing/*) ;; *) test -e "$TEAMLEAD_MAIN/../ok" || { echo "no network"; exit 1; } ;; esac';
    const w = world(t, { settings: { setup } });
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
    const { a } = await w.lead.tl(["approve", "ok"]).then(async (out) => ({ a: out }));
    const ref = a.match(/start (\S+)/)[1];
    const worker = w.agent("thread:w", w.root, { CODEX_THREAD_ID: "x" });
    await worker.refuses(["start", ref], /Preparing the checkout failed[\s\S]*no network/);
    fs.writeFileSync(join(w.dir, "ok"), "");
    assert.match(await worker.tl(["start", ref]), /WHERE YOU WORK/);
  });

  test("checks that change files in the project are refused", async (t) => {
    const w = world(t, { files: { "check.sh": "test -e a.txt && echo more >> base.txt; exit 0\n" } });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    await worker.refuses("finish", /changed or created these files:\n *M base\.txt/);
  });

  test("a project's own tests cannot act as the agent that runs them", async (t) => {
    const w = world(t, {
      files: {
        "check.sh":
          'env | cut -d= -f1 | grep -E "^(T3CODE_THREAD_ID|CI|TEAMLEAD_MAIN|GIT_DIR)$" | sort > "$TEAMLEAD_MAIN/../env"\n',
      },
    });
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    await worker.tl("finish");
    assert.deepEqual(lines(join(w.dir, "env")), ["CI", "TEAMLEAD_MAIN"]);
  });

  // Keep two commands competing for the checkout. Count attempts instead of assuming
  // that starting Git, PowerShell and both checks fits in two minutes on every host.
  async function compete(lead, expected) {
    const quick = hurried(lead);
    for (let attempt = 0; attempt < 24; attempt++) {
      const { ok, out } = await quick.try("go");
      if (ok && expected.test(out)) return;
      assert.ok((ok && landingWait(out)) || /Another landing is running/.test(out), out);
      await wait(300);
    }
    assert.fail(`${lead.thread} did not reach ${expected} in 24 attempts`);
  }

  test("two runs landing in one repository do not stop each other's checks forever", async (t) => {
    const two = "[ $(ls a.txt b.txt c.txt d.txt 2>/dev/null | wc -l) -lt 2 ] || sleep 4\n";
    const w = world(t, { files: { "check.sh": two } });
    const first = await begin(w, [change("a"), change("b")]);
    const other = w.agent("lead-2", w.root);
    const mine = w.lead;
    w.lead = other;
    const second = await begin(w, [change("c"), change("d")]);
    w.lead = mine;
    for (const [name, worker] of Object.entries({ ...first.workers, ...second.workers })) {
      commit(worker, { [`${name}.txt`]: "x\n" });
      await pass(worker, { [`${name}.txt`]: "y\n" });
    }
    await idle(w);
    await Promise.all([compete(mine, /FINISHED/), compete(other, /FINISHED/)]);
  });

  test("checking a landed base does not stop the next landing's check, and the other way round", async (t) => {
    const two = "[ $(ls a.txt b.txt else.txt 2>/dev/null | wc -l) -lt 2 ] || sleep 4\n";
    const w = world(t, { github: true, settings: { land: "ask" }, files: { "check.sh": two } });
    const { workers } = await begin(w, [change("a"), change("b")]);
    await pass(workers.a, { "a.txt": "a\n" });
    await w.lead.goToResult();
    w.pushAsSomeoneElse({ "else.txt": "x\n" });
    w.mergePull(1);
    await pass(workers.b, { "b.txt": "b\n" });
    await idle(w);
    await compete(w.lead, /Ready for the owner/);
  });

  test("a failure from before the machine was repaired is not blamed on a change", async (t) => {
    const w = world(t, { files: { "check.sh": 'test ! -e "$TEAMLEAD_MAIN/../database-down"\n' } });
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" });
    w.commitAsOwner({ "owner.txt": "x\n" });
    fs.writeFileSync(join(w.dir, "database-down"), "");
    assert.match(
      await w.lead.goToResult({ fails: "check" }),
      /The checks fail on main itself[\s\S]*repair this machine/,
    );
    fs.rmSync(join(w.dir, "database-down"));
    const out = await w.lead.goToResult();
    assert.match(out, /1 of 1 changes landed/);
  });

  test("a change that came back because of the machine lands after it was submitted again", async (t) => {
    const w = world(t, { files: { "check.sh": 'test ! -e "$TEAMLEAD_MAIN/../database-down"\n' } });
    const { a } = (await begin(w, [change("a")])).workers;
    await pass(a, { "a.txt": "a\n" });
    await idle(w);
    fs.writeFileSync(join(w.dir, "database-down"), "");
    await w.lead.send(calls(await w.lead.goToResult({ fails: "check" }), "t3_thread_send")[0]);
    fs.rmSync(join(w.dir, "database-down"));
    await pass(a);
    assert.match(await w.lead.goToResult(), /1 of 1 changes landed/);
  });

  // Alone a passes and together with b it fails, so go looks for the cause while "hold" exists.
  const APART = `test -e a.txt -a ! -e b.txt && while test -e "$TEAMLEAD_MAIN/../hold"; do sleep 0.1; done
test ! -e a.txt || test ! -e b.txt\n`;
  for (const [kind, options] of [
    ["setup", { settings: { setup: 'while test -e "$TEAMLEAD_MAIN/../hold"; do sleep 0.1; done' } }],
    ["check", { files: { "check.sh": APART } }],
  ])
    test(`a ${kind} that another lead's stop ended is not taken for one that failed`, async (t) => {
      const w = world(t, options);
      const { a, b } = (await begin(w, [change("a"), change("b")])).workers;
      const mine = w.lead;
      const other = (w.lead = w.agent("lead-2", w.root));
      await begin(w, [change("c")]);
      w.lead = mine;
      await pass(a, { "a.txt": "a\n" });
      await pass(b, { "b.txt": "b\n" });
      await idle(w);
      w.commitAsOwner({ "owner.txt": "x\n" });
      hold(w);
      const going = mine.tl("go");
      const alone = (dir) => fs.existsSync(join(dir, "a.txt")) && !fs.existsSync(join(dir, "b.txt"));
      const held = (job) => job.kind === kind && job.status === "running" && job.started;
      await until("it is held", () => jobs(w).some((job) => held(job) && (kind === "setup" || alone(job.dir))));
      await other.tl(["stop", "wait"]);
      free(w);
      const out = await going;
      assert.match(out, /was stopped before it ended/);
      assert.doesNotMatch(out, /Correct it|cannot land yet/);
      assert.match(
        await mine.goToResult(kind === "check" ? { fails: "check", sendTo: b } : {}),
        /LANDED {2}a|2 of 2 changes landed/,
      );
    });

  test("a new check does not run beside an outdated one in the same checkout", async (t) => {
    // Tests that need a port for themselves, as many server projects have.
    const port = 20_000 + (process.pid % 20_000);
    const server = `require("net").createServer().listen(${port}, "127.0.0.1", () => setTimeout(() => process.exit(0), 5000))`;
    const w = world(t, {
      files: { "check.sh": "test -e a.txt || exit 0\nexec node server.cjs\n", "server.cjs": server },
    });
    const { a } = (await begin(w, [change("a")])).workers;
    commit(a, { "a.txt": "a\n" });
    assert.match(await hurried(a).tl("finish"), /not done yet/);
    await wait(500);
    commit(a, { "a.txt": "better\n" }); // The worker saw something to improve while it waited.
    assert.match(await a.tl("finish"), /ready for review/);
  });

  test("only the end of a log is read, however large it is", (t) => {
    const log = join(world(t).dir, "huge.log");
    fs.writeFileSync(log, "");
    if (WINDOWS) execFileSync("fsutil", ["sparse", "setflag", log]);
    const file = fs.openSync(log, "r+");
    fs.ftruncateSync(file, 6_000_000_000); // Sparse, so it takes no room on the disk.
    fs.writeSync(file, "\nthe end\n", 6_000_000_000);
    fs.closeSync(file);
    assert.match(tail(log), /the end$/);
  });

  test("the Python environment that setup makes does not count as uncommitted work", async (t) => {
    const w = world(t, {
      files: { "requirements.txt": "", "tests/test_a.py": "def test_a():\n    pass\n", "package.json": "{}" },
    });
    // Python before 3.13, such as the one macOS has, puts no .gitignore into a new environment.
    const bin = join(w.dir, "old-python");
    const python = WINDOWS ? "python" : "python3";
    const tools = WINDOWS ? ".venv/Scripts" : ".venv/bin";
    w.write(
      {
        [python]: `#!/bin/sh\nmkdir -p ${tools}\nprintf '#!/bin/sh\\n' > ${tools}/pip\nprintf '#!/bin/sh\\n' > ${tools}/python\nchmod +x ${tools}/*\n`,
      },
      bin,
    );
    fs.chmodSync(join(bin, python), 0o755);
    w.env.PATH = [bin, w.env.PATH].join(delimiter);
    w.git("config", "--unset", "teamlead.check");
    const { a } = (await begin(w, [change("a")])).workers;
    commit(a, { "a.txt": "a\n" });
    assert.equal(w.gitIn(a.dir, "ls-files", ".venv"), "");
    assert.match(await a.tl("finish"), /ready for review/);
  });

  test("a folder that setup links from the main checkout is not committed over the owner's own folder", async (t) => {
    const w = linked(t);
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n" }); // Commits with git add -A, like most agents.
    const out = await w.lead.goToResult();
    assert.match(out, /FINISHED/);
    assert.equal(fs.readFileSync(join(w.root, "deps/big"), "utf8"), "took ten minutes to install\n");
  });

  test("a folder that setup links from the main checkout does not stop finish or landing", async (t) => {
    const w = linked(t);
    const { workers } = await begin(w, [change("a")]);
    w.commitAsOwner({ "other.txt": "x\n" }); // So landing has to check the combination.
    const worker = workers.a;
    commit(worker, { "a.txt": "a\n" });
    if (w.gitIn(worker.dir, "ls-files", "deps")) {
      w.gitIn(worker.dir, "rm", "-q", "--cached", "deps");
      w.gitIn(worker.dir, "commit", "-q", "--amend", "--no-edit");
    }
    const out = await worker.tl("finish");
    assert.match(out, /ready for review/);
    await pass(worker, { "b.txt": "b\n" });
    assert.match(await w.lead.goToResult(), /FINISHED/);
  });

  test("a check that waits for its turn says so", async (t) => {
    const w = world(t, { settings: { slots: "1" }, files: HELD });
    const { workers } = await begin(w, [change("a"), change("b")]);
    await idle(w);
    commit(workers.a, { "a.txt": "a\n" });
    commit(workers.b, { "b.txt": "b\n" });
    hold(w);
    const first = workers.a.tl("finish");
    await checking(w, workers.a.dir);
    assert.match(await hurried(workers.b).tl("finish"), /waiting for its turn, because this machine runs 1 at a time/);
    free(w);
    await first;
    assert.match(await workers.b.tl("finish"), /ready for review/);
  });

  test("a cache folder that cannot be written is named", async (t) => {
    const w = world(t);
    const { a: worker } = (await begin(w, [change("a")])).workers;
    commit(worker, { "a.txt": "a\n" });
    const closed = join(w.dir, "closed");
    fs.mkdirSync(closed);
    w.forbid(closed, "writing");
    const other = w.agent(worker.thread, worker.cwd, { ...worker.env, TEAMLEAD_CACHE: closed });
    await other.refuses("finish", /cannot use a file it needs\. (EACCES|EPERM).*closed/);
  });

  test("a result from one project is not used for another one with the same files", async (t) => {
    const w = world(t, { files: { "check.sh": 'test ! -e a.txt || test -e "$TEAMLEAD_MAIN/ok"\n' } });
    const fork = join(w.dir, "fork");
    w.git("clone", "-q", w.root, fork);
    w.gitIn(fork, "remote", "remove", "origin");
    w.configure(fork);
    w.write({ ok: "only here\n" });
    const { workers } = await begin(w, [change("a"), change("b", { repo: fork })]);
    await pass(workers.a, { "a.txt": "same\n" });
    commit(workers.b, { "a.txt": "same\n" });
    await workers.b.refuses(["-C", w.root, "finish", `${w.run().id}/b`], /The checks failed/);
  });

  for (const [name, before, after] of [
    ["check", "sleep 60", "sleep 2; test -e base.txt"],
    ["setup", "true", "touch tool"],
  ])
    test(`a ${name} that is corrected while the base branch is checked replaces the outdated one`, async (t) => {
      const needs = name === "setup" ? { check: "sleep 4; test -e tool" } : {};
      const w = world(t, { files: { ".gitignore": "tool\n" }, settings: { ...needs, [name]: before } });
      const plan = { goal: "Improve the app", changes: [change("a")] };
      await w.lead.tl("plan", plan);
      await checking(w);
      await w.lead.tl(["config", name, after]);
      await w.lead.tl("plan", plan);
      if (name === "setup")
        await until("the corrected setup passes", () =>
          jobs(w).some((job) => job.kind === "setup" && job.command === after && job.status === "passed"),
        );
      await until("the base branch passes", () => jobs(w).some(passedCheck));
      await wait(3000); // Longer than the background waits between two looks.
      assert.deepEqual(busy(w), []);
      assert.ok(Math.max(...jobs(w).map((job) => job.number)) < 3, "two checks kept stopping each other");
    });

  test("nothing is checked in the background after stop", async (t) => {
    const w = world(t, { settings: { check: "sleep 60" } });
    await begin(w, [change("a")]);
    await checking(w);
    await w.lead.tl(["stop", "enough"]);
    await until("the check ends", () => busy(w).length === 0);
    await wait(3000);
    assert.deepEqual(busy(w), [], "it started again");
  });

  test("setup does not install through a link to the packages of the main checkout", async (t) => {
    const w = world(t, {
      files: {
        ".gitignore": "node_modules\n",
        "package.json": '{"name":"app","version":"1.0.0"}\n',
        "package-lock.json": '{"name":"app","version":"1.0.0","lockfileVersion":3,"packages":{}}\n',
      },
      settings: { setup: `npm ci && { test -e node_modules || ${linkFolder("node_modules")}; }` },
    });
    w.write({ "node_modules/tool/index.js": "\n" });
    // T3 or a hook of the project can have linked them before.
    const hook = `#!/bin/sh\nexport TEAMLEAD_MAIN=${word(w.root)}\ntest -e node_modules || ${linkFolder("node_modules")}\n`;
    w.write({ "post-checkout": hook }, join(w.root, ".git/hooks"));
    fs.chmodSync(join(w.root, ".git/hooks/post-checkout"), 0o755);
    const { workers } = await begin(w, [change("a")]);
    await pass(workers.a, { "a.txt": "a\n", "package.json": '{"name":"app","version":"1.0.1"}\n' });
    assert.match(await w.lead.goToResult(), /FINISHED/);
    assert.ok(fs.existsSync(join(w.root, "node_modules/tool/index.js")), "the owner's packages are gone");
  });

  test("a change that brings the first package of a project lands", async (t) => {
    const w = world(t, {
      files: {
        ".gitignore": "node_modules\n",
        "tool/package.json": '{"name":"tool","version":"1.0.0"}\n',
        "tool/index.js": "\n",
        "check.sh": "test ! -e uses-tool.txt || test -e node_modules/tool/index.js\n",
      },
    });
    const { workers } = await begin(w, [change("a")]);
    workers.a.env = { ...workers.a.env, TEAMLEAD_WAIT: "0" }; // Force separate finish calls for setup and checks.
    const manifest = { name: "app", dependencies: { tool: "file:./tool" } };
    await pass(workers.a, { "package.json": JSON.stringify(manifest), "uses-tool.txt": "x\n" });
    assert.match(await w.lead.goToResult(), /FINISHED/);
  });
});
