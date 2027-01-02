// Puts passed changes on the base branch: combine them, check the combination once, publish, confirm.
// Everything is worked out again from Git and the pull request on each call, so an interrupted landing continues.
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { settings, setupFor } from "./config.mjs";
import { docsOnly } from "./docs.mjs";
import {
  contains,
  destinationOf,
  fetchBase,
  git,
  head,
  linked,
  merge,
  MOVE_RUN,
  short,
  tryGit,
  tryRun,
  worktrees,
} from "./git.mjs";
import {
  checkTree,
  closePull,
  jobIn,
  knownCheck,
  knownHook,
  landingFolder,
  landingState,
  mergePull,
  openPull,
  prepare,
  progress,
  push,
  renew,
  runHook,
  said,
  sending,
  sent,
  setupFails,
  stopJobs,
  tail,
} from "./jobs.mjs";
import { inOrder } from "./plan.mjs";
import { agreed, flaked, INACTIVE, squashes, to } from "./status.mjs";
import { fail, loadRun, locked, now, Problem, sleep, update } from "./store.mjs";
import * as text from "./text.mjs";

/** Only one command at a time uses a repository's landing checkout. */
const inFolder = (repo, fn, wait = 15_000) =>
  locked(landingFolder(repo) + ".lock", fn, {
    wait,
    busy: `Another landing is running in ${repo}. Run this again in a minute.`,
  });

/** Whether something is on its way, after giving a go a moment to tell how it ended. A push can outlive its go. */
export async function landingNow(root, id, repo) {
  const look = () => {
    const landing = openLanding(loadRun(root, id), repo);
    // While its pull request is being closed, nothing of it can land any more.
    return Boolean(landing && landing.status !== "closing" && (landing.status === "sent" || sent(repo)));
  };
  return inFolder(repo, look, 5000).catch((error) => (error instanceof Problem ? look() : Promise.reject(error)));
}

const get = (run, id) => run.changes.find((change) => change.id === id);
const names = (members) => members.map((member) => member.id).join(", ");
const openLanding = (run, repo) => run.landings.find((landing) => landing.repo === repo && landing.state === "open");

/** Whether things may land in a repository now. */
const mayLand = (run, repo) => run.phase === "active" && agreed(run, repo);

/**
 * Whether a batch is still what this pass found: nobody stopped or moved the run, gave its remote another address, or
 * dropped or changed a member.
 */
const stands = (run, { repo, place, config: { remote, to } }, { members }) =>
  mayLand(run, repo) &&
  isDeepStrictEqual(run.places[repo], place) &&
  (!remote || destinationOf(repo, remote).to === to) &&
  members.every(({ id, head }) => get(run, id).state === "passed" && get(run, id).head === head);

/** A commit of the base branch, or of changes that are combined on it, together with one more change. */
export const combine = (run, onto, change) => {
  const base = linked(change.repo, onto, change.head, squashes(run, change.repo));
  return merge(change.repo, base, change.head, text.mergeMessage(run, change));
};

/** What applies to a repository in a run. Its remote has to lead where the owner approved, whatever it is called. */
function approved(repo, run) {
  const config = settings(repo, run);
  const { remote, to } = run.places[repo];
  // Where nothing can land any more, only what is left of a landing has to be put away.
  const active = run.changes.some((change) => change.repo === repo && !INACTIVE.includes(change.state));
  if (active && config.to !== to)
    fail(`${remote} is ${config.to} now, and the owner approved ${to}. If that is a mistake, set it back. ${MOVE_RUN}`);
  return config;
}

// Check each submission as well as the combined result. A mixed batch can cancel out a code edit.
function docsBatch(run, repo, members, base, commit) {
  return (
    members.every(({ id, head }) => {
      const change = get(run, id);
      return change.head === head && change.risk !== "high" && docsOnly(repo, change.reviewBase, head);
    }) && docsOnly(repo, base, commit)
  );
}

/** Lands what has passed in one repository. Puts calls, decisions and notes for the lead into out. */
export async function land(root, id, repo, out) {
  const run = loadRun(root, id);
  const passed = run.changes.some((change) => change.repo === repo && change.state === "passed");
  if (!passed && !openLanding(run, repo)) return;
  await inFolder(repo, () => landAll({ root, id, repo, out }));
}

/**
 * The functions below share `at`: { root, id, repo, out, config, place, base }, with the commit of the base branch that
 * this pass works on. Each of them can take minutes, so what it finds only counts for what is still as it was: the owner
 * can stop or move the run or drop a change meanwhile.
 */
