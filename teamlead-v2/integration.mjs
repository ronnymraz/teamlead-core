import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative, sep } from "node:path";

const text = (s) => typeof s === "string" && s.trim().length > 0;
const sha = (s) => typeof s === "string" && /^[0-9a-f]{40}$/.test(s);
const last = (t) => t?.attempts?.at(-1);
const thread = (a) => a?.childThreadId ?? a?.remoteChild?.threadId;
const find = (board, id) => board.tasks.find((t) => t.id === id);

function check(ok, reason) {
  if (!ok) throw Error(reason);
}

function completed(t) {
  const a = last(t);
  return (
    a?.state === "completed" &&
    sha(t.commit) &&
    a.commit === t.commit &&
    !t.stale &&
    ["accepted", "completed", "blocked"].includes(t.state)
  );
}

function fresh(board, t, visited = new Set()) {
  if (visited.has(t)) return true;
  visited.add(t);
  return (
    !t.stale &&
    t.state !== "stale" &&
    t.deps.every((id) => {
      const upstream = find(board, id);
      return (
        upstream?.state === "accepted" &&
        completed(upstream) &&
        !upstream.hold &&
        t.pins[id] === upstream.commit &&
        fresh(board, upstream, visited)
      );
    })
  );
}

// A change back to an earlier SHA in the same attempt still needs fresh evidence.
function current(t, event) {
  const a = last(t);
  return (
    event.id === t.id &&
    event.attempt === a?.key &&
    event.commit === t.commit &&
    (a?.resultRev == null || event.rev > a.resultRev)
  );
}

export function lastCheck(t) {
  return t.checks.findLast((e) => current(t, e));
}

export function remainingCorrections(board, t) {
  const count = (n) => (n === "unlimited" ? Infinity : n);
  const cap = Math.min(count(t.allowance ?? board.limit), count(board.teamLimit ?? board.limit));
  return cap === Infinity ? "unlimited" : Math.max(0, cap - t.corrections);
}

function provider(t) {
  const a = last(t);
  const id = a?.target?.providerInstanceId;
  if (
    text(id) &&
    id === t.assignment?.target?.providerInstanceId &&
    text(a.driverKind) &&
    text(a.taskId) &&
    text(thread(a)) &&
    text(a.result) &&
    Number.isSafeInteger(a.resultRev)
  )
    return { id, driver: a.driverKind.trim().toLowerCase() };
}

// Bind the verdict to the reserved route and observed child, never to provider claims on review.
export function independentReview(board, e) {
  if (
    !text(e.reviewerAttempt) ||
    e.reject !== false ||
    !text(e.proof) ||
    !Array.isArray(e.findings) ||
    e.findings.length !== 0
  )
    return false;
  const worker = find(board, e.id);
  const review = board.tasks.find((t) => last(t)?.key === e.reviewerAttempt);
  const a = last(worker);
  const b = last(review);
  const author = provider(worker);
  const reviewer = provider(review);
  return !!(
    author &&
    reviewer &&
    worker.assignment.role === "implementation" &&
    review.assignment.role === "review" &&
    review !== worker &&
    review.deps.includes(worker.id) &&
    completed(worker) &&
    completed(review) &&
    review.state !== "blocked" &&
    !review.hold &&
    lastCheck(review)?.pass !== false &&
    fresh(board, worker) &&
    fresh(board, review) &&
    current(worker, e) &&
    b.commit === e.commit &&
    b.resultRev > a.resultRev &&
    e.rev > b.resultRev &&
    e.reviewer === thread(b) &&
    e.reviewer !== board.lead &&
    e.reviewer !== thread(a) &&
    b.taskId !== a.taskId &&
    reviewer.id !== author.id &&
    reviewer.driver !== author.driver
  );
}

