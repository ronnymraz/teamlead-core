import assert from "node:assert/strict";
import fs from "node:fs";
import { join, sep } from "node:path";
import { test } from "./suite.mjs";
import { ASIDE, mainCheckout, within } from "../teamlead-v2/store.mjs";
import { approval, begin, block, calls, change, commit, hand, pass, submit, withFilesystem, world } from "./world.mjs";

const quiet = { settings: { check: "none", setup: "none", reviewer: "none" } };

test("background checks, Git and cleanup launch without a console", { timeout: 90_000 }, async (t) => {
  const w = world(t);
  const record = join(w.dir, "launches");
  Object.assign(
    w.env,
    withFilesystem(
      w,
      `
    const child = require("node:child_process");
    for (const method of ["spawn", "spawnSync"]) {
      const run = child[method];
      child[method] = (program, args, options) => {
        const command = program !== process.execPath ? program : args[0].endsWith("cleanup.mjs") ? "cleanup" : args[1];
        const stdio = [options?.stdio].flat();
        const unsafe = !options?.windowsHide || (process.platform === "win32" && !options.detached &&
          stdio.some((fd) => Number.isInteger(fd) || fd === "inherit"));
        fs.appendFileSync(${JSON.stringify(record)}, (unsafe ? "visible " : "") + command + "\\n");
        if (unsafe) throw new Error("would launch with a console: " + program);
        return run(program, args, options);
      };
    }
    require("node:module").syncBuiltinESMExports();`,
    ),
  );
  const {
    workers: { a },
  } = await begin(w, [change("a")]);
  await pass(a, { "a.txt": "one" });
  assert.match(await w.lead.goThroughChecks(), /FINISHED/);
  const launches = fs.readFileSync(record, "utf8").split("\n");
  for (const name of ["git", "check-base", "run-job", "cleanup"]) assert.ok(launches.includes(name), name);
  assert.ok(launches.some((name) => /(?:powershell\.exe|^sh)$/i.test(name)));
  assert.ok(!launches.some((name) => name.startsWith("visible ")));
});

test("a busy JSON replacement retries without losing the previous run or leaving temporary files", async (t) => {
  const w = world(t, quiet);
  await w.lead.tl("plan", { goal: "Keep this plan", changes: [change("a")] });
  const dir = join(w.root, ".teamlead/runs");
  const file = join(dir, w.run().id + ".json");
  const previous = w.run();
  const before = fs.readdirSync(dir).sort();
  const busy = (always) =>
    w.agent(
      w.lead.thread,
      w.root,
      withFilesystem(
        w,
        `
    const rename = fs.renameSync;
    let tried = 0;
    fs.renameSync = (from, to) => {
      if (to === ${JSON.stringify(file)} && (tried++ < 3 || ${always})) {
        if (tried > 120 || !fs.existsSync(to)) throw Error("replacement was not bounded and atomic");
        const code = process.platform === "win32" ? ["EBUSY","EPERM","EACCES"][tried % 3] : "EBUSY";
        throw Object.assign(Error("file is open"), {code});
      }
      return rename(from, to);
    };`,
      ),
    );
  await busy(true).refuses(["stop", "pause"], /file is open/);
  assert.deepEqual(w.run(), previous);
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
  await busy(false).tl(["stop", "pause"]);
  assert.equal(w.run().revision, (previous.revision ?? 1) + 1);
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
});

test("concurrent commands take an empty Windows lock, recover a dead owner and keep every plan", async (t) => {
  const w = world(t, quiet);
  const dir = join(w.root, ".teamlead/runs");
  const lock = join(dir, ".lock");
  fs.mkdirSync(lock, { recursive: true });
  const env = withFilesystem(
    w,
    `
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to.endsWith(".lock") && fs.existsSync(to))
        throw Object.assign(Error("cannot replace a directory"), { code: "EPERM" });
      return rename(from, to);
    };`,
  );
  const plan = (i) => w.agent("thread-" + i, w.root, env).tl("plan", { goal: "Goal " + i, changes: [change("a")] });
  await plan(0);
  fs.mkdirSync(lock);
  fs.writeFileSync(join(lock, "1@1@old"), "");
  await Promise.all(Array.from({ length: 8 }, (_, i) => plan(i + 1)));
  const rows = JSON.parse(fs.readFileSync(join(dir, "index.json")));
  const active = fs.readFileSync(join(dir, "active"), "utf8").trim().split("\n");
  assert.equal(new Set(rows.map(({ lead }) => lead)).size, 9);
  assert.deepEqual(active.sort(), rows.map(({ id }) => w.run(id).id).sort());
  assert.equal(fs.existsSync(lock), false);
});

