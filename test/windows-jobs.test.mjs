import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { begin, change, commit, hurried, jobs, pass, until, world } from "./world.mjs";

const windows = process.platform === "win32";

test("a missing shell explains what to repair and the same check can run again", { skip: windows }, async (t) => {
  const w = world(t);
  const { a } = (await begin(w, [change("a")])).workers;
  commit(a, { "a.txt": "a\n" });
  const bin = join(w.dir, "only git");
  fs.mkdirSync(bin);
  fs.symlinkSync(w.lead.exec("which", ["git"]).trim(), join(bin, "git"));
  a.env = { ...a.env, PATH: bin };
  await a.refuses("finish", /cannot start sh.*PATH/i);
  delete a.env.PATH;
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
    assert.match(await w.lead.tl("go"), /Worktrees that were not removed/);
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
  assert.match(await w.lead.tl("go"), /FINISHED/);
  assert.ok(fs.existsSync(join(w.dir, "hook")));
  assert.equal(w.gitIn(bare, "show", "main:a.txt"), "a");
});

const watcher = {
  "check.sh": "test -f a.txt || exit 0\nnode start.cjs\n",
  "start.cjs": `const {spawn} = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {stdio:'ignore'});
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
    const w = world(t, { files: watcher, settings: { minutes: how === "timeout" ? "0.08" : "1", slots: "1" } });
    const { a, b } = (await begin(w, [change("b"), change("a")])).workers;
    commit(a, { "a.txt": "a\n", ...(how === "success" && { leave: "" }) });
    const pidFile = join(w.dir, "watcher");
    if (how === "stop") {
      await hurried(a).tl("finish");
      await until("the watcher starts", () => fs.existsSync(pidFile));
      commit(b, { "b.txt": "b\n" });
      assert.match(await hurried(b).tl("finish"), /waiting for its turn/);
      await w.lead.tl(["stop", "enough"]);
      const stopped = jobs(w);
      assert.ok(!stopped.some((job) => job.status === "running"));
      assert.equal(stopped.find((job) => job.dir === b.dir && job.kind === "check").exit, null);
    } else if (how === "timeout") await a.refuses("finish", /stopped after 0.08 minutes/);
    else assert.match(await a.tl("finish"), /ready for review/);
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    // A leaked process would exit by itself after a minute.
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
  assert.match(await w.lead.tl("go"), /FINISHED/);
  assert.equal(fs.existsSync(a.dir), false);
  await until(
    "old checkouts are gone",
    () => !fs.readdirSync(dirname(a.dir)).some((name) => name.includes(".teamlead-old-")),
  );
  assert.equal(fs.readFileSync(join(w.root, "shared/owner"), "utf8"), "keep\n");
});