async function landAll(given) {
  const { root, id, repo, out } = given;
  let first = null; // What the last pass found to land before everything else.
  // Each pass lands a batch, sends a change back or starts over on a newer base. The limit only stops a runaway loop.
  for (let pass = 0; pass < 20; pass++) {
    // What is on its way decides first, also when the go that sent it was cut off.
    const job = await sending(repo);
    if (job) return void (out.again = `${job.what} is under way (${progress(job)}).`);
    const run = loadRun(root, id);
    const landing = openLanding(run, repo);
    if (!mayLand(run, repo) && !landing) return;
    const config = approved(repo, run);
    const base = fetchBase(repo, config);
    const at = { ...given, config, place: run.places[repo], base };
    if (landing?.published && !landing.pr) Object.assign(landing, await findPull(at, landing));
    // What has happened is recorded in a stopped run too.
    if (landing && (await conclude(at, run, landing))) continue;
    if (landing?.status === "sent") Object.assign(landing, await note(at, { status: "checking" })); // It did not arrive.
    if (!mayLand(run, repo)) return;

    if (first && !stands(run, at, { members: first })) first = null; // One of them was dropped or goes back.
    const batch = await choose(at, run, landing, first);
    first = null;
    if (!batch) continue;
    if (!batch.members.length) {
      const found = await blame(at, run, batch);
      if (!found) return;
      first = found.first;
      continue;
    }
    const own = kept(config, landing);
    const joined = own && !batch.members.every(({ id }) => own.includes(id));
    if (landing?.published && (joined || !contains(repo, batch.commit, landing.published.commit))) {
      await withdraw(at, landing, "What is ready to land now differs from it, so a new one takes its place.");
      continue;
    }

    at.skipChecks =
      config.check &&
      docsBatch(run, repo, batch.members, base, batch.final) &&
      (batch.commit === batch.final || docsOnly(repo, batch.onto, batch.commit)) &&
      !needsBuild(config, batch, landing);
    const result = at.skipChecks ? { status: "passed" } : await check(config, batch.final);
    if (result.status !== "running" && !wanted(at, batch)) continue;
    if (result.status === "running") {
      await note(at, { ...batch, status: "checking" });
      out.again = `Checking ${names(batch.members)} together with the current ${config.base} (${progress(result)}).`;
      return;
    }
    if (result.status === "failed" || leftovers(config, base, result).length) {
      const found = await blame(at, run, batch);
      if (!found) return;
      first = found.first;
      continue;
    }
    if (result.flaky) await update(root, id, (fresh) => flaked(fresh, names(batch.members), result.failedLog));

    const saved = await note(at, batch);
    if (contains(repo, base, batch.final)) continue; // Someone already merged it.
    if (config.land === "local" || config.land === "push") {
      const problem = config.land === "push" ? await pushBase(at, batch) : await moveLocal(at, batch);
      if (problem === "wait") return;
      if (problem === "again") continue;
      await note(at, problem ? { status: "blocked" } : { commit: batch.final });
      if (!problem) continue;
      out.decisions.push(problem);
      return;
    }
    if (!(await publish(at, saved, batch))) return;
  }
  const run = loadRun(root, id);
  const pr = openLanding(run, repo)?.pr;
  out.decisions.push(
    `Landing in ${repo} did not finish after 20 tries${pr ? `. Open ${pr} to see what GitHub says` : `, because ${run.places[repo].base} keeps moving`}. Then run ${text.tl("go")} again.`,
  );
}

/**
 * Whether a batch may still land where this pass would put it, without bringing back what the owner took off there. The
 * run is read last, because a lot can happen to it during a fetch.
 */
const wanted = (at, batch) =>
  contains(at.repo, fetchBase(at.repo, at.config), at.base) && stands(loadRun(at.root, at.id), at, batch);

/** Whether the base branch has what a landing was made for. After a merge GitHub can need a moment to show it. */
async function arrived({ repo, config, base }, landing, pull) {
  const merged = pull?.state === "MERGED" && (pull.mergeCommit?.oid ?? pull.headRefOid);
  const tries = !merged ? 0 : pull.baseRefName === config.base ? 5 : 1;
  for (let count = 0; ; count++) {
    if (contains(repo, base, landing.commit) || (merged && contains(repo, base, merged))) return true;
    if (count === tries) return false;
    if (count) await sleep(2000);
    base = fetchBase(repo, config);
  }
}

/** Whether changes land somewhere else now than when a landing began. */
const moved = (landing, config) => ["remote", "base", "to"].some((key) => landing[key] !== config[key]);

/** Ends a landing that arrived, was closed or is given up. Returns false while it is still going on. */
async function conclude(at, run, landing) {
  const { root, id, repo, config } = at;
  const pull = landing.pr ? view(landing) : null;
  if (await arrived(at, landing, pull)) {
    await settle(at, landing, pull);
    return true;
  }
  const members = landing.published?.members ?? landing.members;
  if (!pull || pull.state === "OPEN") {
    // One that was planned again after it was dropped has no version yet.
    const dropped = members.map((member) => get(run, member.id)).filter((one) => one.state === "dropped" || !one.head);
    if (!dropped.length && !(moved(landing, config) && mayLand(run, repo))) return false;
    await withdraw(at, landing, dropped.length ? `Dropped: ${names(dropped)}.` : "Changes land somewhere else now.");
    return true;
  }
  const how =
    pull.state !== "MERGED"
      ? "closed without merging"
      : pull.baseRefName !== landing.base
        ? `merged into ${pull.baseRefName}, not into ${landing.base}`
        : `merged, but ${landing.base} does not contain it. Someone may have reset that branch`;
  await update(root, id, (fresh) => {
    openLanding(fresh, repo).state = "closed";
    // TeamLead closed it itself, or the owner wants these in another place. So they still have to land.
    if ((pull.state === "CLOSED" && landing.status === "closing") || moved(landing, config)) return;
    for (const change of members.map((member) => get(fresh, member.id))) {
      if (change.state !== "passed") continue;
      change.why = `Its pull request was ${how}: ${landing.pr}`;
      to(change, "stuck");
    }
  });
  return true;
}

/** Gives a landing up. What was published is never rewritten, so changes that are left get a new pull request. */
async function withdraw(at, landing, why) {
  const { root, id, repo, config, out } = at;
  if (landing.pr) {
    await note(at, { status: "closing" }); // First, because this can be cut off before the end is recorded.
    const job = await closePull(landing.pr, why, config);
    if (job.status === "running") return; // The next look waits for it.
    if (job.status === "failed") fail(`Could not close ${landing.pr}. ${why} ${said(job)}`);
    out.notes.push(`Closed ${landing.pr}. ${why}`);
  }
  await update(root, id, (run) => void (openLanding(run, repo).state = "closed"));
}

