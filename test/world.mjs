// A throwaway project with real Git repositories, real TeamLead commands and stand-ins for T3 and GitHub.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const TL = fileURLToPath(new URL("../teamlead-v2/tl.mjs", import.meta.url));
const here = fileURLToPath(new URL(".", import.meta.url));
const AGENTS = {
  builder: "codex gpt-6.3-astra high",
  reviewer: "claudeAgent claude-opus-5-6 high, antigravity gemini-4-neon high",
  judge: "antigravity gemini-4-neon high, cursor grok-4.7 high",
};

export class World {
  constructor({ files = {}, github = false, settings = {} } = {}) {
    this.dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "teamlead-test-")));
    this.root = join(this.dir, "app");
    this.home = join(this.dir, "home");
    this.requests = new Map();
    this.tracked = [];
    this.prefix = "t3"; // People can set another one for the branches that T3 makes.
    fs.mkdirSync(this.root);
    fs.mkdirSync(this.home);
    this.env = {
      PATH: `${join(here, "bin")}:${process.env.PATH}`,
      HOME: this.home,
      TEAMLEAD_CACHE: join(this.dir, "cache"),
      TEAMLEAD_WAIT: "120", // Long enough for a computer that does a lot besides. Only what hangs takes this long.
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_SSH_COMMAND: join(here, "bin", "ssh"),
      FAKE_GITHUB: join(this.dir, "github"),
      TMPDIR: this.dir,
    };
    fs.writeFileSync(
      join(this.home, ".gitconfig"),
      "[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[advice]\n\tdetachedHead = false\n",
    );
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
      fs.mkdirSync(join(this.env.FAKE_GITHUB, "acme"), { recursive: true });
      this.git("clone", "-q", "--bare", this.root, bare);
      this.git("remote", "add", "origin", "git@github.com:acme/app.git");
      this.git("fetch", "-q", "origin");
      this.git("branch", "-q", "--set-upstream-to=origin/main");
    }
    this.configure(this.root, settings);
    this.lead = this.agent("lead-thread", this.root);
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
    for (const [name, value] of Object.entries({ check: "sh check.sh", ...AGENTS, ...settings }))
      this.gitIn(dir, "config", `teamlead.${name}`, value);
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
      fs.renameSync(`${file}.test`, file); // In one step, because the stand-in can read it at any moment.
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
  close() {
    // One by one, because find can only go into an unreadable folder once it was changed.
    spawnSync("find", [this.dir, "-type", "d", "!", "-perm", "-u+rwx", "-exec", "chmod", "u+rwx", "{}", ";"]);
    // Checks in the background can still write here for a moment.
    fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 20 });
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
    const child = promisify(execFile)(process.execPath, [TL, ...list], {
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
  exec(command, args, cwd = this.cwd) {
    return execFileSync(command, args, { cwd, env: this.shell, encoding: "utf8" });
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
    child.brief = await child.tl(child.first);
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
    text.match(/Run node '[^']+' (.*?)(?: and (?:follow|continue)| again\.|$)/i)?.[1] ??
    assert.fail(`no command in: ${text}`);
  return [...line.matchAll(/'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2]);
}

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
  const dir = worker.brief.match(/WHERE YOU WORK\n {2}(.*)/)?.[1] ?? worker.cwd;
  worker.dir = dir;
  worker.world.write(files, dir);
  worker.world.gitIn(dir, "add", "-A");
  worker.world.gitIn(dir, "commit", "-qm", message);
  return worker.world.gitIn(dir, "rev-parse", "HEAD");
}

/** Runs finish and launches or messages whoever it names. */
export async function hand(worker, args = "finish") {
  const agents = [];
  for (const call of calls(await worker.tl(args)))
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
  return files.map((name) => JSON.parse(fs.readFileSync(join(dir, name), "utf8")));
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

/** Waits for something that happens in the background. On a busy computer that can take a while. */
export async function until(what, check) {
  for (const end = Date.now() + 120_000; Date.now() < end; await new Promise((done) => setTimeout(done, 100)))
    if (check()) return;
  assert.fail(`never happened: ${what}`);
}
