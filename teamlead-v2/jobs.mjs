// Runs setup, checks, hooks, pushes and merges in a detached process. An agent's tool timeout can end the command that is
// waiting, never the job, and running the same command again picks the job up where it is.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, move } from "./cleanup.mjs";
import { invocation } from "./shell.mjs";
import { setupFor } from "./config.mjs";
import { cleanEnv, detach, dirty, exclude, git, head, resetTo, treeOf, tryGit } from "./git.mjs";
import {
  alive,
  aside,
  ASIDE,
  atomic,
  CACHE,
  entries,
  fail,
  hash,
  loadRun,
  locked,
  now,
  quote,
  read,
  sleep,
} from "./store.mjs";

const jobs = join(CACHE, "jobs");
const queue = join(CACHE, "queue");
const file = (key) => join(jobs, key + ".json");
const load = (key) => JSON.parse(read(file(key)) ?? "null");
const save = (job) => atomic(file(job.key), JSON.stringify(job, null, 1) + "\n");
// One command waits this long in total. Several jobs in a row share it, so a command always answers in time.
const deadline = Date.now() + Number(process.env.TEAMLEAD_WAIT || 90) * 1000;
const running = (job) => job?.status === "running" && alive(job.pid, Date.parse(job.at));

const landings = join(CACHE, "landing");
/** The one checkout of a repository in which everything is checked that lands. No agent works there. */
export const landingFolder = (repo) => join(landings, hash(repo).slice(0, 16));

/** Files that Git ignores can decide a check, so what passed in one checkout says nothing about another one. */
const checkKey = (dir, { repo, saved, check }, commit) =>
  hash(["check", dir, treeOf(repo, commit), saved.setup ?? "", check].join("\0")).slice(0, 32);

/**
 * Checks one exact tree once in a checkout.
 * A failure is reported to one caller and then runs again when asked for again.
 */
export function checkTree(dir, commit, settings, options) {
  const { repo: main, check: command, slots, minutes } = settings;
  return run(
    { kind: "check", key: checkKey(dir, settings, commit), dir, command, main, slots, minutes },
    settings.run,
    options,
  );
}

/** What is already known of a job: passed, failed, running or null. */
function known(key) {
  const job = load(key);
  return job?.exit === null || (job?.status === "running" && !running(job)) ? null : job;
}

/** What is already known about a tree in the landing checkout. */
export const knownCheck = (commit, settings) => known(checkKey(landingFolder(settings.repo), settings, commit));

/** How a checkout of a commit is prepared, or null. Every version of the files that decide it needs its own run. */
function preparation(dir, settings, commit) {
  const command = setupFor(settings, commit);
  if (!command) return null;
  const SUBMODULE = /^160000 /;
  const decides = (line) => {
    const path = line.slice(line.indexOf("\t") + 1);
    return SUBMODULE.test(line) || MANIFEST.test(basename(path)) || command.includes(path); // It can be a script.
  };
  const files = git(settings.repo, "ls-tree", "-r", "-z", commit).split("\0").filter(Boolean).filter(decides);
  return { command, key: hash(["setup", dir, command, ...files].join("\0")).slice(0, 32) };
}

/** Whether preparing a checkout of this commit is known to fail. The checkout itself may not exist yet. */
export function setupFails(dir, settings, commit) {
  const needed = preparation(dir, settings, commit);
  return needed !== null && known(needed.key)?.status === "failed";
}

/** A note in the worktree's own Git folder, so it disappears with the worktree. */
const marker = (dir, name) => join(git(dir, "rev-parse", "--absolute-git-dir"), `teamlead-${name}`);

/**
 * What last happened in the landing checkout of a commit: "new" when nothing ran there yet, or the kind of job that
 * passed. Null when it is at another commit, or when something runs there, failed or was cut off.
 */
