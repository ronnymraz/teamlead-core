// The steps of one change, run by its worker, its reviewers and its judge. Each command says what comes next.
import fs from "node:fs";
import { join, relative, resolve } from "node:path";
import { agentName, family, host, settings } from "./config.mjs";
import { contains, detach, dirty, git, head, linked, merge, resetTo, short, tryGit } from "./git.mjs";
import { checkTree, knownCheck, prepare, progress, stopJobs, tail } from "./jobs.mjs";
import { addReviewer, assign, judgeOf, nextAgent, turnsRisky } from "./plan.mjs";
import {
  CACHE,
  entries,
  fail,
  loadRun,
  mainCheckout,
  now,
  openRuns,
  quote,
  startedIn,
  thisThread,
  update,
} from "./store.mjs";
import { flaked, INACTIVE, inProgress, openFindings, squashes, to, undelivered } from "./status.mjs";
import * as text from "./text.mjs";

const MAX_ROUNDS = 2; // Then the lead looks at the approach. `retry` continues the change.

export const thread = () =>
  thisThread() ?? fail("T3CODE_THREAD_ID is not set. Run this from an agent's own shell in T3 Code.");

/** Finds a change from RUN/CHANGE, or from the thread that already works on it. */
function find(ref) {
  const root = mainCheckout(process.cwd()) ?? fail("This is not a Git repository.");
  if (ref) {
    const [id, name] = ref.split("/");
    const run = loadRun(root, id);
    const change = run.changes.find((entry) => entry.id === name) ?? fail(`Run ${id} has no change "${name}".`);
    return { root, run, change };
  }
  const me = thread();
  const mine = openRuns(root).flatMap((run) =>
    run.changes
      .filter((change) => change.thread === me && !INACTIVE.includes(change.state))
      .map((change) => ({ root, run, change })),
  );
  return mine.length === 1 ? mine[0] : fail("Say which change, as RUN/CHANGE.");
}
const again = ({ run, change }) => find(`${run.id}/${change.id}`);

function working(run) {
  if (run.phase === "stopped") fail("The owner stopped this run. Leave your work as it is and end your turn now.");
  if (run.phase !== "active") fail(`This run is ${run.label.toLowerCase()}. There is nothing to do. End your turn.`);
}

/** Loads the change again under the lock, so a decision never rests on old state. */
const edit = ({ root, run, change }, fn) =>
  update(root, run.id, (fresh) => {
    working(fresh);
    return fn(
      fresh.changes.find((entry) => entry.id === change.id),
      fresh,
    );
  });

const mine = (change) => {
  if (change.state === "planned") fail(`${change.id} has not been launched yet. End your turn.`);
  if (change.thread !== thread())
    fail(`Another worker has ${change.id}. Stop here, change nothing and reply "duplicate".`);
};

// Worker

/** Claims a launched change, prepares its checkout and prints the brief. Later calls print where it stands. */
export async function start(ref, attempt = 1) {
  let found = find(ref);
  working(found.run);
  await edit(found, (change, run) => {
    // The launch names its attempt, so a worker from an earlier one cannot claim a change that was handed on.
    if (change.state === "launched" && !change.thread && Number(attempt) === change.attempt) {
      // The lead's chat can have moved to another provider since the plan. Then others have to review what it builds.
      if (change.build === "lead" && change.builder.family !== host()) assign(change, settings(change.repo, run));
      const stage = change.stage ?? "building"; // A new worker takes over where the last one was.
      Object.assign(change, { thread: thread(), host: host(), stage: null });
      to(change, stage, stage === "building" ? "started" : stage);
    }
    mine(change);
    change.seenAt = now();
    if (due(change)) change.told = change.directions.length;
  });
  found = again(found);
  if (!inProgress(found.change)) return next(found);
  const config = settings(found.change.repo, found.run);
  if (!found.change.dir) {
    const place = checkout(found.run, found.change);
    await edit(found, (change) => Object.assign(change, place));
    found = again(found);
  }
  const { run, change } = found;
  if (!change.reviewers.some(text.reviewing) && !change.judge?.startedAt) {
    const job = await prepare(change.dir, config);
    if (job?.status === "running")
      return `Preparing the checkout: ${job.command}\nStill running. Run the same command again.`;
    if (job?.status === "failed")
      fail(
        `Preparing the checkout failed (${job.command}). Log: ${job.log}\n\n${tail(job.log)}\n\nFix it if the cause is in the repository, then run this again. Otherwise: ${text.tlFor(run, change, "ask", ' "what is missing"')}`,
      );
  }
  const brief = text.workerBrief(run, change, config);
  const fresh = change.state === "building" && !openFindings(change).length;
  return fresh ? brief : `${brief}\n\nWHERE IT STANDS\n${next(found)}`;
}