test("a real lock access failure is reported without waiting for a holder", async (t) => {
  const w = world(t, quiet);
  const env = withFilesystem(
    w,
    `
    const rename = fs.renameSync;
    let tries = 0;
    fs.renameSync = (from, to) => {
      if (to.endsWith(".lock")) {
        if (++tries > 4) throw Error("kept retrying a denied rename");
        throw Object.assign(Error("denied"), { code: "EACCES" });
      }
      return rename(from, to);
    };`,
  );
  await w.agent("lead", w.root, env).refuses("plan", /denied/, { goal: "Plan", changes: [change("a")] });
});

test("two projects planning work in one repository both keep their recovery links", async (t) => {
  const w = world(t, quiet);
  const other = w.secondRepository("other");
  const shared = w.secondRepository("shared");
  w.configure(shared, quiet.settings);
  const env = withFilesystem(
    w,
    `
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (require("node:path").basename(require("node:path").dirname(to)) === "projects" && !to.endsWith(".lock"))
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      return rename(from, to);
    };`,
  );
  const leads = [w.root, other].map((root, i) => w.agent("lead-" + i, root, env));
  await Promise.all(leads.map((lead) => lead.tl("plan", { goal: "Plan", changes: [change("a", { repo: shared })] })));
  for (const lead of leads) assert.match(await w.agent(lead.thread, shared).tl("recover"), /You lead/);
});

test("path comparisons use directory boundaries, the native separator and the volume", () => {
  assert.ok(within("src/", "src/./lib"));
  assert.ok(!within("src", "src/../src2/x"));
  assert.ok(!within("src", "src2/x"));
  assert.ok(within("src", "src/..extra"));
  if (sep === "\\") {
    assert.ok(within("C:\\Code Files", "c:/code files/sub"));
    assert.ok(within("/c/Code Files/", "C:\\code files\\sub"));
    assert.ok(!within("C:\\Code", "D:/Code/sub"));
    assert.ok(ASIDE.test("C:\\a.teamlead-old-1234567890123\\child"));
  } else {
    assert.ok(within("/", "/src"));
    assert.ok(!within("Src", "src/x"));
    assert.ok(!within("src", "src\\x"));
    assert.ok(!ASIDE.test("/a.teamlead-old-1234567890123\\child"));
  }
});

test("a plan and Git agree on a tracked repository and its worktree with spaces", async (t) => {
  const w = world(t, quiet);
  const repo = w.secondRepository("Site Files", { tracked: true });
  w.configure(repo, quiet.settings);
  const bash = (path) => path.replaceAll("\\", "/").replace(/^([A-Za-z]):/, "/$1");
  const spelling = sep === "\\" ? bash(repo).toLowerCase() : repo;
  const {
    proposal,
    workers: { a },
  } = await begin(w, [
    change("a", { repo: spelling, files: ["src/../lib/"] }),
    change("b", { repo, files: [join("lib", "x.js")] }),
  ]);
  assert.match(proposal, /a and b both list/);
  const tree = join(a.cwd, "../Site Files");
  assert.equal(w.change("a").dir, tree);
  assert.equal(mainCheckout(tree), repo);
  await w.lead.refuses("plan", /not the main checkout/, { changes: [change("c", { repo: tree })] });
  await pass(a, { "one.txt": "one" });
  await w.lead.tl("go");
  assert.ok(!fs.existsSync(tree));
  assert.ok(fs.existsSync(repo));
});

test("a worker can start while Git is writing another checkout's commondir", async (t) => {
  const w = world(t, quiet);
  const {
    workers: { a },
  } = await begin(w, [change("a")]);
  const other = join(w.dir, "other");
  w.git("worktree", "add", "--detach", other, "HEAD");
  const file = join(w.gitIn(other, "rev-parse", "--absolute-git-dir"), "commondir");
  // Hold the file empty for exactly one listing, between creation and the first write.
  const env = withFilesystem(
    w,
    `
    const child = require("node:child_process");
    const spawn = child.spawnSync;
    const file = ${JSON.stringify(file)};
    let writing = true;
    child.spawnSync = (command, args, options) => {
      if (!writing || command !== "git" || args[0] !== "worktree" || args[1] !== "list") return spawn(command, args, options);
      writing = false;
      const content = fs.readFileSync(file);
      fs.truncateSync(file);
      try { return spawn(command, args, options); }
      finally { fs.writeFileSync(file, content); }
    };`,
  );
  await w.agent(a.thread, a.cwd, env).tl(a.first);
  assert.equal(w.change("a").dir, a.cwd);
});

