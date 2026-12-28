import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { captureDelivery, deliveryReport } from "./teamlead-v2/delivery.mjs";

function git(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "",
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
}

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "delivery test ")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return (name, bare = false) => {
    const repo = join(root, name);
    git(root, "init", "-q", "-b", "main", ...(bare ? ["--bare"] : []), repo);
    return repo;
  };
}

function record(repo, name) {
  writeFileSync(join(repo, name), name);
  git(repo, "add", "--", name);
  git(repo, "commit", "-qm", name);
  return git(repo, "rev-parse", "HEAD");
}

function task(snapshot) {
  const commit = snapshot.commit;
  const binding = { id: "W4", attempt: "run", commit };
  return {
    id: "W4",
    state: "accepted",
    commit,
    attempts: [{ key: "run", branch: "feature", commit, state: "completed" }],
    checks: [{ ...binding, key: "test", pass: true, proof: "12 tests passed" }],
    reviews: [
      {
        ...binding,
        key: "review",
        reviewer: "independent",
        reject: true,
        findings: ["issue"],
        proof: "reproduced",
      },
    ],
    resolved: ["review"],
    delivery: { ...binding, op: "delivery", snapshot },
  };
}
const report = (item) => deliveryReport({ tasks: [item] }).tasks[0];

test("keeps the worker, integration commit, checkout HEAD and exact bare branch separate", (t) => {
  const init = fixture(t);
  const workerRepo = init("worker");
  git(workerRepo, "switch", "-qc", "feature");
  const commit = record(workerRepo, "worker.txt");
  const integrationRepo = init("integration");
  cpSync(workerRepo, integrationRepo, { recursive: true });
  git(integrationRepo, "switch", "-qc", "main");
  const integrationCommit = record(integrationRepo, "release.txt");
  const head = record(integrationRepo, "later.txt");
  const destinationRepo = init("published.git", true);
  cpSync(join(integrationRepo, ".git", "objects"), join(destinationRepo, "objects"), {
    recursive: true,
  });
  git(destinationRepo, "update-ref", "refs/heads/release", head);
  git(destinationRepo, "update-ref", "refs/heads/main", commit);
  const options = { commit, workerRepo, integrationRepo, integrationCommit, destinationRepo };
  const before = readFileSync(join(integrationRepo, ".git", "index"));
  const behind = captureDelivery(options);
  assert.equal(behind.destination.containsIntegration, false);
  assert.equal(report(task(behind)).pushed, null);
  const snapshot = captureDelivery({ ...options, destinationBranch: "release" });
  assert.deepEqual(readFileSync(join(integrationRepo, ".git", "index")), before);
  assert.ok(Number.isFinite(Date.parse(snapshot.capturedAt)));
  assert.deepEqual(snapshot.worker, {
    repo: workerRepo,
    branch: "feature",
    commit,
    head: commit,
    clean: true,
    filesChanged: 1,
  });
  assert.deepEqual(snapshot.integration, {
    repo: integrationRepo,
    branch: "main",
    head,
    commit: integrationCommit,
    clean: true,
    filesChanged: 1,
    containsWorker: true,
  });
  assert.deepEqual(snapshot.destination, {
    repo: destinationRepo,
    branch: "release",
    head,
    containsIntegration: true,
  });
  const item = task(JSON.parse(JSON.stringify(snapshot)));
  rmSync(integrationRepo, { recursive: true, force: true });
  const result = report(item);
  assert.equal(result.integrated, true);
  assert.equal(result.pushed, true);
  assert.equal(result.installed, null);
  assert.deepEqual(result.snapshot, snapshot);
});

test("distinguishes detached dirty snapshots from published or installed work", (t) => {
  const repo = fixture(t)("repo");
  const commit = record(repo, "change");
  git(repo, "switch", "--detach", "-q");
  git(repo, "remote", "add", "origin", "https://private:secret@example.invalid/private");
  git(repo, "update-ref", "refs/remotes/origin/main", commit);
  writeFileSync(join(repo, "extra"), "new");
  const snapshot = captureDelivery({ commit, integrationRepo: repo });
  assert.equal(snapshot.worker, null);
  assert.equal(snapshot.integration.clean, false);
  assert.equal(snapshot.integration.branch, null);
  assert.equal(snapshot.integration.commit, commit);
  assert.equal(snapshot.destination, null);
  assert.doesNotMatch(JSON.stringify(snapshot), /private:secret|example\.invalid/);
  const entry = report(task(snapshot));
  assert.equal(entry.integrated, true);
  assert.equal(entry.pushed, null);
  assert.equal(entry.installed, null);
});

test("different history, replacements and a later HEAD cannot prove integration", (t) => {
  const init = fixture(t);
  const workerRepo = init("worker");
  const commit = record(workerRepo, "feature");
  const integrationRepo = init("app");
  const integrationCommit = record(integrationRepo, "unrelated");
  const options = { workerRepo, commit, integrationRepo, integrationCommit };
  const copied = captureDelivery(options);
  assert.equal(copied.integration.containsWorker, null);
  assert.equal(report(task(copied)).integrated, null);
  cpSync(join(workerRepo, ".git", "objects"), join(integrationRepo, ".git", "objects"), {
    recursive: true,
  });
  git(integrationRepo, "replace", "--graft", integrationCommit, commit);
  const unrelated = captureDelivery(options);
  assert.equal(unrelated.integration.containsWorker, false);
  assert.equal(report(task(unrelated)).integrated, null);
  assert.throws(() => captureDelivery({ ...options, integrationCommit: commit }), /reachable/);
  const later = record(integrationRepo, "newer");
  assert.equal(
    captureDelivery({ commit: later, integrationRepo, integrationCommit }).integration
      .containsWorker,
    false,
  );
});

