// Puts passed changes on the base branch: combine them, check the combination once, publish, confirm.
// Everything is worked out again from Git and the pull request on each call, so an interrupted landing continues.
import fs from "node:fs";
import { join } from "node:path";
import { settings } from "./config.mjs";
import { contains, fetchBase, git, head, merge, resetTo, short, tryGit, tryRun } from "./git.mjs";
import { checkTree, duration, knownCheck, prepare, stopJobs, tail } from "./jobs.mjs";
import { inOrder } from "./plan.mjs";
import { CACHE, fail, hash, loadRun, locked, now, sleep, update } from "./store.mjs";
import * as text from "./text.mjs";
import { to } from "./worker.mjs";

export const landingFolder = (repo) => join(CACHE, "landing", hash(repo).slice(0, 16));
const get = (run, id) => run.changes.find((change) => change.id === id);
const openLanding = (run, repo) => run.landings.find((landing) => landing.repo === repo && landing.state === "open");

/** Lands what has passed in one repository. Puts calls, decisions and notes for the lead into out. */
export async function land(root, id, repo, out) {
  const ready = loadRun(root, id).changes.some((change) => change.repo === repo && change.state === "passed");
  if (!ready) return;
  await locked(landingFolder(repo) + ".lock", () => landAll(root, id, repo, out), {
    wait: 1000,
    busy: `Another landing is running in ${repo}. Run this again in a minute.`,
  });
}

async function landAll(root, id, repo, out) {
  const config = settings(repo, loadRun(root, id).land);
  // Each pass lands a batch, sends a change back or starts over on a newer base. The limit only stops a runaway loop.
  for (let pass = 0; pass < 20; pass++) {
    const run = loadRun(root, id);
    const mode = config.land;
    const base = fetchBase(repo, config);
    const landing = openLanding(run, repo);
    const pull = landing?.pr ? view(config, landing) : null;
    if (landing?.commit && (pull?.state === "MERGED" || contains(repo, base, landing.commit))) {
      await settle(root, id, repo, config, landing, pull, out);
      continue;
    }
    if (pull?.state === "CLOSED") return closed(root, id, landing);

    const batch = await choose(root, run, repo, base, landing, mode);
    if (!batch) continue;
    if (!batch.members.length) return;
    const names = batch.members.map((member) => member.id).join(", ");

    const result = await check(repo, config, batch.final);
    if (result.status === "running") {
      await note(root, id, repo, { ...batch, status: "checking" });
      out.again = `Checking ${names} together with the current ${config.base}${result.usual ? `, usually about ${duration(result.usual)}` : ""}.`;
      return;
    }
    if (result.status === "failed") {
      const blame = await findCause(repo, config, base, batch);
      if (blame.running)
        return void (out.again = `The checks fail on ${names} together. Finding out which change causes it.`);
      if (blame.base)
        return void out.decisions.push(
          `The checks fail on ${config.base} itself, so nothing can land. Log: ${blame.log}\nPlan a change that repairs it, or correct the command with: ${text.tl("config check '...'")}`,
        );
      await sendBack(
        root,
        id,
        blame.member,
        blame.earlier,
        blame.onto,
        `The checks pass on your branch but fail together with ${blame.earlier.length ? blame.earlier.map((member) => member.id).join(", ") + " and " : ""}the current ${config.base}. Log: ${blame.log}.`,
      );
      continue;
    }
    if (result.flaky)
      await update(root, id, (fresh) => void (fresh.flaky ??= []).push({ change: names, log: result.failedLog }));

    const saved = await note(root, id, repo, batch);
    if (mode === "local" || mode === "push") {
      const problem = mode === "push" ? pushBase(repo, config, batch.final) : moveLocal(repo, config.base, batch.final);
      if (problem === "moved") continue;
      if (problem) {
        await note(root, id, repo, { status: "blocked" });
        out.decisions.push(problem);
        return;
      }
      await note(root, id, repo, { commit: batch.final });
      continue;
    }
    if (!(await publish(root, id, repo, config, saved, batch, mode, out))) return;
  }
  out.decisions.push(`${config.base} keeps moving while changes land in ${repo}. Run this again when it is quieter.`);
}

