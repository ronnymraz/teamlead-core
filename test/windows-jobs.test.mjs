import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { test } from "./suite.mjs";
import { spawn } from "./tools.mjs";
import { locked } from "../teamlead-v2/store.mjs";
import {
  begin,
  calls,
  change,
  commit,
  free,
  hold,
  hurried,
  jobs,
  pass,
  until,
  withFilesystem,
  world,
} from "./world.mjs";

const windows = process.platform === "win32";

test("a missing shell explains what to repair and the same check can run again", async (t) => {
  const w = world(t);
  const { a } = (await begin(w, [change("a")])).workers;
  commit(a, { "a.txt": "a\n" });
  const original = a.env;
  if (windows) {
    // The runner finds sh beside Git even when it is absent from PATH.
    const missing = withFilesystem(
      w,
      `
      const exists = fs.existsSync;
      fs.existsSync = file => require("node:path").basename(String(file)) !== "sh.exe" && exists(file);`,
    );
    a.env = { ...original, ...missing };
    await a.refuses("finish", /Cannot find Git for Windows sh\.exe.*PATH/);
  } else {
    const bin = join(w.dir, "only git");
    fs.mkdirSync(bin);
    fs.symlinkSync(w.lead.exec("which", ["git"]).trim(), join(bin, "git"));
    a.env = { ...original, PATH: bin };
    await a.refuses("finish", /cannot start sh.*PATH/i);
  }
  a.env = original;
  assert.match(await a.tl("finish"), /ready for review/);
});

