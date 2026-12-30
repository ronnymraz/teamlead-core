import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import {
  independentReview,
  integrationStatus,
  lastCheck,
  preflight,
  remainingCorrections,
} from "./teamlead-v2/integration.mjs";

const base = "a".repeat(40);
const commit = "b".repeat(40);

function fixture(start = base, result = commit) {
  function task(id, role, driverKind, resultRev) {
    const target = { providerInstanceId: driverKind + "-default" };
    return {
      id,
      state: "accepted",
      commit: result,
      assignment: { role, target, base: start },
      deps: [],
      pins: {},
      checks: [],
      reviews: [],
      corrections: 0,
      rejections: 0,
      attempts: [
        {
          key: id + "-attempt",
          state: "completed",
          base: start,
          commit: result,
          childThreadId: id + "-thread",
          taskId: id + "-native",
          result: "inspected the diff",
          target,
          driverKind,
          resultRev,
        },
      ],
    };
  }
  const worker = task("W", "implementation", "codex", 6);
  const reviewer = task("R", "review", "claude", 10);
  reviewer.state = "completed";
  reviewer.deps = ["W"];
  reviewer.pins = { W: result };
  const binding = { id: "W", attempt: "W-attempt", commit: result };
  const verdict = {
    ...binding,
    key: "verdict",
    rev: 11,
    reviewer: "R-thread",
    reviewerAttempt: "R-attempt",
    reject: false,
    findings: [],
    proof: "inspected the diff",
  };
  worker.checks.push({ ...binding, rev: 7, key: "tests", pass: true, proof: "tested" });
  worker.reviews.push(verdict);
  const board = { lead: "lead", phase: "open", limit: 2, tasks: [worker, reviewer] };
  return { board, worker, reviewer, verdict, binding, status: () => integrationStatus(board, "W") };
}

test("local acceptance unlocks reviewer dispatch without implying independent review or landing", () => {
  const { board, worker, reviewer, verdict, status } = fixture();
  worker.state = "completed";
  worker.reviews = [];
  assert.equal(status().action, "accept");
  worker.state = "accepted";
  assert.equal(status().localAccepted, true);
  assert.equal(status().action, "review");
  assert.equal(status().ready, false);
  worker.reviews.push({ ...verdict, reviewerAttempt: undefined });
  assert.equal(status().ready, false);
  assert.equal(integrationStatus(board, "R").action, "record");
  worker.reviews.push(verdict);
  assert.equal(status().action, "preflight");
  assert.equal(integrationStatus(board, "R").action, "recorded");
  assert.equal(status().review, verdict.key);
  const b = reviewer.attempts[0];
  b.remoteChild = { environmentId: "remote", threadId: b.childThreadId };
  delete b.childThreadId;
  assert.equal(status().ready, true);
});

test("never trusts a claimed provider, arbitrary reviewer, advisory, lead or stale result", () => {
  for (const mutate of [
    ({ board }) => board.tasks.pop(),
    ({ board }) => (board.lead = "R-thread"),
    ({ verdict }) => (verdict.reviewer = "invented"),
    ({ verdict }) => (verdict.reviewerAttempt = "W-attempt"),
    ({ verdict }) => (verdict.commit = base),
    ({ verdict }) => (verdict.attempt = "another"),
    ({ verdict }) => (verdict.reject = true),
    ({ verdict }) => verdict.findings.push("fix me"),
    ({ reviewer }) => (reviewer.assignment.role = "implementation"),
    ({ reviewer }) => (reviewer.attempts[0].driverKind = "CoDeX"),
    ({ reviewer }) => delete reviewer.attempts[0].driverKind,
    ({ reviewer }) => (reviewer.attempts[0].target.providerInstanceId = "codex-default"),
    ({ reviewer }) => (reviewer.attempts[0].taskId = "W-native"),
    ({ reviewer, verdict }) => (reviewer.attempts[0].childThreadId = verdict.reviewer = "W-thread"),
    ({ reviewer }) => (reviewer.attempts[0].state = "running"),
    ({ reviewer }) => (reviewer.commit = reviewer.attempts[0].commit = base),
    ({ reviewer }) => (reviewer.attempts[0].resultRev = 12),
    ({ reviewer }) => reviewer.attempts.push({ ...reviewer.attempts[0], key: "retry" }),
    ({ reviewer }) => (reviewer.stale = true),
    ({ reviewer }) => (reviewer.pins.W = base),
    ({ reviewer }) => (reviewer.deps = []),
    ({ worker }) => (worker.attempts[0].resultRev = 10),
    ({ worker }) => worker.attempts.push({ ...worker.attempts[0], key: "retry" }),
    ({ worker }) => (worker.deps = ["missing"]),
  ]) {
    const f = fixture();
    f.verdict.providerInstanceId = "claimed";
    mutate(f);
    assert.equal(independentReview(f.board, f.verdict), false, String(mutate));
    assert.equal(f.status().ready, false, String(mutate));
  }
});