/**
 * The checkout of a repository that T3 made for this agent, or null when the agent sits in someone else's.
 * T3 lays out the repositories of a project like the originals, so the others are found from the one it started in.
 */
function given(run, repo) {
  const taken = [repo, run.leadDir, ...run.changes.map((change) => change.dir)];
  const here = tryGit(startedIn, "rev-parse", "--show-toplevel").out;
  const home = here && !taken.includes(here) && mainCheckout(here);
  const dir = home && resolve(here, relative(home, repo));
  return dir && !taken.includes(dir) && fs.existsSync(dir) && mainCheckout(dir) === repo ? dir : null;
}

const WORK = join(CACHE, "work");
/**
 * Names the folders and the branch of one attempt at a change. Ids hold neither of the separators, so no two can be
 * the same.
 */
const nameOf = (run, { id, attempt }) => `${run.id}_${id}${attempt > 1 ? `.${attempt}` : ""}`;
/** The checkouts that TeamLead itself made for a change, in all its attempts. */
export const ownFolders = (run, { id }) =>
  entries(WORK)
    .filter((name) => name.split(".")[0] === nameOf(run, { id }))
    .map((name) => join(WORK, name));

/** Uses the checkout T3 made for this worker, or makes one. */
function checkout(run, change) {
  const { repo } = change;
  const own = given(run, repo);
  const name = nameOf(run, change);
  const branch = `teamlead/${name}`;
  const dir = own ?? join(WORK, name);
  const exists = tryGit(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).code === 0;
  const from = change.resume ?? change.base;
  if (!own && !fs.existsSync(dir))
    git(repo, "worktree", "add", "--quiet", ...(exists ? [dir, branch] : ["-b", branch, dir, from]));
  else if (git(dir, "branch", "--show-current") !== branch) {
    const edits = dirty(dir);
    if (edits.length) fail(`This checkout already has uncommitted files, so it cannot be used:\n${edits.join("\n")}`);
    git(dir, "switch", "--quiet", ...(exists ? [branch] : ["-c", branch, from]));
  }
  return { dir, branch };
}

/** Whether it is the worker's turn. */
const due = (change) => ["building", "fix"].includes(change.state);
/** Whether the branch has commits that were not submitted. An agent that died can only have set it back. */
const ahead = ({ repo, branch, head }) => !contains(repo, head, `refs/heads/${branch}`);

/** Submits new commits, or says what the change is waiting for. */
export async function finish(ref, slot, { newReviewer } = {}) {
  let found = find(ref);
  working(found.run);
  mine(found.change);
  await edit(found, (change) => void (change.seenAt = now()));
  if (newReviewer) await replaceReviewer(found, slot);
  found = again(found);
  const { change } = found;
  if (due(change)) return undelivered(change) ? start(ref) : submit(found);
  const untouched =
    change.state === "passed" ||
    (change.state === "review" && !change.reviewers.some(text.reviewing)) ||
    (change.state === "judge" && !change.judge.startedAt);
  return untouched && change.branch && ahead(change) ? submit(found) : next(found);
}

/** The commit a reviewer compares with: where the change started, plus any newer base the worker merged in. */
function reviewBase(run, { repo, dir, base }, upstream) {
  if (!upstream) return base;
  // After a rebase onto the base branch, the start is no longer part of the work.
  if (!contains(dir, "HEAD", base)) return upstream;
  const newer = linked(dir, upstream, base, squashes(run, repo));
  return merge(dir, base, newer, "TeamLead review base").commit ?? base;
}

