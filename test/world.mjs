// A throwaway project with real Git repositories, real TeamLead commands and stand-ins for T3 and GitHub.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, parse, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { said, tail } from "../teamlead-v2/jobs.mjs";
import { execAsync, execFileSync, replace, shell, spawn, spawnSync, systemGit, WINDOWS } from "./tools.mjs";

export const TL = fileURLToPath(new URL("../teamlead-v2/tl.mjs", import.meta.url));
const here = fileURLToPath(new URL(".", import.meta.url));
const TEMP = fs.realpathSync.native(tmpdir());
/** Text as one word for a shell. */
export const quoted = (text) => `'${text.replaceAll("'", "'\\''")}'`;
/** A path as one word for a shell, in which Windows also takes "/". */
export const word = (path) => quoted(WINDOWS ? path.replaceAll("\\", "/") : path);
/**
 * A command that links a folder of the main checkout into the working folder. On Windows it makes a junction, for which
 * nobody needs special rights.
 */
export const linkFolder = (name) =>
  `node -e 'fs.rmSync(process.argv[1], { force: true }); fs.symlinkSync(path.join(process.env.TEAMLEAD_MAIN, process.argv[1]), process.argv[1], "junction")' ${name}`;

function temporaryFolder(prefix) {
  const dir = fs.mkdtempSync(join(TEMP, prefix));
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20 }));
  return dir;
}

/**
 * A folder with programs that start the stand-ins for gh and ssh, made once for all tests of a file. The stand-ins
 * themselves can be in a folder that a PATH cannot name, or may not be executable there. Where these programs do not
 * work either no test begins, because a shell would go on to the real ones.
 */
const standIns = () => (programs ??= buildPrograms());
let programs;
function buildPrograms() {
  assert.ok(!TEMP.includes(delimiter), `The tests cannot use ${TEMP}, because a PATH cannot name it.`);
  const dir = temporaryFolder("teamlead-bin-");
  const starts = { gh: process.execPath, ssh: shell() };
  if (WINDOWS) compile(dir, starts);
  else {
    const launch = (name, ...args) => {
      const script = `#!/bin/sh\nexec ${args.map(quoted).join(" ")} "$@"\n`;
      fs.writeFileSync(join(dir, name), script, { mode: 0o755 });
    };
    for (const [name, program] of Object.entries(starts)) launch(name, program, join(here, "bin", name));
    // Apple Git locates its helpers and templates from the executable path. A symlink loses that path.
    const git = systemGit(dir);
    if (git) launch("git", git);
  }
  const said = (name, ...args) => execFileSync(join(dir, WINDOWS ? `${name}.exe` : name), args, { encoding: "utf8" });
  assert.equal(said("gh", "--version").trim(), "gh version 2.0.0");
  assert.equal(said("ssh", "-G", "github-test").trim(), "hostname github.com");
  return dir;
}
/** Builds the programs for Windows with the compiler that is part of it. */
function compile(dir, starts) {
  const compiler = ["FrameworkArm64", "Framework64", "Framework"]
    .map((name) => join(process.env.SystemRoot, "Microsoft.NET", name, "v4.0.30319/csc.exe"))
    .find((path) => fs.existsSync(path));
  assert.ok(compiler, "The tests need csc.exe of the .NET Framework 4, which is a part of Windows.");
  const gh = join(dir, "gh.exe");
  execFileSync(compiler, ["/nologo", "/target:exe", `/out:${gh}`, join(here, "bin", "launch.cs")], { stdio: "pipe" });
  fs.copyFileSync(gh, join(dir, "ssh.exe"));
  for (const [name, program] of Object.entries(starts))
    fs.writeFileSync(join(dir, `${name}.txt`), `${program}\n${join(here, "bin", name)}\n`);
}

/** When a process began, or null when it has ended. A process id can belong to another program by now. */
function beginning(pid) {
  const [command, ...args] = WINDOWS
    ? ["powershell", "-NoProfile", "-Command", `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString("o")`]
    : ["ps", "-o", "lstart=", "-p", pid];
  const { stdout } = spawnSync(command, args, { env: { ...process.env, LC_ALL: "C" }, encoding: "utf8" });
  return stdout?.trim() ? Date.parse(stdout.trim()) : null;
}
const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** Ends a process on Windows and everything that it started. It can have ended by itself. */
const endTree = (pid) => execAsync("taskkill", ["/PID", pid, "/T", "/F"]).catch(() => {});

