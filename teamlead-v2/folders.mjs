// Where the agents of a change work, and what becomes of these folders when it has landed.
import fs from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { detach, git, head, resetTo, tryGit, worktrees } from "./git.mjs";
import { discard, stopJobs, sweep } from "./jobs.mjs";
import {
  aside,
  CACHE,
  entries,
  fail,
  mainCheckout,
  nativePath,
  openRuns,
  samePath,
  sleep,
  startedIn,
  thisThread,
  within,
} from "./store.mjs";

const WORK = join(CACHE, "work");
/**
 * Names the folder and the branch of one attempt at a change. Ids hold neither of the separators, so no two can be the
 * same.
 */
const nameOf = (run, { id, attempt }) => `${run.id}_${id}${attempt > 1 ? `.${attempt}` : ""}`;

/**
 * The folder that T3 made for this agent. Its name ends with a hash, and in a project with several repositories it holds
 * a checkout of each. Null for a chat that TeamLead did not launch for this change, and for an agent that was put in
 * someone else's folder.
 */
function home(run, change) {
  // T3 names a thread after the request that launched it. Only Cursor does not tell its agents what theirs is.
  const launched = [`${run.id}.${change.id}.`, "cursor:"].some((part) => thisThread().includes(part));
  if (!launched || !startedIn) return null;
  let folder = fs.realpathSync.native(startedIn);
  // T3 uses either a hash suffix or t3-UUID. Inspect whole path components, including in multi-repository projects.
  while (!/(?:-[0-9a-f]{16}|^t3-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:-\d+)?$/i.test(basename(folder))) {
    if (dirname(folder) === folder) return null;
    folder = dirname(folder);
  }
  if (within(folder, run.root) || within(folder, change.repo)) return null;
  for (const other of openRuns(run.root)) {
    if (other.leadDir && within(folder, other.leadDir)) return null;
    for (const item of other.changes) {
      const taken = [item, ...item.reviewers, ...(item.folders ?? []).filter(({ thread }) => thread !== thisThread())];
      if (taken.some(({ dir }) => dir && (within(folder, dir) || within(dir, folder)))) return null;
    }
  }
  return worktrees(run.root)
    .slice(1)
    .some(({ dir }) => within(folder, dir) && within(dir, startedIn))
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
    !samePath(dir, fs.realpathSync.native(dir)) ||
    !known.slice(1).some((entry) => samePath(entry.dir, dir))
  )
    fail(`${dir} is not a worktree of ${repo}. Leave this checkout alone.`);
}

/** The checkout of the change's repository that T3 made for this agent, or null. */
function given(run, change, folder = home(run, change)) {
  if (!folder) return null;
  const known = worktrees(change.repo);
  const matches = known.slice(1).filter(({ dir }) => within(folder, dir));
  if (matches.length > 1) fail(`There is more than one checkout of ${change.repo} in ${folder}.`);
  if (!matches.length) return null;
  const [{ dir }] = matches;
  requireCheckout(change.repo, dir, known);
  return fs.realpathSync.native(dir);
}

/** Notes a folder that was made for a change, so that it is removed when that has landed. */
export function note(change, entry) {
  change.folders ??= [];
  if (!change.folders.some(({ dir }) => within(dir, entry.dir))) change.folders.push(entry);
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
}

/** Uses the checkout T3 made for this worker, or makes one. */
export function checkout(run, change) {
  const { repo } = change;
  const own = given(run, change);
  const name = nameOf(run, change);
  const branch = `teamlead/${name}`;
  const dir = own ?? join(WORK, name);
  const exists = tryGit(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).code === 0;
  const from = change.resume ?? change.base;
  if (!own && !fs.existsSync(dir))
    git(repo, "worktree", "add", "--quiet", ...(exists ? [dir, branch] : ["-b", branch, dir, from]));
  else if (!own) {
    requireCheckout(repo, dir);
    if (git(dir, "branch", "--show-current") !== branch)
      fail(`The checkout in ${dir} is not on ${branch}. Leave it alone.`);
  } else if (git(dir, "branch", "--show-current") !== branch) {
    const edits = git(dir, "status", "--porcelain", "--untracked-files=all");
    if (edits) fail(`This checkout already has uncommitted files, so it cannot be used:\n${edits}`);
    git(dir, "switch", "--quiet", ...(exists ? [branch] : ["-c", branch, from]));
  }
  return { dir, branch };
}

/**
 * Where a reviewer works: normally in the worker's checkout. The second reviewer works at the same time, in the one
 * that T3 made for it, if that is clean and nobody else's. Otherwise TeamLead makes one.
 */
export async function stand(run, change, reviewer) {
  if (reviewer.slot !== "risk") return change.dir;
  const known = fs.existsSync(reviewer.dir ?? "") && reviewer.dir;
  // What it has begun there stays, and so does a setup.
  if (known) {
    requireCheckout(change.repo, known);
    if (git(known, "branch", "--show-current"))
      fail(`The review checkout in ${known} is now on a branch. Leave it alone.`);
    if (reviewer.commit === change.head && head(known) === change.head) return known;
    await stopJobs(known);
    requireCheckout(change.repo, known);
    resetTo(known, "HEAD");
    detach(change.repo, known, change.head);
    return known;
  }
  const own = given(run, change);
  const name = `${nameOf(run, change)}.risk${reviewer.tries > 1 ? reviewer.tries : ""}`; // One may still be running.
  const clean = own && !git(own, "status", "--porcelain", "--untracked-files=all");
  const dir = clean ? own : join(WORK, name);
  if (!clean && fs.existsSync(dir)) fail(`The checkout in ${dir} is already in use. Leave it alone.`);
  detach(change.repo, dir, change.head);
  return dir;
}

