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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { cleanPrMerge } from "./teamlead-v2/integration.mjs";
import { hash } from "./teamlead-v2/files.mjs";
import {
  captureDelivery,
  deliveryReport,
  manifestDigest,
  verifyInstallation,
} from "./teamlead-v2/delivery.mjs";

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
    attempts: [
      { key: "run", branch: "feature", commit, base: snapshot.transfer?.base, state: "completed" },
    ],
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

test("only the exact single-parent transfer tree links a separate history to the worker", (t) => {
  const init = fixture(t);
  const workerRepo = init("worker");
  const base = record(workerRepo, "original");
  const commit = record(workerRepo, "addition");
  const integrationRepo = init("integration");
  const expectedHead = record(integrationRepo, "unrelated");
  const integrationCommit = record(integrationRepo, "addition");
  const options = { workerRepo, integrationRepo, commit, integrationCommit, assignedBase: base };
  assert.equal(report(task(captureDelivery(options))).transferred, null);
  const transfer = { base, expectedHead };
  const exact = report(task(captureDelivery({ ...options, transfer })));
  assert.equal(exact.integrated, null);
  assert.equal(exact.transferred, true);
  assert.equal(exact.snapshot.transfer.commit, integrationCommit);
  assert.equal(exact.installed, null);
  assert.throws(
    () => captureDelivery({ ...options, transfer: { base, expectedHead: base } }),
    /parent/,
  );
  const other = init("wrong");
  const parent = record(other, "separate");
  const wrong = record(other, "other");
  const mismatch = captureDelivery({
    ...options,
    integrationRepo: other,
    integrationCommit: wrong,
    transfer: { base, expectedHead: parent },
  });
  assert.equal(report(task(mismatch)).transferred, false);
  assert.equal(report(task(mismatch)).integrated, null);
});

test("a build, installed manifest and observed runtime reload are separate evidence", (t) => {
  const integrationRepo = fixture(t)("release");
  const commit = record(integrationRepo, "code");
  const root = join(integrationRepo, "..", "installed");
  mkdirSync(root);
  const files = { code: hash("code") };
  const installation = { root, commit, files };
  const runtime = {
    root,
    commit,
    manifestDigest: manifestDigest(files),
    reloaded: true,
    proof: "provider reload observed",
  };
  const capture = (extra = {}) =>
    report(task(captureDelivery({ integrationRepo, commit, ...extra })));
  assert.equal(capture().running, null);
  assert.equal(capture().installed, null);
  assert.throws(() => capture({ runtime }), /installed/);
  assert.equal(capture({ installation, runtime }).installed, false);
  writeFileSync(join(root, "code"), "code");
  const installed = capture({ installation });
  assert.equal(installed.installed, true);
  assert.equal(installed.running, null);
  for (const patch of [
    { commit: "a".repeat(40) },
    { manifestDigest: "b".repeat(64) },
    { root: integrationRepo },
    { reloaded: false },
  ]) {
    const stale = capture({ installation, runtime: { ...runtime, ...patch } });
    assert.equal(stale.installed, true);
    assert.equal(stale.running, false);
  }
  assert.equal(capture({ installation, runtime: { ...runtime, proof: "" } }).running, null);
  const verified = capture({ installation, runtime });
  assert.equal(verified.running, true);
  assert.equal(verified.pushed, null);
  writeFileSync(join(root, "code"), "different");
  const edited = capture({ installation, runtime });
  assert.equal(edited.installed, false);
  assert.equal(edited.running, null);
  rmSync(root, { recursive: true });
  assert.equal(report(task(verified.snapshot)).running, true);
});

test("installation checks refuse empty, stale, escaping or symlinked manifests and extra files", (t) => {
  const repo = fixture(t)("source");
  const commit = record(repo, "code");
  const root = join(repo, "..", "install");
  mkdirSync(root);
  const files = { code: hash("code") };
  mkdirSync(join(repo, "dist"));
  writeFileSync(join(repo, "dist", "code"), "code");
  const alias = join(repo, "..", "SOURCE", "dist");
  assert.throws(
    () =>
      captureDelivery({
        integrationRepo: repo,
        commit,
        installation: { root: alias, files, commit },
      }),
    /separate/,
  );
  const verify = (patch = {}) => verifyInstallation(commit, { root, commit, files, ...patch });
  for (const patch of [
    { commit: "b".repeat(40) },
    { files: {} },
    { files: { code: "unknown" } },
    { files: { "../source/code": hash("code") } },
    { root: "." },
  ])
    assert.throws(() => verify(patch));
  symlinkSync(join(repo, "code"), join(root, "code"));
  assert.equal(verify().matches, false);
  rmSync(join(root, "code"));
  writeFileSync(join(root, "code"), "code");
  writeFileSync(join(root, "other"), "extra");
  assert.equal(verify().matches, false);
  assert.throws(
    () =>
      captureDelivery({
        integrationRepo: repo,
        commit,
        installation: { root: repo, files, commit },
      }),
    /separate/,
  );
});

