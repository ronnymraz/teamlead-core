import assert from "node:assert/strict";
import fs from "node:fs";
import { join, sep } from "node:path";
import { test } from "node:test";
import { ASIDE, mainCheckout, within } from "../teamlead-v2/store.mjs";
import { begin, change, pass, world } from "./world.mjs";

const quiet = { settings: { check: "none", setup: "none", reviewer: "none" } };

// Exercise Windows filesystem errors even on machines where an open directory can be renamed.
function withFilesystem(w, script) {
  const file = join(w.dir, "filesystem.cjs");
  w.write({ "filesystem.cjs": 'const fs = require("node:fs");\n' + script }, w.dir);
  return { NODE_OPTIONS: '--require="' + file.replaceAll("\\", "/") + '"' };
}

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