/**
 * Decides what to land now. An open pull request keeps its members, so its checks are not restarted,
 * unless one of them changed or the owner has not been asked about a newer one yet.
 */
async function choose(root, run, repo, base, landing, mode) {
  if (landing?.commit) {
    const same = landing.members.every(
      (member) => get(run, member.id).state === "passed" && get(run, member.id).head === member.head,
    );
    const more =
      mode === "ask" &&
      run.changes.some(
        (change) =>
          change.repo === repo &&
          change.state === "passed" &&
          !landing.members.some((member) => member.id === change.id),
      );
    const final =
      same &&
      !more &&
      merge(repo, base, landing.commit, `Merge ${short(base)} into ${landing.branch ?? "the landing"}`);
    if (final?.commit) return { members: landing.members, commit: landing.commit, final: final.commit };
  }
  let commit = base;
  const members = [];
  for (const change of inOrder(run.changes)) {
    if (change.repo !== repo || change.state !== "passed") continue;
    const needed = change.after.map((id) => get(run, id));
    const replaced = needed.find(
      (other) => change.built?.[other.id] && !(other.head && contains(repo, other.head, change.built[other.id])),
    );
    if (replaced || needed.some((other) => other.state === "dropped" && change.built?.[other.id])) {
      const which = (replaced ?? needed.find((other) => other.state === "dropped")).id;
      await update(root, run.id, (fresh) => {
        const stuck = get(fresh, change.id);
        stuck.why = `It was built on a version of ${which} that will not land.`;
        to(stuck, "stuck");
      });
      return null;
    }
    if (
      needed.some(
        (other) => other.repo === repo && other.state !== "landed" && !members.some((member) => member.id === other.id),
      )
    )
      continue;
    if (needed.some((other) => other.repo !== repo && other.state !== "landed")) continue;
    const result = merge(repo, commit, change.head, text.mergeMessage(run, change));
    if (result.conflicts) {
      await sendBack(
        root,
        run.id,
        change,
        members,
        commit,
        `It conflicts with ${members.length ? "changes that landed or are about to land" : "what is now on the base branch"} in ${result.conflicts.join(", ")}.`,
      );
      return null;
    }
    members.push({ id: change.id, head: change.head, commit: result.commit });
    commit = result.commit;
  }
  return { members, commit, final: commit };
}

/** Checks one commit in the landing checkout. A failure is repeated once, so an unstable test does not reject a change. */
async function check(repo, config, commit) {
  if (!config.check) return { status: "passed" };
  const dir = landingFolder(repo);
  const known = knownCheck(repo, commit, config);
  if (known?.status === "passed") return known;
  // A check that is already running, here or in a worker's checkout, is joined without touching any files.
  if (known?.status !== "running") {
    if (!fs.existsSync(join(dir, ".git"))) {
      tryGit(repo, "worktree", "prune");
      git(repo, "worktree", "add", "--quiet", "--force", "--detach", dir, commit);
    } else if (head(dir) !== commit) {
      await stopJobs(dir);
      resetTo(dir, "HEAD");
      git(dir, "checkout", "--quiet", "--detach", commit);
    }
    const ready = await prepare(dir, config, repo);
    if (ready?.status === "running") return ready;
    if (ready?.status === "failed")
      fail(`Preparing the landing checkout failed (${ready.command}). Log: ${ready.log}\n\n${tail(ready.log)}`);
    resetTo(dir, commit);
  }
  const job = await checkTree(dir, commit, config, repo, { retry: 2 });
  return job.status === "failed" && job.failures < 2 ? checkTree(dir, commit, config, repo, { retry: 2 }) : job;
}

/**
 * Checks the base branch in the background, so a broken command or branch shows before anyone builds on it.
 * The lock is free between looks, and a landing that needs the folder takes it over.
 */
