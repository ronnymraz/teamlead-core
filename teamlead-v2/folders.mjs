// Where the agents of a change work, and what becomes of these folders when it has landed.
import fs from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { detach, dirty, git, head, resetTo, tryGit } from "./git.mjs";
import { discard, stopJobs, sweep } from "./jobs.mjs";
import { aside, ASIDE, CACHE, entries, fail, mainCheckout, startedIn, thisThread, within } from "./store.mjs";

const WORK = join(CACHE, "work");
/**
 * Names the folders and the branch of one attempt at a change. Ids hold neither of the separators, so no two can be
 * the same.
 */
const nameOf = (run, { id, attempt }) => `${run.id}_${id}${attempt > 1 ? `.${attempt}` : ""}`;

/** The checkouts in which the lead and the workers are. */
const taken = (run) => [run.leadDir, ...run.changes.map((change) => change.dir)].filter(Boolean);

/**
 * The folder that T3 made for this agent, with the checkout in it where the agent was started and the original of that.
 * Null for the lead, and for an agent that sits in someone else's. T3 ends the folder's name with a hash. For a project
 * with several repositories it holds a checkout of each, placed like the originals.
 */
function home(run) {
  const here = run.lead !== thisThread() && startedIn && tryGit(startedIn, "rev-parse", "--show-toplevel").out;
  const folder = here && here.match(/^.*-[0-9a-f]{16}(-\d+)?(?=\/|$)/)?.[0];
  const main = folder && mainCheckout(here);
  const own = main && main !== here && main.endsWith(here.slice(folder.length)) && !taken(run).includes(here);
  return own ? { folder, here, main } : null;
}

/** The checkout of a repository that T3 made for this agent, or null. */
function given(run, repo) {
  const own = home(run);
  const dir = own && resolve(own.here, relative(own.main, repo));
  const free = dir && within(own.folder, dir) && !taken(run).includes(dir);
  return free && mainCheckout(dir) === repo ? dir : null;
}

/**
 * Remembers the folder that T3 made for an agent that got work, and the branch that it made in each repository, so that
 * they can be tidied up when the change has landed. Nothing that a reviewer leaves in it is worth keeping, unless there
 * was something before the review, as in a chat that the owner asked to do it.
 */
export function remember(run, change, reviews = false) {
  const own = home(run);
  if (!own || change.folders?.some(({ dir }) => dir === own.folder)) return;
  const branch = tryGit(own.here, "branch", "--show-current").out;
  const scratch = reviews && worktreesIn(own.folder).every((dir) => !kept(run, dir));
  (change.folders ??= []).push({ dir: own.folder, branch, scratch });
}

