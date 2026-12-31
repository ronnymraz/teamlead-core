import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { hash, requireThat as check } from "./files.mjs";
import { git as localGit, verifyTransfer } from "./integration.mjs";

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

const git = (repo, args, optional = false) => localGit(repo, args, { allowOne: optional });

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

function separateInstallation(path, worker, integration) {
  return (
    local(path) &&
    isAbsolute(path) &&
    [worker, integration].every((checkout) => {
      if (!checkout) return true;
      const fold = (value) => value.normalize("NFD").toLowerCase();
      const fromRoot = relative(fold(checkout.repo), fold(path));
      return isAbsolute(fromRoot) || fromRoot === ".." || fromRoot.startsWith(".." + sep);
    })
  );
}

export function captureDelivery({
  commit,
  workerRepo,
  integrationRepo,
  integrationCommit,
  destinationRepo,
  destinationBranch,
  primaryRepo,
  assignedBase,
  transfer,
  groupHead,
  installation,
  runtime,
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
  const snapshot = { commit, worker, integration, destination: target };
  if (transfer !== undefined) {
    check(
      sha(assignedBase) && transfer?.base === assignedBase,
      "Transfer differs from assigned base",
    );
    snapshot.transfer = verifyTransfer(worker, integration, transfer, groupHead);
  }
  if (installation !== undefined) {
    check(
      separateInstallation(installation.root, worker, integration),
      "Supply an installation separate from the checkout",
    );
    snapshot.installation = verifyInstallation(integration.commit, installation, runtime);
  } else check(runtime === undefined, "Verify installed files before reporting runtime evidence");
  return { capturedAt: new Date().toISOString(), ...snapshot };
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
  const transfer = snapshot?.transfer;
  const transferred =
    transfer &&
    snapshot.worker &&
    snapshot.worker.repo !== snapshot.integration.repo &&
    transfer.commit === snapshot.integration.commit &&
    sha(transfer.base) &&
    transfer.base === a.base &&
    (!task.assignment || task.assignment.base === a.base) &&
    sha(transfer.expectedHead) &&
    sha(transfer.tree) &&
    sha(transfer.actualTree)
      ? transfer.tree === transfer.actualTree
      : null;
  const observed = snapshot?.installation;
  const linked = integrated || transferred === true;
  const installed =
    linked &&
    observed?.commit === snapshot.integration.commit &&
    digest(observed.manifestDigest) &&
    separateInstallation(observed.root, snapshot.worker, snapshot.integration) &&
    Number.isSafeInteger(observed.fileCount) &&
    observed.fileCount > 0 &&
    typeof observed.matches === "boolean"
      ? observed.matches
      : null;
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
    transferred,
    pushed: linked && snapshot.destination?.containsIntegration === true ? true : null,
    installed,
    running: installed ? runtimeMatch(observed, observed.runtime) : null,
  };
}

export function deliveryReport(board) {
  return { tasks: (board?.tasks ?? []).map(summarize) };
}

const digest = (s) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);

// The trusted release manifest comes from packaging, independently of the observed
// installation. Never run the installed code or open paths from a saved manifest.
export function manifestDigest(files) {
  check(files && typeof files === "object" && !Array.isArray(files), "Supply a release manifest");
  const names = Object.keys(files).sort();
  check(
    names.length &&
      names.every(
        (name) =>
          name
            .split("/")
            .every(
              (part) => part && part !== "." && part !== ".." && !/[\\:\x00-\x1f]/.test(part),
            ) && digest(files[name]),
      ),
    "Invalid release manifest",
  );
  return hash(JSON.stringify(names.map((name) => [name, files[name]])));
}

function runtimeMatch(installation, runtime) {
  if (
    !runtime ||
    typeof runtime.proof !== "string" ||
    !runtime.proof.trim() ||
    !sha(runtime.commit) ||
    !digest(runtime.manifestDigest) ||
    !local(runtime.root) ||
    !isAbsolute(runtime.root) ||
    typeof runtime.reloaded !== "boolean"
  )
    return null;
  return (
    runtime.reloaded &&
    runtime.commit === installation.commit &&
    runtime.manifestDigest === installation.manifestDigest &&
    runtime.root === installation.root
  );
}

export function verifyInstallation(commit, { root: directory, commit: release, files }, runtime) {
  check(sha(commit) && release === commit, "Manifest must match the exact integration commit");
  const expected = manifestDigest(files);
  check(
    local(directory) &&
      isAbsolute(directory) &&
      root(directory) === directory &&
      lstatSync(directory).isDirectory(),
    "Supply the canonical installed directory",
  );
  const remaining = new Set(Object.keys(files));
  const directories = new Set();
  for (const name of remaining) {
    let prefix = "";
    for (const part of name.split("/").slice(0, -1)) {
      prefix += part + "/";
      directories.add(prefix);
    }
  }
  function matches(dir, prefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const name = prefix + entry.name;
      if (entry.isDirectory()) {
        if (!directories.has(name + "/") || !matches(path, name + "/")) return false;
      } else if (
        !entry.isFile() ||
        !remaining.delete(name) ||
        hash(readFileSync(path)) !== files[name]
      )
        return false;
    }
    return true;
  }
  const observed = {
    root: directory,
    commit,
    manifestDigest: expected,
    fileCount: Object.keys(files).length,
    matches: matches(directory, "") && remaining.size === 0,
    runtime: null,
  };
  if (runtimeMatch(observed, runtime) !== null) {
    const { root, commit, manifestDigest, reloaded, proof } = runtime;
    observed.runtime = { root, commit, manifestDigest, reloaded, proof };
  }
  return observed;
}