/** Where the work of a change itself begins, given a commit that it was built on. */
const ownStart = ({ repo, base }, commit) => (contains(repo, base, commit) ? base : commit);

/** Commits in a change that must not land with it, or null: what the owner took back, or a change that was given up. */
function outdated(run, config, base, change) {
  const { repo, head, from, built = {} } = change;
  const stale = (commit) => commit && contains(repo, head, commit) && !contains(repo, base, commit);
  if (stale(from))
    return { why: `It contains commits that are not on ${config.base} any more.`, since: ownStart(change, from) };
  // What landed somewhere else, before the owner moved the run, still belongs to what was built on it.
  const reverted = ({ landed }) =>
    landed && !contains(repo, base, landed) && !run.landings.some((one) => one.landed === landed && moved(one, config));
  const gone = change.after
    .map((id) => get(run, id))
    .find((one) => {
      const then = built[one.id];
      return stale(then) && (one.state === "dropped" || reverted(one) || !contains(repo, one.head, then));
    });
  if (!gone) return null;
  const why = gone.landed ? `are not on ${config.base} any more` : "will not land";
  return { why: `It contains commits of ${gone.id} that ${why}.`, since: ownStart(change, built[gone.id]) };
}

/** The passed changes of a repository that wait for nothing else, in an order in which they can land. */
function landable(run, repo) {
  const all = [];
  for (const change of inOrder(run.changes)) {
    const settled = (id) => INACTIVE.includes(get(run, id).state) || all.some((other) => other.id === id);
    if (change.repo === repo && change.state === "passed" && change.after.every(settled)) all.push(change);
  }
  return all;
}

/**
 * The changes that nothing may join in an open pull request, or null. With `ask` others review it, and some of them only
 * once.
 */
const kept = ({ land }, landing) =>
  land === "ask" && landing?.pr ? landing.published.members.map(({ id }) => id) : null;

/** The version of a change that something was found out about. */
const version = ({ id, head }) => ({ id, head });

/** Some of the ready changes, with everything that they build on and that has not landed yet. */
function together(ready, ids) {
  const wanted = new Set(ids);
  for (const { id, after } of ready.toReversed()) if (wanted.has(id)) after.forEach((other) => wanted.add(other));
  return ready.filter(({ id }) => wanted.has(id));
}

/**
 * Decides what to land now: every passed change that waits for nothing else, merged onto the base branch.
 * What is being checked already lands first, or nothing would land while more changes keep passing their reviews.
 * A pull request stays as it is, so its checks are not restarted, unless one of its changes has a new version or its
 * checks failed anyway. Then it gets further commits. Where nothing may join it, it waits for its own changes, and what
 * else is ready goes into the next one. `first` is what has to land before everything else.
 * Returns no members when nothing can land now, with `back` to return a change that conflicts to its worker.
 */
async function choose(at, run, landing, first) {
  const { repo, config, base } = at;
  const published = landing?.published;
  const all = landable(run, repo);
  const ids = first?.map(({ id }) => id) ?? kept(config, landing);
  const ready = ids ? together(all, ids) : all;
  if (ids && !first && !ids.every((id) => ready.some((change) => change.id === id))) {
    await note(at, { status: "waiting" });
    return { members: [] };
  }
  const undone = (change) => outdated(run, config, base, change);
  const same = (now, then) => now === then;
  // Where the owner took commits off the base branch, what was put together with them would bring them back.
  const holds = (batch, test) =>
    batch?.onto &&
    contains(repo, base, batch.onto) &&
    batch.members.every(({ id, head }) => ready.some((change) => change.id === id && test(change.head, head)));
  const begun = landing?.status === "checking" && contains(repo, landing.commit, base) && landing.commit;
  const known = begun && knownCheck(begun, config)?.status;
  if (["running", "passed"].includes(known) && holds(landing, same) && !ready.some(undone))
    return { members: landing.members, commit: begun, final: begun, onto: base };

  // A change that repairs failed checks of the pull request has to join it, or neither of them ever lands.
  const open = first || landing?.failed === published?.commit;
  if (holds(published, same) && !(open && ready.length > published.members.length) && !ready.some(undone)) {
    const final = merge(repo, base, published.commit, `Merge ${short(base)} into ${landing.branch}`).commit;
    if (final) return { members: published.members, commit: published.commit, final, onto: published.onto };
  }

  let commit = base;
  const members = [];
  for (const change of ready) {
    const { why, since } = undone(change) ?? {};
    if (why) {
      await sendBack(at, run, change, members, commit, why, since);
      return null;
    }
    const result = combine(run, commit, change);
    if (result.conflicts) {
      const others = members.length ? "changes that landed or are about to land" : "what is now on the base branch";
      const reason = `It conflicts with ${others} in ${result.conflicts.join(", ")}.`;
      // Where GitHub only rebases, it drops merges, and with them how this is resolved.
      const rebases = ["pr", "ask"].includes(config.land) && mergeMethods(config).join() === REBASE;
      const start = rebases && ownStart(change, change.from);
      return { members: [], back: () => sendBack(at, run, change, members, commit, reason, start) };
    }
    members.push(version(change));
    commit = result.commit;
  }
  if (holds(published, (now, then) => contains(repo, now, then)))
    commit = merge(repo, commit, published.commit, `Merge ${landing.branch}`).commit ?? commit;
  return { members, commit, final: commit, onto: base };
}

/**
 * What a check changed in the landing checkout. A generated file would be outdated on the base branch. What the checks
 * of the base branch change as well says nothing about a change.
 */
function leftovers(config, base, job) {
  const usual = knownCheck(base, config)?.left ?? [];
  return (job.left ?? []).filter((file) => !usual.includes(file));
}

