// Settings come from `git config teamlead.*`: a global value applies everywhere, a local one overrides it.
// Setup and check commands are detected from the project's manifests until they are set.
import fs from "node:fs";
import { join, posix } from "node:path";
import { destinationOf, tryGit, tryRun } from "./git.mjs";
import { fail, quote, tlConfig } from "./store.mjs";

export const SETTINGS = {
  builder: "agents that can build, the default first: provider model effort, comma separated",
  reviewer: "agents that review, same form, best first, or none when the project reviews the pull request itself",
  judge: "agents that judge blocking findings, same form, best first, or none to fix every finding",
  check: "command that must pass before review and before landing, or none",
  setup: "command that prepares a fresh checkout, or none",
  land: "pr (open and merge), ask (open, and leave merging to you or the project's rules), push (to the base branch) or local",
  remote: "Git remote that changes land on",
  base: "branch that changes land on",
  approve: "plan (you approve each plan) or auto",
  parallel: "how many changes may be in progress at once",
  slots: "how many checks may run at once on this machine",
  minutes: "when to stop a check that hangs",
};

export const ROLES = ["builder", "reviewer", "judge"];
/** The roles for which nobody has chosen agents yet. */
export const unchosen = (saved) => ROLES.filter((role) => !saved[role]);

/** What was set, as Git reads it here. That covers files that the owner's settings include. */
export const savedSettings = (dir) => readSettings(dir);
/** What the owner's own settings say here, also those that Git includes for some projects only. */
export const ownSettings = (dir) => readSettings(dir, { scopes: ["system", "global"] });
/**
 * What applies to every project. Git is told of a repository that does not exist, in a folder that does, so it leaves
 * out what it includes for some projects only.
 */
export const sharedSettings = (dir) =>
  readSettings(dir, { scopes: ["system", "global"], args: [`--git-dir=${join(dir, "no-repository-here")}`] });

function readSettings(dir, { scopes, args = [] } = {}) {
  const saved = {};
  const entries = tryGit(dir, ...args, "config", "-z", "--show-scope", "--get-regexp", "^teamlead\\.").out.split("\0");
  for (let index = 0; index + 1 < entries.length; index += 2) {
    if (scopes && !scopes.includes(entries[index])) continue;
    const [key, ...value] = entries[index + 1].split("\n");
    saved[key.slice("teamlead.".length)] = value.join("\n").trim(); // The last one counts.
  }
  return saved;
}

const LAND = ["pr", "ask", "push", "local"];
const APPROVE = ["plan", "auto"];
const positive = (name, value) =>
  Number(value) > 0 ? Number(value) : fail(`teamlead.${name} must be a number above 0.`);

/** Refuses a value that could not be right in any project. */
export function checkSetting(name, value) {
  if (ROLES.includes(name)) parseAgents(value);
  if (name === "land") oneOf(value, name, LAND);
  if (name === "approve") oneOf(value, name, APPROVE);
  if (["parallel", "slots", "minutes"].includes(name)) positive(name, value);
}

/**
 * Everything that applies to one repository. Where and how the changes of a run land stays as the owner approved it,
 * whatever is checked out or set since. In a new plan the plan's own way of landing comes before the settings.
 */
export function settings(repo, { land, places, root, id } = {}) {
  if (!fs.existsSync(repo)) fail(`${repo} is not there any more. Put the repository back at that place first.`);
  const saved = savedSettings(repo);
  const number = (name, fallback) => positive(name, saved[name] ?? fallback);
  const landing = destination(repo, { ...saved, ...(places?.[repo] ?? (land && { land })) });
  const found = detect(repo, landing.ref, saved);
  const command = (name) => (saved[name] === "none" ? null : saved[name] || found[name]);
  return {
    repo,
    run: id && { root, id },
    saved,
    ...landing,
    hints: [...found.hints, ...landing.hints],
    packages: found.packages,
    builder: parseAgents(saved.builder),
    reviewer: parseAgents(saved.reviewer),
    judge: parseAgents(saved.judge),
    check: command("check"),
    setup: command("setup"),
    approve: oneOf(saved.approve ?? "plan", "approve", APPROVE),
    parallel: number("parallel", 8),
    slots: number("slots", 2),
    minutes: number("minutes", 45),
  };
}

/** The command that prepares a checkout of one commit, or null. A change can bring the first package of a project. */
export function setupFor({ repo, saved }, commit) {
  if (saved.setup) return saved.setup === "none" ? null : saved.setup;
  return detect(repo, commit, saved).setup;
}