test("recorded evidence decides whether a bound verdict supports integration", () => {
  const items = [{ id: "naming", disposition: "observation", reason: "Preference" }];
  const evidence = { version: 1, verdict: "approve", items, checksNotRun: [] };
  const open = [{ id: "race", disposition: "needs-evidence", reason: "No producer named" }];
  const { board, worker, verdict, status } = fixture();
  verdict.reviewEvidence = evidence;
  assert.equal(independentReview(board, verdict), true);
  assert.equal(status().action, "preflight");
  worker.clarifications = [
    { ...verdict, key: "question", rev: 12, reviewEvidence: { ...evidence, verdict: "clarify", items: open } },
  ];
  assert.equal(status().action, "clarify");
  assert.equal(status().ready, false);
  worker.clarifications = [];
  for (const wrong of [
    { ...evidence, verdict: "clarify" },
    { ...evidence, items: open },
    { ...evidence, version: 2 },
    null,
  ]) {
    verdict.reviewEvidence = wrong;
    assert.equal(independentReview(board, verdict), false);
    assert.equal(status().ready, false);
  }
});

test("an unavailable check on a dependent review withholds readiness until it is verified", () => {
  const { board, worker, reviewer, verdict, status } = fixture();
  const own = { id: "R", attempt: "R-attempt", commit, proof: "simulator" };
  const review = () => integrationStatus(board, "R");
  reviewer.checks.push({ ...own, rev: 12, key: "ran", pass: true });
  assert.equal(status().ready, true);
  assert.equal(review().action, "recorded");
  reviewer.unavailableChecks = [{ ...own, rev: 13, key: "absent", unavailable: true }];
  assert.equal(independentReview(board, verdict), false);
  assert.deepEqual([status().action, status().ready], ["review", false]);
  assert.match(status().next, /review R could not run/);
  assert.equal(status().disposition.check, "passed");
  assert.equal(review().action, "check");
  assert.equal(review().disposition.check, "unavailable");
  // A second reviewer's approval does not verify the first reviewer's required check.
  const second = structuredClone(reviewer);
  Object.assign(second, { id: "S", checks: [], unavailableChecks: undefined });
  Object.assign(second.attempts[0], { key: "S-attempt", childThreadId: "S-thread", taskId: "S-native" });
  board.tasks.push(second);
  const other = { ...verdict, key: "other", rev: 14, reviewer: "S-thread", reviewerAttempt: "S-attempt" };
  worker.reviews.push(other);
  assert.equal(independentReview(board, other), true);
  assert.equal(status().ready, false);
  reviewer.checks.push({ ...own, rev: 15, key: "restored", pass: true });
  assert.equal(independentReview(board, verdict), true);
  assert.equal(status().action, "preflight");
  assert.equal(review().action, "recorded");
  // An unavailable check on another commit says nothing about this result.
  reviewer.unavailableChecks.push({ ...own, rev: 16, commit: base, unavailable: true });
  assert.equal(status().ready, true);
  // A failure is reported ahead of an unavailable check, and binds only the commit it ran on.
  reviewer.checks.push({ ...own, rev: 17, key: "old", commit: base, pass: false });
  assert.equal(status().ready, true);
  reviewer.unavailableChecks.push({ ...own, rev: 18, unavailable: true });
  second.checks.push({ ...own, id: "S", attempt: "S-attempt", rev: 19, key: "bad", pass: false });
  assert.match(status().next, /review S failed/);
  assert.equal(independentReview(board, other), false);
  second.checks.push({ ...own, id: "S", attempt: "S-attempt", rev: 20, key: "good", pass: true });
  assert.match(status().next, /review R could not run/);
  reviewer.checks.push({ ...own, rev: 21, key: "back", pass: true });
  assert.equal(status().ready, true);
});

test("returning to the old SHA needs new checks and a new review of that result", () => {
  const { worker, verdict, reviewer, status } = fixture();
  worker.attempts[0].resultRev = 13;
  assert.equal(lastCheck(worker), undefined);
  assert.equal(status().action, "check");
  worker.checks.push({ ...worker.checks[0], rev: 14 });
  verdict.rev = 16;
  assert.equal(status().action, "review");
  reviewer.attempts[0].resultRev = 15;
  assert.equal(status().ready, true);
});