/**
 * Decides what follows when nothing can land as it is: a batch failed its checks, a change conflicts and goes `back`, or
 * an open pull request waits. Returns { first } with what has to land before everything else, {} to go on, or nothing
 * when this has to wait.
 */
async function blame(at, run, batch) {
  const { root, id, repo, config, base, out } = at;
  const failed = batch.members.length > 0;
  const ready = landable(run, repo);
  const wait = () =>
    void (out.again = failed
      ? `${names(batch.members)} did not pass the checks together. Finding out which change causes it.`
      : `Finding out whether a change repairs ${config.base}.`);
  // With `anyway` the lead has let changes start on a branch that fails, and what repairs it can be among them.
  const own = failed || (run.anyway && ready.length) ? await baseCheck(at, base) : null;
  if (own?.status === "running") return wait();
  if (own?.status === "failed") {
    // Only what repairs it can land there: everything that is ready together, or one change with what it builds on.
    for (const some of run.anyway ? [ready, ...ready.map(({ id }) => together(ready, [id]))] : []) {
      const commit = some.reduce((onto, change) => onto && combine(run, onto, change).commit, base);
      const result = commit && (await check(config, commit));
      if (result?.status === "running") return wait();
      if (result?.status === "passed" && !leftovers(config, base, result).length) return { first: some.map(version) };
    }
    if (!batch.back) {
      const why = text.repairBase(config, own, tail(own.log, 15));
      return void out.decisions.push(`The checks fail on ${config.base} itself, so nothing can land. ${why}`);
    }
  }
  if (batch.back) {
    // These checks can take minutes. What is ready or on the base branch by then can be what repairs it.
    const now = () => landable(loadRun(root, id), repo).map(version);
    if (!own || (fetchBase(repo, config) === base && isDeepStrictEqual(now(), ready.map(version)))) await batch.back();
    return {};
  }
  if (!failed) return null;
  let onto = base;
  for (const [index, member] of batch.members.entries()) {
    const last = index === batch.members.length - 1;
    const commit = last ? batch.final : (combine(run, onto, get(run, member.id)).commit ?? onto);
    // A failure can have had another cause that is repaired by now, when the base branch was checked or this change was
    // submitted again since.
    const known = knownCheck(commit, config);
    const again = known?.status === "failed" && [own.at, get(run, member.id).log.at(-1)[0]].some((at) => known.at < at);
    const result = await check(config, commit, { again });
    if (result.status === "running") return wait();
    const left = leftovers(config, base, result);
    if (result.status === "failed" || left.length) {
      const earlier = batch.members.slice(0, index);
      const company = `${earlier.length ? `${names(earlier)} and ` : ""}the current ${config.base}`;
      const failure = get(run, member.id).checked
        ? contains(repo, member.head, onto)
          ? "The checks pass in your checkout but fail in a fresh one at the same commit. A file that Git ignores can be why."
          : `The checks pass on your branch but fail together with ${company}. If they also pass with all of that in your checkout, a file that Git ignores can be why.`
        : `The checks fail together with ${company}.`;
      const reason = left.length
        ? `The checks pass together with ${company} but change ${left.join(", ")}, which would be outdated there.`
        : `${failure} Log: ${result.log}.`;
      await sendBack(at, run, member, earlier, onto, reason);
      return {};
    }
    onto = commit;
  }
  return {}; // It passed this time.
}

/**
 * Returns a change to its worker, to be made to work on top of everything it has to land with. With `since` only its
 * commits after that one are taken along.
 */
function sendBack(at, run, { id: name, head }, earlier, onto, reason, since) {
  const { root, id, repo, base } = at;
  const commit = since ? onto : linked(repo, onto, head, squashes(run, repo));
  const how = since ? `rebase --onto ${commit} ${since}` : `merge ${commit}`;
  const done = !since && contains(repo, head, commit);
  const modules = tryGit(repo, "cat-file", "-e", `${onto}:.gitmodules`).code === 0;
  const command = `Run "git ${how}"${modules ? ', then "git submodule update --init --recursive"' : ""}`;
  return update(root, id, (fresh) => {
    if (!stands(fresh, at, { members: [...earlier, { id: name, head }] })) return;
    const change = get(fresh, name);
    change.after = [...new Set([...change.after, ...earlier.map((member) => member.id)])];
    change.built = { ...change.built, ...Object.fromEntries(earlier.map((member) => [member.id, member.head])) };
    change.task = `${reason} ${done ? "Correct that" : `${command}, make it work on top of that`} and commit.`;
    change.onto = { commit, how };
    change.from = base; // The worker takes it in now, and the owner can take it back before this is submitted again.
    if (since) change.base = onto;
    change.message = {
      number: (change.message?.number ?? 0) + 1,
      text: `${change.title} cannot land yet.`,
      at: null,
    };
    to(change, "fix", "returned");
  });
}

const NOTED = ["members", "commit", "onto", "status", "published", "pr", "described", "watched", "seen", "failed"];
/**
 * Creates or updates the landing record before anything leaves this machine. `commit` is what was put together, and
 * `onto` the newest commit of the base branch in it. What sends a batch passes it as `sent`, and gets null when that may
 * not land any more. Stop and drop change the run under the same lock, so they are noticed here or see it on its way.
 */
function note(at, news, sent) {
  const { root, id, repo, config } = at;
  const { remote, base, to } = config;
  return update(root, id, (run) => {
    if (sent && !stands(run, at, sent)) return null;
    let landing = openLanding(run, repo);
    if (!landing) {
      const number = run.landings.length + 1;
      const branch = `teamlead/${run.id}.land-${number}`;
      landing = { number, repo, remote, base, to, branch, state: "open", at: now() };
      run.landings.push(landing);
    }
    for (const key of NOTED) if (news[key]) landing[key] = news[key];
    return structuredClone(landing);
  });
}