/**
 * A folder for one test, with an empty home folder in it, and the environment for every program that the test starts.
 * Nothing in there leads to the settings and accounts of whoever runs the tests, or to GitHub.
 */
export class Sandbox {
  constructor(options) {
    this.dir = fs.mkdtempSync(join(TEMP, "teamlead-test-"));
    try {
      this.setUp(options);
    } catch (error) {
      fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 20 }); // Nobody gets it, so nobody can close it.
      throw error;
    }
  }
  setUp() {
    this.home = join(this.dir, "home");
    this.processes = join(this.dir, "processes");
    this.forbidden = [];
    this.started = [];
    for (const dir of [this.home, this.processes]) fs.mkdirSync(dir);
    this.env = {
      ...(WINDOWS ? this.windows() : {}),
      PATH: [standIns(), process.env.PATH].join(delimiter),
      HOME: this.home,
      TMPDIR: this.dir,
      TEAMLEAD_CACHE: join(this.dir, "cache"),
      TEAMLEAD_WAIT: "120", // Long enough for a computer that does a lot besides. Only what hangs takes this long.
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_SSH_COMMAND: word(WINDOWS ? join(here, "bin", "ssh") : join(standIns(), "ssh")),
      GIT_ALLOW_PROTOCOL: "file:ssh", // Git reaches servers by itself through the others.
      GH_TOKEN: "none", // The real gh would look for one in the keychain.
      npm_config_offline: "true",
      npm_config_audit: "false",
      npm_config_update_notifier: "false", // It asks the registry for a newer npm, also when npm is offline.
      FAKE_GITHUB: join(this.dir, "github"),
      TEST_PROCESSES: this.processes,
      NODE_OPTIONS: `--require ${JSON.stringify(join(here, "enlist.cjs"))}`,
    };
    fs.writeFileSync(
      join(this.home, ".gitconfig"),
      "[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n",
    );
  }
  /**
   * What programs need on Windows, and where they look for a person's files there. Node fills in HOMEDRIVE, HOMEPATH,
   * USERPROFILE and TEMP from its own environment when they are missing.
   */
  windows() {
    const system = [
      ...["SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "OS", "ProgramData", "ProgramFiles"],
      ...["ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE"],
    ];
    const drive = parse(this.home).root.slice(0, 2);
    return {
      ...Object.fromEntries(system.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : []))),
      USERPROFILE: this.home,
      HOMEDRIVE: drive,
      HOMEPATH: this.home.slice(drive.length),
      APPDATA: join(this.home, "AppData", "Roaming"),
      LOCALAPPDATA: join(this.home, "AppData", "Local"),
      TEMP: this.dir,
      TMP: this.dir,
    };
  }
  /** Takes away the right to write in a folder, or to see what is in it at all, until the test ends. */
  forbid(dir, what) {
    if (!WINDOWS) return fs.chmodSync(dir, what === "writing" ? 0o500 : 0);
    this.forbidden.push(dir);
    const rights = what === "writing" ? "(WD,AD)" : "(RD,WD,AD)";
    execFileSync("icacls", [dir, "/deny", `*S-1-1-0:${rights}`], { stdio: "pipe" }); // Everyone, in every language.
  }
  /** Starts a program that is not Node in the background. Such a program does not note itself. */
  start(command, args, options) {
    const child = spawn(command, args, options);
    this.started.push(child);
    return child;
  }
  /** Stops the processes that were started for the test and still run, and waits until they have ended. */
  async stop() {
    fs.writeFileSync(join(this.processes, "closed"), ""); // From now on a new one ends by itself.
    const left = () =>
      fs.readdirSync(this.processes).filter((pid) => {
        if (!/^\d+$/.test(pid) || !alive(Number(pid))) return false;
        const note = join(this.processes, pid);
        const began = beginning(pid);
        // One that was killed leaves its note, and what has its process id now began later.
        return began !== null && began <= (fs.statSync(note, { throwIfNoEntry: false })?.mtimeMs ?? 0);
      });
    for (const child of this.started)
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const ended = once(child, "exit");
        if (WINDOWS) await endTree(child.pid);
        child.kill("SIGKILL");
        await ended;
      }
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      for (const pid of left())
        if (WINDOWS) await endTree(pid);
        else if (alive(Number(pid))) process.kill(Number(pid), signal); // A check takes what it started along.
      for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((done) => setTimeout(done, 50)))
        if (!left().length) return;
    }
    assert.fail(`The test left processes behind that do not end: ${left().join(", ")}`);
  }
  async close() {
    if (!fs.existsSync(this.dir)) return; // The test has done it already.
    await this.stop();
    const calls = join(this.processes, "connections");
    const tried = fs.existsSync(calls) ? fs.readFileSync(calls, "utf8") : "";
    if (WINDOWS) for (const dir of this.forbidden) spawnSync("icacls", [dir, "/remove:d", "*S-1-1-0"]);
    // One by one, because find can only go into an unreadable folder once it was changed.
    else spawnSync("find", [this.dir, "-type", "d", "!", "-perm", "-u+rwx", "-exec", "chmod", "u+rwx", "{}", ";"]);
    // Git or a shell that such a process had started can still write here for a moment.
    await fs.promises.rm(this.dir, { recursive: true, force: true, maxRetries: 20 });
    assert.equal(tried, "", "these programs wanted to connect to a server");
  }
}