export function integrationStatus(board, id) {
  const t = find(board, id);
  check(t, "Unknown task");
  const a = last(t);
  const remaining = remainingCorrections(board, t);
  const unresolved = t.reviews.filter((r) => r.reject && !t.resolved?.includes(r.key));
  const objections = unresolved.filter((r) => r.commit === t.commit).map((r) => r.key);
  const priorObjections = unresolved.filter((r) => r.commit !== t.commit).map((r) => r.key);
  const checkEvent = lastCheck(t);
  const review = t.reviews.findLast((r) => independentReview(board, r));
  const localAccepted = t.state === "accepted" && completed(t) && fresh(board, t);
  const result = (action, next) => ({
    id,
    attempt: a?.key ?? null,
    commit: t.commit ?? null,
    localAccepted,
    check: checkEvent?.key ?? null,
    review: review?.key ?? null,
    objections,
    priorObjections,
    remaining,
    ready: action === "preflight",
    action,
    next,
  });
  if (board.phase !== "open")
    return result(
      "stop",
      board.phase === "closed" ? "Session closed." : "Wait for explicit owner resume.",
    );
  if (a && !["completed", "failed", "cancelled"].includes(a.state))
    return result("reconcile", "Reconcile the live attempt before retrying.");
  if (t.hold)
    return result(
      "assess",
      "Obtain a fresh Gemini assessment of this result and all previous objections.",
    );
  if (!a)
    return result("dispatch", "Confirm approval, dependencies and capacity before reserving.");
  if (!fresh(board, t))
    return result(
      "revalidate",
      "Revalidate upstream results and reserve a fresh attempt with current pins.",
    );
  if (!completed(t))
    return result(
      "retry",
      "Reconcile the terminal attempt and change strategy before reserving again.",
    );
  if (
    objections.length ||
    checkEvent?.pass === false ||
    (t.assessment?.commit === t.commit && t.assessment.hold)
  ) {
    if (remaining !== "unlimited" && !(remaining > 0))
      return result(
        "limit",
        "Stop corrections. Obtain owner authority and extend only this blocked attempt.",
      );
    return result(
      "correct",
      "Address failed checks and objections in one changed result, then recheck and review it.",
    );
  }
  if (t.assignment?.role === "review") {
    const recorded = t.deps.some((id) =>
      find(board, id)?.reviews.some(
        (event) => event.reviewerAttempt === a.key && independentReview(board, event),
      ),
    );
    return recorded
      ? result("recorded", "The verified verdict is recorded on the implementation.")
      : result("record", "Record the verdict against the exact implementation attempt.");
  }
  if (checkEvent?.pass !== true || !text(checkEvent.proof))
    return result("check", "Run the required checks on this exact result and record proof.");
  if (!localAccepted) return result("accept", "Record local acceptance to unlock dependencies.");
  if (!t.assignment || !text(a.driverKind) || !Number.isSafeInteger(a.resultRev))
    return result(
      "revalidate",
      "Reconcile the missing route and result evidence before integration.",
    );
  if (!review)
    return result(
      "review",
      "Obtain a clean review of this SHA from an approved review task that depends on this implementation and uses another provider.",
    );
  return result(
    "preflight",
    "Run Git preflight before integration. Verify the resulting commit and capture delivery separately.",
  );
}