test("a worktree that cannot move keeps all its files and Git registration", async (t) => {
  const w = world(t);
  const { a } = (await begin(w, [change("a")])).workers;
  await pass(a, { "a.txt": "a\n" });
  let holder;
  if (windows) {
    // A process with this working directory holds it open on Windows.
    holder = spawn(process.execPath, ["-e", "process.send('ready'); setTimeout(() => {}, 60000)"], {
      env: w.env,
      cwd: a.dir,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    await once(holder, "message");
  } else fs.chmodSync(dirname(a.dir), 0o555);
  try {
    assert.match(await w.lead.goThroughChecks(), /Worktrees that were not removed/);
    assert.equal(fs.readFileSync(join(a.dir, "a.txt"), "utf8"), "a\n");
    assert.equal(w.gitIn(a.dir, "rev-parse", "HEAD"), w.change("a").head);
  } finally {
    if (!holder) fs.chmodSync(dirname(a.dir), 0o755);
    else if (holder.exitCode === null) {
      holder.kill();
      await once(holder, "exit");
    }
  }
});

test("setup, check, pre-push and push use Git's shell and utilities with only Git and Node on PATH", async (t) => {
  const w = world(t, {
    files: { ".gitignore": "tool\n" },
    settings: {
      land: "push",
      setup: "printf '%s\\n' 'two words' | sed s/two/three/ > tool",
      check: "sh -c 'grep -qx \"three words\" tool'",
    },
  });
  const bare = join(w.dir, "remote.git");
  w.git("clone", "--bare", "-q", w.root, bare);
  w.git("remote", "add", "origin", bare);
  w.beforePush('grep -qx "three words" tool && touch "$TEAMLEAD_MAIN/../hook"');
  if (windows) {
    const git = w.env.PATH.split(delimiter).find((dir) => fs.existsSync(join(dir, "git.exe")));
    w.env.PATH = [git, dirname(process.execPath)].join(delimiter);
  }
  const { a } = (await begin(w, [change("a")])).workers;
  await pass(a, { "a.txt": "a\n" });
  assert.match(await w.lead.goThroughChecks(), /FINISHED/);
  assert.ok(fs.existsSync(join(w.dir, "hook")));
  assert.equal(w.gitIn(bare, "show", "main:a.txt"), "a");
});

const watcher = {
  "check.sh": "test -f a.txt || exit 0\nnode start.cjs\n",
  "start.cjs": `const {spawn} = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {stdio:'ignore',windowsHide:true});
require('node:fs').writeFileSync(require('node:path').join(process.env.TEAMLEAD_MAIN, '../watcher'), String(child.pid));
if (require('node:fs').existsSync('leave')) child.unref();\n`,
};
function ended(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

for (const how of ["timeout", "success", "stop"])
  test(`${how} ends a native grandchild and frees the slot`, async (t) => {
    // Allow time for PowerShell, Git's shell and Node to start. The watcher never exits on its own.
    const w = world(t, { files: watcher, settings: { minutes: "1", slots: "1" } });
    const { a, b } = (await begin(w, [change("b"), change("a")])).workers;
    commit(a, { "a.txt": "a\n", ...(how === "success" && { leave: "" }) });
    const pidFile = join(w.dir, "watcher");
    const readPid = () => Number(fs.readFileSync(pidFile, "utf8"));
    if (how === "success") assert.match(await a.tl("finish"), /ready for review/);
    else {
      await Promise.all([
        how === "timeout" ? a.refuses("finish", /stopped after 1 minutes/) : hurried(a).tl("finish"),
        until("the watcher starts", () => {
          if (!fs.statSync(pidFile, { throwIfNoEntry: false })?.size) return false;
          assert.ok(!ended(readPid()), "the watcher should be alive during the check");
          return true;
        }),
      ]);
    }
    if (how === "stop") {
      commit(b, { "b.txt": "b\n" });
      assert.match(await hurried(b).tl("finish"), /waiting for its turn/);
      await w.lead.tl(["stop", "enough"]);
      const stopped = jobs(w);
      assert.ok(!stopped.some((job) => job.status === "running"));
      assert.equal(stopped.find((job) => job.dir === b.dir && job.kind === "check").exit, null);
    }
    const pid = readPid();
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    const deadline = Date.now() + 10_000;
    await until("the native watcher ends", () => {
      assert.ok(Date.now() < deadline, "the watcher outlived the job");
      return ended(pid);
    });
    assert.deepEqual(
      fs.readdirSync(join(w.env.TEAMLEAD_CACHE, "queue")).filter((name) => /^\d/.test(name)),
      [],
    );
  });

test("setup links into the main checkout stay out of Git and survive cleanup of readonly trees", async (t) => {
  const w = world(t, {
    settings: { setup: "node setup.cjs", check: "grep -qx keep deps/owner" },
    files: {
      ".gitignore": "modules/\n",
      "setup.cjs": `const fs = require('node:fs');
const path = require('node:path');
fs.symlinkSync(path.join(process.env.TEAMLEAD_MAIN, 'shared'), 'deps', 'junction');
fs.mkdirSync('modules');
fs.writeFileSync('modules/tool', 'done');
fs.chmodSync('modules/tool', 0o400);
fs.chmodSync('modules', 0o500);\n`,
    },
  });
  w.write({ "shared/owner": "keep\n" });
  const { a } = (await begin(w, [change("a")])).workers;
  await pass(a, { "a.txt": "a\n" });
  assert.equal(w.gitIn(a.dir, "ls-files", "deps"), "");
  assert.match(await w.lead.goThroughChecks(), /FINISHED/);
  assert.equal(fs.existsSync(a.dir), false);
  await until(
    "old checkouts are gone",
    () => !fs.readdirSync(dirname(a.dir)).some((name) => name.includes(".teamlead-old-")),
  );
  assert.equal(fs.readFileSync(join(w.root, "shared/owner"), "utf8"), "keep\n");
});

test("cancelling a base check leaves no verdict or list of usual dirty files", async (t) => {
  const w = world(t, {
    settings: { check: "true" },
    files: {
      "check.sh":
        'touch temp-artifact; while test -e "$TEAMLEAD_MAIN/../hold"; do sleep 0.1; done; rm temp-artifact; test ! -e broken\n',
    },
  });
  const { a } = (await begin(w, [change("a")])).workers;
  await until("the first base check passes", () => jobs(w).some((job) => job.status === "passed"));
  w.git("config", "teamlead.check", "sh check.sh");
  hold(w);
  const other = w.agent("second-lead", w.root);
  await other.tl("plan", { goal: "Another change", changes: [change("b")] });
  await other.tl(["approve", "yes"]);
  await until("the check creates a temporary file", () =>
    jobs(w).some((job) => fs.existsSync(join(job.dir, "temp-artifact"))),
  );
  await other.tl(["stop", "pause"]);
  free(w);
  const check = jobs(w).find((job) => job.command === "sh check.sh");
  assert.equal(check.exit, null);
  commit(a, { broken: "x" });
  const out = await a.refuses("finish", /The checks failed/);
  assert.doesNotMatch(out, /The checks also fail/);
  assert.equal(check.left, undefined);
});

const heldSetup = 'while test -e "$TEAMLEAD_MAIN/../hold"; do sleep 0.1; done';

test("an interrupted setup on main does not hold up a new launch", async (t) => {
  const w = world(t);
  await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
  await until("the first base check passes", () => jobs(w).some((job) => job.status === "passed"));
  // The detached command can still wake up and read the new setup after its job passed.
  await until("the plan's base check exits", () => fs.readdirSync(w.processes).length === 0);
  await w.lead.tl(["approve", "yes"]);
  w.git("config", "teamlead.setup", heldSetup);
  hold(w);
  try {
    const base = w.lead.try(["check-base", w.root, w.run().id, w.root]);
    await until("setup starts", () => jobs(w).some((job) => job.kind === "setup" && job.started));
    await w.lead.tl(["stop", "pause"]);
    assert.match((await base).out, /was stopped/);
    const out = await hurried(w.lead).tl(["continue", "yes"]);
    assert.doesNotMatch(out, /Checking main again/);
    assert.equal(calls(out, "delegate_task").length, 1);
    assert.equal(jobs(w).find((job) => job.kind === "setup").number, 1);
  } finally {
    free(w);
  }
});

test("the background base check does not restart an interrupted setup after continue", async (t) => {
  const w = world(t, { settings: { setup: heldSetup } });
  hold(w);
  try {
    await w.lead.tl("plan", { goal: "Improve the app", changes: [change("a")] });
    await w.lead.tl(["approve", "yes"]);
    await until("setup runs between looks by the background check", () =>
      jobs(w).some((job) => job.kind === "setup" && job.started && !fs.existsSync(job.dir + ".lock")),
    );
    await w.lead.tl(["stop", "pause"]);
    assert.equal(jobs(w).find((job) => job.kind === "setup").exit, null);
    const out = await hurried(w.lead).tl(["continue", "yes"]);
    assert.equal(calls(out, "delegate_task").length, 1);
  } finally {
    free(w);
  }
  await until("the plan's base check exits", () => fs.readdirSync(w.processes).length === 0);
  assert.equal(jobs(w).find((job) => job.kind === "setup").number, 1);
});

test("stop during checkout prevents the background command from starting a base check afterwards", async (t) => {
  const w = world(t, { settings: { check: "sleep 30", slots: "1" } });
  const hooks = join(w.root, ".git/hooks");
  w.write(
    {
      "post-checkout":
        '#!/bin/sh\ncase "$PWD" in */landing/*) touch "$HOME/../there"; while test -e "$HOME/../hold"; do sleep 0.1; done;; esac\n',
    },
    hooks,
  );
  fs.chmodSync(join(hooks, "post-checkout"), 0o755);
  hold(w);
  try {
    await begin(w, [change("a")]);
    await until("Git is checking out the base", () => fs.existsSync(join(w.dir, "there")));
    const stopping = w.lead.tl(["stop", "pause"]);
    const landing = join(w.env.TEAMLEAD_CACHE, "landing");
    await until("stop waits for the checkout", () => fs.readdirSync(landing).some((name) => name.includes(".lock-")));
    free(w);
    await stopping;
    assert.deepEqual(jobs(w), []);
  } finally {
    free(w);
    if (jobs(w).some((job) => job.status === "running")) await w.lead.tl(["stop", "again"]);
  }
});

test("a worker already waiting to start a job cannot start it after stop", async (t) => {
  const w = world(t);
  const { a } = (await begin(w, [change("a")])).workers;
  await until("the base check ends", () => jobs(w).some((job) => job.status === "passed"));
  commit(a, { "a.txt": "a\n" });
  const folder = join(w.env.TEAMLEAD_CACHE, "jobs");
  let finish, stop;
  await locked(join(folder, ".lock"), async () => {
    finish = a.try("finish");
    await until("the worker waits to start its check", () =>
      fs.readdirSync(folder).some((name) => name.startsWith(".lock-")),
    );
    stop = w.lead.tl(["stop", "pause"]);
    await until("the lead records the stop", () => w.run().phase === "stopped");
  });
  await Promise.all([finish, stop]);
  assert.ok(!jobs(w).some((job) => job.dir === a.dir));
});