/** A sandbox that is removed when the test ends. */
export function sandbox(t) {
  const made = new Sandbox();
  t.after(() => made.close());
  return made;
}

const AGENTS = {
  builder: "codex gpt-6.3-astra high",
  reviewer: "claudeAgent claude-opus-5-6 high, antigravity gemini-4-neon high",
  judge: "antigravity gemini-4-neon high, cursor grok-4.7 high",
};

// One pristine copy per test file for each kind of project. Only Git repositories go in here, never a test's home,
// cache, processes or GitHub state. cpSync gives every test its own files, including Git objects.
const originals = new Map();

export class World extends Sandbox {
  setUp({ files = {}, github = false, settings = {} } = {}) {
    super.setUp();
    this.root = join(this.dir, "app");
    this.requests = new Map();
    this.expectedFailures = new Set();
    this.tracked = [];
    this.prefix = "t3"; // People can set another one for the branches that T3 makes.
    if (Object.keys(files).length) this.createProject(files, github, settings);
    else {
      this.copyProject(github);
      this.applySettings(this.root, settings);
    }
    this.lead = this.agent("lead-thread", this.root);
  }
  copyProject(github) {
    const original = originals.get(github);
    if (original) {
      fs.cpSync(original, this.dir, { recursive: true });
      this.git("update-index", "--refresh"); // The index still has the original files' timestamps and inode numbers.
      return;
    }
    this.createProject({}, github);
    const dir = temporaryFolder("teamlead-original-");
    fs.cpSync(this.root, join(dir, "app"), { recursive: true });
    if (github) fs.cpSync(this.env.FAKE_GITHUB, join(dir, "github"), { recursive: true });
    originals.set(github, dir);
  }
  createProject(files, github, settings) {
    fs.mkdirSync(this.root);
    this.git("init", "-q", "-b", "main");
    this.write({
      "package.json": '{"name":"app"}\n',
      "check.sh": "test ! -e broken\n",
      "base.txt": "one\ntwo\nthree\nfour\nfive\n",
      ...files,
    });
    this.git("add", "-A");
    this.git("commit", "-qm", "Start");
    if (github) {
      const bare = join(this.env.FAKE_GITHUB, "acme", "app.git");
      // A bare clone would remember the absolute path of the first test's checkout as its origin.
      this.git("init", "-q", "--bare", "-b", "main", bare);
      this.git("remote", "add", "origin", "git@github.com:acme/app.git");
      this.git("push", "-qu", "origin", "main");
      this.git("fetch", "-q", "origin");
    }
    this.configure(this.root, settings);
  }
  git(...args) {
    return this.gitIn(this.root, ...args);
  }
  gitIn(cwd, ...args) {
    return execFileSync("git", args, {
      cwd,
      env: this.env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }
  /** Gives a repository the settings that the tests expect. */
  configure(dir, settings = {}) {
    this.applySettings(dir, { check: "sh check.sh", ...AGENTS, ...settings });
  }
  applySettings(dir, settings) {
    for (const [name, value] of Object.entries(settings)) this.gitIn(dir, "config", `teamlead.${name}`, value);
  }
  /**
   * Another repository, beside this one or at a path in it. A tracked one belongs to the T3 project, so T3 gives each
   * child a checkout.
   */
  secondRepository(name, { tracked } = {}) {
    const dir = join(this.dir, name);
    if (tracked) this.tracked.push(dir);
    fs.mkdirSync(dir);
    this.gitIn(dir, "init", "-q", "-b", "main");
    this.write({ "index.txt": "hello\n", "check.sh": "test -e index.txt\n" }, dir);
    this.gitIn(dir, "add", "-A");
    this.gitIn(dir, "commit", "-qm", "Start");
    this.configure(dir);
    return dir;
  }
  /** A commit by the owner on what is checked out in the main checkout. */
  commitAsOwner(files) {
    this.write(files);
    this.git("add", ...Object.keys(files));
    this.git("commit", "-qm", "Owner's own commit");
  }
  write(files, dir = this.root) {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(join(dir, name, ".."), { recursive: true });
      fs.writeFileSync(join(dir, name), text);
    }
  }
  agent(thread, cwd, env) {
    return new Agent(this, thread, cwd, env);
  }
  /** Commits to GitHub's main the way another person would. */
  pushAsSomeoneElse(files, message = "Someone else") {
    const dir = fs.mkdtempSync(join(this.dir, "other-"));
    this.gitIn(this.dir, "clone", "-q", "git@github.com:acme/app.git", dir);
    this.write(files, dir);
    this.gitIn(dir, "add", "-A");
    this.gitIn(dir, "commit", "-qm", message);
    this.gitIn(dir, "push", "-q", "origin", "main");
  }
  /** Merges a pull request the way the owner would, with the commit that TeamLead named. */
  mergePull(number, head = this.run().landings[number - 1].commit, how = "--merge") {
    const url = `https://github.com/acme/app/pull/${number}`;
    this.lead.exec("gh", ["pr", "merge", url, "--repo", "acme/app", how, "--match-head-commit", head]);
  }
  /** What GitHub's stand-in knows, and a way to change it. */
  github(edit) {
    const file = join(this.env.FAKE_GITHUB, "state.json");
    const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { pulls: [] };
    if (edit) {
      edit(state);
      fs.writeFileSync(`${file}.test`, JSON.stringify(state));
      replace(`${file}.test`, file); // In one step, because the stand-in can read it at any moment.
    }
    return state;
  }
  run(id) {
    const runs = JSON.parse(fs.readFileSync(join(this.root, ".teamlead/runs/index.json"), "utf8"));
    return JSON.parse(fs.readFileSync(join(this.root, ".teamlead/runs", `${id ?? runs[0].id}.json`), "utf8"));
  }
  change(id) {
    return this.run().changes.find((change) => change.id === id);
  }
  /** The file as the base branch has it after landing. */
  landed(file, branch = "main") {
    return this.git("show", `${branch}:${file}`);
  }
  /** Lets this shell script run before every push from the project. */
  beforePush(script) {
    this.write({ "pre-push": `#!/bin/sh\n${script}\n` }, join(this.root, ".git/hooks"));
    fs.chmodSync(join(this.root, ".git/hooks/pre-push"), 0o755);
  }
}

/** A world that is removed when the test ends. */
export function world(t, options) {
  const made = new World(options);
  t.after(() => made.close());
  return made;
}

/** Change what a command and its jobs see on disk without touching the installation. */
export function withFilesystem(w, script) {
  const file = join(w.dir, "filesystem.cjs");
  w.write({ "filesystem.cjs": 'const fs = require("node:fs");\n' + script }, w.dir);
  return { NODE_OPTIONS: `${w.env.NODE_OPTIONS} --require ${JSON.stringify(file)}` };
}

const TOOLS = [
  "delegate_task",
  "t3_thread_send",
  "task_cancel",
  "link_pull_request",
  "watch_pull_request",
  "pull_request_merge",
];

export class Agent {
  constructor(world, thread, cwd, env = {}) {
    Object.assign(this, { world, thread, cwd, env, children: {} });
  }
  /** What its shell looks like. */
  get shell() {
    return { ...this.world.env, ...(this.thread ? { T3CODE_THREAD_ID: this.thread } : {}), ...this.env };
  }
  async try(args, input = "") {
    const list = Array.isArray(args) ? args : args.split(" ");
    const child = execAsync(process.execPath, [TL, ...list], {
      cwd: this.cwd,
      env: this.shell,
      maxBuffer: 1e7,
    });
    child.child.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
    try {
      const { stdout } = await child;
      return { ok: true, out: stdout.trim() };
    } catch (error) {
      if (typeof error.code !== "number") throw error;
      assert.ok(!/at .*\.mjs:\d+/.test(error.stderr), `crashed: ${error.stderr}`);
      return { ok: false, out: error.stderr.trim() };
    }
  }
  async tl(args, input) {
    const result = await this.try(args, input);
    assert.ok(result.ok, `tl ${args} failed:\n${result.out}`);
    return result.out;
  }
  /** Follow an explicit request to repeat start or finish, once for setup and once for the check. */
  async throughChecks(args) {
    let out = await this.tl(args);
    for (const pending of [
      /^(Still running|The checkout is still being prepared)\./,
      /^The checks are not done yet:/,
    ]) {
      if (!pending.test(out.split("\n").at(-1)) || !out.endsWith("Run the same command again.")) continue;
      // TeamLead can make a worker checkout outside the directory where T3 launched it.
      let dir = this.dir;
      if (!dir) {
        const [run, id] = this.first[this.first.indexOf("start") + 1].split("/");
        dir = resolve(this.world.run(run).changes.find((change) => change.id === id).dir);
      }
      await until("the worker's job ends", () =>
        jobs(this.world).every((job) => job.dir !== dir || job.status !== "running"),
      );
      out = await this.tl(args);
    }
    return out;
  }
  /** For tests that need the landing result. Use tl("go") to observe a single invocation. */
  async goToResult({ out, fails, limit = 12, workers, sendTo, waitingForOK } = {}) {
    let sent = false;
    out ??= await this.tl("go");
    const earlier = [];
    for (let step = 0; ; step++) {
      const pending = landingWait(out, waitingForOK);
      const requested = calls(out);
      if (pending) {
        assert.ok(step < limit && landingWork(this.world, pending), out);
        assert.doesNotMatch(out, /^You build /m);
        if (/MAKE THESE CALLS|After the calls above, run/.test(out)) assert.ok(requested.length, out);
      }
      for (const call of requested) {
        if (workers && call.tool === "delegate_task") continue; // Delivered by launchAll below.
        if (sendTo && call.tool === "t3_thread_send") {
          assert.ok(!sent, out);
          assert.equal(call.input.threadId, sendTo.thread, out);
          await this.send(call);
          sent = true;
        } else if (pending) {
          // Linking has no side effect in the sandbox. Verify each link before following the instruction.
          assert.equal(call.tool, "link_pull_request", out);
          assert.ok(
            this.world.github().pulls.some((pull) => pull.url === call.input.url),
            out,
          );
        }
      }
      if (workers) Object.assign(workers, await launchAll(this, out));
      if (!pending) {
        if (sendTo) assert.ok(sent, out);
        return [...earlier, out].join("\n\n");
      }
      // Keep the calls and outcomes that the next go does not repeat.
      earlier.push(
        ...(out.match(/^(?:LANDED  |Closed |link_pull_request |t3_thread_send |delegate_task ).+$/gm) ?? []),
      );
      out = await afterLandingJob(this, fails);
    }
  }
  /** Start the requested workers even if go asks for them before landing ends. */
  async goAndLaunch({ waitingForOK } = {}) {
    const workers = {};
    await this.goToResult({ workers, waitingForOK });
    return workers;
  }
  exec(command, args, cwd = this.cwd) {
    return execFileSync(command === "sh" ? shell() : command, args, { cwd, env: this.shell, encoding: "utf8" });
  }
  async refuses(args, pattern, input) {
    const result = await this.try(args, input);
    assert.ok(!result.ok, `tl ${args} should have been refused, but said:\n${result.out}`);
    assert.match(result.out, pattern);
    return result.out;
  }
  /** T3 answers a repeated request id with what it already started, so one id must never mean two things. */
  once({ input }) {
    const { clientRequestId, ...rest } = input;
    const before = this.world.requests.get(clientRequestId);
    assert.ok(!before || before === JSON.stringify(rest), `request id ${clientRequestId} is used for two calls`);
    this.world.requests.set(clientRequestId, JSON.stringify(rest));
  }
  /** Does what T3 does with a delegate_task call, and returns the child after its first command. */
  async launch(call) {
    this.once(call);
    const { task, isolation, clientRequestId, target } = call.input;
    const thread = `thread:delegated-task:${clientRequestId}`;
    const id = createHash("sha256").update(clientRequestId).digest("hex");
    let cwd = this.cwd;
    let branch;
    if (isolation === "worktree") {
      const { tracked, root } = this.world;
      branch = `${this.world.prefix}/${id.slice(0, 8)}`;
      const add = (from, dir) => this.world.gitIn(from, "worktree", "add", "-q", "-b", branch, dir, "HEAD");
      // A project with several folders gets a checkout of each, placed like the originals.
      const places = tracked.map((repo) => relative(root, repo));
      const folder = `${branch.replaceAll("/", "-").slice(0, 23)}-${id.slice(-16)}`;
      cwd = join(this.world.dir, "t3", folder, places.some((place) => place.startsWith("..")) ? "app" : "");
      add(this.cwd, cwd);
      for (const place of places) add(join(root, place), join(cwd, place));
    }
    const shell = PROVIDERS[target.providerInstanceId];
    // Cursor does not tell its agents their thread, only its own name for the conversation.
    const child = shell.CURSOR_AGENT
      ? this.world.agent(null, cwd, { ...shell, CURSOR_CONVERSATION_ID: id })
      : this.world.agent(thread, cwd, shell);
    Object.assign(child, { target, branch, parent: this });
    child.first = command(task);
    this.children[thread] = child;
    child.brief = await child.throughChecks(child.first);
    return child;
  }
  /** Before a turn begins, T3 makes the checkouts again that were removed, here on the branch that it made for them. */
  wake() {
    const { root, tracked } = this.world;
    for (const place of ["", ...tracked.map((repo) => relative(root, repo))]) {
      const dir = join(this.cwd, place);
      if (!fs.existsSync(dir)) this.world.gitIn(join(root, place), "worktree", "add", "-q", dir, this.branch);
    }
  }
  /** Delivers a t3_thread_send call and returns the child after it ran the command in the message. */
  async send(call, family = this) {
    this.once(call);
    const child = family.children[call.input.threadId];
    assert.ok(child, `no child thread ${call.input.threadId}`);
    child.brief = await child.tl(command(call.input.message));
    return child;
  }
}

const PROVIDERS = {
  codex: { CODEX_THREAD_ID: "c" },
  claudeAgent: { CLAUDECODE: "1" },
  antigravity: { ANTIGRAVITY_AGENT: "1" },
  cursor: { CURSOR_AGENT: "1" },
};

/** The TeamLead command in a task or message, as arguments. */
function command(text) {
  const line =
    text.match(/Run node ['"].*?tl\.mjs['"] (.*?)(?: and (?:follow|continue)| again\.|$)/i)?.[1] ??
    assert.fail(`no command in: ${text}`);
  return words(line);
}
/** The words of a printed command, some of them in quotes. */
export const words = (text) =>
  text
    .match(/(?:"[^"]*"|'(?:[^']|'')*'|\\'|[^\s'"])+/g)
    .map((word) =>
      word.replace(
        /"([^"]*)"|'((?:[^']|'')*)'|\\(')/g,
        (_, double, single, quote) => double ?? single?.replaceAll("''", "'") ?? quote,
      ),
    );