export function landingState(settings, commit) {
  const dir = landingFolder(settings.repo);
  // Without this file Git would take a repository further up for the checkout.
  if (!fs.existsSync(join(dir, ".git")) || tryGit(dir, "rev-parse", "HEAD").out !== commit) return null;
  const setup = read(marker(dir, "setup"));
  return setup === null || setup === preparation(dir, settings, commit)?.key ? read(marker(dir, "state")) : null;
}

/** Makes the landing checkout of a repository anew. */
export function renew(repo, commit) {
  const dir = landingFolder(repo);
  if (fs.existsSync(dir)) {
    try {
      move(dir, aside(dir));
    } catch (error) {
      fail(`Cannot move the landing checkout ${dir}. Close any program using it and run this again. ${error.message}`);
    }
  }
  detach(repo, dir, commit);
  atomic(marker(dir, "state"), "new");
}

/** What was moved aside in a folder. */
const leftovers = (place) => entries(place).flatMap((name) => (ASIDE.test(name) ? [join(place, name)] : []));

/** Removes a worktree of a repository. Its files are only moved to a place where sweep deletes them. */
export function discard(repo, dir, place) {
  move(dir, place);
  tryGit(repo, "worktree", "remove", "--force", dir);
}

/** Deletes in the background what was moved aside in these places. A large worktree takes a minute. */
export function sweep(places) {
  const paths = [...new Set(places)].flatMap(leftovers);
  if (!paths.length) return;
  const script = fileURLToPath(new URL("cleanup.mjs", import.meta.url));
  try {
    spawn(process.execPath, [script, ...paths], {
      detached: true,
      stdio: "ignore",
      cwd: dirname(script),
      windowsHide: true,
    })
      .on("error", () => {})
      .unref();
  } catch {
    // Best effort. A later sweep can try again.
  }
}

/** Installs what a checkout needs, and again only when that changes. Returns null when nothing is needed. */
export async function prepare(dir, settings) {
  const needed = preparation(dir, settings, head(dir));
  if (!needed || read(marker(dir, "setup")) === needed.key) return null;
  return run({ kind: "setup", ...needed, dir, main: settings.repo, minutes: settings.minutes }, settings.run);
}

/**
 * Setup often links installed packages from the main checkout. A rule like "node_modules/" does not cover a link,
 * so Git would commit it, and landing that commit would replace the owner's own folder with the link.
 */