test("requires exact local roots, commits and destination branch refs", (t) => {
  const init = fixture(t);
  const repo = init("checkout");
  const commit = record(repo, "code");
  const sub = join(repo, "sub");
  mkdirSync(sub);
  const capture = (patch) => captureDelivery({ commit, integrationRepo: repo, ...patch });
  for (const integrationRepo of [
    undefined,
    "",
    sub,
    "https://name:private@example.invalid",
    "git@host:path",
  ])
    assert.throws(() => capture({ integrationRepo }), /root/);
  for (const value of ["HEAD", commit.slice(0, 9), "--help", "0".repeat(40)]) {
    assert.throws(() => capture({ integrationCommit: value }));
    assert.throws(() => capture({ commit: value, workerRepo: repo }));
  }
  assert.throws(() => capture({ destinationRepo: repo }), /bare/);
  const destinationRepo = init("bare", true);
  assert.throws(() => capture({ destinationRepo, destinationBranch: "main~1" }));
  assert.equal(capture({ destinationRepo }).destination.containsIntegration, null);
});

test("avoids configured filters, inherited Git selectors and lazy object lookup", (t) => {
  const init = fixture(t);
  const integrationRepo = init("app");
  const workerRepo = init("work");
  const commit = record(workerRepo, "worker");
  const head = record(integrationRepo, "app");
  git(integrationRepo, "config", "filter.sample.clean", "false");
  git(integrationRepo, "config", "remote.origin.url", workerRepo);
  git(integrationRepo, "config", "remote.origin.promisor", "true");
  const old = process.env.GIT_DIR;
  try {
    process.env.GIT_DIR = join(workerRepo, ".git");
    const { integration } = captureDelivery({ commit, integrationRepo });
    assert.equal(integration.head, head);
    assert.equal(integration.clean, null);
    assert.equal(integration.containsWorker, null);
    assert.throws(() => git(integrationRepo, "cat-file", "-e", commit));
  } finally {
    if (old === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = old;
  }
});

test("reports only the current task, attempt and commit, even across retries at the same SHA", () => {
  const commit = "a".repeat(40);
  const other = "b".repeat(40);
  const item = task({
    commit,
    capturedAt: "2026-01-01T00:00:00Z",
    integration: { repo: tmpdir(), head: commit, commit, containsWorker: true },
  });
  for (const old of [{ id: "W5" }, { commit: other }, { attempt: "previous" }]) {
    item.checks.push({ ...item.checks[0], ...old, proof: "old" });
    item.reviews.push({ ...item.reviews[0], ...old, proof: "old" });
    assert.equal(report({ ...item, delivery: { ...item.delivery, ...old } }).snapshot, null);
  }
  const summary = report(item);
  assert.equal(summary.integrated, true);
  assert.deepEqual(summary.worker, { branch: "feature", commit });
  assert.deepEqual(summary.checks, [{ key: "test", pass: true, proof: "12 tests passed" }]);
  assert.deepEqual(summary.reviews, [
    {
      key: "review",
      reviewer: "independent",
      reject: true,
      findings: ["issue"],
      proof: "reproduced",
      withdrawn: true,
    },
  ]);
  for (const patch of [
    { state: "stale" },
    { stale: true },
    { commit: other },
    { attempts: [{ ...item.attempts[0], key: "retry" }] },
    { attempts: [{ ...item.attempts[0], state: "running" }] },
  ]) {
    const result = report({ ...item, ...patch });
    assert.equal(result.snapshot, null);
    assert.equal(result.integrated, null);
    assert.deepEqual(result.checks, []);
    assert.deepEqual(result.reviews, []);
  }
  assert.equal(report({ ...item, delivery: undefined }).integrated, null);
  for (const patch of [{ commit: other }, { integration: { containsWorker: true } }]) {
    const delivery = { ...item.delivery, snapshot: { ...item.delivery.snapshot, ...patch } };
    assert.equal(report({ ...item, delivery }).snapshot, null);
  }
  assert.equal(report({ id: "pending", state: "planned" }).worker.commit, null);
  assert.deepEqual(deliveryReport(null), { tasks: [] });
});

test("unresolved objections follow the same commit through retries, checks do not", (t) => {
  const repo = fixture(t)("work");
  const commit = record(repo, "file");
  const snapshot = captureDelivery({ commit, workerRepo: repo, integrationRepo: repo });
  const entry = task(snapshot);
  entry.resolved = [];
  entry.attempts.push({ ...entry.attempts[0], key: "next" });
  const result = report(entry);
  assert.equal(result.reviews[0].reject, true);
  assert.deepEqual(result.checks, []);
  assert.equal(report(task(snapshot)).integrated, null);
});
