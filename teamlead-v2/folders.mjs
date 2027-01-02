// Where the agents of a change work, and what becomes of these folders when it has landed.
import fs from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { contains, detach, git, head, resetTo, tryGit, tryRun, worktrees } from "./git.mjs";
import { stopJobs, sweep } from "./jobs.mjs";
import {
  aside,
  CACHE,
  entries,
  fail,
  mainCheckout,
  nativePath,
  openRuns,
  projectsOf,
  samePath,
  sleep,
  startedIn,
  thisThread,
  within,
} from "./store.mjs";

const WORK = join(CACHE, "work");
// A parent may be a junction or symlink. Compare existing paths as Git sees them, but keep the
// original spelling for job lookups and lstat the checkout itself before trusting it.
function physical(dir) {
  const path = nativePath(dir);
  return fs.existsSync(path) ? fs.realpathSync.native(path) : path;
}
const sameFolder = (a, b) => samePath(physical(a), physical(b));
const encloses = (folder, dir) => within(physical(folder), physical(dir));

/**
 * Names the folder and the branch of one attempt at a change. Ids hold neither of the separators, so no two can be the
 * same.
 */
const nameOf = (run, { id, attempt }) => `${run.id}_${id}${attempt > 1 ? `.${attempt}` : ""}`;

// An interrupted start may reuse a branch. Only a branch we created has this first reflog entry.
const created = (run, branch) => `TeamLead created ${branch} for the run started at ${run.createdAt}`;

// A secondary repository can also have runs of its own or belong to another project.
const relatedRuns = (run, change) => [...new Set([run.root, ...projectsOf(change.repo)])].flatMap(openRuns);

/**
 * The folder that T3 made for this agent. Its name ends with a hash, and in a project with several repositories it holds
 * a checkout of each. Null for a chat that TeamLead did not launch for this change, and for an agent that was put in
 * someone else's folder.
 */
function home(run, change) {
  // T3 names a thread after the request that launched it. Only Cursor does not tell its agents what theirs is.
  const launched = [`${run.id}.${change.id}.`, "cursor:"].some((part) => thisThread().includes(part));
  if (!launched || !startedIn) return null;
  const here = physical(startedIn);
  let folder = here;
  // T3 uses either a hash suffix or t3-UUID. Inspect whole path components, including in multi-repository projects.
  while (!/(?:-[0-9a-f]{16}|^t3-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:-\d+)?$/i.test(basename(folder))) {
    if (dirname(folder) === folder) return null;
    folder = dirname(folder);
  }
  if (within(folder, run.root) || within(folder, change.repo)) return null;
  for (const other of relatedRuns(run, change)) {
    if (other.leadDir && encloses(folder, other.leadDir)) return null;
    for (const item of other.changes) {
      const taken = [item, ...item.reviewers, ...(item.folders ?? []).filter(({ thread }) => thread !== thisThread())];
      if (taken.some(({ dir }) => dir && (encloses(folder, dir) || encloses(dir, folder)))) return null;
    }
  }
  return worktrees(mainCheckout(here) ?? run.root)
    .slice(1)
    .some(({ dir }) => encloses(folder, dir) && encloses(dir, here))
    ? folder
    : null;
}

/** A missing .git file can otherwise send Git to the repository above this folder. A stale listing can
 * also point to a checkout of another repository, or to a junction that now leads somewhere else. */
export function requireCheckout(repo, dir, known = worktrees(repo)) {
  const pointer = join(dir, ".git");
  if (!fs.existsSync(pointer))
    fail(`${dir} has lost its .git file, so it is no checkout any more. Remove the folder, then run this again.`);
  const main = mainCheckout(dir);
  if (
    !fs.lstatSync(pointer).isFile() ||
    !main ||
    !samePath(repo, main) ||
    !fs.lstatSync(dir).isDirectory() ||
    !known.slice(1).some((entry) => sameFolder(entry.dir, dir))
  )
    fail(`${dir} is not a worktree of ${repo}. Leave this checkout alone.`);
}

