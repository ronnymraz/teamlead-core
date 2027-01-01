// Runs setup and check commands in a detached process. An agent's tool timeout can end the command that
// is waiting, never the job, and running the same command again picks the job up where it is.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setupFor } from "./config.mjs";
import { cleanEnv, dirty, exclude, git, head, treeOf } from "./git.mjs";
import { alive, atomic, CACHE, entries, fail, hash, locked, now, read, sleep } from "./store.mjs";

const jobs = join(CACHE, "jobs");
const queue = join(CACHE, "queue");
const file = (key) => join(jobs, key + ".json");
const load = (key) => JSON.parse(read(file(key)) ?? "null");
const save = (job) => atomic(file(job.key), JSON.stringify(job, null, 1) + "\n");
// One command waits this long in total. Several jobs in a row share it, so a command always answers in time.
const deadline = Date.now() + Number(process.env.TEAMLEAD_WAIT || 90) * 1000;
const running = (job) => job?.status === "running" && alive(job.pid, Date.parse(job.at));

/** The one checkout of a repository in which everything is checked that lands. No agent works there. */
export const landingFolder = (repo) => join(CACHE, "landing", hash(repo).slice(0, 16));

/** Files that Git ignores can decide a check, so what passed in one checkout says nothing about another one. */
const checkKey = (dir, { repo, saved, check }, commit) =>
  hash(["check", dir, treeOf(repo, commit), saved.setup ?? "", check].join("\0")).slice(0, 32);

/**
 * Checks one exact tree once in a checkout.
 * A failure is reported to one caller and then runs again when asked for again.
 */
export function checkTree(dir, commit, settings, options) {
  const { repo: main, check: command, slots, minutes } = settings;
  return run({ key: checkKey(dir, settings, commit), dir, command, main, queued: true, slots, minutes }, options);
}

/** What is already known about a tree in the landing checkout: passed, failed, running or null. */
export function knownCheck(commit, settings) {
  const job = load(checkKey(landingFolder(settings.repo), settings, commit));
  return job?.status === "running" && !running(job) ? null : job;
}

/** How a checkout of a commit is prepared, or null. Every version of what it installs needs its own run. */
function preparation(dir, settings, commit) {
  const command = setupFor(settings, commit);
  if (!command) return null;
  const SUBMODULE = /^160000 /;
  const installed = git(settings.repo, "ls-tree", "-r", "-z", commit)
    .split("\0")
    .filter((line) => SUBMODULE.test(line) || MANIFEST.test(basename(line.slice(line.indexOf("\t") + 1))));
  return { command, key: hash(["setup", dir, command, ...installed].join("\0")).slice(0, 32) };
}

/** Whether preparing a checkout of this commit is known to fail. The checkout itself may not exist yet. */
export function setupFails(dir, settings, commit) {
  const needed = preparation(dir, settings, commit);
  return needed !== null && load(needed.key)?.status === "failed";
}

/** A note in the worktree's own Git folder, so it disappears with the worktree. */
const marker = (dir, name) => join(git(dir, "rev-parse", "--absolute-git-dir"), `teamlead-${name}`);
/** Whether a job failed or was cut off in a checkout. It can have left anything there, also where Git does not look. */
export const unfinished = (dir) => fs.existsSync(marker(dir, "unfinished"));

/** Installs what a checkout needs, and again only when that changes. Returns null when nothing is needed. */
export async function prepare(dir, settings) {
  const { repo: main, minutes } = settings;
  const needed = preparation(dir, settings, head(dir));
  const done = marker(dir, "setup");
  if (!needed || read(done) === needed.key) return null;
  const job = await run({ ...needed, dir, main, minutes, always: true });
  if (job.status === "passed") {
    ignoreLinks(dir, main);
    atomic(done, needed.key);
  }
  return job;
}

/**
 * Setup often links installed packages from the main checkout. A rule like "node_modules/" does not cover a link,
 * so Git would commit it, and landing that commit would replace the owner's own folder with the link.
 */