test("a partial transfer cannot be linked by moving the assigned base", (t) => {
  const init = fixture(t);
  const workerRepo = init("worker");
  const assignedBase = record(workerRepo, "base");
  const intermediate = record(workerRepo, "missing");
  const commit = record(workerRepo, "last");
  const integrationRepo = init("integration");
  const expectedHead = record(integrationRepo, "independent");
  const integrationCommit = record(integrationRepo, "last");
  const transfer = { base: intermediate, expectedHead };
  const options = { workerRepo, integrationRepo, commit, integrationCommit, transfer };
  const snapshot = captureDelivery({ ...options, assignedBase: intermediate });
  const work = task(snapshot);
  work.attempts[0].base = assignedBase;
  assert.equal(report(work).transferred, null);
  assert.throws(() => captureDelivery({ ...options, assignedBase }), /assigned base/);
  const partial = captureDelivery({
    ...options,
    assignedBase,
    transfer: { base: assignedBase, expectedHead },
  });
  assert.equal(partial.transfer.matches, false);
  for (const repo of [workerRepo, integrationRepo]) {
    const root = join(repo, "dist");
    mkdirSync(root);
    writeFileSync(join(root, "app"), "package");
    assert.throws(
      () =>
        captureDelivery({
          ...options,
          transfer: undefined,
          installation: { root, commit: integrationCommit, files: { app: hash("package") } },
        }),
      /separate/,
    );
  }
});

test("a shared-history squash must match the simulated tree on the exact destination parent", (t) => {
  const init = fixture(t);
  const workerRepo = init("worker");
  const base = record(workerRepo, "source");
  const integrationRepo = init("main");
  cpSync(workerRepo, integrationRepo, { recursive: true });
  record(workerRepo, "first");
  const commit = record(workerRepo, "second");
  const expectedHead = record(integrationRepo, "independent");
  const transfer = { base, expectedHead, kind: "squash" };
  const capture = (patch = {}) => captureDelivery({
    workerRepo, integrationRepo, commit, assignedBase: base, transfer, ...patch,
  });
  const write = (name) => {
    writeFileSync(join(integrationRepo, name), name);
    git(integrationRepo, "add", "--", name);
  };
  write("first");
  git(integrationRepo, "commit", "-qm", "partial");
  assert.equal(report(task(capture())).transferred, false);
  write("second");
  git(integrationRepo, "commit", "-q", "--amend", "-m", "squash");
  const result = report(task(capture()));
  assert.equal(result.transferred, true);
  assert.equal(result.integrated, null);
  assert.equal(result.pushed, null);
  assert.equal(result.snapshot.transfer.kind, "squash");
  assert.throws(() => capture({ transfer: { base, expectedHead } }), /separate transfer/);
  assert.throws(() => capture({ transfer: { ...transfer, expectedHead: base } }), /parent/);
  assert.throws(() => capture({ transfer: { ...transfer, base: commit } }), /assigned base/);
});

test("a published two-parent PR merge must exactly reproduce the reviewed tree", (t) => {
  const repo = fixture(t)("merge");
  const base = record(repo, "base");
  git(repo, "switch", "-qc", "feature");
  const head = record(repo, "feature");
  git(repo, "switch", "-q", "main");
  const parent = record(repo, "other");
  git(repo, "merge", "-q", "--no-ff", "-m", "merged", head);
  const commit = git(repo, "rev-parse", "HEAD");
  const later = record(repo, "later");
  assert.equal(cleanPrMerge({ repo, commit }, base, head), true);
  assert.equal(cleanPrMerge({ repo, commit }, base, parent), false);
  assert.equal(cleanPrMerge({ repo, commit: later }, base, head), false);
  const altered = git(repo, "commit-tree", later + "^{tree}", "-p", parent, "-p", head, "-m", "altered");
  assert.equal(cleanPrMerge({ repo, commit: altered }, base, head), false);
});