/** The T3 calls in a command's output. */
export const calls = (out, tool) =>
  out.split("\n").flatMap((line) => {
    const name = TOOLS.find((entry) => line.startsWith(entry + " {"));
    return name && (!tool || tool === name) ? [{ tool: name, input: JSON.parse(line.slice(name.length + 1)) }] : [];
  });

export const change = (id, extra = {}) => ({
  id,
  title: `Change ${id}`,
  do: `Create the file ${id}.txt with one line of text in it.`,
  accept: [`${id}.txt exists`],
  ...extra,
});

export const approval = (extra = {}) => ({
  verdict: "approve",
  summary: "Works.",
  tried: ["main path: fine", "empty input: fine"],
  findings: [],
  notes: [],
  unchecked: [],
  ...extra,
});
export const finding = (extra = {}) => ({
  title: "Wrong text",
  where: "a.txt:1",
  impact: "every reader",
  steps: "cat a.txt",
  expected: "good",
  observed: "bad",
  rule: "text is good",
  ...extra,
});
export const block = (...findings) =>
  approval({ verdict: "block", summary: "Broken.", findings: findings.length ? findings : [finding()] });

/** Starts a run with these changes and returns the launched workers by change id. */
export async function begin(world, changes, plan = {}) {
  const proposal = await world.lead.tl("plan", { goal: "Improve the app", changes, ...plan });
  const out = await world.lead.tl(["approve", "yes, go"]);
  return { proposal, out, workers: await launchAll(world.lead, out) };
}