test("an unexpected checkout in the work cache is never switched or adopted", async (t) => {
  const w = world(t, quiet);
  await w.lead.tl("plan", { goal: "Work", changes: [change("a", { build: "lead" })] });
  await w.lead.tl(["approve", "yes"]);
  const dir = join(w.env.TEAMLEAD_CACHE, "work", w.run().id + "_a");
  w.git("worktree", "add", "-qb", "mine", dir);
  await w.lead.refuses("start " + w.run().id + "/a", /checkout/);
  assert.equal(w.gitIn(dir, "branch", "--show-current"), "mine");
});

test("a checkout that has taken the worker's place stays, even in the same repository", async (t) => {
  const w = world(t, quiet);
  const {
    workers: { a, b },
  } = await begin(w, [change("a"), change("b")]);
  await pass(a, { "a.txt": "done" });
  await pass(b, { "b.txt": "done" });
  const other = w.secondRepository("other");
  w.git("worktree", "remove", a.cwd);
  w.git("worktree", "remove", b.cwd);
  w.git("worktree", "add", "-qb", "other-branch", b.cwd);
  w.gitIn(other, "worktree", "add", "-qb", "unrelated", a.cwd);
  const out = await w.lead.tl("go");
  assert.match(out, /Worktrees that were not removed/);
  assert.equal(w.gitIn(a.cwd, "branch", "--show-current"), "unrelated");
  assert.equal(w.gitIn(b.cwd, "branch", "--show-current"), "other-branch");
});

test("cleanup retries a busy checkout, checks again for edits and reports what stays", async (t) => {
  const w = world(t, quiet);
  const { workers } = await begin(
    w,
    ["a", "b", "c"].map((id) => change(id)),
  );
  for (const [id, worker] of Object.entries(workers)) await pass(worker, { [id + ".txt"]: id });
  const { a, b, c } = workers;
  const env = withFilesystem(
    w,
    `
    const read = fs.readdirSync;
    const [a, b, c] = ${JSON.stringify([a.cwd, b.cwd, c.cwd])};
    const seen = new Set();
    fs.readdirSync = (dir, ...args) => {
      if (dir === c || ([a,b].includes(dir) && !seen.has(dir))) {
        seen.add(dir);
        if (dir === b) fs.writeFileSync(dir + "/notes", "keep");
        throw Object.assign(Error("busy"), { code: "EBUSY" });
      }
      return read(dir, ...args);
    };`,
  );
  const out = await w.agent(w.lead.thread, w.root, env).tl("go");
  assert.match(out, /FINISHED/);
  assert.ok(!fs.existsSync(a.cwd));
  assert.equal(fs.readFileSync(join(b.cwd, "notes"), "utf8"), "keep");
  assert.match(out, /b: .*has files that were not committed/);
  assert.match(out, /c: .*busy/);
  assert.ok(fs.existsSync(c.cwd));
});

test("a linked cache parent works through start, finish and cleanup, but a linked checkout is refused", async (t) => {
  const w = world(t, quiet);
  const real = join(w.dir, "real cache");
  fs.mkdirSync(real);
  fs.symlinkSync(real, w.env.TEAMLEAD_CACHE, "junction");
  await begin(w, [change("a", { build: "lead" })]);
  const ref = w.run().id + "/a";
  w.lead.brief = await w.lead.tl("start " + ref);
  const dir = w.change("a").dir;
  commit(w.lead, { "a.txt": "done" });
  await w.lead.tl("start " + ref);
  const moved = dir + ".moved";
  w.git("worktree", "move", dir, moved);
  fs.symlinkSync(moved, dir, "junction");
  await w.lead.refuses("finish " + ref, /checkout/);
  fs.unlinkSync(dir);
  w.git("worktree", "move", moved, dir);
  assert.match(await w.lead.tl("finish " + ref), /a is done/);
  assert.doesNotMatch(await w.lead.tl("go"), /not removed/);
  assert.ok(!fs.existsSync(dir));
});