const oneOf = (value, name, allowed) =>
  allowed.includes(value) ? value : fail(`teamlead.${name} must be one of: ${allowed.join(", ")}.`);

function destination(repo, saved) {
  const has = (ref) => tryGit(repo, "rev-parse", "--verify", "--quiet", ref).code === 0;
  const remotes = tryGit(repo, "remote").out.split("\n").filter(Boolean);
  // Where the checked out branch is pushed to. In a fork, origin is often the original project.
  const branch = tryGit(repo, "branch", "--show-current").out;
  const followed = (key) => tryGit(repo, "config", `branch.${branch}.${key}`).out;
  let remote =
    saved.remote ||
    [followed("remote"), "origin"].find((name) => remotes.includes(name)) ||
    (remotes.length === 1 ? remotes[0] : null);
  if (remote && !remotes.includes(remote))
    fail(`teamlead.remote is ${remote}, but this repository has no such remote.`);
  if (saved.land === "local") remote = null;
  const { url, github, to } = remote ? destinationOf(repo, remote) : {};
  const hints = [];
  const unclear = []; // What was settled by convention: a question for the owner, and the setting that answers it.
  if (remotes.length > 1 && !saved.remote && saved.land !== "local" && !remotes.includes(followed("remote")))
    unclear.push([
      `There are several remotes (${remotes.join(", ")}) and the branch that is checked out follows none of them. ${remote ? `${remote} was taken by its name.` : "Changes land on the local branch until one is chosen."} Which one should changes land on?`,
      tlConfig(repo, "remote NAME"),
    ]);
  if (remote && !github && !saved.land) {
    hints.push(
      `${remote} (${url}) is not on GitHub, so changes land on the local branch and nothing is pushed. To push them: ${tlConfig(repo, "land push")}`,
    );
    remote = null;
  }
  const pointer =
    remote && tryGit(repo, "symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`).out.slice(remote.length + 1);
  const prefix = remote ? `refs/remotes/${remote}/` : "refs/heads/";
  const base =
    saved.base ||
    pointer ||
    ["main", "master"].find((name) => has(prefix + name)) ||
    (remote === followed("remote") && followed("merge").replace("refs/heads/", "")) ||
    branch ||
    fail(`Cannot tell which branch of ${repo} changes land on. Set it with: ${tlConfig(repo, "base BRANCH")}`);
  if (!saved.base && !pointer && branch !== base)
    unclear.push([
      `${remote ? `Git does not know the default branch of ${remote} here` : "No base branch is set"}, and ${branch || "no branch"} is checked out, so ${base} was taken by its name. Should changes land on it?`,
      tlConfig(repo, "base BRANCH"),
    ]);
  // The project is read from the branch that changes land on. The owner's checkout can be on any other one.
  const ref = has(prefix + base) ? prefix + base : "HEAD";
  const deploys = github ? deployment(repo, ref) : null;
  const land = oneOf(saved.land ?? (github ? (deploys ? "ask" : "pr") : "local"), "land", LAND);
  if (deploys && !saved.land)
    hints.push(
      `Merging here looks like it deploys (${deploys}), so TeamLead opens the pull request and the owner decides when to merge. If the owner wants it merged without asking: ${tlConfig(repo, "land pr")}`,
    );
  if (land !== "local" && !remote) {
    const missing = remotes.length
      ? `it is not clear which remote is meant: ${remotes.join(", ")}. Set it with: ${tlConfig(repo, "remote NAME")}`
      : `this repository has no remote. Add one, or use: ${tlConfig(repo, "land local")}`;
    fail(`teamlead.land is ${land}, but ${missing}`);
  }
  if (["pr", "ask"].includes(land)) {
    if (!github) fail(`teamlead.land is ${land}, which needs a GitHub remote. Use push or local.`);
    if (tryRun("gh", ["--version"]).code)
      fail(`Landing by pull request needs the GitHub CLI (gh). Install it or use: ${tlConfig(repo, "land local")}`);
  }
  return { remote, base, ref, land, github: github ?? null, to: remote ? to : null, hints, unclear };
}

function deployment(repo, ref) {
  const files = [
    "netlify.toml",
    "vercel.json",
    "fly.toml",
    "render.yaml",
    "wrangler.toml",
    "app.yaml",
    "Procfile",
    "firebase.json",
    "amplify.yml",
  ];
  const tracked = tryGit(repo, "ls-tree", "-r", "--name-only", ref, "--", ...files, ".github/workflows")
    .out.split("\n")
    .filter(Boolean);
  return (
    tracked.find((file) => files.includes(file)) ??
    tracked.find((file) => /deploy|publish|release/i.test(posix.basename(file)))
  );
}

const LOCKFILES = {
  "package-lock.json": { run: "npm", install: "npm ci" },
  "npm-shrinkwrap.json": { run: "npm", install: "npm ci" },
  "pnpm-lock.yaml": { run: "pnpm", install: "pnpm install --frozen-lockfile" },
  "yarn.lock": { run: "yarn", install: "yarn install --frozen-lockfile" },
  "bun.lock": { run: "bun", install: "bun install --frozen-lockfile" },
  "bun.lockb": { run: "bun", install: "bun install --frozen-lockfile" },
};
const managersOf = (locks) => new Set(locks.map((file) => LOCKFILES[file].run));

// Hidden, vendored and fixture folders hold other people's projects.
const FOREIGN = /(^|\/)(\.[^/]+|node_modules|vendor|fixtures?)\//;

/** Best guess at how to install and check the project. Every result is shown in the plan before it is used. */
export function detect(repo, ref = "HEAD", saved = {}) {
  const everything = tryGit(repo, "ls-tree", "-r", "-z", "--name-only", ref).out.split("\0");
  const tracked = everything.filter((file) => file && !FOREIGN.test(file));
  const text = (file) => tryGit(repo, "show", `${ref}:${file}`).out;
  const json = (file) => {
    try {
      return JSON.parse(text(file));
    } catch {
      return fail(`${file} on ${ref} is not valid JSON, so the project cannot be read.`);
    }
  };
  const all = new Set(tracked);
  const windows = process.platform === "win32";
  const setup = [];
  const check = [];
  const hints = [];
  const at = (dir, command) => (dir === "." ? command : `(cd ${quote(dir)} && ${command})`);
  const packages = []; // Those that are installed or checked by themselves.
  for (const file of tracked.filter((file) => posix.basename(file) === "package.json")) {
    const dir = posix.dirname(file);
    const locks = Object.keys(LOCKFILES).filter((name) => all.has(posix.join(dir, name)));
    if (!locks.length && dir !== ".") continue; // Part of a workspace that the root installs and checks.
    const { scripts = {}, packageManager, dependencies, devDependencies } = json(file);
    // A project that changed its package manager can still carry the old lockfile.
    const named = locks.find((name) => packageManager?.startsWith(LOCKFILES[name].run + "@"));
    const { run, install } = LOCKFILES[named ?? locks[0]] ?? {
      run: "npm",
      install: (dependencies || devDependencies) && "npm install --no-package-lock",
    };
    const usable = (name) => scripts[name] && !/no test specified/.test(scripts[name]);
    const chosen = ["typecheck", "type-check", "lint", "test"].filter(usable);
    if (!usable("test") && usable("build")) chosen.push("build");
    const others = Object.keys(scripts).filter((name) => /^(check$|(test|check)[:-])/.test(name));
    if (others.length && !saved.check) hints.push(`${file} also has: ${others.join(", ")}.`);
    if (install) setup.push(at(dir, install));
    check.push(...chosen.map((name) => at(dir, `${run} run ${name}`)));
    const build = usable("build") && !chosen.includes("build") ? at(dir, `${run} run build`) : null;
    packages.push({ dir, locks, named: Boolean(named), build });
  }
  const has = (name) => all.has(name);
  // pytest is only guessed when the project shows that it uses it, and only where the manifest is.
  const pytest = (pattern, ...files) => tryGit(repo, "grep", "-qE", pattern, ref, "--", ...files).code === 0;
  const source = has("requirements.txt") ? "-r requirements.txt" : (has("pyproject.toml") || has("setup.py")) && "-e .";
  const installed = ["uv.lock", "poetry.lock"].some(has);
  const tests = tracked.filter((file) => /(^|\/)(test_[^/]*|[^/]*_test)\.py$/.test(file));
  if (has("uv.lock") && pytest('^name = "pytest"', "uv.lock")) {
    setup.push("uv sync --frozen");
    check.push("uv run pytest -q");
  } else if (has("poetry.lock") && pytest('^name = "pytest"', "poetry.lock")) {
    setup.push("poetry install");
    check.push("poetry run pytest -q");
  } else if (!installed && source && tests.length && pytest("pytest|^(async )?def test_", "*.py")) {
    const python = windows ? "python" : "python3";
    const bin = windows ? ".venv/Scripts" : ".venv/bin";
    setup.push(`${python} -m venv .venv && echo "*" > .venv/.gitignore && ${bin}/pip install -q pytest ${source}`);
    check.push(`${bin}/python -m pytest -q`);
  }
  if (has("Cargo.toml")) check.push("cargo test --workspace");
  if (has("go.mod")) check.push("go test ./...");
  if (has("Package.swift")) check.push("swift test");
  if (!check.length && has("Makefile")) {
    const target = text("Makefile").match(/^(check|test):/m)?.[1];
    if (target) check.push(`make ${target}`);
  }
  const python = check.some((command) => command.includes("pytest"));
  const covered = { "Cargo.toml": has("Cargo.toml"), "pyproject.toml": python, "requirements.txt": python };
  const rest = tracked.filter((file) => {
    const name = posix.basename(file);
    return name in covered ? !covered[name] : ["go.mod", "Package.swift"].includes(name) && file !== name;
  });
  if (tests.length && !python) rest.unshift(tests[0]);
  if (check.length && rest.length && !saved.check)
    hints.push(
      `The detected check does not cover ${rest.slice(0, 5).join(", ")}${rest.length > 5 ? " and others" : ""}. If changes can touch them, set a check and a setup that include them.`,
    );
  // The name alone also fits a page about it, a part of an app or a script for Windows. None of these can be started.
  const starts = (file) =>
    tryGit(repo, "ls-tree", ref, "--", file).out.startsWith("100755") && text(file).startsWith("#!");
  const own =
    !saved.setup &&
    tracked.find((file) => /worktree.*setup|setup.*worktree/i.test(posix.basename(file)) && starts(file));
  const start = own && (/[^\w./-]/.test(own) ? quote(`./${own}`) : `./${own}`);
  const prepared = saved.setup ? "" : [...setup, start].filter(Boolean).join(" && ");
  // These suggestions quote an entire sh script. Windows PowerShell 5.1 loses embedded double
  // quotes when passing arguments to Node, so label the shell to paste them into.
  const bash = windows ? " in Git Bash" : "";
  if (own) {
    const first = setup.length
      ? "Keep the detected setup before it unless the script installs the packages itself. Packages that are only linked from the main checkout are not safe, because an install in a worktree can delete them there. "
      : "";
    hints.push(
      `${own} looks like this project's own way to prepare a worktree. ${first}To use it${bash}: ${tlConfig(repo, `setup ${quote(prepared)}`)}`,
    );
  }
  const local = fs
    .readdirSync(repo)
    .filter((name) => /^\.env(\.|$)/.test(name) || (name === ".venv" && !python))
    .filter((name) => !all.has(name))
    .filter((name) => fs.existsSync(join(repo, name))); // It can be a link that leads nowhere.
  if (local.length && (!saved.setup || saved.setup === "none")) {
    const copy = fs.statSync(join(repo, local[0])).isDirectory() ? "ln -sfn" : "cp";
    const command = [prepared, `${copy} "$TEAMLEAD_MAIN/${local[0]}" .`].filter(Boolean).join(" && ");
    hints.push(
      `Not in Git, so fresh checkouts lack them: ${local.join(", ")}. If the checks need one${own ? ` and ${own} does not bring it` : ""}, let the setup bring it${bash}: ${tlConfig(repo, `setup ${quote(command)}`)}`,
    );
  }
  return { setup: setup.join(" && ") || null, check: check.join(" && ") || null, hints, packages };
}

const CI =
  /^(\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.yml|\.circleci\/config\.yml|azure-pipelines\.yml|bitbucket-pipelines\.yml|\.buildkite\/pipeline\.ya?ml|\.travis\.yml|Jenkinsfile)$/;
const REVIEW =
  /^((\.github\/|docs\/)?(CODEOWNERS|PULL_REQUEST_TEMPLATE(\.md|\/.+))|\.coderabbit\.ya?ml|(\.github\/|\.mergify\/)?\.?mergify\.yml|\.claude\/approvals\.yml)$/i;
const INSTRUCTIONS =
  /(^|\/)(AGENTS|CLAUDE|GEMINI)\.md$|^(\.github\/)?(CONTRIBUTING|README|copilot-instructions)(\.\w+)?$/i;

/** What a lead has to know about a project that is new to TeamLead, and what only its owner can settle. */
export function survey(config) {
  const { repo, ref, saved, check, land, packages } = config;
  const tracked = tryGit(repo, "ls-tree", "-r", "-z", "--name-only", ref).out.split("\0").filter(Boolean);
  const own = tracked.filter((file) => !FOREIGN.test(file));
  // Some owners keep their instructions out of Git, and a lead in the main checkout can still read them.
  const local = fs.readdirSync(repo).filter((file) => INSTRUCTIONS.test(file));
  const read = [...new Set([...local, ...own, ...tracked.filter((file) => file.startsWith(".github/"))])].filter(
    (file) => INSTRUCTIONS.test(file),
  );
  if (own.some((file) => file.startsWith("docs/"))) read.push("docs/");
  const ci = tracked.filter((file) => CI.test(file));
  const review = tracked.filter((file) => REVIEW.test(file));
  const open = [...config.unclear];
  const conflicts = saved.setup ? [] : packages.filter(({ locks, named }) => !named && managersOf(locks).size > 1);
  for (const { dir, locks } of conflicts)
    open.push([
      `${locks.map((file) => posix.join(dir, file)).join(" and ")} belong to different package managers. Which one does the project use?`,
      `${tlConfig(repo, 'setup "..."')} and ${tlConfig(repo, 'check "..."')}`,
    ]);
  const unbuilt = saved.check || !check ? [] : packages.filter(({ build }) => build);
  if (unbuilt.length)
    open.push([
      `The checks do not run the build of ${unbuilt.map(({ dir }) => posix.join(dir, "package.json")).join(", ")}. Should they?`,
      `${process.platform === "win32" ? "in Git Bash " : ""}${tlConfig(repo, `check ${quote([check, ...unbuilt.map(({ build }) => build)].join(" && "))}`)}`,
    ]);
  if (review.length && land === "pr" && !saved.land)
    open.push([
      `${review.join(", ")} can mean that people review pull requests. TeamLead merges as soon as GitHub allows it. Should it leave merging to them?`,
      tlConfig(repo, "land ask"),
    ]);
  return { repo, read, ci, review, open, guessedSetup: conflicts.length > 0 };
}

const EFFORT = {
  codex: "reasoningEffort",
  claudeAgent: "effort",
  cursor: "reasoning_effort",
  antigravity: "thought_level",
};

/** "codex gpt-6.3-astra high, cursor grok-4.7 reasoning_effort=high fastMode=true" */
export function parseAgents(text) {
  return !text || text === "none" ? [] : text.split(",").map((entry) => parseAgent(entry.trim()));
}

export function parseAgent(text) {
  const [provider, model, ...rest] = text.split(/\s+/);
  if (!provider || !model)
    fail(`"${text}" is not an agent. Use: provider model effort, for example "codex gpt-6.3-astra high".`);
  const options = {};
  for (const item of rest) {
    const [key, value] = item.includes("=") ? item.split("=") : [EFFORT[provider] ?? "effort", item];
    options[key] = value === "true" ? true : value === "false" ? false : value;
  }
  return { provider, model, options };
}

const FAMILIES = [
  ["anthropic", /claude|opus|sonnet|haiku|fable/i],
  ["openai", /gpt|codex|^o\d/i],
  ["google", /gemini/i],
  ["xai", /grok/i],
];
/** Who made the model. One provider can offer models from several makers. */
export const family = (agent) =>
  agent.family ?? FAMILIES.find(([, pattern]) => pattern.test(agent.model))?.[0] ?? agent.provider;

/** Which maker's agent runs this command, when its shell tells. */
export function host() {
  const { CLAUDECODE, CODEX_THREAD_ID, ANTIGRAVITY_AGENT } = process.env;
  return ANTIGRAVITY_AGENT ? "google" : CODEX_THREAD_ID ? "openai" : CLAUDECODE ? "anthropic" : null;
}

/** "gpt-6.3-astra high" */
export function agentName(agent) {
  const effort = Object.entries(agent.options).find(([key]) => /effort|thought/i.test(key))?.[1];
  return `${agent.model} ${effort ?? "(default effort)"}`;
}

export const delegateTarget = ({ provider, model, options }) => ({ providerInstanceId: provider, model, options });

/** Writes an agent for the settings. Providers name their effort option differently, some even for each model. */
export const agentText = ({ provider, model, options }) =>
  [
    provider,
    model,
    ...Object.entries(options).map(([key, value]) =>
      key === (EFFORT[provider] ?? "effort") ? value : `${key}=${value}`,
    ),
  ].join(" ");