test("holds override corrections and objections survive later votes and retries at the same SHA", () => {
  const { board, worker, verdict, status } = fixture();
  worker.reviews.unshift(
    { ...verdict, attempt: "older", key: "objection", reject: true },
    { ...verdict, key: "previous", commit: base, reject: true },
  );
  worker.state = "blocked";
  worker.hold = true;
  assert.equal(status().action, "assess");
  worker.hold = false;
  assert.deepEqual(status().priorObjections, ["previous"]);
  assert.deepEqual(status().objections, ["objection"]);
  assert.equal(status().action, "correct");
  worker.corrections = 2;
  board.teamLimit = "unlimited";
  assert.equal(status().action, "limit");
  worker.allowance = 3;
  assert.equal(status().remaining, 1);
  worker.allowance = "unlimited";
  assert.equal(remainingCorrections(board, worker), "unlimited");
  board.teamLimit = 0;
  assert.equal(status().remaining, 0);
  worker.resolved = ["objection"];
  worker.assessment = { commit, hold: true };
  assert.equal(status().action, "limit");
  worker.assessment.hold = false;
  assert.equal(status().action, "accept");
  worker.state = "accepted";
  worker.checks.push({ ...worker.checks[0], rev: 14, pass: false });
  assert.equal(status().action, "limit");
  worker.stale = true;
  assert.equal(status().action, "revalidate");
  for (const phase of ["pause", "halt", "closed"]) {
    board.phase = phase;
    assert.equal(status().action, "stop");
  }
});

function git(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args],
    {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: devNull,
        GIT_ALLOW_PROTOCOL: "",
      },
    },
  ).trim();
}

function record(repo, file, value) {
  writeFileSync(join(repo, file), value);
  git(repo, "add", "--", file);
  git(repo, "commit", "-qm", "fixture");
  return git(repo, "rev-parse", "HEAD");
}

function repos(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "integration test ")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workerRepo = join(root, "worker");
  const integrationRepo = join(root, "destination");
  git(root, "init", "--template=", "-q", "-b", "main", workerRepo);
  const start = record(workerRepo, "code", "original");
  cpSync(workerRepo, integrationRepo, { recursive: true });
  const result = record(workerRepo, "code", "worker");
  const { board, binding } = fixture(start, result);
  const input = {
    ...binding,
    workerRepo,
    integrationRepo,
    expectedHead: start,
    expectedBranch: "main",
  };
  return {
    board,
    input,
    workerRepo,
    integrationRepo,
    run: (extra) => preflight(board, { ...input, ...extra }),
  };
}

function snapshot(repo) {
  return readdirSync(repo, { recursive: true, withFileTypes: true })
    .filter((item) => item.isFile())
    .map((item) => [
      join(item.parentPath, item.name),
      readFileSync(join(item.parentPath, item.name)),
    ])
    .sort(([a], [b]) => a.localeCompare(b));
}

test("real merge and conflict simulations leave all destination files, refs, index and objects intact", (t) => {
  const { run, integrationRepo, workerRepo, input } = repos(t);
  mkdirSync(join(integrationRepo, ".teamlead"));
  writeFileSync(join(integrationRepo, ".teamlead", "board.json"), "{}");
  const head = record(integrationRepo, "another", "lead");
  const before = snapshot(integrationRepo);
  const result = run({ expectedHead: head });
  assert.equal(result.mode, "merge");
  assert.equal(result.integrationCommit, null);
  assert.deepEqual(snapshot(integrationRepo), before);
  assert.throws(() => git(integrationRepo, "cat-file", "-e", input.commit));
  const conflict = record(integrationRepo, "code", "lead");
  const changed = snapshot(integrationRepo);
  assert.throws(() => run({ expectedHead: conflict }), /conflict/);
  assert.deepEqual(snapshot(integrationRepo), changed);
  assert.equal(git(workerRepo, "rev-parse", "HEAD"), input.commit);
});

test("preflight stops on changed HEAD, base, branch, dirty, mismatched result and untrusted input", (t) => {
  const { run, board, integrationRepo, workerRepo, input } = repos(t);
  for (const extra of [
    { attempt: "wrong" },
    { commit: "HEAD" },
    { expectedHead: "--help" },
    { expectedBranch: "other" },
    { expectedHead: input.commit },
    { workerRepo: "." },
    { integrationRepo: "https://example.invalid" },
    { integrationRepo: workerRepo },
    { workerRepo: join(integrationRepo, ".git") },
  ])
    assert.throws(() => run(extra));
  const worker = board.tasks[0];
  worker.hold = true;
  assert.throws(() => run(), /Gemini/);
  worker.hold = false;
  worker.attempts[0].base = base;
  assert.throws(() => run(), /base/);
  worker.attempts[0].base = worker.assignment.base;
  writeFileSync(join(integrationRepo, "extra"), "untracked");
  assert.throws(() => run(), /Dirty/);
  git(integrationRepo, "add", "extra");
  assert.throws(() => run(), /Dirty/);
  record(integrationRepo, "extra", "advance");
  assert.throws(() => run(), /HEAD/);
  const head = git(integrationRepo, "rev-parse", "HEAD");
  writeFileSync(join(workerRepo, "code"), "local");
  assert.throws(() => run({ expectedHead: head }), /Dirty/);
  record(workerRepo, "code", "advance");
  assert.throws(() => run({ expectedHead: head }), /HEAD/);
});