export async function checkBase(repo, land) {
  const config = settings(repo, land || undefined);
  if (!config.check) return;
  const commit = fetchBase(repo, config);
  const look = (first) =>
    locked(landingFolder(repo) + ".lock", () =>
      first || head(landingFolder(repo)) === commit ? check(repo, config, commit) : null,
    );
  for (let result = await look(true); result?.status === "running"; result = await look(false)) await sleep(2000);
}

/** Adds the changes one at a time until the checks fail. */
async function findCause(repo, config, base, batch) {
  const own = await check(repo, config, base);
  if (own.status === "running") return { running: true };
  if (own.status === "failed") return { base: true, log: own.log };
  let onto = base;
  for (const [index, member] of batch.members.entries()) {
    const last = index === batch.members.length - 1;
    const commit = last ? batch.final : (merge(repo, base, member.commit, "TeamLead check").commit ?? member.commit);
    const result = await check(repo, config, commit);
    if (result.status === "running") return { running: true };
    if (result.status === "failed") return { member, earlier: batch.members.slice(0, index), onto, log: result.log };
    onto = commit;
  }
  return fail("The checks failed and then passed on the same commits. Run this again.");
}

/** Returns a change to its worker, to be made to work on top of everything it has to land with. */
const sendBack = (root, id, { id: name }, earlier, onto, reason) =>
  update(root, id, (run) => {
    const change = get(run, name);
    change.after = [...new Set([...change.after, ...earlier.map((member) => member.id)])];
    change.built = { ...change.built, ...Object.fromEntries(earlier.map((member) => [member.id, member.head])) };
    change.task = `${reason} Run "git merge ${onto}", make both sides work together and commit.`;
    change.message = {
      number: (change.message?.number ?? 0) + 1,
      text: `${change.title} passed its review but cannot land yet.`,
      at: null,
    };
    to(change, "fix", "returned");
  });

/** Creates or updates the landing record before anything leaves this machine. */
async function note(root, id, repo, { members, commit, status, pushed, pr, watched }) {
  return update(root, id, (run) => {
    let landing = openLanding(run, repo);
    if (!landing) {
      const number = run.landings.length + 1;
      landing = { number, repo, state: "open", at: now(), branch: `teamlead/${run.id}-land-${number}`, tries: [] };
      run.landings.push(landing);
    }
    if (members)
      Object.assign(landing, { members: members.map(({ id, head, commit }) => ({ id, head, commit })), commit });
    else if (commit) landing.commit = commit;
    if (status) landing.status = status;
    if (pushed) landing.tries = [...new Set([...landing.tries, pushed])];
    if (pr) landing.pr = pr;
    if (watched) landing.watched = true;
    return structuredClone(landing);
  });
}

function pushBase(repo, { remote, base }, commit) {
  const result = tryGit(repo, "push", "--quiet", remote, `${commit}:refs/heads/${base}`);
  if (!result.code) return null;
  if (/non-fast-forward|fetch first|stale info/i.test(result.err)) return "moved";
  return `Pushing to ${remote}/${base} was refused:\n${result.err}`;
}

/** Advances a local branch. Git itself refuses when that would overwrite someone's uncommitted edits. */
function moveLocal(repo, base, commit) {
  const ref = `refs/heads/${base}`;
  const holder = git(repo, "worktree", "list", "--porcelain")
    .split("\n\n")
    .find((entry) => entry.split("\n").includes(`branch ${ref}`));
  if (!holder) {
    git(repo, "update-ref", ref, commit, git(repo, "rev-parse", ref));
    return null;
  }
  const dir = holder.split("\n")[0].slice("worktree ".length);
  const result = tryGit(dir, "merge", "--ff-only", "--quiet", commit);
  if (!result.code) return null;
  return contains(repo, commit, ref)
    ? `${base} is checked out in ${dir} with edits in the same files. Commit or move them, then run this again.\n${result.err}`
    : "moved";
}

// Pull requests