function ignoreLinks(dir, main) {
  for (const name of git(dir, "ls-files", "-z", "--others", "--exclude-standard").split("\0").filter(Boolean)) {
    const path = join(dir, name);
    if (!fs.lstatSync(path).isSymbolicLink()) continue;
    if (resolve(dirname(path), fs.readlinkSync(path)).startsWith(main + "/")) exclude(dir, `/${name}`);
  }
}
const MANIFEST =
  /^(package(-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|requirements.*\.txt|pyproject\.toml|uv\.lock|poetry\.lock|Cargo\.lock|go\.sum|Gemfile\.lock)$/;

/**
 * Starts or joins a job and waits for a while. The returned status is passed, failed or running.
 * A known result is used again unless `again` is set. A failure also runs again up to `retry` times, or else once it
 * was reported.
 */
async function run(job, { retry, again } = {}) {
  await locked(join(jobs, ".lock"), async () => {
    const seen = load(job.key);
    const repeat = again || (retry ? seen?.failures < retry : seen?.reported);
    if (running(seen)) return;
    if (seen?.status === "passed" && !again && !(job.always && seen.reported)) return;
    if (seen?.status === "failed" && !repeat) return;
    await stopJobs(job.dir); // What runs there was asked for files or settings that are outdated now.
    start(job, seen);
  });
  const began = Date.now();
  for (let announced = false; ; await sleep(200)) {
    let current = load(job.key);
    if (current.status === "running" && !running(current))
      current = await locked(join(jobs, ".lock"), () => stopped(job.key));
    if (current.status !== "running") {
      if (!current.reported) save({ ...current, reported: true });
      return current;
    }
    if (Date.now() >= deadline) return current;
    if (!announced && (current.started || Date.now() - began > 2000)) {
      console.log(
        `${current.command}: ${progress(current)}. If this is cut off, run the same command again. The job keeps going.`,
      );
      announced = true;
    }
  }
}

/** What a job that has not ended is doing. */
export function progress({ started, slots, usual }) {
  if (!started) return `waiting for its turn, because this machine runs ${slots} at a time`;
  return `running since ${duration(Math.round((Date.now() - Date.parse(started)) / 1000))}${usual ? `, usually about ${duration(usual)}` : ""}`;
}

/** Records a job whose process is gone. Looks again under the lock, because it may have finished a moment ago. */
function stopped(key) {
  const job = load(key);
  if (job.status !== "running" || running(job)) return job;
  Object.assign(job, { status: "failed", exit: null });
  fs.appendFileSync(job.log, "\nTeamLead: this process was stopped before it finished.\n");
  save(job);
  return job;
}

function start(job, seen) {
  const number = (seen?.number ?? 0) + 1;
  const log = join(jobs, `${job.key}.${number}.log`);
  const usual = JSON.parse(read(join(jobs, "durations.json")) ?? "{}")[hash(job.command).slice(0, 16)];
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
  const child = spawn(process.execPath, [fileURLToPath(new URL("tl.mjs", import.meta.url)), "run-job", job.key], {
    detached: true,
    stdio: ["ignore", output, output],
    cwd: job.dir,
    env: cleanEnv({ CI: process.env.CI ?? "1", TEAMLEAD_MAIN: job.main }),
  });
  fs.closeSync(output);
  child.unref();
  save({ ...next, pid: child.pid });
}

/** The detached process itself. */
export async function runJob(key) {
  // The parent records this process before it releases the lock.
  const job = await locked(join(jobs, ".lock"), () => load(key));
  if (job?.pid !== process.pid) fail("This is an internal command.");
  const release = job.queued ? await slot(job.slots) : () => {};
  const note = marker(job.dir, "unfinished");
  atomic(note, "");
  const started = Date.now();
  save({ ...job, started: now() });
  const log = fs.openSync(job.log, "a");
  const env = { ...process.env };
  for (const name of ["T3CODE_THREAD_ID", "CURSOR_CONVERSATION_ID"]) delete env[name]; // Tests must not act as this agent.
  const child = spawn("sh", ["-c", job.command], { cwd: job.dir, env, detached: true, stdio: ["ignore", log, log] });
  const stop = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // It already ended.
    }
  };
  process.on("SIGTERM", () => {
    stop();
    process.exit(143);
  });
  let late = false;
  const timer = setTimeout(() => ((late = true), stop()), job.minutes * 60_000);
  const exit = await new Promise((done) => {
    child.on("error", () => done(127));
    child.on("exit", (code, signal) => done(code ?? signal));
  });
  clearTimeout(timer);
  stop(); // Servers and watchers the command left behind.
  release();
  if (late) fs.appendFileSync(job.log, `\nTeamLead: stopped after ${job.minutes} minutes.\n`);
  const seconds = Math.round((Date.now() - started) / 1000);
  const passed = exit === 0;
  const left = dirty(job.dir).map((line) => line.slice(3)); // A check starts in a clean checkout, so it changed these.
  if (passed) fs.rmSync(note, { force: true });
  await locked(join(jobs, ".lock"), () => {
    save({
      ...job,
      status: passed ? "passed" : "failed",
      exit,
      late,
      left,
      seconds,
      failures: job.failures + (passed ? 0 : 1),
      flaky: passed && job.failures > 0,
      reported: false,
    });
    if (!passed) return;
    const durations = join(jobs, "durations.json");
    atomic(
      durations,
      JSON.stringify({ ...JSON.parse(read(durations) ?? "{}"), [hash(job.command).slice(0, 16)]: seconds }),
    );
  });
  prune();
}

/** The job that runs in a folder now, if any. */
export const jobIn = (dir) =>
  entries(jobs)
    .filter((name) => /^[0-9a-f]{32}\.json$/.test(name))
    .map((name) => JSON.parse(read(join(jobs, name)) ?? "null"))
    .find((job) => job?.dir === dir && running(job));

/** Ends the jobs that run in a folder. */
export async function stopJobs(dir) {
  for (let job = jobIn(dir); job; job = jobIn(dir)) {
    process.kill(job.pid, "SIGTERM");
    for (let tries = 0; running(job) && tries < 100; tries++) await sleep(50);
  }
}

/** Waits for a place in the machine-wide queue, first come first served. */
async function slot(slots) {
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
      fs.rmSync(join(queue, name), { force: true });
      return false;
    });
    if (ahead.length < slots) return () => fs.rmSync(join(queue, ticket), { force: true });
    await sleep(300);
  }
}

function prune() {
  for (const name of fs.readdirSync(jobs)) {
    const path = join(jobs, name);
    const stat = fs.statSync(path, { throwIfNoEntry: false });
    if (stat?.isFile() && Date.now() - stat.mtimeMs > 14 * 86_400_000) fs.rmSync(path, { force: true });
  }
}

export const duration = (seconds) => (seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`);

/** The end of a log, where test runners print what failed. Logs can be larger than memory, so only the end is read. */
export function tail(path, lines = 40) {
  const log = fs.openSync(path, "r");
  const size = fs.fstatSync(log).size;
  const end = Buffer.alloc(Math.min(size, 65_536));
  fs.readSync(log, end, 0, end.length, size - end.length);
  fs.closeSync(log);
  return end.toString().trimEnd().split("\n").slice(-lines).join("\n").slice(-4000);
}