test(
  "a failed move with a busy file inside the worktree is retried without breaking Git registration",
  { skip: process.getuid?.() === 0 },
  async (t) => {
    const w = world(t, quiet);
    const {
      workers: { a },
    } = await begin(w, [change("a")]);
    await pass(a, { "packages/web/a.txt": "one" });
    const failure = join(w.dir, "move-error");
    const env = withFilesystem(
      w,
      `
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (from !== ${JSON.stringify(a.cwd)}) return rename(from, to);
      fs.renameSync = rename;
      const parent = require("node:path").dirname(from);
      const inner = require("node:path").join(from, "packages", "web");
      const cwd = process.cwd();
      if (process.platform === "win32") process.chdir(from);
      else {
        fs.chmodSync(parent, 0o555);
        fs.chmodSync(inner, 0o555);
      }
      try {
        return rename(from, to);
      } catch (error) {
        fs.writeFileSync(${JSON.stringify(failure)}, error.code);
        throw error;
      } finally {
        if (process.platform === "win32") process.chdir(cwd);
        else setTimeout(() => {
          fs.chmodSync(parent, 0o755);
          fs.chmodSync(inner, 0o755);
        }, 50);
      }
    };`,
    );
    const out = await w.agent(w.lead.thread, w.root, env).tl("go");
    assert.match(fs.readFileSync(failure, "utf8"), sep === "\\" ? /^EBUSY$/ : /^(EACCES|EPERM)$/);
    assert.doesNotMatch(out, /not removed/);
    assert.ok(!fs.existsSync(a.cwd));
    assert.equal(w.git("worktree", "list").split("\n").length, 1, "only the main checkout remains registered");
  },
);

test("a new go completes cleanup interrupted between three tracked repositories", async (t) => {
  const w = world(t, quiet);
  const repo = w.secondRepository("site", { tracked: true });
  w.secondRepository("docs", { tracked: true });
  w.configure(repo, quiet.settings);
  const {
    workers: { a },
  } = await begin(w, [change("a", { repo })]);
  await pass(a, { "a.txt": "one" });
  const docs = join(a.cwd, "../docs");
  const env = withFilesystem(
    w,
    `
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (from === ${JSON.stringify(docs)} && to.includes(".teamlead-old-")) process.exit(27);
      return rename(from, to);
    };`,
  );
  assert.equal((await w.agent(w.lead.thread, w.root, env).try("go")).ok, false);
  assert.ok(!fs.existsSync(a.cwd));
  assert.ok(fs.existsSync(a.dir));
  assert.ok(fs.existsSync(docs));
  assert.doesNotMatch(await w.lead.tl("go"), /not removed/);
  assert.ok(!fs.existsSync(a.dir));
  assert.ok(!fs.existsSync(docs));
});

test("an interrupted review resumes after Git created the detached cache checkout", async (t) => {
  const w = world(t);
  const repo = w.secondRepository("site");
  const {
    workers: { a },
  } = await begin(w, [change("a", { repo, risk: "high" })]);
  commit(a, { "a.txt": "one" });
  const call = calls(await a.tl("finish"), "delegate_task")[1];
  const dir = join(w.env.TEAMLEAD_CACHE, "work", w.run().id + "_a.risk");
  const file = join(w.root, ".teamlead/runs", w.run().id + ".json");
  const options = w.env.NODE_OPTIONS;
  Object.assign(
    w.env,
    withFilesystem(
      w,
      `
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === ${JSON.stringify(file)} && fs.existsSync(${JSON.stringify(join(dir, ".git"))})) process.exit(27);
      return rename(from, to);
    };`,
    ),
  );
  await assert.rejects(a.launch(call), /failed/);
  w.env.NODE_OPTIONS = options;
  assert.ok(fs.existsSync(join(dir, ".git")));
  const risk = Object.values(a.children)[0];
  assert.match(await risk.tl(risk.first), /WHAT TO REVIEW/);
  assert.equal(w.gitIn(dir, "rev-parse", "HEAD"), w.change("a").head);
});

for (const cache of [true, false])
  test(
    cache
      ? "a new Cursor review round can reuse its own cache checkout"
      : "a reviewer can continue after T3 remakes its checkout",
    async (t) => {
      const settings = {
        check: "none",
        setup: "none",
        judge: "none",
        reviewer:
          "claudeAgent claude-opus-5-6 high, " + (cache ? "cursor grok-4.7 high" : "antigravity gemini-4-neon high"),
      };
      const w = world(t, { settings });
      const repo = cache ? w.secondRepository("site") : w.root;
      if (cache) w.configure(repo, settings);
      const {
        workers: { a },
      } = await begin(w, [change("a", { repo, risk: "high" })]);
      commit(a, { "a.txt": "one" });
      const [general, risk] = await hand(a);
      await submit(general, block());
      await submit(risk, approval());
      await a.tl("finish");
      const dir = w.change("a").reviewers[1].dir;
      if (!cache) {
        w.git("worktree", "remove", "--force", dir);
        risk.wake();
      }
      const fix = commit(a, { "a.txt": "two" });
      await hand(a);
      assert.equal(w.gitIn(dir, "rev-parse", "HEAD"), fix);
      assert.equal(w.gitIn(dir, "branch", "--show-current"), "");
    },
  );