const gh = (args, input) => tryRun("gh", args, { input });
const ghJson = (args) => {
  const result = gh(args);
  return result.code ? fail(`gh ${args.slice(0, 2).join(" ")} failed: ${result.err}`) : JSON.parse(result.out);
};
const FIELDS = "state,headRefOid,mergeable,mergeStateStatus,mergeCommit,statusCheckRollup,url";
const view = (config, landing) => ghJson(["pr", "view", landing.pr, "--repo", config.github, "--json", FIELDS]);

/** Returns true when something landed or the base moved, so the caller looks again. */
async function publish(root, id, repo, config, landing, batch, mode, out) {
  const run = loadRun(root, id);
  const changes = batch.members.map((member) => get(run, member.id));
  const words = text.pullRequestText(run, changes, config, short(batch.final));
  let commit = landing.commit;
  const push = async (next) => {
    const remote = tryGit(repo, "ls-remote", config.remote, `refs/heads/${landing.branch}`).out.split("\t")[0];
    if (remote !== next) {
      if (remote && !landing.tries.includes(remote))
        fail(
          `${landing.branch} on ${config.remote} has commits that TeamLead did not push (${short(remote)}). Look at the pull request before anything else lands.`,
        );
      // Recorded first, so a push whose reply is lost is still recognized as ours.
      landing = await note(root, id, repo, { pushed: next });
      git(
        repo,
        "push",
        "--quiet",
        `--force-with-lease=refs/heads/${landing.branch}:${remote}`,
        config.remote,
        `${next}:refs/heads/${landing.branch}`,
      );
      if (landing.pr)
        gh(["pr", "edit", landing.pr, "--repo", config.github, "--title", words.title, "--body-file", "-"], words.body);
    }
    commit = next;
  };
  // T3 wakes the lead when something happens on a watched pull request. One call is enough for its whole life.
  const watch = async (message) => {
    out.notes.push(message);
    if (landing.watched) return;
    out.calls.push(text.call("watch_pull_request", { url: landing.pr, until: "merged" }));
    await note(root, id, repo, { watched: true });
  };
  await push(commit);
  if (!landing.pr) {
    const open = ghJson([
      "pr",
      "list",
      "--repo",
      config.github,
      "--head",
      landing.branch,
      "--state",
      "open",
      "--json",
      "url",
    ])[0]?.url;
    const made = open
      ? null
      : gh(
          [
            "pr",
            "create",
            "--repo",
            config.github,
            "--base",
            config.base,
            "--head",
            landing.branch,
            "--title",
            words.title,
            "--body-file",
            "-",
          ],
          words.body,
        );
    if (made?.code) fail(`Could not open the pull request for ${landing.branch}: ${made.err}`);
    landing = await note(root, id, repo, { pr: open ?? made.out.split("\n").at(-1) });
    out.calls.push(text.call("link_pull_request", { url: landing.pr }));
  }

  const workflows = tryGit(repo, "grep", "-lE", "pull_request|push", commit, "--", ".github/workflows").out.length > 0;
  for (const started = Date.now(); ; await sleep(2000)) {
    const pull = view(config, landing);
    const waited = Date.now() - started;
    if (pull.state !== "OPEN") return true;
    const checks = (pull.statusCheckRollup ?? []).map((entry) => ({
      name: entry.name ?? entry.context,
      result: entry.conclusion || entry.state || "PENDING",
    }));
    const failed = checks.filter((entry) => /FAILURE|ERROR|TIMED_OUT|STARTUP|ACTION_REQUIRED/.test(entry.result));
    const running = checks.filter((entry) =>
      /PENDING|QUEUED|IN_PROGRESS|EXPECTED|WAITING|REQUESTED/.test(entry.result),
    );
    const settling =
      pull.headRefOid !== commit ||
      pull.mergeStateStatus === "UNKNOWN" ||
      (workflows && !checks.length && waited < 20_000);
    if (failed.length) {
      await note(root, id, repo, { status: "blocked" });
      out.decisions.push(
        `Checks failed on ${landing.pr}: ${failed.map((entry) => entry.name).join(", ")}. Read their logs. If one of ${batch.members.map((member) => member.id).join(", ")} caused it: ${text.tl('retry ID "what failed and why"')}. If the owner says to merge anyway, merge the pull request yourself and run this again.`,
      );
      return false;
    }
    if (running.length || settling) {
      if (settling && !running.length && waited < 45_000) continue;
      await note(root, id, repo, { status: "ci" });
      await watch(`The checks are running on ${landing.pr}.`);
      return false;
    }
    if (pull.mergeStateStatus === "DIRTY") return true;
    if (pull.mergeStateStatus === "BEHIND") {
      await push(batch.final);
      await note(root, id, repo, { commit: batch.final });
      continue;
    }
    if (mode === "ask") {
      await note(root, id, repo, { status: "ask" });
      const number = landing.pr.split("/").at(-1);
      await watch(
        `Ready for the owner: ${landing.pr} with ${changes.map((change) => change.title).join("; ")}. After their yes: ${text.call("pull_request_merge", { repository: config.github, number: Number(number), expectedHeadSha: commit })}`,
      );
      return false;
    }
    if (pull.mergeStateStatus === "BLOCKED") {
      await note(root, id, repo, { status: "blocked" });
      await watch(`GitHub does not allow merging ${landing.pr} yet, usually because it requires an approving review.`);
      return false;
    }
    // Merge only onto the base that was checked. If it moved in the last seconds, look again first.
    if (!contains(repo, batch.final, fetchBase(repo, config))) return true;
    const merged = gh([
      "pr",
      "merge",
      landing.pr,
      "--repo",
      config.github,
      mergeMethod(config),
      "--match-head-commit",
      commit,
    ]);
    for (let tries = 0; tries < 10; tries++, await sleep(1500))
      if (view(config, landing).state === "MERGED") return true;
    await note(root, id, repo, { status: "blocked" });
    await watch(`GitHub has not merged ${landing.pr} yet. ${merged.err}`.trim());
    return false;
  }
}