// Checks

/** What a job says, unless somebody stopped it. Then nothing follows from it, and the next look begins it again. */
const unlessStopped = (job) =>
  job?.exit === null ? fail(`"${job.command}" was stopped before it ended. Log: ${job.log}`) : job;

/**
 * Puts a commit in the landing checkout with everything installed. What ran there before can have left anything, also
 * where nobody looks, and what setup makes can depend on any file of the project. So every check gets a new checkout.
 * Returns what still has to end there first, if anything.
 */
async function place(config, commit) {
  const { repo, check } = config;
  const dir = landingFolder(repo);
  const old = jobIn(dir);
  // A command that was corrected meanwhile does not have to end.
  const meant = [check, setupFor(config, tryGit(dir, "rev-parse", "HEAD").out)];
  if (old && old.kind !== "hook" && !meant.includes(old.command)) await stopJobs(dir);
  const job = jobIn(dir);
  // Another landing may need what runs here. Its result is kept, so waiting gets everyone further.
  if (job && (job.kind === "hook" || head(dir) !== commit)) return job;
  if (!job && !["new", "setup"].includes(landingState(config, commit))) renew(repo, commit);
  const ready = unlessStopped(await prepare(dir, config));
  if (ready?.status === "failed")
    fail(
      `Preparing a fresh checkout failed (${ready.command}). Log: ${ready.log}\n\n${tail(ready.log, 15)}\n\nCorrect it with ${text.tlConfig(repo, 'setup "..."')}, or repair this machine. Then run ${text.tl("go")}.`,
    );
  return ready?.status === "running" ? ready : null;
}

/**
 * Checks one commit in the landing checkout. That it passed in its worker's does not count, because files that Git
 * ignores can be why. A failure is repeated once, so an unstable test does not reject a change.
 */
async function check(config, commit, { again } = {}) {
  if (!config.check) return { status: "passed" };
  const known = knownCheck(commit, config);
  if (!again && (known?.status === "passed" || (known?.status === "failed" && known.failures > 1))) return known;
  const attempt = async (options) =>
    (await place(config, commit)) ??
    unlessStopped(await checkTree(landingFolder(config.repo), commit, config, { retry: 2, ...options }));
  const job = await attempt({ again });
  return job.status === "failed" && job.failures === 1 ? attempt() : job;
}

const shown = new Set(); // Failures of a base branch that this command reports. Only the next one repeats them.

/**
 * The checks of the base branch alone. A failure is reported once. When the lead asks again, something was
 * probably repaired outside Git, so the checks run again.
 */
async function baseCheck({ root, id, config }, base) {
  const known = knownCheck(base, config);
  const again = known?.status === "failed" && known.at === loadRun(root, id).shown && !shown.has(known.at);
  const result = await check(config, base, { again });
  if (result.status === "failed") {
    shown.add(result.at);
    await update(root, id, (run) => void (run.shown = result.at));
  }
  return result;
}

/** The commit new work starts from, or null while the base branch is known to fail its checks. */
export async function startingPoint(root, id, repo, out) {
  const run = loadRun(root, id);
  const config = approved(repo, run);
  const base = fetchBase(repo, config);
  if (!config.check || run.anyway) return base;
  const known = knownCheck(base, config);
  // Work may begin while the branch is checked for the first time, but not while a known failure is looked at again.
  const broken = known ? known.status === "failed" : setupFails(landingFolder(repo), config, base);
  if (!broken && !(known?.status === "running" && run.shown)) return base;
  const result = await inFolder(repo, () => baseCheck({ root, id, config }, base));
  if (result.status === "passed") return base;
  if (result.status === "running") out.again = `Checking ${config.base} again.`;
  else
    out.decisions.push(
      `The checks already fail on ${config.base}, before any change. ${text.repairBase(config, result, tail(result.log, 15))}\nIf one of the planned changes repairs the branch: ${text.tl("go --anyway")}`,
    );
  return null;
}

/**
 * Checks the base branch in the background, so a broken command or branch shows before anyone builds on it. The lock
 * is free between looks, and each look follows what was corrected or stopped since.
 */
export async function checkBase(root, id, repo, approvalCount) {
  for (let commit; ; await sleep(2000)) {
    const run = loadRun(root, id);
    approvalCount ??= run.approvals.length;
    const config = approved(repo, run);
    if (!config.check || !["draft", "active"].includes(run.phase)) return;
    commit ??= fetchBase(repo, config);
    const result = await inFolder(repo, () => {
      // Stop and continue can both happen between looks or while waiting for this checkout.
      const fresh = loadRun(root, id);
      if (fresh.approvals.slice(approvalCount).some((entry) => entry.phase === "stopped")) return;
      return check(config, commit);
    });
    if (result?.status !== "running") return;
  }
}

/** Checks a base branch that ended up different from what was tested, because someone else merged at the same moment. */
export async function verify(root, id, out) {
  const run = loadRun(root, id);
  for (const { repo, commit } of run.verify ?? []) {
    const config = approved(repo, run);
    const result = await inFolder(repo, () => check(config, commit));
    if (result.status === "running")
      return void (out.again = `Checking ${config.base} after the landing, because it also received other changes.`);
    await update(root, id, (fresh) => void (fresh.verify = fresh.verify.filter((entry) => entry.commit !== commit)));
    if (result.status === "failed")
      out.decisions.push(
        `${config.base} fails the checks after landing together with someone else's change. Log: ${result.log}\nPlan a change that repairs it.`,
      );
  }
}

// Pushing

