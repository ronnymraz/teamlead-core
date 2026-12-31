import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { git, inspect, root } from "./integration.mjs";
import { requireThat as check } from "./files.mjs";

const stat = (path) => lstatSync(path, { throwIfNoEntry: false });
const local = (p) =>
  typeof p === "string" &&
  isAbsolute(p) &&
  resolve(p) === p &&
  !/[\x00-\x1f]|^[\\/]{2}|:\/\//.test(p);
const fold = (path) => path.normalize("NFD").toLowerCase();
const under = (path, parent) => fold(path + sep).startsWith(fold(parent + sep));
const sha = (s) => typeof s === "string" && /^[a-f0-9]{40}$/.test(s);
const branchName = (s) => typeof s === "string" && s.trim() && !/[\x00-\x20]/.test(s);

// One entry per repository in the native workspace, including unchanged companions.
// Do not discover or open additional checkout paths from a saved board or Git listing.
export function validateCheckouts(checkouts) {
  check(Array.isArray(checkouts) && checkouts.length, "Missing workspace inventory");
  const roots = new Set();
  const parent = dirname(checkouts[0].worker);
  for (const item of checkouts) {
    const { primary, worker, branch, head, finalBranch, finalHead } = item;
    check(
      Object.keys(item).length === 6 &&
        [primary, worker].every(local) &&
        [head, finalHead].every(sha) &&
        [branch, finalBranch].every(branchName) &&
        fold(branch) !== fold(finalBranch) &&
        dirname(worker) === parent &&
        !under(primary, parent) &&
        !under(parent, primary) &&
        !under(process.cwd(), worker),
      "Need separate local worker and primary roots and exact final refs",
    );
    for (const path of [primary, worker]) {
      check(!roots.has(fold(path)), "Duplicate checkout in workspace");
      roots.add(fold(path));
    }
  }
}

function worktrees(primary) {
  const records = git(primary, ["worktree", "list", "--porcelain", "-z"]);
  check(records.endsWith("\0\0") && !records.includes("\ufffd"), "Incomplete worktree list");
  return records
    .slice(0, -2)
    .split("\0\0")
    .map((record) => {
      const [path, head, branch, ...flags] = record.split("\0");
      check(path.startsWith("worktree "), "Invalid worktree record");
      return { path: path.slice(9), head, branch, flags };
    });
}

function directRef(primary, branch, head) {
  const ref = "refs/heads/" + branch;
  git(primary, ["check-ref-format", ref]);
  const tip = git(primary, ["show-ref", "--verify", "--hash", ref]);
  check(
    git(primary, ["symbolic-ref", "-q", ref], { allowOne: true }) === null &&
      sha(tip) && (head === undefined || tip === head) &&
      !stat(git(primary, ["rev-parse", "--path-format=absolute", "--git-path", ref + ".lock"])),
    "Branch moved, locked or indirect",
  );
  return tip;
}

// Git status alone can miss ignored files, empty directories and stat-cache hits.
// Compare literal tracked bytes with the tree, declining special files, links and
// checkouts that need a working-tree conversion.
function pristine(worker, head) {
  check(
    !git(worker, ["status", "--porcelain=v1", "-z", "--ignored", "--untracked-files=all"]),
    "Worker has dirty, untracked or ignored files",
  );
  const files = new Map();
  const dirs = new Set();
  for (const row of git(worker, ["ls-tree", "-r", "-z", head]).split("\0")) {
    if (!row) continue;
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/u.exec(row);
    check(match && !row.includes("\ufffd"), "Unsupported tracked path, link or submodule");
    const [, mode, oid, name] = match;
    files.set(name, { mode, oid });
    for (let dir = dirname(name); dir !== "."; dir = dirname(dir)) dirs.add(dir);
  }
  function walk(dir) {
    for (const name of readdirSync(join(worker, dir))) {
      const path = join(dir, name);
      if (path === ".git") continue;
      const file = join(worker, path);
      const entry = lstatSync(file);
      if (entry.isDirectory() && dirs.has(path)) {
        walk(path);
        continue;
      }
      const expected = files.get(path);
      check(
        expected &&
          entry.isFile() &&
          entry.nlink === 1 &&
          entry.mode & 0o200 &&
          !!(entry.mode & 0o100) === (expected.mode === "100755") &&
          entry.size <= 64 * 1024 * 1024,
        "Unexpected, locked or unsupported worker file",
      );
      const bytes = readFileSync(file);
      const oid = createHash("sha1")
        .update("blob " + bytes.length + "\0")
        .update(bytes)
        .digest("hex");
      check(oid === expected.oid, "Worker content changed");
      files.delete(path);
    }
  }
  walk("");
  check(!files.size, "Missing tracked files");
}