async function submit(found) {
  const { run, change } = found;
  const { dir, onto } = change;
  const config = settings(change.repo, run);
  const edits = dirty(dir);
  if (edits.length)
    fail(
      `Commit or remove these files first, then run this again. Remove what you did not make. A reviewer may have left it.\n${edits.join("\n")}`,
    );
  if (git(dir, "branch", "--show-current") !== change.branch)
    fail(`The checkout is not on ${change.branch}. Put your commits on that branch, then run this again.`);
  const commit = head(dir);
  const apart = onto && !contains(dir, commit, onto.commit);
  // What was confirmed on an older commit may be fixed already. The next review tells.
  const confirmed = (entry) =>
    openFindings(entry).filter((finding) => finding.decision === "fix" && finding.commit === commit);
  // After new direction the same commit is an answer too: the finding may not be real. Then the judge looks again.
  const unfixed = confirmed(change).length && !change.task;
  if (due(change) && commit === change.head && (unfixed || apart)) return next(found);
  if (apart)
    fail(`This has to build on what it lands with. Run "git ${onto.how}", resolve it, commit and run this again.`);
  const ref = config.remote ? `refs/remotes/${config.remote}/${config.base}` : `refs/heads/${config.base}`;
  const upstream = tryGit(dir, "merge-base", commit, ref).out;
  const base = reviewBase(run, change, upstream);
  const files = git(dir, "diff", "-z", "--name-only", "--no-renames", base, commit).split("\0").filter(Boolean);
  if (!files.length)
    fail(
      `This branch has no changes yet. If nothing needs to change, run ${text.tlFor(run, change, "ask", ' "why no change is needed"')}`,
    );
  const checked = config.check ? await runChecks(found, config, commit) : {};
  if (checked.wait) return checked.wait;
  await edit(found, (fresh, whole) => {
    // The checks can take minutes. Meanwhile the lead may have handed the change on, redirected or dropped it, or
    // the same command, sent twice, may have submitted it.
    mine(fresh);
    if (fresh.directions.length !== change.directions.length)
      fail(`The lead has new direction for you. Run ${text.tlFor(run, change, "start")} and continue from there.`);
    if (fresh.state !== change.state || fresh.submitted !== change.submitted) return;
    if (checked.flaky) flaked(whole, change.id, checked.flaky);
    if (fresh.reviewers.length && turnsRisky(fresh, files)) {
      fresh.risk = "high";
      addReviewer(fresh, config, "risk");
    }
    for (const finding of confirmed(fresh)) finding.decision = null;
    const size = text.diffSize(dir, base, commit);
    Object.assign(fresh, { head: commit, reviewBase: base, checked: checked.log ? checked : null, size, onto: null });
    // The newest commit of the base branch in it. An older one that it no longer contains says nothing any more.
    if (upstream && (contains(dir, upstream, fresh.from) || !contains(dir, commit, fresh.from))) fresh.from = upstream;
    // Other people's commits that came in with a merge. They had their own review.
    fresh.foreign = [...new Set([...(fresh.foreign ?? []), upstream, onto?.commit].filter(Boolean))];
    fresh.submitted += 1;
    if (fresh.judge) fresh.judge = { agent: fresh.judge.agent, tries: 1 };
    for (const reviewer of fresh.reviewers) {
      // Everyone who reviews a change sees each version of it. Without a judge, only the reviewer that reported a
      // finding can say that it is not real after all.
      const doubted = !config.judge.length && openFindings(fresh).some((finding) => finding.by === reviewer.slot);
      reviewer.pending = reviewer.head !== commit || doubted;
      Object.assign(reviewer, { startedAt: null, commit: null });
      if (reviewer.pending && reviewer.thread && !text.reachable(reviewer.thread)) reviewer.thread = null;
    }
    if (fresh.reviewers.some((reviewer) => reviewer.pending)) to(fresh, "review");
    else settle(fresh, config);
  });
  return next(again(found));
}

