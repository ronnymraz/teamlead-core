// Where the agents of a change work, and what becomes of these folders when it has landed.
import fs from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { contains, detach, dirty, git, head, resetTo, tryGit, tryRun } from "./git.mjs";
import { discard, stopJobs } from "./jobs.mjs";
import { CACHE, entries, fail, mainCheckout, startedIn } from "./store.mjs";

const WORK = join(CACHE, "work");
/**
 * Names the folders and the branch of one attempt at a change. Ids hold neither of the separators, so no two can be
 * the same.
 */
const nameOf = (run, { id, attempt }) => `${run.id}_${id}${attempt > 1 ? `.${attempt}` : ""}`;

/** The checkouts in which the lead and the workers are. */
const taken = (run) => [run.leadDir, ...run.changes.map((change) => change.dir)].filter(Boolean);

/** The checkout in which T3 started this agent, or null when the agent sits in someone else's. */
function home(run) {
  const here = startedIn && tryGit(startedIn, "rev-parse", "--show-toplevel").out;
  return here && !taken(run).includes(here) && mainCheckout(here) !== here ? here : null;
}

/**
 * The checkout of a repository that T3 made for this agent, or null. T3 lays out the repositories of a project like the
 * originals, so the others are found from the one it started in.
 */
function given(run, repo) {
  const here = home(run);
  const main = here && mainCheckout(here);
  const dir = main && resolve(here, relative(main, repo));
  const free = dir && dir !== repo && !taken(run).includes(dir);
  return free && fs.existsSync(dir) && mainCheckout(dir) === repo ? dir : null;
}

/**
 * Remembers the folder that T3 made for this agent, so that it can be removed when the change has landed. Its name ends
 * with a hash, and for a project with several repositories it holds a checkout of each. What someone made by hand has
 * another name and stays. `of` is the folder that it is a copy of. Nothing in a `scratch` folder is worth keeping.
 */
export function remember(run, change, scratch = false) {
  const here = home(run);
  const dir = here?.match(/^.*-[0-9a-f]{16}(-\d+)?(?=\/|$)/)?.[0];
  const main = mainCheckout(here);
  const place = dir && here.slice(dir.length);
  if (!dir || !main?.endsWith(place) || change.folders?.some((folder) => folder.dir === dir)) return;
  (change.folders ??= []).push({ dir, of: main.slice(0, main.length - place.length), scratch });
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
  let t3Branch = null;
  if (!own && !fs.existsSync(dir))
    git(repo, "worktree", "add", "--quiet", ...(exists ? [dir, branch] : ["-b", branch, dir, from]));
  else if (git(dir, "branch", "--show-current") !== branch) {
    const edits = dirty(dir);
    if (edits.length) fail(`This checkout already has uncommitted files, so it cannot be used:\n${edits.join("\n")}`);
    t3Branch = git(dir, "branch", "--show-current") || null;
    git(dir, "switch", "--quiet", ...(exists ? [branch] : ["-c", branch, from]));
  }
  return { dir, branch, t3Branch };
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
    .filter((name) => name.split(".")[0] === nameOf(run, { id: change.id }))
    .map((name) => ({ dir: join(WORK, name), of: change.repo, scratch: /\.risk\d*$/.test(name) })),
];

/**
 * The worktrees in a folder, the innermost first, or null when it could not be searched. Each lies where its repository
 * lies in the project. What else is a repository, such as test data or a package, is a file that Git ignores.
 */
function worktreesIn({ dir: folder, of }) {
  const found = tryRun("find", [folder, "-name", "node_modules", "-prune", "-o", "-name", ".git", "-print0", "-prune"]);
  if (found.code > 1) return null; // With 1 it has only left out what nobody may read, or what is gone.
  return found.out
    .split("\0")
    .filter(Boolean)
    .map(dirname)
    .filter((dir) => mainCheckout(dir) === of + dir.slice(folder.length))
    .sort((a, b) => b.length - a.length);
}

/** Why a worktree cannot be deleted, or null. What Git ignores in it does not count. */
function kept(dir, scratch) {
  const own = tryGit(dir, "rev-parse", "--absolute-git-dir");
  if (own.code) return "Git cannot read it";
  if (fs.existsSync(join(own.out, "locked"))) return "it is locked";
  if (scratch) return null;
  // Spelled out, because the owner can have told Git to leave some of these out.
  const files = tryGit(dir, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none");
  if (files.code || files.out) return "it has files that were not committed";
  const commits = tryGit(dir, "rev-list", "-1", "HEAD", "--not", "--branches", "--tags", "--remotes");
  if (commits.code || commits.out) return "it has commits that are on no branch";
  if (!fs.existsSync(join(dir, ".gitmodules"))) return null;
  // The commits of a submodule go with the worktree, so they have to be where it came from.
  const pushed = "git rev-list -1 --all --not --tags --remotes";
  const modules = tryGit(dir, "submodule", "--quiet", "foreach", "--recursive", pushed);
  return modules.code || modules.out ? "a submodule in it has commits that were not pushed" : null;
}

/** Removes the worktrees of a change that has landed. Returns a note about each one that stays. */
export async function vacate(run, change) {
  const { repo, head, t3Branch } = change;
  // T3 can know the worker by the branch that it made, and then makes the worktree again on that one.
  const behind = t3Branch && contains(repo, head, `refs/heads/${t3Branch}`);
  if (behind) tryGit(repo, "branch", "--force", t3Branch, head);
  const landed = (entry) => entry.state === "landed";
  const stay = taken({ ...run, changes: run.changes.filter((entry) => !landed(entry)) });
  const notes = [];
  for (const folder of foldersOf(run, change)) {
    const worktrees = worktreesIn(folder);
    if (!worktrees) notes.push(`${folder.dir} stays, because it could not be searched.`);
    for (const dir of worktrees ?? []) {
      if (stay.some((path) => path === dir || path.startsWith(dir + "/"))) continue;
      const why = kept(dir, folder.scratch);
      if (!why) {
        await stopJobs(dir);
        discard(mainCheckout(dir), dir);
      }
      if (!fs.existsSync(dir)) continue;
      stay.push(dir);
      notes.push(why ? `${dir} stays, because ${why}.` : `${dir} could not be removed.`);
    }
  }
  return notes;
}