function ignoreLinks(dir, main) {
  const links = new Set();
  for (const name of git(dir, "ls-files", "-z", "--others", "--exclude-standard").split("\0").filter(Boolean)) {
    // Git can list the files below a Windows junction instead of listing the link itself.
    let part = "";
    for (const component of name.split("/")) {
      part = part ? `${part}/${component}` : component;
      if (links.has(part)) break;
      const path = join(dir, part);
      if (!fs.lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
      links.add(part);
      const target = relative(main, resolve(dirname(path), fs.readlinkSync(path)));
      if (!isAbsolute(target) && target !== ".." && !target.startsWith(".." + sep)) exclude(dir, `/${part}`);
      break;
    }
  }
}
const MANIFEST =
  /^(\.gitignore|package(-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|requirements.*\.txt|pyproject\.toml|uv\.lock|poetry\.lock|Cargo\.lock|go\.sum|Gemfile\.lock)$/;

/**
 * Starts or joins a job and waits for a while. The returned status is passed, failed or running.
 * That a check passed is used again unless `again` is set. Any failure runs again up to `retry` times, or else once it
 * was reported. What came of a hook counts for one push, and what publishes something always begins anew.
 */
async function run(job, scope, { retry, again } = {}) {
  // Do not hold the lock while waiting for another runner. It needs the same lock to start and to finish.
  for (;;) {
    const outdated = await locked(join(jobs, ".lock"), async () => {
      // Stop records the phase before taking this same lock to find jobs. A launch either sees the stop
      // here or has published its PID by the time stop looks, even after a long checkout or setup.
      if (scope && loadRun(scope.root, scope.id).phase === "stopped") fail("The owner stopped this run.");
      const seen = load(job.key);
      const repeat = again || (retry ? seen?.failures < retry : seen?.reported);
      if (running(seen)) return;
      if (seen?.status === "passed" && (job.kind === "check" ? !again : job.kind === "hook" && !seen.reported)) return;
      if (seen?.status === "failed" && job.kind !== "send" && !repeat) return;
      if (job.kind !== "send") {
        const old = cancellable(job.dir);
        if (old) return old;
      }
      await start(job, seen);
    });
    if (!outdated) break;
    await cancel(outdated);
  }
  const last = await follow(job.key);
  if (last.status === "running" || last.reported) return last;
  await locked(join(jobs, ".lock"), () => {
    const latest = load(job.key);
    if (latest.number === last.number) save({ ...latest, reported: true }); // Another command can have begun it again.
  });
  return last;
}

/** Waits for a job as long as this command may take, and returns what is known of it then. */
async function follow(key) {
  const began = Date.now();
  for (let announced = false; ; await sleep(200)) {
    let job = load(key);
    if (job.status === "running" && !running(job)) job = await locked(join(jobs, ".lock"), () => stopped(key));
    if (job.status !== "running" || Date.now() >= deadline) return job;
    if (!announced && Date.now() - began > 2000) {
      console.log(
        `${named(job)}: ${progress(job)}. If this is cut off, run the same command again. The job keeps going.`,
      );
      announced = true;
    }
  }
}

/** The one branch that a push is about. Git can be set to send tags along, and nobody agreed to those. */
const pushed = ({ remote }, commit, branch) =>
  `--no-follow-tags ${quote(remote)} ${quote(`${commit}:refs/heads/${branch}`)}`;

/**
 * The pre-push hook of a project for a commit, started by a push that changes nothing. It can run a whole test suite, so
 * it has its say before anything is on its way.
 */
function hook(commit, branch, settings) {
  const { repo: main, to, minutes } = settings;
  const dir = landingFolder(main);
  const command = `git push --quiet --dry-run ${pushed(settings, commit, branch)}`;
  const key = hash(["hook", dir, to, command].join("\0")).slice(0, 32);
  return { kind: "hook", key, what: `The pre-push hook of ${main}`, dir, command, main, minutes };
}
export const knownHook = (...place) => known(hook(...place).key);
export const runHook = (commit, branch, settings) => run(hook(commit, branch, settings), settings.run);

/**
 * Runs a command that publishes something. Without a job nobody could tell what became of it after the command that
 * waits was cut off.
 */
function send(what, command, { repo: main, to, minutes }) {
  const key = hash(["send", main, to, command].join("\0")).slice(0, 32);
  return run({ kind: "send", key, what, dir: main, command, main, minutes });
}

/** Pushes a commit that its hook let through to a branch. With `expected` only if the branch is still at that commit. */
export function push(commit, branch, settings, expected) {
  const lease = expected ? [quote(`--force-with-lease=refs/heads/${branch}:${expected}`)] : [];
  const command = ["git push --quiet --no-verify", ...lease, pushed(settings, commit, branch)].join(" ");
  return send(`A push from ${settings.repo}`, command, settings);
}

/** Opens a pull request for a branch that was pushed. Its text goes in a file, so that the command is one line. */
export function openPull(branch, { title, body }, settings) {
  const path = join(jobs, `${hash(body).slice(0, 32)}.md`);
  atomic(path, body);
  const place = ["--repo", settings.github, "--head", branch, "--base", settings.base];
  const command = ["gh pr create", ...[...place, "--title", title, "--body-file", path].map(quote)].join(" ");
  return send(`A new pull request in ${settings.github}`, command, settings);
}

/** Lets GitHub merge a pull request that is still at this commit. */
export function mergePull(url, commit, method, settings) {
  const command = `gh pr merge ${quote(url)} --match-head-commit ${commit} ${method}`;
  return send(`The merge of ${url}`, command, settings);
}

/** Closes a pull request and says why on it. */
export function closePull(url, why, settings) {
  return send(`The closing of ${url}`, `gh pr close ${quote(url)} --comment ${quote(why)}`, settings);
}

/** What is being published from a repository now, if anything. */
export const sent = (repo) => find((job) => job.kind === "send" && job.main === repo);

/** What is still being published from a repository after this command has waited for it, or null. */
export async function sending(repo) {
  const job = sent(repo);
  const last = job && (await follow(job.key));
  return last?.status === "running" ? last : null;
}

/** What a job is called, also where its time is kept: the command of a hook is different for every commit. */
const named = (job) => job.what ?? job.command;

/** What a job that has not ended is doing. */
export function progress({ started, slots, usual }) {
  if (!started) return slots ? `waiting for its turn, because this machine runs ${slots} at a time` : "starting";
  return `running since ${duration(Math.round((Date.now() - Date.parse(started)) / 1000))}${usual ? `, usually about ${duration(usual)}` : ""}`;
}

/** Records a job whose process is gone. Looks again under the lock, because it may have finished a moment ago. */
function stopped(key) {
  const job = load(key);
  if (job.status !== "running" || running(job)) return job;
  Object.assign(job, { status: "failed", exit: null, failures: 0 }); // It says nothing about what it looked at.
  fs.appendFileSync(job.log, "\nTeamLead: this process was stopped before it finished.\n");
  save(job);
  return job;
}

async function start(job, seen) {
  const number = (seen?.number ?? 0) + 1;
  const log = join(jobs, `${job.key}.${number}.log`);
  const usual = JSON.parse(read(join(jobs, "durations.json")) ?? "{}")[hash(named(job)).slice(0, 16)];
  const next = {
    ...job,
    status: "running",
    at: now(),
    number,
    log,
    usual,
    failures: seen?.status === "failed" ? seen.failures : 0,
    failedLog: seen?.log,
  };
  atomic(log, `$ ${job.command}\n`);
  const output = fs.openSync(log, "a");
  try {
    // Windows needs DETACHED_PROCESS here. Otherwise libuv kills the runner when the caller
    // exits. Its log descriptors are files, and every program it starts must hide its own console.
    const child = spawn(process.execPath, [fileURLToPath(new URL("tl.mjs", import.meta.url)), "run-job", job.key], {
      detached: true,
      stdio: ["ignore", output, output],
      cwd: jobs,
      windowsHide: true,
      // Only checks run as on a server. Where CI is set, many projects do not install their Git hooks, and hooks do less.
      env: cleanEnv({ ...(job.kind === "check" ? { CI: process.env.CI ?? "1" } : {}), TEAMLEAD_MAIN: job.main }),
    });
    await new Promise((done, reject) => child.once("spawn", done).once("error", reject));
    child.unref();
    save({ ...next, pid: child.pid });
  } catch (error) {
    fs.appendFileSync(log, `TeamLead cannot start the job runner. ${error.message}\n`);
    save({ ...next, status: "failed", exit: 127, failures: next.failures + 1 });
  } finally {
    fs.closeSync(output);
  }
}

/** The detached process itself. */
export async function runJob(key) {
  // The parent records this process before it releases the lock.
  const job = await locked(join(jobs, ".lock"), () => load(key));
  if (job?.pid !== process.pid) fail("This is an internal command.");
  let release,
    started,
    left,
    late = false,
    exit = null;
  try {
    if (job.kind === "check") release = await slot(job);
    if (!cancelled(job)) {
      // What passes in a checkout is noted there. Until then, and after it failed or was cut off, nobody can tell what is
      // in it.
      const state = job.dir === landingFolder(job.main) && marker(job.dir, "state");
      const setup = job.kind === "setup" && marker(job.dir, "setup");
      for (const note of [state, setup]) if (note) fs.rmSync(note, { force: true });
      if (state && !setup) resetTo(job.dir, "HEAD"); // Of what setup or a check changed, only ignored files stay.
      // An install would go through a link to the packages of the main checkout and can delete them there.
      const packages = join(job.dir, "node_modules");
      if (setup && fs.lstatSync(packages, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(packages);
      started = Date.now();
      save({ ...job, started: now() });
      ({ exit, late } = await execute(job));
      if (late) fs.appendFileSync(job.log, `\nTeamLead: stopped after ${job.minutes} minutes.\n`);
      if (job.kind === "check" && !cancelled(job)) left = dirty(job.dir).map((line) => line.slice(3));
      if (exit === 0 && !late && !cancelled(job)) {
        if (setup) {
          ignoreLinks(job.dir, job.main);
          atomic(setup, job.key);
        }
        if (state) atomic(state, job.kind);
      }
    }
  } catch (error) {
    fs.appendFileSync(job.log, `\nTeamLead: ${error.message}\n`);
    exit = 127;
  } finally {
    release?.();
  }
  const seconds = started && Math.round((Date.now() - started) / 1000);
  await locked(join(jobs, ".lock"), () => {
    if (cancelled(job)) {
      exit = null;
      fs.appendFileSync(job.log, "\nTeamLead: this process was stopped before it finished.\n");
    }
    const passed = exit === 0 && !late;
    save({
      ...job,
      status: passed ? "passed" : "failed",
      exit,
      late,
      left: exit === null ? undefined : left,
      seconds,
      failures: exit === null ? 0 : job.failures + (passed ? 0 : 1),
      flaky: passed && job.failures > 0,
      reported: exit === null,
    });
    if (!passed || job.kind === "send") return;
    const durations = join(jobs, "durations.json");
    atomic(
      durations,
      JSON.stringify({ ...JSON.parse(read(durations) ?? "{}"), [hash(named(job)).slice(0, 16)]: seconds }),
    );
  });
  await prune();
}

async function execute(job) {
  const env = { ...process.env };
  for (const name of ["T3CODE_THREAD_ID", "CURSOR_CONVERSATION_ID"]) delete env[name]; // Tests must not act as this agent.
  const [program, args] = invocation(job.command, env);
  if (cancelled(job)) return { exit: null, late: false };
  const windows = process.platform === "win32";
  const child = spawn(program, args, {
    cwd: job.dir,
    env,
    detached: !windows,
    windowsHide: true,
    // libuv omits CREATE_NO_WINDOW if any descriptor is inherited, even a log file.
    stdio: windows ? ["ignore", "pipe", "pipe"] : ["ignore", 1, 2],
  });
  if (windows) {
    child.stdout.pipe(process.stdout, { end: false });
    child.stderr.pipe(process.stderr, { end: false });
  }
  const stop = () => {
    if (!child.pid) return;
    try {
      if (windows) child.kill("SIGKILL");
      else process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") console.error(error.message);
    }
  };
  const terminate = () => {
    stop();
    process.exit(143);
  };
  process.once("SIGTERM", terminate);
  let late = false;
  const timer = setTimeout(() => ((late = true), stop()), job.minutes * 60_000);
  const poll =
    job.kind === "send"
      ? undefined
      : setInterval(() => {
          if (cancelled(job)) stop();
        }, 100);
  try {
    const exit = await new Promise((done) => {
      child.on("error", (error) => {
        if (!fs.existsSync(job.dir)) console.error(`TeamLead cannot find the working folder ${job.dir}.`);
        else console.error(`TeamLead cannot start ${program}. Check the installation and PATH. ${error.message}`);
        done(127);
      });
      // On Windows drain the last of the log before reporting the result.
      child.on(windows ? "close" : "exit", (code, signal) => done(code ?? signal));
    });
    return { exit, late };
  } finally {
    clearTimeout(timer);
    clearInterval(poll);
    process.off("SIGTERM", terminate);
    if (!windows && job.kind !== "send") stop(); // End watchers even when their parent already exited.
  }
}

/** The job that runs now and fits, if any. */
const find = (fits) =>
  entries(jobs)
    .filter((name) => /^[0-9a-f]{32}\.json$/.test(name))
    .map((name) => JSON.parse(read(join(jobs, name)) ?? "null"))
    .find((job) => job && fits(job) && running(job));
export const jobIn = (dir) => find((job) => job.dir === dir);

const cancellable = (dir) => find((job) => job.dir === dir && job.kind !== "send");
// Only the runner has a handle to its own command. A PID in an old job file can belong to somebody else by now.
const request = (job) => join(jobs, `${job.key}.${job.number}.${job.pid}.stop`);
const cancelled = (job) => job.kind !== "send" && fs.existsSync(request(job));

async function cancel(job) {
  atomic(request(job), "");
  for (let end = Date.now() + 10000; running(job); await sleep(50)) {
    const latest = load(job.key);
    if (latest?.number !== job.number || latest.status !== "running") break;
    if (Date.now() >= end) fail(`Still waiting for the job in ${job.dir} to stop. Run this again. Log: ${job.log}`);
  }
  fs.rmSync(request(job), { force: true });
}

/** Ends what runs in a folder, except what publishes: nobody could tell whether it arrived when it is cut off. */
export async function stopJobs(dir) {
  for (;;) {
    const job = await locked(join(jobs, ".lock"), () => cancellable(dir));
    if (!job) return;
    await cancel(job);
  }
}

/** Waits for a place in the machine-wide queue, first come first served. */
async function slot(job) {
  // Tickets are written one at a time and each is later than all before it, so nobody can slip in ahead of a check
  // that runs already.
  const ticket = await locked(join(queue, ".lock"), () => {
    const last = Math.max(0, ...entries(queue).map((name) => parseInt(name, 10) || 0));
    const name = `${Math.max(Date.now(), last + 1)}-${process.pid}`;
    atomic(join(queue, name), "");
    return name;
  });
  for (;;) {
    const ahead = fs.readdirSync(queue).filter((name) => {
      const [since, pid] = name.split("-").map(Number);
      if (!pid || name.includes(".")) return false;
      if (alive(pid, since)) return name < ticket;
      retire(name);
      return false;
    });
    if (cancelled(job) || ahead.length < job.slots) return () => retire(ticket);
    await sleep(300);
  }
}

/** A ticket that Windows still holds open counts for nothing once its process has ended. */
function retire(name) {
  try {
    fs.rmSync(join(queue, name), { force: true });
  } catch (error) {
    if (!["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
  }
}

/** Removes what nobody needs any more, here where nobody waits for it. */
async function prune() {
  const files = (folder, fits) =>
    entries(folder)
      .filter((name) => fits.test(name))
      .map((name) => join(folder, name));
  const unused = (path) =>
    Date.now() - (fs.lstatSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) > FORTNIGHT;
  for (const path of files(landings, /^[0-9a-f]{16}$/).filter(unused)) {
    try {
      await locked(
        path + ".lock",
        () => {
          if (unused(path) && !jobIn(path)) move(path, aside(path));
        },
        { wait: 0 },
      );
    } catch {
      // Still in use. The next job looks again.
    }
  }
  await cleanup([...files(jobs, /^[^.]/).filter(unused), ...leftovers(landings)]);
}
const FORTNIGHT = 14 * 86_400_000;

export const duration = (seconds) => (seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`);

/** What a command printed at its end, without the line that names it. */
export const said = (job) => tail(job.log).replace(/^\$ .*\n?/, "");

/** The end of a log, where test runners print what failed. Logs can be larger than memory, so only the end is read. */
export function tail(path, lines = 40) {
  const log = fs.openSync(path, "r");
  const size = fs.fstatSync(log).size;
  const end = Buffer.alloc(Math.min(size, 65_536));
  fs.readSync(log, end, 0, end.length, size - end.length);
  fs.closeSync(log);
  return end.toString().trimEnd().split("\n").slice(-lines).join("\n").slice(-4000);
}
