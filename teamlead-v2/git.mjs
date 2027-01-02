// Git and GitHub commands. Merges are computed without a checkout, so nobody's working folder is involved.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fail, nativePath, read, tlConfig } from "./store.mjs";

/** The caller's environment without variables that would point Git at another repository. */
export function cleanEnv(extra = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", ...extra };
  for (const name of Object.keys(env))
    if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|PREFIX|NAMESPACE|OBJECT_DIRECTORY)$/.test(name)) delete env[name];
  return env;
}

export function tryRun(command, args, { cwd, input, env, minutes = 2 } = {}) {
  const result = spawnSync(command, args, {
    windowsHide: true,
    cwd,
    input,
    env: cleanEnv(env),
    encoding: "utf8",
    timeout: minutes * 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    code: result.status ?? 127,
    out: (result.stdout ?? "").trimEnd(),
    err: (result.stderr || result.error?.message || "").trim(),
  };
}

export const tryGit = (dir, ...args) => tryRun("git", args, { cwd: dir });

export function git(dir, ...args) {
  const result = tryGit(dir, ...args);
  if (result.code) fail(`git ${args.join(" ")} failed in ${dir}:\n${result.err || result.out}`);
  return result.out;
}

export const head = (dir) => git(dir, "rev-parse", "HEAD");
export const treeOf = (dir, commit) => git(dir, "rev-parse", `${commit}^{tree}`);
export const contains = (dir, commit, ancestor) =>
  tryGit(dir, "merge-base", "--is-ancestor", ancestor, commit).code === 0;
export const short = (sha) => sha?.slice(0, 8);

/** Git prints absolute paths with forward slashes. NUL delimiters keep spaces and newlines in their names. */
export function worktrees(repo) {
  // A concurrent worktree add can expose an empty commondir just before Git writes it.
  // Retry this read once, never trusting a partial listing.
  const args = ["worktree", "list", "--porcelain", "-z"];
  const listing = tryGit(repo, ...args);
  return (listing.code ? git(repo, ...args) : listing.out)
    .split("\0\0")
    .filter(Boolean)
    .map((entry) => {
      const [path, ...fields] = entry.split("\0");
      const dir = normalize(nativePath(path.slice("worktree ".length)));
      const branch = fields.find((field) => field.startsWith("branch "))?.slice("branch ".length);
      return { dir, branch };
    });
}

/** Uncommitted files, including untracked ones that are not ignored. */
export const dirty = (dir) =>
  tryGit(dir, "status", "--porcelain", "--untracked-files=all").out.split("\n").filter(Boolean);

/** Makes Git ignore a path in every checkout of this repository, without touching a tracked file. */
export function exclude(repo, pattern) {
  const file = join(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"), "info/exclude");
  if (read(file)?.split(/\r?\n/).includes(pattern)) return;
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.appendFileSync(file, `\n${pattern}\n`);
}

/**
 * Puts a commit in a checkout without a branch, and makes the checkout if the folder is not there. A post-checkout hook
 * of the project runs last. It can fail because it wants a branch or takes too long, and then the files are there.
 */
export function detach(repo, dir, commit) {
  // Forced, because Git still knows a folder that was removed, and twice, because one that it was killed in the middle
  // of is locked.
  const result = fs.existsSync(dir)
    ? tryGit(dir, "checkout", "--quiet", "--detach", commit)
    : tryGit(repo, "worktree", "add", "--quiet", "--force", "--force", "--detach", dir, commit);
  const complete = () =>
    tryGit(dir, "rev-parse", "HEAD").out === commit && !tryGit(dir, "diff", "--quiet", "HEAD").code;
  if (result.code && !complete()) fail(`Git could not put ${short(commit)} in ${dir}:\n${result.err || result.out}`);
}

/** Puts a checkout back to exactly one commit. Ignored files such as installed packages stay. */
export function resetTo(dir, commit) {
  // Without this file Git would reset a repository further up, and the owner's home folder can be one.
  if (!fs.existsSync(join(dir, ".git")))
    fail(`${dir} has lost its .git file, so it is no checkout any more. Remove the folder, then run this again.`);
  git(dir, "reset", "--hard", "--quiet", commit);
  git(dir, "clean", "-ffdq"); // Twice, for a folder that is a repository of its own.
}

/**
 * Merges head into base and returns { commit } or { conflicts }.
 * When head already contains base the result is head itself. The same inputs always give the same commit,
 * so an interrupted landing can be worked out again instead of being remembered.
 */
export function merge(repo, base, head, message) {
  if (contains(repo, head, base)) return { commit: head };
  if (contains(repo, base, head)) return { commit: base };
  const result = tryGit(repo, "merge-tree", "--write-tree", "--name-only", "--no-messages", base, head);
  const [tree, ...files] = result.out.split("\n");
  if (result.code === 1) return { conflicts: [...new Set(files.filter(Boolean))] };
  if (result.code) fail(`Git could not merge ${short(head)} into ${short(base)}: ${result.err}`);
  return { commit: record(repo, tree, [base, head], message) };
}

/** Makes a commit with the date of its last parent. */
function record(repo, tree, parents, message) {
  const date = git(repo, "log", "-1", "--no-show-signature", "--format=%cI", parents.at(-1));
  const made = tryRun("git", ["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent]), "-m", message], {
    cwd: repo,
    env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
  return made.code ? fail(`Git could not record a merge: ${made.err}`) : made.out;
}

/**
 * What to merge head into, so that it is compared with the right commits. After a squash or rebase on GitHub the base
 * branch has the content of a pull request and not its commits. Work that started from those commits would be compared
 * with the state before them, and what it changed back would be lost. So they are recorded as part of the base, which
 * keeps its files. `squashes` are the landings that this happened to.
 */
export function linked(repo, base, head, squashes) {
  const shared = squashes
    .filter(({ landed }) => contains(repo, base, landed) && !contains(repo, head, landed))
    .flatMap(({ squashed }) => tryGit(repo, "merge-base", "--all", head, squashed).out.split("\n"))
    .filter((commit) => commit && !contains(repo, base, commit));
  if (!shared.length) return base;
  const newest = git(repo, "merge-base", "--independent", ...shared)
    .split("\n")
    .sort();
  return record(repo, `${base}^{tree}`, [base, ...newest], "Record the commits of what was squashed");
}

/** How a run that is open gets another place to land. */
export const MOVE_RUN =
  'An open run only follows when you send {"land": "..."} with tl plan, show the owner what it prints and they agree.';

/** The current commit of the branch that changes land on. */
export function fetchBase(repo, { remote, base }) {
  if (!remote) return git(repo, "rev-parse", "--verify", `refs/heads/${base}^{commit}`);
  const ref = `refs/remotes/${remote}/${base}`;
  for (let attempt = 1; ; attempt++) {
    const result = tryGit(repo, "fetch", "--quiet", "--no-tags", remote, `+refs/heads/${base}:${ref}`);
    if (!result.code) return git(repo, "rev-parse", "--verify", `${ref}^{commit}`);
    // Two commands fetching at once can collide on the ref lock.
    if (attempt === 3 || !/lock/i.test(result.err))
      fail(
        `Cannot fetch ${base} from ${remote}: ${result.err}\nIf ${remote} does not have that branch yet, push it first. If changes should land somewhere else, set it with ${tlConfig(repo, "remote NAME")} and ${tlConfig(repo, "base BRANCH")}. ${MOVE_RUN}`,
      );
  }
}

const GITHUB = "github.com";

/** Host and path of a remote's address, also behind a host alias from the owner's SSH settings. A folder has no host. */
function addressOf(url) {
  if (process.platform === "win32" && /^[a-z]:/i.test(url)) return { host: null, path: url };
  const [, host, path] =
    url.match(/^[\w+]+:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/+(.*)$/) ??
    url.match(/^(?:[^@/]*@)?([^/:]+):(?!\/\/)(.*)$/) ??
    [];
  if (!host) return { host: null, path: url };
  const real = host.includes(".") ? host : tryRun("ssh", ["-G", host]).out.match(/^hostname (\S+)$/m)?.[1];
  const name = (real ?? host).toLowerCase().replace(/^(ssh|www)\.(?=github\.com$)/, "");
  return { host: name, path: name === GITHUB ? path.replace(/^\/+|\/+$|\.git\/*$/g, "") : path };
}

/**
 * Where a remote leads: its address, owner/name when that is GitHub, and `to`, which tells two places apart. What is
 * pushed is confirmed by fetching, so both have to be one place. On GitHub it can be written in several ways. Another
 * server can hold app and app.git side by side, so there only the way to reach the same path may differ.
 */
export function destinationOf(repo, remote) {
  const urls = (...kind) =>
    tryGit(repo, "remote", "get-url", ...kind, remote)
      .out.split("\n")
      .filter(Boolean);
  const [from = ""] = urls();
  const pushed = urls("--push", "--all");
  const address = addressOf(pushed[0] ?? "");
  const key = ({ host, path }) => `${host} ${host === GITHUB ? path.toLowerCase() : path}`;
  const shown = (url) => url.replace(/^(https?:\/\/)[^@/]*@/, "$1"); // Without a password or token.
  if (pushed.length > 1 || key(addressOf(from)) !== key(address))
    fail(
      `Remote ${remote} fetches from ${shown(from)} and pushes to ${pushed.map(shown).join(" and ")}. Changes have to land in one place, so give it one address, or add a remote for it and use: ${tlConfig(repo, "remote NAME")}`,
    );
  const github = address.host === GITHUB && /^[^/]+\/[^/]+$/.test(address.path) ? address.path : null;
  const url = shown(pushed[0] ?? "");
  return { url, github, to: github?.toLowerCase() ?? url };
}
