// Where the agents of a change work, and what becomes of these folders when it has landed.
import fs from "node:fs";
import { dirname, join, relative } from "node:path";
import { detach, dirty, git, head, resetTo, tryGit } from "./git.mjs";
import { discard, stopJobs, sweep } from "./jobs.mjs";
import { aside, CACHE, entries, fail, openRuns, startedIn, thisThread, within } from "./store.mjs";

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
  const folder = launched && startedIn?.match(/^.*-[0-9a-f]{16}(-\d+)?(?=\/|$)/)?.[0];
  const taken = [run.leadDir, ...run.changes.map(({ dir }) => dir)].filter(Boolean);
  return folder && !taken.some((dir) => within(folder, dir)) ? folder : null;
}

/** The checkout of the change's repository that T3 made for this agent, or null. */
function given(run, change) {
  const folder = home(run, change);
  const known = folder ? git(change.repo, "worktree", "list", "--porcelain").match(/(?<=^worktree ).*$/gm) : [];
  return known.find((dir) => within(folder, dir)) ?? null;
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
  const place = given(run, change);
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
  const own = given(run, change);
  const name = `${nameOf(run, change)}.risk${reviewer.tries > 1 ? reviewer.tries : ""}`; // One may still be running.
  const dir = known || (own && !dirty(own).length ? own : join(WORK, name));
  await stopJobs(dir);
  if (fs.existsSync(dir)) resetTo(dir, "HEAD");
  detach(change.repo, dir, change.head);
  return dir;
}

/** Where the repository of a checkout is. It does not always have a main checkout, or a folder that is named ".git". */
const repositoryOf = (dir) => git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");

/**
 * The checkouts in a folder whose repository is somewhere else, the innermost first, also one that an agent made itself.
 * A repository that is in the folder as a whole, such as test data or a package, is a file that Git ignores.
 */
function checkoutsIn(folder, dir = folder) {
  const below = entries(dir, { withFileTypes: true }).filter(
    (entry) => entry.isDirectory() && ![".git", "node_modules"].includes(entry.name),
  );
  const found = below.flatMap(({ name }) => checkoutsIn(folder, join(dir, name)));
  const elsewhere = fs.existsSync(join(dir, ".git")) && !within(fs.realpathSync(folder), repositoryOf(dir));
  return elsewhere ? [...found, dir] : found;
}

/** Why a checkout cannot be removed, or null. What Git ignores in it does not count. */
function kept(dir, scratch) {
  const admin = git(dir, "rev-parse", "--absolute-git-dir");
  if (fs.existsSync(join(admin, "locked"))) return "is locked";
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

/** Removes a folder that was made for an agent of a landed change, as a whole or not at all. Says why it stays. */
async function clear(change, { dir: folder, branch, scratch }) {
  const found = checkoutsIn(folder);
  for (const dir of found) {
    const why = kept(dir, scratch);
    if (why) return `${relative(folder, dir) || "it"} ${why}`;
  }
  for (const dir of found) {
    await stopJobs(dir);
    discard(repositoryOf(dir), dir, aside(folder));
  }
  if (found.some((dir) => fs.existsSync(dir))) return "it could not be removed";
  if (branch) catchUp(change, branch);
  return null;
}

/** Removes the folders that were made for the agents of a landed change. Returns what stays, with the reason. */
export async function vacate(run, change) {
  const folders = change.folders ?? [];
  const runs = openRuns(run.root);
  const stays = [];
  for (const entry of folders) {
    // A reviewer that leads a run now sits in the folder of its worker.
    const leads = ({ lead, leadDir }) => lead === entry.thread || (leadDir && within(entry.dir, leadDir));
    const why = runs.some(leads)
      ? "a chat in it leads a run"
      : await clear(change, entry).catch(
          ({ message }) => `it cannot be read completely (${message.replaceAll("\n", " ")})`,
        );
    if (why) stays.push(`${entry.dir}, because ${why}`);
  }
  sweep(folders.map(({ dir }) => dirname(dir)));
  return stays;
}
