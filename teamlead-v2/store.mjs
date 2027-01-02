// State on disk: one JSON file per run under <main checkout>/.teamlead/runs.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { homedir, uptime } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { describe, proposal, renew } from "./status.mjs";

export const VERSION = 3;
export const CACHE = process.env.TEAMLEAD_CACHE || join(homedir(), ".cache", "teamlead");
/** Where a folder is moved that is no longer needed. Deleting it takes a while, and nobody has to wait for that. */
export const aside = (dir) => `${dir}.teamlead-old-${Date.now()}`;
export const ASIDE = sep === "\\" ? /\.teamlead-old-\d{13}(?=[\\/]|$)/i : /\.teamlead-old-\d{13}(?=\/|$)/;
/** The folder that this command works in, or null when it was removed since. */
export function workingFolder() {
  try {
    const here = process.cwd();
    return ASIDE.test(here) ? null : here;
  } catch {
    return null;
  }
}
/** Where the agent ran this command. With -C the working folder becomes the project that holds the run. */
export const startedIn = workingFolder();

/** There from the first installation until `tl setup` has looked at the machine. */
export const UNCHECKED = join(homedir(), ".agents", "teamlead-v2-unchecked");

/** An expected failure. The CLI prints its message without a stack and exits 1. */
export class Problem extends Error {}
export function fail(message) {
  throw new Problem(message);
}
export const hash = (text) => createHash("sha256").update(text).digest("hex");
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export const now = () => new Date().toISOString();
/** Git Bash spells a drive /c/... in paths that arrive as data instead of command arguments. */
export const nativePath = (path) => (sep === "\\" ? path.replace(/^\/([a-z])(?:\/|$)/i, "$1:/") : path);
export const samePath = (a, b) => relative(nativePath(a), nativePath(b)) === "";
/** Whether a path is this folder or lies in it. A different drive gives an absolute relative path. */
export function within(folder, path) {
  const rest = relative(nativePath(folder), nativePath(path));
  return !isAbsolute(rest) && rest !== ".." && !rest.startsWith(".." + sep);
}
/** One word for a POSIX job or a Git Bash hook, also on Windows. */
export const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;

/** Interactive commands can be copied between agents with different shells. Both take single
 * quotes literally. For an apostrophe prefer double quotes when neither shell can expand the word. */