// If a hook failed without the build, go through the ordinary checks on the next pass.
// Keep following the check even when it or the second hook outlives this command.
function needsBuild(config, batch, landing) {
  const branch = config.land === "push" ? config.base : landing?.branch;
  if (config.land === "local" || !branch) return false;
  const retry = (commit) => {
    const hook = knownHook(commit, branch, config);
    return hook && ((hook.status === "failed" && hook.reported) || knownCheck(commit, config));
  };
  return retry(batch.final) || (batch.commit !== batch.final && retry(batch.commit));
}

// What Git prints when a branch is not where a push expects it.
const MOVED = /^ ! \[.*\((stale info|non-fast-forward|fetch first|cannot lock ref|failed to update ref)/m;

/**
 * Whether a commit may go to a branch as far as the project's pre-push hook is concerned. A hook looks at the files
 * around it and can need what was built, so it runs in the landing checkout as the check of this commit left it.
 * Returns false when this has to be looked at again, and then out says whether something has to end first.
 */
async function hookAllows(at, commit, branch) {
  const { repo, config, out } = at;
  if (!fs.existsSync(git(repo, "rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-push"))) return true;
  const known = knownHook(commit, branch, config);
  // It begins now, unless it has begun for this push already. It can need what the checks built, which may be gone.
  if ((!known || known.reported) && !["check", "hook"].includes(landingState(config, commit))) {
    const again = knownCheck(commit, config)?.status === "passed";
    const ready = config.check && !at.skipChecks ? await check(config, commit, { again }) : await place(config, commit);
    if (ready?.status === "running")
      out.again = `Preparing the checkout for the pre-push hook of ${repo} (${progress(ready)}).`;
    if (ready && ready.status !== "passed") return false; // When its checks fail this time, the next look finds out why.
  }
  const job = await runHook(commit, branch, config);
  if (job.status === "running") out.again = `${job.what} is at work (${progress(job)}).`;
  // One that was stopped from outside has no exit code.
  if (job.status === "running" || (job.status === "failed" && (job.exit === null || MOVED.test(said(job)))))
    return false;
  if (job.status === "passed") return true;
  if (at.skipChecks) return false; // The hook may need what the checks build.
  await note(at, { status: "blocked" });
  return fail(
    `Running the pre-push hook of ${repo} for ${config.remote}/${branch} failed:\n${said(job)}\nIt runs in a new checkout here. If it lacks something, add that to setup: ${text.tlConfig(repo, 'setup "..."')}`,
  );
}

/**
 * Puts a batch on the base branch of the remote. Returns null when it is there, "wait" when something has to end first,
 * "again" when this has to be worked out once more, or what is wrong.
 */
async function pushBase(at, batch) {
  const { repo, config, base: before, out } = at;
  const { remote, base } = config;
  const commit = batch.final;
  if (!(await hookAllows(at, commit, base))) return out.again ? "wait" : "again";
  if (!(await note(at, { status: "sent" }, batch))) return "again";
  const job = await push(commit, base, config, before);
  if (job.status === "running") return "again";
  if (contains(repo, fetchBase(repo, config), commit)) return null; // Also when only the answer was lost.
  if (job.status === "failed")
    return MOVED.test(said(job)) ? "again" : `Pushing to ${remote}/${base} was refused:\n${said(job)}`;
  return `${short(commit)} was pushed to ${remote}/${base}, but fetching ${base} from ${remote} does not show it. Find out where the push went, then run ${text.tl("go")} again.`;
}

const PLAIN = ["--no-tags", "--no-recurse-submodules", "--no-write-fetch-head"];
/**
 * Puts a batch on a local base branch and returns the same. Git itself refuses when that would overwrite files of the
 * owner that are not committed.
 */
async function moveLocal(at, batch) {
  const { repo, base: before } = at;
  const { base } = at.config;
  const commit = batch.final;
  const ref = `refs/heads/${base}`;
  if (!(await note(at, { status: "sent" }, batch))) return "again";
  if (git(repo, "rev-parse", ref) !== before) return "again"; // What the owner did in the meantime stays.
  const dir = worktrees(repo).find(({ branch }) => branch === ref)?.dir;
  // Nothing of the owner's own settings may hide or repeat anything here. A fetch also refuses while a rebase is under
  // way that will set the branch at its end.
  const result = dir
    ? tryGit(dir, "merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "--quiet", commit)
    : tryGit(repo, "fetch", "--quiet", ...PLAIN, ".", `${commit}:${ref}`);
  if (!result.code) return null;
  if (!contains(repo, commit, ref)) return "again";
  return dir
    ? `${base} is checked out in ${dir}, and this would overwrite files there that are not committed. Commit or move them, then run this again.\n${result.err}`
    : `Git does not move ${base} now. A rebase or bisect that was begun on it has to end first, then run this again.\n${result.err}`;
}

// Pull requests

const gh = (args, input) => tryRun("gh", args, { input });
const ghJson = (args) => {
  const result = gh(args);
  return result.code ? fail(`gh ${args.slice(0, 2).join(" ")} failed: ${result.err}`) : JSON.parse(result.out);
};
const FIELDS = "state,baseRefName,headRefOid,mergeStateStatus,mergeCommit,statusCheckRollup";
// A pull request is named by its address, because a run can land somewhere else than when it was opened.
const view = (landing) => ghJson(["pr", "view", landing.pr, "--json", FIELDS]);

/**
 * Brings a commit to the landing branch, unless someone else put commits there. Returns false when it takes longer, or
 * when it may not land any more.
 */
async function pushLanding(at, landing, batch, commit) {
  const { repo, config, base } = at;
  const ref = `refs/heads/${landing.branch}`;
  const remote = tryGit(repo, "ls-remote", config.remote, ref).out.split("\t")[0];
  if (remote === commit) return true;
  if (remote && !contains(repo, commit, remote))
    fail(
      `${landing.branch} on ${config.remote} has commits that TeamLead did not push (${short(remote)}). "Update branch" on GitHub adds one too. If they belong there, merge ${landing.pr ?? "the branch"} yourself and run ${text.tl("go")}. If not, close it and run that, and TeamLead opens a new one when its changes are sent again.`,
    );
  if (!(await hookAllows(at, commit, landing.branch))) return false;
  const onto = commit === batch.final ? base : batch.onto;
  // First, because the reply can be lost.
  if (!(await note(at, { published: { commit, members: batch.members, onto } }, batch))) return false;
  const job = await push(commit, landing.branch, config);
  if (job.status === "failed") fail(`Pushing ${landing.branch} to ${config.remote} was refused:\n${said(job)}`);
  return job.status === "passed";
}

/** Notes the pull request of a landing and has T3 show it. */
function notePull(at, news) {
  at.out.calls.push(text.call("link_pull_request", { url: news.pr }));
  return note(at, news);
}

/**
 * Opens the pull request for what was pushed, or has the open one name what was added to it. Returns null when it takes
 * longer.
 */
async function present(at, landing, commit, words) {
  const { branch, pr, described } = landing;
  if (pr && described === commit) return landing;
  if (pr) {
    const edited = gh(["pr", "edit", pr, "--title", words.title, "--body-file", "-"], words.body);
    return edited.code ? landing : note(at, { described: commit }); // Nothing waits for it. The next look tries it again.
  }
  const job = await openPull(branch, words, at.config);
  if (job.status === "running") return null;
  const urls = said(job).match(/https:\S+\/pull\/\d+/g);
  if (job.status === "failed" || !urls) fail(`Could not open the pull request for ${branch}: ${said(job)}`);
  return notePull(at, { pr: urls.at(-1), described: commit });
}

/** Finds the pull request of a landing branch that a go opened before it was cut off, whatever became of it since. */
async function findPull(at, landing) {
  const query = ["--repo", landing.to, "--head", landing.branch, "--state", "all", "--json", "url"];
  const pr = ghJson(["pr", "list", ...query])[0]?.url;
  return pr ? notePull(at, { pr }) : landing;
}

/** What GitHub says about the checks of a pull request, by the names of the ones that matter. */
function readChecks(pull) {
  const named = (pattern) =>
    (pull.statusCheckRollup ?? [])
      .filter((entry) => pattern.test(entry.conclusion || entry.state || "PENDING"))
      .map((entry) => entry.name ?? entry.context);
  const settled = ["CLEAN", "HAS_HOOKS"].includes(pull.mergeStateStatus);
  return {
    failed: named(settled ? /FAILURE|ERROR|TIMED_OUT/ : /FAILURE|ERROR|TIMED_OUT|ACTION_REQUIRED|CANCELLED|STALE/),
    running: named(/PENDING|QUEUED|IN_PROGRESS|EXPECTED|WAITING|REQUESTED/),
  };
}

// Where other services than GitHub's own are told how to check a pull request.
const OTHER_CI = [
  ".circleci",
  ".buildkite",
  ".semaphore",
  ".travis.yml",
  ".cirrus.yml",
  ".drone.yml",
  "azure-pipelines.yml",
  "appveyor.yml",
  "Jenkinsfile",
];

/** Publishes a checked batch and merges it when GitHub agrees. Returns true when the caller should look again. */
async function publish(at, landing, batch) {
  const { root, id, repo, config, base, out } = at;
  const run = loadRun(root, id);
  const changes = batch.members.map((member) => get(run, member.id));
  const words = text.pullRequestText(run, changes, config, short(batch.final), at.skipChecks);
  const asks = config.land === "ask";
  let { commit } = landing;
  if (!(await pushLanding(at, landing, batch, commit))) return !out.again;
  if (!landing.pr && !wanted(at, batch)) return true; // The push can have taken long.
  landing = await present(at, landing, commit, words);
  if (!landing) return true;
  /** Leaves the pull request with a reason. T3 wakes the lead when something happens on it, if the lead watches it. */
  const leave = async (status, message, list = out.notes) => {
    await note(at, { status, watched: true, seen: commit });
    list.push(message);
    if (asks) out.notes.push(text.pullRules(config));
    const until = asks ? "checks" : "merged"; // How long T3 shows this thread as working.
    const watch = text.call("watch_pull_request", { url: landing.pr, until });
    if (landing.watched)
      out.notes.push(`Only T3 can wake you for this. If this thread does not watch it yet: ${watch}`);
    else out.calls.push(watch);
    return false;
  };

  // Only the first look at a commit waits for its checks to appear. Many projects have none for pull requests.
  const automated =
    tryGit(repo, "grep", "-lE", "pull_request|push", commit, "--", ".github/workflows").out ||
    tryGit(repo, "ls-tree", "--name-only", commit, "--", ...OTHER_CI).out;
  for (const started = Date.now(); ; await sleep(2000)) {
    const pull = view(landing);
    if (pull.state !== "OPEN") return true;
    if (pull.baseRefName !== config.base)
      return leave(
        "blocked",
        `${landing.pr} goes into ${pull.baseRefName} now, not into ${config.base}. Ask the owner. Then change it back on GitHub, or close it and run ${text.tl("go")}.`,
        out.decisions,
      );
    const waited = Date.now() - started;
    const { failed, running } = readChecks(pull);
    if (failed.length && pull.headRefOid === commit) {
      await note(at, { failed: commit });
      const repair = asks
        ? "have one of their workers repair it as well, because no other change joins this pull request"
        : "plan a change that repairs it, and it joins this pull request";
      return leave(
        "blocked",
        `Checks failed on ${landing.pr}: ${failed.join(", ")}. Read their logs. If one of ${names(batch.members)} caused it: ${text.tl('retry ID "what failed and why"')}. If the cause is older than these changes, ${repair}. If the owner says to merge anyway, merge the pull request yourself and run this again.`,
        out.decisions,
      );
    }
    // GitHub needs a moment after a push to notice the commit, start its checks and work out whether it can merge.
    const settling =
      pull.headRefOid !== commit ||
      pull.mergeStateStatus === "UNKNOWN" ||
      (automated && landing.seen !== commit && !pull.statusCheckRollup?.length && waited < 20_000);
    if (settling && !running.length && waited < 45_000) continue;
    if (running.length) return leave("ci", `Waiting for checks on ${landing.pr}: ${running.join(", ")}.`);
    if (settling) return leave("ci", `GitHub is still working out whether ${landing.pr} can merge.`);
    if (["BEHIND", "DIRTY"].includes(pull.mergeStateStatus)) {
      // The checked merge contains the base branch. If it is there already, the base moved again.
      if (commit === batch.final) return true;
      commit = batch.final;
      if (!(await pushLanding(at, landing, batch, commit))) return !out.again;
      await note(at, { commit, onto: base });
      landing = await present(at, landing, commit, words);
      continue;
    }
    if (!wanted(at, batch)) return true;
    if (asks) {
      const number = Number(landing.pr.split("/").at(-1));
      const merging = text.call("pull_request_merge", { repository: config.github, number, expectedHeadSha: commit });
      const titles = changes.map((change) => change.title).join("; ");
      return leave(
        "ask",
        `Ready for the owner: ${landing.pr} (${titles}). After their yes, or when the project's rules let you merge: ${merging} and then run go.`,
      );
    }
    if (pull.mergeStateStatus === "BLOCKED")
      return leave(
        "blocked",
        `GitHub does not allow merging ${landing.pr} yet, usually because it requires an approving review.`,
      );
    let merged;
    const methods = mergeMethods(config);
    // A rule on the branch can forbid a method that the repository allows. Then the next one is tried.
    for (const method of methods) {
      // Merge only onto the base that was checked. If it moved in the last seconds, look again first.
      if (fetchBase(repo, config) !== base || !(await note(at, { status: "sent" }, batch))) return true;
      merged = await mergePull(landing.pr, commit, method, config);
      if (merged.status !== "failed" || !/not allowed|merge commits|linear/i.test(said(merged))) break;
    }
    if (merged.status === "running") return true;
    const done = merged.status === "passed";
    for (let tries = done ? 10 : 2; tries; tries--, await sleep(1500))
      if (view(landing).state === "MERGED") return true;
    if (done) return leave("ci", `GitHub has not merged ${landing.pr} yet. It can be in a merge queue.`);
    if (/branch was modified/i.test(said(merged))) return true; // Someone pushed at the same moment.
    out.failed = true;
    const rebased =
      methods.join() === REBASE
        ? " This repository only allows rebase merging, and GitHub cannot rebase a branch in which a merge resolved conflicts. The owner can allow squash merging, or merge it by hand."
        : "";
    return leave("blocked", `GitHub did not merge ${landing.pr}: ${said(merged)}${rebased}`, out.decisions);
  }
}

const REBASE = "--rebase";
/** How GitHub may merge here, best first. */
function mergeMethods(config) {
  const allowed = ghJson([
    "repo",
    "view",
    config.github,
    "--json",
    "mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed",
  ]);
  return [
    ...(allowed.mergeCommitAllowed ? ["--merge"] : []),
    ...(allowed.squashMergeAllowed ? ["--squash"] : []),
    ...(allowed.rebaseMergeAllowed ? [REBASE] : []),
  ];
}

/** Records that a landing is on the base branch. */
async function settle({ root, id, repo, config, out }, landing, pull) {
  const commit = pull?.mergeCommit?.oid ?? landing.commit;
  const base = fetchBase(repo, config);
  // What was merged decides. The landing may already list a newer batch that was still being checked.
  const merged = pull?.state === "MERGED" ? pull.headRefOid : landing.commit;
  // Someone may have added commits to it.
  if (tryGit(repo, "cat-file", "-e", `${merged}^{commit}`).code)
    git(repo, "fetch", "--quiet", "--no-tags", config.remote, merged);
  const squashed = contains(repo, base, merged) ? undefined : merged;
  await update(root, id, (run) => {
    Object.assign(openLanding(run, repo), { state: "landed", status: null, landedAt: now(), landed: commit, squashed });
    for (const change of run.changes) {
      if (change.repo !== repo || change.state === "landed" || !change.head) continue;
      if (!contains(repo, merged, change.head)) continue;
      // The owner may merge a version that is being changed again. Then the newer work lands later.
      if (!["passed", "dropped"].includes(change.state)) {
        change.earlier = landing.pr ?? short(commit);
        out.notes.push(
          `An earlier version of ${change.id} landed (${change.earlier}). Its newer work is still to come.`,
        );
        continue;
      }
      Object.assign(change, { pr: landing.pr ?? null, landed: commit });
      to(change, "landed");
      out.landed.push(change.id);
    }
    // Compare with the actual starting point of what was sent. A concurrent code change still needs verification.
    const sent = landing.published ?? landing;
    if (
      config.check &&
      knownCheck(base, config)?.status !== "passed" &&
      !docsBatch(run, repo, sent.members, sent.onto, base)
    )
      run.verify = [...(run.verify ?? []), { repo, commit: base }];
  });
  if (landing.pr) out.pulls.push(landing.pr);
}