/** Where the repository of a checkout is. It does not always have a main checkout, or a folder that is named ".git". */
const repositoryOf = (dir) =>
  fs.realpathSync.native(nativePath(git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir")));

/**
 * The checkouts in a folder whose repository is somewhere else, the innermost first, also one that an agent made itself.
 * A repository that is in the folder as a whole, such as test data or a package, is a file that Git ignores.
 */
function checkoutsIn(folder, dir = folder) {
  const below = entries(dir, { withFileTypes: true }).filter(
    (entry) => entry.isDirectory() && ![".git", "node_modules"].includes(entry.name),
  );
  const found = below.flatMap(({ name }) => checkoutsIn(folder, join(dir, name)));
  const elsewhere = fs.existsSync(join(dir, ".git")) && !within(folder, repositoryOf(dir));
  return elsewhere ? [...found, dir] : found;
}

/** Why a checkout cannot be removed, or null. What Git ignores in it does not count. */
function kept(dir, scratch) {
  const admin = nativePath(git(dir, "rev-parse", "--absolute-git-dir"));
  if (fs.lstatSync(join(admin, "locked"), { throwIfNoEntry: false })) return "is locked";
  if (scratch) return null;
  const files = tryGit(dir, "status", "--porcelain", "--untracked-files=normal");
  if (files.code || files.err) return `cannot be read completely (${files.err.split("\n")[0]})`;
  if (files.out) return "has files that were not committed";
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
  const others = [`--exclude=${branch}`, "--branches", "--tags", "--remotes"];
  const lost = tryGit(repo, "rev-list", "-1", `refs/heads/${branch}`, "--not", head, ...others);
  if (!lost.code && !lost.out) tryGit(repo, "branch", "--force", branch, head);
}

// Only retry a checkout that is still the same directory. T3 can recreate it at the same name.
const identity = (dir) => {
  const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isDirectory() || !samePath(dir, fs.realpathSync.native(dir)))
    fail(`${dir} is no longer the original folder.`);
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
};

// A folder name can outlive its checkout. Check Git's records and the pointer on disk before touching it.
function checkOwner(run, change, { dir, thread, branch, scratch }, found) {
  const repos = new Set([thread ? run.root : change.repo]);
  if (branch) repos.add(change.repo);
  const target = scratch ? change.reviewers.find(({ slot }) => slot === "risk")?.dir : change.dir;
  for (const repo of repos) {
    const known = worktrees(repo);
    const expected = samePath(repo, change.repo) && target && within(dir, target) ? target : null;
    const places = expected ? [expected] : thread ? found : [dir];
    const original = known.slice(1).find((tree) => places.some((path) => samePath(tree.dir, path)));
    if (!original) fail(`The checkout of ${repo} is no longer there.`);
    requireCheckout(repo, original.dir, known);
    const allowed = scratch ? [] : [branch, change.branch].filter(Boolean).map((name) => "refs/heads/" + name);
    if (expected && original.branch && !allowed.includes(original.branch))
      fail(`The checkout in ${expected} is now on a different branch.`);
  }
}

/** An agent can still hold a directory open as its turn ends. Never carry a decision to delete across a wait. */
async function clear(run, change, entry) {
  const { dir: folder, branch, scratch, thread } = entry;
  const leads = ({ lead, leadDir }) => lead === thread || (leadDir && within(folder, leadDir));
  let original, seen;
  const waits = [100, 300, 700, 1200];
  for (;;) {
    try {
      if (openRuns(run.root).some(leads)) return "a chat in it leads a run";
      const current = identity(folder);
      if (!current) return null;
      original ??= current;
      if (current !== original) return "it is no longer the original folder";
      const found = checkoutsIn(folder);
      if (!found.length) return "it no longer contains the expected checkout";
      if (!seen) {
        checkOwner(run, change, entry, found);
        seen = new Map(found.map((dir) => [dir, identity(dir)]));
      }
      if (found.length !== seen.size || found.some((dir) => seen.get(dir) !== identity(dir)))
        return "it is no longer the original checkout";
      for (const dir of found) await stopJobs(dir);
      if (openRuns(run.root).some(leads)) return "a chat in it leads a run";
      for (const dir of found) {
        if (seen.get(dir) !== identity(dir)) return "it is no longer the original checkout";
        const why = kept(dir, scratch);
        if (why) return `${relative(folder, dir) || "it"} ${why}`;
      }
      for (const dir of found) {
        discard(repositoryOf(dir), dir, aside(folder));
        if (fs.lstatSync(dir, { throwIfNoEntry: false })) break; // A parent must never take a busy child with it.
        seen.delete(dir);
      }
      if (!seen.size) {
        if (branch) catchUp(change, branch);
        return null;
      }
      if (!waits.length) return "it could not be removed";
    } catch (error) {
      if (!waits.length || !["EBUSY", "ENOTEMPTY", "EPERM", "EACCES"].includes(error.code)) throw error;
    }
    await sleep(waits.shift());
  }
}

/** Removes the folders that were made for the agents of a landed change. Returns what stays, with the reason. */
export async function vacate(run, change) {
  const folders = change.folders ?? [];
  const stays = [];
  for (const entry of folders) {
    const why = await clear(run, change, entry).catch(
      ({ message }) => `it cannot be read completely (${message.replaceAll("\n", " ")})`,
    );
    if (why) stays.push(`${entry.dir}, because ${why}`);
  }
  sweep(folders.map(({ dir }) => dirname(dir)));
  return stays;
}