/** Uses the checkout T3 made for this worker, or makes one. */
export function checkout(run, change) {
  const { repo } = change;
  const own = given(run, repo);
  const name = nameOf(run, change);
  const branch = `teamlead/${name}`;
  const dir = own ?? join(WORK, name);
  const exists = tryGit(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).code === 0;
  const from = change.resume ?? change.base;
  if (!own && !fs.existsSync(dir))
    git(repo, "worktree", "add", "--quiet", ...(exists ? [dir, branch] : ["-b", branch, dir, from]));
  else if (git(dir, "branch", "--show-current") !== branch) {
    const edits = dirty(dir);
    if (edits.length) fail(`This checkout already has uncommitted files, so it cannot be used:\n${edits.join("\n")}`);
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
  if (known && reviewer.commit === change.head && head(known) === change.head) return known;
  const own = given(run, change.repo);
  const name = `${nameOf(run, change)}.risk${reviewer.tries > 1 ? reviewer.tries : ""}`; // One may still be running.
  const dir = known || (own && !dirty(own).length ? own : join(WORK, name));
  await stopJobs(dir);
  if (fs.existsSync(dir)) resetTo(dir, "HEAD");
  detach(change.repo, dir, change.head);
  return dir;
}

/** The folders that were made for the agents of a change, by T3 or by TeamLead itself, in all its attempts. */
const foldersOf = (run, change) => [
  ...(change.folders ?? []),
  ...entries(WORK)
    .filter((name) => name.split(".")[0] === nameOf(run, { id: change.id }) && !ASIDE.test(name))
    .map((name) => ({ dir: join(WORK, name), scratch: /\.risk\d*$/.test(name) })),
];

/** The folders in a folder. One that is gone or that nobody may read has none. */
function inside(dir) {
  try {
    const all = fs.readdirSync(dir, { withFileTypes: true });
    return all.filter((entry) => entry.isDirectory()).map((entry) => join(dir, entry.name));
  } catch {
    return [];
  }
}

/**
 * The worktrees in a folder, the innermost first, also one that an agent made itself. A repository that is in the folder
 * as a whole, such as test data or a package, is a file that Git ignores.
 */
function worktreesIn(folder, dir = folder) {
  const below = inside(dir).filter((path) => ![".git", "node_modules"].includes(basename(path)));
  const found = below.flatMap((path) => worktreesIn(folder, path));
  const main = fs.existsSync(join(dir, ".git")) && mainCheckout(dir);
  return main && !within(fs.realpathSync(folder), main) ? [...found, dir] : found;
}

/**
 * The places in a checkout where Git records only a commit of another repository, also those further in: submodules, and
 * repositories that were added like a file.
 */
const linksIn = (dir) =>
  tryGit(dir, "ls-files", "--stage", "-z")
    .out.split("\0")
    .filter((line) => line.startsWith("160000 "))
    .map((line) => join(dir, line.slice(line.indexOf("\t") + 1)))
    .flatMap((path) => (fs.existsSync(join(path, ".git")) ? [path, ...linksIn(path)] : [path]));

/** The Git folders of submodules. A name can have slashes in it, and a submodule can have some of its own. */
const modulesIn = (dir) =>
  inside(dir).flatMap((path) =>
    fs.existsSync(join(path, "HEAD")) ? [path, ...modulesIn(join(path, "modules"))] : modulesIn(path),
  );

/** Why a worktree of this run cannot be deleted, or null. What Git ignores in it does not count. */
function kept(run, dir, scratch) {
  const admin = tryGit(dir, "rev-parse", "--absolute-git-dir");
  if (admin.code) return "Git cannot read it";
  if (fs.existsSync(join(admin.out, "locked"))) return "it is locked";
  if (scratch) return null;
  const links = linksIn(dir);
  for (const path of [dir, ...links]) {
    // Git shows nothing of a submodule that is not set up, and the owner can have told it to leave out new files.
    const isSetUp = fs.existsSync(join(path, ".git"));
    const files = isSetUp
      ? tryGit(path, "status", "--porcelain", "--untracked-files=normal")
      : { out: entries(path).join() };
    if (files.code || files.err) return `Git could not look through it (${files.err.split("\n")[0]})`;
    if (files.out) return "it has files that were not committed";
  }
  const commits = tryGit(dir, "rev-list", "-1", "HEAD", "--not", "--branches", "--tags", "--remotes");
  if (commits.code || commits.out) return "it has commits that are on no branch";
  // The other repositories go with the worktree, also a submodule that is not set up any more. Everything in them that
  // is older than the run came from somewhere else, such as the commit of a tag that is on no branch. T3 adds its
  // snapshots of each turn.
  const own = [`--max-age=${Math.floor(Date.parse(run.createdAt) / 1000)}`, "--exclude=refs/t3/*", "--all"];
  const pushed = (store) => {
    const found = tryGit(dir, "--git-dir", store, "--work-tree", dir, "rev-list", "-1", ...own, "--not", "--remotes");
    return !found.code && !found.out;
  };
  const whole = links.map((path) => join(path, ".git")).filter((path) => fs.existsSync(join(path, "HEAD")));
  return [...whole, ...modulesIn(join(admin.out, "modules"))].every(pushed)
    ? null
    : "a repository in it has commits that are on no remote branch";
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

/** Removes the worktrees of a change that has landed. Returns those that stay, each with the reason. */
export async function vacate(run, change) {
  const inUse = taken({ ...run, changes: run.changes.filter((entry) => entry.state !== "landed") });
  const folders = foldersOf(run, change).filter(({ dir }) => !inUse.some((path) => within(dir, path)));
  const stays = [];
  for (const { dir: folder, branch, scratch } of folders) {
    // All of them are looked at before one is removed, because Git can have recorded one in another.
    const found = worktreesIn(folder).map((dir) => [dir, kept(run, dir, scratch)]);
    for (const [dir, why] of found) {
      if (stays.some(([path]) => within(dir, path))) continue;
      if (!why) {
        await stopJobs(dir);
        discard(mainCheckout(dir), dir, aside(folder));
      }
      if (fs.existsSync(dir)) stays.push([dir, why ?? "it could not be removed"]);
    }
    if (branch) catchUp(change, branch);
  }
  sweep(folders.map(({ dir }) => dirname(dir)));
  return stays.map(([dir, why]) => `${dir}, because ${why}`);
}
