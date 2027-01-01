// Git and GitHub commands. Merges are computed without a checkout, so nobody's working folder is involved.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { fail, tl, tlConfig } from "./store.mjs";

/** The caller's environment without variables that would point Git at another repository. */
export function cleanEnv(extra = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", ...extra };
  for (const name of Object.keys(env))
    if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|PREFIX|NAMESPACE|OBJECT_DIRECTORY)$/.test(name)) delete env[name];
  return env;
}

export function tryRun(command, args, { cwd, input, env, minutes = 2 } = {}) {
  const result = spawnSync(command, args, {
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

/** Uncommitted files, including untracked ones that are not ignored. */
export const dirty = (dir) =>
  tryGit(dir, "status", "--porcelain", "--untracked-files=all").out.split("\n").filter(Boolean);

/** Makes Git ignore a path in every checkout of this repository, without touching a tracked file. */
export function exclude(repo, pattern) {
  const file = join(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"), "info/exclude");
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.appendFileSync(file, `\n${pattern}\n`);
}

/** Puts a checkout back to exactly one commit. Ignored files such as installed packages stay. */
export function resetTo(dir, commit) {
  git(dir, "reset", "--hard", "--quiet", commit);
  git(dir, "clean", "-fdq");
}

/**
 * Merges head into base and returns { commit } or { conflicts }.
 * When head already contains base the result is head itself. The same inputs always give the same commit,
 * so an interrupted landing can be worked out again instead of being remembered.
 * After a squash the base lacks the commits that head started from, but not their content. Then `start` is compared with.
 */
export function merge(repo, base, head, message, start) {
  if (contains(repo, head, base)) return { commit: head };
  if (contains(repo, base, head)) return { commit: base };
  const shared = start && !contains(repo, base, start) && tryGit(repo, "merge-base", base, head).out;
  const from = shared && contains(repo, head, start) && contains(repo, start, shared) ? [`--merge-base=${start}`] : [];
  const result = tryGit(repo, "merge-tree", "--write-tree", "--name-only", "--no-messages", ...from, base, head);
  const [tree, ...files] = result.out.split("\n");
  if (result.code === 1) return { conflicts: [...new Set(files.filter(Boolean))] };
  if (result.code) fail(`Git could not merge ${short(head)} into ${short(base)}: ${result.err}`);
  const date = git(repo, "log", "-1", "--no-show-signature", "--format=%cI", head);
  const made = tryRun("git", ["commit-tree", tree, "-p", base, "-p", head, "-m", message], {
    cwd: repo,
    env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
  return made.code ? fail(`Git could not record a merge: ${made.err}`) : { commit: made.out };
}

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
        `Cannot fetch ${base} from ${remote}: ${result.err}\nIf changes should land somewhere else, set it with ${tlConfig(repo, "remote NAME")} and ${tlConfig(repo, "base BRANCH")}. A run that is open then needs the owner's OK: ${tl('approve "their words"')}`,
      );
  }
}

/** Host and path of a remote's address, also behind a host alias from the owner's SSH settings. */
function addressOf(url) {
  const [, host, path] =
    url.match(/^(?:[\w+]+:\/\/)?(?:[^@/]*@)?(\w[\w.-]*)(?::\d+(?=\/))?[:/]+(.+?)(?:\.git)?\/?$/) ?? [];
  if (!host) return { host: null, path: url };
  const real = host.includes(".") ? host : tryRun("ssh", ["-G", host]).out.match(/^hostname (\S+)$/m)?.[1];
  return { host: (real ?? host).toLowerCase().replace(/^(ssh|www)\.(?=github\.com$)/, ""), path };
}

/**
 * The address of a remote, and owner/name when that is GitHub. What is pushed is confirmed by fetching, so both have
 * to be one place. Its address may be written differently, for example to read over HTTPS and push over SSH.
 */
export function destinationOf(repo, remote) {
  const urls = (...kind) =>
    tryGit(repo, "remote", "get-url", ...kind, remote)
      .out.split("\n")
      .filter(Boolean);
  const [from] = urls();
  const to = urls("--push", "--all");
  const same = (a, b) => a.host === b.host && a.path.toLowerCase() === b.path.toLowerCase();
  const address = addressOf(to[0] ?? "");
  if (to.length > 1 || !same(addressOf(from ?? ""), address))
    fail(
      `Remote ${remote} fetches from ${from} and pushes to ${to.join(" and ")}. Changes have to land in one place, so add a remote for it and use: ${tlConfig(repo, "remote NAME")}`,
    );
  const github = address.host === "github.com" && /^[^/]+\/[^/]+$/.test(address.path);
  return { url: to[0] ?? "", github: github ? address.path : null };
}