export async function launchAll(agent, out) {
  const workers = {};
  for (const call of calls(out, "delegate_task")) {
    const child = await agent.launch(call);
    workers[child.first[child.first.indexOf("start") + 1].split("/").at(-1)] = child;
  }
  return workers;
}

/** Writes files in the worker's checkout and commits them. */
export function commit(worker, files, message = "Work") {
  const dir = resolve(worker.brief.match(/WHERE YOU WORK\n {2}(.*)/)?.[1] ?? worker.cwd);
  worker.dir = dir;
  worker.world.write(files, dir);
  worker.world.gitIn(dir, "add", "-A");
  worker.world.gitIn(dir, "commit", "-qm", message);
  return worker.world.gitIn(dir, "rev-parse", "HEAD");
}

/** Runs finish and launches or messages whoever it names. */
export async function hand(worker, args = "finish") {
  const agents = [];
  const out = await worker.throughChecks(args);
  for (const call of calls(out))
    agents.push(call.tool === "delegate_task" ? await worker.launch(call) : await worker.send(call));
  return agents;
}

/** Takes a change that its worker has to "passed" with approving reviews. */
export async function pass(worker, files) {
  if (files) commit(worker, files);
  for (const reviewer of await hand(worker)) await submit(reviewer, approval());
  const last = await worker.tl("finish");
  assert.match(last, /is done/);
  return last;
}