test("does not invoke configured filters, trust injected git selectors or read saved paths", (t) => {
  const { run, board, integrationRepo, workerRepo } = repos(t);
  board.tasks[0].delivery = { snapshot: { integration: { repo: "bad path" } } };
  const old = process.env.GIT_DIR;
  try {
    process.env.GIT_DIR = join(workerRepo, ".git");
    assert.equal(run().mode, "merge");
  } finally {
    if (old === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = old;
  }
  git(integrationRepo, "config", "merge.sample.driver", "touch ran");
  assert.throws(() => run(), /merge driver/);
  git(integrationRepo, "config", "--unset", "merge.sample.driver");
  git(integrationRepo, "config", "filter.sample.clean", "touch ran; cat");
  writeFileSync(join(integrationRepo, ".gitattributes"), "code filter=sample");
  writeFileSync(join(integrationRepo, "code"), "dirty");
  assert.throws(() => run(), /filters/);
  assert.equal(existsSync(join(integrationRepo, "ran")), false);
});

test("ancestry can identify a distinct integration SHA, an unrelated copy cannot", (t) => {
  const { run, input, workerRepo, integrationRepo } = repos(t);
  rmSync(integrationRepo, { recursive: true });
  cpSync(workerRepo, integrationRepo, { recursive: true });
  const head = record(integrationRepo, "extra", "later");
  const contained = run({ expectedHead: head });
  assert.equal(contained.mode, "contained");
  assert.equal(contained.commit, input.commit);
  assert.equal(contained.integrationCommit, head);
  const other = join(integrationRepo, "..", "other");
  git(integrationRepo, "init", "--template=", "-q", "-b", "main", other);
  const separate = record(other, "extra", "other");
  const distinct = record(other, "code", "original");
  assert.notEqual(distinct, input.commit);
  assert.throws(() => run({ integrationRepo: other, expectedHead: distinct }), /assigned base/);
  const transfer = run({ integrationRepo: other, expectedHead: distinct, transfer: true });
  assert.equal(transfer.mode, "transfer");
  assert.equal(transfer.integrationCommit, null);
  assert.notEqual(separate, input.expectedHead);
  const conflict = record(other, "code", "unrelated edit");
  assert.throws(
    () => run({ integrationRepo: other, expectedHead: conflict, transfer: true }),
    /conflict/,
  );
});

test("untracked board state beside a tracked note is harmless but tracked edits and staged changes block integration", (t) => {
  const { run, integrationRepo } = repos(t);
  mkdirSync(join(integrationRepo, ".teamlead"));
  const expectedHead = record(integrationRepo, ".teamlead/guide.md", "tracked");
  mkdirSync(join(integrationRepo, ".teamlead/v2"));
  writeFileSync(join(integrationRepo, ".teamlead/v2/board.json"), "state");
  assert.equal(run({ expectedHead }).mode, "merge");
  writeFileSync(join(integrationRepo, ".teamlead/guide.md"), "edited");
  assert.throws(() => run({ expectedHead }), /Dirty checkout.*guide\.md/);
  git(integrationRepo, "add", "--", ".teamlead/guide.md");
  assert.throws(() => run({ expectedHead }), /Dirty checkout.*guide\.md/);
});

test("a later invalidated bound verdict cannot silently revive an older approval", () => {
  const { board, worker, reviewer, verdict, status } = fixture();
  const another = structuredClone(reviewer);
  another.id = "replacement";
  Object.assign(another.attempts[0], {
    key: "new-attempt",
    childThreadId: "replacement-thread",
    taskId: "replacement-native",
    resultRev: 12,
  });
  board.tasks.push(another);
  worker.reviews.push({
    ...verdict,
    key: "recheck",
    rev: 13,
    reviewerAttempt: "new-attempt",
    reviewer: "replacement-thread",
  });
  assert.equal(status().review, "recheck");
  another.stale = true;
  assert.equal(status().action, "review");
  assert.equal(status().review, null);
});