function observe({ primary, worker, branch, head, finalBranch, finalHead }, afterClaim) {
  check(root(primary) === primary, "Primary path changed");
  const common = join(primary, ".git");
  check(
    lstatSync(common).isDirectory() &&
      git(primary, ["rev-parse", "--absolute-git-dir"]) === common &&
      !stat(join(common, "objects/info/alternates")) &&
      !stat(join(common, "packed-refs.lock")) &&
      !stat(join(common, "config.lock")),
    "Need the original primary checkout and independent object store",
  );
  // The claim authorizes settlement at one exact clean checkout. Later verification
  // observes refs only. Unrelated edits or subsequent landings must not mask removal.
  if (!afterClaim) inspect(primary, finalHead, finalBranch);
  const tip = directRef(primary, finalBranch, afterClaim ? undefined : finalHead);
  if (afterClaim) {
    check(
      git(primary, ["rev-parse", "--is-shallow-repository"]) === "false" &&
        git(primary, ["merge-base", "--is-ancestor", finalHead, tip], { allowOne: true }) !== null,
      "Final branch no longer contains the approved integration",
    );
  }
  directRef(primary, branch, head);
  check(
    git(primary, ["merge-base", "--is-ancestor", head, finalHead], { allowOne: true }) !== null,
    "Worker branch is not merged into the final branch",
  );
  git(primary, ["rev-list", "--objects", "--no-object-names", "--missing=error", finalHead]);
  const list = worktrees(primary);
  check(list[0].path === primary && !list[0].flags.length, "Ambiguous primary checkout");
  const matches = list.filter(
    (r) =>
      fold(r.path) === fold(worker) || fold(r.branch ?? "") === fold("branch refs/heads/" + branch),
  );
  if (!stat(worker) && !matches.length) return null;
  const [row] = matches;
  check(
    matches.length === 1 &&
      row.path === worker &&
      row.head === "HEAD " + head &&
      row.branch === "branch refs/heads/" + branch &&
      !row.flags.length &&
      stat(worker)?.isDirectory() &&
      root(worker) === worker,
    "Worker missing, locked, shared or ambiguously registered",
  );
  const admin = git(worker, ["rev-parse", "--absolute-git-dir"]);
  check(
    dirname(admin) === join(common, "worktrees") &&
      realpathSync(admin) === admin &&
      git(worker, ["rev-parse", "--path-format=absolute", "--git-common-dir"]) === common &&
      lstatSync(join(worker, ".git")).isFile() &&
      readFileSync(join(worker, ".git"), "utf8") === "gitdir: " + admin + "\n" &&
      readFileSync(join(admin, "gitdir"), "utf8") === join(worker, ".git") + "\n" &&
      !readdirSync(admin).some(
        (name) =>
          name.endsWith(".lock") ||
          ["locked", "BISECT_START", "MERGE_AUTOSTASH", "config.worktree"].includes(name),
      ),
    "Conflicting or locked worktree metadata",
  );
  const identity = (p) => {
    const { dev, ino, birthtimeNs } = lstatSync(p, { bigint: true });
    return [String(dev), String(ino), String(birthtimeNs)];
  };
  const identities = [worker, admin].map(identity);
  inspect(worker, head, branch);
  pristine(worker, head);
  check(
    [worker, admin].every((p, i) => identity(p).join() === identities[i].join()),
    "Workspace identity changed during inspection",
  );
  return identities;
}

// Absence is positive evidence only if both the path and registration disappeared,
// and the original branch and pinned integration remain intact in each primary.
export function inspectWorkspace(checkouts, { afterClaim = false } = {}) {
  validateCheckouts(checkouts);
  const parent = dirname(checkouts[0].worker);
  if (stat(parent)) {
    check(realpathSync(parent) === parent, "Workspace path changed");
    const names = new Set(checkouts.map((c) => basename(c.worker)));
    // A single-repository thread shares its parent with other worktrees.
    // Ignore only exact sibling directories registered in the same repository.
    // Paired task folders and unregistered paths still require a full inventory.
    const siblings = new Set();
    if (checkouts.length === 1) {
      for (const row of worktrees(checkouts[0].primary).slice(1))
        if (dirname(row.path) === parent) siblings.add(row.path);
    }
    check(
      readdirSync(parent, { withFileTypes: true }).every(
        (entry) => names.has(entry.name) ||
          (entry.isDirectory() && siblings.has(join(parent, entry.name))),
      ),
      "Unlisted workspace member",
    );
  }
  const identities = checkouts.map((item) => observe(item, afterClaim));
  check(
    identities.every(Boolean) || identities.every((v) => v === null),
    "Partially removed workspace",
  );
  return identities[0] ? identities : null;
}
