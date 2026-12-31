import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  existsSync,
  unlinkSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "./teamlead-v2/integration.mjs";
import { inspectWorkspace } from "./teamlead-v2/retirement-git.mjs";

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "retire git ")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const primary = join(dir, "primary");
  const worker = join(dir, "workspace", "worker");
  git(dir, ["init", "--template=", "-qb", "main", primary]);
  writeFileSync(join(primary, "code"), "A");
  writeFileSync(join(primary, ".gitignore"), "output\n");
  commit(primary);
  git(primary, ["worktree", "add", "-qb", "topic", worker]);
  const head = git(worker, ["rev-parse", "HEAD"]);
  return { primary, worker, head, branch: "topic", finalHead: head, finalBranch: "main" };
}

function commit(repo) {
  git(repo, ["add", "."]);
  git(repo, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "test",
  ]);
}

test("registered local worktree, primary, exact refs and branch survival", (t) => {
  const c = fixture(t);
  const { primary, worker } = c;
  const observed = inspectWorkspace([c]);
  assert.ok(observed);
  assert.deepEqual(inspectWorkspace([c]), observed);
  for (const patch of [
    { worker: primary },
    { primary: worker },
    { branch: "main" },
    { finalBranch: "master" },
    { head: "a".repeat(40) },
    { finalHead: "a".repeat(40) },
    { worker: "//server/repo" },
    { worker: worker + "/." },
    { worker: "https://example.invalid/repo" },
  ])
    assert.throws(() => inspectWorkspace([{ ...c, ...patch }]));
  assert.throws(() => inspectWorkspace([c, c]), /Duplicate/);
  git(primary, ["worktree", "remove", "--", worker]);
  assert.equal(inspectWorkspace([c]), null);
  assert.equal(git(primary, ["rev-parse", "topic"]), c.head);
  assert.ok(existsSync(primary));
  git(primary, ["worktree", "add", "-q", worker, "topic"]);
  assert.notDeepEqual(inspectWorkspace([c]), observed);
});

test("preserve ignored, untracked, locked, linked, hidden and dirty state", (t) => {
  const c = fixture(t);
  const { worker, primary } = c;
  const reject = () => assert.throws(() => inspectWorkspace([c]));
  const admin = git(worker, ["rev-parse", "--absolute-git-dir"]);
  for (const path of [
    join(worker, "output"),
    join(worker, "untracked"),
    join(admin, "index.lock"),
    join(primary, ".git/refs/heads/topic.lock"),
    join(worker, "../unexpected"),
  ]) {
    writeFileSync(path, "mine");
    reject();
    assert.ok(existsSync(path));
    rmSync(path);
  }
  const link = join(worker, "link");
  symlinkSync(primary, link);
  reject();
  unlinkSync(link);
  mkdirSync(join(worker, "empty"));
  reject();
  rmSync(join(worker, "empty"), { recursive: true });
  git(primary, ["worktree", "lock", worker]);
  reject();
  git(primary, ["worktree", "unlock", worker]);
  git(worker, ["update-index", "--assume-unchanged", "code"]);
  writeFileSync(join(worker, "code"), "Z");
  reject();
  git(worker, ["update-index", "--no-assume-unchanged", "code"]);
  reject();
  git(worker, ["add", "code"]);
  reject();
  assert.ok(existsSync(worker));
});

test("unmerged and detached worktrees are retained", (t) => {
  const c = fixture(t);
  writeFileSync(join(c.worker, "code"), "B");
  commit(c.worker);
  c.head = git(c.worker, ["rev-parse", "HEAD"]);
  assert.throws(() => inspectWorkspace([c]), /not merged/);
  git(c.worker, ["checkout", "-q", "--detach", c.finalHead]);
  assert.throws(() => inspectWorkspace([{ ...c, head: c.finalHead }]));
  assert.ok(existsSync(c.worker));
});

test("a missing checkout with a stale registration is not removed", (t) => {
  const c = fixture(t);
  rmSync(c.worker, { recursive: true });
  assert.throws(() => inspectWorkspace([c]), /missing/);
});