/** Runs the project's checks on a commit. Returns their log, or what to say while they run. */
async function runChecks({ run, change }, config, commit) {
  const { dir } = change;
  const ready = await prepare(dir, config);
  if (ready?.status === "running") return { wait: "The checkout is still being prepared. Run the same command again." };
  if (ready?.status === "failed")
    fail(`Preparing the checkout failed (${ready.command}). Log: ${ready.log}\n\n${tail(ready.log)}`);
  const job = await checkTree(dir, commit, config);
  if (job.status === "running")
    return { wait: `The checks are not done yet: ${progress(job)}. Run the same command again.` };
  if (job.status === "failed") {
    const older = knownCheck(change.base, config);
    const blame =
      older?.status === "failed"
        ? `The checks also fail on ${short(change.base)}, where this branch starts, without your change. Compare with ${older.log}. If it is the same failure and repairing it is not your task, leave it. Commit what you have and run ${text.tlFor(run, change, "ask", ' "the checks fail without my change"')}\n\nOtherwise: `
        : "";
    const how = job.late
      ? `were stopped after ${config.minutes} minutes, the limit set with "config minutes"`
      : `failed (exit ${job.exit ?? "none, the process was stopped"})`;
    fail(
      `The checks ${how}: ${config.check}\nFull log: ${job.log}\n\n${tail(job.log)}\n\n${blame}Fix this, commit and run the same command again. Running it again without a change repeats the checks.`,
    );
  }
  const left = dirty(dir);
  if (left.length)
    fail(
      `The checks changed or created these files:\n${left.join("\n")}\nCommit them if they belong to the change, or ignore or remove them. Then run this again.`,
    );
  return { command: config.check, log: job.log, flaky: job.flaky && job.failedLog };
}

/** What the worker does now. Shared by start and finish. */
function next({ run, change }) {
  // Nobody would wake a lead that built a change itself.
  const go = change.thread === run.lead && `Now run ${text.tlFrom(run, change.repo !== run.root, "go")}`;
  switch (change.state) {
    case "review":
      return text.waitForReview(run, change);
    case "judge":
      return text.waitForJudge(run, change);
    case "building":
    case "fix":
      return text.fixBrief(run, change, openFindings(change));
    case "passed":
    case "landed":
      return `${change.id} is done. ${go || "Reply with one line that says what the change does, then end your turn. The lead lands it."}`;
    default:
      return `The lead has ${change.id} now (${change.why ?? change.label}). ${go || "Reply with one line that says so and end your turn."}`;
  }
}

/** Gives the review or judgment to the next agent on the list, because this one ended without an answer. */
const replaceReviewer = (found, slot) =>
  edit(found, (change) => {
    const config = settings(change.repo, found.run);
    if (["review", "judge"].includes(change.state) && undelivered(change)) {
      // This version will change anyway, so nobody has to look at it in the place of the one that ended.
      if (!ahead(change)) restore(change);
      return settle(change, config);
    }
    const replaced = (before, after, did) =>
      (change.replaced ??= []).push(`${agentName(before)} gave no answer. ${agentName(after)} ${did} instead.`);
    if (change.state === "judge") {
      if (config.saved.judge === "none") return settle(change, config); // Then every finding is fixed.
      const agent = nextAgent(change.judge.agent, config.judge, change.builder, agents(reporters(change)));
      replaced(change.judge.agent, agent, "judged");
      change.judge = { agent, tries: change.judge.tries + 1 };
      return;
    }
    const silent = change.reviewers.filter((reviewer) => reviewer.pending && (!slot || reviewer.slot === slot));
    if (change.state !== "review" || !silent.length) fail("No review is waiting.");
    if (config.saved.reviewer === "none") {
      // Nobody takes their place. What others have said still counts.
      for (const { agent } of silent)
        (change.replaced ??= []).push(`${agentName(agent)} gave no answer, and TeamLead's review was turned off.`);
      change.reviewers = change.reviewers.filter((reviewer) => !silent.includes(reviewer));
      return change.reviewers.some((reviewer) => reviewer.pending) ? null : settle(change, config);
    }
    for (const reviewer of silent) {
      const others = agents(change.reviewers.filter((entry) => entry !== reviewer));
      const agent = nextAgent(reviewer.agent, config.reviewer, change.builder, others);
      replaced(reviewer.agent, agent, "reviewed");
      const same = family(agent) === family(change.builder);
      Object.assign(reviewer, { agent, same, thread: null, startedAt: null, tries: reviewer.tries + 1 });
    }
  });
const agents = (reviewers) => reviewers.map((reviewer) => reviewer.agent);

export async function ask(ref, question) {
  if (!question?.trim()) fail("Say what you need to know.");
  const found = find(ref);
  await edit(found, (change) => {
    mine(change);
    if (INACTIVE.includes(change.state))
      fail(`${change.id} is ${change.label.toLowerCase()}. Put your question in your reply instead and end your turn.`);
    change.why = question.trim();
    to(change, "stuck");
  });
  if (found.change.thread === found.run.lead) return next(again(found));
  return "The lead has your question. Reply with one line that repeats it and end your turn.";
}