/** The checkout of the change's repository that T3 made for this agent, or null. */
function given(run, change, folder = home(run, change)) {
  if (!folder) return null;
  const known = worktrees(change.repo);
  const matches = known.slice(1).filter(({ dir }) => encloses(folder, dir));
  if (matches.length > 1) fail(`There is more than one checkout of ${change.repo} in ${folder}.`);
  if (!matches.length) return null;
  const [{ dir }] = matches;
  requireCheckout(change.repo, dir, known);
  return fs.realpathSync.native(dir);
}

/** Notes a folder that was made for a change, so that it is removed when that has landed. */
export function note(change, entry) {
  change.folders ??= [];
  if (!change.folders.some(({ dir }) => encloses(dir, entry.dir))) change.folders.push(entry);
}

/**
 * Notes the folder that T3 made for an agent that got work, and the branch that it made there in the change's
 * repository. What a reviewer leaves in its own folder is scratch.
 */
export function remember(run, change, scratch) {
  const dir = home(run, change);
  if (!dir) return;
  const place = given(run, change, dir);
  if (scratch && place && git(place, "status", "--porcelain", "--untracked-files=all")) return;
  const branch = place && tryGit(place, "branch", "--show-current").out;
  note(change, { dir, thread: thisThread(), branch, scratch });
  return place;
}

/** Uses the checkout T3 made for this worker, or makes one. */
export function checkout(run, change) {
  const { repo } = change;
  const own = given(run, change);
  const name = nameOf(run, change);
  const branch = `teamlead/${name}`;
  const dir = own ?? join(WORK, name);
  const ref = `refs/heads/${branch}`;
  function ensureBranch() {
    if (tryGit(repo, "rev-parse", "--verify", "--quiet", ref).code)
      git(repo, "update-ref", "--no-deref", "-m", created(run, branch), ref, change.resume ?? change.base, "");
  }
  if (!own && !fs.existsSync(dir)) {
    ensureBranch();
    git(repo, "worktree", "add", "--quiet", dir, branch);
  } else if (!own) {
    requireCheckout(repo, dir);
    if (git(dir, "branch", "--show-current") !== branch)
      fail(`The checkout in ${dir} is not on ${branch}. Leave it alone.`);
  } else if (git(dir, "branch", "--show-current") !== branch) {
    const edits = git(dir, "status", "--porcelain", "--untracked-files=all");
    if (edits) fail(`This checkout already has uncommitted files, so it cannot be used:\n${edits}`);
    ensureBranch();
    git(dir, "switch", "--quiet", branch);
  }
  return { dir, branch };
}

/** Reserve the reviewer's place under the state lock before Git starts. If interrupted, a retry
 * can then tell its own detached checkout from another one that happens to be in the cache. */
export function reserveReview(run, change, reviewer) {
  const own = remember(run, change, true);
  if (own) return own;
  const name = `${nameOf(run, change)}.risk${reviewer.tries > 1 ? reviewer.tries : ""}`; // One may still be running.
  const dir = join(WORK, name);
  // A new Cursor conversation may review the next version in the same scratch folder.
  if (fs.existsSync(dir) && !change.folders?.some((entry) => entry.scratch && sameFolder(entry.dir, dir)))
    fail(`The checkout in ${dir} is already in use. Leave it alone.`);
  note(change, { dir, scratch: true });
  return dir;
}

