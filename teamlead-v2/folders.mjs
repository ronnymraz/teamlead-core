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

/** The checkouts in which the lead and the workers of these changes are. */
const taken = (run, changes = run.changes) => [run.leadDir, ...changes.map((change) => change.dir)].filter(Boolean);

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
 * another name and stays. Nothing in a `scratch` folder is worth keeping.
 */
export function remember(run, change, scratch = false) {
  const here = home(run);
  const dir = here?.match(/^.*-[0-9a-f]{16}(-\d+)?(?=\/|$)/)?.[0];
  if (!dir || !mainCheckout(here)?.endsWith(here.slice(dir.length))) return;
  change.folders ??= [];
  if (!change.folders.some((folder) => folder.dir === dir)) change.folders.push({ dir, scratch });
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
    .map((name) => ({ dir: join(WORK, name), scratch: /\.risk\d*$/.test(name) })),
];

/** Every repository in a folder, the innermost first. Installed packages are left out, because nobody works there. */
function repositoriesIn(folder) {
  const found = tryRun("find", [folder, "-name", "node_modules", "-prune", "-o", "-name", ".git", "-print0", "-prune"]);
  if (found.code > 1) fail(`${folder} could not be searched, so it stays for now. ${found.err}`); // 1: a part of it.
  const inner = (a, b) => b.length - a.length;
  return found.out.split("\0").filter(Boolean).map(dirname).sort(inner);
}

const UNREADABLE = "Git cannot read it";
/** Why a repository cannot be deleted, or null. What Git ignores in it does not count. */
function kept(dir, { own, linked, scratch }) {
  if (!own) return UNREADABLE;
  if (fs.existsSync(join(own, "locked"))) return "it is locked";
  if (scratch) return null;
  // Spelled out, because the owner can have told Git to leave some of these out.
  const files = tryGit(dir, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none");
  if (files.code) return UNREADABLE;
  if (files.out) return "it has files that were not committed";
  // The commits of a worktree stay in its repository. Those of a clone or a submodule are only safe where it came from.
  const safe = ["--not", "--tags", "--remotes", ...(linked ? ["--branches"] : [])];
  const lost = tryGit(dir, "rev-list", "-1", linked ? "HEAD" : "--all", ...safe);
  return lost.code || lost.out ? `it has commits that ${linked ? "are on no branch" : "were not pushed"}` : null;
}

/** Removes the worktrees of a change that has landed. Returns a note about each one that stays. */
export async function vacate(run, change) {
  const { repo, head, t3Branch } = change;
  // T3 can know the worker by the branch that it made, and then makes the worktree again on that one.
  const behind = t3Branch && contains(repo, head, `refs/heads/${t3Branch}`);
  if (behind) tryGit(repo, "branch", "--force", t3Branch, head);
  const used = taken(
    run,
    run.changes.filter((other) => other.state !== "landed"),
  );
  const notes = [];
  for (const { dir: folder, scratch } of foldersOf(run, change)) {
    const stay = [...used];
    for (const dir of repositoriesIn(folder)) {
      if (stay.some((path) => path === dir || path.startsWith(dir + "/"))) continue;
      const places = tryGit(dir, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir");
      const [own, shared] = places.out.split("\n");
      const linked = own !== shared;
      const why = kept(dir, { own, linked, scratch });
      if (!fs.existsSync(dir)) continue; // Another go has just removed it.
      if (why) {
        stay.push(dir);
        notes.push(`${dir} stays, because ${why}.`);
      } else if (linked) {
        await stopJobs(dir);
        discard(shared, dir);
        if (fs.existsSync(dir)) notes.push(`${dir} could not be removed.`);
      }
    }
  }
  return notes;
}