/** Submits a verdict or ruling with the command that the brief printed. */
export async function submit(agent, answer) {
  const args = agent.first.map((word) => (word === "review" ? "verdict" : word === "judge" ? "ruling" : word));
  return agent.tl(args, answer);
}

/** Gives direction to the worker that has a change. */
export const direct = async (w, ...args) =>
  w.lead.send(calls(await w.lead.tl(["retry", ...args]), "t3_thread_send")[0]);

/** A judge's ruling that these findings have to be fixed. */
export const fixAll = (...ids) => ({
  rulings: ids.map((id) => ({ id, decision: "fix", reason: "seen", outcome: "it works" })),
});

/** The same agent with commands that answer after about a second, whatever is still running. */
export const hurried = (agent) => agent.world.agent(agent.thread, agent.cwd, { ...agent.env, TEAMLEAD_WAIT: "1" });

/** The checks and preparations that TeamLead has run on this world's machine. */
export function jobs(w) {
  const dir = join(w.env.TEAMLEAD_CACHE, "jobs");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => /^[0-9a-f]{32}\.json$/.test(name)) : [];
  const read = (name) => JSON.parse(fs.readFileSync(join(dir, name), "utf8"));
  return files.map(read).map((job) => ({ ...job, dir: resolve(job.dir) })); // Git writes paths with "/" on Windows.
}