// Reviewer and judge

/** Nobody may have added commits to the one under review, both before and after someone looks at it. */
function atReviewedCommit(change, advice) {
  if (!ahead(change)) return;
  const tip = tryGit(change.repo, "rev-parse", `refs/heads/${change.branch}`).out;
  fail(`${change.branch} is at ${short(tip)}, not at ${short(change.head)}. ${advice}`);
}

/** Lets a reviewer or judge begin with the files that were submitted, or go on with what it has begun. */
function begin(change, { slot, startedAt }) {
  const moved = 'The worker has newer commits. End your turn and reply "branch moved".';
  if (startedAt || slot === "risk") atReviewedCommit(change, moved);
  else restore(change, moved);
}

/** Puts the worker's checkout back to the reviewed commit. It was clean when the change was submitted. */
function restore(
  change,
  advice = `If you committed there, undo it and submit again: git -C ${quote(change.dir)} reset --hard ${change.head}\nIf the worker did, end your turn and reply "branch moved".`,
) {
  atReviewedCommit(change, advice);
  git(change.dir, "checkout", "--quiet", "--force", change.branch);
  resetTo(change.dir, change.head);
}

/**
 * Where a reviewer works: normally in the worker's checkout. The second reviewer works at the same time, in the one
 * that T3 made for it, if that is clean and nobody else's. Otherwise TeamLead makes one.
 */
async function stand(run, change, reviewer) {
  if (reviewer.slot !== "risk") return change.dir;
  const known = fs.existsSync(reviewer.dir ?? "") && reviewer.dir;
  // What it has begun there stays, and so does a setup.
  if (known && reviewer.commit === change.head && head(known) === change.head) return known;
  const own = given(run, change.repo);
  const name = `${nameOf(run, change)}.risk${reviewer.tries > 1 ? reviewer.tries : ""}`; // One may still be running.
  const dir = known || (own && !dirty(own).length ? own : join(WORK, name));
  await stopJobs(dir);
  if (fs.existsSync(dir)) resetTo(dir, "HEAD");
  detach(change.repo, dir, change.head);
  return dir;
}

/** Makes sure that whoever judges a change neither wrote it nor runs on its author's provider by accident. */
function outsider(change, agent) {
  const me = thread();
  if (me === change.thread)
    fail("The worker of a change cannot review or judge it. Launch the reviewer with the call that finish printed.");
  if (host() && host() === change.host && family(agent) !== family(change.builder))
    fail(
      `This session runs on the same provider as the worker, so its opinion would not be independent. It should have been ${agent.model} on ${agent.provider}. End your turn and reply "wrong model".`,
    );
  return me;
}

export async function review(ref, slot) {
  const found = find(ref);
  const pending = (change) => {
    if (change.state !== "review")
      fail(`${change.id} is not waiting for a review (${change.label.toLowerCase()}). End your turn.`);
    return (
      change.reviewers.find((entry) => entry.slot === slot && entry.pending) ??
      fail("This review is already in. End your turn.")
    );
  };
  working(found.run);
  await edit(found, (change) => {
    const reviewer = pending(change);
    const me = outsider(change, reviewer.agent);
    if (reviewer.thread && reviewer.thread !== me)
      fail('Another reviewer has this review. End your turn and reply "duplicate".');
    begin(change, reviewer);
    if (!reviewer.thread) reviewer.dir = null; // It belonged to one that ended.
    Object.assign(reviewer, { thread: me, startedAt: now() });
  });
  const { run, change } = again(found);
  const reviewer = pending(change);
  const dir = await stand(run, change, reviewer);
  // Before setup, so that asking again finds it there.
  await edit(found, (fresh) => void Object.assign(pending(fresh), { dir, commit: change.head }));
  const job = slot === "risk" ? await prepare(dir, settings(change.repo, run)) : null;
  if (job?.status === "running") fail("Your checkout is still being prepared. Run the same command again.");
  if (job?.status === "failed") fail(`Preparing your checkout failed (${job.command}):\n${tail(job.log)}`);
  // After a restart the history can differ from what was reviewed, and then the whole change is read again.
  const from = reviewer.head && contains(change.dir, change.head, reviewer.head) ? reviewer.head : null;
  const open = openFindings(change).filter((finding) => finding.by === slot);
  return (from ? text.recheckBrief : text.reviewBrief)(run, change, reviewer, { dir, from }, open);
}

