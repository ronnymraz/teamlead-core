import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Invoke the installed module from a fresh Node process in an unrelated project.
// Use stdin as the future CLI adapter would. No package manager, board or network.
const moduleUrl = new URL("./teamlead-v2/risk.mjs", import.meta.url).href;
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "review risk ")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  git("init", "--template=", "-qb", "main");
  function write(files) {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
  }
  function commit(files) {
    write(files);
    git("add", "-A");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "task");
    return git("rev-parse", "HEAD");
  }
  function risk(tasks, extra = {}) {
    const script = [
      'import { readFileSync } from "node:fs";',
      "import { classifyGitRisk } from " + JSON.stringify(moduleUrl) + ";",
      'console.log(JSON.stringify(classifyGitRisk(JSON.parse(readFileSync(0, "utf8")))));',
    ].join("\n");
    return JSON.parse(
      execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        cwd: root,
        env,
        encoding: "utf8",
        input: JSON.stringify({ root, tasks, ...extra }),
      }),
    );
  }
  return { root, git, write, commit, risk };
}

test("real pinned deltas accumulate across tasks and survive a revert and dirty checkout", (t) => {
  const { commit, write, risk, git } = fixture(t);
  const base = commit({ "README.md": "before", "src/feature.js": "render()" });
  const a = commit({ "README.md": "after" });
  const b = commit({ "src/feature.js": "render(true)" });
  const c = commit({ "src/feature.js": "authorize(user); render(true)" });
  const d = commit({ "src/feature.js": "render(true)" });
  const tasks = [
    { id: "copy", base, head: a },
    { id: "feature", base: a, head: b },
    { id: "gate", base: b, head: c },
    { id: "revert", base: c, head: d },
  ];
  write({ "src/feature.js": "invalid(", "package-lock.json": "untracked" });
  const status = git("status", "--porcelain");
  assert.equal(risk(tasks.slice(0, 1)).tier, 1);
  assert.equal(risk(tasks.slice(0, 2)).tier, 2);
  const result = risk(tasks);
  assert.equal(result.complete, true);
  assert.equal(result.tier, 3);
  assert.deepEqual(
    result.tasks.map((v) => [v.id, v.tier, v.head]),
    [
      ["copy", 1, a],
      ["feature", 2, b],
      ["gate", 3, c],
      ["revert", 3, d],
    ],
  );
  assert.deepEqual(result, risk(tasks.toReversed()));
  assert.equal(git("status", "--porcelain"), status);
});

test("unchanged consumers, package entry points and both sides of a rename", (t) => {
  const { root, commit, risk } = fixture(t);
  const base = commit({
    "src/auth.js": "import './bridge.js'",
    "src/bridge.js": "export * from './data.js'",
    "src/data.ts": "export const x: number = 1",
    "src/helpers.mjs": "export const y = 1",
    "package.json": '{"exports":{".":"./src/helpers.mjs"}}',
    ".github/workflows/check.yml": "on: push",
  });
  const a = commit({ "src/data.ts": "export const x: number = 2" });
  const b = commit({ "src/helpers.mjs": "export const y = 2" });
  renameSync(join(root, ".github/workflows/check.yml"), join(root, "notes.md"));
  const c = commit({});
  const result = risk([
    { id: "a", base, head: a },
    { id: "b", base: a, head: b },
    { id: "c", base: b, head: c },
  ]);
  assert.equal(result.complete, true);
  assert.deepEqual(
    result.tasks.map((v) => v.tier),
    [3, 3, 3],
  );
  for (const task of result.tasks.slice(0, 2))
    assert.ok(task.reasons.some((r) => r.signal === "dependency" && r.tier === 3));
  assert.deepEqual(
    result.tasks[2].reasons.map((v) => v.path),
    [".github/workflows/check.yml", "notes.md"],
  );
});

test("no project execution, text conversion, external diff or caller-supplied replacement evidence", (t) => {
  const { root, commit, git, risk } = fixture(t);
  const base = commit({ ".gitattributes": "*.mjs diff=probe\n", "scripts/docs.mjs": "write()" });
  const head = commit({
    "scripts/docs.mjs": "import fs from 'node:fs'; fs.writeFileSync('ran', 'yes'); authorize(user)",
  });
  git("config", "diff.probe.textconv", "touch ran");
  git("config", "diff.external", "touch ran");
  const result = risk([
    { id: "script", base, head, changes: [{ path: "README.md", before: null, after: "copy" }] },
  ]);
  assert.equal(result.complete, true);
  assert.equal(result.tier, 3);
  assert.ok(result.tasks[0].reasons.some((r) => r.signal === "sensitive-operation"));
  assert.equal(existsSync(join(root, "ran")), false);
});

test("incomplete Git evidence fails closed, including links, non-commits and unrelated histories", (t) => {
  const { root, commit, git, risk } = fixture(t);
  const base = commit({ "README.md": "text" });
  symlinkSync("README.md", join(root, "guide.md"));
  const link = commit({});
  git("checkout", "--orphan", "other", "-q");
  const orphan = commit({ "README.md": "unrelated" });
  for (const head of [
    "HEAD",
    "--help",
    "0".repeat(40),
    git("rev-parse", base + "^{tree}"),
    base,
    link,
    orphan,
  ]) {
    const result = risk([{ id: "docs", base, head }]);
    assert.equal(result.complete, false, head);
    assert.equal(result.tier, 3);
  }
});