/** Files for a check that waits while "hold" exists beside the project, so a test decides what happens during it. */
export const HELD = { "check.sh": 'while test -e "$TEAMLEAD_MAIN/../hold"; do sleep 0.1; done\ntest ! -e broken\n' };
export const hold = (w) => fs.writeFileSync(join(w.dir, "hold"), "");
export const free = (w) => fs.rmSync(join(w.dir, "hold"), { force: true });
/** Waits until a check runs, in this checkout if one is named. */
export const checking = (w, dir) =>
  until("a check runs", () =>
    jobs(w).some((job) => job.status === "running" && job.started && (!dir || job.dir === dir)),
  );

/** The work that go explicitly asks the lead to follow, including when it hands back calls first. */
export function landingWait(out, waitingForOK) {
  const pending = out.match(/\n(.+?)\.(?: Run| After the calls above, run) node .* go again to continue\.$/);
  if (waitingForOK) {
    // Only this change waits for approval. A second question or a different decision must stop the test.
    const questions = out
      .split("\n\n")
      .filter((part) => part.startsWith("NEEDS YOU"))
      .join("\n");
    const highRisk = questions.match(
      /^NEEDS YOU\n- (\S+) \(.+\) needs the owner's OK: high risk that was not in the approved plan\..+$/,
    );
    assert.equal(highRisk?.[1], waitingForOK, out);
  } else if (pending) assert.doesNotMatch(out, /NEEDS YOU/);
  if (!pending) return null;
  return pending[1].replace(/ \((?:starting|waiting for its turn, .*|running since .*)\)$/, "");
}