/** Reads an answer. `list` names its main list, which may also be sent alone. */
function parse(input, list) {
  const body = input.trim().replace(/^```\w*\n|\n```$/g, "");
  let answer;
  try {
    answer = JSON.parse(body) ?? {};
  } catch (error) {
    fail(`That is not valid JSON: ${error.message}. Correct it and submit again.`);
  }
  if (Array.isArray(answer)) answer = { [list]: answer };
  const entries = answer[list] ?? [];
  if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== "object" || !entry))
    fail(`${list} must be a list of objects, like in the form you were given.`);
  return { ...answer, [list]: entries.map((entry) => Object.fromEntries(Object.entries(entry).map(plain))) };
}
/** Steps are often sent as a list. */
const plain = ([key, value]) => [key, Array.isArray(value) ? value.join("\n") : value];
const filled = (value) => typeof value === "string" && value.trim().length > 0;
const notes = (value) => [value ?? []].flat().filter(filled);

const FINDING = ["title", "where", "impact", "steps", "expected", "observed", "rule"];

/** What is wrong with an answer. `paths` is how many things its reviewer had to try. */
function verdictProblems(answer, findings, open, paths) {
  const problems = [];
  if (!["approve", "block"].includes(answer.verdict)) problems.push('verdict must be "approve" or "block".');
  if (answer.verdict === "approve" && findings.length)
    problems.push("An approval has no findings. Move them to notes, or block.");
  if (answer.verdict === "block" && !findings.length) problems.push("A block needs at least one finding.");
  if (!filled(answer.summary)) problems.push("summary is missing.");
  if (notes(answer.tried).length < paths)
    problems.push(
      paths > 2
        ? `tried needs at least ${paths} entries: one for each "done when" line, and another path you chose.`
        : "tried needs at least two entries: the main path, and another one you chose.",
    );
  for (const [index, finding] of findings.entries()) {
    const known = finding.id && open.some((entry) => entry.id === finding.id);
    if (finding.id && !known)
      problems.push(
        `Finding ${index + 1} uses id ${finding.id}, which is not one of: ${open.map((entry) => entry.id).join(", ") || "none"}. Leave id out for a new finding.`,
      );
    const missing = (known ? ["observed"] : FINDING).filter((key) => !filled(finding[key]));
    if (missing.length) problems.push(`Finding ${index + 1} needs: ${missing.join(", ")}.`);
  }
  return problems;
}

export async function verdict(ref, slot, input) {
  const found = find(ref);
  working(found.run);
  const answer = parse(input, "findings");
  const { findings } = answer;
  const config = settings(found.change.repo, found.run);
  const me = thread();
  await edit(found, (change, run) => {
    const reviewer = change.reviewers.find((entry) => entry.slot === slot && entry.pending && entry.thread === me);
    if (change.state !== "review" || !reviewer)
      fail("This review is not yours, or its verdict is already in. End your turn.");
    if (reviewer.commit !== change.head)
      fail(
        `The change has a newer version than the one you looked at. Run ${text.tlFor(run, change, "review", slot === "risk" ? " risk" : "")} and look at that one.`,
      );
    const open = openFindings(change).filter((finding) => finding.by === slot);
    const whole = slot !== "risk" && !reviewer.head; // The first review of everything that was asked.
    const problems = verdictProblems(answer, findings, open, whole ? change.accept.length + 1 : 2);
    if (problems.length) fail(problems.join("\n"));
    if (slot !== "risk") restore(change);
    for (const finding of open) {
      const still = findings.find((entry) => entry.id === finding.id);
      // The judge decides again, this time whether what the fix left is worth another round.
      if (still) Object.assign(finding, { still: still.observed, commit: change.head, decision: null });
      else if (finding.commit !== change.head) Object.assign(finding, { status: "fixed", fixedIn: change.head });
      // On the code that it was found in, only who reported it can take it back. Others just have another opinion.
      else if (reviewer.head === change.head)
        Object.assign(finding, { status: "dismissed", reason: "Its reviewer looked again and took it back." });
    }
    for (const finding of findings.filter((entry) => !entry.id)) {
      const details = Object.fromEntries(FINDING.map((key) => [key, finding[key]]));
      const id = `F${change.findings.length + 1}`;
      change.findings.push({ id, by: slot, ...details, status: "open", commit: change.head });
    }
    Object.assign(reviewer, {
      pending: false,
      head: change.head,
      verdict: answer.verdict,
      summary: answer.summary,
      tried: notes(answer.tried),
      unchecked: notes(answer.unchecked),
      at: now(),
    });
    change.notes = [...new Set([...change.notes, ...notes(answer.notes)])];
    change.log.push([now(), `${slot} ${answer.verdict}`]);
    if (!change.reviewers.some((entry) => entry.pending)) settle(change, config);
  });
  return 'Recorded. Reply with exactly "Review submitted. Run finish." and end your turn. Leave the findings out, because a judge looks at them before the worker does.';
}