export const powershell = (text) => `'${text.replaceAll("'", "''")}'`;
export function argument(text) {
  if (sep !== "\\") return quote(text);
  if (text.includes("'") && !/["$`!]/.test(text)) return `"${text}"`;
  return process.env.MSYSTEM ? quote(text) : powershell(text);
}

export const commandIn = (dir) => `node ${argument(join(dir, "tl.mjs"))}`;
export const cli = commandIn(dirname(fileURLToPath(import.meta.url)));
/** A TeamLead command as the reader should type it. */
export const tl = (rest) => `${cli} ${rest}`;
/** The command that changes a setting. It names the repository, because a run can include several. */
export const tlConfig = (repo, rest) => tl(`-C ${argument(repo)} config ${rest}`);

/** This agent's T3 thread, or null. Cursor's shell does not carry it, so its own conversation id stands in. */
export function thisThread() {
  const { T3CODE_THREAD_ID, CURSOR_CONVERSATION_ID } = process.env;
  return T3CODE_THREAD_ID || (CURSOR_CONVERSATION_ID ? `cursor:${CURSOR_CONVERSATION_ID}` : null);
}

export function read(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// A Windows reader can briefly deny replacement. Retry only the atomic rename, never
// unlink the old file or expose an incomplete write, even on persistent failure.
export function replace(from, to) {
  for (let tries = 0; ; tries++) {
    try {
      return fs.renameSync(from, to);
    } catch (error) {
      const busy = error.code === "EBUSY" || (process.platform === "win32" && ["EACCES", "EPERM"].includes(error.code));
      if (!busy || tries === 100) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

export function atomic(file, text) {
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}`;
  try {
    fs.writeFileSync(temp, text, { flag: "wx", mode: 0o600, flush: true });
    replace(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** Whether a process recorded at a given time still runs. Process ids restart when the machine does. */
export function alive(pid, since) {
  if (since < Date.now() - uptime() * 1000 - 5000) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/** Runs fn while holding a lock directory. Waits for other holders and clears dead ones. */
export async function locked(lock, fn, { wait = 30_000, busy } = {}) {
  fs.mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  const marker = [process.pid, Date.now(), randomUUID()].join("@");
  const pending = fs.mkdtempSync(lock + "-");
  try {
    fs.writeFileSync(join(pending, marker), "");
    const end = Date.now() + wait;
    let denied = 0;
    for (;;) {
      try {
        if (take(pending, lock)) break;
        denied = 0;
      } catch (error) {
        // Windows can deny a rename while the previous directory is being closed. A real denial must surface.
        if (!["EPERM", "EACCES", "EBUSY", "ENOENT"].includes(error.code) || ++denied > 2 || Date.now() >= end)
          throw error;
      }
      if (Date.now() >= end) fail(busy ?? `Another TeamLead command holds ${lock}. Run this again.`);
      await sleep(20 + Math.random() * 40);
    }
  } finally {
    fs.rmSync(pending, { recursive: true, force: true });
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(join(lock, marker), { force: true });
    try {
      fs.rmdirSync(lock);
    } catch {
      // A waiting process already replaced the empty directory with its own.
    }
  }
}

// Publish the directory with its unique marker already inside. Windows cannot rename over even an empty
// directory. Only rmdir can safely clear one: it fails if a competitor has already published a new marker.
function take(pending, lock) {
  const info = fs.lstatSync(lock, { throwIfNoEntry: false });
  if (info) {
    if (!info.isDirectory()) fail(`Expected a lock directory at ${lock}.`);
    for (const holder of entries(lock)) {
      const [pid, since] = holder.split("@");
      if (!/^\d+@\d+@.+$/.test(holder)) fail(`Unknown lock entry in ${lock}: ${holder}`);
      if (alive(Number(pid), Number(since))) return false;
      fs.rmSync(join(lock, holder), { force: true });
    }
    try {
      fs.rmdirSync(lock);
    } catch (error) {
      if (contended(error, lock)) return false;
      if (error.code !== "ENOENT") throw error;
    }
  }
  try {
    fs.renameSync(pending, lock);
    return true;
  } catch (error) {
    if (contended(error, lock)) return false;
    throw error;
  }
}

// Access denied can also mean another process won the race. Only wait for a holder we can see.
const contended = (error, lock) =>
  ["ENOTEMPTY", "EEXIST"].includes(error.code) ||
  (["EPERM", "EACCES", "EBUSY", "ENOENT"].includes(error.code) && entries(lock).length > 0);

/** What is in a folder, or nothing when it does not exist. */
export function entries(dir, options) {
  try {
    return fs.readdirSync(dir, options);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return [];
    throw error;
  }
}

/**
 * The main checkout of the repository that contains cwd, or null outside one, for a bare repository and for a folder
 * that was removed.
 * Reads Git's own pointer files, so hooks never run Git in an unknown folder.
 */
export function mainCheckout(cwd) {
  if (!cwd || !fs.existsSync(nativePath(cwd))) return null;
  for (let dir = fs.realpathSync.native(nativePath(cwd)); ; dir = dirname(dir)) {
    const pointer = join(dir, ".git");
    const stat = fs.statSync(pointer, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return dir;
    if (stat?.isFile()) {
      const target = read(pointer)?.match(/^gitdir:\s*(.+?)\s*$/s)?.[1];
      if (!target) return null;
      const gitDir = resolve(dir, nativePath(target));
      const common = read(join(gitDir, "commondir"));
      const shared = resolve(gitDir, nativePath(common?.trim() ?? ""));
      if (!fs.existsSync(shared)) return null;
      if (samePath(shared, join(dirname(shared), ".git"))) return fs.realpathSync.native(dirname(shared));
      // A submodule's Git folder lies elsewhere and names its checkout. A bare repository has none.
      const config = ["config", "config.worktree"].map((name) => read(join(shared, name)) ?? "").join("\n");
      const checkout = config.match(/^\s*worktree\s*=\s*(.+)$/m)?.[1];
      const path = checkout && resolve(shared, nativePath(checkout.trim()));
      return path && fs.existsSync(path) ? fs.realpathSync.native(path) : null;
    }
    if (dirname(dir) === dir) return null;
  }
}

const RUN_ID = /^[a-z0-9][a-z0-9-]{0,60}$/;
const MAX_BYTES = 900_000; // The dashboard reads at most 1 MiB per file.

export const runsFolder = (root) => join(root, ".teamlead", "runs");

/** Locks under the runs folder must stay inside the project. */
export function projectLock(root, name, fn, options) {
  for (const part of [".teamlead", ".teamlead/runs"])
    if (fs.lstatSync(join(root, part), { throwIfNoEntry: false })?.isSymbolicLink())
      fail(`${join(root, part)} is a symbolic link. TeamLead only writes inside the project.`);
  return locked(join(runsFolder(root), name), fn, options);
}

/** Only one command at a time changes the runs of a project. */
const exclusively = (root, fn) => projectLock(root, ".lock", fn);

const RUN_FILE = /^(?!index\.json$)[a-z0-9][a-z0-9-]{0,60}\.json$/;
const row = ({ id, goal, lead, phase, label, createdAt, updatedAt }) => ({
  id,
  goal,
  lead,
  phase,
  label,
  createdAt,
  updatedAt,
});
const newestFirst = (rows) => rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

/** JSON from a file, or null when it is missing or damaged. */
function parsed(file) {
  try {
    return JSON.parse(read(file));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/**
 * One row per run, newest first. The files of the runs decide which ones exist, so deleting one gives a broken run up.
 * The list only saves reading each of them. A command that was killed may not have added its run to it.
 */
export function listRuns(root) {
  const dir = runsFolder(root);
  const list = parsed(join(dir, "index.json"));
  const known = new Map((Array.isArray(list) ? list : []).map((row) => [row.id + ".json", row]));
  const runs = entries(dir)
    .filter((name) => RUN_FILE.test(name))
    .map((name) => known.get(name) ?? parsed(join(dir, name)));
  return newestFirst(runs.filter((run) => run?.createdAt).map(row));
}

export function loadRun(root, id) {
  if (!RUN_ID.test(id)) fail(`"${id}" is not a run name.`);
  const file = join(runsFolder(root), id + ".json");
  const text = read(file);
  if (text === null) fail(`There is no run "${id}" in ${root}.`);
  const giveUp = `Tell the owner. If they give the run up, delete ${file}. Branches and commits stay.`;
  let run;
  try {
    run = JSON.parse(text);
  } catch (error) {
    fail(`Run ${id} cannot be read: ${error.message}. ${giveUp}`);
  }
  if (run.version !== VERSION)
    fail(`Run ${id} has state version ${run.version}. This TeamLead reads version ${VERSION}. ${giveUp}`);
  return run;
}

/** Runs in progress. One that cannot be read stops the thread that leads it, and nobody else. */
export const openRuns = (root) =>
  listRuns(root)
    .filter((row) => row.phase !== "done")
    .flatMap((row) => {
      try {
        return [loadRun(root, row.id)];
      } catch (error) {
        if (!(error instanceof Problem) || row.lead === thisThread()) throw error;
        return [];
      }
    })
    .filter((run) => run.phase !== "done"); // The list can be older than the run when a command was killed.

/** Loads a run, lets edit change it and saves it, all under the project's lock. */
export const update = (root, id, edit) =>
  exclusively(root, async () => {
    const run = loadRun(root, id);
    const before = structuredClone(proposal(run));
    const result = await edit(run);
    // Whoever changes what waits for the owner's OK, an answer to what it was before does not count for it.
    if (!isDeepStrictEqual(proposal(run), before)) renew(run);
    await save(root, run);
    return result;
  });

export const createRun = (root, run) =>
  exclusively(root, () => {
    if (openRuns(root).some((entry) => entry.lead === run.lead))
      fail("Another plan from this thread was saved a moment ago. Send the plan again to replace it.");
    if (read(join(runsFolder(root), run.id + ".json"))) fail(`Run ${run.id} already exists.`);
    return save(root, run);
  });

async function save(root, run) {
  const dir = runsFolder(root);
  run.updatedAt = now();
  describe(run);
  const text = JSON.stringify(run, null, 1) + "\n";
  if (Buffer.byteLength(text) > MAX_BYTES)
    fail(`Run ${run.id} is too large to save. Put the remaining changes in a new run.`);
  if (!fs.existsSync(join(dir, ".gitignore"))) atomic(join(dir, ".gitignore"), "*\n");
  const rows = newestFirst([...listRuns(root).filter(({ id }) => id !== run.id), row(run)]);
  // Chats in this project only check for a TeamLead role while this file exists. It is made first and removed last,
  // so a command that is killed in between never hides a run.
  const open = rows.filter((row) => row.phase !== "done").map((row) => row.id);
  if (open.length) atomic(join(dir, "active"), open.join("\n") + "\n");
  atomic(join(dir, run.id + ".json"), text);
  atomic(join(dir, "index.json"), JSON.stringify(rows, null, 1) + "\n");
  if (!open.length) fs.rmSync(join(dir, "active"), { force: true });
  // Runs in different projects have different state locks but can add a link to the same repository.
  for (const repo of Object.keys(run.places)) {
    if (projectsOf(repo).includes(root)) continue;
    await locked(links(repo) + ".lock", () => {
      const known = projectsOf(repo);
      if (!known.includes(root)) atomic(links(repo), [...known.slice(1), root].join("\n") + "\n");
    });
  }
}

/** Lists the other projects whose runs change a repository. */
const links = (repo) => join(CACHE, "projects", hash(repo).slice(0, 16));

/** The projects whose runs change a repository: itself first, then others that planned work in it. */
export const projectsOf = (repo) => [
  repo,
  ...(read(links(repo)) ?? "").split("\n").filter((root) => root && root !== repo && fs.existsSync(root)),
];
