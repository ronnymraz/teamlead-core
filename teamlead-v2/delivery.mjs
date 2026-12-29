import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { devNull } from "node:os";
import { isAbsolute } from "node:path";

const sha = (s) => typeof s === "string" && /^[a-f0-9]{40}$/.test(s);
const local = (s) =>
  typeof s === "string" &&
  s.trim() &&
  !/[\x00-\x1f]|^[\\/]{2}|:\/\//.test(s) &&
  (isAbsolute(s) || !s.includes(":"));

function root(path) {
  if (local(path)) {
    try {
      const repo = realpathSync(path);
      if (local(repo)) return repo;
    } catch {
      // Do not echo paths or Git diagnostics into the board.
    }
  }
  throw Error("Supply an explicit local repository root");
}

// Ignore inherited repository selectors, replacement history and user Git configuration.
// Even a read can otherwise fetch objects from a partial clone or refresh the index.
function git(repo, args, optional = false) {
  const { status, stdout, error } = spawnSync(
    "git",
    [
      "--no-optional-locks",
      "--no-replace-objects",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.untrackedCache=false",
      ...args,
    ],
    {
      cwd: repo,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: devNull,
        GIT_GRAFT_FILE: devNull,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "",
        GIT_NO_LAZY_FETCH: "1",
      },
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      timeout: 15000,
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  if (!error && status === 0) return stdout.replace(/\n$/, "");
  if (optional && !error && status === 1) return null;
  throw Error("Cannot verify local Git evidence (" + args[0] + ")");
}

function hasCommit(repo, commit) {
  return git(repo, ["rev-parse", "--verify", "--quiet", commit + "^{commit}"], true) === commit;
}

function contains(repo, head, commit) {
  if (head === commit) return true;
  if (git(repo, ["merge-base", "--is-ancestor", commit, head], true) !== null) return true;
  return git(repo, ["rev-parse", "--is-shallow-repository"]) === "true" ? null : false;
}

function clean(repo) {
  // Status can run a configured clean filter. Avoid entering nested submodule worktrees too.
  if (
    git(
      repo,
      ["config", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process)$"],
      true,
    ) !== null
  )
    return null;
  const changes = git(repo, [
    "status",
    "--porcelain",
    "--no-renames",
    "--untracked-files=normal",
    "--ignore-submodules=dirty",
    "--",
    ".",
    ":(exclude).teamlead",
  ]);
  if (changes) return false;
  return git(repo, ["ls-files", "--", ".gitmodules"]) ? null : true;
}

function checkout(path, requested) {
  const repo = root(path);
  if (root(git(repo, ["rev-parse", "--show-toplevel"])) !== repo)
    throw Error("Supply the checkout root");
  const ref = git(repo, ["symbolic-ref", "-q", "HEAD"], true);
  const branch = ref?.startsWith("refs/heads/") ? ref.slice(11) : null;
  const head = git(repo, ["rev-parse", "--verify", "HEAD^{commit}"]);
  const commit = requested ?? head;
  if (!sha(head) || !sha(commit) || !hasCommit(repo, commit) || !contains(repo, head, commit))
    throw Error("Need an exact commit reachable from checkout HEAD");
  const files =
    git(repo, ["rev-parse", "--is-shallow-repository"]) === "true"
      ? null
      : git(repo, [
          "diff-tree",
          "--root",
          "--diff-merges=first-parent",
          "-r",
          "--no-renames",
          "--no-commit-id",
          "--name-only",
          "-z",
          commit,
        ]);
  const result = {
    repo,
    branch,
    head,
    commit,
    clean: clean(repo),
    filesChanged: files === null ? null : files.split("\0").length - 1,
  };
  if (
    git(repo, ["rev-parse", "--verify", "HEAD"]) !== head ||
    git(repo, ["symbolic-ref", "-q", "HEAD"], true) !== ref
  )
    throw Error("Checkout changed during capture");
  return result;
}

function destination(path, branch, commit) {
  const repo = root(path);
  if (
    git(repo, ["rev-parse", "--is-bare-repository"]) !== "true" ||
    root(git(repo, ["rev-parse", "--absolute-git-dir"])) !== repo
  )
    throw Error("Supply a local bare destination root");
  if (typeof branch !== "string" || !branch) throw Error("Supply a destination branch");
  const ref = "refs/heads/" + branch;
  git(repo, ["check-ref-format", ref]);
  const head =
    git(repo, ["show-ref", "--verify", "--quiet", ref], true) === null
      ? null
      : git(repo, ["show-ref", "--verify", "--hash", ref]);
  const containsIntegration = head && hasCommit(repo, commit) ? contains(repo, head, commit) : null;
  return { repo, branch, head, containsIntegration };
}

export function captureDelivery({
  commit,
  workerRepo,
  integrationRepo,
  integrationCommit,
  destinationRepo,
  destinationBranch,
  primaryRepo,
}) {
  if (!sha(commit)) throw Error("Supply the full worker commit");
  if (destinationBranch !== undefined && destinationRepo === undefined)
    throw Error("Supply a local bare destination root");
  const worker = workerRepo === undefined ? null : checkout(workerRepo, commit);
  const integration = checkout(integrationRepo, integrationCommit);
  const workerOnly =
    worker?.repo === integration.repo && (!primaryRepo || root(primaryRepo) !== integration.repo);
  integration.containsWorker =
    !workerOnly && hasCommit(integration.repo, commit)
      ? contains(integration.repo, integration.commit, commit)
      : null;
  const target =
    destinationRepo === undefined
      ? null
      : destination(destinationRepo, destinationBranch ?? integration.branch, integration.commit);
  return { capturedAt: new Date().toISOString(), commit, worker, integration, destination: target };
}

// Reports never reopen a saved path. Only the CLI capture can establish Git evidence.
function recorded(snapshot, commit) {
  const checkout = (c) => local(c?.repo) && isAbsolute(c.repo) && sha(c.head) && sha(c.commit);
  if (
    snapshot?.commit !== commit ||
    !Number.isFinite(Date.parse(snapshot?.capturedAt)) ||
    !checkout(snapshot.integration)
  )
    return null;
  const { worker, destination } = snapshot;
  if (worker && (!checkout(worker) || worker.commit !== commit)) return null;
  if (
    destination &&
    (!local(destination.repo) ||
      !isAbsolute(destination.repo) ||
      !destination.branch ||
      (destination.containsIntegration === true && !sha(destination.head)))
  )
    return null;
  return snapshot;
}

function summarize(task) {
  const a = task.attempts?.at(-1);
  const attempt = a?.key ?? null;
  const commit = sha(task.commit) ? task.commit : null;
  const fresh =
    attempt &&
    commit &&
    a.commit === commit &&
    a.state === "completed" &&
    !task.stale &&
    task.state !== "stale";
  const current = (e) =>
    fresh &&
    e?.id === task.id &&
    e.attempt === attempt &&
    e.commit === commit &&
    (a.resultRev == null || e.rev > a.resultRev);
  const snapshot =
    current(task.delivery) && task.delivery.op === "delivery"
      ? recorded(task.delivery.snapshot, commit)
      : null;
  const integrated = snapshot?.integration.containsWorker === true ? true : null;
  return {
    id: task.id,
    state: task.state,
    attempt,
    worker: { branch: a?.branch ?? null, commit },
    checks: (task.checks ?? [])
      .filter(current)
      .map(({ key, pass, proof }) => ({ key, pass, proof })),
    reviews: (task.reviews ?? [])
      .filter(
        (r) =>
          current(r) ||
          (fresh &&
            r.id === task.id &&
            r.commit === commit &&
            r.reject &&
            !task.resolved?.includes(r.key)),
      )
      .map(({ key, reviewer, reject, findings, proof }) => ({
        key,
        reviewer,
        reject,
        findings,
        proof,
        withdrawn: task.resolved?.includes(key) ?? false,
      })),
    snapshot,
    integrated,
    pushed: integrated && snapshot.destination?.containsIntegration === true ? true : null,
    installed: null,
  };
}

export function deliveryReport(board) {
  return { tasks: (board?.tasks ?? []).map(summarize) };
}