export async function judge(ref) {
  const found = find(ref);
  working(found.run);
  await edit(found, (change) => {
    if (change.state !== "judge")
      fail(`${change.id} is not waiting for a judge (${change.label.toLowerCase()}). End your turn.`);
    const me = outsider(change, change.judge.agent);
    if (change.reviewers.some((reviewer) => reviewer.thread === me))
      fail("A reviewer cannot judge its own findings. End your turn.");
    if (change.judge.thread && change.judge.thread !== me)
      fail('Another judge has this. End your turn and reply "duplicate".');
    begin(change, change.judge);
    Object.assign(change.judge, { thread: me, startedAt: now() });
  });
  const { run, change } = again(found);
  return text.judgeBrief(run, change, unjudged(change));
}
const unjudged = (change) => openFindings(change).filter((finding) => !finding.decision);
/** The reviewers whose findings wait for a judge. */
const reporters = (change) =>
  change.reviewers.filter((reviewer) => unjudged(change).some((finding) => finding.by === reviewer.slot));

export async function ruling(ref, input) {
  const found = find(ref);
  working(found.run);
  const { rulings } = parse(input, "rulings");
  const config = settings(found.change.repo, found.run);
  const me = thread();
  await edit(found, (change) => {
    if (change.state !== "judge" || change.judge.thread !== me)
      fail("This judgment is not yours, or it is already in. End your turn.");
    const answers = unjudged(change).map((finding) => [finding, rulings.find((entry) => entry.id === finding.id)]);
    const problems = answers.flatMap(([{ id }, answer]) => {
      if (!answer) return [`${id} has no ruling.`];
      if (!["fix", "defer", "dismiss"].includes(answer.decision))
        return [`${id}: decision must be fix, defer or dismiss.`];
      if (!filled(answer.reason)) return [`${id}: reason is missing.`];
      return answer.decision === "fix" && !filled(answer.outcome)
        ? [`${id}: fix needs the outcome it must reach.`]
        : [];
    });
    if (problems.length) fail(problems.join("\n"));
    restore(change);
    for (const [finding, { decision, reason, outcome }] of answers) {
      Object.assign(finding, { decision, reason, outcome });
      if (decision !== "fix") finding.status = decision === "defer" ? "deferred" : "dismissed";
    }
    change.judge = { agent: change.judge.agent, tries: 1 };
    settle(change, config);
  });
  return 'Recorded. Reply with exactly "Judgment submitted. Run finish." and end your turn.';
}

/** Moves a change on once every pending verdict or ruling is in. */
function settle(change, config) {
  // Direction that came meanwhile waited, because two agents in one checkout undo each other's edits.
  if (undelivered(change)) return to(change, "fix");
  const open = openFindings(change);
  change.task = null;
  if (!open.length) return to(change, "passed");
  if (config.judge.length && unjudged(change).length) {
    change.judge = { agent: judgeOf(change, config, reporters(change)), tries: 1 };
    return to(change, "judge");
  }
  for (const finding of open) finding.decision ??= "fix";
  if (change.round >= MAX_ROUNDS) {
    const names = open.map((finding) => `${finding.id} (${finding.title})`).join(", ");
    change.why = `After ${change.round} rounds of fixes this is open: ${names}. The approach may be wrong or too large.`;
    return to(change, "stuck");
  }
  change.round += 1;
  return to(change, "fix");
}