function git(cwd, args, { alternatives, allowOne = false } = {}) {
  const { status, stdout, error } = spawnSync(
    "git",
    [
      "--no-optional-locks",
      "--no-replace-objects",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
      "-c",
      "core.hooksPath=" + devNull,
      ...args,
    ],
    {
      cwd,
      env: {
        PATH: process.env.PATH?.split(delimiter).filter(isAbsolute).join(delimiter),
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: devNull,
        GIT_GRAFT_FILE: devNull,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "",
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALTERNATE_OBJECT_DIRECTORIES: alternatives,
      },
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      timeout: 15000,
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  if (!error && allowOne && status === 1) return null;
  check(!error && status === 0, "Cannot verify local Git evidence (" + args[0] + ")");
  return stdout.replace(/\n$/, "");
}

function root(path) {
  const local = (p) => text(p) && isAbsolute(p) && !/[\x00-\x1f]|^[\\/]{2}|:\/\//.test(p);
  try {
    if (local(path) && lstatSync(path).isDirectory()) {
      const repo = realpathSync(path);
      if (
        local(repo) &&
        !lstatSync(join(repo, ".git")).isSymbolicLink() &&
        realpathSync(git(repo, ["rev-parse", "--show-toplevel"])) === repo
      )
        return repo;
    }
  } catch {
    // Keep Git diagnostics and private paths out of reports.
  }
  throw Error("Supply an explicit absolute local checkout root");
}

function inspect(repo, expected, branch) {
  check(
    git(repo, ["rev-parse", "--verify", "HEAD^{commit}"]) === expected,
    "Checkout HEAD changed",
  );
  if (branch !== undefined)
    check(
      git(repo, ["symbolic-ref", "-q", "HEAD"], { allowOne: true }) === "refs/heads/" + branch,
      "Integration branch changed",
    );
  check(git(repo, ["rev-parse", "--is-shallow-repository"]) === "false", "Need complete history");
  const dir = git(repo, ["rev-parse", "--absolute-git-dir"]);
  check(
    ![
      "MERGE_HEAD",
      "CHERRY_PICK_HEAD",
      "REVERT_HEAD",
      "rebase-apply",
      "rebase-merge",
      "sequencer",
      "index.lock",
    ].some((name) => existsSync(join(dir, name))),
    "Finish pending Git operation",
  );
  check(
    git(repo, ["config", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process)$"], {
      allowOne: true,
    }) === null,
    "Cannot safely inspect configured Git filters",
  );
  check(
    git(repo, ["config", "--name-only", "--get-regexp", "^merge\\..*\\.driver$"], {
      allowOne: true,
    }) === null,
    "Cannot simulate a custom merge driver",
  );
  const index = git(repo, ["ls-files", "-v", "--stage", "-z"]);
  check(
    index.split("\0").every((line) => !line || /^H (100644|100755|120000) /.test(line)),
    "Cannot verify hidden changes, conflicts or submodules",
  );
  const changes = git(repo, [
    "status",
    "--porcelain=v1",
    "-z",
    "--no-renames",
    "--untracked-files=normal",
    "--ignore-submodules=all",
  ]);
  const dirty = changes.split("\0").find((line) => line && !line.startsWith("?? .teamlead/"));
  if (dirty)
    throw Error(
      "Dirty checkout. Preserve local changes and recheck " + JSON.stringify(dirty.slice(3)),
    );
}

function simulate(worker, destination, base, commit, head, transfer) {
  // Merge-tree writes objects and can run merge drivers. Give it a fresh repository
  // with only read access through alternates and no checkout configuration.
  const objects = [
    ...new Set(
      [worker, destination].map((repo) =>
        git(repo, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]),
      ),
    ),
  ];
  const alternatives = objects.map((path) => JSON.stringify(path)).join(delimiter);
  const scratch = realpathSync(tmpdir());
  for (const repo of [worker, destination]) {
    const path = relative(repo, scratch);
    check(
      isAbsolute(path) || path === ".." || path.startsWith(".." + sep),
      "Use a temporary directory outside both checkouts",
    );
  }
  const temp = mkdtempSync(join(scratch, "tl-preflight-"));
  try {
    git(temp, ["init", "--bare", "--template=", "-q"]);
    const ancestor = (before, after) =>
      git(temp, ["merge-base", "--is-ancestor", before, after], {
        alternatives,
        allowOne: true,
      }) !== null;
    check(
      base !== commit &&
        git(temp, ["rev-parse", "--verify", base + "^{commit}"], { alternatives }) === base &&
        ancestor(base, commit),
      "Worker result must advance the assigned base",
    );
    if (ancestor(commit, head)) return "contained";
    const shared = ancestor(base, head);
    check(
      shared || transfer === true,
      "Destination does not contain the assigned base. Verify a separate transfer explicitly.",
    );
    const tree = git(
      temp,
      [
        "merge-tree",
        "--write-tree",
        "--no-messages",
        ...(shared ? [] : ["--merge-base=" + base]),
        head,
        commit,
      ],
      { alternatives, allowOne: true },
    );
    check(
      tree !== null && sha(tree),
      "Integration conflict. Resolve separately and review the changed result.",
    );
    return shared ? "merge" : "transfer";
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// Only explicitly supplied paths are opened. The board and previous deliveries are data.
export function preflight(
  board,
  {
    id,
    attempt,
    commit,
    workerRepo,
    integrationRepo,
    expectedHead,
    expectedBranch,
    transfer = false,
  },
) {
  const status = integrationStatus(board, id);
  check(status.ready, status.next);
  check(
    attempt === status.attempt && sha(commit) && commit === status.commit,
    "Stale worker result",
  );
  check(sha(expectedHead) && text(expectedBranch), "Pin the integration branch and full HEAD");
  const task = find(board, id);
  const base = last(task).base;
  check(sha(base) && base === task.assignment.base, "Assigned base changed");
  const worker = root(workerRepo);
  const destination = root(integrationRepo);
  check(worker !== destination, "Supply a separate integration checkout");
  const verify = () => {
    inspect(worker, commit);
    inspect(destination, expectedHead, expectedBranch);
  };
  verify();
  const mode = simulate(worker, destination, base, commit, expectedHead, transfer);
  verify();
  return {
    id,
    attempt,
    commit,
    base,
    workerRepo: worker,
    integrationRepo: destination,
    expectedHead,
    expectedBranch,
    mode,
    integrationCommit: mode === "contained" ? expectedHead : null,
    next:
      mode === "contained"
        ? "Verify the integrated result and capture delivery."
        : mode === "transfer"
          ? "Separate history. Inspect the transfer, then review and test its distinct integration SHA."
          : "Recheck HEAD before an authorized merge. Verify the result and capture delivery.",
  };
}