test("a detached cache checkout that the reviewer never reserved is left alone", async (t) => {
  const w = world(t);
  const repo = w.secondRepository("site");
  const {
    workers: { a },
  } = await begin(w, [change("a", { repo, risk: "high" })]);
  commit(a, { "a.txt": "one" });
  const call = calls(await a.tl("finish"), "delegate_task")[1];
  const dir = join(w.env.TEAMLEAD_CACHE, "work", w.run().id + "_a.risk");
  w.gitIn(repo, "worktree", "add", "-q", "--detach", dir);
  w.write({ notes: "keep" }, dir);
  await assert.rejects(a.launch(call), /already in use/);
  assert.equal(fs.readFileSync(join(dir, "notes"), "utf8"), "keep");
});

test("a run planned in a second repository uses the checkout where T3 started the worker", async (t) => {
  const w = world(t, quiet);
  const site = w.secondRepository("site", { tracked: true });
  w.configure(site, quiet.settings);
  await w.lead.tl(["-C", site, "plan"], { goal: "Work", changes: [change("a", { repo: w.root })] });
  const [call] = calls(await w.lead.tl(["-C", site, "approve", "yes"]), "delegate_task");
  const worker = await w.lead.launch(call);
  assert.ok(worker.brief.includes("WHERE YOU WORK\n  " + worker.cwd + "\n"), worker.brief);
});

test("a busy worktree stays intact and a retry never removes a different branch or new files", async (t) => {
  const w = world(t, quiet);
  const { workers } = await begin(
    w,
    ["a", "b", "c"].map((id) => change(id)),
  );
  for (const [id, worker] of Object.entries(workers)) await pass(worker, { [id + ".txt"]: id });
  const { a, b, c } = workers;
  const env = withFilesystem(
    w,
    `
    const rename = fs.renameSync;
    const [a,b,c] = ${JSON.stringify([a.cwd, b.cwd, c.cwd])};
    const tried = new Set();
    fs.renameSync = (from, to) => {
      if (from === a || ([b,c].includes(from) && !tried.has(from))) {
        tried.add(from);
        if (from === b) fs.writeFileSync(from + "/notes", "keep");
        if (from === c) require("node:child_process").execFileSync("git", ["switch", "-qc", "mine"], {cwd:from,windowsHide:true});
        throw Object.assign(Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY", syscall: "rename" });
      }
      return rename(from, to);
    };`,
  );
  const out = await w.agent(w.lead.thread, w.root, env).tl("go");
  assert.match(out, /a: .*because it could not be moved \(EBUSY: resource busy or locked, rename/);
  assert.equal(w.gitIn(a.cwd, "rev-parse", "HEAD"), w.change("a").head);
  assert.match(out, /b: .*not committed/);
  assert.equal(fs.readFileSync(join(b.cwd, "notes"), "utf8"), "keep");
  assert.match(out, /c: .*different branch/);
  assert.equal(w.gitIn(c.cwd, "branch", "--show-current"), "mine");
});

test("an initialized submodule stays with its builder and goes with its scratch reviewer", async (t) => {
  const w = world(t, { settings: { check: "none", setup: "none" } });
  const library = w.secondRepository("library");
  const local = ["-c", "protocol.file.allow=always", "submodule"];
  w.git(...local, "add", "-q", library, "vendor/sub");
  w.git("commit", "-qm", "Use the library");
  const {
    workers: { a },
  } = await begin(w, [change("a", { risk: "high" })]);
  commit(a, { "a.txt": "done" });
  const [general, risk] = await hand(a);
  const sub = (dir) => join(dir, "vendor", "sub");
  for (const { cwd } of [a, risk]) w.gitIn(cwd, ...local, "update", "--init", "-q");
  const admin = w.gitIn(risk.cwd, "rev-parse", "--absolute-git-dir");
  w.write({ "probe.txt": "temporary" }, sub(risk.cwd));
  for (const reviewer of [general, risk]) await submit(reviewer, approval());
  assert.match(await a.tl("finish"), /is done/);
  const out = await w.lead.tl("go");
  assert.match(out, /FINISHED/);
  assert.ok(out.includes(a.cwd + ", because it has another repository in it, such as a submodule"), out);
  assert.equal(w.gitIn(sub(a.cwd), "rev-parse", "HEAD"), w.gitIn(library, "rev-parse", "HEAD"));
  assert.ok(!out.includes(risk.cwd), out);
  assert.ok(!fs.existsSync(risk.cwd));
  assert.ok(!fs.existsSync(admin));
});