function mergeMethod(config) {
  const allowed = ghJson([
    "repo",
    "view",
    config.github,
    "--json",
    "mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed",
  ]);
  return allowed.mergeCommitAllowed ? "--merge" : allowed.squashMergeAllowed ? "--squash" : "--rebase";
}

async function settle(root, id, repo, config, landing, pull, out) {
  const commit = pull?.mergeCommit?.oid ?? landing.commit;
  const base = fetchBase(repo, config);
  await update(root, id, (run) => {
    Object.assign(openLanding(run, repo), { state: "landed", status: null, landedAt: now(), landed: commit });
    for (const member of landing.members) {
      const change = get(run, member.id);
      Object.assign(change, { pr: landing.pr ?? null, landed: commit });
      to(change, "landed");
    }
    if (config.check && knownCheck(repo, base, config)?.status !== "passed")
      run.verify = [...(run.verify ?? []), { repo, commit: base }];
  });
  out.landed.push(...landing.members.map((member) => member.id));
  if (landing.pr) out.pulls.push(landing.pr);
}

/** Checks a base branch that ended up different from what was tested, because someone else merged at the same moment. */
export async function verify(root, id, out) {
  for (const { repo, commit } of loadRun(root, id).verify ?? []) {
    const config = settings(repo, loadRun(root, id).land);
    const result = await locked(landingFolder(repo) + ".lock", () => check(repo, config, commit), { wait: 1000 });
    if (result.status === "running")
      return void (out.again = `Checking ${config.base} after the landing, because it also received other changes.`);
    await update(root, id, (run) => void (run.verify = run.verify.filter((entry) => entry.commit !== commit)));
    if (result.status === "failed")
      out.decisions.push(
        `${config.base} fails the checks after landing together with someone else's change. Log: ${result.log}\nPlan a change that repairs it.`,
      );
  }
}

const closed = (root, id, landing) =>
  update(root, id, (run) => {
    openLanding(run, landing.repo).state = "closed";
    for (const member of landing.members) {
      const change = get(run, member.id);
      if (change.state !== "passed") continue;
      change.why = `Its pull request was closed without merging: ${landing.pr}`;
      to(change, "stuck");
    }
  });