/** Only the second reviewer has a separate checkout. Preserve its work during the same review. */
export async function stand(change, reviewer) {
  if (reviewer.slot !== "risk") return change.dir;
  const { dir } = reviewer;
  if (fs.existsSync(dir)) {
    requireCheckout(change.repo, dir);
    const branch = git(dir, "branch", "--show-current");
    if (branch) {
      // T3 creates the checkout on its own branch, including when it wakes a reviewer after cleanup.
      const own = change.folders?.some(
        (entry) =>
          entry.scratch && entry.thread === reviewer.thread && entry.branch === branch && encloses(entry.dir, dir),
      );
      if (!own || git(dir, "status", "--porcelain", "--untracked-files=all"))
        fail(`The review checkout in ${dir} is in use. Leave it alone.`);
    } else {
      if (reviewer.commit === change.head && head(dir) === change.head) return dir;
      await stopJobs(dir);
      requireCheckout(change.repo, dir);
      resetTo(dir, "HEAD");
    }
  }
  detach(change.repo, dir, change.head);
  return dir;
}

/** Where the repository of a checkout is. It does not always have a main checkout, or a folder that is named ".git". */
const repositoryOf = (dir) =>
  fs.realpathSync.native(nativePath(git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir")));
const adminOf = (dir) => fs.realpathSync.native(nativePath(git(dir, "rev-parse", "--absolute-git-dir")));

/**
 * The checkouts in a folder whose repository is somewhere else, the innermost first, also one that an agent made itself.
 * A repository that is in the folder as a whole, such as test data or a package, is a file that Git ignores.
 */
function checkoutsIn(folder, dir = folder, modules) {
  const below = entries(dir, { withFileTypes: true }).filter(
    (entry) => entry.isDirectory() && ![".git", "node_modules"].includes(entry.name),
  );
  const repo = fs.lstatSync(join(dir, ".git"), { throwIfNoEntry: false }) && repositoryOf(dir);
  const admin = repo && adminOf(dir);
  // An initialized submodule belongs to its enclosing checkout. A linked worktree of that same
  // repository has its own admin directory, so it still needs a separate check and removal.
  const submodule = repo && modules && within(modules, repo) && samePath(repo, admin);
  const nested = admin ? join(admin, "modules") : modules;
  const found = below.flatMap(({ name }) => checkoutsIn(folder, join(dir, name), nested));
  return repo && !submodule && !within(physical(folder), repo) ? [...found, dir] : found;
}

/** Why a checkout cannot be removed, or null. What Git ignores in it does not count. */
function kept(dir, scratch) {
  const admin = adminOf(dir);
  if (fs.lstatSync(join(admin, "locked"), { throwIfNoEntry: false })) return "is locked";
  // A separate Git directory alone does not make a repository a linked worktree.
  const linked = fs.lstatSync(join(admin, "commondir"), { throwIfNoEntry: false })?.isFile();
  if (scratch && linked) return null;
  const files = tryGit(dir, "status", "--porcelain", "--untracked-files=normal");
  if (files.code || files.err) return `cannot be read completely (${files.err.split("\n")[0]})`;
  if (files.out) return "has files that were not committed";
  if (!linked) return "is not a linked worktree";
  if (git(dir, "rev-list", "-1", "HEAD", "--not", "--branches", "--tags", "--remotes"))
    return "has commits that are on no branch";
  // Git records one commit of a repository in it, such as a submodule. Its other commits are kept with the worktree,
  // and nobody can tell whether they are anywhere else.
  const links = git(dir, "ls-files", "--stage", "-z")
    .split("\0")
    .filter((line) => line.startsWith("160000 "))
    .map((line) => join(dir, line.slice(line.indexOf("\t") + 1)));
  const holds = fs.existsSync(join(admin, "modules")) || links.some((path) => entries(path).length);
  return holds ? "has another repository in it, such as a submodule" : null;
}

/**
 * Moves the branch that T3 made for an agent to what has landed, unless a commit would be lost. T3 can know the agent by
 * this branch, and then makes its worktree again on it.
 */
function catchUp({ repo, head }, branch) {
  const ref = `refs/heads/${branch}`;
  if (tryGit(repo, "symbolic-ref", "--quiet", ref).code !== 1) return false;
  const others = [`--exclude=${branch}`, "--branches", "--tags", "--remotes"];
  const lost = tryGit(repo, "rev-list", "-1", ref, "--not", head, ...others);
  return !lost.code && !lost.out && !tryGit(repo, "branch", "--force", branch, head).code;
}

// Only retry a checkout that is still the same directory. T3 can recreate it at the same name.
const identity = (dir) => {
  const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isDirectory()) fail(`${dir} is no longer the original folder.`);
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
};

// A folder name can outlive its checkout. Check Git's records and the pointer on disk before touching it.
function checkOwner(run, change, { dir, thread, branch, scratch }, found, target) {
  const repos = new Set([thread ? run.root : change.repo]);
  const belongs = target && encloses(dir, target);
  const here = belongs && fs.existsSync(target);
  if (here || (branch != null && !belongs)) repos.add(change.repo);
  for (const repo of repos) {
    const known = worktrees(repo);
    const expected = samePath(repo, change.repo) && here ? target : null;
    const places = expected ? [expected] : thread ? found : [dir];
    const original = known.slice(1).find((tree) => places.some((path) => sameFolder(tree.dir, path)));
    // A previous go may already have removed the project checkout. The recorded target and any
    // siblings still on the branch T3 made for this agent can finish together.
    if (
      !original &&
      !expected &&
      here &&
      found.some((path) => sameFolder(path, target)) &&
      found.every((path) => sameFolder(path, target) || (branch && git(path, "branch", "--show-current") === branch))
    )
      continue;
    if (!original) fail(`The checkout of ${repo} is no longer there.`);
    requireCheckout(repo, original.dir, known);
    const allowed = [branch, !scratch && change.branch].filter(Boolean).map((name) => "refs/heads/" + name);
    if (expected && original.branch && !allowed.includes(original.branch))
      fail(`The checkout in ${expected} is now on a different branch.`);
  }
}

/** An agent can still hold a directory open as its turn ends. Never carry a decision to delete across a wait. */
async function clear(run, change, entry) {
  const { dir: folder, scratch, thread } = entry;
  const target = scratch ? change.reviewers.find(({ slot }) => slot === "risk")?.dir : change.dir;
  const leads = ({ lead, leadDir }) => lead === thread || (leadDir && encloses(folder, leadDir));
  let original, seen;
  const waits = [100, 300, 700, 1200];
  for (;;) {
    try {
      if (relatedRuns(run, change).some(leads)) return "a chat in it leads a run";
      const current = identity(folder);
      if (!current) return null;
      original ??= current;
      if (current !== original) return "it is no longer the original folder";
      const found = checkoutsIn(folder);
      if (!found.length) {
        // An older go may have left an empty directory after Git removed the files.
        if (entries(folder).length) return "it no longer contains the expected checkout";
        fs.rmdirSync(folder);
        return null;
      }
      checkOwner(run, change, entry, found, target);
      seen ??= new Map(found.map((dir) => [dir, identity(dir)]));
      if (found.length !== seen.size || found.some((dir) => seen.get(dir) !== identity(dir)))
        return "it is no longer the original checkout";
      for (const dir of found) await stopJobs(dir);
      if (relatedRuns(run, change).some(leads)) return "a chat in it leads a run";
      for (const dir of found) {
        if (seen.get(dir) !== identity(dir)) return "it is no longer the original checkout";
        const why = kept(dir, scratch);
        if (why) return `${relative(folder, dir) || "it"} ${why}`;
      }
      // Keep the recorded checkout (or its outermost parent) until last. An interrupted go can
      // recognize it when its siblings are gone. Nested checkouts still go before their parents.
      if (target && found.length > 1) {
        const last = found.findLastIndex((dir) => encloses(dir, target));
        if (last >= 0) found.push(...found.splice(last, 1));
      }
      for (const dir of found) {
        // Move the whole checkout before unregistering it. A forced Git removal after a failed
        // move can delete the registration and only some files, leaving no way to check the rest.
        const repo = repositoryOf(dir);
        const path = physical(dir);
        fs.renameSync(dir, aside(folder));
        seen.delete(dir);
        if (fs.lstatSync(dir, { throwIfNoEntry: false })) return "it is no longer the original checkout";
        git(repo, "worktree", "remove", path);
      }
      return null;
    } catch (error) {
      if (!waits.length || !["EBUSY", "EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(error.code)) throw error;
    }
    await sleep(waits.shift());
  }
}

/** Git's worktree listing shows a detached HEAD during a rebase or bisect. A local dry run
 * also checks whether Git has reserved the branch for the end of such an operation. */
function unused(repo, dir, ref, head) {
  if (worktrees(repo).some((tree) => tree.branch === ref || sameFolder(tree.dir, dir))) return false;
  // Require a direct ref at the submitted commit, with no other symbolic ref depending on it.
  const refs = git(repo, "for-each-ref", "--points-at", head, "--format=%(symref)%00%(refname)").split("\n");
  if (!refs.includes(`\0${ref}`) || refs.some((line) => line.startsWith(`${ref}\0`))) return false;
  return !tryGit(repo, "fetch", "--dry-run", "--no-tags", "--no-recurse-submodules", ".", `${head}:${ref}`).code;
}

/** Delete only this attempt's own branch. The run may have changed destinations since it landed. */
function removeBranch(run, change) {
  const { repo, branch, head, landed, dir } = change;
  if (!head || !landed || !dir || branch !== `teamlead/${nameOf(run, change)}`) return;
  if (!change.folders?.some((entry) => !entry.scratch && encloses(entry.dir, dir))) return;
  const matches = run.landings.filter((one) => one.state === "landed" && one.repo === repo && one.landed === landed);
  if (matches.length !== 1) return;
  const [{ remote, base }] = matches;
  if (!base || base === branch) return;
  for (const other of relatedRuns(run, change)) {
    if (other.places?.[repo]?.base === branch) return;
    for (const item of other.changes) {
      if (item.repo !== repo) continue;
      if (item.folders?.some((entry) => entry.branch === branch)) return;
      if (item.branch === branch && (other.root !== run.root || other.id !== run.id || item.id !== change.id)) return;
    }
  }
  const ref = `refs/heads/${branch}`;
  const destination = remote ? `refs/remotes/${remote}/${base}` : `refs/heads/${base}`;
  const tip = git(repo, "rev-parse", "--verify", destination);
  if (!contains(repo, landed, head) || !contains(repo, tip, landed)) return;
  if (git(repo, "reflog", "show", "--format=%gs", ref, "--").split("\n").at(-1) !== created(run, branch)) return;
  if (!unused(repo, dir, ref, head)) return;
  // Check both tips again in one transaction. A failed check leaves the branch alone.
  tryRun("git", ["update-ref", "--no-deref", "--stdin", "-z"], {
    cwd: repo,
    input: `verify ${destination}\0${tip}\0delete ${ref}\0${head}\0`,
  });
}

/** Removes the folders that were made for the agents of a landed change. Returns what stays, with the reason. */
export async function vacate(run, change) {
  const folders = change.folders ?? [];
  const stays = [];
  let restored = true;
  for (const entry of folders) {
    const why = await clear(run, change, entry).catch(({ syscall, message }) => {
      const reason = syscall === "rename" ? "it could not be moved" : "it cannot be read completely";
      return `${reason} (${message.replaceAll("\n", " ")})`;
    });
    if (why) stays.push(`${entry.dir}, because ${why}`);
    // A previous go may have stopped after unregistering the worktree but before moving T3's branch.
    else if (entry.branch && (entry.branch === change.branch || !catchUp(change, entry.branch))) restored = false;
  }
  sweep(folders.map(({ dir }) => dirname(dir)));
  if (!stays.length && restored) {
    try {
      removeBranch(run, change);
    } catch {
      // A missing ref or an incomplete read must never hold up a landing.
    }
  }
  return stays;
}