/** Names reported by go, in order, without the optional pull request URLs. */
export const landedIds = (out) =>
  Array.from(out.matchAll(/^LANDED  (.+?)(?: \(.*\))?$/gm), (match) => match[1].split(", ")).flat();

// A reviewer can still be preparing its checkout until landing itself ends it.
const landingJobs = (w) =>
  jobs(w).filter((job) => job.kind === "send" || dirname(job.dir) === join(w.env.TEAMLEAD_CACHE, "landing"));

/** Keep the first check of main out of tests that must observe one go at a specific stage. */
export const basePassed = (w) =>
  until("the original base passes", () =>
    landingJobs(w).some((job) => job.kind === "check" && job.status === "passed"),
  );

/** A test expecting a failure still needs go to diagnose it. Never retry an unexpected failure away. */
export async function waitForLandingJobs(w, fails) {
  await until("the landing job ends", () => landingJobs(w).every((job) => job.status !== "running"));
  for (const job of landingJobs(w)) {
    if (job.reported || job.status !== "failed" || w.expectedFailures.has(job.log)) continue;
    const expected = fails instanceof RegExp ? job.kind === "send" && fails.test(said(job)) : job.kind === fails;
    assert.ok(expected && !job.late && job.exit === 1, `${job.log}\n${tail(job.log)}`);
    // A cached failure can still be on disk when the worker submits its fix. Each attempt has a new log.
    w.expectedFailures.add(job.log);
  }
}

/** Only go can be repeated, even if another command first asked us to wait. */
export async function afterLandingJob(lead, fails) {
  await waitForLandingJobs(lead.world, fails);
  return lead.tl("go");
}

/** A slow runner can yield at any stage of landing. Hooks and publication jobs name their exact target. */
const landingWork = (w, pending) =>
  /^Checking \S+(, \S+)* together with the current \S+$/.test(pending) ||
  /^Checking \S+ (again|after the landing, because it also received other changes)$/.test(pending) ||
  /^Preparing the checkout for the pre-push hook of .+$/.test(pending) ||
  /^\S+(, \S+)* did not pass the checks together\. Finding out which change causes it$/.test(pending) ||
  /^Finding out whether a change repairs \S+$/.test(pending) ||
  jobs(w).some(
    ({ kind, what }) =>
      (kind === "hook" && pending === `${what} is at work`) || (kind === "send" && pending === `${what} is under way`),
  );

/** Waits for something that happens in the background. On a busy computer that can take a while. */
export async function until(what, check) {
  for (const end = Date.now() + 120_000; Date.now() < end; await new Promise((done) => setTimeout(done, 100)))
    if (check()) return;
  assert.fail(`never happened: ${what}`);
}
